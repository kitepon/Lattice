// Offload port for archived plans (docs/architecture/dfd-store-offload.md). Store ports; Plan consumes them through
// the facade src/todo-store.mjs. This module removes and takes back files; todo-store-archive.mjs owns the records and
// finishes a removal cut short (archive/removing.json).
//
// All ports take `repoRoot` (default: cwd) and a `planKey` string where one is named, and return plain objects: Plan
// adds `schema` (lattice.todo_archive_<command>_result.v1) and `project_id`, and handles `--commit-store`.
//
// Every refusal throws TodoStoreError with the code below and `detail: {reason, plan_key, next_action, ...}`, and changes
// nothing:
//   PLAN_NOT_ARCHIVED               in the working store, or its move to the archive is not finished
//   PLAN_NOT_FOUND                  no plan with this key, working or archived
//   PLAN_STORED_ELSEWHERE           detail.removed: <removed, below>
//   PLAN_DELETED                    detail.removed: <removed, below>
//   ARCHIVE_EXPORT_TARGET_NOT_EMPTY detail.to
//   ARCHIVE_EXPORT_UNSTABLE         detail.to; the plan's files kept changing (three tries)
//   ARCHIVE_RESTORE_MISMATCH        detail.field: 'export' (export.json missing or unreadable) | 'project_id' |
//                                   'plan_key' | 'digest' (not the digest recorded at removal) | 'files' (a path
//                                   outside the unit, or bytes that differ from the list)
//   ARCHIVE_FILES_BUSY              detail.path: the leftover file that cannot be cleared
//
// <removed> = {at: <ISO 8601>, digest: 'sha256:<64 hex>' | null (deleted without a copy), files: <count>, bytes}
//
// File shapes:
//   export.json (<to>/export.json, written last):
//     {schema: 'lattice.todo_archive_export.v1', project_id, plan_key, digest,
//      files: [{path, bytes, sha256}]}   // sorted by path; path is 'plan/...' or 'notes/...', also its place under <to>
//     digest = 'sha256:' + hex of the canonical JSON of `files`; sha256 = 64 hex. archive.json is not listed.
//   archive.json v2 (archive/plans/<key>/archive.json, stays after removal):
//     {schema: 'lattice.todo_archive_plan.v2', project_id, plan_key, descriptor, group,   // as in v1
//      state: 'moving' | 'archived' | 'offloaded' | 'deleted',
//      index_entry: <the plan's entry of index.json, as readTodoArchiveIndex returns it>,
//      removed: <removed> | null (null while the files are here), restored_at: <ISO 8601> | null}
//
// readTodoArchivedPlan({planKey}) additionally throws PLAN_STORED_ELSEWHERE or PLAN_DELETED (never null) once the
// plan's files are removed.

import { randomBytes } from 'node:crypto';
import { lstat, mkdir, mkdtemp, open, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fsyncDirectory } from './fs-dir-sync.mjs';
import { sha256Bytes } from './hash-chain.mjs';
import { withTodoNoteLock } from './todo-note-store.mjs';
import {
  clearTodoArchiveUnit, isTodoArchiveAway, listTodoArchivedPlanKeys, locate, pinTodoArchiveGroup, readTodoArchiveRemoving,
  todoArchiveEntries, todoPlanAwayError, writeTodoArchiveRecord, writeTodoArchiveRemoving,
} from './todo-store-archive.mjs';
import { ARCHIVE_PLANS_REF, ARCHIVE_ROOT_REF, TodoStoreError, atomicWrite, canonicalRepoRoot, ensureGeneratedDirectory } from './todo-store-base.mjs';
import { committedTodoPlanKeys } from './todo-store-git-transaction.mjs';
import { canonicalLine, isStoreTemporaryName, readManifest } from './todo-store-journal.mjs';
import { withLock } from './todo-store-write.mjs';
import { canonicalizeTodoArtifact, isTodoIdentifier } from './todo-contracts.mjs';

export const TODO_ARCHIVE_EXPORT_SCHEMA = 'lattice.todo_archive_export.v1';

const RESTORING_REF = '.lattice/restoring';
const EXPORT_TRIES = 3;

const rootOf = (repoRoot) => canonicalRepoRoot(path.resolve(repoRoot ?? process.cwd()));
const planDirectory = (root, planKey) => path.resolve(root, ARCHIVE_PLANS_REF, planKey);
const notesDirectory = (root, planKey) => path.resolve(root, ARCHIVE_ROOT_REF, 'notes', planKey);
const refuse = (code, planKey, nextAction, detail = {}) => {
  throw new TodoStoreError(code, code.toLowerCase(), `${code}: plan ${planKey}`, { plan_key: planKey, next_action: nextAction, ...detail });
};
const gone = (error) => { if (error.code === 'ENOENT') return null; throw error; };
const listOrEmpty = async (directory) => await readdir(directory, { withFileTypes: true }).catch(gone) ?? [];

