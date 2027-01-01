// Plan side of the unified wait graph (docs/architecture/dfd-wait-graph.md): per-chart slices built from the live Store through
// createTodoReadiness, the cross-chart graph with Tarjan SCC deadlock detection, `lattice todo waits`, and the alerts other surfaces
// read. The index file itself (leaf lock, token-checked swap) belongs to src/todo-wait-graph-store.mjs; nothing here takes a chart lock.

import { createHash } from 'node:crypto';
import path from 'node:path';

import { createTodoReadiness } from './todo-readiness.mjs';
import {
  isDecoupledPhaseTodoPlanSchema, isPhaseTodoPlanSchema, projectTodoConnections, projectTodoCrossPlanDependencies,
} from './todo-store-view.mjs';
import { readTodoOutgoingConnections, readTodoStoreReadOnly } from './todo-store.mjs';
import {
  listChartsUnderRoot, observeChartWaitToken, readWaitGraphIndex, replaceWaitGraphSlices, resolveWaitGraphPaths,
  swapWaitGraphChartSlice,
} from './todo-wait-graph-store.mjs';
import { todoSelfDigest } from './todo-contracts.mjs';

export const TODO_WAITS_RESULT_SCHEMA = 'lattice.todo_waits_result.v1';
const WAITS_COMMAND = 'lattice todo waits --json';
const OPEN_TASK = new Set(['pending', 'in-progress', 'blocked']);
const sha = (...parts) => createHash('sha256').update(parts.join('\n')).digest('hex');
const taskRef = (project, key) => 'task:' + project + '/' + key;
const phaseRef = (project, key) => 'phase:' + project + '/' + key;
const compare = (left, right) => (left < right ? -1 : left > right ? 1 : 0);
const failureReason = (error) => error?.detail?.reason ?? error?.code ?? String(error?.message ?? error);

/** ref 'task:<project>/<plan>/<task>' -> {kind, project_id, plan_key, id}. */
function parseRef(ref) {
  const [kind, rest] = [ref.slice(0, ref.indexOf(':')), ref.slice(ref.indexOf(':') + 1)];
  const [project_id, plan_key, id] = rest.split('/');
  return { kind, project_id, plan_key, id };
}

const command = (project_id, argv) => ({ project_id, argv, display: 'lattice ' + argv.join(' ') });

/** R-table (F8): the one command that removes this wait, or null when the topology must be revised instead. */
function removalFor(edge) {
  const waiter = parseRef(edge.to);
  const awaited = parseRef(edge.from);
  if (edge.kind === 'hard_dependency') {
    return command(waiter.project_id, ['todo', 'predecessor', 'remove', '--plan', waiter.plan_key, '--task', waiter.id,
      '--after', awaited.plan_key + '/' + awaited.id, '--reason', '<text>']);
  }
  if (edge.kind === 'cross_chart') {
    return command(waiter.project_id, ['todo', 'connect', 'condition', 'remove', '--plan', waiter.plan_key, '--task', waiter.id,
      '--to', 'task:' + awaited.project_id + '/' + awaited.plan_key + '/' + awaited.id, '--reason', '<text>']);
  }
  return null;
}
const HINTS = Object.freeze({
  hard_dependency: 'Remove the prerequisite edge', cross_chart: 'Remove the cross-chart connection',
  join: 'lattice plan revise to alter the join', phase_order: 'lattice plan revise to alter the phase order',
  phase_accept: 'lattice plan revise to alter phase_accept_dependencies', phase_member: 'Finish or retire the task so the phase can close',
});

