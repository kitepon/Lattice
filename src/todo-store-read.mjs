// Store read path: verified reads, stable reads, cross-plan binding repair.
// Part of the Store split (Issue #350); src/todo-store.mjs re-exports the public surface.
import { canonicalizeTodoArtifact, todoSelfDigest, todoTaskPin, validateTodoPlan } from './todo-contracts.mjs';
import { validatePhaseTodoRevision, validateTodoRevision } from './todo-revision.mjs';
import { projectTodoCrossPlanDependencies } from './todo-store-view.mjs';
import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { MANIFEST_REF, PHASE_TODO_REVISION_SCHEMAS, SOURCE_CUTOVER_BARRIER_REF, SOURCE_CUTOVER_RECOVERY_CAPABILITY, STORE_ROOT_REF, TODO_REVISION_SCHEMAS, TodoStoreError, atomicWrite, canonicalRepoRoot, exactFileOrNull, fail, rejectUnsupportedRevisionSchema } from './todo-store-base.mjs';
import { recoverSourceCutover } from './todo-store-cutover.mjs';
import { mergedTaskKey, structuralEvidenceVerifier, structuralImportSourceVerifier } from './todo-store-evidence.mjs';
import { validateMergedGraph } from './todo-store-graph.mjs';
import { assertNoCrossPlanImportRecoveryNeeded, recoverCrossPlanImports } from './todo-store-import.mjs';
import { acceptedKeys, canonicalLine, decodeUtf8, ensurePlanScopedBuffers, readArtifact, readJournal, readManifest, readPlanScopedJournal, readSnapshotArtifact } from './todo-store-journal.mjs';
import { attachClosedMemberCache, cachedClosedMember, isClosedTodoMember, memoizeTodoMember, memoizedTodoMember, persistClosedMemberCache, stageClosedMember, todoMemberIdentity } from './todo-store-read-cache.mjs';
import { projectPhaseStates, projectTodoCoordination, replay } from './todo-store-replay.mjs';
import { inheritedTodoCoordination, readTodoPlanCreatedAt, retainedPlanVersions } from './todo-store-retained.mjs';
import { buildPlanScopedEvent, pushPlanScopedEvent, snapshotFor, stagePlanScopedChain, withLock, writePlanScopedChain } from './todo-store-write.mjs';

const MEMBER_CONCURRENCY = 16;

function recoverableReadError(error) {
  return error instanceof TodoStoreError && [
    'manifest_journal_head_mismatch', 'snapshot_stale',
    'source_cutover_recovery_required', 'cross_plan_import_recovery_required',
  ].includes(error.detail.reason);
}

export async function readTodoStore(options = {}) {
  const repoRoot = path.resolve(options.repoRoot ?? process.cwd());
  let view;
  let observedError;
  try {
    view = await readTodoStoreView(options);
    const lockPresent = await lstat(path.join(repoRoot, STORE_ROOT_REF, '.write.lock'))
      .then(() => true, (error) => { if (error?.code === 'ENOENT') return false; throw error; });
    if (!view.snapshot_stale && !lockPresent) return view;
  } catch (error) {
    if (!recoverableReadError(error)) throw error;
    observedError = error;
  }
  try { return await withLock(repoRoot, () => readTodoStoreLocked(options)); }
  catch (error) {
    // A concurrent writer owns its publication window; stable readers retry it.
    if (error instanceof TodoStoreError && error.code === 'STORE_WRITE_CONFLICT') {
      if (view) return view;
      if (error.detail.reason !== 'store_locked' || error.detail.cause) throw error;
      if (observedError) throw observedError;
    }
    throw error;
  }
}

