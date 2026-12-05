// F5 (perf phase 2): appendTodoNotes leaves the bytes that one appendTodoNote per note leaves.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { TODO_LIMITS } from '../src/todo-contracts.mjs';
import { appendTodoNote, appendTodoNotes, readTodoNoteEvents } from '../src/todo-note-store.mjs';
import { buildTodoPlan, createTodoStoreWriter, initializeTodoStore } from '../src/todo-store.mjs';

const actor = { host: 'host', session: 'session', agent: 'fixture' };
const base = { projectId: 'project', planKey: 'main', planVersion: 'v1' };

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'lattice-note-batch-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '--quiet'], { cwd: root });
  const plan = buildTodoPlan({
    schema: 'lattice.todo_plan.v4', project_id: 'project', plan_key: 'main', plan_version: 'v1', predecessor_plan_digest: null,
    tasks: ['a', 'b'].map((task_id) => ({ task_id, title: task_id, lane: 'main', narrative_ref: null, narrative_anchor: null,
      compile_binding: null, parent_task_id: null, phase_id: 'phase' })),
    phases: [{ phase_id: 'phase', title: 'Phase', gate_policy: 'heavy', predecessor_phase_ids: [], required_evidence_slots: ['gate'] }],
    hard_dependencies: [], joins: [],
  });
  await initializeTodoStore({ repoRoot: root, writer: createTodoStoreWriter({ caller: 'g4-migration' }), projectId: 'project',
    repositories: [{ repo_id: 'self', path: '.' }], plans: [{ plan, genesis: { actor, recorded_at: '2026-11-07T00:00:00.000Z' } }] });
  return root;
}

const note = (index, taskId, size = 40) => ({ taskId, actor, recordedAt: `2026-11-07T00:00:${String(((index % 60) + 60) % 60).padStart(2, '0')}.000Z`,
  body: `n${index} `.padEnd(size, 'x') });
const single = (root, item) => appendTodoNote({ repoRoot: root, ...base, ...item, supersedes: null, eligibleSupersedes: [] });
const tree = async (root) => {
  const out = new Map();
  const walk = async (directory) => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) await walk(absolute); else out.set(path.relative(root, absolute), (await readFile(absolute)).toString('base64'));
    }
  };
  await walk(path.join(root, '.lattice/todo/notes')).catch((error) => { if (error?.code !== 'ENOENT') throw error; });
  return out;
};

test('one batch leaves the same bytes as one append per note, across task and plan chains and a segment rollover', async (t) => {
  const [one, many] = [await fixture(t), await fixture(t)];
  const big = TODO_LIMITS.noteBodyBytes;
  // 100 notes of 16 KB cross the 1 MiB segment limit of the task chain once; plan notes interleave.
  const notes = Array.from({ length: 100 }, (_, index) => (index % 9 === 4 ? note(index, null, 200) : note(index, index % 2 === 0 ? 'a' : 'b', big)));
  await single(one, note(-1, 'a'));
  await appendTodoNotes({ repoRoot: many, ...base, notes: [note(-1, 'a')] }); // a non-empty chain first
  for (const item of notes) await single(one, item);
  const events = await appendTodoNotes({ repoRoot: many, ...base, notes });
  assert.equal(events.length, 100);
  assert.deepEqual([...await tree(many)], [...await tree(one)]);
  assert.ok([...(await tree(one)).keys()].some((ref) => ref.includes('sealed')), 'the fixture must cross a segment');
  assert.deepEqual((await readTodoNoteEvents({ repoRoot: many, planKey: 'main' })).events.map(({ event_digest: d }) => d),
    (await readTodoNoteEvents({ repoRoot: one, planKey: 'main' })).events.map(({ event_digest: d }) => d));
  assert.deepEqual(await appendTodoNotes({ repoRoot: many, ...base, notes: [] }), []);
});

test('an invalid note anywhere in the batch writes nothing; a refused option is a TypeError', async (t) => {
  const root = await fixture(t);
  const before = await tree(root);
  const bad = [note(1, 'a'), note(2, 'b'), { ...note(3, 'a'), body: 'y'.repeat(TODO_LIMITS.noteBodyBytes + 1) }];
  await assert.rejects(appendTodoNotes({ repoRoot: root, ...base, notes: bad }), (error) => error instanceof TypeError);
  assert.deepEqual([...await tree(root)], [...before]);
  await assert.rejects(appendTodoNotes({ repoRoot: root, ...base, notes: [{ ...note(1, 'a'), supersedes: null }] }), TypeError);
  await assert.rejects(appendTodoNotes({ repoRoot: root, ...base, planKey: 'Bad Key', notes: [note(1, 'a')] }), TypeError);
});

test('a write failure reports durable_indices and leaves a chain that reads back as exactly those notes', { skip: process.platform === 'win32' }, async (t) => {
  const root = await fixture(t);
  const big = TODO_LIMITS.noteBodyBytes;
  await appendTodoNotes({ repoRoot: root, ...base, notes: Array.from({ length: 60 }, (_, index) => note(index, 'a', big)) });
  const sealed = path.join(root, '.lattice/todo/notes/main/sealed');
  await mkdir(sealed, { recursive: true });
  await chmod(sealed, 0o500); // the rollover cannot publish its segment
  t.after(() => chmod(sealed, 0o700).catch(() => {}));
  const more = Array.from({ length: 10 }, (_, index) => note(100 + index, 'a', big));
  const failure = await appendTodoNotes({ repoRoot: root, ...base, notes: more }).catch((error) => error);
  assert.ok(Array.isArray(failure.durable_indices) && failure.durable_indices.length > 0 && failure.durable_indices.length < 10);
  assert.deepEqual(failure.durable_indices, failure.durable_indices.map((_, at) => at), 'the notes before the rollover are the durable ones');
  const read = await readTodoNoteEvents({ repoRoot: root, planKey: 'main' });
  assert.equal(read.events.length, 60 + failure.durable_indices.length);
});
