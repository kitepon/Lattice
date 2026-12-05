// a1-connect-push (docs/architecture/dfd-connect.md "Push on change"): when a task T of this chart finishes, is retired, is removed by a
// revision, changes its content or is reopened, every task on any chart that has a task 接続 to T gets the end written into its
// connection (Store: applyTodoConnectionChanges, one waiting-chart lock per call) and its lane is told. Advisory to T's own command:
// a failed write to one waiting chart is reported in the result and never fails it.

import path from 'node:path';

import { TODO_CHARTS_ROOT_ENV } from './todo-external.mjs';
import { digestTodoArtifact } from './todo-contracts.mjs';
import { isFinishedTodoTaskState, projectTodoCrossPlanDependencies, todoTaskContentDigest } from './todo-store-view.mjs';
import { todoNoticeWaitingDigest } from './todo-notice-store.mjs';

export const CONNECTION_NOTICE_KINDS = Object.freeze(['connection_settled', 'connection_removed']);
const key = (plan, task) => `${plan}\0${task}`;

/** What a push compares: status, content digest and the latest journal event of every task of the store. */
export function targetStates(store) {
  const states = new Map();
  for (const member of store?.members ?? []) {
    const status = new Map(member.tasks.map((task) => [task.task_id, task.status]));
    for (const task of member.plan.tasks) {
      const event = member.journal.events.findLast((entry) => entry.task_id === task.task_id) ?? null;
      states.set(key(member.plan.plan_key, task.task_id), { plan_key: member.plan.plan_key, task_id: task.task_id,
        status: status.get(task.task_id) ?? null, content: todoTaskContentDigest(task, member.plan.tasks),
        event: event === null ? null : { event_digest: event.event_digest, recorded_at: event.recorded_at, actor: event.actor ?? null } });
    }
  }
  return states;
}

/** The changes between two reads of this chart: `[{plan_key, task_id, end: {kind:'settled', evidence} | {kind:'removed', reason}}]`. */
export function connectionChanges(before, after) {
  const changes = [];
  for (const [id, was] of before) {
    const now = after.get(id);
    const common = { plan_key: was.plan_key, task_id: was.task_id };
    if (now === undefined) changes.push({ ...common, end: { kind: 'removed', reason: 'target_removed' } });
    else if (now.status === 'retired' && was.status !== 'retired') {
      changes.push({ ...common, end: { kind: 'removed', reason: 'target_retired', target_event_digest: now.event?.event_digest } });
    } else if (isFinishedTodoTaskState({ status: was.status }) && !isFinishedTodoTaskState({ status: now.status })) {
      changes.push({ ...common, end: { kind: 'removed', reason: 'target_reopened', target_event_digest: now.event?.event_digest } });
    } else if (was.status !== 'done' && now.status === 'done') {
      changes.push({ ...common, end: { kind: 'settled', evidence: now.event ?? { event_digest: now.content } } });
    } else if (was.content !== now.content && now.status !== 'done') {
      changes.push({ ...common, end: { kind: 'removed', reason: 'target_content_changed', target_event_digest: now.event?.event_digest } });
    }
  }
  return changes.sort((left, right) => (key(left.plan_key, left.task_id) < key(right.plan_key, right.task_id) ? -1 : 1));
}

/**
 * Writes the changes into every waiting chart. `waiters`: Map of 'plan\0task' -> [{project_id, plan_key, task_id, resolution}] (the
 * waiting tasks, `listTodoConnectionWaiters`). `apply({repoRoot, changes})` is the Store call. Returns
 * `{results: [{project_id, plan_key, task_id, from, status, reason?}]}`; a waiter already ended the same way is skipped.
 */
