import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { holdStoreLocks, withStoreLock } from '../src/store-lock.mjs';
import { commitTodoStoreMutation } from '../src/todo-store-git-transaction.mjs';
import {
  createTodoStoreWriter,
  initializeTodoStore,
  writeTodoChartMeta,
} from '../src/todo-store.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(REPO_ROOT, 'bin', 'lattice.mjs');
const ACTOR = Object.freeze({ host: 'host-1', session: 'session-1', agent: 'agent-1' });
const NOW = '2026-08-09T00:00:00.000Z';

function git(root, args, options = {}) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', ...options });
  assert.equal(result.error, undefined);
  if (options.allowFailure !== true) assert.equal(result.status, 0, result.stderr);
  return result;
}

async function workspace(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'lattice-todo-atomic-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  git(root, ['init', '--quiet']);
  git(root, ['config', 'user.name', 'Lattice Test']);
  git(root, ['config', 'user.email', 'lattice-test@example.invalid']);
  git(root, ['config', 'commit.gpgSign', 'false']);
  await initializeTodoStore({
    repoRoot: root,
    writer: createTodoStoreWriter({ caller: 'g4-migration' }),
    projectId: 'project-1',
    repositories: [{ repo_id: 'self', path: '.' }],
    plans: [{
      plan: {
        schema: 'lattice.todo_plan.v1',
        project_id: 'project-1',
        plan_key: 'main',
        plan_version: 'v1',
        predecessor_plan_digest: null,
        tasks: [{
          task_id: 'T1', title: 'T1', lane: 'main', narrative_ref: null, compile_binding: null,
        }],
        hard_dependencies: [],
        joins: [],
      },
      genesis: { actor: ACTOR, recorded_at: NOW },
    }],
    now: NOW,
  });
  await writeFile(path.join(root, 'source.txt'), 'source-base\n');
  await writeFile(path.join(root, 'staged.txt'), 'stage-base\n');
  git(root, ['add', '-A']);
  git(root, ['commit', '--quiet', '-m', 'fixture']);
  return root;
}

function cliEnv() {
  return {
    ...process.env,
    NO_COLOR: '1',
    LATTICE_DASHBOARD_AUTOSTART: '0',
    LATTICE_TODO_ACTOR_HOST: ACTOR.host,
    LATTICE_TODO_ACTOR_SESSION: ACTOR.session,
    LATTICE_TODO_ACTOR_AGENT: ACTOR.agent,
  };
}

function runCli(root, args) {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd: root,
    encoding: 'utf8',
    env: cliEnv(),
  });
  assert.equal(result.error, undefined);
  return result;
}

const parseCliResult = (text) => JSON.parse(text.trim().split(/\r?\n/u)
  .findLast((line) => line.trimStart().startsWith('{')));

function storeStatus(root) {
  // The transaction holds the Store's write locks (host-local, never committed) while it runs.
  return git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--', '.lattice/todo',
    ':(exclude,glob).lattice/todo/**/.write.lock*', ':(exclude,glob).lattice/todo/.write.lock*']).stdout;
}