/** Where a plan stands: 'working', 'moving', 'absent', or the state of its record with the record itself. */
async function planState(root, planKey) {
  if (!isTodoIdentifier(planKey)) return { state: 'absent' };
  const found = await locate(root, planKey);
  if (found !== null) {
    const moving = !found.folderRef.startsWith(ARCHIVE_PLANS_REF) || found.record.state === 'moving';
    return { state: moving ? 'moving' : found.record.state, record: found.record };
  }
  const manifest = await readManifest(root);
  return { state: manifest.members.some(({ plan_key: key }) => key === planKey) ? 'working' : 'absent' };
}

/** The record of a plan the archive holds (files here or away); refuses every other plan. */
async function archivedRecord(root, planKey) {
  const { state, record } = await planState(root, planKey);
  if (state === 'absent') refuse('PLAN_NOT_FOUND', planKey, 'Check the plan key with `lattice todo archive list`.');
  if (state === 'working' || state === 'moving') {
    refuse('PLAN_NOT_ARCHIVED', planKey, 'Only a finished, archived plan can leave; run `lattice todo archive` first.');
  }
  return record;
}

/** The files of an archived plan except `archive.json`, as `{path: 'plan/…' | 'notes/…', file}` sorted by path. */
async function unitFiles(root, planKey) {
  const found = [];
  const walk = async (directory, prefix) => {
    for (const entry of await listOrEmpty(directory)) {
      const name = `${prefix}/${entry.name}`;
      const file = path.join(directory, entry.name);
      if (name === 'plan/archive.json' || isStoreTemporaryName(entry.name) || entry.name.startsWith('.write.lock')) continue;
      if (entry.isDirectory()) await walk(file, name);
      else if (entry.isFile()) found.push({ path: name, file });
      else throw new TodoStoreError('STORE_INCONSISTENT', 'unsafe_artifact_path', undefined, { ref: path.relative(root, file) });
    }
  };
  await walk(planDirectory(root, planKey), 'plan');
  await walk(notesDirectory(root, planKey), 'notes');
  return found.sort((left, right) => (left.path < right.path ? -1 : 1));
}

const digestOf = (files) => `sha256:${sha256Bytes(Buffer.from(canonicalizeTodoArtifact(files), 'utf8'))}`;
const totalBytes = (files) => files.reduce((sum, { bytes }) => sum + bytes, 0);
const freshAt = (finishedAt, restoredAt) => Math.max(Date.parse(finishedAt), restoredAt == null ? 0 : Date.parse(restoredAt));

async function writeSynced(file, bytes) {
  await mkdir(path.dirname(file), { recursive: true });
  const handle = await open(file, 'wx', 0o600);
  try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
}

/**
 * The archived plans whose files are here (state `archived`). `before` (ISO 8601 with an offset) keeps those whose
 * later of `finished_at` and `restored_at` is earlier. Reads sizes, not contents.
 * Returns `{plans: [{plan_key, bytes, finished_at, task_count, in_git}]}`, sorted by plan_key.
 */
export async function listTodoArchivedPlans({ repoRoot, before } = {}) {
  const root = await rootOf(repoRoot);
  const keys = await listTodoArchivedPlanKeys(root);
  if (keys.length === 0) return { plans: [] };
  const entries = new Map((await todoArchiveEntries(root)).map((entry) => [entry.plan_key, entry]));
  const committed = await committedTodoPlanKeys(root);
  const plans = [];
  for (const planKey of keys) {
    const { state, record } = await planState(root, planKey);
    if (state !== 'archived') continue;
    const entry = record.index_entry ?? entries.get(planKey);
    if (before !== undefined && freshAt(entry.finished_at, record.restored_at) >= Date.parse(before)) continue;
    let bytes = 0;
    for (const { file } of await unitFiles(root, planKey)) bytes += (await lstat(file).catch(gone))?.size ?? 0;
    plans.push({ plan_key: planKey, bytes, finished_at: entry.finished_at, task_count: entry.tasks.length, in_git: committed.has(planKey) });
  }
  return { plans };
}