export async function readTodoStoreLocked(options = {}) {
  const repoRoot = path.resolve(options.repoRoot ?? process.cwd());
  if (options.sourceCutoverRecoveryCapability !== SOURCE_CUTOVER_RECOVERY_CAPABILITY) {
    await recoverSourceCutover(repoRoot, options.now);
  }
  await recoverCrossPlanImports(repoRoot);
  const recovery = { manifestDirty: false };
  const store = await readTodoStoreView({ ...options, recovery });
  if (options.assertHeld) {
    store.cross_plan_repairs = await repairCrossPlanBindings(repoRoot, store, options.repairContext);
  }
  // Every member and merged graph has validated before any derived publication.
  for (const member of store.members) {
    if (!member.snapshot_stale) continue;
    await atomicWrite(path.resolve(repoRoot, member.descriptor.snapshot_ref), canonicalLine(member.snapshot));
    member.snapshot_stale = false;
  }
  if (recovery.manifestDirty) {
    store.manifest.manifest_digest = todoSelfDigest(store.manifest, 'manifest_digest');
    await atomicWrite(path.resolve(repoRoot, MANIFEST_REF), canonicalLine(store.manifest));
  }
  store.snapshot_stale = false;
  return store;
}

/**
 * One member read in full. `recovered`: the manifest head is behind the journal tail (a write not yet published, or cut short).
 * A locked recovery moves the head; `acceptTail` (non-writing readers) reads through the tail and leaves the manifest as it is.
 */
