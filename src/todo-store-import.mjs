// Store plan build and import: plan genesis builders, imported plans, cross-plan import transactions.
// Part of the Store split (Issue #350); src/todo-store.mjs re-exports the public surface.
import { fsyncDirectory } from './fs-dir-sync.mjs';
import { sha256Bytes } from './hash-chain.mjs';
import { canonicalizeTodoArtifact, digestTodoArtifact, exactRecord, explainTodoPlan, isTodoDigest, isTodoIdentifier, isTodoRef, todoSelfDigest, todoTaskPin, validateTodoEvent, validateTodoManifest, validateTodoPlan } from './todo-contracts.mjs';
import { isDecoupledPhaseTodoPlanSchema, isPhaseTodoPlanSchema, normalizeCheckoutEol, projectTodoCrossPlanDependencies } from './todo-store-view.mjs';
import { randomBytes } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, rename, rm, rmdir } from 'node:fs/promises';
import path from 'node:path';
import { CROSS_PLAN_IMPORT_TRANSACTIONS_REF, CROSS_PLAN_IMPORT_TRANSACTION_SCHEMA, MANIFEST_REF, STORE_ROOT_REF, TodoStoreError, atomicWrite, fail, isUninitializedTodoStore, protocolStage, requireWriter, sameDirectoryIdentity } from './todo-store-base.mjs';
import { importSourceVerifier, materializeImportedNarrativeAnchors, mergedTaskKey, verifyPlanNarrativeAnchors } from './todo-store-evidence.mjs';
import { crossPlanDependencyTask, validateMergedGraph } from './todo-store-graph.mjs';
import { appendPlanMembership } from './todo-store-init.mjs';
import { canonicalLine, ensurePlanScopedBuffers, pathState, planScopedJournalRef, readArtifact } from './todo-store-journal.mjs';
import { withTodoOperation } from './todo-store-operation.mjs';
import { readTodoStoreLocked, readTodoStoreView } from './todo-store-read.mjs';
import { replay } from './todo-store-replay.mjs';
import { readRetainedVersion } from './todo-store-retained.mjs';
import { buildPlanScopedEvent, pushPlanScopedEvent, snapshotFor, stagePlanScopedChain, validateCrossPlanDependencyTransition, withLock, writePlanScopedChain } from './todo-store-write.mjs';

/** Rebind existing connections to a carried source without changing their endpoints. */
export async function rebindTodoCrossPlanDependencies(options = {}) {
  requireWriter(options.writer, 'g5-authoring');
  if (typeof options.validateBindingCarry !== 'function'
    || !isTodoIdentifier(options.planKey) || !isTodoIdentifier(options.sourcePlanKey)
    || !isTodoDigest(options.expectedManifestDigest)
    || !isTodoDigest(options.expectedPlanScopedHeadDigest)
    || !Array.isArray(options.eventDigests) || options.eventDigests.length === 0
    || !options.eventDigests.every(isTodoDigest)
    || new Set(options.eventDigests).size !== options.eventDigests.length
    || typeof options.reason !== 'string' || options.reason.length === 0) {
    throw new TypeError('dependency rebind requires exact bindings and a Plan carry validator');
  }
  const repoRoot = path.resolve(options.repoRoot ?? process.cwd());
  return withLock(repoRoot, async () => {
    // The repair read must not publish derived state before the complete strict graph check.
    const store = await readTodoStoreView({ repoRoot, now: options.now, bypassCachePlanKeys: [options.planKey] });
    const owner = store.members.find(({ plan }) => plan.plan_key === options.planKey);
    const source = store.members.find(({ plan }) => plan.plan_key === options.sourcePlanKey);
    if (store.manifest.manifest_digest !== options.expectedManifestDigest
      || owner?.plan_scoped.events.at(-1)?.event_digest !== options.expectedPlanScopedHeadDigest) {
      fail('STORE_WRITE_CONFLICT', 'dependency_rebind_binding_changed');
    }
    if (!source || source === owner) fail('DEPENDENCY_INVALID', 'dependency_rebind_source_invalid');
    const dependencies = projectTodoCrossPlanDependencies(store.members)
      .filter(({ event_digest: digest }) => options.eventDigests.includes(digest));
    if (dependencies.length !== options.eventDigests.length || dependencies.some(({ from, to, event_digest: digest }) => (
      from.project_id !== source.plan.project_id || from.plan_key !== source.plan.plan_key
      || from.expected_topology_digest === source.plan.topology_digest || from.expected_topology_digest === todoTaskPin(from)
      || to.project_id !== owner.plan.project_id || to.plan_key !== owner.plan.plan_key
      || !owner.plan_scoped.events.some((event) => event.event_digest === digest)
    ))) fail('DEPENDENCY_INVALID', 'dependency_rebind_original_mismatch');
    const predecessorBinding = source.revision?.predecessor;
    if (!predecessorBinding) fail('DEPENDENCY_INVALID', 'dependency_rebind_predecessor_missing');
    const predecessor = (await readRetainedVersion(repoRoot, `${STORE_ROOT_REF}/plans/${source.plan.plan_key}`,
      predecessorBinding.plan_version, source.plan))?.plan;
    if (!predecessor) fail('STORE_INCONSISTENT', 'artifact_missing');
    if (predecessor.project_id !== source.plan.project_id || predecessor.plan_key !== source.plan.plan_key
      || predecessor.plan_version !== predecessorBinding.plan_version
      || predecessor.plan_digest !== predecessorBinding.plan_digest) {
      fail('STORE_INCONSISTENT', 'dependency_rebind_predecessor_mismatch');
    }
    const validation = await options.validateBindingCarry({ store, source, dependencies,
      predecessor: { plan_version: predecessor.plan_version, plan_digest: predecessor.plan_digest,
        topology_digest: predecessor.topology_digest } });
    if (validation?.ok === false) {
      if (typeof validation.code !== 'string' || typeof validation.detail?.reason !== 'string') {
        throw new TypeError('binding carry validator must return a typed refusal');
      }
      const { reason, ...detail } = validation.detail;
      fail(validation.code, reason, detail);
    }
    if (validation?.ok !== true) throw new TypeError('binding carry validator must return an ok result');
    await ensurePlanScopedBuffers(repoRoot, owner);
    const staged = { ...owner, plan_scoped: stagePlanScopedChain(owner.plan_scoped) };
    const replacements = [];
    for (const dependency of dependencies) {
      for (const input of [
        { kind: 'cross_plan_dependency_removed', payload: {
          target_event_digest: dependency.event_digest, reason: options.reason,
        } },
        { kind: 'cross_plan_dependency', payload: {
          from: { ...dependency.from, expected_topology_digest: todoTaskPin(dependency.from) },
          to: dependency.to, reason: dependency.reason,
        } },
      ]) {
        const event = buildPlanScopedEvent(staged, { ...input, actor: options.actor,
          recorded_at: options.recordedAt ?? new Date().toISOString() });
        pushPlanScopedEvent(staged.plan_scoped, event);
      }
      replacements.push({ original_event_digest: dependency.event_digest,
        replacement_event_digest: staged.plan_scoped.events.at(-1).event_digest });
    }
    const prospective = store.members.map((member) => member === owner ? staged : member);
    const projected = projectTodoCrossPlanDependencies(prospective);
    const edgeKeys = projected.map(({ from, to }) => `${mergedTaskKey(from)}\0${mergedTaskKey(to)}`);
    if (new Set(edgeKeys).size !== edgeKeys.length) {
      fail('DEPENDENCY_EXISTS', 'cross_plan_dependency_duplicate');
    }
    validateMergedGraph(prospective, projected);
    await protocolStage(options, 'dependency_rebind_validated');
    await writePlanScopedChain(repoRoot, staged.plan_scoped);
    await protocolStage(options, 'dependency_rebind_published');
    return { schema: 'lattice.todo_dependency_rebind_result.v1', project_id: store.project_id,
      plan_key: owner.plan.plan_key, source_plan_key: source.plan.plan_key,
      source_topology_digest: source.plan.topology_digest, replacements,
      plan_scoped_head_digest: staged.plan_scoped.events.at(-1).event_digest };
  });
}

