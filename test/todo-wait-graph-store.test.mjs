// w2-store: wait graph index persistence (docs/architecture/dfd-wait-graph.md §1, §3).
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { withStoreLock } from '../src/store-lock.mjs';
import {
  chartWaitTokenOf, listChartsUnderRoot, observeChartWaitToken, readTodoStoreDisplaySource, readWaitGraphIndex, replaceWaitGraphSlices, resolveWaitGraphPaths,
  swapWaitGraphChartSlice,
} from '../src/todo-store.mjs';

const CLI = path.resolve(import.meta.dirname, '../bin/lattice.mjs');
const recomputeGlobal = (charts) => ({ deadlocks: [{ id: 'count-' + Object.keys(charts).length }], broken_waits: [], unread_charts: [] });

function cli(cwd, args) {
  const result = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1',
    LATTICE_DASHBOARD_AUTOSTART: '0', LATTICE_RUNTIME_ERROR_REPORTING: '0', LATTICE_TODO_ACTOR_HOST: 'fixture',
    LATTICE_TODO_ACTOR_SESSION: 'fixture', LATTICE_TODO_ACTOR_AGENT: 'bot-a' } });
  assert.equal(result.status, 0, args.join(' ') + '\n' + result.stderr + result.stdout);
}

async function fixture(context, chartIds = ['alpha']) {
  const root = await mkdtemp(path.join(tmpdir(), 'lattice-wgs-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  for (const id of chartIds) {
    const dir = path.join(root, id);
    await mkdir(dir);
    execFileSync('git', ['init', '--quiet'], { cwd: dir, stdio: 'pipe' });
    await writeFile(path.join(dir, 'plan.json'), JSON.stringify({ schema: 'lattice.plan_create_input.v5', plan_key: 'a',
      phases: [{ phase_id: 'p', title: 'phase' }], hard_dependencies: [],
      tasks: [{ task_id: 'T', title: 'T', phase_id: 'p', lane: 'bot-a', kind: 'task', design_memo: 'NO_PLAN' }] }));
    cli(dir, ['plan', 'create', '--input', 'plan.json']);
  }
  return { root, env: { LATTICE_CHARTS_ROOT: root }, dir: (id) => path.join(root, id) };
}

test('paths: LATTICE_CHARTS_ROOT picks the shared file, standalone falls back under the chart', () => {
  const shared = resolveWaitGraphPaths({ repoRoot: '/r', env: { LATTICE_CHARTS_ROOT: '/charts' } });
  assert.deepEqual(shared, { indexPath: path.resolve('/charts/.lattice-wait-graph.json'),
    lockPath: path.resolve('/charts/.lattice-wait-graph.lock'), chartsRoot: path.resolve('/charts') });
  const alone = resolveWaitGraphPaths({ repoRoot: '/r', env: {} });
  assert.deepEqual([alone.indexPath, alone.chartsRoot], [path.resolve('/r/.lattice/generated/wait-graph.json'), null]);
});

test('read: absent and corrupt answer a status, never throw', async (context) => {
  const { root, env } = await fixture(context, []);
  assert.deepEqual(await readWaitGraphIndex({ repoRoot: root, env }), { status: 'absent', index: null });
  const { indexPath } = resolveWaitGraphPaths({ repoRoot: root, env });
  await writeFile(indexPath, '{not json');
  assert.deepEqual(await readWaitGraphIndex({ repoRoot: root, env }), { status: 'corrupt', index: null, error: 'json_invalid' });
  await writeFile(indexPath, JSON.stringify({ schema: 'other', charts: {} }));
  assert.equal((await readWaitGraphIndex({ repoRoot: root, env })).error, 'schema_invalid');
});

test('token: an already-read display source gives the token observeChartWaitToken gives', async (context) => {
  const { dir } = await fixture(context);
  const source = await readTodoStoreDisplaySource({ repoRoot: dir('alpha') });
  assert.equal(chartWaitTokenOf(source), await observeChartWaitToken({ repoRoot: dir('alpha') }));
});

test('swap: a matching token is installed, the global part recomputed, and a corrupt index is replaced atomically', async (context) => {
  const { root, env, dir } = await fixture(context);
  const { indexPath } = resolveWaitGraphPaths({ repoRoot: root, env });
  await writeFile(indexPath, 'garbage');
  const slice = { token: await observeChartWaitToken({ repoRoot: dir('alpha') }), tasks: {} };
  assert.deepEqual(await swapWaitGraphChartSlice({ repoRoot: dir('alpha'), env, projectId: 'alpha', slice, recomputeGlobal }),
    { written: true, installed: ['alpha'], dropped: [], removed: [] });
  const read = await readWaitGraphIndex({ repoRoot: root, env });
  assert.equal(read.status, 'ok');
  assert.deepEqual([read.index.charts.alpha, read.index.deadlocks], [slice, [{ id: 'count-1' }]]);
});

test('standalone: with no charts root the chart keeps its own index under .lattice/generated', async (context) => {
  const { dir } = await fixture(context);
  const slice = { token: await observeChartWaitToken({ repoRoot: dir('alpha') }) };
  await swapWaitGraphChartSlice({ repoRoot: dir('alpha'), env: {}, projectId: 'alpha', slice, recomputeGlobal });
  assert.deepEqual((await readWaitGraphIndex({ repoRoot: dir('alpha'), env: {} })).index.charts, { alpha: slice });
  assert.match(await readFile(path.join(dir('alpha'), '.lattice', 'generated', 'wait-graph.json'), 'utf8'), /lattice\.wait_graph\.v1/u);
});

test('R3: an older slice never overwrites; a changed chart drops it, the newer slice installs', async (context) => {
  const { root, env, dir } = await fixture(context);
  const old = { token: await observeChartWaitToken({ repoRoot: dir('alpha') }), tasks: { old: true } };
  cli(dir('alpha'), ['todo', 'start', '--plan', 'a', '--task', 'T']);
  const fresh = { token: await observeChartWaitToken({ repoRoot: dir('alpha') }), tasks: { fresh: true } };
  assert.notEqual(old.token, fresh.token);
  assert.deepEqual(await swapWaitGraphChartSlice({ repoRoot: dir('alpha'), env, projectId: 'alpha', slice: old, recomputeGlobal }),
    { written: false, installed: [], dropped: ['alpha'], removed: [] });
  assert.equal((await readWaitGraphIndex({ repoRoot: root, env })).status, 'absent');
  assert.equal((await swapWaitGraphChartSlice({ repoRoot: dir('alpha'), env, projectId: 'alpha', slice: fresh, recomputeGlobal })).written, true);
  assert.deepEqual(await swapWaitGraphChartSlice({ repoRoot: dir('alpha'), env, projectId: 'alpha', slice: old, recomputeGlobal }),
    { written: false, installed: [], dropped: ['alpha'], removed: [] });
  assert.deepEqual((await readWaitGraphIndex({ repoRoot: root, env })).index.charts.alpha, fresh);
});

test('batch: deleted charts are pruned and an unreadable chart drops its slice', async (context) => {
  const { root, env, dir } = await fixture(context, ['alpha', 'beta']);
  const slice = async (id) => ({ token: await observeChartWaitToken({ repoRoot: dir(id) }) });
  await replaceWaitGraphSlices({ repoRoot: root, env, updates: { alpha: await slice('alpha'), beta: await slice('beta') }, recomputeGlobal });
  await rm(dir('beta'), { recursive: true, force: true });
  const result = await replaceWaitGraphSlices({ repoRoot: root, env, updates: new Map([['gone', { token: 'x' }]]),
    removedProjectIds: ['beta', 'never-there'], recomputeGlobal });
  assert.deepEqual(result, { written: true, installed: [], dropped: ['gone'], removed: ['beta'] });
  assert.deepEqual(Object.keys((await readWaitGraphIndex({ repoRoot: root, env })).index.charts), ['alpha']);
});

test('lock busy: the swap is skipped without error and nothing is written', async (context) => {
  const { root, env, dir } = await fixture(context);
  const { lockPath, indexPath } = resolveWaitGraphPaths({ repoRoot: root, env });
  const slice = { token: await observeChartWaitToken({ repoRoot: dir('alpha') }) };
  // the lock refuses our own re-entry at once: the same busy answer another process would give after waitMs
  const skipped = await withStoreLock({ lockPath }, () => swapWaitGraphChartSlice({
    repoRoot: dir('alpha'), env, projectId: 'alpha', slice, recomputeGlobal, waitMs: 20 }));
  assert.deepEqual(skipped, { skipped: 'lock_busy' });
  assert.equal((await readWaitGraphIndex({ repoRoot: root, env })).status, 'absent');
  assert.equal((await swapWaitGraphChartSlice({ repoRoot: dir('alpha'), env, projectId: 'alpha', slice, recomputeGlobal })).written, true);
  assert.match(await readFile(indexPath, 'utf8'), /lattice\.wait_graph\.v1/u);
});

test('listChartsUnderRoot: charts with a Store manifest, sorted; no root or missing root is a finding or empty', async (context) => {
  const { root, dir } = await fixture(context, ['beta', 'alpha']);
  await mkdir(path.join(root, 'plain'));
  assert.deepEqual(await listChartsUnderRoot({ chartsRoot: root }), { charts: [
    { project_id: 'alpha', repoRoot: dir('alpha') }, { project_id: 'beta', repoRoot: dir('beta') }], findings: [] });
  assert.deepEqual((await listChartsUnderRoot({ chartsRoot: null })).findings, [{ project_id: null, reason: 'charts_root_unset' }]);
  assert.deepEqual(await listChartsUnderRoot({ chartsRoot: path.join(root, 'missing') }), { charts: [], findings: [] });
});