/** One chart's slice (§1): everything the global graph needs from a Store that is read without other charts. */
export function buildChartSlice(store, { token, now = new Date() }) {
  const projectId = store.project_id;
  const readiness = createTodoReadiness(store);
  const connections = projectTodoConnections(store.members, []);
  const ledger = projectTodoCrossPlanDependencies(store.members)
    .filter(({ from, to, resolution }) => from.project_id !== to.project_id && to.project_id === projectId && resolution === null);
  const tasks = {};
  const phases = {};
  const edges = new Map();
  const cross = [];
  const schedules = [];
  const terminal = [];
  const statusOf = new Map();
  const phaseStatus = new Map();
  for (const member of store.members) {
    for (const state of member.tasks) statusOf.set(member.plan.plan_key + '/' + state.task_id, state);
    for (const phase of member.phases ?? []) phaseStatus.set(member.plan.plan_key + '/' + phase.phase_id, phase.status);
  }
  const addEdge = (from, to, kind) => edges.set(from + '|' + to + '|' + kind, { from, to, kind, reason: null, recorded_at: null, actor: null });
  const unfinished = (state) => state !== undefined && OPEN_TASK.has(state.status);
  for (const member of store.members) {
    const { plan } = member;
    const planKey = plan.plan_key;
    const phased = isPhaseTodoPlanSchema(plan.schema);
    const decoupled = isDecoupledPhaseTodoPlanSchema(plan.schema);
    for (const phase of phased ? plan.phases ?? [] : []) {
      const key = planKey + '/' + phase.phase_id;
      const status = phaseStatus.get(key) ?? 'locked';
      phases[key] = { status, schema_class: decoupled ? 'decoupled' : 'v4', predecessor_phase_ids: [...phase.predecessor_phase_ids] };
      if (status === 'accepted') continue;
      for (const pred of phase.predecessor_phase_ids) {
        if (phaseStatus.get(planKey + '/' + pred) !== 'accepted') addEdge(phaseRef(projectId, planKey + '/' + pred), phaseRef(projectId, key), 'phase_order');
      }
    }
    for (const task of plan.tasks) {
      const key = planKey + '/' + task.task_id;
      const state = statusOf.get(key);
      tasks[key] = { status: state?.status ?? 'pending', phase_id: phased ? task.phase_id ?? null : null, lane: task.lane ?? null,
        title: task.title ?? null, blocked_reason: state?.status === 'blocked' ? state.blocked_reason ?? null : null };
      if (!unfinished(state)) continue;
      const self = taskRef(projectId, key);
      if (phased && phaseStatus.get(planKey + '/' + task.phase_id) !== 'accepted') addEdge(self, phaseRef(projectId, planKey + '/' + task.phase_id), 'phase_member');
      if (state.status === 'blocked') continue;
      const tkey = readiness.key({ ...plan, task_id: task.task_id });
      const refs = readiness.prerequisiteRefs(tkey);
      for (const pred of refs.tasks) {
        if (pred.project_id !== undefined && pred.project_id !== projectId) continue;
        const predKey = pred.plan_key + '/' + pred.task_id;
        if (!unfinished(statusOf.get(predKey))) continue;
        const joined = (plan.joins ?? []).some((join) => join.before.task_id === task.task_id
          && join.after.some((after) => after.plan_key === pred.plan_key && after.task_id === pred.task_id));
        addEdge(taskRef(projectId, predKey), self, joined ? 'join' : 'hard_dependency');
      }
      for (const pred of refs.phases) {
        const predKey = pred.plan_key + '/' + pred.phase_id;
        if (phaseStatus.get(predKey) === 'accepted') continue;
        addEdge(phaseRef(projectId, predKey), self, decoupled && plan.plan_key === pred.plan_key ? 'phase_accept' : 'phase_order');
      }
      if (state.status !== 'pending') continue;
      if (!readiness.ownPhaseReady(tkey)) {
        const own = (plan.phases ?? []).find(({ phase_id: id }) => id === task.phase_id);
        const waiting = (own?.predecessor_phase_ids ?? []).filter((id) => phaseStatus.get(planKey + '/' + id) !== 'accepted');
        for (const id of waiting) addEdge(phaseRef(projectId, planKey + '/' + id), self, 'phase_order');
        if (waiting.length === 0) {
          terminal.push({ task_ref: self, kind: 'phase_gate', ref: phaseRef(projectId, planKey + '/' + task.phase_id),
            status: phaseStatus.get(planKey + '/' + task.phase_id) ?? null });
        }
      }
      for (const entry of connections.get(projectId + '\0' + planKey + '\0' + task.task_id) ?? []) {
        if (entry.kind === 'schedule' && entry.state === 'open') {
          schedules.push({ task_ref: self, schedule_id: String(entry.ref).replace(/^schedule:/u, ''), reason: entry.reason ?? null,
            recorded_at: entry.since ?? null, actor: entry.actor ?? null });
        }
      }
    }
  }
  for (const dependency of ledger) {
    const waiterKey = dependency.to.plan_key + '/' + dependency.to.task_id;
    if (!unfinished(statusOf.get(waiterKey))) continue;
    cross.push({ task_ref: taskRef(projectId, waiterKey), to_project: dependency.from.project_id, to_plan: dependency.from.plan_key,
      to_task: dependency.from.task_id, reason: dependency.reason ?? null, recorded_at: dependency.connected_at ?? null,
      actor: dependency.connected_by ?? null });
  }
  const sorted = [...edges.values()].sort((left, right) => compare(left.from + left.to + left.kind, right.from + right.to + right.kind));
  // The charts this chart has any 接続 edge to (same set as readTodoOutgoingConnections): lets a per-chart read name the charts linked to a chart without scanning the root.
  const linkTargets = [...new Set(projectTodoCrossPlanDependencies(store.members).map(({ from }) => from.project_id).filter((id) => id !== projectId))].sort(compare);
  return { token, updated_at: now.toISOString(), link_targets: linkTargets, tasks, phases, in_chart_edges: sorted,
    cross_chart_waits: cross.sort((left, right) => compare(left.task_ref + left.to_task, right.task_ref + right.to_task)),
    schedule_waits: schedules, terminal_waits: terminal };
}

