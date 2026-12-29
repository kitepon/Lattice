import path from 'node:path';
import { resolveTodoActor } from './todo-authoring-input.mjs';
import { todoSelfDigest } from './todo-contracts.mjs';
import { TodoStoreError, applyTodoConnectionChanges, observeChartWaitToken } from './todo-store.mjs';
import { TODO_STATUS_DISPATCH_ONLY, projectTodoStatus } from './todo-status.mjs';
import { newTodoNotices, projectTodoNotices, waitInEffect } from './todo-notices.mjs';
import { projectAuditNotices } from './todo-chart-audit.mjs';
import { connectionChanges, projectConnectionNotices, pushConnectionChanges, targetStates } from './todo-connection-push.mjs';
import { TODO_CHARTS_ROOT_ENV } from './todo-external.mjs';
import { readTodoArchiveLookup } from './todo-archive-lookup.mjs';
import { listTodoConnectionWaiters } from './todo-waiters.mjs';
import { updateWaitGraphAfterCommit } from './todo-wait-graph.mjs';
import { ackTodoNotices, cancelTodoNoticeWait, readAllTodoNoticeAcks, readAllTodoNoticeWaits, readTodoNoticeAcks, writeTodoNoticeWait } from './todo-notice-store.mjs';
import { declaredWitnessRows } from './todo-cli-classify.mjs';
import { readTodoStoreForReadiness } from './todo-cli-display.mjs';

/** Open notices with their waiters (wait-design); an unreadable wait file is named, its waits read as none. */
export async function openNoticeView(repoRoot, env) {
  const store = await readTodoStoreForReadiness({ repoRoot, env });
  const declared = await declaredWitnessRows(repoRoot, store);
  const stored = await readAllTodoNoticeWaits({ repoRoot });
  // Readers return raw records: waits that ended since the file's last write are dropped here.
  const waits = stored.waits.flatMap((record) => record.waits.map((wait) => ({ plan_key: record.plan_key, ...wait })))
    .filter((wait) => waitInEffect(store, wait));
  // The audit findings of the open trees ride the same contract (dfd-finding-handoff); advisory, so a failure costs only them.
  const audit = await projectAuditNotices({ repoRoot, store }).catch(() => []);
  const notices = [...projectTodoNotices(store, { declared, waits }), ...audit, ...projectConnectionNotices(store)];
  return { store, notices, waitUnreadable: stored.unreadable };
}

/** lane -> notice_id -> [{waiting_digest, recipients}] from ack set records. */
function ackIndex(records) {
  const index = new Map();
  for (const record of records) {
    const byId = new Map();
    for (const ack of record.acks) byId.set(ack.notice_id, [...(byId.get(ack.notice_id) ?? []), ack]);
    index.set(record.lane, byId);
  }
  return index;
}

/** Flora's amendment: who earlier acks of this notice_id covered, so a re-opened notice goes only to the rest. */
function withAckState(notice, index) {
  const acks = index.get(notice.lane)?.get(notice.notice_id) ?? [];
  return {
    ...notice,
    acked_recipients: [...new Set(acks.flatMap(({ recipients }) => recipients))].sort(),
    acked: acks.some(({ waiting_digest: digest }) => digest === notice.waiting_digest),
  };
}

const noticeRecipients = (notice) => [...new Set([notice.lane, ...notice.waiting.map(({ agent }) => agent)])].sort();

/**
 * a1 (dfd-connect.md "Push on change"): the end of every 接続 to a task this write finished, retired, removed, changed or reopened is
 * written into the waiting charts (Store applyTodoConnectionChanges), and each waiting lane gets a notice (the ended 接続, and the
 * startable notice if the waiting task became startable). A failed chart is reported in `results`; nothing here fails the write.
 */
