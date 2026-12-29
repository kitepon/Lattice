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

const refusedWith = (result, code, label) => {
  assert.notEqual(result.status, 0, label);
  assert.match(result.stderr, new RegExp(`"code":"${code}"`, 'u'), label);
};
const FUTURE = '2099-01-01T00:00:00+09:00';
const PAST = '2000-01-01T00:00:00+09:00';
const stored = (history) => history.tasks.map(({ plan_key: key, title, stored: where }) => [key, title, where]);

test('offload flags: each wrong form says the next call and changes nothing', async (context) => {
  const { run } = await charts(context);
  for (const [args, pattern] of [
    [['remove', '--plan', 'done'], /either --digest/u],
    [['remove', '--plan', 'done', '--delete'], /either --digest/u],
    [['remove', '--plan', 'done', '--digest', `sha256:${'a'.repeat(64)}`, '--before', PAST], /either --digest/u],
    [['remove', '--plan', 'done', '--digest', 'abc'], /sha256:<64 hex>/u],
    [['remove', '--plan', 'done', '--delete', '--before', '2026-01-01'], /ISO 8601/u],
    [['list', '--before', 'yesterday'], /ISO 8601/u],
  ]) {
    const result = run('alpha', 'todo', 'archive', ...args);
    refusedWith(result, 'INPUT_INVALID', args.join(' '));
    assert.match(result.stderr, pattern, args.join(' '));
  }
  refusedWith(run('alpha', 'todo', 'archive', 'export', '--plan', 'done'), 'INVALID_ARGUMENTS', 'export without --to');
});

/** alpha/done finished with a note (so archived) and beta/b already waiting on it. */
async function archived(context) {
  const fixture = await charts(context);
  fixture.ok('alpha', 'todo', 'note', '--plan', 'done', '--message', 'kept note');
  fixture.finish('done');
  fixture.ok('beta', 'todo', 'connect', 'condition', 'add', '--plan', 'b', '--task', 'T', '--to', 'task:alpha/done/T', '--reason', 'uses it');
  await fixture.create('beta', 'late');
  return fixture;
}
const READERS = [['show', 'alpha', 'todo', 'show', '--plan', 'done', '--task', 'T', '--json'],
  ['plan show', 'alpha', 'plan', 'show', 'done', '--json'],
  ['note list', 'alpha', 'todo', 'note', 'list', '--plan', 'done', '--json'],
  ['verify --plan', 'alpha', 'todo', 'verify', '--plan', 'done', '--json'],
  ['new 接続', 'beta', 'todo', 'connect', 'condition', 'add', '--plan', 'late', '--task', 'T', '--to', 'task:alpha/done/T', '--reason', 'r']];
const waitsOf = (ok) => ok('beta', 'todo', 'show', '--plan', 'b', '--task', 'T', '--json').prerequisites.connections
  .map(({ state, state_reason: why }) => [state, why]);

