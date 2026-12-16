import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { auditFindings } from '../src/todo-chart-audit.mjs';
import { readTodoStore } from '../src/todo-store-read.mjs';

// dfd-audit-fixes-f5-f7-f8-f9.md: F8 (optional goal on plan create) and F9 (compact plan show).
const BIN = path.resolve(import.meta.dirname, '../bin/lattice.mjs');
async function repo(context) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'lattice-create-goal-')));
  context.after(() => rm(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '--quiet'], { cwd: root });
  return root;
}
function run(root, args) {
  const out = spawnSync(process.execPath, [BIN, ...args], { cwd: root, encoding: 'utf8', env: {
    ...process.env, LATTICE_DASHBOARD_AUTOSTART: '0', LATTICE_RUNTIME_ERROR_REPORTING: '0', NO_COLOR: '1' } });
  return { status: out.status, out: out.stdout.trim() === '' ? null : JSON.parse(out.stdout),
    err: out.stderr.trim().startsWith('{') ? JSON.parse(out.stderr.trim().split('\n').pop()) : out.stderr };
}
const ok = (root, args) => { const r = run(root, args); assert.equal(r.status, 0, JSON.stringify(r.err)); return r.out; };
const task = (id, purpose) => ({ task_id: id, purpose, title: `Do ${id}`, kind: 'task', phase_id: 'p', design_memo: `${id}を作る。`, lane: 'main' });
const edge = (from, to) => ({ from: { task_id: from }, to: { task_id: to } });
const plan = (extra = {}) => ({ schema: 'lattice.plan_create_input.v7', plan_key: 'p', phases: [{ phase_id: 'p', title: 'phase' }],
  tasks: [task('a', '設計が確定し実装に入れる'), task('b', '実装が揃い検証に出せる'), task('c', '利用者が結果を受け取れる')],
  hard_dependencies: [edge('a', 'b'), edge('b', 'c')], ...extra });
const GOAL = { purpose: '利用者が迷わず使える', outcome: '機能が届く', acceptance: '利用者が結果を受け取れる' };
const write = async (root, value) => { await writeFile(path.join(root, 'plan.json'), JSON.stringify(value)); return 'plan.json'; };

test('plan create with goal binds the backchain: plan show has goal, compact purpose_chains, no repeated 機能契約, no goal_not_declared', async (context) => {
  const root = await repo(context);
  ok(root, ['plan', 'create', '--input', await write(root, plan({ goal: GOAL }))]);
  const shown = ok(root, ['plan', 'show', 'p']);
  assert.deepEqual({ ...shown.goal, required_feature_ids: undefined }, { ...GOAL, required_feature_ids: undefined });
  assert.deepEqual(shown.goal.required_feature_ids, ['f-c']);
  assert.deepEqual(Object.keys(shown.purpose_chains[0]).sort(), ['line', 'task_id']);
  assert.match(shown.purpose_chains[0].line, /\[a\] .* → \[b\] .* → \[c\]/u);
  for (const t of shown.tasks) assert.doesNotMatch(t.design_memo, /機能契約/u);
  const detail = ok(root, ['todo', 'show', '--plan', 'p', '--task', 'b']);
  assert.match(detail.design_memo.markdown ?? detail.design_memo, /機能契約/u);
  const findings = await auditFindings({ repoRoot: root, store: await readTodoStore({ repoRoot: root }) });
  assert.equal(findings.some(({ finding }) => finding === 'goal_not_declared'), false);
});

test('plan create without goal is unchanged; a blank goal field or unknown required task is refused at its pointer', async (context) => {
  const root = await repo(context);
  assert.equal(run(root, ['plan', 'create', '--input', await write(root, plan({ goal: { ...GOAL, outcome: ' ' } }))]).err.detail.pointer, '/goal/outcome');
  assert.equal(run(root, ['plan', 'create', '--input', await write(root, plan({ goal: { ...GOAL, required_task_ids: ['zz'] } }))]).err.detail.pointer, '/goal/required_task_ids');
  ok(root, ['plan', 'create', '--input', await write(root, plan())]);
  assert.equal(ok(root, ['plan', 'show', 'p']).goal, null);
});

test('without goal the chart audit still reports goal_not_declared (control for the goal case)', async (context) => {
  const root = await repo(context);
  ok(root, ['plan', 'create', '--input', await write(root, plan())]);
  const findings = await auditFindings({ repoRoot: root, store: await readTodoStore({ repoRoot: root }) });
  assert.equal(findings.some(({ finding }) => finding === 'goal_not_declared'), true);
});
