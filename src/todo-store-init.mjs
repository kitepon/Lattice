// Store initialization: plan membership, store initialization, chart meta.
// Part of the Store split (Issue #350); src/todo-store.mjs re-exports the public surface.
import { fsyncDirectory } from './fs-dir-sync.mjs';
import { LOCK_WAIT_MS, StoreLockError, withStoreLock } from './store-lock.mjs';
import { TODO_CHART_META_SCHEMA, canonicalizeTodoArtifact, exactRecord, todoSelfDigest, validateTodoChartMeta, validateTodoManifest } from './todo-contracts.mjs';
import { normalizeCheckoutEol } from './todo-store-view.mjs';
import { randomBytes } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, rename, rm, rmdir } from 'node:fs/promises';
import path from 'node:path';
import { CROSS_PLAN_IMPORT_TRANSACTIONS_REF, MANIFEST_REF, NOTICE_ACK_RESIDUE, STORE_ROOT_REF, TodoStoreError, atomicWrite, ensureSafeStoreDirectory, fail, protocolStage, rejectNewerTodoSchema, requireWriter, sameDirectoryIdentity, transientStoreDirectory, uninitializedStoreLayout, ARCHIVE_PLANS_REF, todoPathExists } from './todo-store-base.mjs';
import { verifyPlanNarrativeAnchors } from './todo-store-evidence.mjs';
import { validateMergedGraph } from './todo-store-graph.mjs';
import { assertUnpublishedPlanFiles, boundPlanBackchain, buildPlanGenesis, buildTodoPlan, ensureDependencyTargetBuffers, ensureLatticeEolProtection, importedCrossPlanTransaction, importedPlanTransactionDigest, prepareAuthoredArtifacts, prepareImportedArtifacts, prepareImportedCrossPlanDependencies, recoverCrossPlanImports, recoveredImportedPlanResult } from './todo-store-import.mjs';
import { canonicalLine, decodeUtf8, readArtifact } from './todo-store-journal.mjs';
import { publishTodoOperation, withTodoOperation } from './todo-store-operation.mjs';
import { readTodoStoreLocked, readTodoStoreView } from './todo-store-read.mjs';
import { replay } from './todo-store-replay.mjs';
import { snapshotFor, withLock } from './todo-store-write.mjs';

