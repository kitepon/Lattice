// Archive of finished plans (docs/architecture/dfd-store-archive.md). Store ports; Plan consumes them through
// the facade src/todo-store.mjs. A move is a rename and deletes nothing; only the offload port (todo-store-offload.mjs,
// dfd-store-offload.md) removes an archived plan's files, and this module finishes its removals.
//
// Move order, under the Store lock then the notes lock: pending.json, archive.json (moving) in each plan folder and
// the index, the manifest without the group, the renames, then archive.json (archived) and the summary. A lock holder
// that finds pending.json finishes or undoes it. The index is written before the manifest changes, so a plan missing
// from the working store is always in the index.
import { lstat, mkdir, readdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { isTodoIdentifier, todoSelfDigest } from './todo-contracts.mjs';
import { fsyncDirectory } from './fs-dir-sync.mjs';
import { ARCHIVE_PLANS_REF, ARCHIVE_ROOT_REF, MANIFEST_REF, STORE_ROOT_REF, TodoStoreError, atomicWrite, canonicalRepoRoot, todoPathExists, validateTodoArchivePlan } from './todo-store-base.mjs';
import { canonicalLine, readArtifact, readManifest } from './todo-store-journal.mjs';
import { withTodoNoteLock } from './todo-note-store.mjs';
import { readTodoMember, readTodoStoreLocked } from './todo-store-read.mjs';
import { isOpenTree, projectTodoCrossPlanDependencies, todoTaskContentDigest } from './todo-store-view.mjs';
import { withLock } from './todo-store-write.mjs';
import { projectTodoTrees } from './todo-trees.mjs';

const PENDING_REF = `${ARCHIVE_ROOT_REF}/pending.json`;
const INDEX_REF = `${ARCHIVE_ROOT_REF}/index.json`;
const SUMMARY_REF = `${ARCHIVE_ROOT_REF}/summary.json`;
const NOTES_REF = `${STORE_ROOT_REF}/notes`;
const ARCHIVE_NOTES_REF = `${ARCHIVE_ROOT_REF}/notes`;
const PLANS_REF = `${STORE_ROOT_REF}/plans`;
const INDEX_SCHEMA = 'lattice.todo_archive_index.v1';
const SUMMARY_SCHEMA = 'lattice.todo_archive_summary.v1';
const PENDING_SCHEMA = 'lattice.todo_archive_pending.v1';
const REMOVING_REF = `${ARCHIVE_ROOT_REF}/removing.json`;
const REMOVING_SCHEMA = 'lattice.todo_archive_removing.v1';
const PLAN_SCHEMA = 'lattice.todo_archive_plan.v1';

/**
 * The plans of a verified Store view that leave the working store, sorted. Pure.
 * A plan stays when it holds a task of an open tree, has a pending audit, is in `heldPlanKeys` (Plan: pending
 * structure finalization), or a live reference links it to a plan that stays. If every plan would move, the
 * group finished last stays (a manifest needs one plan).
 */
export function finishedTodoArchivePlanKeys(store, { heldPlanKeys }) {
  return archiveGroups(store, heldPlanKeys).flat().sort();
}

/** The groups of `finishedTodoArchivePlanKeys`: each is closed under the chart's live references. */
function archiveGroups(store, heldPlanKeys) {
  const links = new Map(store.members.map(({ plan }) => [plan.plan_key, new Set()]));
  const link = (from, to) => {
    if (from?.project_id !== store.project_id || to?.project_id !== store.project_id) return;
    if (!links.has(from.plan_key) || !links.has(to.plan_key)) return;
    links.get(from.plan_key).add(to.plan_key);
    links.get(to.plan_key).add(from.plan_key);
  };
  for (const { plan } of store.members) {
    for (const edge of plan.hard_dependencies) link(edge.from, edge.to);
    for (const join of plan.joins) for (const after of join.after) link(after, join.before);
    for (const edge of plan.phase_accept_dependencies ?? []) link(edge.from, edge.to);
  }
  for (const edge of projectTodoCrossPlanDependencies(store.members)) link(edge.from, edge.to);

  const groupOf = (planKey, seen) => {
    const group = [planKey];
    seen.add(planKey);
    for (const current of group) {
      for (const next of links.get(current)) if (!seen.has(next)) { seen.add(next); group.push(next); }
    }
    return group;
  };
  const staying = new Set(heldPlanKeys);
  for (const tree of projectTodoTrees(store).filter(isOpenTree)) {
    for (const { plan_key: planKey } of tree.tasks) staying.add(planKey);
  }
  for (const { plan, phases } of store.members) {
    if (!phases.every(({ status }) => status === 'accepted' || status === 'closed_unaudited')) staying.add(plan.plan_key);
  }
  const seen = new Set();
  const groups = store.members.map(({ plan }) => plan.plan_key)
    .flatMap((planKey) => (seen.has(planKey) ? [] : [groupOf(planKey, seen)]));
  let moving = groups.filter((group) => !group.some((planKey) => staying.has(planKey)));
  if (moving.length === groups.length && moving.length > 0) {
    const finishedAt = new Map(store.members.map(({ plan, journal }) => [plan.plan_key, journal.events.at(-1).recorded_at]));
    const last = (group) => group.map((planKey) => finishedAt.get(planKey)).sort().at(-1);
    const newest = moving.reduce((best, group) => (last(group) > last(best) ? group : best));
    moving = moving.filter((group) => group !== newest);
  }
  return moving;
}

/** The plan as `readTodoStore` would show it, from wherever its folder is now. */
async function readPlanAt(repoRoot, manifest, record, folderRef, options = {}) {
  const move = (ref) => `${folderRef}${ref.slice(`${PLANS_REF}/${record.plan_key}`.length)}`;
  const descriptor = { ...record.descriptor, plan_ref: move(record.descriptor.plan_ref),
    journal_ref: move(record.descriptor.journal_ref), snapshot_ref: move(record.descriptor.snapshot_ref) };
  return readTodoMember(repoRoot, manifest, descriptor, { ...options, persistReceipts: false });
}

export const isTodoArchiveAway = (record) => record.state === 'offloaded' || record.state === 'deleted';

/** The typed answer for an archived plan whose files were removed. */
export function todoPlanAwayError(record) {
  const deleted = record.state === 'deleted';
  return new TodoStoreError(deleted ? 'PLAN_DELETED' : 'PLAN_STORED_ELSEWHERE', deleted ? 'plan_deleted' : 'plan_stored_elsewhere',
    `plan ${record.plan_key} is ${deleted ? 'deleted' : 'stored elsewhere'}`, { plan_key: record.plan_key, removed: record.removed,
      next_action: deleted ? 'The files of this plan were deleted and cannot be restored.'
        : `Run \`lattice todo archive restore --plan ${record.plan_key} --from <the export with digest ${record.removed.digest}>\`.` });
}

const readRecord = (repoRoot, folderRef) => readArtifact(repoRoot, `${folderRef}/archive.json`,
  { code: 'STORE_INCONSISTENT', validate: validateTodoArchivePlan, missing: true });

/** Where an archived plan is: `{folderRef, record}`, or null. A move cut short leaves it in the working folder. */
export async function locate(repoRoot, planKey) {
  const archived = `${ARCHIVE_PLANS_REF}/${planKey}`;
  const working = `${PLANS_REF}/${planKey}`;
  // Twice: a rename between the two looks moves it from the second place to the first.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const moved = await readRecord(repoRoot, archived);
    if (moved !== null) return { folderRef: archived, record: moved };
    const record = await readRecord(repoRoot, working).catch((error) => {
      if (error.detail?.reason === 'artifact_missing') return null;
      throw error;
    });
    if (record !== null) {
      const manifest = await readManifest(repoRoot);
      return manifest.members.some(({ plan_key: key }) => key === planKey) ? null : { folderRef: working, record };
    }
  }
  return null;
}

