// Store base: constants, typed errors, newer-schema refusal, writer capability and shared filesystem helpers.
// Part of the Store split (Issue #350); src/todo-store.mjs re-exports the public surface.
import packageJson from '../package.json' with { type: 'json' };
import { fsyncDirectory } from './fs-dir-sync.mjs';
import { renamePublishedFile, syncPublishedFile } from './fs-publish.mjs';
import { TODO_COORDINATION_MODES, TODO_EVENT_KINDS, exactRecord, isTodoDigest, isTodoIdentifier, todoSelfDigest, validateTodoManifest, validateTodoPlan } from './todo-contracts.mjs';
import { validateTodoWitnessSet } from './todo-independence-contracts.mjs';
import { randomBytes } from 'node:crypto';
import { lstat, mkdir, open, readFile, readdir, realpath, rm } from 'node:fs/promises';
import path from 'node:path';

export const STORE_ROOT_REF = '.lattice/todo';
export const MANIFEST_REF = `${STORE_ROOT_REF}/manifest.json`;
export const CROSS_PLAN_IMPORT_TRANSACTIONS_REF = `${STORE_ROOT_REF}/transactions/imports`;
export const CROSS_PLAN_RECOVERY_CLAIMS_REF = `${STORE_ROOT_REF}/.cross-plan-recovery`;
export const CROSS_PLAN_IMPORT_TRANSACTION_SCHEMA = 'lattice.todo_cross_plan_import_transaction.v1';
export const SOURCE_CUTOVER_BARRIER_REF = `${STORE_ROOT_REF}/source-cutover-recovery.json`;
export const SOURCE_CUTOVER_RECOVERY_CAPABILITY = Symbol('lattice.todo.source-cutover-recovery');
export const ARCHIVE_ROOT_REF = `${STORE_ROOT_REF}/archive`;
export const ARCHIVE_PLANS_REF = `${ARCHIVE_ROOT_REF}/plans`;
export const STORE_LOCK_HELD = Symbol('lattice.todo.lock-held');
const WRITER_CALLERS = new Set(['g4-migration', 'g5-authoring', 'todo-relations', 'todo-splits']);
export const TODO_REVISION_SCHEMAS = Object.freeze([
  'lattice.todo_revision.v1', 'lattice.todo_revision.v2',
]);
export const PHASE_TODO_REVISION_SCHEMAS = Object.freeze([
  'lattice.phase_todo_revision.v1', 'lattice.phase_todo_revision.v2',
  'lattice.phase_todo_revision.v3', 'lattice.phase_todo_revision.v4',
  'lattice.phase_todo_revision.v5',
]);

export class TodoStoreError extends Error {
  constructor(code, reason, message = reason, detail = {}) {
    super(message);
    this.name = 'TodoStoreError';
    this.code = code;
    this.detail = { reason, ...detail };
  }
}

export function createTodoStoreWriter(options = {}) {
  if (!exactRecord(options, ['caller']) || !WRITER_CALLERS.has(options.caller)) {
    throw new TypeError('todo store writer caller must be g4-migration, g5-authoring, todo-relations or todo-splits');
  }
  return Object.freeze({ schema: 'lattice.todo_store_writer.v1', caller: options.caller });
}

export function fail(code, reason, detail) {
  throw new TodoStoreError(code, reason, reason, detail);
}

// No Store yet is an empty project, not a broken one (same classification as `status`): never invite repair or deletion.
export function failUninitialized() {
  fail('STORE_UNINITIALIZED', 'store_uninitialized', {
    ref: STORE_ROOT_REF, next_action: 'lattice plan create --template --json',
  });
}

/** Absent manifest: uninitialized when no Store exists yet; a Store without its manifest stays STORE_INCONSISTENT. */
export async function failManifestMissing(repoRoot) {
  if (await isUninitializedTodoStore({ repoRoot })) failUninitialized();
  fail('STORE_INCONSISTENT', 'artifact_missing', { ref: MANIFEST_REF });
}

const upgradeAction = (what) => `${what} was written by a newer Lattice than ${packageJson.version}. The record is`
  + ` not corrupt: do not repair or delete it. Upgrade Lattice on this host to a version newer than`
  + ` ${packageJson.version}, then run the command again.`;

export function rejectUnsupportedRevisionSchema(value, { family, supportedSchemas }) {
  const schema = value?.schema;
  if (typeof schema === 'string'
    && new RegExp(`^lattice\\.${family}\\.v[1-9]\\d*$`, 'u').test(schema)
    && !supportedSchemas.includes(schema)) {
    fail('UNSUPPORTED_SCHEMA', 'unsupported_revision_schema', {
      schema, supported_schemas: [...supportedSchemas], next_action: upgradeAction(`Schema ${schema}`),
    });
  }
}

