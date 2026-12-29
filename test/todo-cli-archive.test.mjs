// The commands over an archived plan (docs/architecture/dfd-store-archive.md "Who reads it").
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closedDisplayHistory } from '../src/todo-store-view.mjs';

const CLI = path.resolve(import.meta.dirname, '../bin/lattice.mjs');

/** alpha: plans done (finished, audited), later and open. beta: plan b, whose R waits on alpha/done/T. */
async function charts(context) {
  const root = await mkdtemp(path.join(tmpdir(), 'lattice-archive-cli-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const run = (chart, ...args) => spawnSync(process.execPath, [CLI, ...args], { cwd: path.join(root, chart), encoding: 'utf8',
    env: { ...process.env, LATTICE_CHARTS_ROOT: root, NO_COLOR: '1', LATTICE_DASHBOARD_AUTOSTART: '0', LATTICE_RUNTIME_ERROR_REPORTING: '0',
      LATTICE_TODO_ACTOR_HOST: 'fixture', LATTICE_TODO_ACTOR_SESSION: 'fixture', LATTICE_TODO_ACTOR_AGENT: 'bot-a' } });
  const ok = (chart, ...args) => {
    const result = run(chart, ...args);
    assert.equal(result.status, 0, `${chart}: ${args.join(' ')}\n${result.stderr}\n${result.stdout}`);
    return JSON.parse(result.stdout);
  };
  const create = async (chart, planKey) => {
    const dir = path.join(root, chart);
    await mkdir(dir, { recursive: true });
    execFileSync('git', ['init', '--quiet'], { cwd: dir, stdio: 'pipe' });
    await writeFile(path.join(dir, `${planKey}.json`), JSON.stringify({
      schema: 'lattice.plan_create_input.v5', plan_key: planKey, phases: [{ phase_id: 'p', title: 'phase' }],
      tasks: [{ task_id: 'T', title: `title of ${planKey}`, phase_id: 'p', lane: 'bot-c', kind: 'task', design_memo: 'NO_PLAN' }],
      hard_dependencies: [],
    }));
    ok(chart, 'plan', 'create', '--input', `${planKey}.json`);
  };
  const finish = (planKey) => {
    ok('alpha', 'todo', 'start', '--plan', planKey, '--task', 'T');
    ok('alpha', 'todo', 'done', '--plan', planKey, '--task', 'T', '--message', 'merged');
    return ok('alpha', 'todo', 'phase', 'close-unaudited', '--plan', planKey, '--phase', 'p', '--reason', 'no audit needed');
  };
  for (const planKey of ['done', 'later', 'open']) await create('alpha', planKey);
  await create('beta', 'b');
  return { root, run, ok, create, finish };
}

test('a plan in both the index and the working store is listed once by history', () => {
  const store = { members: [{ plan: { plan_key: 'x', tasks: [{ task_id: 'T' }] }, tasks: [{ task_id: 'T', status: 'done' }] }] };
  const trees = [{ tree_id: 'x/T', finished: 1, total: 1, tasks: [{ plan_key: 'x', task_id: 'T' }] }];
  const archivedRows = [{ tree_id: 'x/T', plan_key: 'x', task_id: 'T', finished_at: null }];
  const page = closedDisplayHistory({ store, trees, archivedRows }, { limit: 10 });
  assert.deepEqual([page.closed, page.tasks.length], [{ trees: 1, tasks: 1 }, 1]);
});

const keys = (status) => status.member_heads.map(({ plan_key: key }) => key).sort();