export async function appendPlanMembership(repoRoot, options, authored) {
  const transactionDigest = authored ? null : importedPlanTransactionDigest(options);
  return withLock(repoRoot, async () => {
    const recovered = await recoverCrossPlanImports(repoRoot);
    const recoveredOwnTransaction = recovered.find((marker) => marker.transaction_digest === transactionDigest);
    if (!authored && recoveredOwnTransaction !== undefined) {
      return recoveredImportedPlanResult(repoRoot, recoveredOwnTransaction, options.now);
    }
    // 1. Validate canonical manifest bytes and every current member before preparing output.
    const store = await readTodoStoreLocked({ repoRoot, forWrite: true, now: options.now,
      bypassCachePlanKeys: (options.crossPlanDependencies ?? []).map(({ to }) => to.plan_key) });
    await ensureDependencyTargetBuffers(repoRoot, store, options.crossPlanDependencies);
    const expectedManifestDigest = store.manifest.manifest_digest;
    await protocolStage(options, 'manifest_validated');

    // 2. A plan key is never overwritten, merged, or treated as an idempotent success.
    const existing = store.members.find(({ descriptor }) => descriptor.plan_key === options.plan?.plan_key);
    if (existing) {
      const imported = !authored && existing.journal.events[0]?.payload.historical_import === true;
      fail('STORE_WRITE_CONFLICT', imported ? 'plan_key_already_imported' : 'plan_key_already_exists');
    }
    if (await todoPathExists(path.resolve(repoRoot, ARCHIVE_PLANS_REF, String(options.plan?.plan_key)))) {
      fail('STORE_WRITE_CONFLICT', 'plan_key_already_exists');
    }
    await protocolStage(options, 'plan_key_absent');

    const prepared = authored ? prepareAuthoredArtifacts(repoRoot, options, store) : prepareImportedArtifacts(
      repoRoot, options, store.project_id, store.members.map(({ plan: memberPlan }) => ({ plan: memberPlan })),
    );
    const { plan, genesis, events, snapshot, tasks } = prepared;
    const backchain = boundPlanBackchain(plan, options.featureChain);

    const base = `${STORE_ROOT_REF}/plans/${plan.plan_key}/${plan.plan_version}`;
    const planRef = `${base}/plan.json`;
    const journalRef = `${base}/journal/active.jsonl`;
    const snapshotRef = `${base}/snapshot.json`;
    const importedCrossPlan = authored ? { artifacts: [], events: [] } : prepareImportedCrossPlanDependencies({
      store, plan, tasks, dependencies: options.crossPlanDependencies, genesis, journalRef,
    });
    const hasCrossPlanDependencies = importedCrossPlan.artifacts.length > 0;
    // The staged import recovery holds one active file per target and no segments; connect after the import instead.
    const full = importedCrossPlan.artifacts.find(({ sealed }) => sealed.length > 0);
    if (full !== undefined) {
      fail('STORE_WRITE_REFUSED', 'cross_plan_import_segment_full', { ref: full.ref,
        next_action: 'import without this cross-plan edge, then add it with `lattice todo predecessor add`' });
    }
    const transactionRef = hasCrossPlanDependencies
      ? `${CROSS_PLAN_IMPORT_TRANSACTIONS_REF}/${transactionDigest}`
      : `${STORE_ROOT_REF}/transactions/${plan.plan_key}-${plan.plan_version}`;
    const transactionAbsolute = path.resolve(repoRoot, transactionRef);
    const finalBaseAbsolute = path.resolve(repoRoot, base);
    await ensureSafeStoreDirectory(repoRoot, path.dirname(transactionAbsolute));
    await ensureSafeStoreDirectory(repoRoot, path.dirname(finalBaseAbsolute));
    const expected = new Map([
      ['plan.json', canonicalLine(plan)], ['journal/active.jsonl', Buffer.concat(events.map(canonicalLine))],
      ['snapshot.json', canonicalLine(snapshot)],
      ...(backchain === null ? [] : [['backchain.json', canonicalLine(backchain)]]),
    ]);
    const stagedExpected = new Map([...expected].map(([ref, bytes]) => [
      hasCrossPlanDependencies ? `plan/${ref}` : ref === 'journal/active.jsonl' ? 'active.jsonl' : ref,
      bytes,
    ]));
    for (const [index, artifact] of importedCrossPlan.artifacts.entries()) {
      stagedExpected.set(`plan-scoped/${index}.jsonl`, artifact.finalBytes);
    }
    await assertUnpublishedPlanFiles(transactionAbsolute, stagedExpected);
    await assertUnpublishedPlanFiles(finalBaseAbsolute, expected);
    // Only enumerated, byte-identical unpublished artifacts can be replaced.
    await rm(transactionAbsolute, { recursive: true, force: true });
    await rm(finalBaseAbsolute, { recursive: true, force: true });

    // 3. All future member artifacts are durable while still outside manifest membership.
    const stagedBase = hasCrossPlanDependencies ? path.join(transactionAbsolute, 'plan') : transactionAbsolute;
    const stagedPlan = path.join(stagedBase, 'plan.json');
    const stagedJournal = hasCrossPlanDependencies
      ? path.join(stagedBase, 'journal', 'active.jsonl') : path.join(stagedBase, 'active.jsonl');
    const stagedSnapshot = path.join(stagedBase, 'snapshot.json');
    await atomicWrite(stagedPlan, canonicalLine(plan));
    await atomicWrite(stagedJournal, Buffer.concat(events.map(canonicalLine)));
    await atomicWrite(stagedSnapshot, canonicalLine(snapshot));
    if (backchain !== null) await atomicWrite(path.join(stagedBase, 'backchain.json'), canonicalLine(backchain));
    for (const [index, artifact] of importedCrossPlan.artifacts.entries()) {
      artifact.stagedAbsolute = path.join(transactionAbsolute, 'plan-scoped', `${index}.jsonl`);
      await atomicWrite(artifact.stagedAbsolute, artifact.finalBytes);
    }
    if (importedCrossPlan.artifacts.length > 0) {
      await protocolStage(options, 'cross_plan_dependencies_staged');
    }
    await protocolStage(options, 'staging_fsynced');

    // 4. Re-read canonical manifest bytes under the lock and compare the captured digest.
    const currentManifest = await readArtifact(repoRoot, MANIFEST_REF, {
      code: 'STORE_INCONSISTENT', validate: validateTodoManifest,
    });
    const originalManifest = structuredClone(currentManifest);
    if (currentManifest.manifest_digest !== expectedManifestDigest) {
      fail('STORE_WRITE_CONFLICT', 'manifest_digest_changed');
    }
    await protocolStage(options, 'manifest_cas_matched');

    // 5. Pre-activation paths remain invisible until the final manifest rename.
    const descriptor = { plan_key: plan.plan_key, active_plan_version: plan.plan_version,
      plan_ref: planRef, journal_ref: journalRef, snapshot_ref: snapshotRef,
      topology_digest: plan.topology_digest, journal_head_digest: events.at(-1).event_digest,
      ...(currentManifest.schema === 'lattice.todo_manifest.v2'
        ? { active_revision_digest: plan.plan_digest } : {}) };
    if (hasCrossPlanDependencies) {
      const transaction = importedCrossPlanTransaction({
        transactionDigest, descriptor, transactionRef, importedCrossPlan,
      });
      await atomicWrite(path.join(transactionAbsolute, 'transaction.json'), canonicalLine(transaction));
      await protocolStage(options, 'cross_plan_transaction_durable');
    }
    try {
      if (hasCrossPlanDependencies) {
        await mkdir(path.dirname(finalBaseAbsolute), { recursive: true });
        await rename(stagedBase, finalBaseAbsolute);
        await fsyncDirectory(path.dirname(finalBaseAbsolute));
        await protocolStage(options, 'plan_directory_renamed');
      } else {
        await mkdir(path.dirname(path.resolve(repoRoot, planRef)), { recursive: true });
        await mkdir(path.dirname(path.resolve(repoRoot, journalRef)), { recursive: true });
        await rename(stagedPlan, path.resolve(repoRoot, planRef));
        await rename(stagedJournal, path.resolve(repoRoot, journalRef));
        await rename(stagedSnapshot, path.resolve(repoRoot, snapshotRef));
        if (backchain !== null) {
          await rename(path.join(stagedBase, 'backchain.json'), path.join(finalBaseAbsolute, 'backchain.json'));
        }
        await fsyncDirectory(path.dirname(path.resolve(repoRoot, planRef)));
        await fsyncDirectory(path.dirname(path.resolve(repoRoot, journalRef)));
      }
      await protocolStage(options, 'pre_activation_renamed');

      currentManifest.members.push(descriptor);
      currentManifest.members.sort((left, right) => left.plan_key < right.plan_key ? -1 : left.plan_key > right.plan_key ? 1 : 0);
      currentManifest.manifest_digest = todoSelfDigest(currentManifest, 'manifest_digest');
      try {
        if (!validateTodoManifest(currentManifest)) throw new TypeError('import activation manifest invalid');
        await protocolStage(options, 'manifest_built');
      } catch (error) {
        // Nothing is activated yet: unpublish the renamed bytes so a retry with the same key is not a revision conflict.
        await rm(finalBaseAbsolute, { recursive: true, force: true });
        await rm(transactionAbsolute, { recursive: true, force: true });
        await rmdir(path.dirname(finalBaseAbsolute)).catch(() => {});
        throw error;
      }
      await publishTodoOperation(options, path.resolve(repoRoot, MANIFEST_REF), canonicalLine(currentManifest),
        'plan', [plan]);
      await protocolStage(options, 'manifest_activated');

      for (const artifact of importedCrossPlan.artifacts) {
        await atomicWrite(path.resolve(repoRoot, artifact.ref), artifact.finalBytes);
      }
      if (importedCrossPlan.artifacts.length > 0) {
        await protocolStage(options, 'cross_plan_dependencies_activated');
      }
      await rm(transactionAbsolute, { recursive: true, force: true });
      if (authored) return readTodoStoreLocked({ repoRoot, forWrite: true });
      return {
        plan, genesis, events, snapshot, descriptor,
        crossPlanDependencies: importedCrossPlan.events,
      };
    } catch (error) {
      // The normal historical-import recovery contract intentionally leaves a
      // manifest-activated plan for retry. Once a cross-plan edge is part of
      // the request, roll back every activated artifact so plan and edge never
      // become independently durable.
      if (importedCrossPlan.artifacts.length > 0) {
        for (const artifact of [...importedCrossPlan.artifacts].reverse()) {
          const targetAbsolute = path.resolve(repoRoot, artifact.ref);
          if (artifact.originalBytes.length > 0) {
            await atomicWrite(targetAbsolute, artifact.originalBytes);
          } else {
            await rm(targetAbsolute, { force: true });
          }
        }
        await atomicWrite(path.resolve(repoRoot, MANIFEST_REF), canonicalLine(originalManifest));
        await rm(finalBaseAbsolute, { recursive: true, force: true });
        await rm(transactionAbsolute, { recursive: true, force: true });
      }
      throw error;
    }
  }, { onProtocolStage: options.onProtocolStage });
}

