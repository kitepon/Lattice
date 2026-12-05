import assert from 'node:assert/strict';
import test from 'node:test';

import { projectTodoTrees } from '../src/todo-trees.mjs';
import { canonicalizeTodoArtifact } from '../src/todo-contracts.mjs';

test('perf F7: a 10,000-task chain is one tree, tree_id the smallest member, and fast', () => {
  const n = 10_000;
  const tasks = Array.from({ length: n }, (_, i) => ({ task_id: `t${i}` }));
  const ref = (id) => ({ project_id: 'c', plan_key: 'p', task_id: id });
  const plan = { project_id: 'c', plan_key: 'p', tasks, joins: [],
    hard_dependencies: tasks.slice(1).map((task, i) => ({ from: ref(`t${i}`), to: ref(task.task_id) })) };
  const start = performance.now();
  const trees = projectTodoTrees({ members: [{ plan, tasks: [] }] });
  const elapsed = performance.now() - start;
  assert.equal(trees.length, 1);
  assert.equal(trees[0].tree_id, 'p/t0');
  assert.equal(trees[0].total, n);
  // The quadratic version took ~850 ms here; a generous bound keeps slow CI green.
  assert.ok(elapsed < 400, `took ${elapsed} ms`);
});

test('perf F10: canonical bytes sort keys, encode keys and nesting as before', () => {
  assert.equal(canonicalizeTodoArtifact({ b: [1, { z: 'é"', a: null }], a: true, 'k"ey': 0 }),
    '{"a":true,"b":[1,{"a":null,"z":"é\\""}],"k\\"ey":0}');
  assert.equal(canonicalizeTodoArtifact([]), '[]');
  assert.equal(canonicalizeTodoArtifact({}), '{}');
  assert.throws(() => canonicalizeTodoArtifact({ [Symbol('s')]: 1 }), TypeError);
  assert.throws(() => canonicalizeTodoArtifact([1, , 3]), TypeError);
});