/**
 * Copy one archived plan into `to` (empty or new, any path); the Store is not changed and no lock is taken.
 * Returns `{plan_key, files: <count>, bytes, digest}`.
 * Throws PLAN_NOT_ARCHIVED, PLAN_NOT_FOUND, PLAN_STORED_ELSEWHERE, PLAN_DELETED, ARCHIVE_EXPORT_TARGET_NOT_EMPTY,
 * ARCHIVE_EXPORT_UNSTABLE.
 */
export async function exportTodoArchivedPlan({ repoRoot, planKey, to, onProtocolStage = null } = {}) {
  const root = await rootOf(repoRoot);
  const present = async () => {
    const record = await archivedRecord(root, planKey);
    if (isTodoArchiveAway(record)) throw todoPlanAwayError(record);
  };
  await present();
  const target = path.resolve(to);
  const occupied = () => refuse('ARCHIVE_EXPORT_TARGET_NOT_EMPTY', planKey, 'Give --to an empty or new directory.', { to: target });
  const created = await mkdir(target, { recursive: true }).catch((error) => { if (error.code === 'EEXIST' || error.code === 'ENOTDIR') occupied(); throw error; });
  if ((await readdir(target)).length > 0) occupied();
  const empty = async () => { for (const name of await readdir(target)) await rm(path.join(target, name), { recursive: true, force: true }); };
  for (let attempt = 0; attempt < EXPORT_TRIES; attempt += 1) {
    const listed = await unitFiles(root, planKey);
    if (onProtocolStage) await onProtocolStage('offload_export_listed');
    const files = [];
    for (const { path: name, file } of listed) {
      const bytes = await readFile(file).catch(gone);
      if (bytes === null) break;
      await writeSynced(path.join(target, name), bytes);
      files.push({ path: name, bytes: bytes.length, sha256: sha256Bytes(bytes) });
    }
    // A removal during the copy leaves a short list without any read failing: the state decides first.
    try { await present(); } catch (error) { await empty(); throw error; }
    if (files.length < listed.length) { await empty(); continue; }
    const manifest = await readManifest(root);
    const digest = digestOf(files);
    // The host removes the plan right after, so the copy's directory entries are durable before export.json says it is complete.
    await syncDirectories(target, files.map(({ path: name }) => name));
    if (created !== undefined) {
      for (const parent of createdDirectoryParents(target, created)) await fsyncDirectory(parent);
    }
    await atomicWrite(path.join(target, 'export.json'), canonicalLine({ schema: TODO_ARCHIVE_EXPORT_SCHEMA,
      project_id: manifest.project_id, plan_key: planKey, digest, files }));
    return { plan_key: planKey, files: files.length, bytes: totalBytes(files), digest };
  }
  return refuse('ARCHIVE_EXPORT_UNSTABLE', planKey, 'The plan kept changing (a compaction); export again later.', { to: target });
}

/** Both locks, Store then notes; the Store lock first settles an interrupted move or removal. */
const locked = (root, write) => withLock(root, (assertHeld) => withTodoNoteLock(root,
  (assertNotesHeld) => write(async () => { await assertHeld(); await assertNotesHeld(); })));

/**
 * Remove one archived plan's files. Exactly one form: `{digest}` (a copy is kept elsewhere: `offloaded`) or
 * `{delete: true, before}` (no copy: `deleted`; also for an offloaded plan).
 * Returns `{outcome, plan_key, in_git, ...}`:
 *   'removed'  plus `state: 'offloaded' | 'deleted'`, `removed`
 *   'gone'     plus `state`, `removed` of the removal that already happened
 *   'changed'  nothing removed: the digest differs, or the plan is not older than `before`
 * Throws PLAN_NOT_ARCHIVED, PLAN_NOT_FOUND.
 */
