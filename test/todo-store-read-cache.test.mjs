// dfd-store-read-perf.md: the member memo and the derived closed-member cache never serve anything a full read would not.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { gunzipSync, gzipSync } from 'node:zlib';

import {
  applyTodoConnectionChanges, createTodoStoreWriter, initializeTodoStore, readTodoStore,
} from '../src/todo-store.mjs';
import { CLOSED_CACHE_REF, resetTodoStoreReadCache } from '../src/todo-store-read-cache.mjs';
import { appendTodoEvent } from './helpers/todo-authoring-store.mjs';

const NOW = '2026-07-18T00:00:00.000Z';
const ACTOR = Object.freeze({ host: 'host-1', session: 'session-1', agent: 'agent-1' });
const task = (taskId) => ({ task_id: taskId, title: taskId, lane: 'main', narrative_ref: null, compile_binding: null });
const ref = (planKey, taskId) => ({ project_id: 'project-1', plan_key: planKey, task_id: taskId });
const versionRef = (planKey, name) => `.lattice/todo/plans/${planKey}/v1/${name}`;

async function workspace(context) {
  const root = await mkdtemp(path.join(tmpdir(), 'lattice-read-cache-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '--quiet'], { cwd: root });
  const plans = ['done', 'open', 'source'].map((planKey) => ({
    plan: { schema: 'lattice.todo_plan.v1', project_id: 'project-1', plan_key: planKey, plan_version: 'v1',
      predecessor_plan_digest: null, tasks: [task('T1')], hard_dependencies: [], joins: [] },
    genesis: { actor: ACTOR, recorded_at: NOW },
  }));
  await initializeTodoStore({ repoRoot: root, writer: createTodoStoreWriter({ caller: 'g4-migration' }),
    projectId: 'project-1', repositories: [{ repo_id: 'self', path: '.' }], plans, now: NOW });
  return root;
}

const append = (root, planKey, kind, payload = {}, taskId = 'T1') => appendTodoEvent({
  repoRoot: root, writer: createTodoStoreWriter({ caller: 'g5-authoring' }), planKey, now: NOW,
  event: { kind, task_id: taskId, actor: ACTOR, recorded_at: NOW, payload },
});
// A predecessor on another chart: the only edge `applyTodoConnectionChanges` writes to.
const foreign = { project_id: 'project-2', plan_key: 'source', task_id: 'T1', expected_topology_digest: 'a'.repeat(64) };
const edge = async (root, planKey = 'done') => append(root, planKey, 'cross_plan_dependency', { from: foreign,
  to: { ...ref(planKey, 'T1'), expected_topology_digest: (await member(root, planKey)).plan.topology_digest },
  reason: 'order' }, null);
const complete = async (root, planKey = 'done') => {
  await append(root, planKey, 'start', { override_reason: null });
  await append(root, planKey, 'done', { done_mode: 'authored', imported: false, message: 'finished' });
};

const read = (root, options = {}) => readTodoStore({ repoRoot: root, now: NOW, ...options });
const member = async (root, planKey = 'done', options = {}) => (await read(root, options)).members
  .find(({ plan }) => plan.plan_key === planKey);
// What a member says, without the write buffers only a read from disk carries.
const facts = ({ journal, plan_scoped: scoped, ...rest }) => JSON.parse(JSON.stringify(
  { ...rest, events: journal.events, scoped: scoped.events }));
const cacheFile = (root) => path.join(root, CLOSED_CACHE_REF);
const cacheLines = async (root) => gunzipSync(await readFile(cacheFile(root))).toString('utf8').split('\n');
const cachedKeys = async (root) => (await cacheLines(root)).slice(1).filter((_, index) => index % 2 === 0)
  .filter(Boolean).map((line) => JSON.parse(line)[0]);
// Changes what the cache says for every member: a read that returns it did not read the artifacts.
async function markCache(root) {
  const lines = await cacheLines(root);
  for (let index = 2; index < lines.length; index += 2) {
    const value = JSON.parse(lines[index]);
    value.plan.tasks[0].title = 'from-cache';
    lines[index] = JSON.stringify(value);
  }
  await writeFile(cacheFile(root), gzipSync(lines.join('\n')));
}
const title = async (root, options) => (await member(root, 'done', options)).plan.tasks[0].title;
/** A warm cache that says 'from-cache', and a process that has not read anything yet. */
async function warm(context, { withEdge = false } = {}) {
  const root = await workspace(context);
  if (withEdge) { // settled first: a task with an open connection cannot be done
    await edge(root);
    await applyTodoConnectionChanges({ repoRoot: root, now: NOW, actor: ACTOR, changes: [
      { from: foreign, to: ref('done', 'T1'), change: { kind: 'settled', evidence: { event_digest: 'b'.repeat(64) } } }] });
  }
  await complete(root);
  resetTodoStoreReadCache();
  await read(root);
  await markCache(root);
  resetTodoStoreReadCache();
  return root;
}

test('a new process takes closed plans from the derived cache, equal to a full read; open plans are not kept', async (context) => {
  const root = await workspace(context);
  await complete(root);
  resetTodoStoreReadCache();
  const full = await member(root);
  assert.deepEqual(await cachedKeys(root), ['done']);
  resetTodoStoreReadCache();
  const hydrated = await member(root);
  assert.equal(hydrated.journal.activeBytes, undefined, 'came from the cache');
  assert.deepEqual(facts(hydrated), facts(full));
  await markCache(root);
  resetTodoStoreReadCache();
  assert.equal(await title(root), 'from-cache');
  assert.equal(await title(root, { verifyHistory: true }), 'T1', 'todo verify reads the artifacts');
  assert.equal(await title(root, { forWrite: true }), 'from-cache', 'a cached member passed the writer checks');
});

test('the in-process memo returns isolated envelopes bound to the live descriptor', async (context) => {
  const root = await workspace(context);
  await complete(root);
  const first = await read(root);
  const second = await read(root);
  const [a, b] = [first, second].map((store) => store.members.find(({ plan }) => plan.plan_key === 'done'));
  assert.equal(b.plan, a.plan, 'no second parse');
  assert.equal(b.descriptor, second.manifest.members.find(({ plan_key: key }) => key === 'done'));
  b.plan_scoped.events.push('leak');
  assert.deepEqual((await member(root)).plan_scoped.events, []);
});

for (const [name, change] of [
  ['a rewritten journal', async (root) => {
    const file = path.join(root, versionRef('done', 'journal/active.jsonl'));
    await writeFile(file, await readFile(file));
  }],
  ['a removed snapshot', (root) => unlink(path.join(root, versionRef('done', 'snapshot.json')))],
  ['a corrupt snapshot', (root) => writeFile(path.join(root, versionRef('done', 'snapshot.json')), 'x\n')],
  ['a rewritten plan.json', async (root) => {
    const file = path.join(root, versionRef('done', 'plan.json'));
    await writeFile(file, await readFile(file));
  }],
  ['a new revision.json', (root) => writeFile(path.join(root, versionRef('done', 'revision.json')), '{}\n')],
  ['a changed validator fingerprint', async (root) => {
    const lines = await cacheLines(root);
    lines[0] = JSON.stringify({ ...JSON.parse(lines[0]), fingerprint: 'other-code' });
    await writeFile(cacheFile(root), gzipSync(lines.join('\n')));
  }],
]) {
  test(`${name} is a miss: the artifacts are read again`, async (context) => {
    const root = await warm(context);
    await change(root);
    assert.equal(await title(root), 'T1');
  });
}

test('an edit inside a sealed segment directory is a miss', async (context) => {
  const root = await workspace(context);
  await complete(root);
  const segment = path.join(root, versionRef('done', 'journal/sealed'));
  await mkdir(segment);
  resetTodoStoreReadCache();
  await read(root);
  await markCache(root);
  resetTodoStoreReadCache();
  assert.equal(await title(root), 'from-cache');
  await writeFile(path.join(segment, 'not-a-segment'), 'x');
  resetTodoStoreReadCache();
  await assert.rejects(read(root), { code: 'STORE_CORRUPT' });
});

test('a plan-scoped append by another writer is seen, warm memo included', async (context) => {
  const root = await workspace(context);
  await complete(root, 'source');
  assert.deepEqual((await member(root, 'open')).plan_scoped.events, []);
  await edge(root, 'open');
  assert.equal((await member(root, 'open')).plan_scoped.events.length, 1);
});

test('a write reopens a cached closed plan with its journal loaded from disk', async (context) => {
  const root = await warm(context);
  await append(root, 'done', 'reopen', { reason: 'again', override_reason: null });
  const reopened = await member(root);
  assert.equal(reopened.tasks[0].status, 'pending');
  assert.deepEqual(reopened.journal.events.map(({ kind }) => kind), ['plan_genesis', 'start', 'done', 'reopen']);
});

test('a connection change on a cached member keeps the existing plan-scoped bytes', async (context) => {
  const root = await warm(context, { withEdge: true });
  const file = path.join(root, versionRef('done', 'journal/plan-scoped.jsonl'));
  const before = await readFile(file, 'utf8');
  assert.equal((await member(root)).plan_scoped.activeBytes, undefined, 'hydrated without the bytes');
  resetTodoStoreReadCache();
  const { results } = await applyTodoConnectionChanges({ repoRoot: root, now: NOW, actor: ACTOR, changes: [
    { from: foreign, to: ref('done', 'T1'), change: { kind: 'removed', reason: 'target_retired' } }] });
  assert.deepEqual(results.map(({ status }) => status), ['applied']);
  const after = await readFile(file, 'utf8');
  assert.ok(after.startsWith(before) && after.length > before.length);
});

test('persistReceipts:false reads the cache and never creates or changes it', async (context) => {
  const root = await workspace(context);
  await complete(root);
  await rm(path.join(root, '.lattice/generated'), { recursive: true, force: true });
  resetTodoStoreReadCache();
  await read(root, { persistReceipts: false });
  await assert.rejects(lstat(cacheFile(root)), { code: 'ENOENT' });
  await read(root);
  await markCache(root);
  const before = await lstat(cacheFile(root), { bigint: true });
  resetTodoStoreReadCache();
  assert.equal(await title(root, { persistReceipts: false }), 'from-cache');
  await unlink(path.join(root, versionRef('done', 'snapshot.json')));
  await read(root, { persistReceipts: false });
  assert.equal((await lstat(cacheFile(root), { bigint: true })).mtimeNs, before.mtimeNs);
});

test('a corrupt or symlinked cache is a miss, and nothing is written through a symlinked directory', async (context) => {
  const root = await warm(context);
  await writeFile(cacheFile(root), 'not gzip');
  assert.equal(await title(root), 'T1');
  await markCache(root);
  const outside = await mkdtemp(path.join(tmpdir(), 'lattice-read-cache-outside-'));
  context.after(() => rm(outside, { recursive: true, force: true }));
  await writeFile(path.join(outside, 'closed.json.gz'), await readFile(cacheFile(root)));
  await unlink(cacheFile(root));
  await symlink(path.join(outside, 'closed.json.gz'), cacheFile(root));
  resetTodoStoreReadCache();
  assert.equal(await title(root), 'T1', 'a symlinked file is not followed');
  await rm(path.dirname(cacheFile(root)), { recursive: true });
  const target = path.join(outside, 'directory');
  await mkdir(target);
  await symlink(target, path.dirname(cacheFile(root)));
  resetTodoStoreReadCache();
  assert.equal(await title(root), 'T1');
  await assert.rejects(lstat(path.join(target, 'closed.json.gz')), { code: 'ENOENT' });
});
