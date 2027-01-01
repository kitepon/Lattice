import { TODO_PLAN_NOT_HERE, readTodoArchiveLookup } from './todo-archive-lookup.mjs';
import { createTodoReadiness } from './todo-readiness.mjs';
import { matchFlagCommand } from './todo-authoring-input.mjs';
import { readTodoArchivedPlan, readTodoArchiveSummary, readTodoStore, readTodoPlanCreatedBy, readTodoTaskAdded, readTodoStoreForDisplay } from './todo-store.mjs';
import { projectTodoStatus } from './todo-status.mjs';
import { withTodoPriorityWaits } from './todo-notices.mjs';
import { readTodoExternalTasks, withTodoExternalTasks } from './todo-external.mjs';
import { projectTodoTrees } from './todo-trees.mjs';
import { closedDisplayHistory, compactDisplayStore, decodeHistoryCursor, openDisplayResult, projectTodoCrossPlanDependencies } from './todo-store-view.mjs';
import { splitLabels } from './todo-split-labels.mjs';
import { TODO_FLAG_SPECS } from './todo-cli-flags.mjs';
import { waitersFields } from './todo-cli-waiters.mjs';
import { displayDiagrams } from './todo-diagrams.mjs';

/**
 * xchart: the display envelope plus `external_tasks`, so a host computing readiness from it sees other charts too;
 * a100: plus `trees`, each task tree and its size, so the host never computes the graph.
 */
export async function displayRead(repoRoot, env, { compact = false, open = false } = {}) {
  const display = await readTodoStoreForDisplay({ repoRoot });
  const externalTasks = display.store ? (await readTodoExternalTasks(display.store, env)).external_tasks : [];
  const result = { schema: 'lattice.todo_display_read_result.v1', ...display,
    ...(display.store ? { store: await withDiagrams(display.store) } : {}), external_tasks: externalTasks,
    trees: display.store ? projectTodoTrees(display.store) : [],
    ...(display.store && splitLabels(display.store).length > 0 ? { labels: splitLabels(display.store) } : {}),
    connections: display.store ? await displayConnections(repoRoot, { ...display.store, external_tasks: externalTasks }) : [],
    ...(display.store ? await waitersFields(display.store, env, { open, repoRoot }) : {}) };
  // trees, labels and connections are read from the full view above; only the shipped store is compacted
  // n3: who added each task (a plan revision, not a journal event), per verified member; a failed read is an empty map.
  const addedByPlan = compact || open ? await tasksAdded(repoRoot, result.store) : new Map();
  const createdByPlan = compact || open ? await plansCreatedBy(repoRoot, result.store) : new Map();
  const light = compact || open ? { ...result, schema: 'lattice.todo_display_compact_result.v1', store: result.store && compactDisplayStore(result.store, { addedByPlan, createdByPlan }) } : result;
  const past = display.store ? await archiveSummary(repoRoot) : null;
  if (!open) return withArchive(light, past);
  // next_ready (open v2): `todo status`'s list from this same verified read, so a host needs no second process or Store verification.
  const status = display.state === 'verified'
    ? projectTodoStatus(externalTasks.length > 0 ? { ...display.store, external_tasks: externalTasks } : display.store,
      { planNotes: [], parallelCandidates: [], structureFinalizations: [] }) : null;
  // oldest-goal focus: additive fields, so the open result schema string (Store) stays v2.
  return withArchive(openDisplayResult({ ...light, next_ready: status?.next_ready ?? null,
    focus_plan_key: status?.focus_plan_key ?? null, focus_goal_card_ids: status?.focus_goal_card_ids ?? [], focus_tree_card_ids: status?.focus_tree_card_ids ?? [] }), past);
}

/** todo diagrams: `member.diagrams` for the open tasks of each verified member (a raw unverified one has no journal). */
async function withDiagrams(store) {
  const { lightRevisionExpresses } = await import('./plan-revise.mjs'); // dynamic: plan-revise reads through this module
  const ledger = projectTodoCrossPlanDependencies(store.members.filter((member) => member.journal !== undefined));
  return { ...store, members: store.members.map((member) => (member.journal === undefined ? member
    : { ...member, diagrams: displayDiagrams({ member, ledger, branching: lightRevisionExpresses(member) }) })) };
}

async function archiveSummary(repoRoot) {
  try { return await readTodoArchiveSummary({ repoRoot }); } catch { return { state: 'unread' }; }
}

/** The archived part of the chart, from the summary only: added to `closed`, and named as `archive` when there is any. */
function withArchive(result, past) {
  if (past === null || (past.state === 'read' && past.closed.tasks === 0)) return result;
  if (past.state !== 'read') return { ...result, archive: { state: 'unread' } };
  const closed = result.closed === undefined ? {}
    : { closed: { trees: result.closed.trees + past.closed.trees, tasks: result.closed.tasks + past.closed.tasks } };
  return { ...result, ...closed, archive: { state: 'read', closed: past.closed, last_activity_at: past.last_activity_at } };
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
  // Archived tasks come from the index; only the plans of the page asked for are read.
  const index = await readTodoArchiveLookup(repoRoot);
  const archivedRows = [...index.plans.values()].flatMap((plan) => plan.tasks.filter((task) => task.tree_id != null)
    .map((task) => ({ tree_id: task.tree_id, plan_key: plan.plan_key, task_id: task.task_id, title: task.title,
      status: task.status, done_at: task.done_at, finished_at: task.finished_at, archived: true })));
  const page = closedDisplayHistory({ store: display.store, trees, archivedRows }, { limit, before });
  return { schema: 'lattice.todo_display_history_result.v1', state, verified_at: verifiedAt, source, inconsistency,
    dropped_members: dropped, ...(index.unread ? { archive: { state: 'unread' } } : {}),
    ...page, tasks: await archivedDetails(repoRoot, page.tasks) };
}

/** The full rows of the page's archived tasks; an unreadable plan leaves its index row, one not here says `stored`. */
async function archivedDetails(repoRoot, rows) {
  const plans = new Map();
  const notHere = new Map();
  for (const { plan_key: planKey, archived } of rows) {
    if (archived !== true || plans.has(planKey)) continue;
    const view = await readTodoArchivedPlan({ repoRoot, planKey, now: new Date() }).catch((error) => {
      if (Object.hasOwn(TODO_PLAN_NOT_HERE, error?.code)) notHere.set(planKey, TODO_PLAN_NOT_HERE[error.code]);
      return null;
    });
    plans.set(planKey, view === null ? [] : closedDisplayHistory({ store: view, trees: projectTodoTrees(view) },
      { limit: Number.MAX_SAFE_INTEGER }).tasks);
  }
  return rows.map((row) => {
    if (row.archived === true && notHere.has(row.plan_key)) return { ...row, stored: notHere.get(row.plan_key) };
    const full = row.archived === true ? plans.get(row.plan_key).find(({ task_id: id }) => id === row.task_id) : undefined;
    return full === undefined ? row : { ...full, tree_id: row.tree_id, finished_at: row.finished_at, archived: true };
  });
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