export async function removeTodoArchivedPlan({ repoRoot, planKey, digest, delete: deleteWithoutCopy, before, now, onProtocolStage = null } = {}) {
  if (deleteWithoutCopy === true ? digest !== undefined || Number.isNaN(Date.parse(before)) : typeof digest !== 'string' || before !== undefined) {
    throw new TypeError('removeTodoArchivedPlan takes either {digest} or {delete: true, before}');
  }
  const root = await rootOf(repoRoot);
  const stage = async (name) => { if (onProtocolStage) await onProtocolStage(name); };
  await archivedRecord(root, planKey);
  const inGit = (await committedTodoPlanKeys(root)).has(planKey);
  // The first read of a large plan from disk takes longer than writers wait, so read it once before the locks. This only
  // warms the file cache: the check under the locks reads again and alone decides the answer.
  if (!deleteWithoutCopy) for (const { file } of await unitFiles(root, planKey)) await readFile(file).catch(gone);
  await stage('offload_read');
  return locked(root, async (assertHeld) => {
    const record = await archivedRecord(root, planKey);
    const answer = (outcome, more = {}) => ({ outcome, plan_key: planKey, in_git: inGit, ...more });
    if (record.state === 'deleted' || (record.state === 'offloaded' && !deleteWithoutCopy)) {
      return answer('gone', { state: record.state, removed: record.removed });
    }
    let size = record.removed;
    if (record.state === 'archived') {
      const files = [];
      for (const { path: name, file } of await unitFiles(root, planKey)) {
        if (deleteWithoutCopy) { files.push({ bytes: (await lstat(file)).size }); continue; }
        const bytes = await readFile(file);
        files.push({ path: name, bytes: bytes.length, sha256: sha256Bytes(bytes) });
      }
      if (!deleteWithoutCopy && digestOf(files) !== digest) return answer('changed');
      size = { files: files.length, bytes: totalBytes(files) };
    }
    if (deleteWithoutCopy) {
      const entry = record.index_entry ?? (await todoArchiveEntries(root)).find(({ plan_key: key }) => key === planKey);
      if (!(freshAt(entry.finished_at, record.restored_at) < Date.parse(before))) return answer('changed');
    }
    await assertHeld();
    if (record.state === 'archived') await pinTodoArchiveGroup(root, await readManifest(root), record.group);
    await stage('offload_pinned');
    await writeTodoArchiveRemoving(root, [...await readTodoArchiveRemoving(root), planKey]);
    await stage('offload_listed');
    const state = deleteWithoutCopy ? 'deleted' : 'offloaded';
    const removed = { at: new Date(now ?? Date.now()).toISOString(), digest: deleteWithoutCopy ? null : digest,
      files: size.files, bytes: size.bytes };
    await assertHeld();
    // The commit point: from here the plan is away, and whoever takes the lock next deletes what is left.
    await writeTodoArchiveRecord(root, { ...(await locate(root, planKey)).record, state, removed });
    await stage('offload_committed');
    const busy = await clearTodoArchiveUnit(root, planKey);
    await stage('offload_deleted');
    if (busy === null) await writeTodoArchiveRemoving(root, (await readTodoArchiveRemoving(root)).filter((key) => key !== planKey));
    return answer('removed', { state, removed });
  });
}

