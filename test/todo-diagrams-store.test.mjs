import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  appendTodoEvent, applyPhaseTodoRevision, buildTodoPlan, createTodoStoreWriter, initializeTodoStore,
  projectTodoTaskDiagrams, readTodoStore, readTodoStoreForDisplay,
} from '../src/todo-store.mjs';
import { compactDisplayStore } from '../src/todo-store-view.mjs';
import { todoSelfDigest } from '../src/todo-contracts.mjs';
import { phaseTodoRevisionPlanVersion } from '../src/todo-revision.mjs';

const NOW = '2026-08-09T00:00:00.000Z';
const LATER = '2026-08-10T00:00:00.000Z';
const ACTOR = Object.freeze({ host: 'host-1', session: 'session-1', agent: 'agent-1' });
const writer = createTodoStoreWriter({ caller: 'g5-authoring' });
const task = (id) => ({ task_id: id, title: id, lane: 'main', narrative_ref: null, compile_binding: null,
  narrative_anchor: null, parent_task_id: null, design_memo: 'NO_PLAN', phase_id: 'phase' });
const reference = (heading) => ({ repository: 'owner/repo', commit: 'a'.repeat(40), path: 'docs/a.md', heading, blob: 'b'.repeat(40) });
const set = { function: reference('Function'), data_flow: reference('Data flow'), state: reference('State') };

async function workspace(context) {
  const root = await mkdtemp(path.join(tmpdir(), 'lattice-diagrams-store-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '--quiet'], { cwd: root });
  await initializeTodoStore({ repoRoot: root, writer: createTodoStoreWriter({ caller: 'g4-migration' }),
    projectId: 'project-1', repositories: [{ repo_id: 'self', path: '.' }], now: NOW,
    plans: [{ genesis: { actor: ACTOR, recorded_at: NOW }, plan: { schema: 'lattice.todo_plan.v7', project_id: 'project-1',
      plan_key: 'p', plan_version: 'v1', predecessor_plan_digest: null, tasks: [task('A'), task('B')],
      hard_dependencies: [], joins: [], phases: [{ phase_id: 'phase', title: 'Phase', gate_policy: 'heavy',
        predecessor_phase_ids: [], required_evidence_slots: ['gate'] }], phase_accept_dependencies: [] } }] });
  const member = async () => (await readTodoStore({ repoRoot: root, now: NOW })).members[0];
  const append = (payload, validateProspectiveEvent = () => ({ ok: true })) => appendTodoEvent({ repoRoot: root, writer,
    planKey: 'p', now: NOW, validateProspectiveEvent,
    event: { kind: 'diagrams_recorded', actor: ACTOR, recorded_at: NOW, payload } });
  const revise = async (added, addedDiagramMarks) => {
    const previous = await member();
    const predecessor = { plan_version: previous.plan.plan_version, plan_digest: previous.plan.plan_digest,
      journal_head_digest: previous.journal.events.at(-1).event_digest };
    const task_migration = previous.plan.tasks.map(({ task_id: id }) => ({ from_task_id: id, to_task_id: id, state_policy: 'reset_pending' }));
    const phase_migration = [{ from_phase_id: 'phase', to_phase_id: 'phase', state_policy: 'reset' }];
    const desired = { ...previous.plan, plan_version: 'pending', predecessor_plan_digest: previous.plan.plan_digest,
      tasks: [...previous.plan.tasks, ...added.map(task)] };
    desired.plan_version = phaseTodoRevisionPlanVersion({ projectId: 'project-1', planKey: 'p', predecessor,
      desiredPlan: desired, taskMigration: task_migration, phaseMigration: phase_migration });
    const revision = { schema: 'lattice.phase_todo_revision.v5', project_id: 'project-1', plan_key: 'p', predecessor,
      desired_plan: buildTodoPlan(desired), task_migration, phase_migration, revision_digest: '' };
    revision.revision_digest = todoSelfDigest(revision, 'revision_digest');
    return applyPhaseTodoRevision({ repoRoot: root, writer, revision, actor: ACTOR, recordedAt: LATER, now: LATER, addedDiagramMarks });
  };
  return { root, member, append, revise };
}

test('a set is recorded once, judged under the lock, and the latest one is projected', async (context) => {
  const { member, append } = await workspace(context);
  await assert.rejects(append({ task_id: 'A', ...set }, () => ({ ok: false, code: 'DIAGRAMS_NOT_HOLDER', detail: { reason: 'not_holder' } })),
    { code: 'DIAGRAMS_NOT_HOLDER' });
  await assert.rejects(append({ task_id: 'Z', ...set }), { code: 'TASK_NOT_FOUND' });
  await assert.rejects(append({ task_id: 'A', ...set, state: { ...set.state, commit: 'main' } }), TypeError);
  assert.equal((await member()).plan_scoped.events.length, 0);
  const first = await append({ task_id: 'A', ...set });
  assert.equal((await append({ task_id: 'A', ...set })).unchanged, true);
  assert.equal((await member()).plan_scoped.events.length, 1);
  await append({ task_id: 'A', ...set, state: reference('Other') });
  const { records } = projectTodoTaskDiagrams((await member()).plan_scoped.events);
  assert.equal(records.get('A').state.heading, 'Other');
  assert.notEqual(records.get('A').event_digest, first.event.event_digest);
});

test('a revision carries sets and marks, reset tasks included, and marks only the tasks it adds', async (context) => {
  const { member, append, revise } = await workspace(context);
  await append({ task_id: 'A', ...set });
  await assert.rejects(revise(['D'], [{ task_id: 'A', reason: null }]), { code: 'REVISION_INVALID' });
  await revise(['D'], [{ task_id: 'D', reason: 'why' }]);
  await revise(['E'], []);
  const { records, marks } = projectTodoTaskDiagrams((await member()).plan_scoped.events);
  assert.deepEqual([...records.keys()], ['A']);
  assert.equal(records.get('A').recorded_at, NOW);
  assert.deepEqual([...marks.keys()], ['D']);
  assert.equal(marks.get('D').reason, 'why');
  assert.equal(marks.get('D').recorded_at, LATER);
});

test('a chart without the events gets no plan-scoped bytes, and the compact view passes member.diagrams through', async (context) => {
  const { root, member, revise } = await workspace(context);
  await revise(['D']);
  assert.equal((await member()).plan_scoped.events.length, 0);
  const { store } = await readTodoStoreForDisplay({ repoRoot: root, now: NOW });
  const diagrams = [{ task_id: 'A', recorded: false }];
  assert.deepEqual(compactDisplayStore({ ...store, members: [{ ...store.members[0], diagrams }] }).members[0].diagrams, diagrams);
});
