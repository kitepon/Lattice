import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmod, lstat, mkdir, mkdtemp, readFile, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  archiveFinishedTodoTrees, assertTodoPlanNotArchived, createTodoStoreWriter, finishedTodoArchivePlanKeys,
  initializeTodoStore, readTodoArchiveIndex, readTodoArchiveSummary, readTodoArchivedPlan, readTodoStore,
} from '../src/todo-store.mjs';
import { commitTodoStoreMutation } from '../src/todo-store-git-transaction.mjs';
import { appendTodoNote, readTodoNoteEvents } from '../src/todo-note-store.mjs';
import { resetTodoStoreReadCache } from '../src/todo-store-read-cache.mjs';
import { appendTodoEvent } from './helpers/todo-authoring-store.mjs';

const ref = (planKey) => ({ project_id: 'p', plan_key: planKey, task_id: 't' });
const member = (planKey, { status = 'done', phase = 'accepted', at, after = [] }) => ({
  plan: { project_id: 'p', plan_key: planKey, tasks: [{ task_id: 't' }], joins: [],
    hard_dependencies: after.map((other) => ({ from: ref(other), to: ref(planKey) })) },
  tasks: [{ task_id: 't', status }],
  phases: [{ status: phase }],
  journal: { events: [{ recorded_at: at }] },
});
const keys = (members, heldPlanKeys = []) => finishedTodoArchivePlanKeys({ project_id: 'p', members }, { heldPlanKeys });

test('open, unaudited, held and linked plans stay; the rest move', () => {
  const members = [
    member('done', { at: '1' }),
    member('held', { at: '1' }),
    member('open', { at: '1', status: 'pending', phase: 'active' }),
    member('unaudited', { at: '1', phase: 'gate_ready' }),
    member('linked', { at: '1' }),
    member('next', { at: '1', status: 'pending', phase: 'active', after: ['linked'] }),
  ];
  assert.deepEqual(keys(members, ['held']), ['done']);
});

test('when every plan is finished the group finished last stays', () => {
  assert.deepEqual(keys([member('a', { at: '1' }), member('b', { at: '3' }), member('c', { at: '2' })]), ['a', 'c']);
});

const NOW = '2026-07-18T00:00:00.000Z';
const ACTOR = Object.freeze({ host: 'host-1', session: 'session-1', agent: 'agent-1' });
const append = (root, planKey, event) => appendTodoEvent({ repoRoot: root,
  writer: createTodoStoreWriter({ caller: 'g5-authoring' }), planKey, now: NOW,
  event: { actor: ACTOR, recorded_at: NOW, ...event } });
const start = (root, planKey) => append(root, planKey, { kind: 'start', task_id: 'T1', payload: { override_reason: null } });
const note = (root, planKey, body) => appendTodoNote({ repoRoot: root, projectId: 'project-1', planKey, planVersion: 'v1',
  taskId: 'T1', actor: ACTOR, recordedAt: NOW, body, supersedes: null, eligibleSupersedes: [] });
const exists = (root, ref) => lstat(path.join(root, ref)).then(() => true, () => false);
const archive = (root) => archiveFinishedTodoTrees({ repoRoot: root, heldPlanKeys: async () => [], now: NOW });
const workingKeys = async (root) => (await readTodoStore({ repoRoot: root, now: NOW })).members
  .map(({ plan }) => plan.plan_key);

async function finish(root, planKey) {
  await start(root, planKey);
  await append(root, planKey, { kind: 'done', task_id: 'T1',
    payload: { done_mode: 'authored', imported: false, message: 'finished' } });
  await append(root, planKey, { kind: 'phase_close_unaudited', phase_id: 'terminal-audit', payload: { reason: 'test' } });
}

