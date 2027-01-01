// An addressed chart holds one fixed empty first commit, so independence has a base (dfd-charts-read).

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

const CLI = path.resolve(import.meta.dirname, '../bin/lattice.mjs');
const FIRST = '2d6f1d2866b147de524522cf762b142a1309dbe1';
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
const head = (cwd) => spawnSync('git', ['rev-parse', '--verify', '--quiet', 'HEAD'], { cwd, encoding: 'utf8' }).stdout.trim();

async function workspace(context) {
  const base = await mkdtemp(path.join(tmpdir(), 'lattice-first-'));
  context.after(() => rm(base, { recursive: true, force: true }));
  const root = path.join(base, 'charts');
  const home = path.join(base, 'home');
  await mkdir(home);
  // A host without a git identity (none in HOME, none in the environment) that would sign every commit.
  await writeFile(path.join(home, '.gitconfig'), '[user]\n\tuseConfigOnly = true\n[commit]\n\tgpgSign = true\n');
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  const ok = (args, project = 'alpha', cwd = base) => {
    const result = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8', env: { ...inherited, HOME: home,
      XDG_CONFIG_HOME: home, NO_COLOR: '1', LATTICE_DASHBOARD_AUTOSTART: '0', LATTICE_RUNTIME_ERROR_REPORTING: '0',
      LATTICE_TODO_ACTOR_HOST: 'fixture', LATTICE_TODO_ACTOR_SESSION: 'fixture', LATTICE_TODO_ACTOR_AGENT: 'bot-a',
      LATTICE_CHARTS_ROOT: project === '' ? '' : root, LATTICE_PROJECT_ID: project } });
    assert.equal(result.status, 0, `${args.join(' ')}\n${result.stderr}\n${result.stdout}`);
    return JSON.parse(result.stdout);
  };
  await writeFile(path.join(base, 'plan.json'), JSON.stringify({
    schema: 'lattice.plan_create_input.v5', plan_key: 'dev', phases: [{ phase_id: 'p', title: 'phase' }],
    tasks: ['P', 'Q'].map((task_id) => ({ task_id, title: task_id, phase_id: 'p', kind: 'task', design_memo: 'NO_PLAN' })),
    hard_dependencies: [],
  }));
  return { base, root, ok };
}
const declare = (taskId, file) => ['todo', 'independence', 'witness', 'declare', '--plan', 'dev', '--task', taskId, '--owns', file];
const start = (taskId) => ['todo', 'start', '--plan', 'dev', '--task', taskId];

test('a new chart holds the fixed first commit; a chart without one gets it when it is judged, once', async (context) => {
  const { root, ok } = await workspace(context);
  const chart = path.join(root, 'alpha');
  ok(['plan', 'create', '--input', 'plan.json']);
  assert.equal(head(chart), FIRST);

  // A chart made before this: reading never writes it.
  git(chart, 'update-ref', '-d', 'HEAD');
  for (const args of [['todo', 'status', '--json'], ['todo', 'show', '--plan', 'dev', '--task', 'P', '--json'],
    ['todo', 'display', 'read', '--json'], ['charts', 'list', '--json']]) ok(args);
  assert.equal(head(chart), '');

  const declared = ok(declare('P', 'src/a.js'));
  assert.equal(declared.compiled, true, JSON.stringify(declared));
  assert.equal(head(chart), FIRST);
  ok(declare('Q', 'src/b.js'));
  assert.equal(ok(start('P')).advisory.coverage, 'verified');
  ok(start('Q'));
  assert.equal(git(chart, 'rev-list', '--count', 'HEAD'), '1');
});

test('a repository that is not an addressed chart stays unborn', async (context) => {
  const { base, ok } = await workspace(context);
  const plain = path.join(base, 'plain');
  git(base, 'init', '--quiet', plain);
  ok(['plan', 'create', '--input', path.join(base, 'plan.json')], '', plain);
  ok(declare('P', 'src/a.js'), '', plain);
  assert.equal(ok(start('P'), '', plain).advisory.coverage, 'declared_unobserved');
  assert.equal(head(plain), '');
});

test('a chart bound to a repository after its first commit syncs with depth 1, not diverged', async (context) => {
  const { base, root, ok } = await workspace(context);
  const chart = path.join(root, 'alpha');
  const upstream = path.join(base, 'upstream');
  git(base, 'init', '--quiet', '--initial-branch=main', upstream);
  const commit = async (message) => {
    await writeFile(path.join(upstream, 'a.txt'), message);
    git(upstream, 'add', 'a.txt');
    git(upstream, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '-m', message);
    return git(upstream, 'rev-parse', 'HEAD');
  };
  await commit('one');
  const tip = await commit('two');
  ok(['plan', 'create', '--input', 'plan.json']);
  ok(['chart', 'repo', 'bind', '--url', pathToFileURL(upstream).href, '--branch', 'main', '--json']);
  assert.equal(head(chart), FIRST);
  const synced = ok(['chart', 'repo', 'sync', '--json']);
  assert.deepEqual([synced.status, synced.tip, head(chart)], ['synced', tip, tip], JSON.stringify(synced));
  assert.equal(git(chart, 'rev-list', '--count', 'HEAD'), '1');
});