// Reader registration (newer-value-says-upgrade): the newest schema of each Store record family this
// reader knows. Bump it in the same diff that teaches the validator a new version.
export const NEWEST_KNOWN_TODO_SCHEMA = Object.freeze({ todo_event: 4, todo_plan: 10, todo_manifest: 2, todo_notice_acks: 2, todo_notice_waits: 1, chart_meta: 1,
  todo_relation_event: 1, todo_relation_summary: 1, todo_witness_set: 6, todo_witness_done: 1, todo_split_record: 1, todo_archive_plan: 2 });
/** `archive.json` in an archived plan's folder: the manifest descriptor it left with (dfd-store-archive.md). */
export const validateTodoArchivePlan = (value) => typeof value?.plan_key === 'string'
  && value.descriptor?.plan_key === value.plan_key && Array.isArray(value.group)
  // v2 (dfd-store-offload.md) pins the index entry, and stays in place of a plan whose files were removed.
  && (value.schema === 'lattice.todo_archive_plan.v1' ? ['moving', 'archived'].includes(value.state)
    : value.schema === 'lattice.todo_archive_plan.v2' && value.index_entry?.plan_key === value.plan_key
      && (['moving', 'archived'].includes(value.state) ? value.removed === null
        : ['offloaded', 'deleted'].includes(value.state) && typeof value.removed?.at === 'string'));
/** `witness-done/<plan_key>.json`: the declared paths of finished tasks that left the witness set (dfd-witness-declare.md). */
export const TODO_WITNESS_DONE_SCHEMA = 'lattice.todo_witness_done.v1';
const pathList = (value) => Array.isArray(value) && value.every((entry) => typeof entry === 'string' && entry.length > 0);
export const validateTodoWitnessDone = (value) => exactRecord(value, ['schema', 'project_id', 'plan_key', 'tasks'])
  && value.schema === TODO_WITNESS_DONE_SCHEMA && isTodoIdentifier(value.project_id) && isTodoIdentifier(value.plan_key)
  && value.tasks !== null && typeof value.tasks === 'object' && !Array.isArray(value.tasks)
  && Object.entries(value.tasks).every(([taskId, row]) => isTodoIdentifier(taskId)
    && exactRecord(row, ['owns', 'reads', 'writes']) && [row.owns, row.reads, row.writes].every(pathList));
export const NEWER_SCHEMA_FAMILY = new Map([[validateTodoPlan, 'todo_plan'], [validateTodoManifest, 'todo_manifest'],
  [validateTodoWitnessSet, 'todo_witness_set'], [validateTodoWitnessDone, 'todo_witness_done'],
  [validateTodoArchivePlan, 'todo_archive_plan']]);
const vocabularyWord = (value) => typeof value === 'string' && /^[a-z][a-z0-9_-]{0,63}$/u.test(value);

export function newerSchema(value, family) {
  const match = typeof value?.schema === 'string' ? value.schema.match(/^lattice\.([a-z_]+)\.v([1-9]\d{0,5})$/u) : null;
  return match !== null && match[1] === family && Number(match[2]) > NEWEST_KNOWN_TODO_SCHEMA[family]
    ? { pointer: '/schema', value: value.schema } : null;
}

// An event this reader cannot validate is "newer", not corrupt, when it names a higher event schema, or
// when it is intact (its own digest matches: the bytes are what a writer wrote) and names an event kind
// or coordination mode this reader does not know. Everything else stays STORE_CORRUPT.
export function newerEventValue(event) {
  const schema = newerSchema(event, 'todo_event');
  if (schema !== null) return schema;
  let intact = false;
  try { intact = isTodoDigest(event?.event_digest) && event.event_digest === todoSelfDigest(event, 'event_digest'); } catch { /* not intact */ }
  if (!intact) return null;
  if (vocabularyWord(event.kind) && !TODO_EVENT_KINDS.includes(event.kind)) return { pointer: '/kind', value: event.kind };
  const mode = event.kind === 'coordination_mode' ? event.payload?.mode : undefined;
  return vocabularyWord(mode) && !TODO_COORDINATION_MODES.includes(mode) ? { pointer: '/payload/mode', value: mode } : null;
}