/** The merged graph of all slices: nodes, edges (cross-chart waits judged over the other slice), broken waits. */
export function buildWaitGraph(charts, unreadable = new Map()) {
  const nodes = new Map();
  for (const [project, slice] of Object.entries(charts)) {
    for (const [key, task] of Object.entries(slice.tasks ?? {})) nodes.set(taskRef(project, key), { ref: taskRef(project, key), kind: 'task', project_id: project, ...task });
    for (const [key, phase] of Object.entries(slice.phases ?? {})) nodes.set(phaseRef(project, key), { ref: phaseRef(project, key), kind: 'phase', project_id: project, ...phase });
  }
  const isOpen = (node) => node !== undefined && (node.kind === 'task' ? OPEN_TASK.has(node.status) : node.status !== 'accepted');
  const edges = [];
  const broken = [];
  const unread = new Map();
  for (const slice of Object.values(charts)) {
    for (const edge of slice.in_chart_edges ?? []) {
      if (isOpen(nodes.get(edge.from)) && isOpen(nodes.get(edge.to))) edges.push(edge);
    }
    for (const wait of slice.cross_chart_waits ?? []) {
      const target = taskRef(wait.to_project, wait.to_plan + '/' + wait.to_task);
      const node = nodes.get(target);
      if (charts[wait.to_project] === undefined) {
        if (unreadable.has(wait.to_project)) {
          broken.push({ task_ref: wait.task_ref, kind: 'cross_chart_unreadable', target_ref: target, reason: unreadable.get(wait.to_project) });
        } else unread.set(wait.to_project, 'chart_not_indexed');
        continue;
      }
      if (!isOpen(node) || node.status === 'retired') continue;
      if (isOpen(nodes.get(wait.task_ref))) {
        edges.push({ from: target, to: wait.task_ref, kind: 'cross_chart', reason: wait.reason, recorded_at: wait.recorded_at, actor: wait.actor });
      }
    }
  }
  for (const [project, reason] of unreadable) unread.set(project, reason);
  const out = new Map();
  const into = new Map();
  for (const edge of edges) {
    if (!out.has(edge.from)) out.set(edge.from, []);
    if (!into.has(edge.to)) into.set(edge.to, []);
    out.get(edge.from).push(edge);
    into.get(edge.to).push(edge);
  }
  for (const [ref, node] of nodes) {
    if (node.kind !== 'phase' || !['closed_unaudited', 'rejected'].includes(node.status)) continue;
    for (const edge of out.get(ref) ?? []) {
      if (nodes.get(edge.to)?.kind === 'task') {
        broken.push({ task_ref: edge.to, kind: 'broken_phase', target_ref: ref, reason: 'phase is ' + node.status + ' with open waiters' });
      }
    }
  }
  return { nodes, edges, out, into, broken, unread, isOpen };
}

