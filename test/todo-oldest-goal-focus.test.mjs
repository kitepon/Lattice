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
    tasks: tasks.map(({ id, title, kind, lane }) => ({ task_id: id, title, ...(kind ? { kind } : {}), ...(lane ? { lane } : {}) })),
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
  assert.equal(result.focus_plan_key, 'b-young-high'); // tree order: severity first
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

// dfd-oldest-goal-focus.md section 6: plans created F, G, U; F/f1 feeds G/t1 -> t2 -> t3; U has u1.
const link = (planA, a, planB, b) => ({ from: { project_id: 'p', plan_key: planA, task_id: a }, to: { project_id: 'p', plan_key: planB, task_id: b } });
const FGU = (tweak = () => {}) => {
  const f = member('F', [{ id: 'f1', title: 'f1' }], '2026-01-01T00:00:00.000Z');
  const g = member('G', [{ id: 't1', title: 't1' }, { id: 't2', title: 't2' }, { id: 't3', title: 't3' }], '2026-02-01T00:00:00.000Z');
  const u = member('U', [{ id: 'u1', title: 'u1' }], '2026-03-01T00:00:00.000Z');
  g.plan.hard_dependencies = [link('F', 'f1', 'G', 't1'), link('G', 't1', 'G', 't2'), link('G', 't2', 'G', 't3')];
  tweak({ f, g, u });
  return model(f, g, u);
};

test('goal is the right end of a tree across plans: the feeder plan is not the focus', () => {
  const result = status(FGU());
  assert.equal(result.focus_plan_key, 'G');
  assert.deepEqual(result.focus_goal_card_ids, ['G/t3']);
  assert.deepEqual(result.focus_tree_card_ids, ['F/f1', 'G/t1', 'G/t2', 'G/t3']);
  assert.deepEqual(ids(result), ['F/f1', 'U/u1']);
  assert.equal(result.next_ready[0].goal_created_at, '2026-02-01T00:00:00.000Z');
  assert.equal(result.next_ready[1].goal_created_at, '2026-03-01T00:00:00.000Z');
  assert.equal(validateTodoStatusResult(result), true);
});

test('a done middle card ends the tree walk; the revised plan keeps its goal age', () => {
  const result = status(FGU(({ g }) => { g.tasks[1].status = 'done'; }));
  // t2 done: t1 no longer has an open successor, so it is a goal itself (same plan age, smaller task_id than t3).
  assert.deepEqual(result.focus_goal_card_ids, ['G/t1']);
  assert.deepEqual(result.focus_tree_card_ids, ['F/f1', 'G/t1']);
  const same = status(FGU(({ g }) => { g.journal.events[0].recorded_at = '2026-12-01T00:00:00.000Z'; }));
  assert.equal(same.focus_plan_key, 'G');
});

test('nothing open: no focus', () => {
  const result = status(model(member('d', [{ id: 'd', title: 'd', status: 'done' }], OLD)));
  assert.deepEqual([result.focus_plan_key, result.focus_goal_card_ids, result.focus_tree_card_ids], [null, [], []]);
});

// a6: a tree whose whole frontier waits on an open 接続 is not movable and is skipped by the focus.
const wait = (member, taskId) => {
  member.plan_scoped = { events: [{ kind: 'connection_added', event_digest: 'e'.repeat(64), recorded_at: OLD,
    actor: null, provenance: null, payload: { task_id: taskId, to: { id: 'schedule-1' }, reason: 'npm release' } }] };
};

test('a connection-blocked oldest tree is skipped; the next movable tree is the focus and leads next_ready', () => {
  const blocked = member('a-oldest', [{ id: 'x', title: 'x' }], '2026-01-01T00:00:00.000Z');
  wait(blocked, 'x');
  const result = status(model(blocked, member('b-mid', [{ id: 'm', title: 'm' }], OLD), member('c-young', [{ id: 'y', title: 'y' }], YOUNG)));
  assert.equal(result.focus_plan_key, 'b-mid');
  assert.deepEqual(result.focus_goal_card_ids, ['b-mid/m']);
  assert.deepEqual(result.focus_tree_card_ids, ['b-mid/m']);
  assert.deepEqual(ids(result), ['b-mid/m', 'c-young/y']);
});

