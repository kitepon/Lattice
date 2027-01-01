// n2: who waits on a task through 接続, across charts and projects (docs/architecture/dfd-connect.md, n1).
// The edges live in the waiting charts' plan-scoped chains; this reads them through the Store's cheap outgoing reader
// (no replay of the other charts) and judges each against the target's state in THIS chart. Read-only, no watcher.

import path from 'node:path';

import { chartIds } from './chart-cli.mjs';
import { TODO_CHARTS_ROOT_ENV } from './todo-external.mjs';
import { readTodoArchiveLookup } from './todo-archive-lookup.mjs';
import { judgeTaskConnection } from './todo-store-view.mjs';
import { assertTodoPlanNotArchived, readTodoOutgoingConnections } from './todo-store.mjs';
import { linkNeighborhood } from './todo-wait-graph.mjs';

const byText = (left, right) => (left < right ? -1 : left > right ? 1 : 0);

/**
 * `{waiters: Map<'plan\0task', waiter[]>, unread: [{project_id, reason}]}` for every task of `store` that another chart
 * waits on. A waiter: `{project_id, plan_key, task_id, kind: 'task', state, state_reason?, reason, since, event_digest}`
 * (project/plan/task name the WAITING task; `state` is the 接続's judgment against the target now). An unreadable chart
 * is named in `unread`, never read as "no waiters". `open`: the caller keeps only waiting ones, so targets in archived
 * plans are left out. `planKey`: only waiters on that plan's tasks.
 */
export async function listTodoConnectionWaiters(store, env, { repoRoot = null, open = false, planKey = null } = {}) {
  const root = env?.[TODO_CHARTS_ROOT_ENV];
  const waiters = new Map();
  // No charts root = a single chart: there is no other chart to wait from (not an unread chart).
  if (typeof root !== 'string' || root === '') return { waiters, unread: [] };
  const unread = [];
  const states = new Map(store.members.flatMap((member) => member.tasks.map((task) => [
    `${member.plan.plan_key}\0${task.task_id}`, task])));
  // A target that is not in the working store may be archived (index only).
  const ownRoot = repoRoot ?? path.join(path.resolve(root), store.project_id);
  let index = null;
  const own = async () => (index ??= await readTodoArchiveLookup(ownRoot));
  // An archived plan is finished, so nothing waits on it: its folder record answers without parsing the whole index.
  const archivedPlans = new Map();
  const isArchived = async (planKey) => {
    if (!archivedPlans.has(planKey)) archivedPlans.set(planKey, await assertTodoPlanNotArchived({ repoRoot: ownRoot, planKey })
      .then(() => false, (error) => error?.code === 'PLAN_ARCHIVED'));
    return archivedPlans.get(planKey);
  };
  const all = await chartIds(path.resolve(root));
  // Only the charts the wait-graph index names as linked to this one (plus any it cannot vouch for) can hold a waiter.
  const near = await linkNeighborhood({ env, projectIds: [store.project_id], chartIds: all, withTargets: false });
  for (const id of near === null ? all : all.filter((chart) => near.has(chart))) {
    if (id === store.project_id) continue;
    let outgoing;
    const chartRoot = path.join(path.resolve(root), id);
    try { outgoing = await readTodoOutgoingConnections({ repoRoot: chartRoot }); } catch (error) {
      unread.push({ project_id: id, reason: error?.detail?.reason ?? error?.code ?? 'chart_unreadable' });
      continue;
    }
    // Waiting tasks of that chart's archived plans (finished, but still waiters in a full read).
    // shortcut: only charts the wait-graph index still links are scanned; a link held by archived tasks alone may drop out.
    const archived = await readTodoArchiveLookup(chartRoot);
    const known = new Set(outgoing.edges.map((edge) => edge.event_digest));
    const past = [...archived.plans.values()].flatMap(({ tasks }) => tasks.flatMap(({ waits_on: waitsOn }) => waitsOn))
      .filter((edge) => !known.has(edge.event_digest));
    for (const edge of [...outgoing.edges, ...past]) {
      if (edge.from.project_id !== store.project_id || (planKey !== null && edge.from.plan_key !== planKey)) continue;
      const target = states.get(`${edge.from.plan_key}\0${edge.from.task_id}`);
      const key = `${edge.from.plan_key}\0${edge.from.task_id}`;
      if (open && target === undefined && await isArchived(edge.from.plan_key)) continue;
      const source = target ?? (await own()).task(edge.from.plan_key, edge.from.task_id);
      const { state, state_reason: stateReason } = judgeTaskConnection(source !== null && source !== undefined
        ? { status: source.status } : (await own()).unread ? { status: null, reason: 'chart_unreadable' } : { status: null, missing: true });
      waiters.set(key, [...(waiters.get(key) ?? []), {
        project_id: edge.to.project_id, plan_key: edge.to.plan_key, task_id: edge.to.task_id, kind: 'task', state,
        ...(stateReason === undefined ? {} : { state_reason: stateReason }),
        reason: edge.reason, since: edge.connected_at, event_digest: edge.event_digest, resolution: edge.resolution ?? null }]);
    }
  }
  for (const [key, list] of waiters) {
    waiters.set(key, list.sort((left, right) => byText(`${left.project_id}\0${left.plan_key}\0${left.task_id}`,
      `${right.project_id}\0${right.plan_key}\0${right.task_id}`)));
  }
  return { waiters, unread };
}

/** `[{plan_key, task_id, waiters}]` sorted, for every task that has any (`open` keeps only the ones still waiting). */
export function waitersByTask(waiters, { open = false, planKey = null, taskId = null } = {}) {
  return [...waiters].map(([key, list]) => {
    const [plan, task] = key.split('\0');
    return { plan_key: plan, task_id: task, waiters: open ? list.filter(({ state }) => state === 'open') : list };
  }).filter((entry) => entry.waiters.length > 0 && (planKey === null || entry.plan_key === planKey)
    && (taskId === null || entry.task_id === taskId))
    .sort((left, right) => byText(`${left.plan_key}\0${left.task_id}`, `${right.plan_key}\0${right.task_id}`));
}