async function readMember(repoRoot, manifest, descriptor, options) {
  // k4 (ADR 0204): see below; only `todo verify` re-verifies history.
  const verifyHistory = options.verifyHistory === true;
  let recovered = false;
  // k4 (ADR 0204): a read no longer re-verifies history. `verifyHistory` (only `todo verify`) restores the canonical-byte
  // checks, the hash chain, the revision/genesis binding and the whole-snapshot comparison.
  const plan = await readArtifact(repoRoot, descriptor.plan_ref, {
    code: 'STORE_INCONSISTENT', validate: validateTodoPlan, canonical: verifyHistory, rootIsCanonical: true,
  });
  if (plan.project_id !== manifest.project_id || plan.plan_key !== descriptor.plan_key
    || plan.plan_version !== descriptor.active_plan_version || plan.topology_digest !== descriptor.topology_digest) {
    fail('STORE_INCONSISTENT', 'manifest_plan_binding_mismatch');
  }
  const journal = await readJournal(repoRoot, descriptor.journal_ref, { verify: verifyHistory, rootIsCanonical: true });
  if (journal.events.at(-1).event_digest !== descriptor.journal_head_digest) {
    if (!(options.recovery || options.acceptTail) || !journal.events.some(({ event_digest: digest }) => (
      digest === descriptor.journal_head_digest))) {
      fail('STORE_INCONSISTENT', 'manifest_journal_head_mismatch');
    }
    recovered = true;
    if (options.recovery) {
      options.recovery.manifestDirty = true;
      descriptor.journal_head_digest = journal.events.at(-1).event_digest;
    }
  }
  let revision = null;
  const genesis = journal.events[0];
  if (['lattice.todo_event.v2', 'lattice.todo_event.v4'].includes(genesis.schema)) {
    const revisionRef = path.posix.join(path.posix.dirname(descriptor.plan_ref), 'revision.json');
    const phaseRevision = genesis.schema === 'lattice.todo_event.v4';
    revision = await readArtifact(repoRoot, revisionRef, {
      code: 'STORE_INCONSISTENT', canonical: verifyHistory, rootIsCanonical: true,
      validate: (value) => {
        rejectUnsupportedRevisionSchema(value, phaseRevision ? {
          family: 'phase_todo_revision', supportedSchemas: PHASE_TODO_REVISION_SCHEMAS,
        } : {
          family: 'todo_revision', supportedSchemas: TODO_REVISION_SCHEMAS,
        });
        return phaseRevision ? validatePhaseTodoRevision(value) : validateTodoRevision(value);
      },
    });
    if (verifyHistory) {
      const migrationProjection = genesis.state_migration.map((entry) => ({
        from_task_id: entry.from_task_id, to_task_id: entry.to_task_id,
        state_policy: entry.state_policy,
      }));
      if (canonicalizeTodoArtifact(revision.desired_plan) !== canonicalizeTodoArtifact(plan)
        || revision.revision_digest !== genesis.revision_digest
        || revision.predecessor.plan_digest !== genesis.payload.predecessor_plan_digest
        || revision.predecessor.journal_head_digest !== genesis.previous_digest
        || canonicalizeTodoArtifact(revision.task_migration)
          !== canonicalizeTodoArtifact(migrationProjection)) {
        fail('STORE_INCONSISTENT', 'revision_genesis_binding_mismatch');
      }
      if (manifest.schema === 'lattice.todo_manifest.v2'
        && descriptor.active_revision_digest !== genesis.revision_digest) {
        fail('STORE_INCONSISTENT', 'manifest_revision_binding_mismatch');
      }
      if (genesis.schema === 'lattice.todo_event.v2'
        && revision.reconciliation.reconciliation_digest !== genesis.reconciliation_digest) {
        fail('STORE_INCONSISTENT', 'revision_genesis_binding_mismatch');
      }
      if (genesis.schema === 'lattice.todo_event.v4') {
        const phaseProjection = revision.phase_migration
          .filter(({ to_phase_id }) => to_phase_id !== 'removed')
          .map(({ to_phase_id, state_policy }) => ({ phase_id: to_phase_id, state_policy }))
          .sort((left, right) => left.phase_id.localeCompare(right.phase_id));
        const genesisProjection = genesis.phase_state_migration
          .map(({ phase_id, state_policy }) => ({ phase_id, state_policy }));
        if (canonicalizeTodoArtifact(phaseProjection) !== canonicalizeTodoArtifact(genesisProjection)) {
          fail('STORE_INCONSISTENT', 'revision_genesis_binding_mismatch');
        }
      }
    }
  }
  if (manifest.schema === 'lattice.todo_manifest.v2' && revision === null
    && descriptor.active_revision_digest !== plan.plan_digest) {
    fail('STORE_INCONSISTENT', 'manifest_revision_binding_mismatch');
  }
  // b11 (ADR 0203): a read or write no longer re-verifies stored evidence. It read every done task's blob through
  // `git cat-file` and only set `evidence_unverified`, which blocked nothing (guards.remove-unnamed). Writers keep the
  // descriptor-shape check (no git); `todo verify` checks the blobs on request (`findUnverifiedTodoEvidence`).
  const tasks = replay(plan, journal.events, {
    now: options.now ? new Date(options.now) : new Date(),
    verifyEvidence: options.forWrite === true ? structuralEvidenceVerifier(manifest) : undefined,
    verifyImportSource: options.forWrite === true ? structuralImportSourceVerifier : undefined,
  });
  let snapshot = null;
  let snapshotStale = false;
  let expectedSnapshot = null;
  try {
    snapshot = await readSnapshotArtifact(repoRoot, descriptor.snapshot_ref,
      { canonical: verifyHistory, rootIsCanonical: true });
    // The snapshot is current when it names the journal head (O(1)); only `todo verify` compares its whole content.
    snapshotStale = snapshot === null || snapshot.journal_head_digest !== journal.events.at(-1).event_digest;
    if (!snapshotStale && verifyHistory) {
      expectedSnapshot = snapshotFor(plan, journal.events, structuredClone(tasks));
      snapshotStale = canonicalizeTodoArtifact(snapshot) !== canonicalizeTodoArtifact(expectedSnapshot);
    }
  } catch (error) {
    if (error instanceof TodoStoreError && error.code === 'SNAPSHOT_INVALID'
      && !['unsafe_artifact_path', 'path_alias_or_escape', 'path_outside_store']
        .includes(error.detail.reason)) snapshotStale = true;
    else throw error;
  }
  if (snapshotStale) expectedSnapshot ??= snapshotFor(plan, journal.events, structuredClone(tasks)); // a stale snapshot is rebuilt, never a refusal
  // 導出済みphase状態(ADR 0147)。snapshot artifactの形式(v1/v2)には縛られず、v4/v5・
  // phase無しplanのどちらでも同じ形(暗黙のterminal-audit Phase込み)で常に埋める。
  // 消費者はここを読み、snapshot.phases(v1には存在しない)を直接読まない。
  const phases = projectPhaseStates(plan, journal.events, new Map(tasks.map((task) => [task.task_id, task])));
  // 調整方式の宣言(ob03)。lifecycle journalとは別chainから読む。phasesと同じく
  // snapshot artifactの形式には縛られない導出ビューで、未宣言はnull（「まだ選んでいない」）。
  const planScoped = await readPlanScopedJournal(repoRoot, descriptor.journal_ref, { verify: verifyHistory, rootIsCanonical: true });
  const coordination = projectTodoCoordination(planScoped.events)
    ?? await inheritedTodoCoordination(repoRoot, plan,
      { previousVersion: revision?.predecessor?.plan_version, persist: options.persistReceipts !== false });
  // s2: the plan's creation time, kept by every revision (Plan's goal_created_at reads it).
  const planCreatedAt = await readTodoPlanCreatedAt({ repoRoot, member: { descriptor, plan, journal },
    persist: options.persistReceipts !== false });
  const member = { descriptor, plan, revision, journal, plan_scoped: planScoped,
    snapshot: snapshotStale ? expectedSnapshot : snapshot,
    tasks, phases, coordination, plan_created_at: planCreatedAt, snapshot_stale: snapshotStale };
  return { member, recovered };
}