test('dirty sourceと既存stageを保ったままstore pathだけをcommitしreceiptを返す', async (t) => {
  const root = await workspace(t);
  await writeFile(path.join(root, 'source.txt'), 'source-dirty\n');
  await writeFile(path.join(root, 'staged.txt'), 'stage-next\n');
  git(root, ['add', '--', 'staged.txt']);
  const stagedBefore = git(root, ['ls-files', '--stage', '--', 'staged.txt']).stdout;

  const started = runCli(root,
    ['todo', 'start', '--plan', 'main', '--task', 'T1', '--commit-store']);
  assert.equal(started.status, 0, started.stderr);
  const result = JSON.parse(started.stdout);
  assert.equal(result.schema, 'lattice.todo_store_atomic_commit_result.v1');
  assert.equal(result.operation_result.schema, 'lattice.todo_mutation_result.v5');
  assert.match(result.commit.commit_sha, /^[0-9a-f]{40}$/u);
  assert.equal(git(root, ['rev-parse', 'HEAD']).stdout.trim(), result.commit.commit_sha);
  assert.deepEqual(result.commit.paths, [...result.commit.paths].sort());
  assert.ok(result.commit.paths.length > 0);
  assert.ok(result.commit.paths.every((ref) => ref.startsWith('.lattice/todo/')));

  const committed = git(root,
    ['diff-tree', '--no-commit-id', '--name-only', '-r', result.commit.commit_sha]).stdout
    .trim().split('\n').filter(Boolean);
  assert.deepEqual(committed, result.commit.paths);
  assert.equal(await readFile(path.join(root, 'source.txt'), 'utf8'), 'source-dirty\n');
  assert.equal(git(root, ['ls-files', '--stage', '--', 'staged.txt']).stdout, stagedBefore);
  assert.equal(storeStatus(root), '');
});

test('store commits exclude host-local lock/temporary/claim state without consumer ignore rules', async (t) => {
  const root = await workspace(t);
  // The bare `.write.lock` is the transaction's own now (held while it commits); a leftover of another owner would refuse it.
  const transient = [
    '.lattice/todo/.write.lock.dead.tmp',
    '.lattice/todo/.cross-plan-recovery/dead/owner',
    '.lattice/todo/notes/.write.lock.dead.tmp',
    '.lattice/todo/notes/.write.lock.recovery/dead/owner',
  ];
  for (const ref of transient) {
    await mkdir(path.dirname(path.join(root, ref)), { recursive: true });
    await writeFile(path.join(root, ref), 'host-local\n');
  }
  await commitTodoStoreMutation({ repoRoot: root, argv: ['todo', 'note'], env: cliEnv(),
    action: async () => {
      await writeFile(path.join(root, '.lattice/todo/durable-note.txt'), 'committed\n');
      return { ok: true };
    } });
  const tree = git(root, ['ls-tree', '-r', '--name-only', 'HEAD']).stdout.split('\n');
  assert.ok(tree.includes('.lattice/todo/durable-note.txt'));
  for (const ref of transient) {
    assert.ok(!tree.includes(ref), ref);
    assert.equal(await readFile(path.join(root, ref), 'utf8'), 'host-local\n');
  }
});

test('同じcommon Git-dirのatomic lock競合はtyped RUN_BUSYでstoreを変えない', async (t) => {
  const root = await workspace(t);
  const linked = `${root}-linked`;
  git(root, ['worktree', 'add', '--quiet', '--detach', linked, 'HEAD']);
  t.after(async () => {
    await rm(linked, { recursive: true, force: true });
  });
  let entered;
  let entryFailed;
  const actionEntered = new Promise((resolve, reject) => { entered = resolve; entryFailed = reject; });
  let release;
  const actionRelease = new Promise((resolve) => { release = resolve; });
  const holder = commitTodoStoreMutation({
    repoRoot: root,
    argv: ['start', '--plan', 'main', '--task', 'T1'],
    env: cliEnv(),
    action: async () => {
      entered();
      await actionRelease;
      return null;
    },
  }).catch((error) => { entryFailed(error); return error; });
  await actionEntered;

  const blocked = runCli(linked,
    ['todo', 'start', '--plan', 'main', '--task', 'T1', '--commit-store']);
  assert.equal(blocked.status, 1);
  const failure = parseCliResult(blocked.stderr);
  assert.equal(failure.code, 'RUN_BUSY');
  assert.equal(storeStatus(root), '');
  release();
  const holderResult = await holder;
  assert.equal(holderResult.code, 'STORE_COMMIT_NO_CHANGES');
  assert.equal(storeStatus(root), '');
});