/** Iterative Tarjan over the open nodes; returns the SCCs that are real cycles. */
function cyclicComponents(graph) {
  const index = new Map();
  const low = new Map();
  const onStack = new Set();
  const stack = [];
  const found = [];
  let counter = 0;
  for (const root of [...graph.nodes.keys()].sort()) {
    if (index.has(root) || !graph.isOpen(graph.nodes.get(root))) continue;
    const work = [{ node: root, next: 0 }];
    index.set(root, counter); low.set(root, counter); counter += 1; stack.push(root); onStack.add(root);
    while (work.length > 0) {
      const frame = work[work.length - 1];
      const outgoing = graph.out.get(frame.node) ?? [];
      if (frame.next < outgoing.length) {
        const to = outgoing[frame.next].to;
        frame.next += 1;
        if (!index.has(to)) {
          index.set(to, counter); low.set(to, counter); counter += 1; stack.push(to); onStack.add(to);
          work.push({ node: to, next: 0 });
        } else if (onStack.has(to)) low.set(frame.node, Math.min(low.get(frame.node), index.get(to)));
        continue;
      }
      work.pop();
      if (work.length > 0) {
        const parent = work[work.length - 1].node;
        low.set(parent, Math.min(low.get(parent), low.get(frame.node)));
      }
      if (low.get(frame.node) === index.get(frame.node)) {
        const component = [];
        let member;
        do { member = stack.pop(); onStack.delete(member); component.push(member); } while (member !== frame.node);
        const selfLoop = component.length === 1 && (graph.out.get(component[0]) ?? []).some(({ to }) => to === component[0]);
        if (component.length > 1 || selfLoop) found.push(component.sort());
      }
    }
  }
  return found;
}

/** One simple cycle through the component: the shortest path from the first node's successors back to it (R8a). */
function cycleOf(graph, component) {
  const members = new Set(component);
  const start = component[0];
  const parent = new Map([[start, null]]);
  const queue = [start];
  while (queue.length > 0) {
    const node = queue.shift();
    for (const edge of graph.out.get(node) ?? []) {
      if (!members.has(edge.to)) continue;
      if (edge.to === start) {
        const path = [edge];
        for (let at = node; parent.get(at) !== null; at = parent.get(at).from) path.unshift(parent.get(at));
        return path;
      }
      if (!parent.has(edge.to)) { parent.set(edge.to, edge); queue.push(edge.to); }
    }
  }
  return [];
}

const edgeView = (edge) => ({ from: edge.from, to: edge.to, kind: edge.kind, reason: edge.reason ?? null, recorded_at: edge.recorded_at ?? null,
  actor: edge.actor ?? null, remove_command: removalFor(edge), resolve_hint: HINTS[edge.kind] ?? null });

/** Deadlocks (stable id), their starved downstream tasks and the broken waits; the pure global part of the index. */
export function computeWaitAlerts(charts, unreadable = new Map()) {
  const graph = buildWaitGraph(charts, unreadable);
  const deadlocks = cyclicComponents(graph).map((component) => {
    const members = new Set(component);
    const cycle = cycleOf(graph, component);
    const reached = new Set();
    const queue = [...component];
    while (queue.length > 0) {
      for (const edge of graph.out.get(queue.shift()) ?? []) if (!reached.has(edge.to) && !members.has(edge.to)) { reached.add(edge.to); queue.push(edge.to); }
    }
    return { id: sha(...component), cycle: cycle.map(({ from }) => from), edges: cycle.map(edgeView),
      affected_downstream: [...reached].filter((ref) => graph.nodes.get(ref)?.kind === 'task').sort(),
      charts_involved: [...new Set(component.map((ref) => parseRef(ref).project_id))].sort(), members: component };
  }).sort((left, right) => compare(left.id, right.id));
  const brokenWaits = graph.broken.map((entry) => ({ id: sha(entry.task_ref, entry.kind, entry.target_ref), ...entry,
    resolve_hint: entry.kind === 'broken_phase' ? 'lattice todo phase reopen then accept, or lattice plan revise'
      : 'Make the target chart readable again, or remove the connection', remove_command: null }))
    .sort((left, right) => compare(left.id, right.id));
  return { graph, deadlocks, broken_waits: brokenWaits,
    unread_charts: [...graph.unread].map(([project_id, reason]) => ({ project_id, reason })).sort((left, right) => compare(left.project_id, right.project_id)) };
}