function indexEntries(members, group) {
  const trees = projectTodoTrees({ members });
  const treeOf = new Map(trees.flatMap((tree) => tree.tasks.map((task) => [`${task.plan_key}\0${task.task_id}`, tree.tree_id])));
  const edges = projectTodoCrossPlanDependencies(members);
  return members.map(({ plan, tasks, journal }) => {
    const lastEvents = new Map(journal.events.filter(({ task_id: id }) => id != null).map((event) => [event.task_id, event]));
    const states = new Map(tasks.map((task) => [task.task_id, task]));
    return {
      plan_key: plan.plan_key, plan_version: plan.plan_version, finished_at: journal.events.at(-1).recorded_at,
      group: group.get(plan.plan_key),
      tasks: plan.tasks.map((task) => {
        const state = states.get(task.task_id);
        const event = lastEvents.get(task.task_id);
        return {
          task_id: task.task_id, status: state.status, title: task.title ?? null,
          content_digest: todoTaskContentDigest(task, plan.tasks),
          tree_id: treeOf.get(`${plan.plan_key}\0${task.task_id}`),
          done_at: state.done_at ?? null, finished_at: state.done_at ?? event?.recorded_at ?? null,
          last_event: event === undefined ? null : { kind: event.kind, event_digest: event.event_digest,
            recorded_at: event.recorded_at, actor: event.actor ?? null },
          waits_on: edges.filter(({ to }) => to.project_id === plan.project_id && to.plan_key === plan.plan_key
            && to.task_id === task.task_id),
        };
      }),
    };
  });
}

