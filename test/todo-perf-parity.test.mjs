// Stage-4 perf parity (dfd-stage4-perf-20261221.md F1a, F2): the O(V+E) rewrites equal the reference walks on seeded random graphs.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createTodoGanttDisplayServing } from '../src/todo-cli.mjs';
import { createTodoStoreWriter, initializeTodoStore } from '../src/todo-store.mjs';

import { assignGoals, assignGoalsByWalk } from '../src/todo-status.mjs';
import { derivePurposeChain, derivePurposeChainsForPlan, derivePurposeChains } from '../src/todo-purpose-chain.mjs';

const rng = (seed) => () => (seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296;
const edge = (f, t) => ({ from: { plan_key: 'x', task_id: f }, to: { plan_key: 'x', task_id: t } });

test('derivePurposeChainsForPlan equals derivePurposeChain for every task (DAGs, wide fan-out truncation, cycles)', () => {
  for (let seed = 1; seed <= 60; seed++) {
    const r = rng(seed);
    const n = 3 + Math.floor(r() * 12);
    const tasks = Array.from({ length: n }, (_, i) => ({ task_id: 't' + String(i).padStart(2, '0'), title: 'T' + i, purpose: i % 3 ? 'p' + i : null }));
    const hard = [];
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
      const cyclic = seed % 4 === 0;
      if (i !== j && (cyclic || i < j) && r() < (seed % 5 === 0 ? 0.6 : 0.2)) hard.push(edge(tasks[i].task_id, tasks[j].task_id));
    }
    const plan = { plan_key: 'x', project_id: 'p', tasks, hard_dependencies: hard, joins: [] };
    const all = derivePurposeChainsForPlan(plan);
    assert.equal(all.size, n);
    for (const { task_id: id } of tasks) assert.deepEqual(all.get(id), derivePurposeChain(plan, id), 'seed ' + seed + ' ' + id);
    assert.deepEqual(derivePurposeChains(plan, ['t01', 'nope']).map((c) => c.purpose_chain), [derivePurposeChain(plan, 't01')]);
  }
});

test('derivePurposeChainsForPlan marks truncation and keeps cycle dead-ends as non-goals', () => {
  const tasks = ['r', 'a0', 'a1', 'a2', 'a3', 'b0', 'b1', 'b2', 'z'].map((task_id) => ({ task_id, title: task_id, purpose: null }));
  const hard = [...['a0', 'a1', 'a2', 'a3'].map((a) => edge('r', a)), ...['a0', 'a1', 'a2', 'a3'].flatMap((a) => ['b0', 'b1', 'b2'].map((b) => edge(a, b))), ...['b0', 'b1', 'b2'].map((b) => edge(b, 'z'))];
  const plan = { plan_key: 'x', project_id: 'p', tasks, hard_dependencies: hard, joins: [] };
  const chain = derivePurposeChainsForPlan(plan).get('r');
  assert.equal(chain.truncated, true);
  assert.equal(chain.additional_paths.length, 8);
  const loop = { ...plan, tasks: tasks.slice(0, 2), hard_dependencies: [edge('r', 'a0'), edge('a0', 'r')] };
  assert.deepEqual(derivePurposeChainsForPlan(loop).get('r'), derivePurposeChain(loop, 'r'));
  assert.equal(derivePurposeChainsForPlan(loop).get('r').path.at(-1).is_goal, false);
});

const graphOf = (seed) => {
  const r = rng(seed);
  const n = 2 + Math.floor(r() * 18);
  const nodes = new Map();
  const incoming = new Map();
  const waiting = new Set();
  for (let i = 0; i < n; i++) {
    const key = 'p' + (i % 3) + '/t' + String(i).padStart(2, '0');
    nodes.set(key, { key, plan_key: 'p' + (i % 3), task_id: 't' + String(i).padStart(2, '0'), lane: r() < 0.15 ? 'approval-box' : 'bot-1',
      severity_rank: Math.floor(r() * 3), plan_created_at: r() < 0.2 ? null : '2026-01-0' + (1 + Math.floor(r() * 3)) + 'T00:00:00.000Z',
      finished: r() < 0.2 });
    incoming.set(key, new Set());
    if (r() < 0.4) waiting.add(key);
  }
  const keys = [...nodes.keys()];
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) if (r() < 0.15) incoming.get(keys[j]).add(keys[i]);
  const readiness = { allConnections: (key) => (waiting.has(key) ? [{ kind: 'task', state: 'open' }] : []) };
  return { nodes, incoming, readiness };
};
const run = (fn, seed) => {
  const { nodes, incoming, readiness } = graphOf(seed);
  const focus = fn(nodes, incoming, readiness);
  return { focus, stamps: [...nodes.values()].map(({ key, tree_rank, tree_severity_rank, goal_created_at }) => [key, tree_rank, tree_severity_rank, goal_created_at]) };
};

