// Rows of finished tasks survive a witness set rewrite (docs/architecture/dfd-witness-declare.md).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { canonicalizeTodoArtifact, todoSelfDigest } from '../src/todo-contracts.mjs';
import { TODO_WITNESS_SET_SCHEMA } from '../src/todo-independence-contracts.mjs';
import {
  createTodoStoreWriter, initializeTodoStore, readTodoWitnessDone, writeTodoWitnessSet,
} from '../src/todo-store.mjs';
import { appendTodoEvent } from './helpers/todo-authoring-store.mjs';

const NOW = '2026-07-26T00:00:00.000Z';
const ACTOR = Object.freeze({ host: 'host-1', session: 'session-1', agent: 'agent-1' });
const SET = '.lattice/todo/witness/main.json';
const KEPT = '.lattice/todo/witness-done/main.json';
const task = (taskId) => ({ task_id: taskId, title: taskId, lane: 'main', narrative_ref: null, compile_binding: null });

async function workspace(context) {
  const root = await mkdtemp(path.join(tmpdir(), 'lattice-witness-done-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '--quiet'], { cwd: root });
  await initializeTodoStore({
    repoRoot: root, writer: createTodoStoreWriter({ caller: 'g4-migration' }),
    projectId: 'project-1', repositories: [{ repo_id: 'self', path: '.' }],
    plans: [{
      plan: {
        schema: 'lattice.todo_plan.v1', project_id: 'project-1', plan_key: 'main', plan_version: 'v1',
        predecessor_plan_digest: null, tasks: [task('T1'), task('T2')], hard_dependencies: [], joins: [],
      },
      genesis: { actor: ACTOR, recorded_at: NOW },
    }], now: NOW,
  });
  return root;
}

async function finish(root, taskId) {
  const bytes = 'verified\n';
  await writeFile(path.join(root, 'evidence.txt'), bytes);
  const oid = execFileSync('git', ['hash-object', '-w', 'evidence.txt'], { cwd: root, encoding: 'utf8' }).trim();
  const evidence = { evidence_id: `done-${taskId}`, repo_id: 'self', path: 'evidence.txt', git_blob_oid: oid,
    content_digest: createHash('sha256').update(bytes).digest('hex'), media_type: 'text/plain', anchor_digest: null };
  for (const [kind, payload] of [['start', { override_reason: null }], ['done', { evidence }]]) {
    await appendTodoEvent({
      repoRoot: root, writer: createTodoStoreWriter({ caller: 'g5-authoring' }), planKey: 'main', now: NOW,
      event: { kind, task_id: taskId, actor: ACTOR, recorded_at: NOW, payload },
    });
  }
}

const row = (file) => ({
  owns: [{ kind: 'path', target: file }], reads: ['README.md'], writes: [file], resources: [], state_effects: [],
  sensor_provenance: { queries: [] }, affected_tests: [], unknowns: [],
});
async function record(root, rows) {
  const witnessSet = {
    schema: TODO_WITNESS_SET_SCHEMA, project_id: 'project-1', plan_key: 'main', capacity: { executors: 2 },
    sensor_query_set: { queries: [{ id: 'q-status', operation: 'status' }] }, manual_witness: rows, witness_set_digest: '',
  };
  witnessSet.witness_set_digest = todoSelfDigest(witnessSet, 'witness_set_digest');
  await writeTodoWitnessSet({ repoRoot: root, witnessSet });
}
const kept = async (root) => (await readTodoWitnessDone({ repoRoot: root, planKey: 'main' }))?.tasks ?? null;
const paths = (file) => ({ owns: [file], reads: ['README.md'], writes: [file] });
async function plant(root, ref, text) {
  await mkdir(path.dirname(path.join(root, ref)), { recursive: true });
  await writeFile(path.join(root, ref), text);
}

test('only finished rows that leave the set are kept, the later one replacing the earlier', async (context) => {
  const root = await workspace(context);
  await record(root, { T1: row('a.mjs'), T2: row('b.mjs') });
  await record(root, { T1: row('a.mjs') });
  assert.equal(await kept(root), null, 'an unfinished row that is withdrawn is not kept');
  await finish(root, 'T1');
  await record(root, { T2: row('b.mjs') });
  assert.deepEqual(await kept(root), { T1: paths('a.mjs') });
  await finish(root, 'T2');
  await record(root, { T1: row('c.mjs') });
  assert.deepEqual(await kept(root), { T1: paths('a.mjs'), T2: paths('b.mjs') });
  await record(root, { T2: row('b.mjs') });
  assert.deepEqual(await kept(root), { T1: paths('c.mjs'), T2: paths('b.mjs') });
});

test('a damaged or newer kept file refuses only the write that would add to it', async (context) => {
  const root = await workspace(context);
  await record(root, { T1: row('a.mjs'), T2: row('b.mjs') });
  await finish(root, 'T1');
  for (const [text, code] of [
    ['{\n', 'INVALID_TODO_WITNESS_DONE'],
    [`${canonicalizeTodoArtifact({ schema: 'lattice.todo_witness_done.v2' })}\n`, 'UNSUPPORTED_SCHEMA'],
  ]) {
    await plant(root, KEPT, text);
    await record(root, { T1: row('a.mjs') });
    await record(root, { T1: row('a.mjs'), T2: row('b.mjs') });
    const before = await readFile(path.join(root, SET), 'utf8');
    await assert.rejects(record(root, { T2: row('b.mjs') }), { code });
    assert.equal(await readFile(path.join(root, SET), 'utf8'), before);
    assert.equal(await readFile(path.join(root, KEPT), 'utf8'), text);
    await assert.rejects(readTodoWitnessDone({ repoRoot: root, planKey: 'main' }), { code });
  }
});

test('a damaged recorded set is repaired by a rewrite; a newer one is refused', async (context) => {
  const root = await workspace(context);
  await plant(root, SET, '{\n');
  await record(root, { T1: row('a.mjs') });
  await plant(root, SET, `${canonicalizeTodoArtifact({ schema: 'lattice.todo_witness_set.v99' })}\n`);
  await assert.rejects(record(root, { T1: row('a.mjs') }), { code: 'UNSUPPORTED_SCHEMA' });
});