export async function pushConnectionChanges({ projectId, changes, waiters, env, actor, now, apply }) {
  const root = env?.[TODO_CHARTS_ROOT_ENV];
  if (typeof root !== 'string' || root === '' || changes.length === 0) return { results: [] };
  const byChart = new Map();
  for (const change of changes) {
    for (const waiter of waiters.get(key(change.plan_key, change.task_id)) ?? []) {
      const ended = waiter.resolution?.kind ?? null;
      // settled never overwrites an end; a removal over a settle is the reopen/retire/delete case; content change only touches open ones.
      if (ended === 'removed' || (ended === 'settled' && change.end.kind === 'settled')
        || (ended !== null && change.end.reason === 'target_content_changed')) continue;
      byChart.set(waiter.project_id, [...(byChart.get(waiter.project_id) ?? []), { change, waiter }]);
    }
  }
  const results = [];
  for (const [chart, entries] of [...byChart].sort(([left], [right]) => (left < right ? -1 : 1))) {
    const from = (change) => ({ project_id: projectId, plan_key: change.plan_key, task_id: change.task_id });
    const to = (waiter) => ({ project_id: waiter.project_id, plan_key: waiter.plan_key, task_id: waiter.task_id });
    let answered;
    try {
      answered = (await apply({ repoRoot: path.join(path.resolve(root), chart), actor, now, changes: entries.map(({ change, waiter }) => ({
        from: from(change), to: to(waiter), change: change.end, actor, now })) })).results;
    } catch (error) {
      // Corruption may throw from the Store; it never fails T's own command.
      answered = entries.map(({ change, waiter }) => ({ from: from(change), to: to(waiter), status: 'failed',
        reason: error?.detail?.reason ?? error?.code ?? String(error?.message ?? error) }));
    }
    for (const entry of answered) {
      results.push({ project_id: entry.to.project_id, plan_key: entry.to.plan_key, task_id: entry.to.task_id,
        from: entry.from, status: entry.status, ...(entry.reason === undefined ? {} : { reason: entry.reason }) });
    }
  }
  return { results };
}

/**
 * The notices of a waiting chart's ended connections (derived from its plan-scoped chain, like audit notices: recoverable by
 * `notice list`, closed by ack or when the waiting task leaves pending/blocked). One per ended 接続 to another chart.
 * `kind` connection_settled | connection_removed; recipient = the waiting task's lane; `target` names what it waited on.
 */
export function projectConnectionNotices(store) {
  const members = new Map(store.members.map((member) => [member.plan.plan_key, member]));
  const notices = [];
  for (const edge of projectTodoCrossPlanDependencies(store.members)) {
    if (edge.resolution === null || edge.from.project_id === edge.to.project_id) continue;
    const member = members.get(edge.to.plan_key);
    const task = member?.plan.tasks.find(({ task_id: id }) => id === edge.to.task_id);
    const state = member?.tasks.find(({ task_id: id }) => id === edge.to.task_id)?.status;
    if (task === undefined || !['pending', 'blocked'].includes(state) || typeof task.lane !== 'string' || task.lane === '') continue;
    const settled = edge.resolution.kind === 'settled';
    const target = `${edge.from.project_id}/${edge.from.plan_key}/${edge.from.task_id}`;
    const reason = settled ? 'target_done' : edge.resolution.reason ?? 'target_removed';
    const why = settled ? `${target} is done, so its connection to this task is settled`
      : `the connection to ${target} was removed (${reason}); this task no longer waits for it`;
    const kind = settled ? 'connection_settled' : 'connection_removed';
    notices.push({ kind, notice_id: digestTodoArtifact([kind, edge.to.project_id, edge.to.plan_key, edge.to.task_id, target, edge.event_digest,
      edge.resolution.at ?? null]),
    project_id: edge.to.project_id, plan_key: edge.to.plan_key, plan_version: member.plan.plan_version, task_id: edge.to.task_id,
    title: task.title, lane: task.lane, done_condition: task.done_condition ?? null, coordination_mode: member.coordination?.mode ?? null,
    triggers: [], target: { project_id: edge.from.project_id, plan_key: edge.from.plan_key, task_id: edge.from.task_id },
    reason, why, resolution: edge.resolution, waiting: [], waiting_digest: todoNoticeWaitingDigest([]),
    summary: `${edge.to.plan_key}/${edge.to.task_id} 「${task.title}」: ${why}.`,
    next_action: `lattice todo show --plan ${edge.to.plan_key} --task ${edge.to.task_id} --json` });
  }
  return notices;
}