test('source commitでHEADが先行したら期待ref更新を拒否しstoreだけrollbackする', async (t) => {
  const root = await workspace(t);
  const headBefore = git(root, ['rev-parse', 'HEAD']).stdout.trim();
  const manifest = path.join(root, '.lattice/todo/manifest.json');
  const manifestBefore = await readFile(manifest, 'utf8');

  const failure = await commitTodoStoreMutation({
    repoRoot: root,
    argv: ['note', '--plan', 'main', '--message', 'head-race'],
    env: cliEnv(),
    action: async () => {
      await writeFile(manifest, `${manifestBefore} `);
      await writeFile(path.join(root, 'source.txt'), 'source-advanced\n');
      git(root, ['add', '--', 'source.txt']);
      git(root, ['commit', '--quiet', '-m', 'concurrent source']);
      return null;
    },
  }).catch((error) => error);

  assert.equal(failure.code, 'STORE_COMMIT_HEAD_CONFLICT');
  assert.notEqual(git(root, ['rev-parse', 'HEAD']).stdout.trim(), headBefore);
  assert.equal(await readFile(path.join(root, 'source.txt'), 'utf8'), 'source-advanced\n');
  assert.equal(await readFile(manifest, 'utf8'), manifestBefore);
  assert.equal(storeStatus(root), '');
});

test('共有index.lock競合はref更新前にtyped拒否しstoreをrollbackする', async (t) => {
  const root = await workspace(t);
  const headBefore = git(root, ['rev-parse', 'HEAD']).stdout.trim();
  const lockPath = path.join(root, '.git/index.lock');
  await writeFile(lockPath, 'foreign-index-owner\n', { flag: 'wx' });

  const blocked = runCli(root,
    ['todo', 'start', '--plan', 'main', '--task', 'T1', '--commit-store']);
  assert.equal(blocked.status, 1);
  assert.equal(parseCliResult(blocked.stderr).code, 'STORE_COMMIT_INDEX_BUSY');
  assert.equal(git(root, ['rev-parse', 'HEAD']).stdout.trim(), headBefore);
  assert.equal(storeStatus(root), '');
  assert.equal(await readFile(lockPath, 'utf8'), 'foreign-index-owner\n');
});