const byPlanKey = (left, right) => (left.plan_key < right.plan_key ? -1 : left.plan_key > right.plan_key ? 1 : 0);
const writeJson = (repoRoot, ref, value) => atomicWrite(path.resolve(repoRoot, ref), canonicalLine(value));

async function readDerived(repoRoot, ref, schema) {
  try {
    return await readArtifact(repoRoot, ref, { code: 'STORE_INCONSISTENT', missing: true, canonical: false,
      validate: (value) => value?.schema === schema });
  } catch (error) {
    if (error instanceof TodoStoreError) return null;
    throw error;
  }
}

const readPending = (repoRoot) => readArtifact(repoRoot, PENDING_REF, { code: 'STORE_INCONSISTENT', missing: true,
  validate: (value) => value?.schema === PENDING_SCHEMA && Array.isArray(value.plan_keys) });
const writePending = (repoRoot, planKeys) => writeJson(repoRoot, PENDING_REF, { schema: PENDING_SCHEMA, plan_keys: planKeys });

const folderNames = async (repoRoot, ref) => (await readdir(path.resolve(repoRoot, ref), { withFileTypes: true })
  .catch((error) => { if (error.code === 'ENOENT') return []; throw error; }))
  .filter((entry) => entry.isDirectory()).map(({ name }) => name).sort();

async function writeSummary(repoRoot, plans) {
  const tasks = plans.flatMap((plan) => plan.tasks);
  await writeJson(repoRoot, SUMMARY_REF, { schema: SUMMARY_SCHEMA,
    closed: { trees: new Set(tasks.map(({ tree_id: id }) => id)).size, tasks: tasks.length },
    last_activity_at: plans.map(({ finished_at: at }) => at).sort().at(-1) ?? null });
}

/** The index from the plan folders alone (it is missing or unreadable). */
async function rebuildEntries(repoRoot, manifest, planKeys) {
  const members = [];
  const group = new Map();
  const pinned = [];
  for (const planKey of planKeys) {
    const found = await locate(repoRoot, planKey);
    if (found === null) continue;
    // A pinned entry wins: the plan's files may be gone, and one plan of a group must not be recomputed alone.
    if (found.record.index_entry !== undefined) { pinned.push(found.record.index_entry); continue; }
    members.push(await readPlanAt(repoRoot, manifest, found.record, found.folderRef));
    group.set(planKey, found.record.group);
  }
  return [...pinned, ...indexEntries(members, group)];
}