export async function initializeTodoStore(options = {}) {
  requireWriter(options.writer, 'g4-migration');
  const repoRoot = path.resolve(options.repoRoot ?? process.cwd());
  if (!Array.isArray(options.plans) || options.plans.length === 0) throw new TypeError('plans required');
  return withLock(repoRoot, async () => {
    try { await lstat(path.resolve(repoRoot, MANIFEST_REF)); fail('STORE_WRITE_CONFLICT', 'store_already_exists'); }
    catch (error) { if (error instanceof TodoStoreError) throw error; if (error?.code !== 'ENOENT') throw error; }
    const members = [];
    for (const entry of options.plans) {
      const plan = buildTodoPlan(entry.plan);
      verifyPlanNarrativeAnchors(repoRoot, plan);
      const genesis = buildPlanGenesis(plan, entry.genesis);
      const base = `${STORE_ROOT_REF}/plans/${plan.plan_key}/${plan.plan_version}`;
      const planRef = `${base}/plan.json`; const journalRef = `${base}/journal/active.jsonl`; const snapshotRef = `${base}/snapshot.json`;
      await atomicWrite(path.resolve(repoRoot, planRef), canonicalLine(plan));
      await atomicWrite(path.resolve(repoRoot, journalRef), canonicalLine(genesis));
      const snapshot = snapshotFor(plan, [genesis], replay(plan, [genesis], { now: options.now ? new Date(options.now) : new Date() }));
      await atomicWrite(path.resolve(repoRoot, snapshotRef), canonicalLine(snapshot));
      members.push({ plan_key: plan.plan_key, active_plan_version: plan.plan_version, plan_ref: planRef,
        journal_ref: journalRef, snapshot_ref: snapshotRef, topology_digest: plan.topology_digest,
        journal_head_digest: genesis.event_digest });
    }
    members.sort((left, right) => left.plan_key < right.plan_key ? -1 : left.plan_key > right.plan_key ? 1 : 0);
    const manifest = { schema: 'lattice.todo_manifest.v1', project_id: options.projectId,
      repositories: options.repositories, members, manifest_digest: '' };
    manifest.manifest_digest = todoSelfDigest(manifest, 'manifest_digest');
    if (!validateTodoManifest(manifest)) throw new TypeError('manifest input violates lattice.todo_manifest.v1');
    // Activation is last: a crash before this point leaves the new store/version unpublished.
    await atomicWrite(path.resolve(repoRoot, MANIFEST_REF), canonicalLine(manifest));
    return readTodoStoreLocked({ repoRoot, now: options.now });
  }, { initialize: true });
}