/** The recomputeGlobal the Store's swap calls under its leaf lock (`unreadable`: charts this run could not read). */
export const makeRecompute = (unreadable = new Map()) => (charts) => {
  const alerts = computeWaitAlerts(charts, new Map([...unreadable].filter(([id]) => charts[id] === undefined)));
  return { deadlocks: alerts.deadlocks.map(({ members: _members, ...rest }) => rest), broken_waits: alerts.broken_waits,
    unread_charts: alerts.unread_charts };
};

/** `waiting[]` (every open task with something to wait on, with its transitive root causes) over the merged graph. */
export function projectWaiting(charts, alerts) {
  const { graph } = alerts;
  const inDeadlock = new Map(alerts.deadlocks.flatMap((deadlock) => deadlock.members.map((ref) => [ref, deadlock.id])));
  const brokenByTask = new Map();
  for (const entry of alerts.broken_waits) brokenByTask.set(entry.task_ref, [...(brokenByTask.get(entry.task_ref) ?? []), entry]);
  const extras = new Map();
  const extra = (ref, entry) => extras.set(ref, [...(extras.get(ref) ?? []), entry]);
  for (const [project, slice] of Object.entries(charts)) {
    for (const wait of slice.schedule_waits ?? []) extra(wait.task_ref, { ref: 'schedule:' + wait.schedule_id, kind: 'schedule', status: 'unknown_to_lattice' });
    for (const wait of slice.terminal_waits ?? []) extra(wait.task_ref, { ref: wait.ref, kind: wait.kind, status: wait.status });
    for (const wait of slice.cross_chart_waits ?? []) {
      if (charts[wait.to_project] === undefined) extra(wait.task_ref, { ref: taskRef(wait.to_project, wait.to_plan + '/' + wait.to_task), kind: 'cross_chart', status: 'chart_not_read' });
    }
  }
  const memo = new Map();
  const rootFor = (node) => {
    if (inDeadlock.has(node.ref)) return { kind: 'deadlock', ref: node.ref, id: inDeadlock.get(node.ref), remove_command: null, resolve_hint: 'lattice todo waits --json names the edges to remove' };
    if (node.kind === 'phase') {
      return ['closed_unaudited', 'rejected'].includes(node.status)
        ? { kind: 'broken_phase', ref: node.ref, status: node.status, remove_command: null, resolve_hint: 'lattice todo phase reopen then accept, or lattice plan revise' }
        : { kind: 'phase_gate', ref: node.ref, status: node.status, remove_command: null, resolve_hint: 'lattice todo phase review / todo phase accept' };
    }
    if (node.status === 'blocked') {
      const { project_id, plan_key, id } = parseRef(node.ref);
      return { kind: 'blocked', ref: node.ref, status: node.status, detail: node.blocked_reason ?? null,
        remove_command: command(project_id, ['todo', 'unblock', '--plan', plan_key, '--task', id]), resolve_hint: 'Unblock the task' };
    }
    return { kind: node.status === 'in-progress' ? 'task_in_progress' : 'task_pending', ref: node.ref, status: node.status, remove_command: null,
      resolve_hint: node.status === 'in-progress' ? 'Wait for the task to finish' : 'The task can start; start it' };
  };
  const rootsOf = (ref, seen = new Set()) => {
    if (memo.has(ref)) return memo.get(ref);
    if (seen.has(ref)) return [];
    seen.add(ref);
    const roots = new Map();
    const waits = graph.into.get(ref) ?? [];
    for (const edge of waits) {
      const up = graph.nodes.get(edge.from);
      const upWaits = (graph.into.get(edge.from)?.length ?? 0) + (extras.get(edge.from)?.length ?? 0) + (brokenByTask.get(edge.from)?.length ?? 0);
      const found = upWaits > 0 && !inDeadlock.has(edge.from) ? rootsOf(edge.from, seen) : [rootFor(up)];
      for (const root of found) roots.set(root.kind + root.ref, root);
    }
    for (const entry of extras.get(ref) ?? []) {
      roots.set(entry.kind + entry.ref, { kind: entry.kind === 'schedule' ? 'schedule' : entry.kind, ref: entry.ref, status: entry.status,
        remove_command: null, resolve_hint: entry.kind === 'schedule' ? 'todo connect condition resolve, or remove the schedule in the host' : 'lattice todo phase review / todo phase accept' });
    }
    for (const entry of brokenByTask.get(ref) ?? []) {
      roots.set(entry.kind + entry.target_ref, { kind: entry.kind, ref: entry.target_ref, detail: entry.reason, remove_command: null, resolve_hint: entry.resolve_hint });
    }
    const list = [...roots.values()].sort((left, right) => compare(left.kind + left.ref, right.kind + right.ref));
    memo.set(ref, list);
    return list;
  };
  const waiting = [];
  for (const node of [...graph.nodes.values()].sort((left, right) => compare(left.ref, right.ref))) {
    if (node.kind !== 'task' || !OPEN_TASK.has(node.status)) continue;
    const direct = [...(graph.into.get(node.ref) ?? []).map((edge) => ({ ref: edge.from, kind: edge.kind, status: graph.nodes.get(edge.from)?.status ?? null })),
      ...(extras.get(node.ref) ?? [])].sort((left, right) => compare(left.ref + left.kind, right.ref + right.kind));
    const roots = node.status === 'blocked' ? [rootFor(node)] : direct.length === 0 && !brokenByTask.has(node.ref) ? [] : rootsOf(node.ref);
    if (direct.length === 0 && roots.length === 0) continue;
    waiting.push({ task_ref: node.ref, status: node.status, lane: node.lane ?? null, title: node.title ?? null, direct_waits: direct, root_causes: roots });
  }
  return waiting;
}

