import { todoSelfDigest } from './todo-contracts.mjs';
import { readTodoStore, readTodoCarriedBlocks } from './todo-store.mjs';
import { TODO_CHARTS_ROOT_ENV } from './todo-external.mjs';
import { projectTodoBlockers, todoBlockerKey } from './todo-blockers.mjs';
import { listTodoConnectionWaiters, waitersByTask } from './todo-waiters.mjs';

/** The Store, or null where none exists yet (the BellTeam reads walk every chart directory). */
async function readTodoStoreOrNull(repoRoot) {
  try { return await readTodoStore({ repoRoot }); }
  catch (error) {
    if (error?.code !== 'STORE_UNINITIALIZED') throw error;
    return null;
  }
}

/** `todo blockers` (blockers-list, dfd-blockers.md): every blocked task with its full reason and unblock command. */
export async function blockerList({ repoRoot }) {
  const store = await readTodoStoreOrNull(repoRoot);
  // blockers-carry: a task blocked before a revision has its block event in an earlier version's journal.
  const blockEvents = new Map();
  for (const member of store?.members ?? []) {
    const taskIds = member.tasks.filter((state) => state.status === 'blocked' && !member.journal.events
      .some((event) => event.kind === 'block' && event.task_id === state.task_id)).map(({ task_id: id }) => id);
    if (taskIds.length === 0) continue;
    for (const [taskId, event] of await readTodoCarriedBlocks({ repoRoot, member, taskIds })) {
      if (event !== null) blockEvents.set(todoBlockerKey(member.plan.plan_key, taskId), event);
    }
  }
  const result = {
    schema: 'lattice.todo_blockers_result.v1', project_id: store?.project_id ?? null,
    blockers: store === null ? [] : projectTodoBlockers(store, { blockEvents }),
    result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

/** n2: the waiters of every task of `store` as result fields; a failed scan is named, never "no waiters". */
export async function waitersFields(store, env, options = {}) {
  // A single chart (no charts root) has no other chart to wait from: results keep their shape, `todo waiters` answers empty.
  if (options.always !== true && !(typeof env?.[TODO_CHARTS_ROOT_ENV] === 'string' && env[TODO_CHARTS_ROOT_ENV] !== '')) return {};
  try {
    const { waiters, unread } = await listTodoConnectionWaiters(store, env, { repoRoot: options.repoRoot, open: options.open === true, planKey: options.planKey ?? null });
    return { waiters: waitersByTask(waiters, options), waiters_unread: unread };
  } catch (error) {
    return { waiters: null, waiters_unavailable: error?.detail?.reason ?? error?.message ?? 'waiters_unreadable' };
  }
}

/** `todo waiters [--plan <key>] [--task <id>] [--open]`: who waits on tasks of this chart through 接続, from other charts. */
export async function todoWaiters({ repoRoot, env, planKey = null, taskId = null, open = false }) {
  const store = await readTodoStoreOrNull(repoRoot);
  const fields = store === null ? { waiters: [], waiters_unread: [] }
    : await waitersFields(store, env, { open, planKey, taskId, always: true, repoRoot });
  const result = { schema: 'lattice.todo_waiters_result.v1', project_id: store?.project_id ?? null,
    tasks: fields.waiters ?? [], unread: fields.waiters_unread ?? [],
    ...(fields.waiters === null ? { waiters_unavailable: fields.waiters_unavailable } : {}), result_digest: '' };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

/** n2: a done, retire or reopen names who waits on that task (all states), so its writer sees whom the change re-judged. */
export async function withWaiters(repoRoot, result, env, { store: postWrite = null } = {}) {
  if (result === null || typeof result !== 'object' || typeof result.result_digest !== 'string'
    || typeof result.plan_key !== 'string' || typeof result.task_id !== 'string') return result;
  const store = postWrite ?? await readTodoStoreOrNull(repoRoot);
  const fields = store === null ? { waiters: null, waiters_unavailable: 'store_missing' }
    : await waitersFields(store, env, { planKey: result.plan_key, taskId: result.task_id, repoRoot });
  if (!('waiters' in fields)) return result;
  const carried = { ...result, ...fields, waiters: fields.waiters === null ? null : (fields.waiters[0]?.waiters ?? []),
    result_digest: '' };
  carried.result_digest = todoSelfDigest(carried, 'result_digest');
  return carried;
}