export function buildTodoPlan(input) {
  const plan = { ...input, topology_digest: '', plan_digest: '' };
  plan.topology_digest = digestTodoArtifact({
    project_id: plan.project_id, plan_key: plan.plan_key, plan_version: plan.plan_version,
    tasks: plan.tasks, hard_dependencies: plan.hard_dependencies, joins: plan.joins,
    ...(isPhaseTodoPlanSchema(plan.schema) ? { phases: plan.phases } : {}),
    ...(isDecoupledPhaseTodoPlanSchema(plan.schema)
      ? { phase_accept_dependencies: plan.phase_accept_dependencies } : {}),
  });
  plan.plan_digest = todoSelfDigest(plan, 'plan_digest');
  if (!validateTodoPlan(plan)) {
    const { reason, path: pointer, ...values } = explainTodoPlan(plan);
    throw Object.assign(new TypeError('todo plan input violates its declared schema'), {
      detail: { violation_kind: reason, pointer, ...values },
    });
  }
  return plan;
}

export function boundPlanBackchain(plan, chain) {
  if (chain === null || chain === undefined) return null;
  if (chain.schema !== 'lattice.plan_backchain.v1'
    || chain.project_id !== plan.project_id || chain.plan_key !== plan.plan_key
    || chain.plan_version !== plan.plan_version
    || !isTodoDigest(chain.chain_digest)
    || chain.chain_digest !== todoSelfDigest(chain, 'chain_digest')) {
    fail('STORE_INCONSISTENT', 'backchain_plan_binding_invalid');
  }
  const binding = {
    schema: 'lattice.plan_backchain_binding.v1',
    plan_digest: plan.plan_digest, chain, binding_digest: '',
  };
  binding.binding_digest = todoSelfDigest(binding, 'binding_digest');
  return binding;
}

