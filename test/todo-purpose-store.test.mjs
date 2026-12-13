// ADR 0208 (Store): plan v10 = v9 + required `purpose`; downgrade refusal; carry across revisions. docs/architecture/dfd-purpose-chain.md
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { explainTodoPlan, todoSelfDigest, validateTodoPlan } from '../src/todo-contracts.mjs';
import { phaseTodoRevisionPlanVersion, validatePhaseTodoRevision } from '../src/todo-revision.mjs';
import {
  NEWEST_KNOWN_TODO_SCHEMA, applyPhaseTodoRevision, buildTodoPlan, createTodoStoreWriter, initializeAuthoredTodoStore,
  readTodoStore,
} from '../src/todo-store.mjs';
import { appendTodoEvent } from './helpers/todo-authoring-store.mjs';

const actor = { host: 'fixture', session: 'fixture', agent: 'fixture' };
const recordedAt = '2026-12-13T00:00:00.000Z';
const authoring = createTodoStoreWriter({ caller: 'g5-authoring' });
const reason = (code, value) => (error) => error.code === code && error.detail.reason === value;
const V9 = 'lattice.todo_plan.v9';
const V10 = 'lattice.todo_plan.v10';

const task = (task_id, extra = {}) => ({ task_id, title: task_id, lane: 'main', design_memo: 'NO_PLAN', narrative_ref: null,
  narrative_anchor: null, compile_binding: null, parent_task_id: null, phase_id: 'p1', done_condition: null,
  function_split: null, ...extra });
const phases = [{ phase_id: 'p1', title: 'P1', gate_policy: 'heavy', predecessor_phase_ids: [], required_evidence_slots: ['gate'] }];
const planInput = (schema, tasks) => ({ schema, project_id: 'project', plan_key: 'main', plan_version: 'v1',
  predecessor_plan_digest: null, tasks, phases, hard_dependencies: [], joins: [], phase_accept_dependencies: [] });
const withPurpose = (text) => [task('a', { purpose: text }), task('b', { purpose: 'b is usable' })];
const legacyCarried = () => [task('a', { purpose: null }), task('b', { purpose: null })];