test('a plan stored elsewhere: every reader says where it is, and restore brings the same answers back', async (context) => {
  const { root, run, ok } = await archived(context);
  const read = () => [ok('alpha', 'todo', 'show', '--plan', 'done', '--task', 'T', '--json'),
    ok('alpha', 'todo', 'note', 'list', '--plan', 'done', '--json'), ok('alpha', 'todo', 'display', 'history', '--json').tasks];
  const before = read();
  const listed = ok('alpha', 'todo', 'archive', 'list', '--json');
  assert.deepEqual([listed.schema, listed.plans.map(({ plan_key: key }) => key)], ['lattice.todo_archive_list_result.v1', ['done']]);
  const kept = path.join(root, 'kept');
  const exported = ok('alpha', 'todo', 'archive', 'export', '--plan', 'done', '--to', kept);
  refusedWith(run('alpha', 'todo', 'archive', 'export', '--plan', 'done', '--to', kept), 'ARCHIVE_EXPORT_TARGET_NOT_EMPTY', 'export twice');
  assert.equal(ok('alpha', 'todo', 'archive', 'remove', '--plan', 'done', '--digest', `sha256:${'0'.repeat(64)}`).outcome, 'changed');
  const removed = ok('alpha', 'todo', 'archive', 'remove', '--plan', 'done', '--digest', exported.digest, '--json');
  assert.deepEqual([removed.schema, removed.project_id, removed.outcome], ['lattice.todo_archive_remove_result.v1', 'alpha', 'removed']);
  assert.equal(ok('alpha', 'todo', 'archive', 'remove', '--plan', 'done', '--digest', exported.digest).outcome, 'gone');

  for (const [label, chart, ...args] of READERS) refusedWith(run(chart, ...args), 'PLAN_STORED_ELSEWHERE', label);
  refusedWith(run('alpha', 'todo', 'archive', 'export', '--plan', 'done', '--to', path.join(root, 'again')), 'PLAN_STORED_ELSEWHERE', 'export');
  assert.deepEqual(stored(ok('alpha', 'todo', 'display', 'history', '--json')), [['done', 'title of done', 'elsewhere']]);
  assert.equal(ok('alpha', 'todo', 'verify', '--archive', '--json').archived_not_here, 1);
  assert.equal(ok('alpha', 'todo', 'verify', '--json').archived_unchecked, 1);
  assert.deepEqual(waitsOf(ok), [['settled', 'target_done']], 'an existing 接続 is answered from the index');

  refusedWith(run('alpha', 'todo', 'archive', 'restore', '--plan', 'done', '--from', path.join(root, 'nothing')), 'ARCHIVE_RESTORE_MISMATCH', 'restore');
  assert.equal(ok('alpha', 'todo', 'archive', 'restore', '--plan', 'done', '--from', kept).outcome, 'restored');
  assert.equal(ok('alpha', 'todo', 'archive', 'restore', '--plan', 'done', '--from', kept).outcome, 'present');
  assert.deepEqual(read(), before);
});

test('a deleted plan: readers say so, and it cannot come back', async (context) => {
  const { root, run, ok } = await archived(context);
  assert.equal(ok('alpha', 'todo', 'archive', 'remove', '--plan', 'done', '--delete', '--before', PAST).outcome, 'changed');
  assert.equal(ok('alpha', 'todo', 'archive', 'remove', '--plan', 'done', '--delete', '--before', FUTURE).outcome, 'removed');
  for (const [label, chart, ...args] of READERS) refusedWith(run(chart, ...args), 'PLAN_DELETED', label);
  assert.deepEqual(stored(ok('alpha', 'todo', 'display', 'history', '--json')), [['done', 'title of done', 'deleted']]);
  assert.equal(ok('alpha', 'todo', 'verify', '--archive', '--json').archived_not_here, 1);
  refusedWith(run('alpha', 'todo', 'archive', 'restore', '--plan', 'done', '--from', root), 'PLAN_DELETED', 'restore deleted');
});

test('offload refusals for a plan that is not archived, and --commit-store leaves a clean tree', async (context) => {
  const { root, run, ok } = await archived(context);
  refusedWith(run('alpha', 'todo', 'archive', 'export', '--plan', 'open', '--to', path.join(root, 'x')), 'PLAN_NOT_ARCHIVED', 'working plan');
  refusedWith(run('alpha', 'todo', 'archive', 'remove', '--plan', 'nope', '--delete', '--before', FUTURE), 'PLAN_NOT_FOUND', 'unknown plan');
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args],
    { cwd: path.join(root, 'alpha'), encoding: 'utf8', stdio: 'pipe' });
  git('config', 'user.name', 't');
  git('config', 'user.email', 't@example.com');
  git('add', '-A'); git('commit', '-q', '-m', 'store');
  assert.equal(ok('alpha', 'todo', 'archive', 'list').plans[0].in_git, true);
  const kept = path.join(root, 'kept');
  const { digest } = ok('alpha', 'todo', 'archive', 'export', '--plan', 'done', '--to', kept);
  ok('alpha', 'todo', 'archive', 'remove', '--plan', 'done', '--digest', digest, '--commit-store');
  assert.equal(git('status', '--porcelain'), '');
  ok('alpha', 'todo', 'archive', 'restore', '--plan', 'done', '--from', kept, '--commit-store');
  assert.equal(git('status', '--porcelain'), '');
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