/** O(1) alert summary for one chart from an index read: null when this chart has none. */
export function waitAlertsFor(index, projectId) {
  if (index === null || index === undefined) return null;
  const deadlockIds = (index.deadlocks ?? []).filter((deadlock) => deadlock.charts_involved.includes(projectId)).map(({ id }) => id);
  const brokenIds = (index.broken_waits ?? []).filter((entry) => parseRef(entry.task_ref).project_id === projectId).map(({ id }) => id);
  return deadlockIds.length + brokenIds.length === 0 ? null
    : { deadlock_ids: deadlockIds, broken_wait_ids: brokenIds, next_action: WAITS_COMMAND };
}

/** session-context / todo status: one file read, never a token scan or a rebuild. Never throws. */
export async function readWaitAlerts({ repoRoot, env = process.env, projectId }) {
  try {
    const read = await readWaitGraphIndex({ repoRoot, env });
    return read.status === 'ok' ? waitAlertsFor(read.index, projectId) : null;
  } catch { return null; }
}

/**
 * Post-commit (§3): rebuild the slices of the mutated chart (and the charts a connection push touched) outside every chart lock,
 * swap them in under the leaf lock, and answer the alerts that touch this chart. Never throws: a failure is a warning.
 */
export async function updateWaitGraphAfterCommit({ repoRoot, env = process.env, touchedProjectIds = [], own = null }) {
  try {
    const { chartsRoot } = resolveWaitGraphPaths({ repoRoot, env });
    // Without a charts root there is no other chart to wait on: the one chart is answered from memory and no file is left in its worktree.
    if (chartsRoot === null) return { wait_alerts: null, warning: null };
    const prior = await readWaitGraphIndex({ repoRoot, env });
    const unreadable = new Map((prior.status === 'ok' ? prior.index.unread_charts ?? [] : []).map(({ project_id, reason }) => [project_id, reason]));
    const recomputeGlobal = makeRecompute(unreadable);
    let ownId = null;
    let warning = null;
    const targets = [{ root: repoRoot, projectId: null }, ...(chartsRoot === null ? [] : touchedProjectIds.map((projectId) => ({ root: path.join(chartsRoot, projectId), projectId })))];
    for (const target of targets) {
      // own = the caller's post-write read of this chart and the token it observed before that read.
      const read = target.projectId === null ? own : null;
      const token = read?.token ?? await observeChartWaitToken({ repoRoot: target.root });
      const store = read?.store ?? await readTodoStoreReadOnly({ repoRoot: target.root });
      if (target.projectId === null) ownId = store.project_id;
      if (target.projectId !== null && store.project_id !== target.projectId) continue;
      const result = await swapWaitGraphChartSlice({ repoRoot, env, projectId: store.project_id, slice: buildChartSlice(store, { token }), recomputeGlobal });
      if (result?.skipped !== undefined) warning = 'wait_graph_' + result.skipped;
    }
    const read = await readWaitGraphIndex({ repoRoot, env });
    return { wait_alerts: read.status === 'ok' ? waitAlertsFor(read.index, ownId) : null, warning };
  } catch (error) {
    return { wait_alerts: null, warning: 'wait_graph_update_failed:' + failureReason(error) };
  }
}