async function prepareAuthoredStoreRoot(repoRoot, options) {
  const observed = await uninitializedStoreLayout(repoRoot);
  if (observed.unsafeParent) fail('STORE_INCONSISTENT', 'unsafe_lattice_root');
  if (!observed.uninitialized) fail('STORE_WRITE_CONFLICT', 'store_already_exists');
  if (observed.identity === null) return;
  const root = path.join(repoRoot, STORE_ROOT_REF);
  try { await withLock(repoRoot, async () => {
    const fresh = await uninitializedStoreLayout(repoRoot);
    if (!sameDirectoryIdentity(observed.identity, fresh.identity)) {
      fail('STORE_WRITE_CONFLICT', 'authoring_activation_path_changed');
    }
    if (!fresh.uninitialized) fail('STORE_WRITE_CONFLICT', 'store_already_exists');
    const notes = path.join(root, 'notes');
    const notesIdentity = await lstat(notes).catch((error) => {
      if (error?.code !== 'ENOENT') throw error;
      return null;
    });
    if (notesIdentity !== null) {
      await withStoreLock({ lockPath: path.join(notes, '.write.lock'), createParent: false }, async () => {
        if (!sameDirectoryIdentity(notesIdentity, await lstat(notes))
          || !await transientStoreDirectory(notes, false)) {
          fail('STORE_WRITE_CONFLICT', 'authoring_activation_path_changed');
        }
      });
      if (!sameDirectoryIdentity(notesIdentity, await lstat(notes))) {
        fail('STORE_WRITE_CONFLICT', 'authoring_activation_path_changed');
      }
      try { await rmdir(notes); }
      catch (error) {
        if (!['ENOTEMPTY', 'EEXIST'].includes(error?.code)) throw error;
        throw new StoreLockError('store_locked', path.join(notes, '.write.lock'), {
          next_action: `Confirm no writer before clearing abandoned host-local note lock residue in ${notes}`,
        });
      }
    }
    // Acks of the store that is gone name notices that cannot open again; losing them is redelivery at most.
    const notices = path.join(root, 'notices');
    const noticesIdentity = await lstat(notices).catch((error) => {
      if (error?.code !== 'ENOENT') throw error;
      return null;
    });
    if (noticesIdentity !== null) {
      await withStoreLock({ lockPath: path.join(notices, '.write.lock'), createParent: false }, async () => {
        if (!sameDirectoryIdentity(noticesIdentity, await lstat(notices))
          || !await transientStoreDirectory(notices, false, true)) {
          fail('STORE_WRITE_CONFLICT', 'authoring_activation_path_changed');
        }
        for (const name of await readdir(notices)) {
          if (NOTICE_ACK_RESIDUE.test(name)) await rm(path.join(notices, name), { force: true });
        }
      });
      try { await rmdir(notices); }
      catch (error) {
        if (!['ENOTEMPTY', 'EEXIST'].includes(error?.code)) throw error;
        throw new StoreLockError('store_locked', path.join(notices, '.write.lock'), {
          next_action: `Confirm no writer before clearing abandoned host-local notice lock residue in ${notices}`,
        });
      }
    }
    await protocolStage(options, 'authoring_residue_locked');
  }); } catch (error) {
    const gone = (await uninitializedStoreLayout(repoRoot)).identity === null;
    if (gone && error instanceof TodoStoreError
      && ['store_locked', 'artifact_missing', 'store_uninitialized'].includes(error.detail.reason)) return;
    throw error;
  }
  await protocolStage(options, 'authoring_residue_released');
  const fresh = await uninitializedStoreLayout(repoRoot);
  if (fresh.identity === null && fresh.uninitialized) return;
  if (!sameDirectoryIdentity(observed.identity, fresh.identity)) {
    if (!fresh.uninitialized) fail('STORE_WRITE_CONFLICT', 'store_bootstrap_raced');
    fail('STORE_WRITE_CONFLICT', 'authoring_activation_path_changed');
  }
  const busy = () => fail('STORE_WRITE_CONFLICT', 'store_locked', {
    lock_path: path.join(root, '.write.lock'),
    next_action: `Retry after writers exit; confirm no writer before manually clearing unidentified host-local residue in ${root}`,
  });
  if (!fresh.uninitialized) fail('STORE_WRITE_CONFLICT', 'store_already_exists');
  const entries = await readdir(root).catch((error) => {
    if (error?.code !== 'ENOENT') throw error;
    return null;
  });
  if (entries === null) return;
  if (entries.length !== 0) busy();
  try { await rmdir(root); }
  catch (error) {
    if (['ENOTEMPTY', 'EEXIST'].includes(error?.code)) busy();
    if (error?.code === 'ENOENT') return;
    throw error;
  }
  await fsyncDirectory(path.dirname(root));
}