async function fixture(t, schema, tasks) {
  const root = await mkdtemp(path.join(tmpdir(), 'lattice-purpose-store-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '--quiet'], { cwd: root });
  await initializeAuthoredTodoStore({ repoRoot: root, writer: authoring, projectId: 'project',
    repositories: [{ repo_id: 'self', path: '.' }], plan: buildTodoPlan(planInput(schema, tasks)),
    genesis: { actor, recorded_at: recordedAt } });
  await appendTodoEvent({ repoRoot: root, writer: authoring, planKey: 'main',
    event: { kind: 'start', task_id: 'a', actor, recorded_at: recordedAt, payload: { override_reason: null } } });
  return root;
}

/** One phase_todo_revision.v5 that carries every task and phase to a desired plan of `schema` with `tasks`. */
function revisionTo(member, schema, tasks) {
  const predecessor = { plan_digest: member.plan.plan_digest, journal_head_digest: member.journal.events.at(-1).event_digest,
    plan_version: member.plan.plan_version };
  const migration = member.plan.tasks.map(({ task_id: id }) => ({ from_task_id: id, to_task_id: id, state_policy: 'carry_reconciled_metadata' }));
  const phaseMigration = [{ from_phase_id: 'p1', to_phase_id: 'p1', state_policy: 'carry' }];
  const desired = { ...planInput(schema, tasks), predecessor_plan_digest: predecessor.plan_digest };
  desired.plan_version = phaseTodoRevisionPlanVersion({ projectId: 'project', planKey: 'main', predecessor, desiredPlan: desired,
    taskMigration: migration, phaseMigration });
  const revision = { schema: 'lattice.phase_todo_revision.v5', project_id: 'project', plan_key: 'main', predecessor,
    desired_plan: buildTodoPlan(desired), task_migration: migration, phase_migration: phaseMigration, revision_digest: '' };
  revision.revision_digest = todoSelfDigest(revision, 'revision_digest');
  return revision;
}
const apply = (root, revision) => applyPhaseTodoRevision({ repoRoot: root, writer: authoring, revision, actor, recordedAt });
const current = async (root) => (await readTodoStore({ repoRoot: root })).members[0];

test('v10 requires the purpose key: null (a carried legacy task) or a non-blank string with the design_memo bounds', () => {
  const plan = buildTodoPlan(planInput(V10, [task('a', { purpose: 'a is usable' }), task('b', { purpose: null })]));
  assert.equal(validateTodoPlan(plan), true);
  const broken = (edit) => { const copy = structuredClone(plan); edit(copy.tasks[0]); return explainTodoPlan(copy); };
  assert.equal(broken((entry) => { delete entry.purpose; }).reason, 'task_shape_invalid');
  for (const invalid of ['', '   \n', 7, 'x'.repeat(70_000), 'bad\u0000control']) {
    assert.equal(broken((entry) => { entry.purpose = invalid; }).path, '/tasks/0', JSON.stringify(invalid)?.slice(0, 12));
  }
  assert.throws(() => buildTodoPlan(planInput(V9, withPurpose('a is usable'))));
});

test('a v9 plan is promoted to v10 by one revision that carries state and adds purpose; v10 refuses to go back', async (t) => {
  const root = await fixture(t, V9, [task('a'), task('b')]);
  const promoted = revisionTo(await current(root), V10, withPurpose('a is usable'));
  assert.equal(validatePhaseTodoRevision(promoted), true);
  await apply(root, promoted);
  const member = await current(root);
  assert.equal(member.plan.schema, V10);
  assert.equal(member.tasks.find(({ task_id: id }) => id === 'a').status, 'in-progress');
  assert.equal(member.plan.tasks[0].purpose, 'a is usable');
  const back = revisionTo(member, V9, [task('a'), task('b')]);
  assert.equal(validatePhaseTodoRevision(back), true);
  await assert.rejects(apply(root, back), reason('REVISION_INVALID', 'purpose_schema_downgrade'));
  const older = revisionTo(member, 'lattice.todo_plan.v8', [task('a'), task('b')].map(({ function_split: _s, ...rest }) => rest));
  await assert.rejects(apply(root, older), (error) => error.code === 'REVISION_INVALID' && /schema_downgrade$/u.test(error.detail.reason));
});

test('a legacy v9 plan upgrades to v10 with purpose null on carried tasks and one new task that has a purpose', async (t) => {
  const root = await fixture(t, V9, [task('a'), task('b')]);
  const member = await current(root);
  await apply(root, revisionTo(member, V10, [task('a', { purpose: null }), task('b', { purpose: null })]));
  const upgraded = await current(root);
  assert.deepEqual(upgraded.plan.tasks.map(({ purpose }) => purpose), [null, null]);
  assert.equal(upgraded.tasks.find(({ task_id: id }) => id === 'a').status, 'in-progress');
});

test('a recorded purpose cannot be cleared back to null; a null purpose can be filled in', async (t) => {
  const root = await fixture(t, V10, [task('a', { purpose: 'a is usable' }), task('b', { purpose: null })]);
  const member = await current(root);
  await assert.rejects(apply(root, revisionTo(member, V10, legacyCarried())), reason('REVISION_INVALID', 'purpose_removed_on_revision'));
  await apply(root, revisionTo(member, V10, [task('a', { purpose: 'a is usable' }), task('b', { purpose: 'now b has one' })]));
  assert.equal((await current(root)).plan.tasks[1].purpose, 'now b has one');
});

test('a purpose update carries state under carry_reconciled_metadata', async (t) => {
  const root = await fixture(t, V10, withPurpose('first purpose'));
  await apply(root, revisionTo(await current(root), V10, withPurpose('the purpose changed')));
  const member = await current(root);
  assert.equal(member.plan.tasks[0].purpose, 'the purpose changed');
  assert.equal(member.tasks.find(({ task_id: id }) => id === 'a').status, 'in-progress');
});

test('the reader registration names the v10 plan', () => {
  assert.equal(NEWEST_KNOWN_TODO_SCHEMA.todo_plan, 10);
});