async function pushToWaiters({ repoRoot, env, before, after }) {
  const none = { results: [], notices: [] };
  try {
    let changes = connectionChanges(targetStates(before), targetStates(after));
    // A plan that left the view but is in the archive index (or may be: unread) was archived, not removed.
    const present = new Set(after.members.map(({ plan }) => plan.plan_key));
    if (changes.some((change) => !present.has(change.plan_key))) {
      const archive = await readTodoArchiveLookup(repoRoot);
      changes = changes.filter((change) => present.has(change.plan_key) || (!archive.unread && !archive.plans.has(change.plan_key)));
    }
    if (changes.length === 0 || !(typeof env?.[TODO_CHARTS_ROOT_ENV] === 'string' && env[TODO_CHARTS_ROOT_ENV] !== '')) return none;
    const { waiters } = await listTodoConnectionWaiters(after, env, { repoRoot });
    if (waiters.size === 0) return none;
    const actor = resolveTodoActor(env);
    const { results } = await pushConnectionChanges({ projectId: after.project_id, changes, waiters, env, actor,
      now: new Date().toISOString(), apply: applyTodoConnectionChanges });
    const told = new Set(results.filter(({ status }) => status === 'applied').map((entry) => `${entry.project_id}\0${entry.plan_key}\0${entry.task_id}`));
    const notices = [];
    for (const chart of [...new Set([...told].map((id) => id.split('\0')[0]))].sort()) {
      const view = await openNoticeView(path.join(path.resolve(env[TODO_CHARTS_ROOT_ENV]), chart), env).catch(() => null);
      for (const notice of view?.notices ?? []) {
        const ours = told.has(`${chart}\0${notice.plan_key}\0${notice.task_id}`);
        if (!ours) continue;
        const fresh = ['connection_settled', 'connection_removed'].includes(notice.kind)
          ? changes.some(({ plan_key: plan, task_id: task }) => notice.target.project_id === after.project_id && notice.target.plan_key === plan && notice.target.task_id === task)
          : (notice.kind ?? 'startable') === 'startable';
        if (fresh) notices.push({ ...notice, project_id: chart });
      }
    }
    return { results, notices };
  } catch (error) {
    return { results: [{ status: 'failed', reason: error?.detail?.reason ?? error?.message ?? 'push_unavailable' }], notices: [] };
  }
}

/** A committed write is never undone for its notices: an unreadable projection says so and `notice list` recovers. */
export async function withNotices(repoRoot, result, before, env, postWrite = {}) {
  if (result === null || typeof result !== 'object' || typeof result.result_digest !== 'string') return result;
  let extra;
  try {
    if (before === null) throw new Error('notices_before_unreadable');
    // Token first: a slice built from this read is never stamped with a later write's token.
    const token = await observeChartWaitToken({ repoRoot }).catch(() => null);
    const after = await openNoticeView(repoRoot, env);
    postWrite.store = after.store;
    const released = newTodoNotices(before.notices, after.notices);
    // a1: what this write changed in a task other charts wait on is written into those charts and their lanes are told.
    const pushed = before.store === null ? { results: [], notices: [] } : await pushToWaiters({ repoRoot, env, before: before.store, after: after.store });
    // An unreadable ack set only means nobody counts as covered yet: delivery repeats, nothing is lost.
    const index = ackIndex(released.length === 0 ? []
      : await readAllTodoNoticeAcks({ repoRoot }).then(({ acks }) => acks, () => []));
    extra = { notices: [...released.map((notice) => {
      const { acked: _acked, ...rest } = withAckState(notice, index);
      return rest;
    }), ...pushed.notices],
    ...(pushed.results.length === 0 ? {} : { connections: pushed.results }) };
    // Wait graph: non-fatal, outside the chart lock; refreshes this chart's slice and the charts the push touched.
    const graph = await updateWaitGraphAfterCommit({ repoRoot, env,
      own: token === null ? null : { store: after.store, token }, touchedProjectIds: pushed.results.map((entry) => entry.project_id).filter((id) => typeof id === 'string') });
    if (graph.wait_alerts !== null) extra.wait_alerts = graph.wait_alerts;
    if (graph.warning !== null) extra.wait_graph_warning = graph.warning;
  } catch (error) {
    extra = { notices: null, notices_unavailable: error?.detail?.reason ?? error?.message ?? 'notices_unreadable' };
  }
  const carried = { ...result, ...extra, result_digest: '' };
  carried.result_digest = todoSelfDigest(carried, 'result_digest');
  return carried;
}

// Same bound as the Store's lane check (1..256 chars, no control characters).
export const isNoticeLane = (value) => typeof value === 'string' && value.length > 0 && value.length <= 256
  && !/[\u0000-\u001f\u007f]/u.test(value);

function noticeAckRefusal(error, lane) {
  if (!['STORE_CORRUPT', 'UNSUPPORTED_SCHEMA'].includes(error?.code)) throw error;
  return { lane_file: error.detail?.ref ?? null, code: error.code, reason: error.detail?.reason ?? error.message };
}

