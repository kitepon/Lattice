// persistReceipts:false reads a store without writing .lattice/generated/store-verified/receipts.json (no mtime reset on dormant repos).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createTodoStoreCache } from '../src/todo-store-cache.mjs';
import { createTodoStoreWriter, initializeTodoStore } from '../src/todo-store.mjs';
import { TODO_RECEIPTS_REF } from '../src/todo-verified-receipts.mjs';

const NOW = '2026-07-26T00:00:00.000Z';
const ACTOR = Object.freeze({ host: 'host-1', session: 'session-1', agent: 'agent-1' });

async function workspace(context) {
  const root = await mkdtemp(path.join(tmpdir(), 'lattice-ro-receipts-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '--quiet'], { cwd: root });
  await initializeTodoStore({
    repoRoot: root, writer: createTodoStoreWriter({ caller: 'g4-migration' }),
    projectId: 'project-1', repositories: [{ repo_id: 'self', path: '.' }],
    plans: [{ plan: { schema: 'lattice.todo_plan.v1', project_id: 'project-1', plan_key: 'alpha', plan_version: 'v1',
      predecessor_plan_digest: null, tasks: [{ task_id: 'T1', title: 'T1', lane: 'main', narrative_ref: null, compile_binding: null }],
      hard_dependencies: [], joins: [] }, genesis: { actor: ACTOR, recorded_at: NOW } }], now: NOW,
  });
  return root;
}

// A fresh process starts with empty in-memory accepted keys, like a dashboard startup.
const freshRead = (expression) => execFileSync(process.execPath, ['--input-type=module', '-e', `
import { readTodoStoreStable } from ${JSON.stringify(new URL('../src/todo-store.mjs', import.meta.url).href)};
import { createTodoStoreCache } from ${JSON.stringify(new URL('../src/todo-store-cache.mjs', import.meta.url).href)};
${expression}
`], { encoding: 'utf8' });

const exists = (root) => stat(path.join(root, TODO_RECEIPTS_REF)).then(() => true, () => false);

test('persistReceipts:false reads the store and writes no receipts.json; default writes it', async (context) => {
  const root = await workspace(context);
  const repo = JSON.stringify(root);
  await rm(path.join(root, TODO_RECEIPTS_REF), { force: true });
  freshRead(`await readTodoStoreStable({ repoRoot: ${repo}, persistReceipts: false });`);
  assert.equal(await exists(root), false);
  freshRead(`await createTodoStoreCache({ persistReceipts: false }).read(${repo});`);
  assert.equal(await exists(root), false);
  freshRead(`await readTodoStoreStable({ repoRoot: ${repo} });`);
  assert.equal(await exists(root), true, 'default keeps writing receipts');
});

test('the cache forwards persistReceipts to readStable (default true)', async (context) => {
  const root = await workspace(context);
  const seen = [];
  const readStable = async (options) => { seen.push(options.persistReceipts); return {}; };
  await createTodoStoreCache({ readStable }).read(root);
  await createTodoStoreCache({ readStable, persistReceipts: false }).read(root);
  assert.deepEqual(seen, [true, false]);
});