test('assignGoals two-pass equals the per-goal walk: tree_rank, tree severity, goal age, focus on random multi-goal DAGs', () => {
  for (let seed = 1; seed <= 300; seed++) assert.deepEqual(run(assignGoals, seed), run(assignGoalsByWalk, seed), 'seed ' + seed);
});

test('assignGoals diamond: shared prerequisite takes the best tree; ties break by age then plan_key/task_id', () => {
  const mk = (plan_key, task_id, plan_created_at) => ({ key: plan_key + '/' + task_id, plan_key, task_id, lane: 'bot-1', severity_rank: 2, plan_created_at, finished: false });
  const list = [mk('a', 'root', '2026-02-01T00:00:00.000Z'), mk('a', 'l', '2026-02-01T00:00:00.000Z'), mk('a', 'r', '2026-02-01T00:00:00.000Z'),
    mk('a', 'g1', '2026-02-01T00:00:00.000Z'), mk('a', 'g2', '2026-02-01T00:00:00.000Z'), mk('b', 'g3', '2026-01-01T00:00:00.000Z')];
  const nodes = new Map(list.map((node) => [node.key, node]));
  const incoming = new Map(list.map((node) => [node.key, new Set()]));
  incoming.get('a/l').add('a/root'); incoming.get('a/r').add('a/root');
  incoming.get('a/g1').add('a/l'); incoming.get('a/g1').add('a/r'); incoming.get('a/g2').add('a/r');
  const focus = assignGoals(nodes, incoming, { allConnections: () => [] });
  assert.deepEqual(focus, { plan_key: 'b', goal_card_ids: ['b/g3'], tree_card_ids: ['b/g3'] });
  assert.deepEqual(['b/g3', 'a/g1', 'a/g2', 'a/root', 'a/l', 'a/r'].map((key) => nodes.get(key).tree_rank), [0, 1, 2, 1, 1, 1]);
});

// F3 / LP4-04: the live head cache key reads only mutable inputs, and .lattice/project.json (external_pane, displayName) is one of them.
test('F3: a .lattice/project.json change moves the cached live head and equals a fresh serving', async (context) => {
  const now = '2026-07-18T00:00:00.000Z';
  const root = await mkdtemp(path.join(tmpdir(), 'lattice-perf-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  assert.equal(spawnSync('git', ['init', '--quiet'], { cwd: root }).status, 0);
  const ref = (taskId) => ({ project_id: 'project-1', plan_key: 'main', task_id: taskId });
  const task = (taskId) => ({ task_id: taskId, title: 'title ' + taskId, lane: 'dev', narrative_ref: null, compile_binding: null });
  await initializeTodoStore({ repoRoot: root, writer: createTodoStoreWriter({ caller: 'g4-migration' }), projectId: 'project-1',
    repositories: [{ repo_id: 'self', path: '.' }], now,
    plans: [{ plan: { schema: 'lattice.todo_plan.v1', project_id: 'project-1', plan_key: 'main', plan_version: 'v1', predecessor_plan_digest: null,
      tasks: [task('T1'), task('T2')], hard_dependencies: [{ from: ref('T1'), to: ref('T2') }], joins: [] },
    genesis: { actor: { host: 'h', session: 's', agent: 'a' }, recorded_at: now } }] });
  const served = createTodoGanttDisplayServing({ repoRoot: root, projectId: 'project-1' });
  const initial = await served.readHead();
  assert.equal(await served.readHead(), initial);
  const identity = path.join(root, '.lattice', 'project.json');
  const body = await readFile(identity, 'utf8').catch(() => '{}\n');
  await writeFile(identity, body.trimEnd() + '\n\n');
  const moved = await served.readHead();
  assert.notEqual(moved, initial);
  assert.equal(moved, await createTodoGanttDisplayServing({ repoRoot: root, projectId: 'project-1' }).readHead());
});