test('the command that finishes a plan archives it; show, lists, connections and writes answer from the archive', async (context) => {
  const { run, ok, finish } = await charts(context);
  const before = ok('alpha', 'todo', 'display', 'read', '--json', '--open').closed;
  assert.deepEqual(before, { trees: 0, tasks: 0 });
  finish('done');

  assert.deepEqual(keys(ok('alpha', 'todo', 'status', '--json')), ['later', 'open']);
  const shown = ok('alpha', 'todo', 'show', '--plan', 'done', '--task', 'T', '--json');
  assert.deepEqual([shown.archived, shown.state.status, shown.task.title], [true, 'done', 'title of done']);
  assert.equal(ok('alpha', 'todo', 'note', 'list', '--plan', 'done', '--json').archived !== undefined, true);
  assert.equal(ok('alpha', 'plan', 'show', 'done', '--json').archived, true);
  const open = ok('alpha', 'todo', 'display', 'read', '--json', '--open');
  assert.deepEqual([open.closed, open.archive.state, open.archive.closed], [{ trees: 1, tasks: 1 }, 'read', { trees: 1, tasks: 1 }]);
  const history = ok('alpha', 'todo', 'display', 'history', '--json');
  assert.deepEqual([history.closed, history.tasks.map(({ plan_key: key, title, lane, archived }) => [key, title, lane, archived])],
    [{ trees: 1, tasks: 1 }, [['done', 'title of done', 'bot-c', true]]]);
  assert.equal(ok('alpha', 'todo', 'verify', '--json').archived_unchecked, 1);
  const verified = ok('alpha', 'todo', 'verify', '--archive', '--json');
  assert.deepEqual(verified.verified_members.filter(({ archived }) => archived).map(({ plan_key: key }) => key), ['done']);

  // A 接続 to an archived task settles like one to a task still on the chart, in both directions.
  ok('beta', 'todo', 'connect', 'condition', 'add', '--plan', 'b', '--task', 'T', '--to', 'task:alpha/done/T', '--reason', 'uses it');
  const waits = ok('beta', 'todo', 'show', '--plan', 'b', '--task', 'T', '--json').prerequisites.connections;
  assert.deepEqual(waits.map(({ state, state_reason: why }) => [state, why]), [['settled', 'target_done']]);
  assert.deepEqual(ok('beta', 'todo', 'status', '--json').next_ready.map(({ task_id: id }) => id), ['T']);
  const waiters = ok('alpha', 'todo', 'waiters', '--json').tasks;
  assert.deepEqual(waiters.map(({ plan_key: key, waiters: list }) => [key, list.map(({ state }) => state)]), [['done', ['settled']]]);

  for (const args of [['reopen', '--plan', 'done', '--task', 'T', '--reason', 'defect'], ['note', '--plan', 'done', '--message', 'late'],
    ['connect', 'condition', 'add', '--plan', 'done', '--task', 'T', '--to', 'task:beta/b/T', '--reason', 'late']]) {
    const refused = run('alpha', 'todo', ...args);
    assert.notEqual(refused.status, 0, args.join(' '));
    assert.match(refused.stderr, /PLAN_ARCHIVED/u, args.join(' '));
  }
});

test('a store commit leaves the move to todo archive --commit-store, which commits it', async (context) => {
  const { root, ok } = await charts(context);
  const git = (...args) => execFileSync('git', args, { cwd: path.join(root, 'alpha'), encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_NAME: 'f', GIT_AUTHOR_EMAIL: 'f@example.invalid', GIT_COMMITTER_NAME: 'f', GIT_COMMITTER_EMAIL: 'f@example.invalid' } });
  git('config', 'user.name', 'f');
  git('config', 'user.email', 'f@example.invalid');
  git('add', '.');
  git('commit', '--quiet', '-m', 'charts');
  assert.deepEqual(ok('alpha', 'todo', 'archive', '--json').archived, []);
  for (const args of [['start'], ['done', '--message', 'merged']]) {
    ok('alpha', 'todo', ...args, '--plan', 'done', '--task', 'T', '--commit-store');
  }
  ok('alpha', 'todo', 'phase', 'close-unaudited', '--plan', 'done', '--phase', 'p', '--reason', 'no audit needed', '--commit-store');
  assert.deepEqual(keys(ok('alpha', 'todo', 'status', '--json')), ['done', 'later', 'open']);
  const moved = ok('alpha', 'todo', 'archive', '--json', '--commit-store');
  assert.deepEqual(moved.operation_result.archived, ['done']);
  assert.equal(git('status', '--porcelain', '--', '.lattice/todo').trim(), '');
  assert.match(git('ls-files', '.lattice/todo/archive'), /archive\/plans\/done\//u);
});