export function buildPlanGenesis(plan, input) {
  const event = {
    schema: isPhaseTodoPlanSchema(plan.schema)
      ? 'lattice.todo_event.v3' : 'lattice.todo_event.v1',
    project_id: plan.project_id, plan_key: plan.plan_key,
    plan_version: plan.plan_version, sequence: 0, previous_digest: input.previous_digest ?? null,
    kind: 'plan_genesis', task_id: null,
    ...(isPhaseTodoPlanSchema(plan.schema) ? { phase_id: null } : {}),
    actor: input.actor, recorded_at: input.recorded_at,
    provenance: input.provenance ?? null,
    payload: { plan_digest: plan.plan_digest, topology_digest: plan.topology_digest,
      predecessor_plan_digest: plan.predecessor_plan_digest, task_migration: input.task_migration ?? [],
      ...(input.historical_import === true ? { historical_import: true } : {}) },
    event_digest: '',
  };
  event.event_digest = todoSelfDigest(event, 'event_digest');
  if (!validateTodoEvent(event)) throw new TypeError('genesis input violates its declared schema');
  return event;
}

export function buildRevisionGenesis(plan, input) {
  const event = {
    schema: 'lattice.todo_event.v2', project_id: plan.project_id, plan_key: plan.plan_key,
    plan_version: plan.plan_version, sequence: 0, previous_digest: input.previous_digest,
    kind: 'plan_genesis', task_id: null, actor: input.actor, recorded_at: input.recorded_at,
    provenance: input.provenance ?? null,
    payload: { plan_digest: plan.plan_digest, topology_digest: plan.topology_digest,
      predecessor_plan_digest: plan.predecessor_plan_digest,
      task_migration: input.state_migration.map(({ from_task_id, to_task_id }) => ({
        from_task_id, to_task_id,
      })) },
    reconciliation_state: 'reconciled', revision_digest: input.revision_digest,
    reconciliation_digest: input.reconciliation_digest,
    state_migration: input.state_migration, event_digest: '',
  };
  event.event_digest = todoSelfDigest(event, 'event_digest');
  if (!validateTodoEvent(event)) throw new TypeError('revision genesis violates lattice.todo_event.v2');
  return event;
}

export function buildPhaseRevisionGenesis(plan, input) {
  const event = {
    schema: 'lattice.todo_event.v4', project_id: plan.project_id, plan_key: plan.plan_key,
    plan_version: plan.plan_version, sequence: 0, previous_digest: input.previous_digest,
    kind: 'plan_genesis', task_id: null, phase_id: null, actor: input.actor,
    recorded_at: input.recorded_at, provenance: input.provenance ?? null,
    payload: { plan_digest: plan.plan_digest, topology_digest: plan.topology_digest,
      predecessor_plan_digest: plan.predecessor_plan_digest,
      task_migration: input.state_migration.map(({ from_task_id, to_task_id }) => ({
        from_task_id, to_task_id,
      })) },
    revision_digest: input.revision_digest, state_migration: input.state_migration,
    phase_state_migration: input.phase_state_migration, event_digest: '',
  };
  event.event_digest = todoSelfDigest(event, 'event_digest');
  if (!validateTodoEvent(event)) throw new TypeError('phase revision genesis violates lattice.todo_event.v4');
  return event;
}

function buildHistoricalDone(plan, previous, input, genesis) {
  const event = {
    schema: 'lattice.todo_event.v1', project_id: plan.project_id, plan_key: plan.plan_key,
    plan_version: plan.plan_version, sequence: previous.sequence + 1, previous_digest: previous.event_digest,
    kind: 'done', task_id: input.task_id, actor: input.actor ?? genesis.actor,
    recorded_at: input.recorded_at ?? genesis.recorded_at, provenance: input.provenance ?? null,
    payload: { done_mode: 'historical_import', imported: true, status: 'done',
      completed_at: input.completed_at, evidence: input.evidence }, event_digest: '',
  };
  event.event_digest = todoSelfDigest(event, 'event_digest');
  if (!validateTodoEvent(event)) throw new TypeError('historical done input violates lattice.todo_event.v1');
  return event;
}

function buildHistoricalStart(plan, previous, input, genesis) {
  const event = {
    schema: 'lattice.todo_event.v1', project_id: plan.project_id, plan_key: plan.plan_key,
    plan_version: plan.plan_version, sequence: previous.sequence + 1, previous_digest: previous.event_digest,
    kind: 'start', task_id: input.task_id, actor: input.actor ?? genesis.actor,
    recorded_at: input.recorded_at ?? genesis.recorded_at, provenance: input.provenance ?? null,
    payload: { start_mode: 'historical_import', imported: true, status: 'in-progress',
      started_at: input.started_at, evidence: input.evidence }, event_digest: '',
  };
  event.event_digest = todoSelfDigest(event, 'event_digest');
  if (!validateTodoEvent(event)) throw new TypeError('historical start input violates lattice.todo_event.v1');
  return event;
}

function historicalImportInputs(value, timestampKey) {
  const required = ['task_id', timestampKey, 'evidence'];
  const allowed = new Set([...required, 'actor', 'recorded_at', 'provenance']);
  return Array.isArray(value)
    && value.every((entry) => entry !== null && typeof entry === 'object' && !Array.isArray(entry)
      && Object.getPrototypeOf(entry) === Object.prototype
      && required.every((key) => Object.hasOwn(entry, key))
      && Object.keys(entry).every((key) => allowed.has(key)));
}

