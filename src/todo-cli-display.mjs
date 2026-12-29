import { createTodoReadiness } from './todo-readiness.mjs';
import { matchFlagCommand } from './todo-authoring-input.mjs';
import { readTodoStore, readTodoPlanCreatedBy, readTodoTaskAdded, readTodoStoreForDisplay } from './todo-store.mjs';
import { projectTodoStatus } from './todo-status.mjs';
import { withTodoPriorityWaits } from './todo-notices.mjs';
import { readTodoExternalTasks, withTodoExternalTasks } from './todo-external.mjs';
import { projectTodoTrees } from './todo-trees.mjs';
import { closedDisplayHistory, compactDisplayStore, decodeHistoryCursor, openDisplayResult } from './todo-store-view.mjs';
import { splitLabels } from './todo-split-labels.mjs';
import { TODO_FLAG_SPECS } from './todo-cli-flags.mjs';
import { waitersFields } from './todo-cli-waiters.mjs';

/**
 * xchart: the display envelope plus `external_tasks`, so a host computing readiness from it sees other charts too;
 * a100: plus `trees`, each task tree and its size, so the host never computes the graph.
 */
export async function displayRead(repoRoot, env, { compact = false, open = false } = {}) {
  const display = await readTodoStoreForDisplay({ repoRoot });
  const externalTasks = display.store ? (await readTodoExternalTasks(display.store, env)).external_tasks : [];
  const result = { schema: 'lattice.todo_display_read_result.v1', ...display, external_tasks: externalTasks,
    trees: display.store ? projectTodoTrees(display.store) : [],
    ...(display.store && splitLabels(display.store).length > 0 ? { labels: splitLabels(display.store) } : {}),
    connections: display.store ? await displayConnections(repoRoot, { ...display.store, external_tasks: externalTasks }) : [],
    ...(display.store ? await waitersFields(display.store, env, { open }) : {}) };
  // trees, labels and connections are read from the full view above; only the shipped store is compacted
  // n3: who added each task (a plan revision, not a journal event), per verified member; a failed read is an empty map.
  const addedByPlan = compact || open ? await tasksAdded(repoRoot, result.store) : new Map();
  const createdByPlan = compact || open ? await plansCreatedBy(repoRoot, result.store) : new Map();
  const light = compact || open ? { ...result, schema: 'lattice.todo_display_compact_result.v1', store: result.store && compactDisplayStore(result.store, { addedByPlan, createdByPlan }) } : result;
  if (!open) return light;
  // next_ready (open v2): `todo status`'s list from this same verified read, so a host needs no second process or Store verification.
  const status = display.state === 'verified'
    ? projectTodoStatus(externalTasks.length > 0 ? { ...display.store, external_tasks: externalTasks } : display.store,
      { planNotes: [], parallelCandidates: [], structureFinalizations: [] }) : null;
  // oldest-goal focus: additive fields, so the open result schema string (Store) stays v2.
  return openDisplayResult({ ...light, next_ready: status?.next_ready ?? null,
    focus_plan_key: status?.focus_plan_key ?? null, focus_goal_card_ids: status?.focus_goal_card_ids ?? [], focus_tree_card_ids: status?.focus_tree_card_ids ?? [] });
}

/** n3: `Map<plan_key, Map<task_id, {at, agent}>>` of the members that have a journal (a raw unverified member has none). */
async function tasksAdded(repoRoot, store) {
  const byPlan = new Map();
  for (const member of store?.members ?? []) {
    if (member.journal === undefined) continue;
    byPlan.set(member.plan.plan_key, await readTodoTaskAdded({ repoRoot, member }).catch(() => new Map()));
  }
  return byPlan;
}

/** s1: `Map<plan_key, {at, agent} | null>` of the members that have a journal; the Store port never throws. */
async function plansCreatedBy(repoRoot, store) {
  const byPlan = new Map();
  for (const member of store?.members ?? []) {
    if (member.journal !== undefined) byPlan.set(member.plan.plan_key, await readTodoPlanCreatedBy({ repoRoot, member }));
  }
  return byPlan;
}

const HISTORY_DEFAULT_LIMIT = 50;

/** `todo display history`: the display envelope plus one page of the tasks of closed trees (newest finish first). */
export async function displayHistory(repoRoot, { limit, before }) {
  const display = await readTodoStoreForDisplay({ repoRoot });
  const trees = display.store ? projectTodoTrees(display.store) : [];
  const { state, verified_at: verifiedAt, source, inconsistency, dropped_members: dropped } = display;
  return { schema: 'lattice.todo_display_history_result.v1', state, verified_at: verifiedAt, source, inconsistency,
    dropped_members: dropped, ...closedDisplayHistory({ store: display.store, trees }, { limit, before }) };
}

/** `display history` flags by name (--json optional): `{limit, before}`, or null for an unknown flag, a bad limit or an unparsable cursor. */
export function historyFlags(argv) {
  const flags = matchFlagCommand(argv, ['display', 'history'], TODO_FLAG_SPECS['display history']);
  if (flags === null || (flags.limit !== undefined && !/^[1-9][0-9]*$/.test(flags.limit))) return null;
  const before = flags.before === undefined ? null : decodeHistoryCursor(flags.before);
  return flags.before !== undefined && before === null ? null
    : { limit: flags.limit === undefined ? HISTORY_DEFAULT_LIMIT : Number(flags.limit), before };
}

/** 接続: `[{plan_key, task_id, connections}]` for every task that has any (the one list: 他条件に接続 and 優先接続). */
async function displayConnections(repoRoot, store) {
  // The display reads unverified members too and must not stop: an unreadable store shows no 接続.
  try {
    const full = await withTodoPriorityWaits(store, { repoRoot });
    const readiness = createTodoReadiness(full);
    return full.members.flatMap(({ plan }) => (plan.tasks ?? []).map((task) => ({ plan_key: plan.plan_key, task_id: task.task_id,
      connections: readiness.allConnections(readiness.key({ ...plan, task_id: task.task_id })) })))
      .filter(({ connections }) => connections.length > 0);
  } catch { return []; }
}

/** xchart: the Store plus its external predecessors' states; every readiness reader reads through this. */
export async function readTodoStoreForReadiness({ repoRoot, env = process.env }) {
  return toReadinessView(await readTodoStore({ repoRoot }), { repoRoot, env });
}

/** The same view over a Store the caller already read. */
export async function toReadinessView(store, { repoRoot, env = process.env }) {
  return withTodoPriorityWaits(await withTodoExternalTasks(store, env), { repoRoot });
}