/** A path of an export list that stays inside the unit. */
function isUnitPath(value) {
  if (typeof value !== 'string' || /[\\:\0]/u.test(value) || value === 'plan/archive.json') return false;
  const segments = value.split('/');
  return segments.length > 1 && ['plan', 'notes'].includes(segments[0])
    && segments.every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

/** The file list of `from/export.json`, once it is this plan's export with the digest recorded at removal. */
async function readExportList(root, planKey, from, removedDigest) {
  const mismatch = (field) => refuse('ARCHIVE_RESTORE_MISMATCH', planKey,
    `Give --from the export of this plan with digest ${removedDigest}.`, { field });
  let value;
  try { value = JSON.parse(await readFile(path.join(from, 'export.json'), 'utf8')); } catch { mismatch('export'); }
  if (value?.schema !== TODO_ARCHIVE_EXPORT_SCHEMA || !Array.isArray(value.files)) mismatch('export');
  if (value.project_id !== (await readManifest(root)).project_id) mismatch('project_id');
  if (value.plan_key !== planKey) mismatch('plan_key');
  if (value.digest !== removedDigest || digestOf(value.files) !== removedDigest) mismatch('digest');
  if (!value.files.every((entry) => isUnitPath(entry?.path)) || new Set(value.files.map((entry) => entry.path)).size !== value.files.length) {
    mismatch('files');
  }
  return value.files;
}

/**
 * The parents whose entries `mkdir(target, {recursive: true})` changed, where `created` is what it returned: on Windows
 * the `\\\\?\\` form of the first directory made, so both sides compare in that form. Never walks past the root.
 */
export function createdDirectoryParents(target, created, paths = path) {
  const first = paths.toNamespacedPath(created);
  const parents = [];
  for (let directory = target; paths.dirname(directory) !== directory; directory = paths.dirname(directory)) {
    parents.push(paths.dirname(directory));
    if (paths.toNamespacedPath(directory) === first) break;
  }
  return parents;
}

/** Make the directory entries of the unit files `names` under `top` durable. */
async function syncDirectories(top, names) {
  const directories = new Set([top]);
  for (const name of names) {
    for (let directory = path.dirname(path.join(top, name)); directory !== top; directory = path.dirname(directory)) directories.add(directory);
  }
  for (const directory of directories) await fsyncDirectory(directory);
}

/** Copy the listed files into `staging`, each checked against the list, and make them durable. */
async function stageFiles(planKey, from, staging, files) {
  const mismatch = () => refuse('ARCHIVE_RESTORE_MISMATCH', planKey, 'The export is damaged; give --from an intact copy.', { field: 'files' });
  for (const { path: name, bytes: length, sha256 } of files) {
    const source = path.join(from, name);
    if (!(await lstat(source).catch(gone))?.isFile()) mismatch();
    const bytes = await readFile(source);
    if (bytes.length !== length || sha256Bytes(bytes) !== sha256) mismatch();
    await writeSynced(path.join(staging, name), bytes);
  }
  await syncDirectories(staging, files.map(({ path: name }) => name));
}

/**
 * Take back the files of an offloaded plan from `from`, an export with the digest recorded at removal.
 * Returns `{outcome: 'restored' | 'present', plan_key}` ('present': the files are already here, or the plan has not
 * left the working store).
 * Throws PLAN_NOT_FOUND, PLAN_DELETED, ARCHIVE_RESTORE_MISMATCH, ARCHIVE_FILES_BUSY.
 */
export async function restoreTodoArchivedPlan({ repoRoot, planKey, from, now, onProtocolStage = null } = {}) {
  const root = await rootOf(repoRoot);
  const stage = async (name) => { if (onProtocolStage) await onProtocolStage(name); };
  const answer = (outcome) => ({ outcome, plan_key: planKey });
  /** The record while the plan is offloaded; null once its files are here. */
  const offloaded = async () => {
    const { state, record } = await planState(root, planKey);
    if (state === 'deleted') throw todoPlanAwayError(record);
    if (state === 'absent') refuse('PLAN_NOT_FOUND', planKey, 'Check the plan key.');
    return state === 'offloaded' ? record : null;
  };
  const before = await offloaded();
  if (before === null) return answer('present');
  const source = path.resolve(from);
  const files = await readExportList(root, planKey, source, before.removed.digest);
  // Outside .lattice/todo, so a store commit never picks a half copy up; no lock, the copy can be gigabytes.
  const planStaging = path.resolve(root, RESTORING_REF, planKey);
  await ensureGeneratedDirectory(root, `${RESTORING_REF}/${planKey}/x`);
  await writeFile(path.resolve(root, RESTORING_REF, '.gitignore'), '*\n', { flag: 'wx' }).catch((error) => { if (error.code !== 'EEXIST') throw error; });
  const staging = await mkdtemp(path.join(planStaging, `${randomBytes(4).toString('hex')}-`));
  try {
    try { await stageFiles(planKey, source, staging, files); } catch (error) {
      // Another restore of this plan committed and cleared the staging folders.
      if (await offloaded() === null) return answer('present');
      throw error;
    }
    await stage('offload_restore_staged');
    return await locked(root, async (assertHeld) => {
      const record = await offloaded();
      if (record === null) {
        await rm(planStaging, { recursive: true, force: true });
        return answer('present');
      }
      if (record.removed.digest !== before.removed.digest) {
        refuse('ARCHIVE_RESTORE_MISMATCH', planKey, `Give --from the export with digest ${record.removed.digest}.`, { field: 'digest' });
      }
      await assertHeld();
      const busy = await clearTodoArchiveUnit(root, planKey);
      if (busy !== null) refuse('ARCHIVE_FILES_BUSY', planKey, `Close the program that holds ${busy} and run restore again.`, { path: busy });
      await writeTodoArchiveRemoving(root, (await readTodoArchiveRemoving(root)).filter((key) => key !== planKey));
      await stage('offload_restore_cleared');
      const plan = planDirectory(root, planKey);
      for (const { name } of await listOrEmpty(path.join(staging, 'plan'))) await rename(path.join(staging, 'plan', name), path.join(plan, name));
      await fsyncDirectory(plan);
      if (files.some(({ path: name }) => name.startsWith('notes/'))) {
        const notes = notesDirectory(root, planKey);
        await mkdir(path.dirname(notes), { recursive: true });
        await rename(path.join(staging, 'notes'), notes);
        await fsyncDirectory(path.dirname(notes));
      }
      await stage('offload_restore_renamed');
      await assertHeld();
      await writeTodoArchiveRecord(root, { ...record, state: 'archived', removed: null, restored_at: new Date(now ?? Date.now()).toISOString() });
      await stage('offload_restore_committed');
      await rm(planStaging, { recursive: true, force: true });
      return answer('restored');
    });
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