test('commit hook失敗はtyped failureになりstoreを開始時bytesへrollbackする', async (t) => {
  const root = await workspace(t);
  await writeFile(path.join(root, 'source.txt'), 'source-dirty\n');
  const hook = path.join(root, '.git/hooks/pre-commit');
  await writeFile(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const headBefore = git(root, ['rev-parse', 'HEAD']).stdout.trim();

  const failed = runCli(root,
    ['todo', 'start', '--plan', 'main', '--task', 'T1', '--commit-store']);
  assert.equal(failed.status, 1);
  assert.equal(parseCliResult(failed.stderr).code, 'STORE_COMMIT_FAILED');
  assert.equal(git(root, ['rev-parse', 'HEAD']).stdout.trim(), headBefore);
  assert.equal(storeStatus(root), '');
  assert.equal(await readFile(path.join(root, 'source.txt'), 'utf8'), 'source-dirty\n');
});

test('成功するhookがstore worktreeを再変更してもref更新前に検出してrollbackする', async (t) => {
  const root = await workspace(t);
  const hook = path.join(root, '.git/hooks/pre-commit');
  await writeFile(hook,
    '#!/bin/sh\nprintf " " >> .lattice/todo/manifest.json\nexit 0\n', { mode: 0o755 });
  const headBefore = git(root, ['rev-parse', 'HEAD']).stdout.trim();

  const failed = runCli(root,
    ['todo', 'start', '--plan', 'main', '--task', 'T1', '--commit-store']);
  assert.equal(failed.status, 1);
  assert.equal(parseCliResult(failed.stderr).code, 'STORE_COMMIT_INDEX_DIRTY');
  assert.equal(git(root, ['rev-parse', 'HEAD']).stdout.trim(), headBefore);
  assert.equal(storeStatus(root), '');
});

test('dirty storeは所有者を推測せずtyped拒否し、既存bytesを変更しない', async (t) => {
  const root = await workspace(t);
  const manifest = path.join(root, '.lattice/todo/manifest.json');
  const dirtyBytes = `${await readFile(manifest, 'utf8')} `;
  await writeFile(manifest, dirtyBytes);
  const headBefore = git(root, ['rev-parse', 'HEAD']).stdout.trim();

  const failed = runCli(root,
    ['todo', 'start', '--plan', 'main', '--task', 'T1', '--commit-store']);
  assert.equal(failed.status, 1);
  assert.equal(parseCliResult(failed.stderr).code, 'STORE_COMMIT_DIRTY');
  assert.equal(git(root, ['rev-parse', 'HEAD']).stdout.trim(), headBefore);
  assert.equal(await readFile(manifest, 'utf8'), dirtyBytes);
});

test('store actionの契約違反はrollback後もTypeErrorとして保持する', async (t) => {
  const root = await workspace(t);
  const manifest = path.join(root, '.lattice/todo/manifest.json');
  const manifestBefore = await readFile(manifest, 'utf8');

  const failure = await commitTodoStoreMutation({
    repoRoot: root,
    argv: ['start', '--plan', 'main', '--task', 'T1'],
    env: cliEnv(),
    action: async () => {
      await writeFile(manifest, `${manifestBefore} `);
      throw new TypeError('fixture contract violation');
    },
  }).catch((error) => error);

  assert.equal(failure instanceof TypeError, true);
  assert.equal(failure.message, 'fixture contract violation');
  assert.equal(await readFile(manifest, 'utf8'), manifestBefore);
  assert.equal(storeStatus(root), '');
});

test('primary errorとcleanup失敗が併発しても両方をtyped detailへ保持する',
  { skip: process.platform === 'win32' }, async (t) => {
  const root = await workspace(t);
  const commonDir = path.join(root, '.git');
  let transactionDir = null;
  let failure;
  try {
    failure = await commitTodoStoreMutation({
      repoRoot: root,
      argv: ['start', '--plan', 'main', '--task', 'T1'],
      env: cliEnv(),
      action: async () => {
        const entry = (await readdir(commonDir))
          .find((name) => name.startsWith('lattice-todo-rollback-'));
        assert.notEqual(entry, undefined);
        transactionDir = path.join(commonDir, entry);
        // The transaction dir is empty unless host-local store files were saved: pin an entry so removing it fails.
        await writeFile(path.join(transactionDir, 'pin'), 'x');
        await chmod(transactionDir, 0o500);
        throw new TypeError('fixture primary failure');
      },
    }).catch((error) => error);
  } finally {
    if (transactionDir !== null) {
      await chmod(transactionDir, 0o700).catch(() => {});
      await rm(transactionDir, { recursive: true, force: true });
    }
  }

  assert.equal(failure.code, 'STORE_COMMIT_CLEANUP_FAILED');
  assert.deepEqual(failure.detail.primary, {
    code: null,
    type: 'TypeError',
    message: 'fixture primary failure',
  });
  assert.ok(failure.detail.failures.includes('EACCES'));
  assert.equal(storeStatus(root), '');
});

test('read commandの--commit-storeはunsupportedで、既存writeは非atomicのまま', async (t) => {
  const root = await workspace(t);
  for (const args of [
    ['todo', 'status', '--commit-store'],
    ['todo', 'revise', '--schema', '--json', '--commit-store'],
    ['todo', 'dashboard', 'remove', 'project-1', '--json', '--commit-store'],
  ]) {
    const unsupported = runCli(root, args);
    assert.equal(unsupported.status, 2);
    assert.equal(parseCliResult(unsupported.stderr).code, 'STORE_COMMIT_UNSUPPORTED');
  }

  const headBefore = git(root, ['rev-parse', 'HEAD']).stdout.trim();
  const started = runCli(root, ['todo', 'start', '--plan', 'main', '--task', 'T1']);
  assert.equal(started.status, 0, started.stderr);
  assert.equal(git(root, ['rev-parse', 'HEAD']).stdout.trim(), headBefore);
  assert.notEqual(storeStatus(root), '');
});

test('ignored再生成artifactだけのcompile commandはatomic commit対象外にする', async (t) => {
  const root = await workspace(t);
  for (const args of [
    ['todo', 'independence', 'compile', '--plan', 'main', '--input', 'witness.json',
      '--commit-store'],
    ['todo', 'seam-proposal', 'compile', '--plan', 'main', '--commit-store'],
  ]) {
    const unsupported = runCli(root, args);
    assert.equal(unsupported.status, 2);
    assert.equal(parseCliResult(unsupported.stderr).code, 'STORE_COMMIT_UNSUPPORTED');
    assert.equal(storeStatus(root), '');
  }
});

test('todo helpはatomic suffixとdirty store拒否を公開する', () => {
  const shown = spawnSync(process.execPath, [CLI, 'todo', '--help'], { encoding: 'utf8' });
  assert.equal(shown.status, 0, shown.stderr);
  assert.match(shown.stdout, /末尾へ--commit-store/u);
  assert.match(shown.stdout, /store自身がdirtyなら拒否/u);
});

async function snapshot(root) {
  const base = path.join(root, '.lattice/todo');
  const entries = [];
  const walk = async (directory) => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      const relative = path.relative(base, absolute);
      if (entry.isDirectory()) { entries.push(['dir', relative]); await walk(absolute); } else entries.push(['file', relative, (await readFile(absolute)).toString('base64')]);
    }
  };
  await walk(base);
  return entries.sort((left, right) => (left[1] < right[1] ? -1 : 1));
}