test('an approval-box frontier with an open 接続 counts as movable', () => {
  const owner = member('a-oldest', [{ id: 'x', title: 'x', lane: 'approval-box' }], '2026-01-01T00:00:00.000Z');
  wait(owner, 'x');
  const result = status(model(owner, member('b-mid', [{ id: 'm', title: 'm' }], OLD)));
  assert.equal(result.focus_plan_key, 'a-oldest');
  assert.deepEqual(result.focus_tree_card_ids, ['a-oldest/x']);
});

test('no movable tree: empty focus', () => {
  const blocked = member('a', [{ id: 'x', title: 'x' }], OLD);
  wait(blocked, 'x');
  const result = status(model(blocked));
  assert.deepEqual([result.focus_plan_key, result.focus_goal_card_ids, result.focus_tree_card_ids], [null, [], []]);
  assert.deepEqual(result.next_ready, []);
  assert.equal(validateTodoStatusResult(result), true);
});

// a1 tree order (dfd-oldest-goal-focus.md section 6): severity first, then oldest goal; own tree = minimum tree rank.
const treeFields = (result) => result.next_ready.map((e) => [`${e.plan_key}/${e.task_id}`, e.tree_rank, e.tree_severity_rank, e.tree_goal_created_at]);

test('tree order: a newer tree holding a [HIGH] bug anywhere is the focus and leads next_ready', () => {
  const old = member('a-old', [{ id: 'n1', title: 'plain' }], OLD);
  const young = member('b-young', [{ id: 'f1', title: 'feed' }, { id: 'h1', title: '[HIGH] bug', kind: 'bug' }, { id: 'g1', title: 'goal' }], YOUNG);
  young.plan.hard_dependencies = [link('b-young', 'f1', 'b-young', 'h1'), link('b-young', 'h1', 'b-young', 'g1')];
  const result = status(model(old, young));
  assert.equal(result.focus_plan_key, 'b-young');
  assert.deepEqual(treeFields(result), [['b-young/f1', 0, 1, YOUNG], ['a-old/n1', 1, 2, OLD]]);
  assert.equal(result.next_ready[0].goal_created_at, YOUNG);
  assert.equal(validateTodoStatusResult(result), true);
});

test('tree order: equal severity goes by goal age; inside one tree a [HIGH] task precedes a normal one', () => {
  const t = member('a-tree', [{ id: 'n', title: 'plain' }, { id: 'h', title: '[HIGH] bug', kind: 'bug' }, { id: 'g', title: 'goal' }], YOUNG);
  t.plan.hard_dependencies = [link('a-tree', 'n', 'a-tree', 'g'), link('a-tree', 'h', 'a-tree', 'g')];
  const result = status(model(t, member('z-other', [{ id: 'z', title: 'z' }], OLD)));
  assert.deepEqual(treeFields(result).map((e) => e.slice(0, 3)), [['a-tree/h', 0, 1], ['a-tree/n', 0, 1], ['z-other/z', 1, 2]]);
  const plain = status(model(member('a', [{ id: 'x', title: 'x' }], YOUNG), member('b', [{ id: 'y', title: 'y' }], OLD)));
  assert.deepEqual(treeFields(plain).map((e) => e.slice(0, 2)), [['b/y', 0], ['a/x', 1]]);
});

test('tree order: a card in two trees takes the lower rank and that tree\'s goal age', () => {
  const f = member('F', [{ id: 'f1', title: 'shared' }], OLD);
  const g = member('G', [{ id: 'g1', title: 'g1' }], YOUNG);
  const h = member('H', [{ id: 'h1', title: '[HIGH] bug', kind: 'bug' }], '2026-03-01T00:00:00.000Z');
  g.plan.hard_dependencies = [link('F', 'f1', 'G', 'g1')];
  h.plan.hard_dependencies = [link('F', 'f1', 'H', 'h1')];
  const result = status(model(f, g, h));
  assert.deepEqual(treeFields(result), [['F/f1', 0, 1, '2026-03-01T00:00:00.000Z']]); // tree H (severity 1) outranks tree G
});
