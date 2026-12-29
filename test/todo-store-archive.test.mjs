import assert from 'node:assert/strict';
import test from 'node:test';

import { finishedTodoArchivePlanKeys } from '../src/todo-store.mjs';

const ref = (planKey) => ({ project_id: 'p', plan_key: planKey, task_id: 't' });
const member = (planKey, { status = 'done', phase = 'accepted', at, after = [] }) => ({
  plan: { project_id: 'p', plan_key: planKey, tasks: [{ task_id: 't' }], joins: [],
    hard_dependencies: after.map((other) => ({ from: ref(other), to: ref(planKey) })) },
  tasks: [{ task_id: 't', status }],
  phases: [{ status: phase }],
  journal: { events: [{ recorded_at: at }] },
});
const keys = (members, heldPlanKeys = []) => finishedTodoArchivePlanKeys({ project_id: 'p', members }, { heldPlanKeys });

test('open, unaudited, held and linked plans stay; the rest move', () => {
  const members = [
    member('done', { at: '1' }),
    member('held', { at: '1' }),
    member('open', { at: '1', status: 'pending', phase: 'active' }),
    member('unaudited', { at: '1', phase: 'gate_ready' }),
    member('linked', { at: '1' }),
    member('next', { at: '1', status: 'pending', phase: 'active', after: ['linked'] }),
  ];
  assert.deepEqual(keys(members, ['held']), ['done']);
});

test('when every plan is finished the group finished last stays', () => {
  assert.deepEqual(keys([member('a', { at: '1' }), member('b', { at: '3' }), member('c', { at: '2' })]), ['a', 'c']);
});
