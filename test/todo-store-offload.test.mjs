// store-offload-port-20261230: the Store half of the offload port (docs/architecture/dfd-store-offload.md "State table").
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmod, cp, lstat, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  archiveFinishedTodoTrees, assertTodoPlanNotArchived, compactTodoVersions, createTodoStoreWriter, exportTodoArchivedPlan, initializeTodoStore,
  listTodoArchivedPlans, readTodoArchiveIndex, readTodoArchiveSummary, readTodoArchivedPlan, removeTodoArchivedPlan,
  restoreTodoArchivedPlan, writeTodoChartMeta,
} from '../src/todo-store.mjs';
import { appendTodoNote, readTodoNoteEvents } from '../src/todo-note-store.mjs';
import { createdDirectoryParents } from '../src/todo-store-offload.mjs';
import { resetTodoStoreReadCache } from '../src/todo-store-read-cache.mjs';
import { appendTodoEvent } from './helpers/todo-authoring-store.mjs';
import { fixtureArgv } from './support/todo-add-fixture.mjs';

const CLI = path.resolve(import.meta.dirname, '../bin/lattice.mjs');
const ENV = { NO_COLOR: '1', LATTICE_DASHBOARD_AUTOSTART: '0', LATTICE_RUNTIME_ERROR_REPORTING: '0',
  LATTICE_TODO_ACTOR_HOST: 'fixture', LATTICE_TODO_ACTOR_SESSION: 'fixture', LATTICE_TODO_ACTOR_AGENT: 'bot-a' };

const NOW = '2026-07-18T00:00:00.000Z';
const LATER = '2026-09-01T00:00:00.000Z';
const FUTURE = '2099-01-01T00:00:00+09:00';
const PAST = '2000-01-01T00:00:00+09:00';
const ACTOR = Object.freeze({ host: 'host-1', session: 'session-1', agent: 'agent-1' });
const append = (root, planKey, event) => appendTodoEvent({ repoRoot: root,
  writer: createTodoStoreWriter({ caller: 'g5-authoring' }), planKey, now: NOW, event: { actor: ACTOR, recorded_at: NOW, ...event } });
const start = (root, planKey) => append(root, planKey, { kind: 'start', task_id: 'T1', payload: { override_reason: null } });
const finish = async (root, planKey) => {
  await start(root, planKey);
  await append(root, planKey, { kind: 'done', task_id: 'T1', payload: { done_mode: 'authored', imported: false, message: 'finished' } });
  await append(root, planKey, { kind: 'phase_close_unaudited', phase_id: 'terminal-audit', payload: { reason: 'test' } });
};
const exists = (file) => lstat(file).then(() => true, () => false);
const unit = (root, planKey = 'done') => path.join(root, '.lattice/todo/archive/plans', planKey);
const record = async (root, planKey = 'done') => JSON.parse(await readFile(path.join(unit(root, planKey), 'archive.json'), 'utf8'));

/** `done` (with a note) is finished and archived, `open` is not started. */
async function chart(context, { note = true } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'lattice-offload-'));
  const out = await mkdtemp(path.join(tmpdir(), 'lattice-offload-out-'));
  context.after(() => Promise.all([root, out].map((directory) => rm(directory, { recursive: true, force: true }))));
  execFileSync('git', ['init', '--quiet'], { cwd: root });
  const planKeys = ['done', 'open'];
  const plans = planKeys.map((planKey) => ({
    plan: { schema: 'lattice.todo_plan.v1', project_id: 'project-1', plan_key: planKey, plan_version: 'v1', predecessor_plan_digest: null,
      hard_dependencies: [], joins: [],
      tasks: [{ task_id: 'T1', title: `title of ${planKey}`, lane: 'main', narrative_ref: null, compile_binding: null }] },
    genesis: { actor: ACTOR, recorded_at: NOW },
  }));
  await initializeTodoStore({ repoRoot: root, writer: createTodoStoreWriter({ caller: 'g4-migration' }),
    projectId: 'project-1', repositories: [{ repo_id: 'self', path: '.' }], plans, now: NOW });
  if (note) {
    await appendTodoNote({ repoRoot: root, projectId: 'project-1', planKey: 'done', planVersion: 'v1', taskId: 'T1', actor: ACTOR,
      recordedAt: NOW, body: 'kept', supersedes: null, eligibleSupersedes: [] });
  }
  for (const planKey of planKeys.filter((key) => key !== 'open')) await finish(root, planKey);
  await archiveFinishedTodoTrees({ repoRoot: root, heldPlanKeys: async () => [], now: NOW });
  resetTodoStoreReadCache();
  return { root, kept: path.join(out, 'kept'), out };
}