// F4 (perf phase 2): the rollback no longer copies the whole store; it must still return every byte, host-local file and empty directory.
test('rollback returns tracked, host-local and empty-directory state exactly after the action changed all of them', async (t) => {
  const root = await workspace(t);
  const store = path.join(root, '.lattice/todo');
  await mkdir(path.join(store, 'notices'), { recursive: true });
  await writeFile(path.join(store, 'notices', 'local.json'), '{"host":"local"}\n');
  await mkdir(path.join(store, '.cross-plan-recovery'), { recursive: true });
  await writeFile(path.join(store, '.cross-plan-recovery', 'r.json'), 'recovery\n');
  await mkdir(path.join(store, 'plans', 'empty-directory'), { recursive: true });
  await mkdir(path.join(store, 'notes'), { recursive: true }); // a transaction creates it at entry when it is missing
  const before = await snapshot(root);
  const statusBefore = storeStatus(root);
  const tracked = git(root, ['ls-files', '-z', '--', '.lattice/todo']).stdout.split('\0').filter(Boolean);
  assert.ok(tracked.length >= 2);
  const failure = await commitTodoStoreMutation({
    repoRoot: root, argv: ['start', '--plan', 'main', '--task', 'T1'], env: cliEnv(),
    action: async () => {
      await writeFile(path.join(root, tracked[0]), 'changed\n');
      await rm(path.join(root, tracked[1]));
      await writeFile(path.join(store, 'new-untracked.json'), 'new\n');
      await writeFile(path.join(store, 'notices', 'local.json'), 'changed local\n');
      await rm(path.join(store, '.cross-plan-recovery'), { recursive: true });
      await rm(path.join(store, 'plans', 'empty-directory'), { recursive: true });
      throw new TypeError('fixture failure after store changes');
    },
  }).catch((error) => error);
  assert.equal(failure.message, 'fixture failure after store changes');
  assert.deepEqual(await snapshot(root), before);
  assert.equal(storeStatus(root), statusBefore);
  assert.deepEqual((await readdir(path.join(root, '.git'))).filter((name) => name.startsWith('lattice-todo-')), []);
});