export function prepareImportedArtifacts(repoRoot, options, projectId, memberPlans) {
  const importSourceCache = { commits: new Set(), blobs: new Map() };
  const planInput = materializeImportedNarrativeAnchors(
    repoRoot, options.plan, options.narrativeAnchorSources, importSourceCache,
  );
  const plan = buildTodoPlan(planInput);
  if (plan.project_id !== projectId || plan.predecessor_plan_digest !== null) {
    throw new TypeError('imported plan must be a project-local genesis plan');
  }
  verifyPlanNarrativeAnchors(repoRoot, plan, null, importSourceCache);
  const genesis = buildPlanGenesis(plan, { ...options.genesis, historical_import: true });
  const events = [genesis];
  const inProgressTasks = options.inProgressTasks ?? [];
  const completedTasks = options.completedTasks ?? [];
  if (!historicalImportInputs(inProgressTasks, 'started_at')
    || !historicalImportInputs(completedTasks, 'completed_at')) {
    fail('STORE_INCONSISTENT', 'historical_import_disposition_invalid');
  }
  const inProgressIds = new Set(inProgressTasks.map(({ task_id: taskId }) => taskId));
  const completedIds = new Set(completedTasks.map(({ task_id: taskId }) => taskId));
  if (inProgressIds.size !== inProgressTasks.length
    || completedIds.size !== completedTasks.length
    || [...inProgressIds].some((taskId) => completedIds.has(taskId))) {
    fail('STORE_INCONSISTENT', 'historical_import_disposition_conflict');
  }
  for (const input of inProgressTasks) events.push(buildHistoricalStart(plan, events.at(-1), input, genesis));
  for (const input of completedTasks) events.push(buildHistoricalDone(plan, events.at(-1), input, genesis));
  const verifyImportSource = importSourceVerifier(repoRoot, true, importSourceCache);
  const tasks = replay(plan, events, {
    now: options.now ? new Date(options.now) : new Date(), verifyImportSource,
  });
  validateMergedGraph([...memberPlans, { plan }], undefined, { newPlanKey: plan.plan_key });
  return { plan, genesis, events, tasks, snapshot: snapshotFor(plan, events, tasks) };
}

async function bootstrapImportedPlan(repoRoot, options) {
  const initialization = options.initializeIfMissing;
  if (!exactRecord(initialization, ['projectId', 'repositories'])
    || initialization.projectId !== options.plan?.project_id) {
    throw new TypeError('historical import initialization input invalid');
  }
  const prepared = prepareImportedArtifacts(repoRoot, options, initialization.projectId, []);
  const { plan, genesis, events, snapshot } = prepared;
  const backchain = boundPlanBackchain(plan, options.featureChain);
  const base = `${STORE_ROOT_REF}/plans/${plan.plan_key}/${plan.plan_version}`;
  const planRef = `${base}/plan.json`;
  const journalRef = `${base}/journal/active.jsonl`;
  const snapshotRef = `${base}/snapshot.json`;
  const descriptor = { plan_key: plan.plan_key, active_plan_version: plan.plan_version,
    plan_ref: planRef, journal_ref: journalRef, snapshot_ref: snapshotRef,
    topology_digest: plan.topology_digest, journal_head_digest: events.at(-1).event_digest };
  const manifest = { schema: 'lattice.todo_manifest.v1', project_id: initialization.projectId,
    repositories: initialization.repositories, members: [descriptor], manifest_digest: '' };
  manifest.manifest_digest = todoSelfDigest(manifest, 'manifest_digest');
  if (!validateTodoManifest(manifest)) throw new TypeError('manifest input violates lattice.todo_manifest.v1');

  const stage = path.join(repoRoot, `.lattice-todo-bootstrap-${process.pid}-${randomBytes(6).toString('hex')}`);
  const latticeRoot = path.join(repoRoot, '.lattice');
  const storeRoot = path.join(repoRoot, STORE_ROOT_REF);
  let createdLatticeRoot = false;
  let activated = false;
  try {
    await mkdir(stage, { mode: 0o700 });
    const stagedBase = path.join(stage, 'plans', plan.plan_key, plan.plan_version);
    await atomicWrite(path.join(stagedBase, 'plan.json'), canonicalLine(plan));
    await atomicWrite(path.join(stagedBase, 'journal', 'active.jsonl'), Buffer.concat(events.map(canonicalLine)));
    await atomicWrite(path.join(stagedBase, 'snapshot.json'), canonicalLine(snapshot));
    if (backchain !== null) await atomicWrite(path.join(stagedBase, 'backchain.json'), canonicalLine(backchain));
    await atomicWrite(path.join(stage, 'manifest.json'), canonicalLine(manifest));
    await protocolStage(options, 'bootstrap_staged');

    try {
      const state = await lstat(latticeRoot);
      if (state.isSymbolicLink() || !state.isDirectory()) fail('STORE_INCONSISTENT', 'unsafe_lattice_root');
    } catch (error) {
      if (error instanceof TodoStoreError) throw error;
      if (error?.code !== 'ENOENT') throw error;
      await mkdir(latticeRoot, { mode: 0o700 });
      createdLatticeRoot = true;
      await fsyncDirectory(repoRoot);
    }
    await ensureLatticeEolProtection(latticeRoot);
    await protocolStage(options, 'bootstrap_parent_prepared');
    try { await rename(stage, storeRoot); }
    catch (error) {
      if (['EEXIST', 'ENOTEMPTY'].includes(error?.code)) {
        fail('STORE_WRITE_CONFLICT', 'store_bootstrap_raced');
      }
      throw error;
    }
    activated = true;
    await fsyncDirectory(latticeRoot);
    await protocolStage(options, 'bootstrap_activated');
    return { plan, genesis, events, snapshot, descriptor };
  } finally {
    if (!activated) await rm(stage, { recursive: true, force: true });
    if (!activated && createdLatticeRoot) {
      // 自分で作ったroot直下の同梱.gitattributesを先に消さないとrmdirがENOTEMPTYで残る。
      await rm(path.join(latticeRoot, '.gitattributes'), { force: true });
      try { await rmdir(latticeRoot); }
      catch (error) { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error?.code)) throw error; }
    }
  }
}