/** Every archived plan's index entry; `entries` (the ones being moved) replace their keys. */
async function writeIndex(repoRoot, manifest, entries, drop = new Set()) {
  const index = await readDerived(repoRoot, INDEX_REF, INDEX_SCHEMA);
  const replaced = new Set([...drop, ...entries.map(({ plan_key: key }) => key)]);
  // pending.json also names the plans a refused rename left in the working folder.
  const kept = index?.plans ?? await rebuildEntries(repoRoot, manifest,
    [...new Set([...await folderNames(repoRoot, ARCHIVE_PLANS_REF), ...(await readPending(repoRoot))?.plan_keys ?? []])]
      .filter((key) => !replaced.has(key)));
  const plans = [...kept.filter(({ plan_key: key }) => !replaced.has(key)), ...entries].sort(byPlanKey);
  await writeJson(repoRoot, INDEX_REF, { schema: INDEX_SCHEMA, plans });
  return plans;
}

/** Rename a plan's folder unless it already is there; false when the file system refuses (an open file on Windows). */
async function moveFolder(repoRoot, fromRef, toRef) {
  const from = path.resolve(repoRoot, fromRef);
  const to = path.resolve(repoRoot, toRef);
  if (!await todoPathExists(from) || await todoPathExists(to)) return true;
  await mkdir(path.dirname(to), { recursive: true });
  try { await rename(from, to); } catch (error) {
    if (['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY'].includes(error.code)) return false;
    throw error;
  }
  await fsyncDirectory(path.dirname(to));
  await fsyncDirectory(path.dirname(from));
  return true;
}

/**
 * Finish the renames of plans that left the manifest, and drop the archive.json of the ones still in it. Both
 * locks held. Returns the keys whose rename the file system refused; pending.json then keeps them for the next holder.
 */
async function settleMove(repoRoot, planKeys, stage = () => {}) {
  const manifest = await readManifest(repoRoot);
  const members = new Set(manifest.members.map(({ plan_key: key }) => key));
  const stuck = [];
  const undone = new Set();
  for (const planKey of planKeys) {
    if (members.has(planKey)) {
      await rm(path.resolve(repoRoot, PLANS_REF, planKey, 'archive.json'), { force: true });
      undone.add(planKey);
      continue;
    }
    const moved = await moveFolder(repoRoot, `${PLANS_REF}/${planKey}`, `${ARCHIVE_PLANS_REF}/${planKey}`)
      && await moveFolder(repoRoot, `${NOTES_REF}/${planKey}`, `${ARCHIVE_NOTES_REF}/${planKey}`);
    if (!moved) { stuck.push(planKey); continue; }
    const folder = `${ARCHIVE_PLANS_REF}/${planKey}`;
    const record = await readRecord(repoRoot, folder);
    // Only 'moving' is promoted: a removed plan may still be named by a batch that another plan keeps open.
    if (record?.state === 'moving') {
      await writeJson(repoRoot, `${folder}/archive.json`, { ...record, state: 'archived' });
    }
  }
  await stage('archive_renamed');
  await writeSummary(repoRoot, await writeIndex(repoRoot, manifest, [], undone));
  if (stuck.length === 0) await rm(path.resolve(repoRoot, PENDING_REF), { force: true });
  else await writePending(repoRoot, stuck);
  return stuck;
}

/**
 * Pin the current index entry into the `archive.json` of every plan of a group (v2), so a rebuild of the index never
 * recomputes a plan whose files, or whose group mate's files, are gone. Both locks held; every file of the group is there.
 */
export async function pinTodoArchiveGroup(repoRoot, manifest, group) {
  let entries = null;
  for (const planKey of group) {
    const found = await locate(repoRoot, planKey);
    if (found === null || found.record.index_entry !== undefined) continue;
    entries ??= (await readDerived(repoRoot, INDEX_REF, INDEX_SCHEMA))?.plans ?? await writeIndex(repoRoot, manifest, []);
    const entry = entries.find(({ plan_key: key }) => key === planKey);
    if (entry === undefined) throw new TodoStoreError('STORE_INCONSISTENT', 'archive_index_entry_missing', undefined, { plan_key: planKey });
    await writeJson(repoRoot, `${found.folderRef}/archive.json`,
      { ...found.record, schema: 'lattice.todo_archive_plan.v2', index_entry: entry, removed: null, restored_at: null });
  }
}

