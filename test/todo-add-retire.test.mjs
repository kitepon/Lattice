import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

// Owner decision C (2026-12-05): todo add is retired; a task is added by a draft step. Dry-run and publish, on a plan with no goal
// and on a plan bound to a goal; every field todo add took is kept (lane, phase, memo, done condition, edges, reason).
const BIN = path.resolve(import.meta.dirname, '../bin/lattice.mjs');

async function chart(context) {
  const root = await mkdtemp(path.join(tmpdir(), 'lattice-add-retire-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '--quiet'], { cwd: root });
  const run = (args) => {
    const out = spawnSync(process.execPath, [BIN, ...args], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 26,
      env: { ...process.env, NO_COLOR: '1', LATTICE_DASHBOARD_AUTOSTART: '0', LATTICE_RUNTIME_ERROR_REPORTING: '0' } });
    return { status: out.status, out: out.stdout.trim() ? JSON.parse(out.stdout) : null, err: out.stderr };
  };
  const write = (name, value) => writeFile(path.join(root, name), JSON.stringify(value));
  return { root, run, write };
}
const result = (name) => ({ capability: name + ' result', acceptance: name + ' seen' });
const step = (before, id, extra = {}) => ({ before, task: { task_id: id, purpose: 'Reach a verified state the next step can build on', title: id, phase_id: 'p', kind: 'task', design_memo: id + ' memo', ...extra }, result: result(id) });

async function addAll(run, write, plan, steps, file) {
  await write(file, { schema: 'lattice.plan_draft.v1', plan_key: plan, steps });
  const dry = run(['plan', 'backchain', '--draft', file, '--dry-run']);
  assert.equal(dry.status, 0, dry.err);
  const before = run(['plan', 'show', plan]).out.plan_version;
  assert.equal(run(['plan', 'show', plan]).out.plan_version, before); // a dry-run writes nothing
  const published = run(['plan', 'backchain', '--draft', file]);
  assert.equal(published.status, 0, published.err);
  return { dry: dry.out, published: published.out, shown: run(['plan', 'show', plan]).out };
}

test('a task is added to a plan with no goal: lane, phase, memo, done condition, two downstream tasks, reason and who already feeds', async (context) => {
  const { run, write } = await chart(context);
  await write('plan.json', { schema: 'lattice.plan_create_input.v7', plan_key: 'old', phases: [{ phase_id: 'p', title: 'p' }],
    tasks: ['a', 'b', 'c'].map((id) => ({ task_id: id, purpose: 'Reach a verified state the next step can build on', title: id, phase_id: 'p', kind: 'task', design_memo: 'NO_PLAN' })),
    hard_dependencies: [{ from: { task_id: 'a' }, to: { task_id: 'c' } }] });
  assert.equal(run(['plan', 'create', '--input', 'plan.json']).status, 0);
  const { dry, shown } = await addAll(run, write, 'old', [step(['b', 'c'], 'n', { lane: 'bot-x', done: 'n ok', reason: 'found in review' })], 'd.json');
  assert.deepEqual(dry.draft.steps.map(({ before, already_feeding: f }) => [before, f.map(({ task_id: id }) => id)]), [['b', []], ['c', ['a']]]);
  const n = shown.tasks.find(({ task_id: id }) => id === 'n');
  assert.deepEqual([n.lane, n.phase_id, n.done_condition], ['bot-x', 'p', 'n ok']);
  assert.match(n.design_memo, /^n memo/u);
  assert.deepEqual(shown.hard_dependencies.map(({ from, to }) => from.task_id + '>' + to.task_id).sort(), ['a>c', 'n>b', 'n>c']);
  assert.match(JSON.stringify(run(['todo', 'note', 'list', '--plan', 'old', '--json']).out), /todo add n: found in review/u);
});

test('a task is added to a plan bound to a goal; the goal reads back and the new task is assessed', async (context) => {
  const { run, write } = await chart(context);
  await write('new.json', { schema: 'lattice.plan_draft.v1', plan_key: 'bound', phases: [{ phase_id: 'p', title: 'p' }], goal: { purpose: 'p', outcome: 'o', acceptance: 'a' },
    final: { task: { task_id: 'goal', purpose: 'Reach a verified state the next step can build on', title: 'goal', phase_id: 'p', kind: 'task', design_memo: 'goal memo' }, result: result('goal') }, steps: [] });
  assert.equal(run(['plan', 'backchain', '--draft', 'new.json']).status, 0);
  const { dry, shown } = await addAll(run, write, 'bound', [step('goal', 'extra', { lane: 'bot-y' })], 'd.json');
  assert.equal(dry.draft.mode, 'revise');
  assert.equal(shown.goal.outcome, 'o');
  assert.deepEqual(shown.hard_dependencies.map(({ from, to }) => from.task_id + '>' + to.task_id), ['extra>goal']);
  assert.equal(shown.tasks.find(({ task_id: id }) => id === 'extra').lane, 'bot-y');
});