// storeはcanonical JSON+LFのバイト列契約。保護をrepo側任せにすると、store生成先の消費者repoが
// Windows autocrlf checkoutでstore全体をfail closedさせる（0.52.1で実害）。生成物と一緒に敷く。
// 既存の.gitattributesは所有者の編集として尊重し、上書きしない。
const LATTICE_ROOT_GITATTRIBUTES = '# Lattice store artifacts are canonical JSON+LF bytes; EOL conversion corrupts the store.\n* -text\n';

export async function ensureLatticeEolProtection(latticeRoot) {
  const target = path.join(latticeRoot, '.gitattributes');
  try { await lstat(target); return; } catch (error) { if (error?.code !== 'ENOENT') throw error; }
  await atomicWrite(target, Buffer.from(LATTICE_ROOT_GITATTRIBUTES, 'utf8'));
}

function cloneImportedDependencyMember(member) {
  return {
    ...member,
    plan_scoped: {
      ...(member.plan_scoped ?? {}),
      events: [...(member.plan_scoped?.events ?? [])],
      // Unloaded bytes stay unloaded: a push onto them throws instead of replacing the chain.
      activeBytes: member.plan_scoped !== undefined && member.plan_scoped.activeBytes === undefined
        ? undefined : Buffer.from(member.plan_scoped?.activeBytes ?? Buffer.alloc(0)),
      sealed: [...(member.plan_scoped?.sealed ?? [])],
    },
  };
}

function importedDependencyRef(ref, plan) {
  if (ref.project_id !== plan.project_id || ref.plan_key !== plan.plan_key
    || ref.expected_topology_digest !== undefined) return ref;
  return { ...ref, expected_topology_digest: plan.topology_digest };
}

function prepareCrossPlanDependencies({ store, dependencies, genesis, imported = null }) {
  if (!Array.isArray(dependencies) || dependencies.length === 0) {
    return { events: [], artifacts: [] };
  }
  const members = [...store.members.map(cloneImportedDependencyMember)];
  if (imported !== null) {
    members.push({
      plan: imported.plan, tasks: imported.tasks,
      plan_scoped: {
        ref: planScopedJournalRef(imported.journalRef), events: [], activeBytes: Buffer.alloc(0), sealed: [],
      },
    });
  }
  const artifacts = new Map();
  const events = [];
  for (const dependency of dependencies) {
    const from = imported === null ? dependency.from : importedDependencyRef(dependency.from, imported.plan);
    const to = imported === null ? dependency.to : importedDependencyRef(dependency.to, imported.plan);
    const target = members.find(({ plan: targetPlan }) => targetPlan.project_id === to.project_id
      && targetPlan.plan_key === to.plan_key);
    if (target === undefined) {
      // Reuse the existing dependency presence diagnostic for an unknown target plan.
      crossPlanDependencyTask({ ...store, members }, to);
    }
    const input = {
      kind: 'cross_plan_dependency', actor: genesis.actor, recorded_at: genesis.recorded_at,
      provenance: genesis.provenance ?? null,
      payload: { from, to, reason: dependency.reason },
    };
    const validationStore = { ...store, members };
    validateCrossPlanDependencyTransition(validationStore, target, input);
    const event = buildPlanScopedEvent(target, input);
    const key = target.plan_scoped.ref;
    const artifact = artifacts.get(key) ?? {
      ref: key, chain: target.plan_scoped,
      originalBytes: Buffer.from(target.plan_scoped.activeBytes),
      events: [],
    };
    pushPlanScopedEvent(target.plan_scoped, event);
    artifact.events.push(event);
    artifacts.set(key, artifact);
    events.push(event);
  }
  // finalBytes is the new active; `sealed` the segments to write before it (s1-seal).
  return { events, artifacts: [...artifacts.values()].map(({ chain, ...artifact }) => ({
    ...artifact, finalBytes: chain.activeBytes, sealed: chain.sealed ?? [],
  })) };
}

/** SW-1: load the plan-scoped bytes of every chain these dependencies will be appended to. */
export async function ensureDependencyTargetBuffers(repoRoot, store, dependencies) {
  for (const { to } of dependencies ?? []) {
    const target = store.members.find(({ plan }) => plan.project_id === to.project_id && plan.plan_key === to.plan_key);
    if (target !== undefined) await ensurePlanScopedBuffers(repoRoot, target);
  }
}

export function prepareImportedCrossPlanDependencies({ store, plan, tasks, dependencies, genesis, journalRef }) {
  return prepareCrossPlanDependencies({
    store, dependencies, genesis, imported: { plan, tasks, journalRef },
  });
}

