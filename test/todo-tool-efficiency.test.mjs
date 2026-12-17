// dfd-tool-efficiency-20261217.md: C1-code (open-plan cross_plan_findings), B12 (repeatable todo note --message), D4 (todo done --note).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { projectTodoStatus, TODO_STATUS_DISPATCH_ONLY, validateTodoStatusResult } from '../src/todo-status.mjs';
import { readTodoStore } from '../src/todo-store.mjs';

const CLI = path.resolve(import.meta.dirname, '..', 'bin', 'lattice.mjs');
const ENV = { ...process.env, LATTICE_DASHBOARD_AUTOSTART: '0', LATTICE_TODO_ACTOR_HOST: 'h1',
  LATTICE_TODO_ACTOR_SESSION: 's1', LATTICE_TODO_ACTOR_AGENT: 'bot-test' };
const PURPOSE = 'Reach a verified state the next step can build on';

function run(cwd, args) {
  const res = spawnSync(process.execPath, [CLI, ...args], { cwd, env: ENV, encoding: 'utf8' });
  return { status: res.status, out: res.stdout.trim() ? JSON.parse(res.stdout) : null, raw: res.stderr };
}
const todo = (root, ...args) => run(root, ['todo', ...args]);

async function repo(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lattice-tool-eff-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  spawnSync('git', ['init', '-q'], { cwd: root });
  const task = (task_id, kind) => ({ task_id, purpose: PURPOSE, title: task_id, kind, phase_id: 'ph1', design_memo: 'memo' });
  await writeFile(path.join(root, 'plan.json'), JSON.stringify({ plan_key: 'p1', phases: [{ phase_id: 'ph1', title: 'Phase 1' }],
    tasks: [task('bug1', 'bug'), task('norm', 'task')] }));
  const created = run(root, ['plan', 'create', '--input', 'plan.json', '--json']);
  assert.equal(created.status, 0, created.raw);
  return root;
}
const bodies = (root, taskId) => todo(root, 'note', 'list', '--plan', 'p1', '--task', taskId, '--json').out.notes.map(({ body }) => body);

test('C1: session-context lists only open-plan findings, keeps total exact and counts the omitted ones', async (t) => {
  const root = await repo(t);
  const store = await readTodoStore({ repoRoot: root });
  const finding = (owner, taskId) => ({ owner_plan_key: owner, event_digest: null, side: 'to', reason: 'endpoint_missing',
    ref: { project_id: store.project_id, plan_key: owner, task_id: taskId } });
  const model = { ...store, cross_plan_findings: [finding('p1', 'a'), finding('p1', 'b'), finding('gone', 'c')] };
  const open = () => new Map([['p1', { plan_key: 'p1', open_count: 0, startable_ids: [], in_progress_ids: [] }]]);
  const filtered = projectTodoStatus(model, TODO_STATUS_DISPATCH_ONLY, open());
  assert.equal(filtered.cross_plan_findings.total, 3);
  assert.equal(filtered.cross_plan_findings.entries.length, 2);
  assert.equal(filtered.cross_plan_findings.omitted_closed_count, 1);
  assert.ok(validateTodoStatusResult(filtered));
  const all = projectTodoStatus(model, TODO_STATUS_DISPATCH_ONLY);
  assert.equal(all.cross_plan_findings.entries.length, 3);
  assert.equal('omitted_closed_count' in all.cross_plan_findings, false);
  const none = projectTodoStatus({ ...model, cross_plan_findings: [finding('p1', 'a')] }, TODO_STATUS_DISPATCH_ONLY, open());
  assert.deepEqual(Object.keys(none.cross_plan_findings), ['total', 'entries']);
});

test('B12: repeated --message is one ordered batch; one --message keeps the old shape; --supersedes/--input refuse', async (t) => {
  const root = await repo(t);
  const many = todo(root, 'note', '--plan', 'p1', '--task', 'norm', '--message', 'first', '--message', 'second');
  assert.equal(many.status, 0, many.raw);
  assert.deepEqual(many.out.events.map(({ body }) => body), ['first', 'second']);
  assert.deepEqual(many.out.event, many.out.events[1]);
  assert.deepEqual(bodies(root, 'norm').sort(), ['first', 'second']);
  const one = todo(root, 'note', '--plan', 'p1', '--task', 'norm', '--message', 'solo');
  assert.equal(one.status, 0, one.raw);
  assert.equal('events' in one.out, false);
  const digest = many.out.event.event_digest;
  for (const extra of [['--supersedes', digest], ['--input', 'plan.json']]) {
    const refused = todo(root, 'note', '--plan', 'p1', '--task', 'norm', '--message', 'a', '--message', 'b', ...extra);
    assert.notEqual(refused.status, 0);
  }
  assert.equal(bodies(root, 'norm').length, 3);
});

test('D4: done --note writes the note with the done; a repeated done reports --note not recorded', async (t) => {
  const root = await repo(t);
  assert.equal(todo(root, 'start', '--plan', 'p1', '--task', 'norm').status, 0);
  const done = todo(root, 'done', '--plan', 'p1', '--task', 'norm', '--message', 'evidence', '--note', 'handoff');
  assert.equal(done.status, 0, done.raw);
  assert.equal(done.out.note_event.body, 'handoff');
  assert.deepEqual(bodies(root, 'norm'), ['handoff']);
  const again = todo(root, 'done', '--plan', 'p1', '--task', 'norm', '--message', 'evidence', '--note', 'handoff');
  assert.equal(again.status, 0, again.raw);
  assert.equal(again.out.unchanged, true);
  assert.deepEqual(again.out.not_recorded, ['--note']);
  assert.equal('note_event' in again.out, false);
  assert.deepEqual(bodies(root, 'norm'), ['handoff']);
});

test('D4: --note never states a bug cause; a blank --note refuses; neither commits the done', async (t) => {
  const root = await repo(t);
  assert.equal(todo(root, 'start', '--plan', 'p1', '--task', 'bug1').status, 0);
  for (const note of ['原因: upstream mechanism and evidence', '止血: stopgap / 根治工程: p1/norm']) {
    const refused = todo(root, 'done', '--plan', 'p1', '--task', 'bug1', '--message', 'done', '--note', note);
    assert.notEqual(refused.status, 0);
    assert.match(refused.raw, /note_states_cause/u);
  }
  assert.notEqual(todo(root, 'done', '--plan', 'p1', '--task', 'bug1', '--note', ' ').status, 0);
  const shown = todo(root, 'show', '--plan', 'p1', '--task', 'bug1', '--json').out;
  assert.equal(shown.has_cause, false);
  assert.deepEqual(bodies(root, 'bug1'), []);
  const ok = todo(root, 'done', '--plan', 'p1', '--task', 'bug1', '--message', 'done', '--note', 'plain handoff');
  assert.equal(ok.status, 0, ok.raw);
  assert.equal(ok.out.has_cause, false);
});