async function withInitialStoreLocks(stage, currentRoot, callback) {
  await mkdir(path.join(stage, 'notes'));
  const lockOptions = (relative) => ({
    lockPath: path.join(stage, relative), createParent: false,
    releasePath: async () => {
      const root = await currentRoot();
      return root === null ? null : path.join(root, relative);
    },
  });
  return withStoreLock(lockOptions('.write.lock'), () => (
    withStoreLock(lockOptions('notes/.write.lock'), callback)
  ));
}

/** G5-only initial authoring transaction. Store membership appears by one final directory rename. */
const CHART_META_REF = '.lattice/chart.json';
// Protects the chart meta read: it holds a name and creator only, so a larger file is not one this Store wrote.
const CHART_META_MAX_BYTES = 65_536;
const CHART_META_PATCH_KEYS = ['name', 'created_by', 'repo', 'no_code_lanes'];

/** The recorded chart identity, or null when `.lattice/chart.json` does not exist. */
async function readChartMetaRecord(repoRoot) {
  const absolute = path.join(repoRoot, CHART_META_REF);
  const invalid = () => fail('STORE_INCONSISTENT', 'chart_meta_invalid', { ref: CHART_META_REF });
  let bytes;
  try {
    const state = await lstat(absolute);
    if (state.isSymbolicLink() || !state.isFile() || state.size > CHART_META_MAX_BYTES) invalid();
    bytes = normalizeCheckoutEol(await readFile(absolute));
  } catch (error) {
    if (error instanceof TodoStoreError) throw error;
    if (error?.code === 'ENOENT') return null;
    if (error?.code === 'ENOTDIR') invalid();
    throw error;
  }
  let value;
  try { value = JSON.parse(decodeUtf8(bytes, 'STORE_INCONSISTENT', 'chart_meta_invalid')); }
  catch (error) { if (error instanceof TodoStoreError) throw error; invalid(); }
  rejectNewerTodoSchema(value, 'chart_meta', CHART_META_REF);
  if (!validateTodoChartMeta(value)) invalid();
  return value;
}

const chartMetaView = (record) => ({ name: record?.name ?? null, created_by: record?.created_by ?? null,
  created_at: record?.created_at ?? null, repo: record?.repo ?? null, no_code_lanes: record?.no_code_lanes ?? [] });

/**
 * a101 K4: chart identity `.lattice/chart.json` (dfd-charts-read). Read only, no lock, no Store needed: a missing file
 * reads all null; a malformed one STORE_INCONSISTENT/chart_meta_invalid; a newer schema UNSUPPORTED_SCHEMA.
 */
export async function readTodoChartMeta({ repoRoot = process.cwd() } = {}) {
  return chartMetaView(await readChartMetaRecord(path.resolve(repoRoot)));
}