function importedTransactionDescriptor(value) {
  const v1Keys = [
    'plan_key', 'active_plan_version', 'plan_ref', 'journal_ref', 'snapshot_ref',
    'topology_digest', 'journal_head_digest',
  ];
  const v2Keys = [...v1Keys, 'active_revision_digest'];
  return (exactRecord(value, v1Keys) || exactRecord(value, v2Keys))
    && isTodoIdentifier(value.plan_key) && isTodoIdentifier(value.active_plan_version)
    && [value.plan_ref, value.journal_ref, value.snapshot_ref].every((ref) => isTodoRef(ref)
      && ref.startsWith(`${STORE_ROOT_REF}/plans/`))
    && [value.topology_digest, value.journal_head_digest,
      ...(Object.hasOwn(value, 'active_revision_digest') ? [value.active_revision_digest] : [])]
      .every(isTodoDigest);
}

function transactionStoreRef(value) {
  return isTodoRef(value) && value.startsWith(`${STORE_ROOT_REF}/`);
}

function validateCrossPlanImportTransaction(value) {
  return exactRecord(value, [
    'schema', 'transaction_digest', 'descriptor', 'artifacts', 'events',
  ]) && value.schema === CROSS_PLAN_IMPORT_TRANSACTION_SCHEMA
    && isTodoDigest(value.transaction_digest) && importedTransactionDescriptor(value.descriptor)
    && Array.isArray(value.artifacts) && value.artifacts.length === 1
    && value.artifacts.every((artifact) => exactRecord(artifact, [
      'ref', 'staged_ref', 'bytes_digest',
    ]) && transactionStoreRef(artifact.ref) && transactionStoreRef(artifact.staged_ref)
      && artifact.staged_ref.startsWith(`${CROSS_PLAN_IMPORT_TRANSACTIONS_REF}/`)
      && isTodoDigest(artifact.bytes_digest))
    && Array.isArray(value.events) && value.events.length === 1
    && value.events.every((event) => validateTodoEvent(event)
      && event.kind === 'cross_plan_dependency');
}

export function importedPlanTransactionDigest(options) {
  const input = {
    schema: 'lattice.todo_cross_plan_import_request.v1', plan: options.plan,
    genesis: options.genesis, cross_plan_dependencies: options.crossPlanDependencies ?? [],
    narrative_anchor_sources: options.narrativeAnchorSources ?? [],
    completed_tasks: options.completedTasks ?? [], in_progress_tasks: options.inProgressTasks ?? [],
    transaction_digest: '',
  };
  return todoSelfDigest(input, 'transaction_digest');
}

export function importedCrossPlanTransaction({ transactionDigest, descriptor, transactionRef, importedCrossPlan }) {
  return {
    schema: CROSS_PLAN_IMPORT_TRANSACTION_SCHEMA,
    transaction_digest: transactionDigest,
    descriptor: structuredClone(descriptor),
    artifacts: importedCrossPlan.artifacts.map((artifact, index) => ({
      ref: artifact.ref,
      staged_ref: path.posix.join(transactionRef, 'plan-scoped', `${index}.jsonl`),
      bytes_digest: sha256Bytes(artifact.finalBytes),
    })),
    events: structuredClone(importedCrossPlan.events),
  };
}

async function crossPlanImportTransactions(repoRoot) {
  const root = path.resolve(repoRoot, CROSS_PLAN_IMPORT_TRANSACTIONS_REF);
  let names;
  try { names = (await readdir(root)).sort(); }
  catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
  const transactions = [];
  for (const name of names) {
    if (!isTodoIdentifier(name)) fail('STORE_INCONSISTENT', 'cross_plan_transaction_name_invalid', { name });
    const transactionRef = path.posix.join(CROSS_PLAN_IMPORT_TRANSACTIONS_REF, name);
    const markerRef = path.posix.join(transactionRef, 'transaction.json');
    const marker = await readArtifact(repoRoot, markerRef, {
      code: 'STORE_INCONSISTENT',
      validate: validateCrossPlanImportTransaction, missing: true,
    });
    // marker durable前にprocessが止まったdirectoryはstoreへ一切公開されていない。
    // 同一入力の次回writerがtransaction pathを作り直すまで、通常readからは無視する。
    if (marker === null) continue;
    transactions.push({ transactionRef, marker });
  }
  return transactions;
}

function transactionManifestMember(manifest, marker) {
  const member = manifest.members.find(({ plan_key: planKey }) => planKey === marker.descriptor.plan_key);
  if (member === undefined) return null;
  if (canonicalizeTodoArtifact(member) !== canonicalizeTodoArtifact(marker.descriptor)) {
    fail('STORE_INCONSISTENT', 'cross_plan_transaction_manifest_conflict', {
      plan_key: marker.descriptor.plan_key,
    });
  }
  return member;
}