/** `done` and `next`, which follows it, finished and archived as one group. */
async function linkedChart(context) {
  const root = await mkdtemp(path.join(tmpdir(), 'lattice-offload-linked-'));
  const out = await mkdtemp(path.join(tmpdir(), 'lattice-offload-out-'));
  context.after(() => Promise.all([root, out].map((directory) => rm(directory, { recursive: true, force: true }))));
  execFileSync('git', ['init', '--quiet'], { cwd: root });
  const run = (...args) => {
    const result = spawnSync(process.execPath, fixtureArgv(CLI, args), { cwd: root, encoding: 'utf8', env: { ...process.env, ...ENV } });
    assert.equal(result.status, 0, `${args.join(' ')}\n${result.stderr}\n${result.stdout}`);
  };
  for (const planKey of ['open', 'done', 'next']) {
    await writeFile(path.join(out, `${planKey}.json`), JSON.stringify({ schema: 'lattice.plan_create_input.v5', plan_key: planKey,
      phases: [{ phase_id: 'ph', title: 'phase' }], hard_dependencies: [], joins: [],
      tasks: [{ task_id: 't0', title: planKey, phase_id: 'ph', lane: 'bot-c', kind: 'task', design_memo: 'NO_PLAN' }] }));
    await cp(path.join(out, `${planKey}.json`), path.join(root, `${planKey}.json`));
    run('plan', 'create', '--input', `${planKey}.json`);
  }
  run('todo', 'predecessor', 'add', '--plan', 'next', '--task', 't0', '--after', 'done/t0', '--reason', 'follows');
  for (const planKey of ['done', 'next']) {
    run('todo', 'start', '--plan', planKey, '--task', 't0', '--override-reason', 'test');
    run('todo', 'done', '--plan', planKey, '--task', 't0', '--message', 'finished');
    run('todo', 'phase', 'close-unaudited', '--plan', planKey, '--phase', 'ph', '--reason', 'test');
  }
  resetTodoStoreReadCache();
  return { root, kept: path.join(out, 'kept'), run };
}

/** Every file of the archived unit but archive.json, with its bytes. */
async function files(root, planKey = 'done') {
  const found = {};
  for (const [prefix, directory] of [['plan', unit(root, planKey)], ['notes', path.join(root, '.lattice/todo/archive/notes', planKey)]]) {
    if (!await exists(directory)) continue;
    for (const entry of await readdir(directory, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || entry.name === 'archive.json') continue;
      const file = path.join(entry.parentPath, entry.name);
      found[`${prefix}/${path.relative(directory, file).replaceAll('\\', '/')}`] = await readFile(file, 'utf8');
    }
  }
  return found;
}
const reads = async (root) => {
  resetTodoStoreReadCache();
  const view = await readTodoArchivedPlan({ repoRoot: root, planKey: 'done', now: NOW });
  return { tasks: view.members[0].tasks, plan: view.members[0].plan,
    notes: (await readTodoNoteEvents({ repoRoot: root, planKey: 'done' })).events };
};
const refused = (code, field) => (error) => error.code === code && (field === undefined || error.detail.field === field);
const remove = (root, options) => removeTodoArchivedPlan({ repoRoot: root, planKey: 'done', ...options });
const restore = (root, from, options = {}) => restoreTodoArchivedPlan({ repoRoot: root, planKey: 'done', from, ...options });
const exportTo = (root, to, options = {}) => exportTodoArchivedPlan({ repoRoot: root, planKey: 'done', to, ...options });