/** Every archived plan's index entry, from the index, or from the plan folders when it is missing or unreadable. No write. */
export async function todoArchiveEntries(repoRoot) {
  return (await readDerived(repoRoot, INDEX_REF, INDEX_SCHEMA))?.plans
    ?? rebuildEntries(repoRoot, await readManifest(repoRoot), await folderNames(repoRoot, ARCHIVE_PLANS_REF));
}

export const writeTodoArchiveRecord = (repoRoot, record) =>
  writeJson(repoRoot, `${ARCHIVE_PLANS_REF}/${record.plan_key}/archive.json`, record);

/** The removals still to finish. Unreadable counts as none: no state depends on it, leftovers only cost disk. */
export const readTodoArchiveRemoving = async (repoRoot) => (await readDerived(repoRoot, REMOVING_REF, REMOVING_SCHEMA))?.plan_keys ?? [];

export async function writeTodoArchiveRemoving(repoRoot, planKeys) {
  if (planKeys.length === 0) await rm(path.resolve(repoRoot, REMOVING_REF), { force: true });
  else await writeJson(repoRoot, REMOVING_REF, { schema: REMOVING_SCHEMA, plan_keys: [...new Set(planKeys)].sort() });
}

/**
 * Delete every file of an archived plan except its `archive.json`. Returns the first path the file system would not
 * delete (an open file on Windows), else null.
 */
export async function clearTodoArchiveUnit(repoRoot, planKey) {
  const plan = path.resolve(repoRoot, ARCHIVE_PLANS_REF, planKey);
  const names = await readdir(plan).catch((error) => { if (error.code === 'ENOENT') return []; throw error; });
  let busy = null;
  for (const target of [...names.filter((name) => name !== 'archive.json').map((name) => path.join(plan, name)),
    path.resolve(repoRoot, ARCHIVE_NOTES_REF, planKey)]) {
    try { await rm(target, { recursive: true, force: true }); } catch (error) {
      if (!['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY'].includes(error.code)) throw error;
      busy ??= error.path ?? target;
    }
  }
  if (names.length > 0) await fsyncDirectory(plan);
  return busy;
}

/** Finish the removals named in removing.json. Both locks held; a file that cannot be deleted keeps its key for later. */
async function settleRemovals(repoRoot) {
  const planKeys = await readTodoArchiveRemoving(repoRoot);
  const left = [];
  for (const planKey of planKeys) {
    const record = await readRecord(repoRoot, `${ARCHIVE_PLANS_REF}/${planKey}`);
    // Still `archived`: cut short before the commit point, or restored since. The files stay.
    if (record !== null && isTodoArchiveAway(record) && await clearTodoArchiveUnit(repoRoot, planKey) !== null) left.push(planKey);
  }
  await writeTodoArchiveRemoving(repoRoot, left);
}

/** Store lock holders call this: repair an interrupted move or removal, or rebuild a missing index. */
export async function recoverTodoArchive(repoRoot) {
  if (!await todoPathExists(path.resolve(repoRoot, ARCHIVE_ROOT_REF))) return;
  const interrupted = await todoPathExists(path.resolve(repoRoot, PENDING_REF));
  const derived = await todoPathExists(path.resolve(repoRoot, INDEX_REF))
    && await todoPathExists(path.resolve(repoRoot, SUMMARY_REF));
  const removing = await todoPathExists(path.resolve(repoRoot, REMOVING_REF));
  if (!interrupted && derived && !removing) return;
  await withTodoNoteLock(repoRoot, async () => {
    if (interrupted || !derived) await settleMove(repoRoot, (await readPending(repoRoot))?.plan_keys ?? []);
    if (removing) await settleRemovals(repoRoot);
  });
}

/**
 * Move every plan `finishedTodoArchivePlanKeys` names, under the Store lock then the notes lock, judged again
 * there with `await heldPlanKeys(view)`. Do not call it while holding either lock.
 * Returns `{archived: [plan_key], skipped: [{plan_key, reason: 'target_exists' | 'rename_refused'}]}`; throws
 * TodoStoreError on a failed move (a caller that archives as its last step catches it: the command itself already
 * succeeded). `rename_refused` plans are archived and their folder is moved by a later lock holder.
 */