export function failNewer({ pointer, value }, ref) {
  fail('UNSUPPORTED_SCHEMA', 'newer_lattice_value', {
    ...(ref === null ? {} : { ref }), pointer, value, reader_version: packageJson.version,
    required_version: `>${packageJson.version}`,
    next_action: upgradeAction(`The value '${value}' at ${pointer}${ref === null ? '' : ` in ${ref}`}`),
  });
}

/** Side records outside the lifecycle (the notice ack set) use the same upgrade refusal. */
export function rejectNewerTodoSchema(value, family, ref) {
  const newer = newerSchema(value, family);
  if (newer !== null) failNewer(newer, ref);
}

export function requireTodoStoreWriter(writer, caller) { requireWriter(writer, caller); }

export function requireWriter(writer, caller) {
  if (!exactRecord(writer, ['schema', 'caller']) || writer.schema !== 'lattice.todo_store_writer.v1'
    || writer.caller !== caller) throw new TypeError(`writer capability for ${caller} required`);
}

export const nullableString = (value) => (typeof value === 'string' ? value : null);

export const todoPathExists = (absolute) => lstat(absolute).then(() => true, (error) => {
  if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return false;
  throw error;
});

/** `plans/<key>`, or the archive's folder once an archived plan has moved there (by-key readers of a plan folder). */
export async function todoPlanFolderRef(repoRoot, planKey) {
  const working = `${STORE_ROOT_REF}/plans/${planKey}`;
  if (await todoPathExists(path.resolve(repoRoot, working))) return working;
  const archived = `${ARCHIVE_PLANS_REF}/${planKey}`;
  return await todoPathExists(path.resolve(repoRoot, archived)) ? archived : working;
}

export async function canonicalRepoRoot(repoRoot) {
  try { return await realpath(repoRoot); } catch { return path.resolve(repoRoot); }
}

/** The derived directory `dirname(ref)` under `root`, made when absent; a symlink or alias on the way is refused. */
export async function ensureGeneratedDirectory(root, ref) {
  let directory = root;
  for (const segment of path.posix.dirname(ref).split('/')) {
    directory = path.join(directory, segment);
    if (segment !== '.lattice') await mkdir(directory).catch((error) => { if (error?.code !== 'EEXIST') throw error; });
    const stats = await lstat(directory);
    if (stats.isSymbolicLink() || !stats.isDirectory() || await realpath(directory) !== directory) {
      fail('STORE_DISPLAY_CHECKPOINT_UNSAFE', 'unsafe_checkpoint_directory', { ref: path.relative(root, directory) });
    }
  }
}