test('the commit holds only the store change: a path staged outside the store is not carried and stays staged', async (t) => {
  const root = await workspace(t);
  await writeFile(path.join(root, 'staged.txt'), 'stage-changed\n');
  git(root, ['add', 'staged.txt']);
  const result = await commitTodoStoreMutation({
    repoRoot: root, argv: ['start', '--plan', 'main', '--task', 'T1'], env: cliEnv(),
    action: async () => { await writeFile(path.join(root, '.lattice/todo/durable-note.txt'), 'committed\n'); return { ok: true }; },
  });
  assert.ok(result.commit.paths.every((ref) => ref.startsWith('.lattice/todo')));
  assert.equal(git(root, ['show', '--name-only', '--format=', 'HEAD']).stdout.includes('staged.txt'), false);
  assert.match(git(root, ['diff', '--cached', '--name-only']).stdout, /staged\.txt/u);
});

// l3 (SEC-169): a failed --commit-store transaction rolled the store back without the Store's write locks, so a plain
// write another process published in between was restored away. The transaction now holds the locks until the rollback ends.
const exited = (child) => new Promise((resolve) => child.once('exit', (code) => resolve(code)));
const noteMessages = (root) => {
  const listed = runCli(root, ['todo', 'note', 'list', '--plan', 'main', '--json']);
  assert.equal(listed.status, 0, listed.stderr);
  return JSON.stringify(JSON.parse(listed.stdout));
};

test('a plain note another process writes during a failing transaction waits for it and survives the rollback', { skip: process.platform === 'win32' }, async (t) => {
  const root = await workspace(t);
  const marker = path.join(root, '.lattice/todo/transaction-change.txt');
  let child;
  let childExit;
  let waitedFor;
  const failure = await commitTodoStoreMutation({
    repoRoot: root, argv: ['start', '--plan', 'main', '--task', 'T1'], env: cliEnv(),
    action: async () => {
      await writeFile(marker, 'the transaction wrote this\n');
      child = spawn(process.execPath, [CLI, 'todo', 'note', '--plan', 'main', '--task', 'T1', '--message', 'plain-note-during-transaction'],
        { cwd: root, env: cliEnv(), stdio: 'ignore' });
      childExit = exited(child);
      await new Promise((resolve) => setTimeout(resolve, 2000));
      waitedFor = child.exitCode; // still waiting on the write lock, not written yet
      throw new TypeError('fixture failure after a plain writer started');
    },
  }).catch((error) => error);
  assert.equal(failure.message, 'fixture failure after a plain writer started');
  assert.equal(waitedFor, null, 'the plain writer must wait for the transaction, not write inside it');
  assert.equal(await childExit, 0);
  await assert.rejects(readFile(marker), { code: 'ENOENT' }); // the transaction's own write is rolled back
  assert.match(noteMessages(root), /plain-note-during-transaction/u); // the plain write is not
  assert.deepEqual((await readdir(path.join(root, '.git'))).filter((name) => name.startsWith('lattice-todo-')), []);
});

test('the transaction refuses typed, before changing anything, when a writer holds the Store lock', async (t) => {
  const root = await workspace(t);
  let ran = false;
  const lockPath = path.join(root, '.lattice/todo/.write.lock');
  const failure = await withStoreLock({ lockPath, createParent: false, waitMs: 0 }, () => commitTodoStoreMutation({
    repoRoot: root, argv: ['start', '--plan', 'main', '--task', 'T1'], env: cliEnv(), storeLockWaitMs: 100,
    action: async () => { ran = true; return null; },
  }).catch((error) => error));
  assert.equal(failure.code, 'STORE_COMMIT_STORE_LOCKED');
  assert.equal(ran, false);
  assert.equal(storeStatus(root), '');
  // Nothing is left held: the next transaction runs.
  const next = await commitTodoStoreMutation({ repoRoot: root, argv: ['start', '--plan', 'main', '--task', 'T1'], env: cliEnv(),
    action: async () => { await writeFile(path.join(root, '.lattice/todo/after.txt'), 'x\n'); return { ok: true }; } });
  assert.equal(next.commit.paths.includes('.lattice/todo/after.txt'), true);
});