/** The writer's structural checks on a member a read replayed without them; a failure only keeps it out of the cache. */
function passesWriteChecks(manifest, member) {
  try {
    replay(member.plan, member.journal.events, {
      verifyEvidence: structuralEvidenceVerifier(manifest), verifyImportSource: structuralImportSourceVerifier,
    });
    return true;
  } catch { return false; }
}

/** dfd-store-read-perf.md: memo, then the closed-member cache, then the full read. */
async function loadMember(repoRoot, manifest, descriptor, options) {
  if (options.verifyHistory === true) return (await readMember(repoRoot, manifest, descriptor, options)).member;
  const forWrite = options.forWrite === true;
  const identity = todoMemberIdentity(repoRoot, manifest, descriptor);
  // A writer's target needs its journal buffers, which only a read from disk carries.
  if (identity !== null && !options.bypassCachePlanKeys?.includes(descriptor.plan_key)) {
    const memoized = memoizedTodoMember(repoRoot, descriptor, identity, { forWrite });
    if (memoized !== null) return memoized;
    const cached = cachedClosedMember(repoRoot, descriptor, identity);
    if (cached !== null) {
      memoizeTodoMember(repoRoot, cached, identity, { writeVerified: true });
      return cached;
    }
  }
  const { member, recovered } = await readMember(repoRoot, manifest, descriptor, options);
  if (identity === null || recovered || member.snapshot_stale) return member;
  let writeVerified = forWrite;
  if (isClosedTodoMember(member)) {
    writeVerified ||= passesWriteChecks(manifest, member);
    if (writeVerified) stageClosedMember(repoRoot, member, identity);
  }
  memoizeTodoMember(repoRoot, member, identity, { writeVerified });
  return member;
}

/** One member from the refs of `descriptor`, read in full (the archive reads plans that left the manifest). */
export const readTodoMember = async (repoRoot, manifest, descriptor, options) => (
  await readMember(repoRoot, manifest, descriptor, options)).member;

/** `map` with bounded concurrency, results in order; the failure thrown is the one a serial loop would have met first. */
async function mapBounded(items, limit, map) {
  const results = new Array(items.length);
  const errors = [];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length && errors.length === 0) {
      const index = next++;
      try { results[index] = await map(items[index]); }
      catch (error) { errors.push({ index, error }); }
    }
  }));
  if (errors.length > 0) throw errors.sort((left, right) => left.index - right.index)[0].error;
  return results;
}

