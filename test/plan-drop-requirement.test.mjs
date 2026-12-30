import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { desiredFromPlan } from '../src/plan-revise.mjs';
import { todoSelfDigest } from '../src/todo-contracts.mjs';
import { readTodoStore } from '../src/todo-store.mjs';

const BIN = path.resolve(import.meta.dirname, '../bin/lattice.mjs');
const GOAL = { purpose: 'p', outcome: 'o', acceptance: 'a' };
const ENV = { LATTICE_TODO_ACTOR_HOST: 'fixture', LATTICE_TODO_ACTOR_SESSION: 'fixture', LATTICE_TODO_ACTOR_AGENT: 'fixture' };
const task = (id) => ({ task_id: id, purpose: 'Reach a verified state the next step can build on', title: id, kind: 'task', design_memo: `make ${id}` });
const result = (id) => ({ feature_id: `f-${id}`, capability: `${id} result`, acceptance: `${id} observable` });

function run(root, args) {
  return spawnSync(process.execPath, [BIN, ...args], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env: {
    ...process.env, LATTICE_DASHBOARD_AUTOSTART: '0', LATTICE_RUNTIME_ERROR_REPORTING: '0', NO_COLOR: '1', ...ENV } });
}
function ok(root, args) {
  const out = run(root, args);
  assert.equal(out.status, 0, `${args.join(' ')}\n${out.stderr}\n${out.stdout}`);
  return JSON.parse(out.stdout);
}
function refused(root, args, ...patterns) {
  const out = run(root, args);
  assert.notEqual(out.status, 0, `${args.join(' ')}\n${out.stdout}`);
  for (const pattern of patterns) assert.match(out.stderr + out.stdout, pattern);
}
async function draftFile(root, value) {
  await writeFile(path.join(root, 'd.json'), JSON.stringify({ schema: 'lattice.plan_draft.v1', plan_key: 'ship', ...value }));
  return ['plan', 'backchain', '--draft', 'd.json'];
}
const draft = async (root, value) => ok(root, await draftFile(root, value));
// goal requires b and z; b requires a.
async function fixture(context) {
  const root = await mkdtemp(path.join(tmpdir(), 'lattice-drop-requirement-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '--quiet'], { cwd: root });
  await draft(root, { goal: GOAL, final: { task: task('goal'), result: result('goal') }, steps: [
    { before: 'goal', task: task('b'), result: result('b') },
    { before: 'goal', task: task('z'), result: result('z') },
    { before: 'b', task: task('a'), result: result('a') },
  ] });
  return root;
}
const at = (id) => ['--plan', 'ship', '--task', id];
const removeArgs = (from, to) => ['todo', 'predecessor', 'remove', ...at(to), '--after', `ship/${from}`, '--reason', 'r'];
const show = (root, id) => ok(root, ['todo', 'show', ...at(id), '--json']);
const requires = (root, id) => show(root, id).feature_context.requires.map(({ feature_id: f }) => f).sort();
const planOf = async (root) => (await readTodoStore({ repoRoot: root })).members[0].plan;
function finish(root, id) {
  ok(root, ['todo', 'start', ...at(id)]);
  ok(root, ['todo', 'done', ...at(id), '--message', 'verified']);
}
async function revise(root, desired, retired = []) {
  const before = await planOf(root);
  await writeFile(path.join(root, 'r.json'), JSON.stringify({ schema: 'lattice.plan_revise_input.v1', desired,
    continuity: before.tasks.map(({ task_id: id }) => ({ task_id: id, policy: retired.includes(id) ? 'retire' : 'carry', reason: 'r' })) }));
  return ok(root, ['plan', 'revise', '--input', 'r.json']);
}

test('predecessor remove drops the requirement, keeps done state, and names what it dropped', async (context) => {
  const root = await fixture(context);
  for (const id of ['z', 'a', 'b', 'goal']) finish(root, id);
  const removed = ok(root, removeArgs('b', 'goal'));
  assert.deepEqual(requires(root, 'goal'), ['f-z']);
  assert.deepEqual(removed.dropped_requirements, [{ task_id: 'goal', feature_id: 'f-b' }]);
  const shown = show(root, 'goal');
  assert.equal(shown.state.status, 'done');
  assert.ok(shown.state.evidence);
  assert.doesNotMatch(shown.task.design_memo, /f-b/u);
  assert.match(JSON.stringify(ok(root, ['todo', 'note', 'list', '--plan', 'ship', '--json'])), /dropped requirements f-b/u);
});

test('adding the edge back does not restore the requirement', async (context) => {
  const root = await fixture(context);
  ok(root, removeArgs('b', 'goal'));
  ok(root, ['todo', 'predecessor', 'add', ...at('goal'), '--after', 'ship/b', '--reason', 'r']);
  assert.deepEqual(requires(root, 'goal'), ['f-z']);
});

test('plan revise: a repeat publishes nothing, a replaced provider loses its requirement', async (context) => {
  const root = await fixture(context);
  assert.equal((await revise(root, desiredFromPlan(await planOf(root), { env: ENV }))).schema, 'lattice.plan_revise_unchanged.v1');
  const desired = desiredFromPlan(await planOf(root), { env: ENV });
  const swap = (ref) => (ref.task_id === 'b' ? { ...ref, task_id: 'b2' } : ref);
  desired.tasks = desired.tasks.map((t) => (t.task_id === 'b' ? { ...t, task_id: 'b2', title: 'b2' } : t));
  desired.hard_dependencies = desired.hard_dependencies.map(({ from, to }) => ({ from: swap(from), to: swap(to) }));
  const replaced = await revise(root, desired, ['b']);
  assert.deepEqual(replaced.dropped_requirements, [{ task_id: 'goal', feature_id: 'f-b' }]);
  assert.deepEqual(requires(root, 'goal'), ['f-z']);
});

test('a join that still names the provider keeps the requirement', async (context) => {
  const root = await fixture(context);
  const desired = desiredFromPlan(await planOf(root), { env: ENV });
  const ref = (id) => desired.hard_dependencies.flatMap(({ from, to }) => [from, to]).find((r) => r.task_id === id);
  desired.joins = [{ id: 'j', after: [ref('b'), ref('z')], before: ref('goal') }];
  await revise(root, desired);
  const removed = ok(root, removeArgs('b', 'goal'));
  assert.equal(removed.dropped_requirements, undefined);
  assert.deepEqual(requires(root, 'goal'), ['f-b', 'f-z']);
  refused(root, removeArgs('b', 'goal'), /DEPENDENCY_NOT_FOUND/u);
});

test('draft unlink drops the requirement; a missing edge names predecessor remove', async (context) => {
  const root = await fixture(context);
  const unlink = [{ from: 'b', to: 'goal' }];
  await draft(root, { steps: [{ before: 'goal', task: task('x'), result: result('x'), unlink }] });
  assert.deepEqual(requires(root, 'goal'), ['f-x', 'f-z']);
  refused(root, await draftFile(root, { steps: [{ before: 'goal', task: task('y'), result: result('y'), unlink }] }),
    /unlink_edge_missing/u, /todo predecessor remove/u);
});

test('retiring a provider keeps the requirement and names predecessor remove, which then drops it once', async (context) => {
  const root = await fixture(context);
  const retired = ok(root, ['todo', 'retire', ...at('b'), '--reason', 'r']);
  assert.match(retired.next_action, /todo predecessor remove --plan ship --task goal --after ship\/b/u);
  assert.deepEqual(requires(root, 'goal'), ['f-b', 'f-z']);
  assert.deepEqual(ok(root, removeArgs('b', 'goal')).dropped_requirements, [{ task_id: 'goal', feature_id: 'f-b' }]);
  refused(root, removeArgs('b', 'goal'), /DEPENDENCY_NOT_FOUND/u);
});

test('an archived plan answers with the archived refusal', async (context) => {
  const root = await fixture(context);
  for (const id of ['z', 'a', 'b', 'goal']) finish(root, id);
  // The manifest needs one plan in the working store, so a second, open one stays.
  await draft(root, { plan_key: 'keep', goal: GOAL, final: { task: task('other'), result: result('other') } });
  ok(root, ['todo', 'phase', 'close-unaudited', '--plan', 'ship', '--phase', 'main', '--reason', 'r']);
  ok(root, ['todo', 'archive', '--json']);
  refused(root, removeArgs('b', 'goal'), /PLAN_ARCHIVED|archived/u);
});

test('a requirement already stale (published before the rule) is cleared by predecessor remove', async (context) => {
  const root = await fixture(context);
  // The finished chain may declare a requirement with no edge: the same shape an older removal left behind.
  const plan = await planOf(root);
  const folder = path.join(root, '.lattice/todo/plans/ship', plan.plan_version);
  const binding = JSON.parse(await readFile(path.join(folder, 'backchain.json'), 'utf8'));
  binding.chain.features.find((f) => f.feature_id === 'f-goal').requires_feature_ids.push('f-a');
  binding.chain.tasks.find((t) => t.task_id === 'goal').requires_feature_ids.push('f-a');
  binding.chain.chain_digest = todoSelfDigest({ ...binding.chain }, 'chain_digest');
  binding.binding_digest = todoSelfDigest({ ...binding }, 'binding_digest');
  await writeFile(path.join(folder, 'backchain.json'), `${JSON.stringify(binding)}\n`);
  finish(root, 'z');
  const cleared = ok(root, removeArgs('a', 'goal'));
  assert.deepEqual(cleared.dropped_requirements, [{ task_id: 'goal', feature_id: 'f-a' }]);
  assert.equal(cleared.operation, 'disconnect');
  assert.deepEqual(requires(root, 'goal'), ['f-b', 'f-z']);
  assert.equal(show(root, 'z').state.status, 'done');
});
