// Store retained versions: compaction, retained plan versions, derived caches (task-added, plan-created-by).
// Part of the Store split (Issue #350); src/todo-store.mjs re-exports the public surface.
import { fsyncDirectory } from './fs-dir-sync.mjs';
import { sha256Bytes } from './hash-chain.mjs';
import { isTodoIdentifier, validateTodoPlan } from './todo-contracts.mjs';
import { validatePhaseTodoRevision, validateTodoRevision } from './todo-revision.mjs';
import { normalizeCheckoutEol } from './todo-store-view.mjs';
import { TODO_VERSION_COMPACT_FILE, buildVersionCompact, packVersionCompact, readVersionCompact, reconstructPlan, reconstructRevision } from './todo-version-compact.mjs';
import { memoByFileIdentity } from './todo-version-memo.mjs';
import { readFile, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { STORE_LOCK_HELD, STORE_ROOT_REF, atomicWrite, canonicalRepoRoot, ensureGeneratedDirectory, exactFileOrNull, fail, requireWriter, todoPlanFolderRef } from './todo-store-base.mjs';
import { pathState, planScopedJournalRef, readArtifact, readJournal, readPlanScopedJournal } from './todo-store-journal.mjs';
import { readTodoStoreLocked } from './todo-store-read.mjs';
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

/** b10: keep a retained version's active journal segment as gzip (`active.jsonl.gz`); it is read back byte for byte. */
async function packRetainedJournal(plain) {
  const bytes = await exactFileOrNull(plain);
  if (bytes === null) return;
  await atomicWrite(`${plain}.gz`, gzipSync(bytes, { level: 9 }));
  await rm(plain);
  await fsyncDirectory(path.dirname(plain));
}

/**
 * b10: replace the plan.json, revision.json and snapshot.json of the versions a member's active version superseded with one
 * compact.json each (reverse patch to its successor; the journal segment is gzip-packed). `hook` compacts only the direct predecessor (after every successor write);
 * `sweep` walks the whole predecessor chain, also finishing a half-done compaction. Lock held by the caller. Returns the versions
 * compacted and, when the walk could not continue, why. History stays: the three digests, the revision and the exact plan rebuild.
 */
export async function compactSupersededVersions(repoRoot, member, { sweep = false, limit = Infinity } = {}) {
  const base = `${STORE_ROOT_REF}/plans/${member.plan.plan_key}`;
  const compacted = [];
  let anchor = member.plan;
  let version = member.revision?.predecessor?.plan_version ?? null;
  while (version !== null) {
    const directory = path.resolve(repoRoot, base, version);
    const originals = ['plan.json', 'revision.json', 'snapshot.json'].map((name) => path.join(directory, name));
    const removeOriginals = async () => {
      for (const file of originals) await rm(file, { force: true });
      await packRetainedJournal(path.join(directory, 'journal', 'active.jsonl'));
      await fsyncDirectory(directory);
    };
    const record = await readCompactRecord(repoRoot, base, version);
    if (record !== null) {
      if (await exactFileOrNull(originals[0]) !== null) await removeOriginals(); // a compaction cut short after compact.json.gz
      else if (!sweep) break;
      try { anchor = reconstructPlan(record, anchor); } catch { return { compacted, stopped: 'compact_anchor_mismatch', version }; }
      version = record.predecessor_plan_version;
    } else {
      const retained = await readRetainedVersion(repoRoot, base, version, member.plan).catch(() => null);
      if (retained === null) return { compacted, stopped: 'version_unreadable', version };
      const built = buildVersionCompact({ retained: retained.plan, anchor, revision: retained.revision });
      if (built === null) return { compacted, stopped: 'round_trip_mismatch', version };
      await atomicWrite(path.join(directory, TODO_VERSION_COMPACT_FILE), packVersionCompact(built));
      await removeOriginals();
      compacted.push(version);
      anchor = retained.plan;
      version = built.predecessor_plan_version;
    }
    if (!sweep) break;
    if (compacted.length >= limit && version !== null) return { compacted, stopped: 'limit', version };
  }
  return { compacted, stopped: null, version: null };
}

/** b10: `lattice todo compact`: compact the retained versions of every member (or `planKey`), at most `limit` per call. */
export async function compactTodoVersions(options = {}) {
  requireWriter(options.writer, 'g5-authoring');
  const repoRoot = path.resolve(options.repoRoot ?? process.cwd());
  return withLock(repoRoot, async () => {
    const store = await readTodoStoreLocked({ repoRoot, forWrite: true, now: options.now });
    const plans = [];
    for (const member of store.members) {
      if (options.planKey !== undefined && member.plan.plan_key !== options.planKey) continue;
      const result = await compactSupersededVersions(repoRoot, member, { sweep: true, limit: options.limit });
      plans.push({ plan_key: member.plan.plan_key, compacted: result.compacted.length, stopped: result.stopped,
        next_version: result.version });
    }
    return { schema: 'lattice.todo_compact_result.v1', project_id: store.project_id, plans };
  }, { lockCapability: options[STORE_LOCK_HELD] });
}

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
 * a35: the coordination declaration belongs to the plan, not to one version (ADR 0160 Decision 2).
 * A revision does not copy the declaration into the new plan-scoped chain, so a version that has not declared its own reads the
 * newest declaration along its retained predecessors. Read only: nothing is copied into the new chain.
 * An unreadable predecessor ends the walk as undeclared, which is what the version showed before a35.
 */
export async function inheritedTodoCoordination(repoRoot, plan) {
  if (!plan.predecessor_plan_digest) return null;
  // perf-store: versions are read lazily, only until the walk finds the predecessor it needs.
  const base = await todoPlanFolderRef(repoRoot, plan.plan_key);
  const names = await retainedVersionNames(repoRoot, base, plan);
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
  for (let digest = plan.predecessor_plan_digest, steps = 0; digest && steps < names.length; steps += 1) {
    const predecessor = await find(digest);
    if (predecessor === undefined) return null;
    const declared = await memoByFileIdentity([path.resolve(repoRoot, planScopedJournalRef(predecessor.journalRef))],
      () => readPlanScopedJournal(repoRoot, predecessor.journalRef, { verify: false })
        .then((chain) => projectTodoCoordination(chain.events), () => undefined), 'read');
    if (declared === undefined) return null;
    if (declared !== null) return declared;
    digest = predecessor.plan.predecessor_plan_digest;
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
  const sealed = (await readdir(path.resolve(repoRoot, directory, 'sealed')).catch(() => [])).sort()[0];
  let bytes;
  if (sealed !== undefined) bytes = normalizeCheckoutEol(await readFile((await pathState(repoRoot, path.posix.join(directory, 'sealed', sealed), 'STORE_CORRUPT')).absolute));
  else {
    const plain = await pathState(repoRoot, journalRef, 'STORE_CORRUPT', { missing: true });
    bytes = plain === null ? gunzipSync(await readFile((await pathState(repoRoot, `${journalRef}.gz`, 'STORE_CORRUPT')).absolute)) : normalizeCheckoutEol(await readFile(plain.absolute));
  }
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
      let byDigest = null;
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
        byDigest ??= await retainedPlanVersions(root, plan);
        const predecessor = byDigest.get(genesis.predecessor);
        const prior = predecessor === undefined || steps > byDigest.size ? null : await readRetainedGenesis(root, predecessor.journalRef);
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