test('export, remove and restore bring the same bytes and answers back', async (context) => {
  const { root, kept, out } = await chart(context);
  const before = [await files(root), await reads(root)];
  assert.equal(Object.keys(before[0]).some((name) => name.startsWith('notes/')), true);
  const index = await readTodoArchiveIndex({ repoRoot: root });
  const listed = (await listTodoArchivedPlans({ repoRoot: root })).plans;
  assert.deepEqual(listed.map(({ plan_key: key, task_count: count, in_git: git }) => [key, count, git]), [['done', 1, false]]);
  assert.deepEqual((await listTodoArchivedPlans({ repoRoot: root, before: PAST })).plans, []);

  const exported = await exportTo(root, kept);
  assert.equal(exported.bytes, listed[0].bytes);
  await assert.rejects(exportTo(root, kept), refused('ARCHIVE_EXPORT_TARGET_NOT_EMPTY'));
  assert.equal((await remove(root, { digest: `sha256:${'0'.repeat(64)}` })).outcome, 'changed');
  assert.equal((await record(root)).schema, 'lattice.todo_archive_plan.v1', 'a refused removal pins nothing');

  const removed = await remove(root, { digest: exported.digest, now: NOW });
  assert.deepEqual([removed.outcome, removed.state, removed.removed],
    ['removed', 'offloaded', { at: NOW, digest: exported.digest, files: exported.files, bytes: exported.bytes }]);
  assert.deepEqual(await readdir(unit(root)), ['archive.json']);
  assert.equal(await exists(path.join(root, '.lattice/todo/archive/removing.json')), false);
  assert.equal((await remove(root, { digest: exported.digest })).outcome, 'gone');
  await assert.rejects(reads(root), refused('PLAN_STORED_ELSEWHERE'));
  await assert.rejects(exportTo(root, path.join(out, 'again')), refused('PLAN_STORED_ELSEWHERE'));
  assert.deepEqual((await listTodoArchivedPlans({ repoRoot: root })).plans, []);
  assert.deepEqual((await compactTodoVersions({ repoRoot: root, writer: createTodoStoreWriter({ caller: 'g5-authoring' }) })).plans
    .filter(({ plan_key: key }) => key === 'done'), []);

  assert.equal((await restore(root, kept, { now: LATER })).outcome, 'restored');
  assert.equal((await restore(root, kept)).outcome, 'present');
  assert.deepEqual([await files(root), await reads(root)], before);
  assert.deepEqual(await readTodoArchiveIndex({ repoRoot: root }), index);
  assert.equal((await record(root)).restored_at, LATER);
  assert.deepEqual(await readdir(path.join(root, '.lattice/restoring')), ['.gitignore']);
  // The restored plan counts as fresh.
  assert.deepEqual((await listTodoArchivedPlans({ repoRoot: root, before: '2026-08-01T00:00:00+09:00' })).plans, []);
  assert.equal((await remove(root, { delete: true, before: '2026-08-01T00:00:00+09:00' })).outcome, 'changed');
});

test('plans that are not archived are refused; a plan without notes comes back', async (context) => {
  const { root, kept } = await chart(context, { note: false });
  for (const [planKey, code] of [['open', 'PLAN_NOT_ARCHIVED'], ['nope', 'PLAN_NOT_FOUND']]) {
    await assert.rejects(exportTodoArchivedPlan({ repoRoot: root, planKey, to: kept }), refused(code));
    await assert.rejects(remove(root, { planKey, delete: true, before: FUTURE }), refused(code));
  }
  assert.equal((await restoreTodoArchivedPlan({ repoRoot: root, planKey: 'open', from: kept })).outcome, 'present');
  await assert.rejects(restoreTodoArchivedPlan({ repoRoot: root, planKey: 'nope', from: kept }), refused('PLAN_NOT_FOUND'));
  const { digest } = await exportTo(root, kept);
  await remove(root, { digest });
  assert.equal((await restore(root, kept)).outcome, 'restored');
  assert.equal(await exists(path.join(root, '.lattice/todo/archive/notes/done')), false);
});

test('a plan whose move is unfinished is not offered; a removed plan still refuses writes', async (context) => {
  const { root, kept } = await chart(context);
  const original = await readFile(path.join(unit(root), 'archive.json'), 'utf8');
  await writeFile(path.join(unit(root), 'archive.json'), original.replace('"state":"archived"', '"state":"moving"'));
  await assert.rejects(exportTo(root, kept), refused('PLAN_NOT_ARCHIVED'));
  await assert.rejects(remove(root, { delete: true, before: FUTURE }), refused('PLAN_NOT_ARCHIVED'));
  assert.equal((await restore(root, kept)).outcome, 'present');
  assert.deepEqual((await listTodoArchivedPlans({ repoRoot: root })).plans, []);
  await writeFile(path.join(unit(root), 'archive.json'), original);
  const { digest } = await exportTo(root, kept);
  await remove(root, { digest });
  await assert.rejects(assertTodoPlanNotArchived({ repoRoot: root, planKey: 'done' }), refused('PLAN_ARCHIVED'));
});