/** Checked read (`todo waits`, host pull, verify): cheap token per chart, stale-only rebuild outside the leaf lock, then the swap. */
export async function refreshWaitGraph({ repoRoot, env = process.env, only = null, tokens = null }) {
  const { chartsRoot } = resolveWaitGraphPaths({ repoRoot, env });
  const read = await readWaitGraphIndex({ repoRoot, env });
  // only (a per-chart read): refresh just these charts of a readable index; no index to extend means the whole root.
  const scoped = only !== null && read.status === 'ok';
  const charts = read.status === 'ok' ? structuredClone(read.index.charts) : {};
  const unreadable = new Map();
  const warnings = [];
  let targets;
  if (chartsRoot === null) {
    const store = await readTodoStoreReadOnly({ repoRoot });
    targets = [{ project_id: store.project_id, repoRoot }];
  } else {
    const found = await listChartsUnderRoot({ chartsRoot });
    targets = scoped ? found.charts.filter((target) => only.has(target.project_id)) : found.charts;
    for (const finding of found.findings) warnings.push(finding.reason);
  }
  const updates = new Map();
  const removed = new Set(scoped ? [] : Object.keys(charts).filter((id) => !targets.some((target) => target.project_id === id)));
  for (const target of targets) {
    const id = target.project_id;
    try {
      // A token the caller already took answers "unchanged"; a rebuild takes its own, just before its Store read.
      const seen = tokens?.get(id);
      const live = seen !== undefined && seen === charts[id]?.token ? seen
        : await observeChartWaitToken({ repoRoot: target.repoRoot });
      if (charts[id]?.token === live) {
        // A slice written before link_targets existed gets it from the cheap outgoing reader (no Store replay), once.
        if (!Array.isArray(charts[id].link_targets)) {
          const { edges } = await readTodoOutgoingConnections({ repoRoot: target.repoRoot });
          charts[id] = { ...charts[id], link_targets: [...new Set(edges.map(({ from }) => from.project_id))].sort(compare) };
          updates.set(id, charts[id]);
        }
        continue;
      }
      const store = await readTodoStoreReadOnly({ repoRoot: target.repoRoot });
      if (store.project_id !== id) throw new Error('chart_unreadable');
      charts[id] = buildChartSlice(store, { token: live });
      updates.set(id, charts[id]);
    } catch {
      unreadable.set(id, 'chart_unreadable');
      delete charts[id];
      removed.add(id);
    }
  }
  for (const id of removed) delete charts[id];
  let report = { written: false };
  if (chartsRoot !== null && updates.size + removed.size > 0) {
    try {
      report = await replaceWaitGraphSlices({ repoRoot, env, updates, removedProjectIds: [...removed], recomputeGlobal: makeRecompute(unreadable) });
      if (report?.skipped !== undefined) warnings.push('wait_graph_' + report.skipped);
    } catch (error) { warnings.push('wait_graph_write_failed:' + failureReason(error)); }
  }
  return { charts, unreadable, warnings, report };
}