export async function atomicWrite(absolute, bytes) {
  await mkdir(path.dirname(absolute), { recursive: true });
  const temporary = path.join(path.dirname(absolute), `.${path.basename(absolute)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  let handle;
  try {
    handle = await open(temporary, 'wx', 0o600);
    await handle.writeFile(bytes);
    await syncPublishedFile(handle, absolute);
    await handle.close(); handle = null;
    await renamePublishedFile(temporary, absolute);
    await fsyncDirectory(path.dirname(absolute));
  } finally {
    if (handle) await handle.close();
    await rm(temporary, { force: true });
  }
}

export async function atomicWriteMode(absolute, bytes, mode) {
  await mkdir(path.dirname(absolute), { recursive: true });
  const temporary = path.join(path.dirname(absolute),
    `.${path.basename(absolute)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  let handle;
  try {
    handle = await open(temporary, 'wx', mode);
    await handle.writeFile(bytes); await handle.chmod(mode);
    await syncPublishedFile(handle, absolute);
    await handle.close(); handle = null;
    await renamePublishedFile(temporary, absolute);
    await fsyncDirectory(path.dirname(absolute));
  } finally {
    if (handle) await handle.close();
    await rm(temporary, { force: true });
  }
}

export function resolveCanonicalTaskId(plan, requestedTaskId) {
  if (requestedTaskId === null || requestedTaskId === undefined) return requestedTaskId;
  const exact = plan.tasks.find(({ task_id: taskId }) => taskId === requestedTaskId);
  if (exact) return exact.task_id;
  const folded = requestedTaskId.toLowerCase();
  const matches = plan.tasks.filter(({ task_id: taskId }) => taskId.toLowerCase() === folded);
  if (matches.length === 0) fail('TASK_NOT_FOUND', 'task_not_found', {
    requested_task_id: requestedTaskId,
  });
  if (matches.length > 1) fail('TASK_ID_AMBIGUOUS', 'task_id_case_ambiguous', {
    requested_task_id: requestedTaskId,
    matching_task_ids: matches.map(({ task_id: taskId }) => taskId).sort(),
  });
  return matches[0].task_id;
}

export async function protocolStage(options, stage) {
  if (typeof options.onProtocolStage === 'function') await options.onProtocolStage(stage);
}

export const sameDirectoryIdentity = (left, right) => left !== null && right !== null
  && left.dev === right.dev && left.ino === right.ino;

// Host-local notice ack sets and wait files (and their temp files) of a store that is gone; see todo-notice-store.mjs.
export const NOTICE_ACK_RESIDUE = /^(?:\.gitignore|\.?(?:wait-)?[0-9a-f]{16}\.json(?:\.\d+\.[0-9a-f]{12}\.tmp)?)$/u;

export async function transientStoreDirectory(root, allowNotes = true, allowAcks = false) {
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (entry.isFile() && (entry.name === '.write.lock' || /^\.write\.lock\..+\.(?:tmp|stale)$/u.test(entry.name)
      || (allowAcks && NOTICE_ACK_RESIDUE.test(entry.name)))) continue;
    if (!entry.isDirectory()) return false;
    const child = path.join(root, entry.name);
    if (allowNotes && ['notes', 'notices'].includes(entry.name)) {
      if (!await transientStoreDirectory(child, false, entry.name === 'notices')) return false;
    } else if (['.cross-plan-recovery', '.write.lock.recovery'].includes(entry.name)) {
      for (const claim of await readdir(child, { withFileTypes: true })) {
        if (!claim.isDirectory() || (await readdir(path.join(child, claim.name))).length !== 0) return false;
      }
    } else return false;
  }
  return true;
}

export async function uninitializedStoreLayout(repoRoot) {
  const parent = await lstat(path.join(repoRoot, '.lattice')).catch((error) => {
    if (error?.code !== 'ENOENT') throw error;
    return null;
  });
  if (parent === null) return { uninitialized: true, identity: null };
  if (parent.isSymbolicLink() || !parent.isDirectory()) {
    return { uninitialized: false, identity: null, unsafeParent: true };
  }
  const root = path.join(repoRoot, STORE_ROOT_REF);
  const identity = await lstat(root).catch((error) => {
    if (error?.code !== 'ENOENT') throw error;
    return null;
  });
  if (identity === null) return { uninitialized: true, identity };
  if (identity.isSymbolicLink() || !identity.isDirectory()) return { uninitialized: false, identity };
  try { return { identity, uninitialized: await transientStoreDirectory(root) }; }
  catch (error) {
    if (error?.code === 'ENOENT' && await lstat(root).catch((missing) => {
      if (missing?.code !== 'ENOENT') throw missing;
      return null;
    }) === null) return { uninitialized: true, identity: null };
    throw error;
  }
}

/** Discovery only; liveness and the final publication decision stay in the transaction. */
export async function isUninitializedTodoStore({ repoRoot = process.cwd() } = {}) {
  return (await uninitializedStoreLayout(path.resolve(repoRoot))).uninitialized;
}

export async function exactFileOrNull(absolute) {
  try {
    const state = await lstat(absolute);
    if (state.isSymbolicLink() || !state.isFile()) fail('REVISION_CONFLICT', 'revision_artifact_unsafe');
    return readFile(absolute);
  } catch (error) {
    if (error instanceof TodoStoreError) throw error;
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

export async function ensureSafeStoreDirectory(repoRoot, target) {
  const requestedStoreRoot = path.resolve(repoRoot, STORE_ROOT_REF);
  const requested = path.resolve(target);
  if (requested !== requestedStoreRoot && !requested.startsWith(`${requestedStoreRoot}${path.sep}`)) {
    fail('REVISION_CONFLICT', 'revision_directory_outside_store');
  }
  const canonicalRepoRoot = await realpath(repoRoot);
  const storeRoot = path.resolve(canonicalRepoRoot, STORE_ROOT_REF);
  const absolute = path.resolve(storeRoot, path.relative(requestedStoreRoot, requested));
  let current = storeRoot;
  const parts = path.relative(storeRoot, absolute).split(path.sep).filter(Boolean);
  for (const part of ['', ...parts]) {
    if (part !== '') current = path.join(current, part);
    let state;
    try { state = await lstat(current); }
    catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      await mkdir(current, { mode: 0o700 });
      await fsyncDirectory(path.dirname(current));
      state = await lstat(current);
    }
    if (state.isSymbolicLink() || !state.isDirectory() || await realpath(current) !== current) {
      fail('REVISION_CONFLICT', 'revision_directory_unsafe');
    }
  }
}