export async function archiveFinishedTodoTrees({ repoRoot, heldPlanKeys, now, onProtocolStage } = {}) {
  if (typeof heldPlanKeys !== 'function') throw new TypeError('heldPlanKeys must be a function of the Store view');
  const root = await canonicalRepoRoot(path.resolve(repoRoot ?? process.cwd()));
  const stage = async (name) => { if (onProtocolStage) await onProtocolStage(name); };
  return withLock(root, (assertHeld) => withTodoNoteLock(root, async (assertNotesHeld) => {
    const store = await readTodoStoreLocked({ repoRoot: root, now });
    const skipped = [];
    const groups = [];
    for (const group of archiveGroups(store, await heldPlanKeys(store))) {
      const taken = [];
      for (const planKey of group) {
        if (await todoPathExists(path.resolve(root, ARCHIVE_PLANS_REF, planKey))
          || await todoPathExists(path.resolve(root, ARCHIVE_NOTES_REF, planKey))) taken.push(planKey);
      }
      if (taken.length === 0) groups.push(group);
      else skipped.push(...taken.map((planKey) => ({ plan_key: planKey, reason: 'target_exists' })));
    }
    if (groups.length === 0) return { archived: [], skipped };
    const group = new Map(groups.flatMap((keys) => keys.map((key) => [key, [...keys].sort()])));
    const planKeys = [...group.keys()].sort();
    const members = store.members.filter(({ descriptor }) => group.has(descriptor.plan_key));
    await assertHeld();
    await mkdir(path.resolve(root, ARCHIVE_ROOT_REF), { recursive: true });
    // A plan an earlier move left behind stays named until it has moved.
    const moving = [...new Set([...(await readPending(root))?.plan_keys ?? [], ...planKeys])].sort();
    await writePending(root, moving);
    for (const { descriptor } of members) {
      await writeJson(root, `${PLANS_REF}/${descriptor.plan_key}/archive.json`, { schema: PLAN_SCHEMA,
        project_id: store.project_id, plan_key: descriptor.plan_key, state: 'moving', descriptor,
        group: group.get(descriptor.plan_key) });
    }
    await writeIndex(root, store.manifest, indexEntries(members, group));
    await stage('archive_described');
    const manifest = { ...store.manifest,
      members: store.manifest.members.filter(({ plan_key: key }) => !group.has(key)), manifest_digest: '' };
    manifest.manifest_digest = todoSelfDigest(manifest, 'manifest_digest');
    await assertHeld();
    await assertNotesHeld();
    await writeJson(root, MANIFEST_REF, manifest);
    await stage('archive_published');
    const stuck = await settleMove(root, moving, stage);
    skipped.push(...stuck.filter((planKey) => group.has(planKey)).map((planKey) => ({ plan_key: planKey, reason: 'rename_refused' })));
    return { archived: planKeys, skipped };
  }));
}

const hasArchivedPlans = async (repoRoot) => await todoPathExists(path.resolve(repoRoot, PENDING_REF))
  || (await folderNames(repoRoot, ARCHIVE_PLANS_REF)).length > 0;

/** The plans whose folder is in the archive, sorted (for the compaction sweep). */
export const listTodoArchivedPlanKeys = async (repoRoot) => (await folderNames(repoRoot, ARCHIVE_PLANS_REF)).filter(isTodoIdentifier);

/** An archived plan folder's `archive.json`; throws when it is missing or unreadable. */
export async function readTodoArchiveRecord(repoRoot, folderRef) {
  const record = await readRecord(repoRoot, folderRef);
  if (record === null) throw new TodoStoreError('STORE_INCONSISTENT', 'artifact_missing', `${folderRef}/archive.json is missing`,
    { reason: 'artifact_missing', ref: `${folderRef}/archive.json` });
  return record;
}

