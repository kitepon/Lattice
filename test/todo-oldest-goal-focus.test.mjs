// Oldest-goal focus (docs/architecture/dfd-oldest-goal-focus.md): next_ready order key, entry fields, focus_plan_key.
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  TODO_STATUS_DISPATCH_ONLY, computeReadyFrontier, projectTodoStatus, validateTodoStatusResult,
} from '../src/todo-status.mjs';

const member = (planKey, tasks, createdAt, extraEvents = []) => ({
  descriptor: { plan_key: planKey },
  plan_created_at: createdAt ?? null,
  phases: [],
  plan: { project_id: 'p', plan_key: planKey, plan_version: 'v1', plan_digest: 'c'.repeat(64),
    tasks: tasks.map(({ id, title, kind }) => ({ task_id: id, title, ...(kind ? { kind } : {}) })),
    hard_dependencies: [], joins: [] },
  tasks: tasks.map(({ id, status = 'pending' }) => ({ task_id: id, status, blocked_reason: null })),
  journal: { events: [
    { schema: 'lattice.todo_event.v1', sequence: 0, event_digest: 'a'.repeat(64), recorded_at: createdAt },
    ...extraEvents.map((recordedAt, index) => ({ schema: 'lattice.todo_event.v1', sequence: index + 1,
      event_digest: 'b'.repeat(64), recorded_at: recordedAt })),
  ] },
});
const model = (...members) => ({ schema: 'lattice.todo_store_read.v1', project_id: 'p', members });
const status = (readModel) => projectTodoStatus(readModel, TODO_STATUS_DISPATCH_ONLY);
const ids = (result) => result.next_ready.map((entry) => `${entry.plan_key}/${entry.task_id}`);

const OLD = '2026-01-01T00:00:00.000Z';
const YOUNG = '2026-06-01T00:00:00.000Z';
const three = (extra = []) => model(
  member('a-old', [{ id: 'n1', title: 'plain work' }], OLD),
  member('b-young-high', [{ id: 'h1', title: '[HIGH] broken', kind: 'bug' }], YOUNG),
  member('c-young', [{ id: 'y1', title: 'young work' }], YOUNG, extra));

test('next_ready: [HIGH] bug first, then older goal, then younger; entries carry the key fields', () => {
  const result = status(three());
  assert.deepEqual(ids(result), ['b-young-high/h1', 'a-old/n1', 'c-young/y1']);
  assert.deepEqual(result.next_ready.map((entry) => [entry.severity_rank, entry.goal_created_at]),
    [[1, YOUNG], [2, OLD], [2, YOUNG]]);
  assert.equal(result.focus_plan_key, 'a-old');
  assert.equal(result.dispatch_frontier.recommended_parallelism, 3);
  assert.deepEqual(computeReadyFrontier(three()).map(({ plan_key: p, task_id: t }) => `${p}/${t}`), ids(result));
  assert.equal(validateTodoStatusResult(result), true);
});

test('a [FATAL] bug outranks a [HIGH] bug; a non-bug with a [FATAL] title stays rank 2', () => {
  const result = status(model(
    member('a', [{ id: 'x', title: '[FATAL] not a bug' }], OLD),
    member('b', [{ id: 'h', title: '[HIGH] bug', kind: 'bug' }], OLD),
    member('c', [{ id: 'f', title: '[FATAL] bug', kind: 'bug' }], YOUNG)));
  assert.deepEqual(ids(result), ['c/f', 'b/h', 'a/x']);
  assert.deepEqual(result.next_ready.map((entry) => entry.severity_rank), [0, 1, 2]);
});

test('adding events to a plan never makes its goal younger', () => {
  const result = status(three(['2026-12-01T00:00:00.000Z']));
  assert.equal(result.next_ready.find((entry) => entry.plan_key === 'c-young').goal_created_at, YOUNG);
  assert.deepEqual(ids(result), ['b-young-high/h1', 'a-old/n1', 'c-young/y1']);
});

test('a plan without a dated journal sorts after dated plans and still shows; focus is null when nothing is open', () => {
  const undated = member('a-undated', [{ id: 'u', title: 'u' }], undefined);
  const result = status(model(undated, member('z', [{ id: 'z', title: 'z' }], YOUNG)));
  assert.deepEqual(ids(result), ['z/z', 'a-undated/u']);
  assert.equal(result.next_ready[1].goal_created_at, null);
  assert.equal(result.focus_plan_key, 'z');
  const done = status(model(member('d', [{ id: 'd', title: 'd', status: 'done' }], OLD)));
  assert.equal(done.focus_plan_key, null);
  assert.equal(validateTodoStatusResult(done), true);
});

test('focus_plan_key ties on goal time break by plan_key', () => {
  const result = status(model(member('b', [{ id: 'x', title: 'x' }], OLD), member('a', [{ id: 'x', title: 'x' }], OLD)));
  assert.equal(result.focus_plan_key, 'a');
});

test('a revised plan (journal restarts at the revision) keeps goal_created_at, order and focus from the Store creation time', () => {
  const revised = member('b-revised', [{ id: 'r', title: 'r' }], '2026-12-19T01:39:00.000Z');
  revised.plan_created_at = OLD;
  const result = status(model(member('a-mid', [{ id: 'm', title: 'm' }], YOUNG), revised));
  assert.deepEqual(ids(result), ['b-revised/r', 'a-mid/m']);
  assert.equal(result.next_ready[0].goal_created_at, OLD);
  assert.equal(result.focus_plan_key, 'b-revised');
});
