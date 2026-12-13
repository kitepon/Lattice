import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fixtureArgv } from './support/todo-add-fixture.mjs';

import { readTodoStore } from '../src/todo-store.mjs';

// a39 (BellTeam trial, 0.85.5): add one task without resending the plan; plan show carries
// design_memo; plan revise takes --plan like every todo write.
const CLI = path.resolve(import.meta.dirname, '../bin/lattice.mjs');

function run(root, args, agent = 'fixture') {
  return spawnSync(process.execPath, fixtureArgv(CLI, args), { cwd: root, encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1', LATTICE_DASHBOARD_AUTOSTART: '0',
      LATTICE_RUNTIME_ERROR_REPORTING: '0', LATTICE_TODO_ACTOR_HOST: 'fixture',
      LATTICE_TODO_ACTOR_SESSION: 'fixture', LATTICE_TODO_ACTOR_AGENT: agent } });
}
function success(root, args, agent) {
  const result = run(root, args, agent);
  assert.equal(result.status, 0, `${args.join(' ')}\n${result.stderr}\n${result.stdout}`);
  return JSON.parse(result.stdout);
}
function refusal(root, args) {
  const result = run(root, args);
  assert.notEqual(result.status, 0, `${args.join(' ')} should refuse\n${result.stdout}`);
  return JSON.parse(result.stderr.trim().split('\n').at(-1));
}
async function fixture(context) {
  const root = await mkdtemp(path.join(tmpdir(), 'lattice-todo-add-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '--quiet'], { cwd: root });
  await writeFile(path.join(root, 'plan.json'), JSON.stringify({
    schema: 'lattice.plan_create_input.v7', plan_key: 'work',
    phases: [{ phase_id: 'p1', title: 'one' }],
    tasks: [
      { task_id: 'a', purpose: 'Reach a verified state the next step can build on', title: 'A', phase_id: 'p1', kind: 'task', design_memo: 'memo a', done_condition: 'a ok' },
      { task_id: 'b', purpose: 'Reach a verified state the next step can build on', title: 'B', phase_id: 'p1', kind: 'task', design_memo: 'NO_PLAN' },
      { task_id: 'c', purpose: 'Reach a verified state the next step can build on', title: 'C', phase_id: 'p1', kind: 'task', design_memo: 'NO_PLAN' },
    ],
    hard_dependencies: [{ from: { task_id: 'a' }, to: { task_id: 'b' } }],
  }));
  success(root, ['plan', 'create', '--input', 'plan.json']);
  return root;
}
const readWork = async (root) => (await readTodoStore({ repoRoot: root }))
  .members.find(({ plan }) => plan.plan_key === 'work');

async function draft(root, name, steps, agent) {
  await writeFile(path.join(root, name), JSON.stringify({ schema: 'lattice.plan_draft.v1', plan_key: 'work', steps }));
  return agent;
}
const result = (name) => ({ capability: name + 'の結果', acceptance: name + 'を確認できる' });

test('todo add is retired: a typed refusal that points at the template and the draft, and nothing is written', async (context) => {
  const root = await fixture(context);
  const version = (await readWork(root)).plan.plan_version;
  // the real CLI, not the fixture route (fixtureArgv maps todo add to the fixture script)
  const out = spawnSync(process.execPath, [CLI, 'todo', 'add', '--plan', 'work', '--task', 'd', '--title', 'D'], { cwd: root, encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1', LATTICE_DASHBOARD_AUTOSTART: '0', LATTICE_RUNTIME_ERROR_REPORTING: '0' } });
  assert.notEqual(out.status, 0);
  const refused = JSON.parse(out.stderr.trim().split('\n').at(-1));
  assert.equal(refused.message, 'todo_add_retired');
  assert.match(refused.detail.next_action, /plan backchain --template --plan work --json/u);
  assert.match(refused.detail.next_action, /--draft/u);
  assert.equal((await readWork(root)).plan.plan_version, version);
});

test('a draft adds one task with every todo add field and carries every other task state', async (context) => {
  const root = await fixture(context);
  success(root, ['todo', 'start', '--plan', 'work', '--task', 'a']);
  success(root, ['todo', 'done', '--plan', 'work', '--task', 'a', '--message', 'done']);
  success(root, ['todo', 'start', '--plan', 'work', '--task', 'b']);
  await draft(root, 'd.json', [{ before: ['c'], task: { task_id: 'd', purpose: 'Reach a verified state the next step can build on', title: 'D', phase_id: 'p1', kind: 'task', design_memo: 'memo d',
    done: 'd ok', reason: 'found in review' }, result: result('d'), after: ['a', 'b'] }]);
  const preview = success(root, ['plan', 'backchain', '--draft', 'd.json', '--dry-run']);
  assert.deepEqual(preview.draft.steps.map(({ before, already_feeding: feeders }) => [before, feeders]), [['c', []]]);
  const published = success(root, ['plan', 'backchain', '--draft', 'd.json']);
  assert.deepEqual(published.rebound_task_ids, ['b']);
  const member = await readWork(root);
  assert.equal(published.plan_version, member.plan.plan_version);
  const status = Object.fromEntries(member.tasks.map(({ task_id: id, status: s }) => [id, s]));
  assert.deepEqual(status, { a: 'done', b: 'in-progress', c: 'pending', d: 'pending' });
  const shown = success(root, ['plan', 'show', 'work', '--json']);
  const d = shown.tasks.find(({ task_id: id }) => id === 'd');
  assert.deepEqual([d.done_condition, d.phase_id], ['d ok', 'p1']);
  assert.match(d.design_memo, /^memo d/u);
  assert.match(shown.tasks.find(({ task_id: id }) => id === 'a').design_memo, /^memo a/u);
  assert.deepEqual(shown.hard_dependencies.map(({ from, to }) => `${from.task_id}>${to.task_id}`).sort(),
    ['a>b', 'a>d', 'b>d', 'd>c']);
  assert.match(JSON.stringify(success(root, ['todo', 'note', 'list', '--plan', 'work', '--json'])), /todo add d: found in review/u);
});

test('a second draft step names who already feeds the same downstream task, so a duplicate add is visible', async (context) => {
  const root = await fixture(context);
  await draft(root, 'one.json', [{ before: 'c', task: { task_id: 'publish', purpose: 'Reach a verified state the next step can build on', title: 'Publish', phase_id: 'p1', kind: 'task', design_memo: 'publish it', lane: 'bot-x' }, result: result('publish') }]);
  success(root, ['plan', 'backchain', '--draft', 'one.json']);
  await draft(root, 'two.json', [{ before: 'c', task: { task_id: 'publish-again', purpose: 'Reach a verified state the next step can build on', title: 'Publish again', phase_id: 'p1', kind: 'task', design_memo: 'publish it' }, result: result('publish') }]);
  const preview = success(root, ['plan', 'backchain', '--draft', 'two.json', '--dry-run']);
  assert.deepEqual(preview.draft.steps[0].already_feeding, [{ task_id: 'publish', title: 'Publish', lane: 'bot-x', state: 'pending' }]);
});

// perf-rebind (2026-11-14): every carried in-progress task is rebound after one addition, by its own start actor.
test('a draft addition rebinds several in-progress tasks of different seats in one pass', async (context) => {
  const root = await fixture(context);
  success(root, ['todo', 'start', '--plan', 'work', '--task', 'a'], 'seat-1');
  await draft(root, 'e.json', [{ before: 'b', task: { task_id: 'e', purpose: 'Reach a verified state the next step can build on', title: 'E', phase_id: 'p1', kind: 'task', design_memo: 'NO_PLAN' }, result: result('e') }]);
  success(root, ['plan', 'backchain', '--draft', 'e.json'], 'seat-2');
  success(root, ['todo', 'start', '--plan', 'work', '--task', 'c'], 'seat-2');
  success(root, ['todo', 'start', '--plan', 'work', '--task', 'e'], 'seat-3');
  await draft(root, 'd.json', [{ before: 'b', task: { task_id: 'd', purpose: 'Reach a verified state the next step can build on', title: 'D', phase_id: 'p1', kind: 'task', design_memo: 'NO_PLAN' }, result: result('d') }]);
  const added = success(root, ['plan', 'backchain', '--draft', 'd.json'], 'seat-4');
  assert.deepEqual([...added.rebound_task_ids].sort(), ['a', 'c', 'e']);
  const member = await readWork(root);
  const status = Object.fromEntries(member.tasks.map(({ task_id: id, status: s }) => [id, s]));
  assert.deepEqual(status, { a: 'in-progress', b: 'pending', c: 'in-progress', d: 'pending', e: 'in-progress' });
  const rebinds = member.journal.events.filter(({ kind, payload }) => kind === 'start' && payload.start_mode === 'rebind');
  assert.deepEqual(rebinds.map(({ task_id: id, actor, plan_version: version }) => [id, actor.agent, version])
    .sort(), [['a', 'seat-1', member.plan.plan_version], ['c', 'seat-2', member.plan.plan_version],
    ['e', 'seat-3', member.plan.plan_version]]);
});

test('a draft refuses an existing id or an unknown task before writing', async (context) => {
  const root = await fixture(context);
  const version = (await readWork(root)).plan.plan_version;
  await draft(root, 'x.json', [{ before: 'c', task: { task_id: 'b', purpose: 'Reach a verified state the next step can build on', title: 'B2', phase_id: 'p1', kind: 'task', design_memo: 'NO_PLAN' }, result: result('b') }]);
  assert.equal(refusal(root, ['plan', 'backchain', '--draft', 'x.json']).message, 'step_task_exists');
  await draft(root, 'y.json', [{ before: 'c', task: { task_id: 'e', purpose: 'Reach a verified state the next step can build on', title: 'E', phase_id: 'p1', kind: 'task', design_memo: 'NO_PLAN' }, result: result('e'), after: ['zz'] }]);
  assert.equal(refusal(root, ['plan', 'backchain', '--draft', 'y.json']).message, 'task_unknown');
  assert.equal((await readWork(root)).plan.plan_version, version);
});

test('todo retire closes one task without touching the others', async (context) => {
  const root = await fixture(context);
  success(root, ['todo', 'start', '--plan', 'work', '--task', 'a']);
  const version = (await readWork(root)).plan.plan_version;
  success(root, ['todo', 'retire', '--plan', 'work', '--task', 'c', '--reason', 'not needed']);
  const member = await readWork(root);
  assert.equal(member.plan.plan_version, version);
  const status = Object.fromEntries(member.tasks.map(({ task_id: id, status: s }) => [id, s]));
  assert.deepEqual(status, { a: 'in-progress', b: 'pending', c: 'retired' });
});

test('plan revise --plan fills a missing plan_key and refuses another one', async (context) => {
  const root = await fixture(context);
  const shown = success(root, ['plan', 'show', 'work', '--json']);
  const tasks = shown.tasks.map(({ task_id, purpose, title, lane, phase_id, done_condition, design_memo }) => (
    { task_id, purpose, title, lane, phase_id, kind: 'task', done_condition, design_memo }));
  tasks[1].title = 'B renamed';
  const plan = { schema: 'lattice.plan_create_input.v7', phases: shown.phases.map(({ phase_id, title }) => ({ phase_id, title })),
    tasks, hard_dependencies: shown.hard_dependencies };
  await writeFile(path.join(root, 'revise.json'), JSON.stringify(plan));
  // A filled key that names no active plan gets the existing plan_not_active guidance.
  assert.equal(refusal(root, ['plan', 'revise', '--plan', 'other', '--input', 'revise.json']).message,
    'plan_not_active');
  const result = success(root, ['plan', 'revise', '--plan', 'work', '--input', 'revise.json', '--json']);
  assert.equal(result.plan_key, 'work');
  assert.equal((await readWork(root)).plan.tasks.find(({ task_id: id }) => id === 'b').title, 'B renamed');
  await writeFile(path.join(root, 'revise.json'), JSON.stringify({ ...plan, plan_key: 'other' }));
  assert.match(JSON.stringify(refusal(root, ['plan', 'revise', '--plan', 'work', '--input', 'revise.json'])),
    /plan_revise_plan_key_mismatch/u);
});

test('todo phase status accepts --json like the other reads', async (context) => {
  const root = await fixture(context);
  assert.deepEqual(success(root, ['todo', 'phase', 'status', '--plan', 'work', '--json']),
    success(root, ['todo', 'phase', 'status', '--plan', 'work']));
});