/** 'done' is finished, audited and has a note; 'open' is not started. */
async function chart(context, planKeys = ['done', 'open']) {
  const root = await mkdtemp(path.join(tmpdir(), 'lattice-archive-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '--quiet'], { cwd: root });
  const plans = planKeys.map((planKey) => ({
    plan: { schema: 'lattice.todo_plan.v1', project_id: 'project-1', plan_key: planKey, plan_version: 'v1',
      predecessor_plan_digest: null, hard_dependencies: [], joins: [],
      tasks: [{ task_id: 'T1', title: 'T1', lane: 'main', narrative_ref: null, compile_binding: null }] },
    genesis: { actor: ACTOR, recorded_at: NOW },
  }));
  await initializeTodoStore({ repoRoot: root, writer: createTodoStoreWriter({ caller: 'g4-migration' }),
    projectId: 'project-1', repositories: [{ repo_id: 'self', path: '.' }], plans, now: NOW });
  await finish(root, 'done');
  await note(root, 'done', 'kept');
  resetTodoStoreReadCache();
  return root;
}

async function assertArchived(root) {
  assert.deepEqual(await workingKeys(root), ['open']);
  assert.equal(await exists(root, '.lattice/todo/plans/done'), false);
  assert.equal(await exists(root, '.lattice/todo/notes/done'), false);
  assert.equal(await exists(root, '.lattice/todo/archive/pending.json'), false);
  const archived = await readTodoArchivedPlan({ repoRoot: root, planKey: 'done', now: NOW });
  assert.equal(archived.archived, true);
  assert.deepEqual(archived.members[0].tasks.map(({ status }) => status), ['done']);
  assert.deepEqual((await readTodoNoteEvents({ repoRoot: root, planKey: 'done' })).events.map(({ body }) => body), ['kept']);
  const index = await readTodoArchiveIndex({ repoRoot: root });
  assert.deepEqual(index.plans.map(({ plan_key: key }) => key), ['done']);
  assert.equal(index.plans[0].tasks[0].tree_id, 'done/T1');
  assert.deepEqual(await readTodoArchiveSummary({ repoRoot: root }),
    { state: 'read', closed: { trees: 1, tasks: 1 }, last_activity_at: NOW });
}

test('a finished plan moves with its notes, stays readable and takes no more writes', async (context) => {
  const root = await chart(context);
  const before = (await readTodoStore({ repoRoot: root, now: NOW })).members[0];
  assert.deepEqual(await archive(root), { archived: ['done'], skipped: [] });
  await assertArchived(root);
  const archived = (await readTodoArchivedPlan({ repoRoot: root, planKey: 'done', now: NOW })).members[0];
  assert.deepEqual(archived.tasks, before.tasks);
  assert.deepEqual(archived.journal.events, before.journal.events);
  assert.deepEqual(await archive(root), { archived: [], skipped: [] });
  const refused = { code: 'PLAN_ARCHIVED' };
  await assert.rejects(start(root, 'done'), refused);
  await assert.rejects(note(root, 'done', 'late'), refused);
  await assert.rejects(assertTodoPlanNotArchived({ repoRoot: root, planKey: 'done' }), refused);
  await assertTodoPlanNotArchived({ repoRoot: root, planKey: 'open' });
  await assertArchived(root);
  // A lost index is rebuilt by the next lock holder, never reported as an empty archive.
  await rm(path.join(root, '.lattice/todo/archive/index.json'));
  assert.equal((await readTodoArchiveIndex({ repoRoot: root })).state, 'unread');
  await start(root, 'open');
  await assertArchived(root);
});

// SIGKILL right after a step of the move, in a process of its own.
function killedAt(root, stage) {
  const url = new URL('../src/todo-store.mjs', import.meta.url);
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    const { writeSync } = await import('node:fs');
    const { archiveFinishedTodoTrees } = await import(${JSON.stringify(url.href)});
    await archiveFinishedTodoTrees({ repoRoot: ${JSON.stringify(root)}, heldPlanKeys: async () => [],
      onProtocolStage: (name) => { if (name === ${JSON.stringify(stage)}) {
        writeSync(1, name); process.kill(process.pid, 'SIGKILL'); } } });
  `], { encoding: 'utf8' });
  assert.equal(child.stdout, stage, child.stderr);
  // Windows has no signals: the kill is TerminateProcess, a non-zero exit.
  if (process.platform === 'win32') assert.ok(child.signal === null && child.status !== 0 && child.stderr === '', child.stderr);
  else assert.equal(child.signal, 'SIGKILL', child.stderr);
}

test('a kill after each step recovers on the next write with no plan lost', async (context) => {
  for (const stage of ['archive_described', 'archive_published', 'archive_renamed']) {
    const root = await chart(context);
    killedAt(root, stage);
    resetTodoStoreReadCache();
    if (stage !== 'archive_described') {
      assert.equal((await readTodoArchivedPlan({ repoRoot: root, planKey: 'done' })).archived, true, stage);
    }
    await start(root, 'open');
    if (stage === 'archive_described') {
      assert.deepEqual(await workingKeys(root), ['done', 'open'], stage);
      assert.equal(await exists(root, '.lattice/todo/plans/done/archive.json'), false, stage);
      assert.deepEqual((await readTodoArchiveIndex({ repoRoot: root })).plans, [], stage);
      await archive(root);
    }
    await assertArchived(root);
  }
});

test('a rename cut between the plan folder and its notes is finished by the next write', async (context) => {
  const root = await chart(context);
  killedAt(root, 'archive_published');
  await mkdir(path.join(root, '.lattice/todo/archive/plans'), { recursive: true });
  await rename(path.join(root, '.lattice/todo/plans/done'), path.join(root, '.lattice/todo/archive/plans/done'));
  resetTodoStoreReadCache();
  assert.deepEqual((await readTodoNoteEvents({ repoRoot: root, planKey: 'done' })).events.map(({ body }) => body), ['kept']);
  await start(root, 'open');
  await assertArchived(root);
});

// A directory without write permission cannot be moved to another parent (Windows and root ignore the mode).
const noRefusal = process.platform === 'win32' || process.getuid?.() === 0;

/** Archive with the rename of 'done' refused; returns the release. */
async function archiveStuck(context, root) {
  const folder = path.join(root, '.lattice/todo/plans/done');
  const release = () => chmod(folder, 0o755).catch((error) => { if (error.code !== 'ENOENT') throw error; });
  context.after(release);
  const result = await archiveFinishedTodoTrees({ repoRoot: root, heldPlanKeys: async () => [], now: NOW,
    onProtocolStage: async (name) => { if (name === 'archive_published') await chmod(folder, 0o500); } });
  assert.deepEqual(result, { archived: ['done'], skipped: [{ plan_key: 'done', reason: 'rename_refused' }] });
  resetTodoStoreReadCache();
  return release;
}
const indexKeys = async (root) => (await readTodoArchiveIndex({ repoRoot: root })).plans?.map(({ plan_key: key }) => key);

test('a plan whose rename is refused stays in a rebuilt index', { skip: noRefusal }, async (context) => {
  const root = await chart(context);
  const release = await archiveStuck(context, root);
  await rm(path.join(root, '.lattice/todo/archive/index.json'));
  // Not yet rebuilt: never reported as an empty archive.
  assert.equal((await readTodoArchiveIndex({ repoRoot: root })).state, 'unread');
  await start(root, 'open');
  assert.deepEqual(await indexKeys(root), ['done']);
  await release();
  await append(root, 'open', { kind: 'done', task_id: 'T1',
    payload: { done_mode: 'authored', imported: false, message: 'next lock holder' } });
  await assertArchived(root);
});

test('a later batch keeps the plan whose rename was refused, and it moves afterwards', { skip: noRefusal }, async (context) => {
  const root = await chart(context, ['done', 'next', 'open']);
  const release = await archiveStuck(context, root);
  await finish(root, 'next');
  assert.deepEqual(await archive(root), { archived: ['next'], skipped: [] });
  assert.deepEqual(await indexKeys(root), ['done', 'next']);
  await release();
  await start(root, 'open');
  assert.equal(await exists(root, '.lattice/todo/plans/done'), false);
  assert.equal(await exists(root, '.lattice/todo/archive/plans/done'), true);
  assert.equal(await exists(root, '.lattice/todo/archive/pending.json'), false);
});

test('a reader looping while the move runs never fails', async (context) => {
  const root = await chart(context);
  let moving = true;
  const reader = (async () => {
    while (moving) {
      resetTodoStoreReadCache();
      const keys = await workingKeys(root);
      assert.ok(keys.includes('open'));
    }
  })();
  await archive(root);
  moving = false;
  await reader;
});

test('--commit-store commits the move and a fresh clone keeps the archive', async (context) => {
  const root = await chart(context);
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' });
  for (const [key, value] of [['user.name', 'Test'], ['user.email', 'test@example.invalid'], ['commit.gpgSign', 'false']]) {
    git(root, 'config', key, value);
  }
  git(root, 'add', '-A');
  git(root, 'commit', '--quiet', '-m', 'fixture');
  await commitTodoStoreMutation({ repoRoot: root, argv: ['todo', 'archive'], action: () => archive(root) });
  const clone = `${root}-clone`;
  context.after(() => rm(clone, { recursive: true, force: true }));
  git(root, 'clone', '--quiet', root, clone);
  resetTodoStoreReadCache();
  assert.deepEqual(await workingKeys(clone), ['open']);
  assert.equal((await readTodoArchivedPlan({ repoRoot: clone, planKey: 'done', now: NOW })).members[0].tasks[0].status, 'done');
  assert.deepEqual((await readTodoNoteEvents({ repoRoot: clone, planKey: 'done' })).events.map(({ body }) => body), ['kept']);
  assert.equal((await readTodoArchiveIndex({ repoRoot: clone })).plans.length, 1);
});
