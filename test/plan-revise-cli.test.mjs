import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runPlanRevise } from '../src/plan-revise.mjs';
import { todoTaskPin } from '../src/todo-contracts.mjs';
import { applyPhaseTodoRevision, createTodoStoreWriter, readRetainedVersion, readTodoStore } from '../src/todo-store.mjs';
import { projectTodoCrossPlanDependencies } from '../src/todo-store-view.mjs';

const CLI = path.resolve(import.meta.dirname, '../bin/lattice.mjs');
function desired(ids) {
  return { schema: 'lattice.plan_create_input.v4', project_id: 'example', plan_key: 'work',
    plan_version: 'v1', actor: { host: 'fixture', session: 'fixture', agent: 'fixture' },
    recorded_at: new Date().toISOString(), tasks: ids.map((task_id) => ({ task_id,
      title: task_id, lane: 'main', kind: 'task', design_memo: 'NO_PLAN', narrative_ref: null,
      narrative_anchor: null, parent_task_id: null, compile_binding: null, phase_id: 'p' })),
    phases: [{ phase_id: 'p', title: 'phase', gate_policy: 'heavy',
      predecessor_phase_ids: [], required_evidence_slots: ['proof'] }],
    hard_dependencies: [], joins: [], phase_accept_dependencies: [] };
}
const decision = (task_id, policy) => ({ task_id, policy, reason: `explicit ${policy}` });
const intent = () => ({ schema: 'lattice.plan_revise_input.v1', desired: desired(['a', 'b', 'd']),
  continuity: [decision('a', 'carry'), decision('b', 'carry'), decision('c', 'retire')] });
function run(root, args, envOverrides = {}) {
  return spawnSync(process.execPath, [CLI, ...args], { cwd: root, encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1', LATTICE_DASHBOARD_AUTOSTART: '0',
      LATTICE_RUNTIME_ERROR_REPORTING: '0', LATTICE_TODO_ACTOR_HOST: 'fixture',
      LATTICE_TODO_ACTOR_SESSION: 'fixture', LATTICE_TODO_ACTOR_AGENT: 'fixture',
      ...envOverrides } });
}
function success(root, args) {
  const result = run(root, args);
  assert.equal(result.status, 0, `${args.join(' ')}\n${result.stderr}\n${result.stdout}`);
  return JSON.parse(result.stdout);
}
async function fixture(context) {
  const root = await mkdtemp(path.join(tmpdir(), 'lattice-plan-revise-cli-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '--quiet'], { cwd: root });
  await writeFile(path.join(root, 'evidence.md'), '# proof\n');
  execFileSync('git', ['add', 'evidence.md'], { cwd: root });
  execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid',
    'commit', '--quiet', '-m', 'evidence'], { cwd: root });
  await writeFile(path.join(root, 'plan.json'), JSON.stringify(desired(['a', 'b', 'c'])));
  const created = success(root, ['plan', 'create', '--input', 'plan.json']);
  return { root, created };
}

test('light CLI revises ordinary v7 work, retains done evidence and rebinds in-progress work', async (context) => {
  const { root, created } = await fixture(context);
  success(root, ['todo', 'start', '--plan', 'work', '--task', 'a']);
  success(root, ['todo', 'done', '--plan', 'work', '--task', 'a', '--evidence', 'evidence.md']);
  success(root, ['todo', 'start', '--plan', 'work', '--task', 'b']);
  const oldA = success(root, ['todo', 'show', '--plan', 'work', '--task', 'a', '--json']);
  await writeFile(path.join(root, 'revise.json'), JSON.stringify(intent()));
  const result = success(root, ['plan', 'revise', '--input', 'revise.json', '--json']);
  assert.equal(result.schema, 'lattice.plan_revise_result.v1');
  assert.equal(result.revision.schema, 'lattice.phase_todo_revision.v5');
  assert.deepEqual(result.rebound_task_ids, ['b']);
  const newA = success(root, ['todo', 'show', '--plan', 'work', '--task', 'a', '--json']);
  assert.equal(newA.state.status, 'done');
  assert.deepEqual(newA.state.evidence, oldA.state.evidence);
  assert.equal(success(root, ['todo', 'show', '--plan', 'work', '--task', 'b', '--json']).state.status, 'in-progress');
  assert.equal(success(root, ['todo', 'show', '--plan', 'work', '--task', 'd', '--json']).state.status, 'pending');
  // b10: v1 is superseded and keeps a compact record; its plan rebuilds exactly.
  const active = (await readTodoStore({ repoRoot: root })).members[0].plan;
  assert.equal((await readRetainedVersion(root, '.lattice/todo/plans/work', 'v1', active)).plan.plan_version, 'v1');
  success(root, ['todo', 'done', '--plan', 'work', '--task', 'b', '--evidence', 'evidence.md']);
});

