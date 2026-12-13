// dfd-todo-cause.md: the five scenarios of `lattice todo cause` and the task_kind / has_cause / cause_mode projection.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { deriveTaskCause } from '../src/todo-cause.mjs';

const CLI = path.resolve(import.meta.dirname, '..', 'bin', 'lattice.mjs');
const ENV = { ...process.env, LATTICE_DASHBOARD_AUTOSTART: '0', LATTICE_TODO_ACTOR_HOST: 'h1',
  LATTICE_TODO_ACTOR_SESSION: 's1', LATTICE_TODO_ACTOR_AGENT: 'bot-test' };
const PURPOSE = 'Reach a verified state the next step can build on';

function run(cwd, args) {
  const res = spawnSync(process.execPath, [CLI, ...args], { cwd, env: ENV, encoding: 'utf8' });
  return { status: res.status, out: res.stdout.trim() ? JSON.parse(res.stdout) : null,
    err: res.stderr.trim() ? JSON.parse(res.stderr.trim().split('\n').at(-1)) : null, raw: res.stderr };
}

async function repo(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lattice-todo-cause-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  spawnSync('git', ['init', '-q'], { cwd: root });
  const task = (task_id, kind) => ({ task_id, purpose: PURPOSE, title: task_id, kind, phase_id: 'ph1', design_memo: 'memo' });
  await writeFile(path.join(root, 'plan.json'), JSON.stringify({ plan_key: 'p1', phases: [{ phase_id: 'ph1', title: 'Phase 1' }],
    tasks: [task('bug1', 'bug'), task('bug2', 'bug'), task('norm', 'task')] }));
  const created = run(root, ['plan', 'create', '--input', 'plan.json', '--json']);
  assert.equal(created.status, 0, created.raw);
  return root;
}

const fields = ({ task_kind, has_cause, cause_mode }) => ({ task_kind, has_cause, cause_mode });

const todo = (root, ...args) => run(root, ['todo', ...args]);

test('1+5. start reports task_kind/has_cause/cause_mode; a normal task is "task", false, null', async (t) => {
  const root = await repo(t);
  const started = todo(root, 'start', '--plan', 'p1', '--task', 'bug1');
  assert.equal(started.status, 0, started.raw);
  assert.deepEqual(fields(started.out), { task_kind: 'bug', has_cause: false, cause_mode: null });
  const own = run(root, ['session-context', '--json']).out.turn.own;
  assert.deepEqual(fields(own[0]), { task_kind: 'bug', has_cause: false, cause_mode: null });
  const norm = todo(root, 'start', '--plan', 'p1', '--task', 'norm');
  assert.deepEqual(fields(norm.out), { task_kind: 'task', has_cause: false, cause_mode: null });
  assert.deepEqual(fields(todo(root, 'show', '--plan', 'p1', '--task', 'norm', '--json').out), { task_kind: 'task', has_cause: false, cause_mode: null });
  assert.deepEqual(fields(todo(root, 'retract', '--plan', 'p1', '--task', 'norm', '--reason', 'r').out), { task_kind: 'task', has_cause: false, cause_mode: null });
});

test('2. --cause records the canonical note; show, session-context and done then report it', async (t) => {
  const root = await repo(t);
  assert.equal(todo(root, 'start', '--plan', 'p1', '--task', 'bug1').status, 0);
  const cause = todo(root, 'cause', '--plan', 'p1', '--task', 'bug1', '--cause', 'parser drops the last token (trace: lex.mjs:40)', '--json');
  assert.equal(cause.status, 0, cause.raw);
  assert.equal(cause.out.schema, 'lattice.todo_cause_result.v1');
  assert.deepEqual({ kind: cause.out.kind, ...fields(cause.out), followup_task: cause.out.followup_task },
    { kind: 'cause', task_kind: 'bug', has_cause: true, cause_mode: 'cause', followup_task: null });
  assert.match(cause.out.note_digest, /^[0-9a-f]{64}$/u);
  const shown = todo(root, 'show', '--plan', 'p1', '--task', 'bug1', '--json').out;
  assert.deepEqual(fields(shown), { task_kind: 'bug', has_cause: true, cause_mode: 'cause' });
  assert.equal(shown.note_context.notes.at(-1).body, '原因: parser drops the last token (trace: lex.mjs:40)');
  assert.deepEqual(fields(run(root, ['session-context', '--json']).out.turn.own[0]), { task_kind: 'bug', has_cause: true, cause_mode: 'cause' });
  const done = todo(root, 'done', '--plan', 'p1', '--task', 'bug1', '--message', 'fixed');
  assert.equal(done.status, 0, done.raw);
  assert.deepEqual(fields(done.out), { task_kind: 'bug', has_cause: true, cause_mode: 'cause' });
});