test('restore takes only the recorded export of this plan and writes nothing otherwise', async (context) => {
  const { root, kept, out } = await chart(context);
  const { digest } = await exportTo(root, kept);
  await remove(root, { digest });
  const list = JSON.parse(await readFile(path.join(kept, 'export.json'), 'utf8'));
  const variant = async (name, change) => {
    const from = path.join(out, name);
    await cp(kept, from, { recursive: true });
    await writeFile(path.join(from, 'export.json'), JSON.stringify({ ...list, ...change }));
    return from;
  };
  const damaged = await variant('damaged', {});
  await writeFile(path.join(damaged, list.files.at(-1).path), 'other bytes');
  for (const [from, field] of [
    [path.join(out, 'nothing'), 'export'],
    [await variant('project', { project_id: 'other' }), 'project_id'],
    [await variant('plan', { plan_key: 'next' }), 'plan_key'],
    [await variant('digest', { files: [...list.files, { path: 'plan/../../x', bytes: 1, sha256: 'a'.repeat(64) }] }), 'digest'],
    [damaged, 'files'],
  ]) {
    await assert.rejects(restore(root, from), refused('ARCHIVE_RESTORE_MISMATCH', field), field);
    assert.deepEqual(await readdir(unit(root)), ['archive.json'], field);
  }
  assert.equal((await restore(root, kept)).outcome, 'restored');
});

test('--delete checks the finish time, also for an offloaded plan, and a deleted plan stays deleted', async (context) => {
  const { root, kept } = await chart(context);
  assert.equal((await remove(root, { delete: true, before: PAST })).outcome, 'changed');
  const { digest } = await exportTo(root, kept);
  await remove(root, { digest });
  assert.equal((await remove(root, { delete: true, before: PAST })).outcome, 'changed');
  const deleted = await remove(root, { delete: true, before: FUTURE });
  assert.deepEqual([deleted.outcome, deleted.state, deleted.removed.digest], ['removed', 'deleted', null]);
  assert.equal((await remove(root, { delete: true, before: FUTURE })).outcome, 'gone');
  assert.equal((await remove(root, { digest })).outcome, 'gone');
  await assert.rejects(reads(root), refused('PLAN_DELETED'));
  await assert.rejects(exportTo(root, `${kept}-2`), refused('PLAN_DELETED'));
  await assert.rejects(restore(root, path.join(root, 'wrong')), refused('PLAN_DELETED'));
});

test('a rebuilt index of a linked group equals the one before the removal', async (context) => {
  const { root, kept, run } = await linkedChart(context);
  assert.deepEqual((await record(root)).group, ['done', 'next']);
  const derived = async () => [await readTodoArchiveIndex({ repoRoot: root }), await readTodoArchiveSummary({ repoRoot: root })];
  const before = await derived();
  const { digest } = await exportTo(root, kept);
  await remove(root, { digest });
  assert.equal((await record(root, 'next')).schema, 'lattice.todo_archive_plan.v2');
  for (const name of ['index.json', 'summary.json']) await rm(path.join(root, '.lattice/todo/archive', name));
  run('todo', 'start', '--plan', 'open', '--task', 't0', '--override-reason', 'test');
  assert.deepEqual(await derived(), before);
});