test('light CLI carries a changed authored title (no carry pre-check) and dry-run does not publish', async (context) => {
  const { root } = await fixture(context);
  const input = intent();
  input.desired.tasks[0].title = 'changed meaning';
  await writeFile(path.join(root, 'revise.json'), JSON.stringify(input));
  const manifestRef = path.join(root, '.lattice/todo/manifest.json');
  const before = await readFile(manifestRef, 'utf8');
  const preview = success(root, ['plan', 'revise', '--input', 'revise.json', '--dry-run', '--json']);
  assert.equal(preview.dry_run, true);
  assert.equal(preview.revision.schema, 'lattice.phase_todo_revision.v5');
  assert.equal(preview.revision.task_migration[0].state_policy, 'carry_reconciled_metadata');
  assert.equal(await readFile(manifestRef, 'utf8'), before);
});

test('light CLI refuses dangling references before publishing a successor', async (context) => {
  const { root } = await fixture(context);
  const input = intent();
  input.continuity[0].policy = 'reset';
  input.continuity[1].policy = 'reset';
  const ref = (task_id) => ({ project_id: 'example', plan_key: 'work', task_id });
  input.desired.hard_dependencies = [{ from: ref('c'), to: ref('a') }];
  await writeFile(path.join(root, 'revise.json'), JSON.stringify(input));
  const manifestRef = path.join(root, '.lattice/todo/manifest.json');
  const before = await readFile(manifestRef, 'utf8');
  const refused = run(root, ['plan', 'revise', '--input', 'revise.json', '--json']);
  assert.notEqual(refused.status, 0);
  assert.equal(await readFile(manifestRef, 'utf8'), before);
});


test('light CLI reports an applied revision when carried work rebind fails, then repairs it', async (context) => {
  const { root } = await fixture(context);
  success(root, ['todo', 'start', '--plan', 'work', '--task', 'b']);
  // A version published without a rebind start (before v14, or a rebind that never ran) carries b with no
  // start actor (a16), so the next light revision falls back to the env actor after publication.
  await writeFile(path.join(root, 'revise.json'), JSON.stringify(intent()));
  const { revision } = success(root, ['plan', 'revise', '--input', 'revise.json', '--dry-run', '--json']);
  await applyPhaseTodoRevision({ repoRoot: root, writer: createTodoStoreWriter({ caller: 'g5-authoring' }),
    revision, actor: desired([]).actor, recordedAt: new Date().toISOString() });
  await writeFile(path.join(root, 'revise.json'), JSON.stringify({ schema: 'lattice.plan_revise_input.v1',
    desired: desired(['a', 'b', 'd', 'e']),
    continuity: [decision('a', 'carry'), decision('b', 'carry'), decision('d', 'carry')] }));
  // An invalid actor no longer refuses (u03s A57), so the rebind failure is injected in process:
  // the actor is read only by that post-publication fallback, and reading it throws.
  const env = new Proxy({ ...process.env, LATTICE_DASHBOARD_AUTOSTART: '0',
    LATTICE_RUNTIME_ERROR_REPORTING: '0' }, {
    get(target, key) {
      if (key === 'LATTICE_TODO_ACTOR_AGENT') throw new Error('injected rebind failure');
      return target[key];
    },
  });
  const error = await runPlanRevise({ cwd: root, inputRef: 'revise.json', env,
    stdout: { write() {} } }).then(() => assert.fail('revise must report the rebind failure'), (caught) => caught);
  assert.equal(error.code, 'PLAN_REBIND_PENDING');
  assert.equal(error.detail.task_id, 'b');
  assert.equal(error.detail.revision_applied, true);
  assert.match(error.detail.revision_digest, /^[a-f0-9]{64}$/);
  assert.match(error.detail.plan_version, /^rev-/);
  assert.equal(error.detail.next_action,
    'lattice todo start --plan work --task b --rebind --reason <text>');
  const repaired = success(root, ['todo', 'start', '--plan', 'work', '--task', 'b',
    '--rebind', '--reason', 'fixture']);
  assert.equal(success(root, ['todo', 'show', '--plan', 'work', '--task', 'b', '--json']).state.status, 'in-progress');
});