/**
 * Reads only the index; never an archived plan. `{state: 'unread', reason}` when missing or unreadable while
 * plans are archived (never treat it as "not archived"), else
 * `{state: 'read', plans: [{plan_key, plan_version, finished_at, group: [plan_key], tasks: [{task_id, status, title,
 * content_digest, tree_id, done_at, finished_at, last_event: {kind, event_digest, recorded_at, actor} | null,
 * waits_on: [<projectTodoCrossPlanDependencies record>]}]}]}`. A chart without an archive is read with `plans: []`.
 * During a move an entry can name a plan that is still in the working store; the working store wins.
 */
export async function readTodoArchiveIndex({ repoRoot } = {}) {
  const root = await canonicalRepoRoot(path.resolve(repoRoot ?? process.cwd()));
  const index = await readDerived(root, INDEX_REF, INDEX_SCHEMA);
  if (index !== null) return { state: 'read', plans: index.plans };
  return await hasArchivedPlans(root) ? { state: 'unread', reason: 'archive_index_unreadable' } : { state: 'read', plans: [] };
}

/** `{state: 'read', closed: {trees, tasks}, last_activity_at: string | null}` of the archive, or `{state: 'unread', reason}`. */
export async function readTodoArchiveSummary({ repoRoot } = {}) {
  const root = await canonicalRepoRoot(path.resolve(repoRoot ?? process.cwd()));
  const summary = await readDerived(root, SUMMARY_REF, SUMMARY_SCHEMA);
  if (summary !== null) return { state: 'read', closed: summary.closed, last_activity_at: summary.last_activity_at };
  return await hasArchivedPlans(root) ? { state: 'unread', reason: 'archive_summary_unreadable' }
    : { state: 'read', closed: { trees: 0, tasks: 0 }, last_activity_at: null };
}

/**
 * One archived plan as a `readTodoStore` view with exactly that member plus `archived: true`, or null when the
 * key is not archived. Throws PLAN_STORED_ELSEWHERE or PLAN_DELETED when its files were removed. Its notes need no other port: the note readers find an archived plan's notes by key.
 */
export async function readTodoArchivedPlan({ repoRoot, planKey, now, verifyHistory = false } = {}) {
  if (!isTodoIdentifier(planKey)) return null;
  const root = await canonicalRepoRoot(path.resolve(repoRoot ?? process.cwd()));
  for (let attempt = 0; ; attempt += 1) {
    const found = await locate(root, planKey);
    if (found === null) return null;
    if (isTodoArchiveAway(found.record)) throw todoPlanAwayError(found.record);
    const manifest = await readManifest(root);
    try {
      const member = await readPlanAt(root, manifest, found.record, found.folderRef, { now, verifyHistory });
      return { schema: 'lattice.todo_store_read.v1', project_id: manifest.project_id, manifest, members: [member],
        snapshot_stale: false, cross_plan_findings: [], archived: true };
    } catch (error) {
      // Removed under this read: answer by the state now.
      const after = await locate(root, planKey);
      if (after !== null && isTodoArchiveAway(after.record)) throw todoPlanAwayError(after.record);
      // The folder was renamed under this read.
      if (attempt > 0 || error.detail?.reason !== 'artifact_missing') throw error;
    }
  }
}

/** The answer to any write aimed at an archived plan. */
export function todoPlanArchivedError(planKey) {
  return new TodoStoreError('PLAN_ARCHIVED', 'plan_archived', `plan ${planKey} is archived`, {
    plan_key: planKey,
    next_action: 'The plan is finished and archived, so nothing was written. Put follow-up work into a new plan.',
  });
}

/**
 * Throws `todoPlanArchivedError` when the plan is archived (decided from its archive folder, not the index);
 * returns otherwise. Call it where a write command does not find its plan. Store writers (event, note, plan
 * creation with an archived key) refuse by themselves.
 */
export async function assertTodoPlanNotArchived({ repoRoot, planKey } = {}) {
  if (!isTodoIdentifier(planKey)) return;
  const root = await canonicalRepoRoot(path.resolve(repoRoot ?? process.cwd()));
  if (!await todoPathExists(path.resolve(root, ARCHIVE_ROOT_REF))) return;
  if (await locate(root, planKey) !== null) throw todoPlanArchivedError(planKey);
}