test('holdStoreLocks lets only its own async context re-enter; a writer outside it is still refused', async (t) => {
  const root = await workspace(t);
  const lockPath = path.join(root, '.lattice/todo/.write.lock');
  let open;
  const gate = new Promise((resolve) => { open = resolve; });
  // Started before the hold, so it is not part of the holder's async context.
  const outside = (async () => { await gate; return withStoreLock({ lockPath, createParent: false, waitMs: 0 }, async () => 'wrote'); })();
  const inside = await holdStoreLocks([{ lockPath, createParent: false, waitMs: 0 }], async () => {
    open();
    const reentered = await withStoreLock({ lockPath, createParent: false, waitMs: 0 }, async () => 'reentered');
    const refused = await outside.then(() => 'wrote', (error) => error?.reason ?? 'refused');
    return { reentered, refused };
  });
  assert.deepEqual(inside, { reentered: 'reentered', refused: inside.refused });
  assert.notEqual(inside.refused, 'wrote');
  assert.equal(await withStoreLock({ lockPath, createParent: false, waitMs: 0 }, async () => 'free'), 'free');
});

test('commitTodoStoreMutation refuses repo-bound charts before locks and leaves legacy manifest untouched', async (t) => {
  const root = await workspace(t);
  const manifestPath = path.join(root, '.lattice/todo/manifest.json');
  const manifestBefore = await readFile(manifestPath, 'utf8');
  await writeTodoChartMeta({
    repoRoot: root,
    patch: { repo: { url: 'https://example.invalid/org/repo.git', branch: 'main', accepted_tip: null } },
  });
  let ran = false;
  await assert.rejects(
    commitTodoStoreMutation({
      repoRoot: root,
      argv: ['start', '--plan', 'main', '--task', 'T1'],
      env: cliEnv(),
      action: async () => { ran = true; return { ok: true }; },
    }),
    { code: 'STORE_COMMIT_REPO_BOUND', message: 'todo_store_commit_refused_on_repo_bound_chart' },
  );
  assert.equal(ran, false);
  assert.equal(await readFile(manifestPath, 'utf8'), manifestBefore);
  for (const lockFile of ['.git/lattice-todo-store-commit.lock', '.lattice/.operation.lock', '.lattice/todo/.write.lock']) {
    await assert.rejects(readFile(path.join(root, lockFile)), { code: 'ENOENT' });
  }
});

test('commitTodoStoreMutation fails closed on malformed chart.json before locks', async (t) => {
  const root = await workspace(t);
  await writeFile(path.join(root, '.lattice/chart.json'), '{not-json\n');
  let ran = false;
  await assert.rejects(
    commitTodoStoreMutation({
      repoRoot: root,
      argv: ['start', '--plan', 'main', '--task', 'T1'],
      env: cliEnv(),
      action: async () => { ran = true; return { ok: true }; },
    }),
    { code: 'STORE_INCONSISTENT', detail: { ref: '.lattice/chart.json', reason: 'chart_meta_invalid' } },
  );
  assert.equal(ran, false);
  for (const lockFile of ['.git/lattice-todo-store-commit.lock', '.lattice/.operation.lock', '.lattice/todo/.write.lock']) {
    await assert.rejects(readFile(path.join(root, lockFile)), { code: 'ENOENT' });
  }
});

test('commitTodoStoreMutation continues working on a chart with meta.repo === null', async (t) => {
  const root = await workspace(t);
  await writeTodoChartMeta({ repoRoot: root, patch: { name: 'non-bound', repo: null } });
  const result = await commitTodoStoreMutation({
    repoRoot: root,
    argv: ['start', '--plan', 'main', '--task', 'T1'],
    env: cliEnv(),
    action: async () => {
      await writeFile(path.join(root, '.lattice/todo/non-bound.txt'), 'ok\n');
      return { ok: true };
    },
  });
  assert.equal(result.commit.paths.includes('.lattice/todo/non-bound.txt'), true);
});
