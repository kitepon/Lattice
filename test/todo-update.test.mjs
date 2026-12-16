import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

// todo update: a pending task's title / design_memo through the light revision (Owner option B, 2026-12-08).
const BIN = path.resolve(import.meta.dirname, '../bin/lattice.mjs');
const GOAL = { purpose: '利用者が結果を受け取る。', outcome: '結果が届く。', acceptance: '届いたことを観測できる。' };
const task = (id, extra = {}) => ({ task_id: id, purpose: 'Reach a verified state the next step can build on', title: id, kind: 'task', design_memo: `${id}を作る。`, ...extra });
const result = (name) => ({ capability: `${name}の結果`, acceptance: `${name}を確認できる` });

async function repo(context) {
  const root = await mkdtemp(path.join(tmpdir(), 'lattice-update-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '--quiet'], { cwd: root });
  const run = (args) => {
    const out = spawnSync(process.execPath, [BIN, ...args], { cwd: root, encoding: 'utf8', env: { ...process.env,
      LATTICE_DASHBOARD_AUTOSTART: '0', LATTICE_RUNTIME_ERROR_REPORTING: '0', NO_COLOR: '1',
      LATTICE_TODO_ACTOR_HOST: 'fixture', LATTICE_TODO_ACTOR_SESSION: 'fixture', LATTICE_TODO_ACTOR_AGENT: 'fixture' } });
    return { status: out.status, out: out.stdout.trim() === '' ? null : JSON.parse(out.stdout),
      err: out.stderr.trim().startsWith('{') ? JSON.parse(out.stderr.trim().split('\n').pop()) : out.stderr };
  };
  const ok = (args) => { const r = run(args); assert.equal(r.status, 0, JSON.stringify(r.err)); return r.out; };
  const draft = async (name, value) => writeFile(path.join(root, name), JSON.stringify({ schema: 'lattice.plan_draft.v1', ...value }));
  return { root, run, ok, draft };
}
const taskOf = (plan, id) => plan.tasks.find(({ task_id: taskId }) => taskId === id);

test('plain plan: title and memo of a pending task change; in-progress sibling and edges are kept; refusals are typed', async (context) => {
  const { root, run, ok } = await repo(context);
  await writeFile(path.join(root, 'plan.json'), JSON.stringify({
    schema: 'lattice.plan_create_input.v7', plan_key: 'p', phases: [{ phase_id: 'ph', title: 'phase' }],
    tasks: ['A', 'B', 'C'].map((id) => ({ task_id: id, purpose: 'Reach a verified state the next step can build on', title: id, phase_id: 'ph', lane: 'bot-c', kind: 'task', design_memo: 'NO_PLAN' })),
    hard_dependencies: [{ from: { plan_key: 'p', task_id: 'A' }, to: { plan_key: 'p', task_id: 'B' } }] }));
  ok(['plan', 'create', '--input', 'plan.json']);
  ok(['todo', 'start', '--plan', 'p', '--task', 'C']);
  const updated = ok(['todo', 'update', '--plan', 'p', '--task', 'B', '--title', 'B build 249', '--design-memo', 'Use build 249.', '--reason', 'build 248 superseded']);
  assert.deepEqual(updated.updated, ['title', 'design_memo']);
  const plan = ok(['plan', 'show', 'p']);
  assert.equal(taskOf(plan, 'B').title, 'B build 249');
  assert.equal(taskOf(plan, 'B').design_memo, 'Use build 249.');
  assert.equal(taskOf(plan, 'C').state, 'in-progress');
  assert.deepEqual(plan.hard_dependencies.map(({ from, to }) => `${from.task_id}>${to.task_id}`), ['A>B']);
  // only one of the two fields is enough
  ok(['todo', 'update', '--plan', 'p', '--task', 'B', '--title', 'B build 250', '--reason', 'again']);
  assert.equal(taskOf(ok(['plan', 'show', 'p']), 'B').design_memo, 'Use build 249.');
  // refusals: in-progress, done, no field, blank field, missing reason
  assert.equal(run(['todo', 'update', '--plan', 'p', '--task', 'C', '--title', 'x', '--reason', 'r']).err.message, 'todo_update_requires_pending');
  ok(['todo', 'done', '--plan', 'p', '--task', 'C', '--message', 'done']);
  assert.equal(run(['todo', 'update', '--plan', 'p', '--task', 'C', '--title', 'x', '--reason', 'r']).err.message, 'todo_update_requires_pending');
  assert.equal(run(['todo', 'update', '--plan', 'p', '--task', 'B', '--reason', 'r']).err.message, 'todo_update_requires_field');
  assert.equal(run(['todo', 'update', '--plan', 'p', '--task', 'B', '--title', ' ', '--reason', 'r']).err.message, 'todo_update_requires_field');
  assert.notEqual(run(['todo', 'update', '--plan', 'p', '--task', 'B', '--title', 'x']).status, 0);
});

test('backchain-bound plan: the update keeps the binding and a follow-up plan backchain --draft stays valid', async (context) => {
  const { run, ok, draft } = await repo(context);
  await draft('base.json', { plan_key: 'ship', goal: GOAL, final: { task: task('goal'), result: result('goal') },
    steps: [{ before: 'goal', task: task('B'), result: result('B') }, { before: 'B', task: task('A'), result: result('A') }] });
  ok(['plan', 'backchain', '--draft', 'base.json']);
  ok(['todo', 'start', '--plan', 'ship', '--task', 'A']);
  const updated = ok(['todo', 'update', '--plan', 'ship', '--task', 'B', '--title', 'B v2', '--design-memo', 'B v2を作る。', '--reason', 'superseded']);
  assert.equal(updated.unchanged, false);
  const shown = ok(['plan', 'show', 'ship']);
  assert.equal(taskOf(shown, 'B').title, 'B v2');
  assert.equal(taskOf(shown, 'B').design_memo, 'B v2を作る。'); // F9: plan show strips the repeated 機能契約 footer
  assert.match(ok(['todo', 'show', '--plan', 'ship', '--task', 'B']).design_memo.markdown ?? '', /## 機能契約/u);
  assert.equal(taskOf(shown, 'A').state, 'in-progress');
  await draft('rev.json', { plan_key: 'ship', steps: [{ before: 'B', task: task('Z'), result: result('Z') }] });
  const next = run(['plan', 'backchain', '--draft', 'rev.json']);
  assert.equal(next.status, 0, JSON.stringify(next.err));
  const after = ok(['plan', 'show', 'ship']);
  assert.equal(taskOf(after, 'B').title, 'B v2');
  assert.ok(taskOf(after, 'Z'));
});