/**
 * a101 K4: patch {name?, created_by?, repo?, no_code_lanes?} (absent key = keep; `no_code_lanes` replaces the list). `created_by` applies only while unrecorded and
 * `created_at` is stamped when the file is first created: the creator is never overwritten. Works before the first plan
 * (creates `.lattice/`). The read-modify-write holds `.lattice/.chart.write.lock` so two writers cannot both see an
 * unrecorded creator (identified lock, proven-dead recovery). Name rules are the CLI's.
 */
export async function writeTodoChartMeta({ repoRoot = process.cwd(), patch = {} } = {}) {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)
    || Object.keys(patch).some((key) => !CHART_META_PATCH_KEYS.includes(key))) {
    throw new TypeError('chart meta patch invalid');
  }
  const root = path.resolve(repoRoot);
  const latticeRoot = path.join(root, '.lattice');
  const parent = await lstat(latticeRoot).catch((error) => {
    if (error?.code !== 'ENOENT') throw error;
    return null;
  });
  if (parent === null) {
    await mkdir(latticeRoot, { mode: 0o700 }).catch((error) => { if (error?.code !== 'EEXIST') throw error; });
  } else if (parent.isSymbolicLink() || !parent.isDirectory()) {
    fail('STORE_INCONSISTENT', 'unsafe_lattice_root');
  }
  try {
    return await withStoreLock({ lockPath: path.join(latticeRoot, '.chart.write.lock'), createParent: false,
      waitMs: LOCK_WAIT_MS }, async () => {
      const current = await readChartMetaRecord(root);
      const next = {
        schema: TODO_CHART_META_SCHEMA,
        name: 'name' in patch ? patch.name : current?.name ?? null,
        created_by: current?.created_by ?? patch.created_by ?? null,
        created_at: current === null ? new Date().toISOString() : current.created_at,
        repo: 'repo' in patch ? patch.repo : current?.repo ?? null,
      };
      // The list is stored only when non-empty; the patch value replaces it (sorted, unique).
      const lanes = 'no_code_lanes' in patch ? patch.no_code_lanes : current?.no_code_lanes ?? [];
      if (!Array.isArray(lanes)) throw new TypeError('chart meta patch invalid');
      if (lanes.length > 0) next.no_code_lanes = 'no_code_lanes' in patch ? [...new Set(lanes)].sort() : lanes;
      if (!validateTodoChartMeta(next)) throw new TypeError('chart meta patch invalid');
      if (current !== null && canonicalizeTodoArtifact(next) === canonicalizeTodoArtifact(current)) {
        return { meta: chartMetaView(current), unchanged: true };
      }
      await atomicWrite(path.join(root, CHART_META_REF), canonicalLine(next));
      return { meta: chartMetaView(next), unchanged: false };
    });
  } catch (error) {
    if (error instanceof StoreLockError) fail('STORE_WRITE_CONFLICT', error.reason, error.detail);
    throw error;
  }
}

export async function initializeAuthoredTodoStore(options = {}) {
  return withTodoOperation(options, initializeAuthoredTodoStoreUnderOperation, true);
}