async function finalizeVisibleCrossPlanImport(repoRoot, transaction, { removeTransaction }) {
  for (const artifact of transaction.marker.artifacts) {
    const state = await pathState(repoRoot, artifact.staged_ref, 'STORE_INCONSISTENT');
    const bytes = await readFile(state.absolute);
    if (sha256Bytes(bytes) !== artifact.bytes_digest) {
      fail('STORE_INCONSISTENT', 'cross_plan_transaction_staging_digest_mismatch', {
        ref: artifact.staged_ref,
      });
    }
    const eventBytes = canonicalLine(transaction.marker.events[0]);
    if (!bytes.subarray(-eventBytes.length).equals(eventBytes)) {
      fail('STORE_INCONSISTENT', 'cross_plan_transaction_staging_digest_mismatch', { ref: artifact.staged_ref });
    }
    const target = await pathState(repoRoot, artifact.ref, 'STORE_INCONSISTENT', { missing: true });
    const current = target === null ? Buffer.alloc(0) : normalizeCheckoutEol(await readFile(target.absolute));
    const before = bytes.subarray(0, bytes.length - eventBytes.length);
    if (!current.equals(before) && !current.equals(bytes)) {
      fail('STORE_INCONSISTENT', 'cross_plan_transaction_staging_digest_mismatch', { ref: artifact.ref });
    }
    if (!current.equals(bytes)) await atomicWrite(path.resolve(repoRoot, artifact.ref), bytes);
  }
  if (removeTransaction) {
    await rm(path.resolve(repoRoot, transaction.transactionRef), { recursive: true, force: true });
  }
}

export async function assertNoCrossPlanImportRecoveryNeeded(repoRoot) {
  const transactions = await crossPlanImportTransactions(repoRoot);
  if (transactions.length === 0) return;
  let manifest;
  try {
    manifest = await readArtifact(repoRoot, MANIFEST_REF, {
      code: 'STORE_INCONSISTENT', validate: validateTodoManifest,
    });
  } catch (error) {
    if (error instanceof TodoStoreError && error.detail.reason === 'artifact_missing') manifest = null;
    else throw error;
  }
  const transaction = transactions[0];
  const visible = manifest !== null
    && transactionManifestMember(manifest, transaction.marker) !== null;
  fail('STORE_RECOVERY_REQUIRED', 'cross_plan_import_recovery_required', {
    plan_key: transaction.marker.descriptor.plan_key,
    transaction_digest: transaction.marker.transaction_digest,
    state: visible ? 'manifest_activated' : 'pre_activation',
    next_action: 'lattice todo status --json',
  });
}

export async function recoverCrossPlanImports(repoRoot) {
  const transactions = await crossPlanImportTransactions(repoRoot);
  if (transactions.length === 0) return [];
  let manifest;
  try {
    manifest = await readArtifact(repoRoot, MANIFEST_REF, {
      code: 'STORE_INCONSISTENT', validate: validateTodoManifest,
    });
  } catch (error) {
    if (error instanceof TodoStoreError && error.detail.reason === 'artifact_missing') manifest = null;
    else throw error;
  }
  const recovered = [];
  for (const transaction of transactions) {
    const member = manifest === null ? null : transactionManifestMember(manifest, transaction.marker);
    if (member !== null) {
      await finalizeVisibleCrossPlanImport(repoRoot, transaction, {
        removeTransaction: true,
      });
      recovered.push(transaction.marker);
      continue;
    }
    await rm(path.dirname(path.resolve(repoRoot, transaction.marker.descriptor.plan_ref)), {
      recursive: true, force: true,
    });
    await rm(path.resolve(repoRoot, transaction.transactionRef), { recursive: true, force: true });
  }
  return recovered;
}

export async function recoveredImportedPlanResult(repoRoot, marker, now) {
  const store = await readTodoStoreLocked({ repoRoot, forWrite: true, now });
  const member = store.members.find(({ descriptor }) => descriptor.plan_key === marker.descriptor.plan_key);
  if (member === undefined) fail('STORE_INCONSISTENT', 'cross_plan_transaction_recovery_missing_plan');
  return {
    plan: member.plan, genesis: member.journal.events[0], events: member.journal.events,
    snapshot: member.snapshot, descriptor: member.descriptor,
    crossPlanDependencies: marker.events, recovered: true,
  };
}

async function appendExistingCrossPlanDependency(options) {
  if (!exactRecord(options.connectionPlan, ['project_id', 'plan_key', 'plan_version'])
    || !isTodoIdentifier(options.connectionPlan.project_id)
    || !isTodoIdentifier(options.connectionPlan.plan_key)
    || !isTodoIdentifier(options.connectionPlan.plan_version)
    || !Array.isArray(options.crossPlanDependencies) || options.crossPlanDependencies.length !== 1) {
    throw new TypeError('existing cross-plan dependency input invalid');
  }
  const repoRoot = path.resolve(options.repoRoot ?? process.cwd());
  return withLock(repoRoot, async () => {
    const store = await readTodoStoreLocked({ repoRoot, forWrite: true, now: options.now,
      bypassCachePlanKeys: options.crossPlanDependencies.map(({ to }) => to.plan_key) });
    await ensureDependencyTargetBuffers(repoRoot, store, options.crossPlanDependencies);
    const source = store.members.find(({ plan }) => plan.project_id === options.connectionPlan.project_id
      && plan.plan_key === options.connectionPlan.plan_key);
    if (source === undefined) {
      fail('DEPENDENCY_INVALID', 'dependency_plan_not_found', { ref: options.connectionPlan });
    }
    if (source.plan.plan_version !== options.connectionPlan.plan_version) {
      fail('DEPENDENCY_STALE', 'connection_plan_version_stale', {
        expected_plan_version: options.connectionPlan.plan_version,
        actual_plan_version: source.plan.plan_version,
      });
    }
    const prepared = prepareCrossPlanDependencies({
      store, dependencies: options.crossPlanDependencies, genesis: options.genesis,
    });
    if (prepared.artifacts.length !== 1 || prepared.events.length !== 1) {
      throw new TypeError('existing cross-plan dependency must produce one target event');
    }
    const artifact = prepared.artifacts[0];
    await protocolStage(options, 'cross_plan_connection_validated');
    await writePlanScopedChain(repoRoot, { ref: artifact.ref, events: artifact.events,
      activeBytes: artifact.finalBytes, sealed: artifact.sealed });
    await protocolStage(options, 'cross_plan_connection_activated');
    return {
      plan: source.plan, genesis: source.journal.events[0], events: source.journal.events,
      snapshot: source.snapshot, descriptor: source.descriptor,
      crossPlanDependencies: prepared.events, connectionOnly: true,
    };
  }, { onProtocolStage: options.onProtocolStage });
}