export async function readTodoStoreView(options = {}) {
  const repoRoot = path.resolve(options.repoRoot ?? process.cwd());
  // s5: `todo verify` re-validates everything; every other read reuses what an earlier process accepted for these exact bytes.
  const useReceipts = options.verifyHistory !== true;
  const root = await canonicalRepoRoot(repoRoot);
  if (useReceipts) {
    await acceptedKeys.attach(repoRoot);
    await attachClosedMemberCache(root);
  }
  const barrier = await exactFileOrNull(path.resolve(repoRoot, SOURCE_CUTOVER_BARRIER_REF));
  if (barrier !== null) {
    let value;
    try { value = JSON.parse(decodeUtf8(barrier, 'SOURCE_CUTOVER_RECOVERY_REQUIRED', 'barrier_invalid')); }
    catch (error) {
      if (error instanceof TodoStoreError) throw error;
      fail('SOURCE_CUTOVER_RECOVERY_REQUIRED', 'barrier_invalid');
    }
    const revisionRecovery = value?.schema === 'lattice.todo_source_cutover_barrier.v1'
      && value.revision_digest === options.allowSourceCutoverRevisionDigest;
    const revisionSetRecovery = value?.schema === 'lattice.todo_source_cutover_set_barrier.v1'
      && value.revision_set_digest === options.allowSourceCutoverRevisionSetDigest;
    if (options.sourceCutoverRecoveryCapability !== SOURCE_CUTOVER_RECOVERY_CAPABILITY
      || (!revisionRecovery && !revisionSetRecovery)) {
      fail('SOURCE_CUTOVER_RECOVERY_REQUIRED', 'source_cutover_recovery_required');
    }
  }
  await assertNoCrossPlanImportRecoveryNeeded(repoRoot);
  // The manifest is replaced by a rename, so its file identity tells whether it was published during the read
  // without reading it again.
  const identity = async () => lstat(path.resolve(repoRoot, MANIFEST_REF))
    .then(({ ino, mtimeMs, size }) => `${ino}:${mtimeMs}:${size}`, () => null);
  let seen = await identity();
  let manifest = await readManifest(repoRoot);
  let loaded;
  const wanted = (planKey) => options.planKeys?.has(planKey) ?? true;
  // The archive renames a plan's folder only after the manifest dropped it. A read that lost a plan meanwhile
  // (a missing file, or an empty chain) starts again from the new manifest.
  for (;;) {
    let failure = null;
    try {
      loaded = await mapBounded(manifest.members.filter(({ plan_key: key }) => wanted(key)), MEMBER_CONCURRENCY,
        (descriptor) => loadMember(root, manifest, descriptor, options));
    } catch (error) { failure = error; }
    const now = await identity();
    if (now !== seen) {
      seen = now;
      const current = await readManifest(repoRoot);
      const keys = new Set(current.members.map(({ plan_key: key }) => key));
      if (!manifest.members.every(({ plan_key: key }) => keys.has(key))) {
        manifest = current;
        continue;
      }
    }
    if (failure !== null) throw failure;
    break;
  }
  // A plan `planKeys` left out is not a missing endpoint.
  const unread = new Set(manifest.members.map(({ plan_key: key }) => key).filter((key) => !wanted(key)));
  const crossPlanFindings = validateMergedGraph(loaded, projectTodoCrossPlanDependencies(loaded))
    .filter(({ reason, ref }) => !(reason === 'endpoint_missing' && unread.has(ref.plan_key)));
  // persistReceipts:false (dashboard, dormant repos): consult receipts, never write them (a write resets the repo's mtime).
  if (useReceipts && options.persistReceipts !== false) {
    await acceptedKeys.persist(repoRoot);
    await persistClosedMemberCache(root);
  }
  return {
    schema: 'lattice.todo_store_read.v1', project_id: manifest.project_id, manifest,
    members: loaded, snapshot_stale: loaded.some((member) => member.snapshot_stale),
    cross_plan_findings: crossPlanFindings,
  };
}

/**
 * Composes the source plan's recorded task migrations back to the version whose topology the
 * connection names (u03): returns the source task id it maps to now, 'removed', or null (unknown).
 */
