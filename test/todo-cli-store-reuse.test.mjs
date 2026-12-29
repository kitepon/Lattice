// dfd-store-read-perf.md Part 2: one CLI write reads the chart once before the append and once after it.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fsPromises, { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const CLI = path.resolve(import.meta.dirname, '..', 'bin', 'lattice.mjs');
const ACTOR = { LATTICE_DASHBOARD_AUTOSTART: '0', LATTICE_TODO_ACTOR_HOST: 'h1',
  LATTICE_TODO_ACTOR_SESSION: 's1', LATTICE_TODO_ACTOR_AGENT: 'bot-test' };

// Every Store pass reads manifest.json once; count those reads and name who asked.
const reads = [];
const realReadFile = fsPromises.readFile;
fsPromises.readFile = function (file, ...rest) {
  // Only the written chart: the 接続 push and the waiter scan also read the other charts, by design.
  if (String(file).endsWith(path.join('chart', '.lattice', 'todo', 'manifest.json'))) reads.push(new Error().stack);
  return realReadFile.call(this, file, ...rest);
};
syncBuiltinESMExports();
const { runTodoCli } = await import('../src/todo-cli.mjs');
const { buildChartSlice } = await import('../src/todo-wait-graph.mjs');
const { readTodoStoreReadOnly } = await import('../src/todo-store.mjs');

test('a write reuses one pre-write and one post-write Store read, and reports the committed state', async (t) => {
  const charts = await mkdtemp(path.join(os.tmpdir(), 'lattice-store-reuse-'));
  t.after(() => rm(charts, { recursive: true, force: true }));
  const root = path.join(charts, 'chart');
  await mkdir(root);
  const env = { ...process.env, ...ACTOR, LATTICE_CHARTS_ROOT: charts };
  const cli = (...args) => spawnSync(process.execPath, [CLI, ...args], { cwd: root, env, encoding: 'utf8' });
  spawnSync('git', ['init', '-q'], { cwd: root });
  const task = (task_id, kind) => ({ task_id, purpose: 'Reach a verified state the next step can build on',
    title: task_id, kind, phase_id: 'ph1', design_memo: 'memo', lane: 'bot-test' });
  await writeFile(path.join(root, 'plan.json'), JSON.stringify({ plan_key: 'p1', phases: [{ phase_id: 'ph1', title: 'Phase 1' }],
    tasks: [task('a', 'task'), task('b', 'bug'), task('c', 'task')] }));
  const created = cli('plan', 'create', '--input', 'plan.json', '--json');
  assert.equal(created.status, 0, created.stderr);

  // c waits on a (notices, join/goal briefing); another chart waits on a through 接続 (waiters, wait graph).
  const setup = (cwd, ...args) => {
    const res = spawnSync(process.execPath, [CLI, ...args], { cwd, env, encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
  };
  setup(root, 'todo', 'predecessor', 'add', '--plan', 'p1', '--task', 'c', '--after', 'p1/a', '--reason', 'c uses a');
  const other = path.join(charts, 'other');
  await mkdir(other);
  spawnSync('git', ['init', '-q'], { cwd: other });
  await writeFile(path.join(other, 'plan.json'), JSON.stringify({ plan_key: 'q', phases: [{ phase_id: 'ph1', title: 'Phase 1' }], tasks: [task('w', 'task')] }));
  setup(other, 'plan', 'create', '--input', 'plan.json', '--json');
  setup(other, 'todo', 'connect', 'condition', 'add', '--plan', 'q', '--task', 'w', '--to', 'task:chart/p1/a', '--reason', 'w uses a');

  const todo = async (...argv) => {
    reads.length = 0;
    let out = '';
    let err = '';
    const code = await runTodoCli({ argv, cwd: root, env,
      stdout: { write(v) { out += v; return true; } }, stderr: { write(v) { err += v; return true; } } });
    assert.equal(code, 0, err);
    // Reads the CLI asked for: not the Store's locked read inside an append, and not another chart's view reading this one
    // as an external predecessor (the 接続 push).
    const own = reads.filter((stack) => !/todo-store-(write|revision|import|init)\.mjs|appendTodoEvent|readTodoStoreLocked|readTodoStoreDisplaySource|todo-external\.mjs/u.test(stack));
    return { result: JSON.parse(out), count: own.length, callers: own.map((s) => s.split('\n').filter((l) => l.includes('/src/todo-cli')).join(' | ')) };
  };
  // The slice this write published must be what a fresh read of the committed chart builds.
  const assertSliceCurrent = async () => {
    const { token: _token, updated_at: _at, ...published } = JSON.parse(await realReadFile(path.join(charts, '.lattice-wait-graph.json'), 'utf8')).charts.chart;
    const { token: _t, updated_at: _u, ...fresh } = buildChartSlice(await readTodoStoreReadOnly({ repoRoot: root }), {});
    assert.deepEqual(published, fresh);
    return published;
  };
  const run = async (argv, max) => {
    const r = await todo(...argv);
    t.diagnostic(`${argv[0]} ${argv[4]}: ${r.count} reads`);
    assert.ok(r.count <= max, `${argv[0]}: ${r.count} reads\n${r.callers.join('\n')}`);
    return r.result;
  };
  const on = (id) => ['--plan', 'p1', '--task', id];

  // start / bug done: one pre-write, the mutation's post-write read, the notices' post-write read.
  const started = await run(['start', ...on('a')], 3);
  assert.equal(started.status, 'in-progress');
  assert.ok(Array.isArray(started.notices));
  assert.equal((await assertSliceCurrent()).tasks['p1/a'].status, 'in-progress');
  await run(['retract', ...on('a'), '--reason', 'r'], 2);
  await run(['start', ...on('a')], 3);
  await run(['block', ...on('a'), '--reason', 'r'], 2);
  await run(['unblock', ...on('a')], 2);
  await run(['start', ...on('b')], 3);
  await todo('cause', ...on('b'), '--cause', 'the parser drops the last token');
  const bug = await run(['done', ...on('b'), '--message', '原因: x'], 3);
  assert.equal(bug.has_cause, true);
  const done = await run(['done', ...on('a'), '--message', 'ok'], 2);
  assert.equal(done.status, 'done');
  assert.ok(Array.isArray(done.waiters));
  assert.ok(done.notices.some(({ task_id: id }) => id === 'c'), JSON.stringify(done.notices));
  assert.deepEqual(done.waiters.map((w) => `${w.project_id}/${w.plan_key}/${w.task_id}`), ['other/q/w'], JSON.stringify(done.waiters));
  assert.equal((await assertSliceCurrent()).tasks['p1/a'].status, 'done');
  const goal = await run(['start', ...on('c')], 3);
  assert.ok(goal.goal_briefing, 'the join briefing reads the committed start');
  const retired = await run(['retire', ...on('c'), '--reason', 'r'], 2);
  assert.equal(retired.status, 'retired');
  await run(['reopen', ...on('a'), '--reason', 'again', '--override-reason', 'c is retired'], 2);
  await assertSliceCurrent();
  assert.equal(retired.status, 'retired');
});
