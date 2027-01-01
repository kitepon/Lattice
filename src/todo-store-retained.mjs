// Store retained versions: compaction, retained plan versions, derived caches (task-added, plan-created-by).
// Part of the Store split (Issue #350); src/todo-store.mjs re-exports the public surface.
import { fsyncDirectory } from './fs-dir-sync.mjs';
import { sha256Bytes } from './hash-chain.mjs';
import { isTodoIdentifier, validateTodoPlan } from './todo-contracts.mjs';
import { validatePhaseTodoRevision, validateTodoRevision } from './todo-revision.mjs';
import { normalizeCheckoutEol } from './todo-store-view.mjs';
import { TODO_VERSION_COMPACT_FILE, buildVersionCompact, packVersionCompact, readVersionCompact, reconstructPlan, reconstructRevision } from './todo-version-compact.mjs';
import { memoByFileIdentity } from './todo-version-memo.mjs';
import { lstat, readFile, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { ARCHIVE_PLANS_REF, STORE_LOCK_HELD, STORE_ROOT_REF, atomicWrite, canonicalRepoRoot, ensureGeneratedDirectory, exactFileOrNull, fail, requireWriter, todoPlanFolderRef } from './todo-store-base.mjs';
import { listTodoArchivedPlanKeys, readTodoArchiveRecord } from './todo-store-archive.mjs';
import { isStoreTemporaryName, planScopedJournalRef, readArtifact, readJournal, readManifest, readPlanScopedJournal, readSegmentBytes } from './todo-store-journal.mjs';
import { CARRY_STATE_POLICIES, projectTodoCoordination } from './todo-store-replay.mjs';
import { withLock } from './todo-store-write.mjs';

/**
 * One retained version's plan identity `{plan, journalRef}` (plan = its plan/predecessor/topology digests), or null when
 * unreadable. perf-store: validated once per process per unchanged plan.json (todo-version-memo).
 */
async function retainedPlanVersion(repoRoot, base, version) {
  // m1: only the three digests stay in the memo; the record itself (a whole revision's migration) is dropped after the read.
  const identity = await memoByFileIdentity([path.resolve(repoRoot, base, version, TODO_VERSION_COMPACT_FILE)], async () => {
    const compact = await readCompactRecord(repoRoot, base, version, { verify: false }).catch(() => null);
    return compact === null ? null : { plan_digest: compact.plan_digest, predecessor_plan_digest: compact.predecessor_plan_digest,
      topology_digest: compact.topology_digest };
  });
  if (identity !== null) return { plan: identity, journalRef: `${base}/${version}/journal/active.jsonl` };
  const ref = `${base}/${version}/plan.json`;
  const plan = await memoByFileIdentity([path.resolve(repoRoot, ref)], async () => {
    const value = await readArtifact(repoRoot, ref, {
      code: 'STORE_INCONSISTENT', validate: validateTodoPlan, missing: true,
    }).catch(() => null);
    return value === null ? null : { plan_digest: value.plan_digest,
      predecessor_plan_digest: value.predecessor_plan_digest, topology_digest: value.topology_digest };
  });
  return plan === null ? null : { plan, journalRef: `${base}/${version}/journal/active.jsonl` };
}

/** b10: a retained version's compact record (see todo-version-compact), or null while it still holds its own files. */
async function readCompactRecord(repoRoot, base, version, { verify = true } = {}) {
  const directory = path.resolve(repoRoot, base, version);
  return readVersionCompact(directory, undefined, { verify })
    .catch(() => fail('STORE_INCONSISTENT', 'compact_record_invalid', { ref: `${base}/${version}/${TODO_VERSION_COMPACT_FILE}` }));
}

/** b10: one retained version's full `{plan, revision}` (revision null for a genesis version): its own files or its compact record. */
export async function readRetainedVersion(repoRoot, base, version, active, cache = new Map()) {
  if (version === active.plan_version) return { plan: active, revision: null };
  if (cache.has(version)) return cache.get(version);
  const plan = await readArtifact(repoRoot, `${base}/${version}/plan.json`, {
    code: 'STORE_INCONSISTENT', validate: validateTodoPlan, missing: true,
  });
  let result = null;
  if (plan !== null) {
    const revision = await readArtifact(repoRoot, `${base}/${version}/revision.json`, {
      code: 'STORE_INCONSISTENT', missing: true,
      validate: (value) => validateTodoRevision(value) || validatePhaseTodoRevision(value),
    }).catch(() => null);
    result = { plan, revision };
  } else {
    const record = await readCompactRecord(repoRoot, base, version);
    if (record !== null) {
      const anchor = await readRetainedVersion(repoRoot, base, record.anchor_plan_version, active, cache);
      if (anchor === null) fail('STORE_INCONSISTENT', 'compact_anchor_missing', { version });
      let rebuilt;
      try { rebuilt = reconstructPlan(record, anchor.plan); } catch { fail('STORE_INCONSISTENT', 'compact_plan_mismatch', { version }); }
      if (!validateTodoPlan(rebuilt)) fail('STORE_INCONSISTENT', 'compact_plan_invalid', { version });
      result = { plan: rebuilt, revision: reconstructRevision(record, rebuilt) };
    }
  }
  cache.set(version, result);
  return result;
}

/** A lock holder runs its own writes; the sweep instead takes the lock around each one. */
const HELD = (write) => write();
const ORIGINAL_FILES = ['plan.json', 'revision.json', 'snapshot.json'];
const SEALED_SEGMENT = /^\d{12}-\d{12}-[0-9a-f]{64}-([0-9a-f]{64})\.jsonl$/u;
const SKIP_DIRECTORY = '.lattice/generated/store-compact-skip';
const SKIP_SCHEMA = 'lattice.todo_compact_skip.v1';

const present = (file) => lstat(file).then(() => true, (error) => {
  if (error.code === 'ENOENT') return false;
  throw error;
});
const entries = (directory) => readdir(directory).catch((error) => {
  if (error.code === 'ENOENT') return [];
  throw error;
});
/** The reason a failure is reported under: the Store's own, else a file system refusal. */
const stopReason = (error) => error.detail?.reason ?? 'io_error';

/** What a fully compacted version still has to do: plain segments to pack, leftover originals and temporary files to remove. */
async function packWork(directory) {
  const journal = path.join(directory, 'journal');
  const segments = [];
  const leftovers = [];
  for (const name of await entries(directory)) {
    if (ORIGINAL_FILES.includes(name) || isStoreTemporaryName(name)) leftovers.push(path.join(directory, name));
  }
  for (const name of await entries(journal)) {
    if (name === 'active.jsonl') segments.push({ file: path.join(journal, name), digest: null });
    else if (isStoreTemporaryName(name)) leftovers.push(path.join(journal, name));
  }
  for (const name of await entries(path.join(journal, 'sealed'))) {
    const match = SEALED_SEGMENT.exec(name);
    if (match !== null) segments.push({ file: path.join(journal, 'sealed', name), digest: match[1] });
    else if (isStoreTemporaryName(name)) leftovers.push(path.join(journal, 'sealed', name));
  }
  return { segments, leftovers };
}

/**
 * Keep a superseded version's journal as gzip (`<name>.gz`), read back byte for byte. Reading and packing need no lock (the files
 * are immutable); `hold` covers each swap. A plain file is removed only once its `.gz` unpacks to the bytes read (and, for a
 * sealed segment, to the digest in its name) and is durable. Returns `{packed, stopped}`.
 */
async function packRetained(directory, hold, onProtocolStage = null) {
  const { segments, leftovers } = await packWork(directory);
  let packed = false;
  let stopped = null;
  for (const { file, digest } of segments) {
    const read = await exactFileOrNull(file);
    if (read === null) continue;
    const bytes = normalizeCheckoutEol(read);
    if (digest !== null && sha256Bytes(bytes) !== digest) { stopped = 'segment_digest_mismatch'; continue; }
    const gzipped = gzipSync(bytes, { level: 9 });
    if (!gunzipSync(gzipped).equals(bytes)) { stopped = 'segment_gzip_mismatch'; continue; }
    await hold(async () => {
      if (!await present(file)) return; // another compaction or an archive move got here first
      await atomicWrite(`${file}.gz`, gzipped);
      if (onProtocolStage) await onProtocolStage('compact_segment_written');
      await rm(file);
      await fsyncDirectory(path.dirname(file));
      packed = true;
    });
  }
  if (leftovers.length > 0) await hold(async () => {
    for (const file of leftovers) if (await present(file)) { await rm(file, { force: true }); packed = true; }
  });
  return { packed, stopped };
}

/**
 * b10: replace one superseded version's plan.json, revision.json and snapshot.json with one compact.json (reverse patch to its
 * successor `anchor`) and pack its journal; also finishes a compaction cut short after compact.json.gz. Returns
 * `{plan, previous, compacted, stopped}`: the version's own plan (the next anchor), its predecessor version, and why not.
 */
async function compactVersion(repoRoot, base, version, anchor, hold, onProtocolStage = null) {
  const directory = path.resolve(repoRoot, base, version);
  const planFile = path.join(directory, 'plan.json');
  const finish = async () => {
    await hold(async () => {
      if (!await present(directory)) return;
      for (const name of ORIGINAL_FILES) await rm(path.join(directory, name), { force: true });
      await fsyncDirectory(directory);
    });
    return (await packRetained(directory, hold, onProtocolStage)).stopped;
  };
  const record = await readCompactRecord(repoRoot, base, version);
  if (record !== null) {
    let plan;
    try { plan = reconstructPlan(record, anchor); } catch { return { stopped: 'compact_anchor_mismatch' }; }
    const stopped = await present(planFile) ? await finish() : null;
    return { plan, previous: record.predecessor_plan_version, compacted: false, stopped };
  }
  const retained = await readRetainedVersion(repoRoot, base, version, anchor).catch(() => null);
  if (retained === null) return { stopped: 'version_unreadable' };
  const built = buildVersionCompact({ retained: retained.plan, anchor, revision: retained.revision });
  if (built === null) return { stopped: 'round_trip_mismatch' };
  const bytes = packVersionCompact(built);
  let written = false;
  await hold(async () => {
    if (!await present(planFile)) return;
    await atomicWrite(path.join(directory, TODO_VERSION_COMPACT_FILE), bytes);
    written = true;
  });
  const stopped = written ? await finish() : null;
  return { plan: retained.plan, previous: built.predecessor_plan_version, compacted: written, stopped };
}

/**
 * The hook after every successor write: compacts and packs only the direct predecessor the write superseded. Lock held by the
 * caller. History stays: the three digests, the revision and the exact plan and journal rebuild.
 */
export async function compactSupersededVersions(repoRoot, member) {
  const version = member.revision?.predecessor?.plan_version ?? null;
  if (version === null) return;
  const base = `${STORE_ROOT_REF}/plans/${member.plan.plan_key}`;
  // Already compacted and nothing cut short: nothing to do.
  if (await present(path.resolve(repoRoot, base, version, TODO_VERSION_COMPACT_FILE))
    && !await present(path.resolve(repoRoot, base, version, 'plan.json'))) return;
  await compactVersion(repoRoot, base, version, member.plan, HELD);
}

/**
 * One plan's folder, its active plan, that plan's predecessor version and the other version folders, without reading its journal;
 * null when a working plan has left the manifest (archived meanwhile: the next call walks it there). A working plan is read under
 * one hold, so a revision landing during the sweep neither removes the active plan read here nor shows up as a superseded folder.
 */
async function sweepTarget(repoRoot, planKey, archived) {
  const working = `${STORE_ROOT_REF}/plans/${planKey}`;
  const base = archived ? `${ARCHIVE_PLANS_REF}/${planKey}` : working;
  const record = archived ? await readTodoArchiveRecord(repoRoot, base) : null;
  // A removed plan has nothing to compact (dfd-store-offload.md).
  if (archived && record.state !== 'archived') return null;
  const descriptor = archived ? record.descriptor
    : (await readManifest(repoRoot)).members.find(({ plan_key: key }) => key === planKey);
  if (descriptor === undefined) return null;
  const planRef = `${base}${descriptor.plan_ref.slice(working.length)}`;
  const active = await readArtifact(repoRoot, planRef, { code: 'STORE_INCONSISTENT', validate: validateTodoPlan });
  const revision = await readArtifact(repoRoot, `${path.posix.dirname(planRef)}/revision.json`, {
    code: 'STORE_INCONSISTENT', missing: true, validate: (value) => validateTodoRevision(value) || validatePhaseTodoRevision(value),
  });
  const versions = (await readdir(path.resolve(repoRoot, base), { withFileTypes: true }))
    .filter((item) => item.isDirectory() && item.name !== active.plan_version && isTodoIdentifier(item.name))
    .map(({ name }) => name).sort();
  return { base, active, versions, previous: revision?.predecessor?.plan_version ?? null };
}

/**
 * The sweep of one plan: the chain walk for versions that still hold plan.json (without the lock; `hold` covers each write), then
 * the journal pack of every fully compacted version. A version the walk cannot compact is marked so that later calls report it
 * without walking again; `retry` ignores the marks.
 */
async function sweepPlan(repoRoot, planKey, { base, active, versions, previous }, { hold, budget, retry, onProtocolStage }) {
  const entry = { plan_key: planKey, compacted: 0, packed: 0, stopped: null, next_version: null };
  const stop = (reason, version) => { if (entry.stopped === null) Object.assign(entry, { stopped: reason, next_version: version }); };
  const directory = (version) => path.resolve(repoRoot, base, version);
  const pending = new Set();
  for (const version of versions) if (await present(path.join(directory(version), 'plan.json'))) pending.add(version);
  const marked = (await readDerivedPlanCache(repoRoot, SKIP_DIRECTORY, SKIP_SCHEMA, planKey))?.versions ?? {};
  const skipped = {};
  if (!retry) for (const [version, reason] of Object.entries(marked)) {
    if (pending.delete(version)) { skipped[version] = reason; stop(reason, version); }
  }

  let anchor = active;
  let version = previous;
  let failure = 'outside_chain';
  let walkedOut = true;
  for (let steps = 0; pending.size > 0 && version !== null && steps <= versions.length; steps += 1) {
    if (pending.has(version) && budget.left <= 0) { budget.more = true; stop('limit', version); walkedOut = false; break; }
    let result;
    try { result = await compactVersion(repoRoot, base, version, anchor, hold, onProtocolStage); } catch (error) {
      if (error.code === 'STORE_WRITE_CONFLICT') throw error;
      // A broken record is a property of the version; a refused write or remove is not, so it is not marked.
      if (stopReason(error) !== 'compact_record_invalid') { stop(stopReason(error), version); walkedOut = false; break; }
      result = { stopped: 'compact_record_invalid' };
    }
    if (result.plan === undefined) {
      // The plan was archived or removed mid-walk: its files are gone, which says nothing about the version.
      if (!await hold(() => present(path.resolve(repoRoot, base, active.plan_version)))) walkedOut = false;
      else { failure = result.stopped; stop(failure, version); }
      break;
    }
    if (result.stopped !== null) stop(result.stopped, version);
    if (result.compacted) { entry.compacted += 1; budget.left -= 1; }
    pending.delete(version);
    anchor = result.plan;
    version = result.previous;
  }
  if (walkedOut) {
    for (const unreached of pending) { skipped[unreached] = failure; stop(failure, unreached); }
    if (JSON.stringify(skipped) !== JSON.stringify(marked)) {
      await publishDerivedPlanCache(repoRoot, SKIP_DIRECTORY, { schema: SKIP_SCHEMA, plan_key: planKey, versions: skipped })
        .catch(() => {}); // derived: a lost mark is one more walk
    }
  }

  for (const retained of versions) {
    try {
      const at = directory(retained);
      if (!await present(path.join(at, TODO_VERSION_COMPACT_FILE)) || await present(path.join(at, 'plan.json'))) continue;
      const { segments, leftovers } = await packWork(at);
      if (segments.length === 0 && leftovers.length === 0) continue;
      if (budget.left <= 0) { budget.more = true; stop('limit', retained); break; }
      const result = await packRetained(at, hold, onProtocolStage);
      if (result.packed) { entry.packed += 1; budget.left -= 1; }
      if (result.stopped !== null) stop(result.stopped, retained);
    } catch (error) {
      if (error.code === 'STORE_WRITE_CONFLICT') throw error;
      stop(stopReason(error), retained);
    }
  }
  return entry;
}

/**
 * b10: `lattice todo compact`: compact and pack the superseded versions of every plan (or `planKey`), working and archived, at most
 * `limit` versions per call. The Store lock is taken once to list the plans, once per working plan to read it and then once per write, so a hold does not grow with
 * the number of versions. `more` says the limit ended the call.
 */
export async function compactTodoVersions(options = {}) {
  requireWriter(options.writer, 'g5-authoring');
  const repoRoot = await canonicalRepoRoot(path.resolve(options.repoRoot ?? process.cwd()));
  const hold = async (write) => {
    let started;
    try {
      return await withLock(repoRoot, async () => { started = Date.now(); return write(); }, { lockCapability: options[STORE_LOCK_HELD] });
    } finally { if (options.onLockHold && started !== undefined) options.onLockHold(Date.now() - started); }
  };
  const { manifest, archived } = await hold(async () => ({ manifest: await readManifest(repoRoot),
    archived: await listTodoArchivedPlanKeys(repoRoot) }));
  const working = manifest.members.map(({ plan_key: key }) => key);
  const targets = [...working.map((planKey) => ({ planKey, archived: false })),
    ...archived.filter((key) => !working.includes(key)).map((planKey) => ({ planKey, archived: true }))]
    .filter(({ planKey }) => options.planKey === undefined || planKey === options.planKey);
  const budget = { left: options.limit ?? Infinity, more: false };
  const plans = [];
  for (const target of targets) {
    if (budget.more) break;
    let entry;
    try {
      const read = () => sweepTarget(repoRoot, target.planKey, target.archived);
      // Nothing publishes a version into an archived plan, so only a working one needs the lock.
      const found = target.archived ? await read() : await hold(read);
      if (found === null) continue;
      entry = await sweepPlan(repoRoot, target.planKey, found,
        { hold, budget, retry: options.planKey !== undefined, onProtocolStage: options.onProtocolStage });
    } catch (error) {
      if (error.code === 'STORE_WRITE_CONFLICT') throw error;
      entry = { plan_key: target.planKey, compacted: 0, packed: 0, stopped: stopReason(error), next_version: null };
    }
    if (target.archived) {
      if (entry.compacted === 0 && entry.packed === 0 && entry.stopped === null) continue;
      entry.archived = true;
    }
    plans.push(entry);
  }
  return { schema: 'lattice.todo_compact_result.v1', project_id: manifest.project_id, plans, more: budget.more };
}

const COORDINATION_CACHE_DIRECTORY = '.lattice/generated/store-inherited-coordination';
const COORDINATION_CACHE_SCHEMA = 'lattice.todo_inherited_coordination_cache.v1';

async function retainedVersionNames(repoRoot, base, activePlan) {
  let names = [];
  try { names = await readdir(path.resolve(repoRoot, base)); } catch { /* no retained versions */ }
  return names.filter((version) => version !== activePlan.plan_version && isTodoIdentifier(version));
}

/** The plan's other retained versions, by plan digest (unreadable ones are skipped). */
export async function retainedPlanVersions(repoRoot, activePlan) {
  const base = await todoPlanFolderRef(repoRoot, activePlan.plan_key);
  const byDigest = new Map();
  for (const version of await retainedVersionNames(repoRoot, base, activePlan)) {
    const retained = await retainedPlanVersion(repoRoot, base, version);
    if (retained !== null) byDigest.set(retained.plan.plan_digest, retained);
  }
  return byDigest;
}

/**
 * The plan's retained versions by plan digest, opened one at a time and only as far as a walk asks. `previousVersion` (the
 * direct predecessor's folder, when the caller's revision names it) is tried first, so a walk that ends at a cached
 * predecessor opens that one version however many the plan holds.
 */
async function retainedVersionFinder(repoRoot, activePlan, previousVersion = null) {
  const base = await todoPlanFolderRef(repoRoot, activePlan.plan_key);
  const names = (await retainedVersionNames(repoRoot, base, activePlan))
    .sort((left, right) => (right === previousVersion) - (left === previousVersion));
  const byDigest = new Map();
  let scanned = 0;
  const find = async (digest) => {
    while (!byDigest.has(digest) && scanned < names.length) {
      const retained = await retainedPlanVersion(repoRoot, base, names[scanned]);
      scanned += 1;
      if (retained !== null) byDigest.set(retained.plan.plan_digest, retained);
    }
    return byDigest.get(digest);
  };
  return { size: names.length, find };
}

/**
 * a35: the coordination declaration belongs to the plan, not to one version (ADR 0160 Decision 2).
 * A revision does not copy the declaration into the new plan-scoped chain, so a version that has not declared its own reads the
 * newest declaration along its retained predecessors. Read only: nothing is copied into the new chain.
 * An unreadable predecessor ends the walk as undeclared, which is what the version showed before a35.
 * A complete walk (a declaration found, or the first version reached) is kept in the derived
 * `.lattice/generated/store-inherited-coordination/<plan_key>.json` under the predecessor it started from (superseded versions
 * no longer change), so later reads open no version, and a read after further revisions stops at that predecessor.
 * Not written when `persist` is false; an interrupted walk is never written.
 */
export async function inheritedTodoCoordination(repoRoot, plan, { previousVersion = null, persist = true } = {}) {
  const head = plan.predecessor_plan_digest;
  if (!head) return null;
  const cached = await readDerivedPlanCache(repoRoot, COORDINATION_CACHE_DIRECTORY, COORDINATION_CACHE_SCHEMA, plan.plan_key);
  if (cached?.head_plan_digest === head) return cached.coordination;
  const keep = async (coordination) => {
    if (persist) await publishDerivedPlanCache(repoRoot, COORDINATION_CACHE_DIRECTORY, { schema: COORDINATION_CACHE_SCHEMA,
      plan_key: plan.plan_key, head_plan_digest: head, coordination }).catch(() => {}); // derived: a lost write is a later walk
    return coordination;
  };
  const versions = await retainedVersionFinder(repoRoot, plan, previousVersion);
  for (let digest = head, steps = 0; digest && steps < versions.size; steps += 1) {
    if (cached?.head_plan_digest === digest) return keep(cached.coordination);
    const predecessor = await versions.find(digest);
    if (predecessor === undefined) return null;
    const declared = await memoByFileIdentity([path.resolve(repoRoot, planScopedJournalRef(predecessor.journalRef))],
      () => readPlanScopedJournal(repoRoot, predecessor.journalRef, { verify: false })
        .then((chain) => projectTodoCoordination(chain.events), () => undefined), 'read');
    if (declared === undefined) return null;
    if (declared !== null) return keep(declared);
    digest = predecessor.plan.predecessor_plan_digest;
    if (!digest) return keep(null);
  }
  return null;
}

/**
 * blockers-carry (Ludmila agreed): for each of `taskIds` (blocked, no block event in this version), the block event in
 * effect when it was carried blocked, from the retained predecessor journals along predecessor_plan_digest (walked
 * once per member). Follows a carry only when it carried the task blocked. Read only; a missing version, an uncarried
 * or non-blocked carry, or any read error leaves the task null.
 */
export async function readTodoCarriedBlocks({ repoRoot = process.cwd(), member, taskIds }) {
  const found = new Map(taskIds.map((id) => [id, null]));
  const carriedBlocked = (genesis, id) => (genesis?.state_migration ?? []).find((migration) => migration.to_task_id === id
    && CARRY_STATE_POLICIES.includes(migration.state_policy) && migration.state?.status === 'blocked')?.from_task_id ?? null;
  if (!member.plan.predecessor_plan_digest || taskIds.length === 0) return found;
  try {
    const byDigest = await retainedPlanVersions(repoRoot, member.plan);
    let open = new Map(taskIds.map((id) => [id, carriedBlocked(member.journal.events[0], id)]).filter(([, from]) => from));
    for (let digest = member.plan.predecessor_plan_digest, steps = 0; open.size > 0 && digest && steps < byDigest.size; steps += 1) {
      const predecessor = byDigest.get(digest);
      if (predecessor === undefined) break;
      const { events } = await readJournal(repoRoot, predecessor.journalRef);
      const next = new Map();
      for (const [taskId, id] of open) {
        const block = events.findLast((event) => event.kind === 'block' && event.task_id === id);
        if (block !== undefined) found.set(taskId, block);
        else if (carriedBlocked(events[0], id)) next.set(taskId, carriedBlocked(events[0], id));
      }
      open = next;
      digest = predecessor.plan.predecessor_plan_digest;
    }
  } catch { /* an unreadable predecessor leaves the remaining tasks null */ }
  return found;
}

/**
 * A retained version's genesis, shape-only (a read never re-validates history, k4): the first line of its first journal
 * segment (a sealed one when the journal was split, else the active file, plain or gzip-packed). Null when unreadable.
 */
async function readRetainedFirstEvent(repoRoot, journalRef) {
  const directory = path.posix.dirname(journalRef);
  const sealed = (await readdir(path.resolve(repoRoot, directory, 'sealed')).catch(() => []))
    .filter((name) => !isStoreTemporaryName(name)).map((name) => name.replace(/\.gz$/u, '')).sort()[0];
  const bytes = await readSegmentBytes(repoRoot, sealed === undefined ? journalRef : path.posix.join(directory, 'sealed', sealed));
  // The line's weight is `state_migration` (one state per task); canonical keys put it after everything this needs, so cut it off unparsed.
  const end = bytes.indexOf('\n');
  const cut = bytes.indexOf(',"state_migration":', 0, 'utf8');
  return JSON.parse(cut >= 0 && cut < end ? `${bytes.toString('utf8', 0, cut)}}` : bytes.toString('utf8', 0, end));
}

async function readRetainedGenesis(repoRoot, journalRef) {
  return taskAddedGenesis(await readRetainedFirstEvent(repoRoot, journalRef));
}

/** What the added-by walk needs of a plan_genesis: `{at, agent, predecessor, moves}`, or null when it is not one. */
function taskAddedGenesis(event) {
  const moves = event?.payload?.task_migration;
  if (event?.kind !== 'plan_genesis' || typeof event.recorded_at !== 'string' || !Array.isArray(moves)) return null;
  return { at: event.recorded_at, agent: typeof event.actor?.agent === 'string' ? event.actor.agent : null,
    predecessor: event.payload.predecessor_plan_digest ?? null, moves };
}

const TASK_ADDED_CACHE_DIRECTORY = '.lattice/generated/store-task-added';
const TASK_ADDED_CACHE_SCHEMA = 'lattice.todo_task_added_cache.v2';

/**
 * A derived per-plan cache file `<directory>/<plan_key>.json` (a body plus its `cache_digest`), or null for any miss: absent,
 * unreadable, wrong schema or plan, bad digest. Derived data is never truth: a miss is a recomputation (n3, w2).
 */
export async function readDerivedPlanCache(root, directory, schema, planKey) {
  try {
    const bytes = await readFile(path.resolve(root, directory, `${planKey}.json`));
    const { cache_digest: digest, ...body } = JSON.parse(bytes.toString('utf8'));
    return body.schema === schema && body.plan_key === planKey && digest === sha256Bytes(Buffer.from(JSON.stringify(body), 'utf8')) ? body : null;
  } catch { return null; }
}

/** Atomically writes `body` (with `schema` and `plan_key`) as the derived cache of its plan. Callers ignore a failure: a lost write is a later recomputation. */
export async function publishDerivedPlanCache(repoRoot, directory, body) {
  const root = await canonicalRepoRoot(repoRoot); // macOS tmp is a symlink: ensureGeneratedDirectory wants the real path
  const ref = `${directory}/${body.plan_key}.json`;
  await ensureGeneratedDirectory(root, ref);
  const text = JSON.stringify(body);
  await atomicWrite(path.resolve(root, ref), Buffer.from(`${text.slice(0, -1)},"cache_digest":"${sha256Bytes(Buffer.from(text, 'utf8'))}"}`, 'utf8'));
}

/** The cached `task_id -> [at, agent] | null` of one plan head, or null for any miss. */
async function readTaskAddedCache(root, planKey) {
  const body = await readDerivedPlanCache(root, TASK_ADDED_CACHE_DIRECTORY, TASK_ADDED_CACHE_SCHEMA, planKey);
  if (body === null || typeof body.head_plan_digest !== 'string' || body.tasks === null || typeof body.tasks !== 'object') return null;
  return { head: body.head_plan_digest, tasks: new Map(Object.entries(body.tasks)) };
}

function publishTaskAddedCache(repoRoot, plan, added) {
  return publishDerivedPlanCache(repoRoot, TASK_ADDED_CACHE_DIRECTORY, { schema: TASK_ADDED_CACHE_SCHEMA, plan_key: plan.plan_key,
    head_plan_digest: plan.plan_digest,
    tasks: Object.fromEntries(plan.tasks.map(({ task_id: id }) => [id, added.has(id) ? [added.get(id).at, added.get(id).agent] : null])) });
}

/**
 * n3-store-task-added: who added each task and when, for the member's active plan, from the retained revisions. A task is
 * new in a version when it is not a `to_task_id` of that version's genesis `task_migration`; a carried one follows
 * `to_task_id` -> `from_task_id` into the predecessor (two from ids onto one id: the first wins). One pass back along
 * `predecessor_plan_digest` resolves every task: `{at, agent}` = that genesis's `recorded_at` and `actor.agent` (null
 * when absent). A task that came with plan create gets the first version's genesis (the plan's creator). Read only for the Store: a missing or unreadable version ends
 * the walk and leaves the tasks not yet resolved without an entry. A walk that reached the first version is kept in the
 * derived `.lattice/generated/store-task-added/<plan_key>.json` (best effort, never truth: a miss walks), so the next
 * revision's read stops at the cached head after its own genesis. Memoized per process by the active plan.json's identity.
 */
export async function readTodoTaskAdded({ repoRoot = process.cwd(), member }) {
  const { plan } = member;
  const root = path.resolve(repoRoot);
  return memoByFileIdentity([path.resolve(root, member.descriptor.plan_ref)], async () => {
    const added = new Map();
    let genesis = taskAddedGenesis(member.journal.events[0]);
    if (genesis === null) return added;
    const created = (tasks) => { for (const task of tasks) added.set(task, { at: genesis.at, agent: genesis.agent }); };
    if (genesis.predecessor === null) { created(plan.tasks.map(({ task_id: id }) => id)); return added; }
    const cache = await readTaskAddedCache(root, plan.plan_key);
    const fromCache = (id, tasks) => {
      const entry = cache.tasks.get(id);
      if (Array.isArray(entry)) for (const task of tasks) added.set(task, { at: entry[0], agent: entry[1] });
    };
    if (cache?.head === plan.plan_digest) {
      for (const { task_id: id } of plan.tasks) fromCache(id, [id]);
      return added;
    }
    let complete = false;
    try {
      let versions = null;
      let open = new Map(plan.tasks.map(({ task_id: id }) => [id, [id]]));
      for (let steps = 0; ; steps += 1) {
        const from = new Map();
        for (const move of genesis.moves) if (open.has(move.to_task_id) && !from.has(move.to_task_id)) from.set(move.to_task_id, move.from_task_id);
        const next = new Map();
        for (const [id, tasks] of open) {
          if (from.has(id)) next.set(from.get(id), [...(next.get(from.get(id)) ?? []), ...tasks]);
          else for (const task of tasks) added.set(task, { at: genesis.at, agent: genesis.agent });
        }
        open = next;
        if (cache?.head === genesis.predecessor) {
          for (const [id, tasks] of open) fromCache(id, tasks);
          complete = true;
          break;
        }
        if (open.size === 0) { complete = true; break; }
        versions ??= await retainedVersionFinder(root, plan, member.revision?.predecessor?.plan_version);
        const predecessor = await versions.find(genesis.predecessor);
        const prior = predecessor === undefined || steps > versions.size ? null : await readRetainedGenesis(root, predecessor.journalRef);
        if (prior === null) break;
        genesis = prior;
        if (prior.predecessor === null) { created([...open.values()].flat()); complete = true; break; } // the first version: its tasks came with plan create, by its creator
      }
    } catch { /* an unreadable version leaves the tasks not yet resolved without an entry */ }
    if (complete) await publishTaskAddedCache(root, plan, added).catch(() => {}); // derived: a lost write is a later walk
    return added;
  }, 'task-added');
}

const PLAN_CREATED_AT_CACHE_DIRECTORY = '.lattice/generated/store-plan-created-at';
const PLAN_CREATED_AT_CACHE_SCHEMA = 'lattice.todo_plan_created_at_cache.v1';

/**
 * s2-plan-created-at: when the member's plan was first created (ISO), immutable across plan versions: the earliest
 * `recorded_at` among this version's journal and every retained predecessor version's first event (a revision's
 * `plan_genesis` or, for a genesis-less v1, its first event), walked along `predecessor_plan_digest`. Revising or backchaining
 * only adds later versions, so the value never moves. A chain that cannot reach v1 returns the oldest time it did reach
 * (not cached); null only when no dated event is held. The derived cache `.lattice/generated/store-plan-created-at/<plan_key>.json`
 * holds only a complete (v1 reached) answer and is not written when `persist` is false. Never throws.
 */
export async function readTodoPlanCreatedAt({ repoRoot = process.cwd(), member, persist = true }) {
  const { plan } = member;
  const root = path.resolve(repoRoot);
  let oldest = null;
  const earlier = (at) => { if (typeof at === 'string' && (oldest === null || at < oldest)) oldest = at; };
  for (const event of member.journal?.events ?? []) earlier(event?.recorded_at);
  if (!plan.predecessor_plan_digest) return oldest;
  earlier(await memoByFileIdentity([path.resolve(root, member.descriptor.plan_ref)], async () => {
    let reached = null;
    const cached = await readDerivedPlanCache(root, PLAN_CREATED_AT_CACHE_DIRECTORY, PLAN_CREATED_AT_CACHE_SCHEMA, plan.plan_key);
    if (typeof cached?.created_at === 'string') return cached.created_at;
    let complete = false;
    try {
      const byDigest = await retainedPlanVersions(root, plan);
      let version = byDigest.get(plan.predecessor_plan_digest);
      for (let steps = 0; version !== undefined && steps <= byDigest.size; steps += 1) {
        const at = (await readRetainedFirstEvent(root, version.journalRef))?.recorded_at;
        if (typeof at === 'string' && (reached === null || at < reached)) reached = at;
        if (!version.plan.predecessor_plan_digest) { complete = true; break; }
        version = byDigest.get(version.plan.predecessor_plan_digest);
      }
    } catch { /* an unreadable version leaves the oldest time reached */ }
    if (complete && persist && reached !== null) {
      await publishDerivedPlanCache(root, PLAN_CREATED_AT_CACHE_DIRECTORY, { schema: PLAN_CREATED_AT_CACHE_SCHEMA,
        plan_key: plan.plan_key, created_at: reached }).catch(() => {});
    }
    return reached;
  }, `plan-created-at:${persist}:${plan.predecessor_plan_digest}`));
  return oldest;
}

const PLAN_CREATED_BY_CACHE_DIRECTORY = '.lattice/generated/store-plan-created-by';
const PLAN_CREATED_BY_CACHE_SCHEMA = 'lattice.todo_plan_created_by_cache.v1';

/**
 * s1-plan-created-by: who created the member's plan and when: `{at, agent}` of the first version's `plan_genesis`
 * (`recorded_at`, `actor.agent`, null when absent), or null when that version has no `plan_genesis` (a genesis-less v1: its
 * first event is a worker's) or the chain along `predecessor_plan_digest` cannot reach it. Never a worker's `start` and
 * never a later revision's genesis. The creator never changes, so the derived cache
 * `.lattice/generated/store-plan-created-by/<plan_key>.json` holds only a found answer and needs no head (a miss walks;
 * a failed write never fails the read). Never throws. Memoized per process by the active plan.json's identity.
 */
export async function readTodoPlanCreatedBy({ repoRoot = process.cwd(), member }) {
  const { plan } = member;
  const root = path.resolve(repoRoot);
  return memoByFileIdentity([path.resolve(root, member.descriptor.plan_ref)], async () => {
    let genesis = taskAddedGenesis(member.journal.events[0]);
    if (genesis === null) return null;
    if (genesis.predecessor === null) return { at: genesis.at, agent: genesis.agent };
    const cached = await readDerivedPlanCache(root, PLAN_CREATED_BY_CACHE_DIRECTORY, PLAN_CREATED_BY_CACHE_SCHEMA, plan.plan_key);
    if (Array.isArray(cached?.created_by)) return { at: cached.created_by[0], agent: cached.created_by[1] };
    try {
      const byDigest = await retainedPlanVersions(root, plan);
      for (let steps = 0; genesis.predecessor !== null; steps += 1) {
        const predecessor = byDigest.get(genesis.predecessor);
        genesis = predecessor === undefined || steps > byDigest.size ? null : await readRetainedGenesis(root, predecessor.journalRef);
        if (genesis === null) return null;
      }
    } catch { return null; } // an unreadable version: the creator is unknown, never a guess
    const created = { at: genesis.at, agent: genesis.agent };
    await publishDerivedPlanCache(root, PLAN_CREATED_BY_CACHE_DIRECTORY, { schema: PLAN_CREATED_BY_CACHE_SCHEMA,
      plan_key: plan.plan_key, created_by: [created.at, created.agent] }).catch(() => {});
    return created;
  }, 'plan-created-by');
}
