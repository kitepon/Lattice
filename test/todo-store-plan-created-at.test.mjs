// s2-plan-created-at: the member read model carries the plan's creation time, unchanged by every revision.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fixtureArgv } from './support/todo-add-fixture.mjs';

import { readTodoPlanCreatedAt, readTodoStore } from '../src/todo-store.mjs';

const CLI = path.resolve(import.meta.dirname, '../bin/lattice.mjs');
const CACHE = '.lattice/generated/store-plan-created-at';

function run(cwd, agent, args) {
  const result = spawnSync(process.execPath, fixtureArgv(CLI, args), { cwd, encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1', LATTICE_DASHBOARD_AUTOSTART: '0', LATTICE_RUNTIME_ERROR_REPORTING: '0',
      LATTICE_TODO_ACTOR_HOST: 'fixture', LATTICE_TODO_ACTOR_SESSION: 'fixture', LATTICE_TODO_ACTOR_AGENT: agent } });
  assert.equal(result.status, 0, `${args.join(' ')}\n${result.stderr}\n${result.stdout}`);
  return JSON.parse(result.stdout);
}

const add = (root, id) => run(root, 'worker', ['todo', 'add', '--plan', 'work', '--task', id, '--title', id,
  '--phase', 'p1', '--lane', 'bot-c', '--design-memo', 'NO_PLAN', '--reason', 'test']);
const pause = () => new Promise((resolve) => setTimeout(resolve, 15));

async function fixtureRoot(context) {
  const root = await mkdtemp(path.join(tmpdir(), 'lattice-created-at-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '--quiet'], { cwd: root, stdio: 'pipe' });
  await writeFile(path.join(root, 'plan.json'), JSON.stringify({
    schema: 'lattice.plan_create_input.v5', plan_key: 'work', phases: [{ phase_id: 'p1', title: 'phase' }],
    tasks: [{ task_id: 'a', title: 'a', phase_id: 'p1', lane: 'bot-c', kind: 'task', design_memo: 'NO_PLAN' }], hard_dependencies: [],
  }));
  run(root, 'creator', ['plan', 'create', '--input', 'plan.json']);
  return root;
}

const member = async (root, options = {}) => (await readTodoStore({ repoRoot: root, ...options })).members[0];

test('plan_created_at survives revisions and a lost cache', async (context) => {
  const root = await fixtureRoot(context);
  const first = await member(root);
  const created = first.plan_created_at;
  assert.equal(created, first.journal.events[0].recorded_at);
  await pause(); add(root, 'b');
  await pause(); add(root, 'c');
  const revised = await member(root);
  assert.ok(revised.journal.events[0].recorded_at > created, 'the current version starts later');
  assert.equal(revised.plan_created_at, created);
  assert.equal(JSON.parse(await readFile(path.join(root, CACHE, 'work.json'), 'utf8')).created_at, created);
  await rm(path.join(root, CACHE), { recursive: true });
  assert.equal((await member(root)).plan_created_at, created, 'a miss walks the retained versions again');
});

test('a read with persistReceipts:false writes no cache', async (context) => {
  const root = await fixtureRoot(context);
  await pause(); add(root, 'b');
  await rm(path.join(root, CACHE), { recursive: true, force: true });
  const read = await member(root, { persistReceipts: false });
  assert.ok(typeof read.plan_created_at === 'string');
  assert.equal(await stat(path.join(root, CACHE)).then(() => true, () => false), false);
});

test('a v1 without plan_genesis uses its first event; a chain that cannot reach v1 gives the oldest time reached; no dated event is null', async (context) => {
  const root = await fixtureRoot(context);
  const base = await member(root);
  const start = { kind: 'start', recorded_at: '2026-01-01T00:00:00.000Z', actor: { agent: 'worker' }, payload: {} };
  assert.equal(await readTodoPlanCreatedAt({ repoRoot: root, member: { ...base, journal: { events: [start] } } }), start.recorded_at);
  assert.equal(await readTodoPlanCreatedAt({ repoRoot: root, member: { ...base, journal: { events: [] } } }), null);
  await pause(); add(root, 'b');
  const revised = await member(root);
  await rm(path.join(root, CACHE), { recursive: true, force: true });
  const lost = { ...revised, plan: { ...revised.plan, predecessor_plan_digest: 'f'.repeat(64) } };
  assert.equal(await readTodoPlanCreatedAt({ repoRoot: root, member: lost }), revised.journal.events[0].recorded_at);
});
