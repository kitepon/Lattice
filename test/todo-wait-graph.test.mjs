// Wait graph (docs/architecture/dfd-wait-graph.md): readiness parity, cross-chart deadlock, alerts, token swap and scale.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createTodoReadiness } from '../src/todo-readiness.mjs';
import { readTodoStoreReadOnly } from '../src/todo-store.mjs';
import { buildChartSlice, computeWaitAlerts, projectWaiting, makeRecompute, refreshWaitGraph, updateWaitGraphAfterCommit } from '../src/todo-wait-graph.mjs';
import { observeChartWaitToken, readWaitGraphIndex, resolveWaitGraphPaths, swapWaitGraphChartSlice } from '../src/todo-wait-graph-store.mjs';

const CLI = path.resolve(import.meta.dirname, '../bin/lattice.mjs');

function run(cwd, args, env) {
  return spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1', LATTICE_DASHBOARD_AUTOSTART: '0', LATTICE_RUNTIME_ERROR_REPORTING: '0',
      LATTICE_TODO_ACTOR_HOST: 'fixture', LATTICE_TODO_ACTOR_SESSION: 'fixture', LATTICE_TODO_ACTOR_AGENT: 'bot-a', ...env } });
}

/** Charts under one root; spec: {chart: {plan, tasks: [ids], deps: [[from, to]]}}. */
async function fixture(context, spec) {
  const root = await mkdtemp(path.join(tmpdir(), 'lattice-waits-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const env = { LATTICE_CHARTS_ROOT: root };
  const ok = (chart, args) => {
    const result = run(path.join(root, chart), args, env);
    assert.equal(result.status, 0, chart + ': ' + args.join(' ') + '\n' + result.stderr + '\n' + result.stdout);
    return JSON.parse(result.stdout);
  };
  for (const [chart, { plan, tasks, deps = [] }] of Object.entries(spec)) {
    const dir = path.join(root, chart);
    await mkdir(dir);
    execFileSync('git', ['init', '--quiet'], { cwd: dir, stdio: 'pipe' });
    await writeFile(path.join(dir, 'plan.json'), JSON.stringify({
      schema: 'lattice.plan_create_input.v5', plan_key: plan, phases: [{ phase_id: 'p', title: 'phase' }],
      tasks: tasks.map((id) => ({ task_id: id, title: id, phase_id: 'p', lane: 'bot-c', kind: 'task', design_memo: 'NO_PLAN' })),
      hard_dependencies: deps.map(([from, to]) => ({ from: { task_id: from }, to: { task_id: to } })),
    }));
    ok(chart, ['plan', 'create', '--input', 'plan.json']);
  }
  const connect = (chart, plan, task, target) => ok(chart, ['todo', 'connect', 'condition', 'add', '--plan', plan, '--task', task,
    '--to', 'task:' + target, '--reason', target + ' first']);
  return { root, env, ok, connect, dir: (chart) => path.join(root, chart) };
}

test('waiting[] is exactly the pending tasks the readiness projection refuses, with the same blockers', async (context) => {
  const { root, env, ok, connect, dir } = await fixture(context, {
    alpha: { plan: 'a', tasks: ['P', 'Q', 'R'], deps: [['P', 'Q']] }, beta: { plan: 'b', tasks: ['X', 'Y'] } });
  connect('beta', 'b', 'Y', 'alpha/a/P');
  ok('alpha', ['todo', 'start', '--plan', 'a', '--task', 'R']);
  const waits = ok('beta', ['todo', 'waits', '--all-charts', '--json']);
  const waiting = new Set(waits.waiting.map(({ task_ref: ref }) => ref));
  for (const chart of ['alpha', 'beta']) {
    const store = await readTodoStoreReadOnly({ repoRoot: dir(chart) });
    const readiness = createTodoReadiness(store);
    for (const { plan, tasks } of store.members.map((member) => ({ plan: member.plan, tasks: member.plan.tasks }))) {
      for (const task of tasks) {
        const state = store.members[0].tasks.find(({ task_id: id }) => id === task.task_id);
        if (state?.status !== 'pending') continue;
        const key = readiness.key({ ...plan, task_id: task.task_id });
        // beta/Y waits on a task the beta store alone cannot read: readiness is fail-closed there, as is the graph.
        assert.equal(waiting.has('task:' + chart + '/' + plan.plan_key + '/' + task.task_id), !readiness.isReady(key),
          chart + '/' + task.task_id);
      }
    }
  }
  assert.deepEqual([...waiting].sort(), ['task:alpha/a/Q', 'task:beta/b/Y']);
  const q = waits.waiting.find(({ task_ref: ref }) => ref === 'task:alpha/a/Q');
  assert.deepEqual(q.root_causes.map(({ kind, ref }) => [kind, ref]), [['task_pending', 'task:alpha/a/P']]);
  assert.equal(root.length > 0 && env.LATTICE_CHARTS_ROOT === root, true);
});

test('a deadlock across two charts (E -> A -> B -> D -> E) is reported once, starves C and F, and is carried by the closing write', async (context) => {
  const { ok, connect, root, env, dir } = await fixture(context, {
    alpha: { plan: 'a', tasks: ['A', 'B', 'C'], deps: [['A', 'B'], ['B', 'C']] },
    beta: { plan: 'b', tasks: ['D', 'E', 'F'], deps: [['D', 'E'], ['E', 'F']] } });
  connect('alpha', 'a', 'A', 'beta/b/E');
  // connect refuses a cycle it can see, so the closing edge is what a racing second writer would have left: a ledger edge the
  // first writer never saw. Install the slices as that writer's post-commit would, then read everything through the real surfaces.
  const { swapWaitGraphChartSlice } = await import('../src/todo-wait-graph-store.mjs');
  const { makeRecompute } = await import('../src/todo-wait-graph.mjs');
  const { observeChartWaitToken } = await import('../src/todo-wait-graph-store.mjs');
  const beta = buildChartSlice(await readTodoStoreReadOnly({ repoRoot: dir('beta') }), { token: await observeChartWaitToken({ repoRoot: dir('beta') }) });
  beta.cross_chart_waits.push({ task_ref: 'task:beta/b/D', to_project: 'alpha', to_plan: 'a', to_task: 'B', reason: 'raced', recorded_at: null, actor: null });
  await swapWaitGraphChartSlice({ repoRoot: dir('beta'), env, projectId: 'beta', slice: beta, recomputeGlobal: makeRecompute() });
  const waits = ok('alpha', ['todo', 'waits', '--all-charts', '--json']);
  assert.equal(waits.deadlocks.length, 1);
  const [deadlock] = waits.deadlocks;
  assert.deepEqual((await updateWaitGraphAfterCommit({ repoRoot: dir('alpha'), env })).wait_alerts.deadlock_ids, [deadlock.id]);
  assert.deepEqual(deadlock.charts_involved, ['alpha', 'beta']);
  assert.deepEqual([...deadlock.cycle].sort(), ['task:alpha/a/A', 'task:alpha/a/B', 'task:beta/b/D', 'task:beta/b/E']);
  assert.deepEqual(deadlock.affected_downstream, ['task:alpha/a/C', 'task:beta/b/F']);
  const cross = deadlock.edges.filter(({ kind }) => kind === 'cross_chart');
  assert.equal(cross.length, 2);
  assert.ok(cross.every(({ remove_command: command }) => command.argv.slice(0, 4).join(' ') === 'todo connect condition remove'));
  assert.ok(deadlock.edges.filter(({ kind }) => kind === 'hard_dependency').every(({ remove_command: command }) => command.argv[1] === 'predecessor'));
  // session-context-side read (one index read) and the host pull port both carry it
  const status = ok('alpha', ['todo', 'status', '--json']);
  assert.deepEqual(status.wait_alerts.deadlock_ids, [deadlock.id]);
  const listed = ok('alpha', ['charts', 'list', '--json']);
  assert.deepEqual(listed.wait_alerts.deadlocks.map(({ id }) => id), [deadlock.id]);
  assert.deepEqual(ok('beta', ['charts', 'source', '--json']).wait_alerts.deadlocks.map(({ id }) => id), [deadlock.id]);
  // the root cause of the starved tasks is the deadlock
  const starved = waits.waiting.find(({ task_ref: ref }) => ref === 'task:alpha/a/C');
  assert.deepEqual(starved.root_causes.map(({ kind, id }) => [kind, id]), [['deadlock', deadlock.id]]);
  const removal = cross[0].remove_command;
  assert.deepEqual([removal.project_id, removal.argv.slice(0, 4)], [cross[0].to.split('/')[0].replace('task:', ''), ['todo', 'connect', 'condition', 'remove']]);
  assert.equal(root.length > 0 && env.LATTICE_CHARTS_ROOT === root, true);
});

test('a stale slice is rebuilt only for the chart whose token moved; a slice built before a later write is not installed', async (context) => {
  const { ok, dir, env } = await fixture(context, { alpha: { plan: 'a', tasks: ['A', 'B'], deps: [['A', 'B']] }, beta: { plan: 'b', tasks: ['X'] } });
  const first = await refreshWaitGraph({ repoRoot: dir('alpha'), env });
  assert.deepEqual(Object.keys(first.charts).sort(), ['alpha', 'beta']);
  const before = (await readWaitGraphIndex({ repoRoot: dir('alpha'), env })).index.charts;
  ok('alpha', ['todo', 'start', '--plan', 'a', '--task', 'A']);
  // the write refreshed alpha's slice (post-commit); beta's slice is the very same object content
  const after = (await readWaitGraphIndex({ repoRoot: dir('alpha'), env })).index.charts;
  assert.notEqual(after.alpha.token, before.alpha.token);
  assert.deepEqual(after.beta, before.beta);
  // a slice carrying an old token never replaces a newer one
  const store = await readTodoStoreReadOnly({ repoRoot: dir('alpha') });
  const stale = buildChartSlice(store, { token: before.alpha.token });
  const { swapWaitGraphChartSlice } = await import('../src/todo-wait-graph-store.mjs');
  const swapped = await swapWaitGraphChartSlice({ repoRoot: dir('alpha'), env, projectId: 'alpha', slice: stale, recomputeGlobal: () => ({ deadlocks: [], broken_waits: [], unread_charts: [] }) });
  assert.deepEqual(swapped.installed, []);
  const result = await updateWaitGraphAfterCommit({ repoRoot: dir('alpha'), env });
  assert.equal(result.warning, null);
});

test('tokens the caller already read keep a current slice and never keep a stale one', async (context) => {
  const { ok, dir, env } = await fixture(context, { alpha: { plan: 'a', tasks: ['A'] } });
  await refreshWaitGraph({ repoRoot: dir('alpha'), env });
  const tokens = new Map([['alpha', await observeChartWaitToken({ repoRoot: dir('alpha') })]]);
  assert.deepEqual((await refreshWaitGraph({ repoRoot: dir('alpha'), env, tokens })).report, { written: false });
  ok('alpha', ['todo', 'start', '--plan', 'a', '--task', 'A']);
  const live = await observeChartWaitToken({ repoRoot: dir('alpha') });
  const stale = new Map([['alpha', 'not-the-slice-token']]);
  assert.equal((await refreshWaitGraph({ repoRoot: dir('alpha'), env, tokens: stale })).charts.alpha.token, live);
});

test('scale: ~200 charts keep one small index and a single write updates it in bounded time', async (context) => {
  const root = await mkdtemp(path.join(tmpdir(), 'lattice-waits-scale-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const charts = {};
  for (let c = 0; c < 200; c += 1) {
    const tasks = {};
    const edges = [];
    for (let t = 0; t < 12; t += 1) {
      tasks['p/T' + t] = { status: t === 0 ? 'in-progress' : 'pending', phase_id: 'ph', lane: 'bot', title: 'T' + t, blocked_reason: null };
      if (t > 0) edges.push({ from: 'task:c' + c + '/p/T' + (t - 1), to: 'task:c' + c + '/p/T' + t, kind: 'hard_dependency', reason: null, recorded_at: null, actor: null });
    }
    charts['c' + c] = { token: 'tok' + c, updated_at: '2026-12-13T00:00:00.000Z', tasks, phases: {}, in_chart_edges: edges,
      cross_chart_waits: c === 0 ? [] : [{ task_ref: 'task:c' + c + '/p/T1', to_project: 'c' + (c - 1), to_plan: 'p', to_task: 'T5', reason: 'r', recorded_at: null, actor: null }],
      schedule_waits: [] };
  }
  const began = process.hrtime.bigint();
  const alerts = computeWaitAlerts(charts);
  const waiting = projectWaiting(charts, alerts);
  const ms = Number(process.hrtime.bigint() - began) / 1e6;
  assert.equal(alerts.deadlocks.length, 0);
  assert.equal(waiting.length, 200 * 11);
  const bytes = Buffer.byteLength(JSON.stringify({ charts }));
  console.log('wait-graph scale: 200 charts x 12 tasks, index ' + (bytes / 1024).toFixed(0) + ' KiB, global recompute+projection ' + ms.toFixed(0) + ' ms');
  assert.ok(ms < 5000);
  // one write: a real chart's slice swaps into the 200-chart index and the global part is recomputed under the leaf lock
  const real = await fixture(context, { real: { plan: 'p', tasks: ['T0', 'T1'], deps: [['T0', 'T1']] } });
  const { indexPath } = resolveWaitGraphPaths({ repoRoot: real.dir('real'), env: real.env });
  await writeFile(indexPath, JSON.stringify({ schema: 'lattice.wait_graph.v1', updated_at: '2026-12-13T00:00:00.000Z', charts,
    deadlocks: [], broken_waits: [], unread_charts: [] }));
  const store = await readTodoStoreReadOnly({ repoRoot: real.dir('real') });
  const slice = buildChartSlice(store, { token: await observeChartWaitToken({ repoRoot: real.dir('real') }) });
  const swapBegan = process.hrtime.bigint();
  const swapped = await swapWaitGraphChartSlice({ repoRoot: real.dir('real'), env: real.env, projectId: 'real', slice, recomputeGlobal: makeRecompute() });
  const swapMs = Number(process.hrtime.bigint() - swapBegan) / 1e6;
  assert.deepEqual(swapped.installed, ['real']);
  const grown = await stat(indexPath);
  console.log('wait-graph scale: single-write swap into the 201-chart index ' + swapMs.toFixed(0) + ' ms, index file ' + (grown.size / 1024).toFixed(0) + ' KiB');
  assert.ok(swapMs < 5000);
});