test('light CLI rebinds carried in-progress work even with an invalid actor env (u03 A57)', async (context) => {
  const { root } = await fixture(context);
  success(root, ['todo', 'start', '--plan', 'work', '--task', 'b']);
  await writeFile(path.join(root, 'revise.json'), JSON.stringify(intent()));
  const revised = run(root, ['plan', 'revise', '--input', 'revise.json', '--json'], {
    LATTICE_TODO_ACTOR_AGENT: 'invalid agent!',
  });
  assert.equal(revised.status, 0, revised.stderr);
  const result = JSON.parse(revised.stdout);
  assert.deepEqual(result.rebound_task_ids, ['b']);
  assert.match(result.plan_version, /^rev-/);
  assert.equal(success(root, ['todo', 'show', '--plan', 'work', '--task', 'b', '--json']).state.status, 'in-progress');
});

async function revisedSourceFixture(context, { ids, continuity } = {}) {
  const { root } = await fixture(context);
  await writeFile(path.join(root, 'other.json'), JSON.stringify({ ...desired(['x']), plan_key: 'other' }));
  success(root, ['plan', 'create', '--input', 'other.json']);
  success(root, ['todo', 'dependency', 'connect', '--from-plan', 'work', '--from-task', 'b',
    '--to-plan', 'other', '--to-task', 'x', '--reason', 'fixture']);
  const input = intent();
  if (ids) input.desired = desired(ids);
  if (continuity) input.continuity = continuity;
  await writeFile(path.join(root, 'revise.json'), JSON.stringify(input));
  const revised = success(root, ['plan', 'revise', '--input', 'revise.json', '--json']);
  const store = await readTodoStore({ repoRoot: root });
  const source = store.members.find(({ plan }) => plan.plan_key === 'work').plan;
  return { root, revised, store, source, live: projectTodoCrossPlanDependencies(store.members) };
}

test('light CLI publishes when the revised plan is the source of a live incoming binding; the task pin needs no rebind', async (context) => {
  const { revised, store, live } = await revisedSourceFixture(context);
  assert.equal(revised.schema, 'lattice.plan_revise_result.v1');
  assert.deepEqual(store.cross_plan_findings, []);
  assert.equal(live.length, 1);
  assert.equal(live[0].from.task_id, 'b');
  assert.equal(live[0].from.expected_topology_digest, todoTaskPin(live[0].from)); // ADR 0206
  assert.equal(live[0].to.task_id, 'x');
  assert.equal(store.members.find(({ plan }) => plan.plan_key === 'other').plan_scoped.events.length, 1, 'the revision wrote nothing into the owner chain');
});

test('light CLI tombstones the live incoming binding when the revision removes its source task', async (context) => {
  const { revised, store, live } = await revisedSourceFixture(context, {
    ids: ['a', 'd'], continuity: [decision('a', 'carry'), decision('b', 'retire'), decision('c', 'retire')] });
  assert.equal(revised.schema, 'lattice.plan_revise_result.v1');
  assert.deepEqual(store.cross_plan_findings, []);
  assert.deepEqual(live, []);
  const owner = store.members.find(({ plan }) => plan.plan_key === 'other');
  assert.ok(owner.plan_scoped.events.some(({ kind }) => kind === 'cross_plan_dependency_removed'));
});