test('3. --mitigation needs an open bug followup that is not the task itself', async (t) => {
  const root = await repo(t);
  const args = (followup) => ['cause', '--plan', 'p1', '--task', 'bug1', '--mitigation', 'revert the flag', '--followup', followup];
  assert.equal(todo(root, 'start', '--plan', 'p1', '--task', 'bug1').status, 0);
  for (const [followup, reason] of [['p1/bug1', 'followup_is_self'], ['p1/missing', 'followup_not_found'], ['p1/norm', 'followup_not_bug']]) {
    const refused = todo(root, ...args(followup));
    assert.equal(refused.status, 1, followup);
    assert.equal(refused.err.detail.reason ?? refused.err.message, reason);
  }
  assert.equal(todo(root, 'start', '--plan', 'p1', '--task', 'bug2').status, 0);
  assert.equal(todo(root, 'done', '--plan', 'p1', '--task', 'bug2', '--message', 'x').status, 0);
  assert.equal(todo(root, ...args('p1/bug2')).err.detail.reason, 'followup_not_open');
  assert.equal(todo(root, 'reopen', '--plan', 'p1', '--task', 'bug2', '--reason', 'again').status, 0);
  const ok = todo(root, ...args('p1/bug2'));
  assert.equal(ok.status, 0, ok.raw);
  assert.deepEqual({ ...fields(ok.out), followup_task: ok.out.followup_task }, { task_kind: 'bug', has_cause: true, cause_mode: 'mitigation', followup_task: 'p1/bug2' });
  assert.deepEqual(fields(todo(root, 'show', '--plan', 'p1', '--task', 'bug1', '--json').out), { task_kind: 'bug', has_cause: true, cause_mode: 'mitigation' });
});

test('4. refuses a normal task, placeholder or blank text, and mixed or missing modes', async (t) => {
  const root = await repo(t);
  const cause = (...extra) => todo(root, 'cause', '--plan', 'p1', '--task', 'bug1', ...extra);
  const normal = todo(root, 'cause', '--plan', 'p1', '--task', 'norm', '--cause', 'whatever it was');
  assert.equal(normal.err.code, 'NOT_A_BUG_TASK');
  for (const text of ['NO_PLAN', '<upstream cause>', '   ']) {
    assert.equal(cause('--cause', text).err.detail.reason === undefined, false, text);
    assert.equal(cause('--cause', text).status !== 0, true, text);
  }
  assert.equal(cause('--cause', 'real cause', '--mitigation', 'x', '--followup', 'p1/bug2').err.detail.reason, 'cause_flags_exclusive');
  assert.equal(cause().err.detail.reason, 'cause_flags_exclusive');
  assert.equal(cause('--mitigation', 'stopgap').err.detail.reason, 'mitigation_needs_followup');
  assert.deepEqual(fields(todo(root, 'show', '--plan', 'p1', '--task', 'bug1', '--json').out), { task_kind: 'bug', has_cause: false, cause_mode: null });
});

test('deriveTaskCause reads the newest task note, ignores plan notes, and matches the canonical lines only', () => {
  const note = (body, scope = 'task') => ({ scope, body });
  assert.deepEqual(deriveTaskCause({ notes: [] }), { has_cause: false, cause_mode: null, followup_task: null });
  assert.equal(deriveTaskCause({ history: [note('原因: x', 'plan')] }).has_cause, false);
  assert.equal(deriveTaskCause({ history: [note('原因: ')] }).has_cause, false);
  assert.deepEqual(deriveTaskCause({ history: [note('止血: stopgap / 根治工程: p/t')] }),
    { has_cause: true, cause_mode: 'mitigation', followup_task: 'p/t' });
  assert.equal(deriveTaskCause({ context: { notes: [note('notes\n原因: y')] } }).cause_mode, 'cause');
});