/** `todo notice list`: open notices, unacked unless asked; one unreadable ack file never hides the rest. */
export async function noticeList({ repoRoot, env, lane, includeAcked }) {
  const view = await openNoticeView(repoRoot, env);
  const open = view.notices.filter((notice) => lane === null || notice.lane === lane);
  const records = [];
  const ackUnreadable = [];
  if (lane === null) {
    const all = await readAllTodoNoticeAcks({ repoRoot });
    records.push(...all.acks);
    ackUnreadable.push(...all.unreadable);
  } else {
    try {
      const record = await readTodoNoticeAcks({ repoRoot, lane });
      if (record !== null) records.push(record);
    } catch (error) {
      ackUnreadable.push(noticeAckRefusal(error, lane));
    }
  }
  const index = ackIndex(records);
  // Acked iff (notice_id, waiting_digest) was acked: a wait added after an ack makes the notice unacked again.
  const notices = open.map((notice) => withAckState(notice, index)).filter((notice) => includeAcked || !notice.acked);
  const result = {
    schema: 'lattice.todo_notice_list_result.v1', project_id: view.store.project_id, lane, notices,
    ack_unreadable: ackUnreadable, wait_unreadable: view.waitUnreadable, result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

/** `todo notice ack`: an id that is no longer open is reported as closed, never refused (nothing is left to ack). */
export async function noticeAck({ repoRoot, env, lane, ids }) {
  const view = await openNoticeView(repoRoot, env);
  const laneNotices = view.notices.filter((notice) => notice.lane === lane);
  const openIds = laneNotices.map(({ notice_id: id }) => id);
  const open = new Set(openIds);
  // The ack covers the notice as it is now: its waiter set (waiting_digest) and everyone it was delivered to.
  const live = laneNotices.filter(({ notice_id: id }) => ids.includes(id)).map((notice) => ({
    notice_id: notice.notice_id, waiting_digest: notice.waiting_digest, recipients: noticeRecipients(notice),
  }));
  const written = live.length === 0 ? { acked: [], already: [] } : await ackTodoNotices({
    repoRoot, lane, notices: live, openIds, actor: resolveTodoActor(env), now: new Date().toISOString(),
  });
  const idsOf = (pairs) => [...new Set(pairs.map(({ notice_id: id }) => id))].sort();
  const result = {
    schema: 'lattice.todo_notice_ack_result.v1', project_id: view.store.project_id, lane,
    acked: idsOf(written.acked), already: idsOf(written.already), closed: ids.filter((id) => !open.has(id)).sort(),
    result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

/**
 * `todo connect priority` (優先接続; `todo wait` is its alias for one minor version): record that this agent asks to be told the
 * moment T can start. A record, never a gate: an already startable or finished T is answered with a state and nothing is written.
 */
export async function noticePriority({ repoRoot, env, planKey, taskId, reason, cancel }) {
  const view = await openNoticeView(repoRoot, env);
  const { store } = view;
  const member = store.members.find(({ plan }) => plan.plan_key === planKey);
  if (member === undefined) throw new TodoStoreError('STORE_INCONSISTENT', 'plan_not_active', undefined, { plan_key: planKey });
  const task = member.tasks.find(({ task_id: id }) => id === taskId);
  if (task === undefined) {
    throw new TodoStoreError('TASK_NOT_FOUND', 'task_not_found', undefined, { requested_task_id: taskId });
  }
  const { agent } = resolveTodoActor(env);
  const base = { schema: 'lattice.todo_connect_priority_result.v1', project_id: store.project_id, plan_key: planKey, task_id: taskId, agent };
  let rest;
  if (cancel) {
    const { cancelled } = await cancelTodoNoticeWait({ repoRoot, planKey, taskId, agent });
    rest = { state: 'cancelled', cancelled, since: null, reason: null, notice: null, next_action: null };
  } else if (!['pending', 'blocked'].includes(task.status)) {
    rest = { state: 'not_pending', status: task.status, since: null, reason: null, notice: null, next_action: null };
  } else {
    const notice = view.notices.find((entry) => (entry.kind ?? 'startable') === 'startable' && entry.plan_key === planKey && entry.task_id === taskId) ?? null;
    const ready = notice !== null || projectTodoStatus(store, TODO_STATUS_DISPATCH_ONLY).next_ready
      .some((entry) => entry.plan_key === planKey && entry.task_id === taskId);
    if (ready) {
      rest = { state: 'startable_now', since: null, reason: null, notice,
        next_action: notice?.next_action ?? `lattice todo start --plan ${planKey} --task ${taskId}` };
    } else {
      const now = new Date().toISOString();
      const { since } = await writeTodoNoticeWait({
        repoRoot, planKey, taskId, agent, reason: reason ?? null, now,
        keep: (wait) => waitInEffect(store, { plan_key: planKey, ...wait }),
      });
      rest = { state: 'prioritized', since, reason: reason ?? null, notice: null, next_action: null };
    }
  }
  const result = { ...base, ...rest, result_digest: '' };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}