test('light CLI: a task-pinned binding needs no repair across two source revisions, even if a repair would not have landed', async (context) => {
  const { root } = await fixture(context);
  await writeFile(path.join(root, 'other.json'), JSON.stringify({ ...desired(['x']), plan_key: 'other' }));
  success(root, ['plan', 'create', '--input', 'other.json']);
  success(root, ['todo', 'dependency', 'connect', '--from-plan', 'work', '--from-task', 'b',
    '--to-plan', 'other', '--to-task', 'x', '--reason', 'fixture']);
  const owner = (await readTodoStore({ repoRoot: root })).members.find(({ plan }) => plan.plan_key === 'other');
  const chainPath = path.join(root, owner.plan_scoped.ref);
  const v1Chain = await readFile(chainPath);
  await writeFile(path.join(root, 'revise.json'), JSON.stringify(intent()));
  success(root, ['plan', 'revise', '--input', 'revise.json', '--json']);
  // Restoring the pre-revision chain changes nothing: there was no repair to undo.
  await writeFile(chainPath, v1Chain);
  let store = await readTodoStore({ repoRoot: root });
  assert.deepEqual(store.cross_plan_findings, []);
  const second = { schema: 'lattice.plan_revise_input.v1', desired: desired(['a', 'b', 'e']),
    continuity: [decision('a', 'carry'), decision('b', 'carry'), decision('d', 'retire')] };
  await writeFile(path.join(root, 'revise.json'), JSON.stringify(second));
  success(root, ['plan', 'revise', '--input', 'revise.json', '--json']);
  store = await readTodoStore({ repoRoot: root });
  const source = store.members.find(({ plan }) => plan.plan_key === 'work').plan;
  assert.deepEqual(store.cross_plan_findings, []);
  const live = projectTodoCrossPlanDependencies(store.members);
  assert.equal(live.length, 1);
  assert.equal(live[0].from.task_id, 'b');
  assert.equal(live[0].from.expected_topology_digest, todoTaskPin(live[0].from));
  assert.equal(live[0].to.task_id, 'x');
  assert.equal(source.plan_key, 'work');
});

test('artifact CLI applies v5 through revise-phase and verifies its reconciliation projection', async (context) => {
  const { root } = await fixture(context);
  await writeFile(path.join(root, 'revise.json'), JSON.stringify(intent()));
  const preview = success(root, ['plan', 'revise', '--input', 'revise.json', '--dry-run', '--json']);
  const revisionInput = { ...preview.revision };
  delete revisionInput.revision_digest;
  await writeFile(path.join(root, 'revision.json'), JSON.stringify(revisionInput));
  success(root, ['todo', 'revise-phase', '--plan', 'work', '--input', 'revision.json']);
  const result = success(root, ['todo', 'verify', '--plan', 'work', '--json']);
  const member = result.verified_members.find(({ plan_key }) => plan_key === 'work');
  assert.equal(member.reconciliation_state, 'reconciled');
  assert.equal(member.revision_digest, preview.revision.revision_digest);
  assert.equal(member.reconciliation_digest, preview.revision.revision_digest);
});

test('light CLI fills project_id/plan_version of desired and names a wrong project_id', async (context) => {
  const { root } = await fixture(context);
  const input = intent();
  delete input.desired.project_id;
  delete input.desired.plan_version;
  await writeFile(path.join(root, 'revise.json'), JSON.stringify(input));
  const preview = success(root, ['plan', 'revise', '--input', 'revise.json', '--dry-run', '--json']);
  assert.equal(preview.revision.project_id, 'example');

  input.desired.project_id = 'other';
  await writeFile(path.join(root, 'revise.json'), JSON.stringify(input));
  const refused = run(root, ['plan', 'revise', '--input', 'revise.json', '--dry-run', '--json']);
  assert.equal(refused.status, 1);
  const { detail } = JSON.parse(refused.stderr);
  assert.equal(detail.rule, 'plan_revise_identity_mismatch');
  assert.equal(detail.pointer, '/desired/project_id');
  assert.equal(detail.expected, 'example');
  assert.equal(detail.actual, 'other');
});
