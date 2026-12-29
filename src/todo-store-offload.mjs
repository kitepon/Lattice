// Offload port for archived plans (docs/architecture/dfd-store-offload.md). Store ports; Plan consumes them through
// the facade src/todo-store.mjs. Names and shapes only: every port throws until the Store half is implemented.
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

export const TODO_ARCHIVE_EXPORT_SCHEMA = 'lattice.todo_archive_export.v1';

const unimplemented = (port) => { throw new Error(`${port} is not implemented yet`); };

/**
 * The archived plans whose files are here (state `archived`). `before` (ISO 8601 with an offset) keeps those whose
 * later of `finished_at` and `restored_at` is earlier. Reads sizes, not contents.
 * Returns `{plans: [{plan_key, bytes, finished_at, task_count, in_git}]}`, sorted by plan_key.
 */
export async function listTodoArchivedPlans({ repoRoot, before } = {}) {
  return unimplemented('listTodoArchivedPlans');
}

/**
 * Copy one archived plan into `to` (empty or new, any path); the Store is not changed and no lock is taken.
 * Returns `{plan_key, files: <count>, bytes, digest}`.
 * Throws PLAN_NOT_ARCHIVED, PLAN_NOT_FOUND, PLAN_STORED_ELSEWHERE, PLAN_DELETED, ARCHIVE_EXPORT_TARGET_NOT_EMPTY,
 * ARCHIVE_EXPORT_UNSTABLE.
 */
export async function exportTodoArchivedPlan({ repoRoot, planKey, to } = {}) {
  return unimplemented('exportTodoArchivedPlan');
}

/**
 * Remove one archived plan's files. Exactly one form: `{digest}` (a copy is kept elsewhere: `offloaded`) or
 * `{delete: true, before}` (no copy: `deleted`; also for an offloaded plan).
 * Returns `{outcome, plan_key, in_git, ...}`:
 *   'removed'  plus `state: 'offloaded' | 'deleted'`, `removed`
 *   'gone'     plus `state`, `removed` of the removal that already happened
 *   'changed'  nothing removed: the digest differs, or the plan is not older than `before`
 * Throws PLAN_NOT_ARCHIVED, PLAN_NOT_FOUND.
 */
export async function removeTodoArchivedPlan({ repoRoot, planKey, digest, delete: deleteWithoutCopy, before, now } = {}) {
  return unimplemented('removeTodoArchivedPlan');
}

/**
 * Take back the files of an offloaded plan from `from`, an export with the digest recorded at removal.
 * Returns `{outcome: 'restored' | 'present', plan_key}` ('present': the files are already here, or the plan has not
 * left the working store).
 * Throws PLAN_NOT_FOUND, PLAN_DELETED, ARCHIVE_RESTORE_MISMATCH, ARCHIVE_FILES_BUSY.
 */
export async function restoreTodoArchivedPlan({ repoRoot, planKey, from, now } = {}) {
  return unimplemented('restoreTodoArchivedPlan');
}
