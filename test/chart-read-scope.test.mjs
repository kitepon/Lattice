// a7: a call about one chart reads that chart and the charts linked to it, never every chart of the root
// (docs/architecture/dfd-charts-read.md "Cost bound"). A bystander chart made unreadable stands in for "not opened".
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { readWaitGraphIndex } from '../src/todo-wait-graph-store.mjs';

const CLI = path.resolve(import.meta.dirname, '../bin/lattice.mjs');

function run(cwd, args, env) {
  return spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1', LATTICE_DASHBOARD_AUTOSTART: '0', LATTICE_RUNTIME_ERROR_REPORTING: '0',
      LATTICE_TODO_ACTOR_HOST: 'fixture', LATTICE_TODO_ACTOR_SESSION: 'fixture', LATTICE_TODO_ACTOR_AGENT: 'bot-a', ...env } });
}

async function fixture(context) {
  const root = await mkdtemp(path.join(tmpdir(), 'lattice-read-scope-'));
  const env = { LATTICE_CHARTS_ROOT: root };
  context.after(async () => { await chmod(path.join(root, 'gamma', '.lattice', 'todo', 'manifest.json'), 0o644).catch(() => {}); await rm(root, { recursive: true, force: true }); });
  const ok = (chart, args) => {
    const result = run(path.join(root, chart), args, env);
    assert.equal(result.status, 0, chart + ': ' + args.join(' ') + '\n' + result.stderr + '\n' + result.stdout);
    return JSON.parse(result.stdout);
  };
  for (const [chart, plan, tasks] of [['alpha', 'a', ['P']], ['beta', 'b', ['Y']], ['gamma', 'g', ['Z']]]) {
    const dir = path.join(root, chart);
    await mkdir(dir);
    execFileSync('git', ['init', '--quiet'], { cwd: dir, stdio: 'pipe' });
    await writeFile(path.join(dir, 'plan.json'), JSON.stringify({
      schema: 'lattice.plan_create_input.v5', plan_key: plan, phases: [{ phase_id: 'p', title: 'phase' }],
      tasks: tasks.map((id) => ({ task_id: id, title: id, phase_id: 'p', lane: 'bot-c', kind: 'task', design_memo: 'NO_PLAN' })),
      hard_dependencies: [],
    }));
    ok(chart, ['plan', 'create', '--input', 'plan.json']);
  }
  ok('beta', ['todo', 'connect', 'condition', 'add', '--plan', 'b', '--task', 'Y', '--to', 'task:alpha/a/P', '--reason', 'alpha first']);
  return { root, env, ok };
}

test('K2/K3 for one chart read only its linked charts; tokens equal the whole-root answer', async (context) => {
  const { root, env, ok } = await fixture(context);
  const list = ok('alpha', ['charts', 'list', '--json']);
  const token = (id) => list.charts.find(({ project_id: chart }) => chart === id).source;
  const index = (await readWaitGraphIndex({ repoRoot: root, env })).index;
  assert.deepEqual(index.charts.beta.link_targets, ['alpha']);
  assert.deepEqual(index.charts.alpha.link_targets, []);

  await chmod(path.join(root, 'gamma', '.lattice', 'todo', 'manifest.json'), 0o000); // a bystander that any whole-root scan would trip over
  const sources = ok('alpha', ['charts', 'source', '--project', 'alpha', '--project', 'beta', '--json']);
  assert.deepEqual(sources.charts, { alpha: token('alpha'), beta: token('beta') });
  assert.equal((await readWaitGraphIndex({ repoRoot: root, env })).index.charts.gamma !== undefined, true, 'a whole-root refresh would have dropped gamma');
  const open = ok('alpha', ['todo', 'display', 'read', '--json', '--open']);
  assert.deepEqual(open.waiters.map(({ task_id: id, waiters }) => [id, waiters.map(({ project_id: project }) => project)]), [['P', ['beta']]]);
  assert.deepEqual(open.waiters_unread, [], 'gamma was never read');
});

test('a chart the index does not know yet is read directly and enters the index', async (context) => {
  const { root, env, ok } = await fixture(context);
  ok('alpha', ['charts', 'list', '--json']);
  const { index } = await readWaitGraphIndex({ repoRoot: root, env });
  delete index.charts.beta;
  await writeFile(path.join(root, '.lattice-wait-graph.json'), JSON.stringify(index));
  const open = ok('alpha', ['todo', 'display', 'read', '--json', '--open']);
  assert.deepEqual(open.waiters.map(({ task_id: id }) => id), ['P'], 'the unknown chart still shows its waiter');
  ok('alpha', ['charts', 'source', '--project', 'alpha', '--json']);
  assert.deepEqual((await readWaitGraphIndex({ repoRoot: root, env })).index.charts.beta?.link_targets, ['alpha']);
});