/** G4-only atomic import, with optional all-or-nothing store bootstrap. */
export async function appendImportedPlan(options = {}) {
  requireWriter(options.writer, 'g4-migration');
  if (options.connectionOnly === true) return appendExistingCrossPlanDependency(options);
  if (Array.isArray(options.crossPlanDependencies) && options.crossPlanDependencies.length > 1) {
    throw new TypeError('cross-plan migration accepts at most one dependency');
  }
  const repoRoot = path.resolve(options.repoRoot ?? process.cwd());
  if (options.initializeIfMissing !== undefined) {
    try { await lstat(path.join(repoRoot, STORE_ROOT_REF)); }
    catch (error) {
      if (error?.code === 'ENOENT') return bootstrapImportedPlan(repoRoot, options);
      throw error;
    }
    if (await isUninitializedTodoStore({ repoRoot })) {
      fail('STORE_INCONSISTENT', 'artifact_missing', {
        ref: MANIFEST_REF,
        next_action: `Confirm no writer, then clear only abandoned lock/tmp residue from ${path.join(repoRoot, STORE_ROOT_REF)} and retry the same migration input; preserve any member or note data.`,
      });
    }
  }
  return appendPlanMembership(repoRoot, options, false);
}

/** G5-only new membership; existing keys are never revisions or idempotent creates. */
export async function appendAuthoredTodoPlan(options = {}) {
  return withTodoOperation(options, appendAuthoredTodoPlanUnderOperation);
}

async function appendAuthoredTodoPlanUnderOperation(options) {
  requireWriter(options.writer, 'g5-authoring');
  const keys = ['repoRoot', 'writer', 'plan', 'genesis'];
  if (options.operation !== undefined) keys.push('operation');
  if (options.featureChain !== undefined) keys.push('featureChain');
  if (options.onProtocolStage !== undefined) keys.push('onProtocolStage');
  if (!exactRecord(options, keys)
    || (options.onProtocolStage !== undefined && typeof options.onProtocolStage !== 'function')
    || !(exactRecord(options.genesis, ['actor', 'recorded_at'])
      || exactRecord(options.genesis, ['actor', 'recorded_at', 'provenance']))) {
    throw new TypeError('authored plan addition input invalid');
  }
  return appendPlanMembership(path.resolve(options.repoRoot), options, true);
}

export function prepareAuthoredArtifacts(repoRoot, options, store) {
  if (!validateTodoPlan(options.plan) || options.plan.predecessor_plan_digest !== null) {
    throw new TypeError('authored plan must be a valid genesis plan');
  }
  const plan = options.plan;
  if (plan.project_id !== store.project_id) fail('STORE_WRITE_CONFLICT', 'project_id_mismatch', {
    expected: store.project_id, actual: plan.project_id,
  });
  verifyPlanNarrativeAnchors(repoRoot, plan);
  const genesis = buildPlanGenesis(plan, options.genesis);
  const events = [genesis];
  const tasks = replay(plan, events);
  validateMergedGraph([...store.members, { plan }], undefined, { newPlanKey: plan.plan_key });
  return { plan, genesis, events, tasks, snapshot: snapshotFor(plan, events, tasks) };
}

export async function assertUnpublishedPlanFiles(directory, expected) {
  const occupied = (ref) => fail('REVISION_CONFLICT', 'revision_bytes_conflict', {
    ref,
    next_action: `Restore the expected unpublished files at ${directory} or use another plan key/version; existing bytes were preserved.`,
  });
  async function visit(current, prefix = '') {
    const state = await lstat(current).catch((error) => {
      if (error?.code !== 'ENOENT') throw error;
      return null;
    });
    if (state === null) return;
    if (state.isSymbolicLink() || !state.isDirectory()) occupied(current);
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const relative = `${prefix}${entry.name}`;
      if (entry.isDirectory() && [...expected.keys()].some((ref) => ref.startsWith(`${relative}/`))) {
        await visit(path.join(current, entry.name), `${relative}/`);
      } else if (!entry.isFile() || !expected.has(relative)
        || !(await readFile(path.join(current, entry.name))).equals(expected.get(relative))) {
        occupied(path.join(directory, relative));
      }
    }
    if (!sameDirectoryIdentity(state, await lstat(current))) occupied(current);
  }
  await visit(directory);
}