async function carriedSourceTask(repoRoot, source, ref, versionsCache) {
  // ADR 0206: a task pin is repaired from the one revision that made it stale; no lineage walk, no retained versions read.
  if (ref.expected_topology_digest === todoTaskPin(ref)) {
    return (source.journal.events[0].payload.task_migration ?? []).find(({ from_task_id: from }) => from === ref.task_id)?.to_task_id ?? null;
  }
  if (!versionsCache.has(source)) versionsCache.set(source, await retainedPlanVersions(repoRoot, source.plan));
  const byDigest = versionsCache.get(source);
  // Newest first: the active genesis maps its predecessor's ids onto the active ids.
  const migrations = [source.journal.events[0].payload.task_migration ?? []];
  for (let plan = source.plan; migrations.length <= byDigest.size;) {
    const predecessor = byDigest.get(plan.predecessor_plan_digest);
    if (predecessor === undefined) return null;
    if (predecessor.plan.topology_digest === ref.expected_topology_digest) {
      let taskId = ref.task_id;
      for (const migration of migrations.reverse()) {
        const entry = migration.find(({ from_task_id: from }) => from === taskId);
        if (entry === undefined) return null;
        if (entry.to_task_id === 'removed') return 'removed';
        taskId = entry.to_task_id;
      }
      return taskId;
    }
    let journal;
    try { journal = await readJournal(repoRoot, predecessor.journalRef); } catch { return null; }
    migrations.push(journal.events[0].payload.task_migration ?? []);
    plan = predecessor.plan;
  }
  return null;
}

/**
 * u03 A24/A25b: a live connection whose source plan was revised follows the source's recorded
 * task migrations (Plan's revision decision, the carry proof): carried -> tombstone + replacement,
 * removed -> tombstone. A repair that would duplicate an edge or close a cycle is dropped alone and
 * stays a finding; the rest publish once per owner chain and update the in-memory store.
 */
export async function repairCrossPlanBindings(repoRoot, store, { assertHeld, actor, recordedAt }) {
  const stale = (store.cross_plan_findings ?? []).filter(({ event_digest: digest, side }) => (
    digest !== null && side === 'from'));
  if (stale.length === 0) return [];
  const live = new Map(projectTodoCrossPlanDependencies(store.members)
    .map((dependency) => [dependency.event_digest, dependency]));
  const versionsCache = new Map();
  const staged = new Map();
  const repairs = [];
  let findings = store.cross_plan_findings;
  for (const finding of stale) {
    const dependency = live.get(finding.event_digest);
    const source = store.members.find(({ plan }) => plan.project_id === finding.ref.project_id
      && plan.plan_key === finding.ref.plan_key);
    const owner = store.members.find(({ plan_scoped: chain }) => (chain?.events ?? [])
      .some(({ event_digest: digest }) => digest === finding.event_digest));
    if (!dependency || !source || !owner) continue;
    const mapped = await carriedSourceTask(repoRoot, source, dependency.from, versionsCache);
    if (mapped === null) continue;
    if (!staged.has(owner)) {
      await ensurePlanScopedBuffers(repoRoot, owner);
      staged.set(owner, { ...owner, plan_scoped: stagePlanScopedChain(owner.plan_scoped) });
    }
    const target = staged.get(owner);
    const before = stagePlanScopedChain(target.plan_scoped);
    const inputs = [{ kind: 'cross_plan_dependency_removed', payload: {
      target_event_digest: dependency.event_digest,
      reason: `source ${source.plan.plan_key} ${source.plan.plan_version} ${mapped === 'removed'
        ? 'removed the task' : 'carried the task'}`,
    } }];
    if (mapped !== 'removed') inputs.push({ kind: 'cross_plan_dependency', payload: {
      from: { ...dependency.from, task_id: mapped, expected_topology_digest: todoTaskPin({ ...dependency.from, task_id: mapped }) },
      to: dependency.to, reason: dependency.reason,
    } });
    for (const input of inputs) {
      const event = buildPlanScopedEvent(target, { ...input, actor, recorded_at: recordedAt });
      pushPlanScopedEvent(target.plan_scoped, event);
    }
    const prospective = store.members.map((member) => staged.get(member) ?? member);
    const keys = projectTodoCrossPlanDependencies(prospective)
      .map(({ from, to }) => `${mergedTaskKey(from)}\0${mergedTaskKey(to)}`);
    try {
      if (new Set(keys).size !== keys.length) fail('DEPENDENCY_EXISTS', 'cross_plan_dependency_duplicate');
      findings = validateMergedGraph(prospective);
    } catch (error) {
      if (!(error instanceof TodoStoreError)) throw error;
      target.plan_scoped = before;
      continue;
    }
    repairs.push({ owner_plan_key: owner.plan.plan_key, original_event_digest: dependency.event_digest,
      replacement_event_digest: mapped === 'removed' ? null : target.plan_scoped.events.at(-1).event_digest,
      action: mapped === 'removed' ? 'tombstoned' : 'rebound' });
  }
  if (repairs.length === 0) return [];
  await assertHeld();
  for (const [owner, target] of staged) {
    if (target.plan_scoped.events.length === owner.plan_scoped.events.length) continue;
    await writePlanScopedChain(repoRoot, target.plan_scoped);
    owner.plan_scoped = target.plan_scoped;
    owner.coordination = projectTodoCoordination(target.plan_scoped.events) ?? owner.coordination;
  }
  store.cross_plan_findings = findings;
  return repairs;
}