/** Run one port in a child that is killed right after `stage`. */
function killedAt(root, stage, [port, options]) {
  const url = new URL('../src/todo-store.mjs', import.meta.url);
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    const { writeSync } = await import('node:fs');
    const store = await import(${JSON.stringify(url.href)});
    await store.${port}({ ...${JSON.stringify({ repoRoot: root, planKey: 'done', ...options })},
      onProtocolStage: (name) => {
        if (name === ${JSON.stringify(stage)}) { writeSync(1, name); process.kill(process.pid, 'SIGKILL'); }
      } });
  `], { encoding: 'utf8' });
  // The marker tells a kill at the stage from a child that failed earlier: Windows has no signals, both exit 1 there.
  assert.equal(child.stdout, stage, `${stage}: ${child.stderr}`);
  if (process.platform === 'win32') assert.equal(child.status, 1, `${stage}: ${child.stderr}`);
  else assert.equal(child.signal, 'SIGKILL', `${stage}: ${child.stderr}`);
}

test('a removal killed after any step leaves a state of the table, and the next lock holder finishes it', { timeout: 240000 }, async (context) => {
  for (const [stage, away] of [['offload_pinned', false], ['offload_listed', false], ['offload_committed', true], ['offload_deleted', true]]) {
    const { root, kept } = await chart(context);
    const before = await files(root);
    const { digest } = await exportTo(root, kept);
    killedAt(root, stage, ['removeTodoArchivedPlan', { digest }]);
    if (!away) assert.deepEqual(await files(root), before, `${stage}: nothing lost before the commit point`);
    await start(root, 'open');
    assert.equal((await record(root)).state, away ? 'offloaded' : 'archived', stage);
    assert.deepEqual(await files(root), away ? {} : before, stage);
    assert.equal(await exists(path.join(root, '.lattice/todo/archive/removing.json')), false, stage);
    assert.equal((await remove(root, { digest })).outcome, away ? 'gone' : 'removed', stage);
    assert.equal((await restore(root, kept)).outcome, 'restored', stage);
    assert.deepEqual(await files(root), before, stage);
  }
});

test('a restore killed after any step is finished by running it again', { timeout: 240000 }, async (context) => {
  for (const stage of ['offload_restore_staged', 'offload_restore_cleared', 'offload_restore_renamed', 'offload_restore_committed']) {
    const { root, kept } = await chart(context);
    const before = await files(root);
    const { digest } = await exportTo(root, kept);
    await remove(root, { digest });
    killedAt(root, stage, ['restoreTodoArchivedPlan', { from: kept }]);
    await start(root, 'open');
    const committed = stage === 'offload_restore_committed';
    assert.equal((await record(root)).state, committed ? 'archived' : 'offloaded', stage);
    assert.equal((await restore(root, kept)).outcome, committed ? 'present' : 'restored', stage);
    assert.deepEqual(await files(root), before, stage);
  }
});

test('a batch another plan keeps open never turns a removed plan back into an archived one', async (context) => {
  const { root, kept } = await chart(context);
  const { digest } = await exportTo(root, kept);
  await remove(root, { digest });
  await writeFile(path.join(root, '.lattice/todo/archive/pending.json'),
    '{"plan_keys":["done"],"schema":"lattice.todo_archive_pending.v1"}\n');
  await start(root, 'open');
  assert.equal((await record(root)).state, 'offloaded');
  assert.equal((await restore(root, kept)).outcome, 'restored');
});

test('a file that cannot be deleted keeps the removal for later without failing writes',
  { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async (context) => {
    const { root, kept } = await chart(context);
    const { digest } = await exportTo(root, kept);
    const folder = path.join(unit(root), 'v1');
    await chmod(folder, 0o500);
    context.after(() => chmod(folder, 0o700).catch(() => {}));
    assert.equal((await remove(root, { digest })).outcome, 'removed');
    await start(root, 'open');
    assert.equal((await record(root)).state, 'offloaded');
    await assert.rejects(restore(root, kept), refused('ARCHIVE_FILES_BUSY'));
    await chmod(folder, 0o700);
    assert.equal((await restore(root, kept)).outcome, 'restored');
  });

test('an export whose files keep changing gives up and leaves the target empty; a change before remove answers changed', async (context) => {
  const { root, kept, out } = await chart(context);
  const [name] = Object.keys(await files(root)).filter((entry) => entry.startsWith('plan/'));
  const file = path.join(unit(root), name.slice('plan/'.length));
  const bytes = await readFile(file);
  const moved = `${file}.moved`;
  let listings = 0;
  // Each listing names a file that is gone before it is read, as a compaction does.
  await assert.rejects(exportTo(root, kept, { onProtocolStage: async () => {
    listings += 1;
    await rm(listings % 2 ? file : moved);
    await writeFile(listings % 2 ? moved : file, bytes);
  } }), refused('ARCHIVE_EXPORT_UNSTABLE'));
  assert.equal(listings, 3);
  assert.deepEqual(await readdir(kept), []);
  await rm(moved);
  await writeFile(file, bytes);
  const { digest } = await exportTo(root, path.join(out, 'second'));
  await writeFile(`${file}.added`, 'a later compaction');
  assert.equal((await remove(root, { digest })).outcome, 'changed');
});

test('remove reads the plan before it takes the locks, and the read under them decides', async (context) => {
  const { root, kept } = await chart(context);
  const { digest } = await exportTo(root, kept);
  const [name] = Object.keys(await files(root)).filter((entry) => entry.startsWith('plan/'));
  const answered = await remove(root, { digest, onProtocolStage: async (stage) => {
    if (stage !== 'offload_read') return;
    await start(root, 'open');
    await writeFile(`${path.join(unit(root), name.slice('plan/'.length))}.added`, 'a later compaction');
  } });
  assert.equal(answered.outcome, 'changed');
});

test('with --commit-store an answer that changes nothing exits 0 without a commit', async (context) => {
  const { root, kept } = await chart(context);
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  git('config', 'user.name', 't');
  git('config', 'user.email', 't@example.com');
  git('add', '-A', '.lattice/todo');
  git('commit', '-q', '-m', 'store');
  const run = (...args) => {
    const result = spawnSync(process.execPath, fixtureArgv(CLI, ['todo', 'archive', ...args, '--commit-store']),
      { cwd: root, encoding: 'utf8', env: { ...process.env, ...ENV } });
    assert.equal(result.status, 0, `${args.join(' ')}\n${result.stderr}`);
    return JSON.parse(result.stdout);
  };
  const unchanged = (outcome, ...args) => {
    const head = git('rev-parse', 'HEAD');
    assert.equal(run(...args).outcome, outcome);
    assert.equal(git('rev-parse', 'HEAD'), head, `${outcome}: no commit`);
    assert.equal(git('status', '--porcelain', '--', '.lattice/todo'), '', `${outcome}: clean`);
  };
  unchanged('changed', 'remove', '--plan', 'done', '--digest', `sha256:${'0'.repeat(64)}`);
  unchanged('present', 'restore', '--plan', 'done', '--from', kept);
  const { digest } = await exportTo(root, kept);
  run('remove', '--plan', 'done', '--digest', digest);
  unchanged('gone', 'remove', '--plan', 'done', '--digest', digest);
});

test('an export and a restore write files only their owner reads', { skip: process.platform === 'win32' && 'no POSIX modes' }, async (context) => {
  const { root, kept } = await chart(context);
  const modes = async (directory) => {
    const found = [];
    for (const entry of await readdir(directory, { recursive: true, withFileTypes: true })) {
      if (entry.isFile() && entry.name !== 'archive.json') found.push((await lstat(path.join(entry.parentPath, entry.name))).mode & 0o777);
    }
    return [...new Set(found)];
  };
  const { digest } = await exportTo(root, kept);
  assert.deepEqual(await modes(kept), [0o600]);
  await remove(root, { digest });
  await restore(root, kept);
  assert.deepEqual(await modes(unit(root)), [0o600]);
});

test('the walk over the directories an export created stops at the first one made, or at the root', () => {
  const { posix, win32 } = path;
  assert.deepEqual(createdDirectoryParents('/a/b/c', '/a/b', posix), ['/a/b', '/a']);
  assert.deepEqual(createdDirectoryParents('C:\\a\\b\\c', '\\\\?\\C:\\a\\b', win32), ['C:\\a\\b', 'C:\\a']);
  assert.deepEqual(createdDirectoryParents('\\\\nas\\share\\b\\c', '\\\\?\\UNC\\nas\\share\\b', win32),
    ['\\\\nas\\share\\b', '\\\\nas\\share\\']);
  assert.deepEqual(createdDirectoryParents('C:\\a', 'D:\\other', win32), ['C:\\']);
});

test('an export into a directory that does not exist yet ends', async (context) => {
  const { root, out } = await chart(context);
  const to = path.join(out, 'new', 'deeper');
  await exportTo(root, to);
  assert.equal(await exists(path.join(to, 'export.json')), true);
});

test('a committed plan is reported as in Git', async (context) => {
  const { root } = await chart(context);
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: root });
  git('add', '-A', '.lattice/todo/archive');
  git('commit', '-q', '-m', 'store');
  assert.equal((await listTodoArchivedPlans({ repoRoot: root })).plans[0].in_git, true);
  assert.equal((await remove(root, { delete: true, before: FUTURE })).in_git, true);
});

test('a repo-bound chart never reports legacy committed .lattice/todo paths as in Git', async (context) => {
  const { root } = await chart(context);
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: root });
  git('add', '-A', '.lattice/todo/manifest.json', '.lattice/todo/archive');
  git('commit', '-q', '-m', 'legacy tracked todo');
  await writeTodoChartMeta({ repoRoot: root, patch: { repo: { url: 'https://example.invalid/org/repo.git', branch: 'main', accepted_tip: null } } });
  assert.equal((await listTodoArchivedPlans({ repoRoot: root })).plans[0].in_git, false);
  assert.equal((await remove(root, { delete: true, before: FUTURE })).in_git, false);
});