async function initializeAuthoredTodoStoreUnderOperation(options) {
  requireWriter(options.writer, 'g5-authoring');
  const repoRoot = path.resolve(options.repoRoot ?? process.cwd());
  const optionKeys = [
    'repoRoot', 'writer', 'projectId', 'repositories', 'plan', 'genesis',
    ...(options.chartCreator === undefined ? [] : ['chartCreator']),
    ...(options.operation === undefined ? [] : ['operation']),
  ];
  const allowedOptions = options.featureChain === undefined ? optionKeys : [...optionKeys, 'featureChain'];
  if (!(exactRecord(options, allowedOptions)
    || (exactRecord(options, [...allowedOptions, 'onProtocolStage'])
      && typeof options.onProtocolStage === 'function'))
    || options.projectId !== options.plan?.project_id
    || options.plan?.predecessor_plan_digest !== null) {
    throw new TypeError('authored store initialization input invalid');
  }
  const plan = buildTodoPlan(options.plan);
  const backchain = boundPlanBackchain(plan, options.featureChain);
  verifyPlanNarrativeAnchors(repoRoot, plan);
  const genesis = buildPlanGenesis(plan, options.genesis);
  const tasks = replay(plan, [genesis]);
  validateMergedGraph([{ plan }], undefined, { newPlanKey: plan.plan_key });
  const snapshot = snapshotFor(plan, [genesis], tasks);
  const base = `plans/${plan.plan_key}/${plan.plan_version}`;
  const planRef = `${STORE_ROOT_REF}/${base}/plan.json`;
  const journalRef = `${STORE_ROOT_REF}/${base}/journal/active.jsonl`;
  const snapshotRef = `${STORE_ROOT_REF}/${base}/snapshot.json`;
  const descriptor = {
    plan_key: plan.plan_key, active_plan_version: plan.plan_version,
    plan_ref: planRef, journal_ref: journalRef, snapshot_ref: snapshotRef,
    topology_digest: plan.topology_digest, journal_head_digest: genesis.event_digest,
  };
  const manifest = {
    schema: 'lattice.todo_manifest.v1', project_id: options.projectId,
    repositories: options.repositories, members: [descriptor], manifest_digest: '',
  };
  manifest.manifest_digest = todoSelfDigest(manifest, 'manifest_digest');
  if (!validateTodoManifest(manifest)) throw new TypeError('manifest input violates lattice.todo_manifest.v1');

  const stage = path.join(repoRoot, `.lattice-todo-authoring-${process.pid}-${randomBytes(6).toString('hex')}`);
  const latticeRoot = path.join(repoRoot, '.lattice');
  const storeRoot = path.join(repoRoot, STORE_ROOT_REF);
  let createdLatticeRoot = false;
  let renamed = false;
  let activated = false;
  let stageIdentity = null;
  let latticeIdentity = null;
  const sameIdentity = sameDirectoryIdentity;
  await prepareAuthoredStoreRoot(repoRoot, options);
  await mkdir(stage, { mode: 0o700 });
  stageIdentity = await lstat(stage);
  let created;
  try {
    created = await withInitialStoreLocks(stage, async () => {
        const current = renamed ? storeRoot : stage;
        const identity = await lstat(current).catch((error) => {
          if (error?.code !== 'ENOENT') throw error;
          return null;
        });
        return sameIdentity(stageIdentity, identity) && identity.isDirectory() && !identity.isSymbolicLink()
          ? current : null;
    }, async () => {
      try {
        stageIdentity = await lstat(stage);
        await atomicWrite(path.join(stage, base, 'plan.json'), canonicalLine(plan));
        await atomicWrite(path.join(stage, base, 'journal', 'active.jsonl'), canonicalLine(genesis));
        await atomicWrite(path.join(stage, base, 'snapshot.json'), canonicalLine(snapshot));
        if (backchain !== null) await atomicWrite(path.join(stage, base, 'backchain.json'), canonicalLine(backchain));
        await atomicWrite(path.join(stage, 'manifest.json'), canonicalLine(manifest));

        try {
          const state = await lstat(latticeRoot);
          if (state.isSymbolicLink() || !state.isDirectory()) fail('STORE_INCONSISTENT', 'unsafe_lattice_root');
        } catch (error) {
          if (error instanceof TodoStoreError) throw error;
          if (error?.code !== 'ENOENT') throw error;
          try { await mkdir(latticeRoot, { mode: 0o700 }); createdLatticeRoot = true; }
          catch (race) { if (race?.code !== 'EEXIST') throw race; }
          await fsyncDirectory(repoRoot);
        }
        await ensureLatticeEolProtection(latticeRoot);
        latticeIdentity = await lstat(latticeRoot);
        const stagedBeforeRename = await lstat(stage);
        const parentBeforeRename = await lstat(latticeRoot);
        if (!sameIdentity(stageIdentity, stagedBeforeRename)
          || !sameIdentity(latticeIdentity, parentBeforeRename)
          || stagedBeforeRename.isSymbolicLink() || !stagedBeforeRename.isDirectory()
          || parentBeforeRename.isSymbolicLink() || !parentBeforeRename.isDirectory()) {
          fail('STORE_WRITE_CONFLICT', 'authoring_activation_path_changed');
        }
        try {
          await publishTodoOperation(options, path.join(storeRoot, 'manifest.json'), canonicalLine(manifest), 'plan', [plan], {
            publish: async () => {
              await rename(stage, storeRoot);
              renamed = true;
              // A published scoped root can already prove a commit to an independent observer.
              if (options.operation) activated = true;
              await fsyncDirectory(latticeRoot);
            },
          });
        } catch (error) {
          if (['EEXIST', 'ENOTEMPTY'].includes(error?.code)) fail('STORE_WRITE_CONFLICT', 'store_bootstrap_raced');
          if (error?.code === 'EPERM') {
            const remainingStage = await lstat(stage).catch(() => null);
            if (sameIdentity(stageIdentity, remainingStage)
              && remainingStage.isDirectory() && !remainingStage.isSymbolicLink()) {
              const destination = await lstat(storeRoot).catch(() => null);
              if (destination !== null) {
                let complete = false;
                if (destination.isDirectory() && !destination.isSymbolicLink()) {
                  try {
                    await readArtifact(repoRoot, MANIFEST_REF, {
                      code: 'STORE_INCONSISTENT',
                      validate: validateTodoManifest,
                    });
                    complete = sameIdentity(destination, await lstat(storeRoot));
                  } catch { /* An unreadable manifest cannot prove a completed publisher. */ }
                }
                const reason = complete ? 'store_bootstrap_raced' : 'bootstrap_destination_incomplete';
                const layout = complete ? null : await uninitializedStoreLayout(repoRoot).catch(() => null);
                const nextAction = complete
                  ? `Read the published Store at ${storeRoot}; add further membership with a new plan key.`
                  : layout?.uninitialized
                    ? `Retry the same initial operation after the writer exits; transient residue at ${storeRoot} recovers automatically.`
                    : `Finish or restore the original bootstrap at ${storeRoot}, preserving existing data, then retry.`;
                throw Object.assign(new TodoStoreError('STORE_WRITE_CONFLICT', reason, reason, {
                  ref: STORE_ROOT_REF, cause: error.code, next_action: nextAction,
                }), { cause: error });
              }
            }
          }
          throw error;
        }
        if (typeof options.onProtocolStage === 'function') await options.onProtocolStage('authoring_renamed');
        const activatedStore = await lstat(storeRoot);
        const activatedParent = await lstat(latticeRoot);
        if (!sameIdentity(stageIdentity, activatedStore)
          || !sameIdentity(latticeIdentity, activatedParent)
          || activatedStore.isSymbolicLink() || !activatedStore.isDirectory()
          || activatedParent.isSymbolicLink() || !activatedParent.isDirectory()) {
          fail('STORE_WRITE_CONFLICT', 'authoring_activation_path_changed');
        }
        const store = await readTodoStoreView({ repoRoot });
        const member = store.members[0];
        if (store.project_id !== options.projectId || store.members.length !== 1
          || store.snapshot_stale !== false || member?.journal?.events?.length !== 1
          || canonicalizeTodoArtifact(store.manifest) !== canonicalizeTodoArtifact(manifest)
          || canonicalizeTodoArtifact(member?.descriptor) !== canonicalizeTodoArtifact(descriptor)
          || canonicalizeTodoArtifact(member?.plan) !== canonicalizeTodoArtifact(plan)
          || canonicalizeTodoArtifact(member?.journal?.events?.[0]) !== canonicalizeTodoArtifact(genesis)
          || canonicalizeTodoArtifact(member?.snapshot) !== canonicalizeTodoArtifact(snapshot)) {
          fail('STORE_WRITE_CONFLICT', 'authoring_activation_verification_failed');
        }
        activated = true;
        return store;
      } finally {
        if (renamed && !activated) {
          try {
            const currentParent = await lstat(latticeRoot);
            const currentStore = await lstat(storeRoot);
            if (sameIdentity(latticeIdentity, currentParent) && sameIdentity(stageIdentity, currentStore)
              && !currentParent.isSymbolicLink() && currentParent.isDirectory()
              && !currentStore.isSymbolicLink() && currentStore.isDirectory()) {
              await rm(storeRoot, { recursive: true, force: true });
              await fsyncDirectory(latticeRoot);
            }
          } catch (error) {
            if (!['ENOENT', 'ENOTDIR'].includes(error?.code)) throw error;
          }
        }
        const published = await lstat(storeRoot).catch((error) => {
          if (error?.code !== 'ENOENT') throw error;
          return null;
        });
        if (!activated && createdLatticeRoot && published === null) {
          // 自分で作ったroot直下の同梱.gitattributesを先に消さないとrmdirがENOTEMPTYで残る。
          await rm(path.join(latticeRoot, '.gitattributes'), { force: true });
          try { await rmdir(latticeRoot); }
          catch (error) { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error?.code)) throw error; }
        }
      }
    });
  } catch (error) {
    if (error instanceof StoreLockError) fail('STORE_WRITE_CONFLICT', error.reason, error.detail);
    throw error;
  } finally {
    if (!renamed) {
      const currentStage = await lstat(stage).catch((error) => {
        if (error?.code !== 'ENOENT') throw error;
        return null;
      });
      if (sameIdentity(stageIdentity, currentStage) && currentStage.isDirectory() && !currentStage.isSymbolicLink()) {
        await rm(stage, { recursive: true, force: true });
      }
    }
  }
  // a101 K4: the creating run is the chart's creator (only while unrecorded). After activation, so the rollback above
  // never meets chart.json; the Store is published, so a chart.json fault is the readers' finding, not this run's failure.
  try { await writeTodoChartMeta({ repoRoot, patch: { created_by: options.chartCreator ?? null } }); }
  catch (error) { if (!(error instanceof TodoStoreError)) throw error; }
  return created;
}
