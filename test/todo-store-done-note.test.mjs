import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { validateProspectiveEvent } from '../src/todo-readiness.mjs';
import { readTodoNoteEvents } from '../src/todo-note-store.mjs';
import { appendTodoEvent, createTodoStoreWriter, initializeTodoStore } from '../src/todo-store.mjs';

const NOW = '2026-08-09T00:00:00.000Z';
const ACTOR = { host: 'host-1', session: 'session-1', agent: 'agent-1' };

async function fixture(t) {
  const repoRoot = await mkdtemp(path.join(tmpdir(), 'lattice-done-note-'));
  t.after(() => rm(repoRoot, { recursive: true, force: true }));
  execFileSync('git', ['init', '--quiet'], { cwd: repoRoot });
  const bytes = Buffer.from('evidence\n');
  await writeFile(path.join(repoRoot, 'e.txt'), bytes);
  const oid = execFileSync('git', ['hash-object', '-w', 'e.txt'], { cwd: repoRoot, encoding: 'utf8' }).trim();
  const evidence = { evidence_id: 'e1', repo_id: 'self', path: 'e.txt', git_blob_oid: oid,
    content_digest: createHash('sha256').update(bytes).digest('hex'), media_type: 'text/plain', anchor_digest: null };
  await initializeTodoStore({ repoRoot, now: NOW, projectId: 'project-1',
    repositories: [{ repo_id: 'self', path: '.' }], writer: createTodoStoreWriter({ caller: 'g4-migration' }),
    plans: [{ plan: { schema: 'lattice.todo_plan.v1', project_id: 'project-1', plan_key: 'main',
      plan_version: 'v1', predecessor_plan_digest: null,
      tasks: [{ task_id: 'T1', title: 'T1', lane: 'main', narrative_ref: null, compile_binding: null }],
      hard_dependencies: [], joins: [] }, genesis: { actor: ACTOR, recorded_at: NOW } }] });
  const write = (event, extra = {}) => appendTodoEvent({ repoRoot, now: NOW, planKey: 'main',
    writer: createTodoStoreWriter({ caller: 'g5-authoring' }), validateProspectiveEvent,
    event: { actor: ACTOR, recorded_at: NOW, ...event }, ...extra });
  const start = (extra) => write({ kind: 'start', task_id: 'T1', payload: { override_reason: null } }, extra);
  const done = (extra) => write({ kind: 'done', task_id: 'T1', payload: { evidence } }, extra);
  const notes = async () => (await readTodoNoteEvents({ repoRoot, planKey: 'main' })).events;
  const journal = () => readFile(path.join(repoRoot, '.lattice/todo/plans/main/v1/journal/active.jsonl'));
  return { start, done, notes, journal };
}

test('done with a valid note commits both and returns note_event; without a note it is null', async (t) => {
  const { start, done, notes } = await fixture(t);
  await start();
  const result = await done({ note: { body: '完了メモ' } });
  assert.equal(result.event.kind, 'done');
  assert.equal(result.note_event.body, '完了メモ');
  assert.equal(result.note_event.task_id, 'T1');
  assert.deepEqual(await notes(), [result.note_event]);
  const t2 = await fixture(t);
  await t2.start();
  assert.equal((await t2.done()).note_event, null);
});

test('an invalid note refuses before the done is committed', async (t) => {
  const { start, done, notes, journal } = await fixture(t);
  await start();
  const before = await journal();
  for (const body of ['', 'x'.repeat(16_385), 'a\u0000b', 5]) {
    await assert.rejects(done({ note: { body } }), TypeError);
  }
  await assert.rejects(done({ note: { body: 'ok', extra: 1 } }), TypeError);
  assert.deepEqual(await journal(), before);
  assert.deepEqual(await notes(), []);
});

test('a refused done (pending task) and a note on a non-done event write zero notes', async (t) => {
  const { start, done, notes, journal } = await fixture(t);
  const before = await journal();
  await assert.rejects(done({ note: { body: 'n' } }), { code: 'TODO_TRANSITION_REFUSED' });
  assert.deepEqual(await journal(), before);
  assert.deepEqual(await notes(), []);
  await assert.rejects(start({ note: { body: 'n' } }), TypeError);
  assert.deepEqual(await journal(), before);
});