/** `lattice todo waits [--plan] [--task] [--all-charts]` (§4). */
export async function runTodoWaits({ repoRoot, env = process.env, planKey = null, taskId = null, allCharts = false }) {
  const store = await readTodoStoreReadOnly({ repoRoot });
  const refreshed = await refreshWaitGraph({ repoRoot, env });
  const alerts = computeWaitAlerts(refreshed.charts, refreshed.unreadable);
  const mine = store.project_id;
  const inScope = (ref) => {
    const parsed = parseRef(ref);
    if (!allCharts && parsed.project_id !== mine) return false;
    return (planKey === null || parsed.plan_key === planKey) && (taskId === null || parsed.id === taskId);
  };
  const involved = (project) => allCharts || project === mine;
  let waiting = projectWaiting(refreshed.charts, alerts).filter(({ task_ref: ref }) => inScope(ref));
  let downstream;
  if (taskId !== null) {
    const start = taskRef(mine, (planKey ?? '') + '/' + taskId);
    const seen = new Set();
    const queue = [start];
    while (queue.length > 0) for (const edge of alerts.graph.out.get(queue.shift()) ?? []) if (!seen.has(edge.to)) { seen.add(edge.to); queue.push(edge.to); }
    downstream = [...seen].filter((ref) => alerts.graph.nodes.get(ref)?.kind === 'task').sort();
    waiting = waiting.length > 0 || planKey !== null ? waiting : [];
  }
  const result = {
    schema: TODO_WAITS_RESULT_SCHEMA, project_id: mine, scope: { plan_key: planKey, task_id: taskId, all_charts: allCharts },
    waiting,
    deadlocks: alerts.deadlocks.filter((deadlock) => deadlock.charts_involved.some(involved)).map(({ members: _members, ...rest }) => rest),
    broken_waits: alerts.broken_waits.filter((entry) => involved(parseRef(entry.task_ref).project_id)),
    ...(downstream === undefined ? {} : { downstream }),
    unread_charts: alerts.unread_charts, warnings: refreshed.warnings, result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

/** Host pull port (F7b): the alert summary `charts list` / `charts source` carry; null without a charts root. Never throws. */
export async function hostWaitAlerts({ env = process.env, only = null, tokens = null }) {
  const root = env?.LATTICE_CHARTS_ROOT;
  if (typeof root !== 'string' || root === '') return { wait_alerts: null };
  try {
    const refreshed = await refreshWaitGraph({ repoRoot: path.resolve(root), env, only, tokens });
    const alerts = computeWaitAlerts(refreshed.charts, refreshed.unreadable);
    return { wait_alerts: {
      deadlocks: alerts.deadlocks.map(({ id, charts_involved, cycle }) => ({ id, charts_involved, cycle })),
      broken_waits: alerts.broken_waits.map(({ id, task_ref, kind }) => ({ id, task_ref, kind })),
    } };
  } catch (error) {
    return { wait_alerts: null, wait_alerts_unavailable: failureReason(error) };
  }
}

/**
 * The charts a per-chart read (K2 charts source --project, K3 waiters) must read: the asked charts, the charts whose index slice
 * names one of them in link_targets (they hold an edge onto it), and (withTargets) the charts the asked ones link to. A chart
 * the index cannot vouch for (no slice, or a slice from before link_targets) is included and read directly. null = no usable
 * index: the caller reads every chart, as before. chartIds is the root's chart list.
 */
export async function linkNeighborhood({ env = process.env, projectIds, chartIds, withTargets = true }) {
  const root = env?.LATTICE_CHARTS_ROOT;
  if (typeof root !== 'string' || root === '') return null;
  const read = await readWaitGraphIndex({ repoRoot: path.resolve(root), env });
  if (read.status !== 'ok') return null;
  const { charts } = read.index;
  const near = new Set(projectIds);
  for (const id of chartIds) {
    const targets = charts[id]?.link_targets;
    if (!Array.isArray(targets) || projectIds.some((project) => targets.includes(project))) near.add(id);
  }
  if (withTargets) for (const project of projectIds) for (const target of charts[project]?.link_targets ?? []) near.add(target);
  return near;
}