/**
 * xchart S1: read another chart without touching it: the non-recovering view (no lock, no recovery, no write).
 * Throws where that chart's own writer must recover (manifest_journal_head_mismatch after the stable-read attempts,
 * cross_plan_import_recovery_required, source_cutover_recovery_required) and STORE_UNINITIALIZED; Plan reads any
 * throw as "that chart is unreadable" for its edges only.
 * `planKeys` (a Set, optional) loads only those working plans: `members` holds just them, `manifest` stays the whole chart,
 * and the merged-graph checks and `cross_plan_findings` cover only what was loaded.
 */
export async function readTodoStoreReadOnly({ repoRoot, planKeys }) {
  return readStoreStableWith({ repoRoot, planKeys, acceptTail: true }, readTodoStoreView);
}

export async function readTodoStoreStable(options = {}) {
  return readStoreStableWith(options, readTodoStore);
}

export async function readStoreStableWith(options, readStore) {
  const repoRoot = path.resolve(options.repoRoot ?? process.cwd());
  const maximumAttempts = options.maximumAttempts ?? 4;
  if (!Number.isSafeInteger(maximumAttempts) || maximumAttempts < 1 || maximumAttempts > 16) {
    throw new TypeError('maximumAttempts must be 1..16');
  }
  // `manifest_journal_head_mismatch`/`manifest_plan_binding_mismatch`は、manifestを最後に
  // publishする並行writerの一時窓でも、crash後に残った恒久的な千切れでも同じ形に見える。
  // 同じdigestを2回観測しただけでは両者を判別できないため、この2 reasonだけはattempt
  // 上限まで待つ。上限内に閉じれば正常storeを返し、閉じなければ最後のtyped errorを返す。
  // これにより一時窓を早計に破損扱いせず、恒久破損もSTORE_BUSYへ丸めない。
  let lastError = null;
  for (let attempt = 1; attempt <= maximumAttempts; attempt += 1) {
    const before = await readManifest(repoRoot);
    try {
      const store = await readStore(options);
      const after = await readManifest(repoRoot);
      if (before.manifest_digest === after.manifest_digest
        && store.manifest.manifest_digest === after.manifest_digest) return store;
    } catch (error) {
      if (!(error instanceof TodoStoreError)) throw error;
      const after = await readManifest(repoRoot);
      const transientWriteWindow = error.code === 'STORE_INCONSISTENT'
        && ['manifest_journal_head_mismatch', 'manifest_plan_binding_mismatch']
          .includes(error.detail.reason);
      if (before.manifest_digest === after.manifest_digest
        && !transientWriteWindow) throw error;
      lastError = error;
    }
    if (attempt < maximumAttempts) {
      await new Promise((resolve) => setTimeout(resolve, Math.min(16, 2 ** attempt)));
    }
  }
  // Exhausted without ever observing a genuinely closing write. Surface the last typed
  // STORE_INCONSISTENT reason rather than a bare STORE_BUSY — the caller (and a human
  // reading the error) needs to know which store artifact actually disagrees, not just
  // that reads kept failing.
  if (lastError !== null) throw lastError;
  fail('STORE_BUSY', 'stable_read_exhausted', { attempts: maximumAttempts });
}
