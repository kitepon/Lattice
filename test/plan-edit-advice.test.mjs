import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fixtureArgv } from './support/todo-add-fixture.mjs';

const BIN = path.resolve(import.meta.dirname, '../bin/lattice.mjs');

async function repo(context, seat) {
  const root = await mkdtemp(path.join(tmpdir(), 'lattice-edit-advice-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '--quiet'], { cwd: root });
  execFileSync('git', ['config', 'user.name', 'Fixture'], { cwd: root });
  execFileSync('git', ['config', 'user.email', 'fixture@example.invalid'], { cwd: root });
  await writeFile(path.join(root, 'x.md'), 'x\n');
  execFileSync('git', ['add', '.'], { cwd: root });
  execFileSync('git', ['commit', '--quiet', '-m', 'fixture'], { cwd: root });
  const env = { ...process.env, LATTICE_DASHBOARD_AUTOSTART: '0', LATTICE_RUNTIME_ERROR_REPORTING: '0', NO_COLOR: '1' };
  delete env.LATTICE_SEAT_ID;
  if (seat !== undefined) env.LATTICE_SEAT_ID = seat;
  const run = (args) => {
    const out = spawnSync(process.execPath, fixtureArgv(BIN, args), { cwd: root, encoding: 'utf8', env });
    return { status: out.status, out: out.stdout.trim() ? JSON.parse(out.stdout) : null, err: out.stderr };
  };
  const task = (id) => ({ task_id: id, purpose: 'Reach a verified state the next step can build on', title: id, kind: 'task', design_memo: id + 'を作る。', lane: 'main', narrative_ref: null,
    narrative_anchor: null, compile_binding: null, parent_task_id: null, phase_id: 'p' });
  const ref = (id) => ({ task_id: id });
  await writeFile(path.join(root, 'plan.json'), JSON.stringify({ schema: 'lattice.plan_create_input.v7', project_id: 'x',
    plan_key: 'ship', plan_version: 'v1', actor: { host: 'f', session: 'f', agent: 'f' }, recorded_at: new Date().toISOString(),
    tasks: ['lab', 'old', 'goal', 'live'].map(task),
    phases: [{ phase_id: 'p', title: 'p', gate_policy: 'heavy', predecessor_phase_ids: [], required_evidence_slots: ['proof'] }],
    hard_dependencies: [{ from: ref('lab'), to: ref('old') }, { from: ref('old'), to: ref('goal') }],
    joins: [], phase_accept_dependencies: [] }));
  const made = run(['plan', 'create', '--input', 'plan.json']);
  assert.equal(made.status, 0, made.err);
  return { run, root };
}

test('a progress-time edit returns the cut-off candidates and who to tell (chart creator), without blocking', async (context) => {
  const { run } = await repo(context, 'bot-chart-rep');
  assert.equal(run(['todo', 'start', '--plan', 'ship', '--task', 'live']).status, 0);
  const cut = run(['todo', 'predecessor', 'remove', '--plan', 'ship', '--task', 'goal', '--after', 'ship/old', '--reason', 'obsolete']);
  assert.equal(cut.status, 0, cut.err);
  assert.equal(cut.out.schema, 'lattice.todo_dependency_revision_result.v1');
  assert.deepEqual(cut.out.advice.findings.map(({ task_id: id }) => id).sort(), ['lab', 'old']);
  assert.equal(cut.out.advice.handoff.recipient.created_by, 'bot-chart-rep');
  assert.equal(cut.out.advice.handoff.delivery, 'none');
  assert.match(cut.out.advice.handoff.ask, /bot-chart-rep/u);
  assert.ok(cut.out.advice.handoff.items.every(({ why, proposed_change: change }) => why && change));
  const state = Object.fromEntries(run(['plan', 'show', 'ship']).out.tasks.map(({ task_id: id, state: s }) => [id, s]));
  assert.deepEqual([state.live, state.old, state.lab], ['in-progress', 'pending', 'pending']); // advisory: nothing retired
});

test('an unreadable creator still leaves the advisory with a manual lookup; an edit that cuts nothing has no advice', async (context) => {
  const { run } = await repo(context);
  const add = run(['todo', 'add', '--plan', 'ship', '--task', 'extra', '--title', 'extra', '--design-memo', 'NO_PLAN', '--phase', 'p', '--after', 'goal']);
  assert.equal(add.status, 0, add.err);
  assert.equal('advice' in add.out, false);
  const cut = run(['todo', 'predecessor', 'remove', '--plan', 'ship', '--task', 'goal', '--after', 'ship/old', '--reason', 'obsolete']);
  assert.equal(cut.status, 0, cut.err);
  assert.equal(cut.out.advice.handoff.recipient.created_by, null);
  assert.match(cut.out.advice.handoff.recipient.lookup, /charts list --json/u);
});

test('plan revise and a draft preview carry the same advisory', async (context) => {
  const { run, root } = await repo(context, 'bot-chart-rep');
  const shown = run(['plan', 'show', 'ship']).out;
  const desired = {
    schema: 'lattice.plan_create_input.v7', project_id: 'x', plan_key: 'ship', plan_version: 'v1',
    tasks: shown.tasks.map(({ task_id: id }) => ({ task_id: id, purpose: 'Reach a verified state the next step can build on', title: id, kind: 'task', design_memo: id + 'を作る。', lane: 'main', phase_id: 'p' })),
    phases: [{ phase_id: 'p', title: 'p' }],
    hard_dependencies: [{ from: { task_id: 'lab' }, to: { task_id: 'old' } }], // old -> goal is gone
  };
  await writeFile(path.join(root, 'rev.json'), JSON.stringify(desired));
  const revised = run(['plan', 'revise', '--input', 'rev.json', '--dry-run']);
  assert.equal(revised.status, 0, revised.err);
  assert.deepEqual(revised.out.advice.findings.map(({ task_id: id }) => id).sort(), ['lab', 'old']);
  await writeFile(path.join(root, 'd.json'), JSON.stringify({ schema: 'lattice.plan_draft.v1', plan_key: 'ship',
    steps: [{ before: 'goal', existing: { evidence_ref: 'x.md' }, result: { capability: 'deployed', acceptance: 'seen', feature_id: 'deployed' },
      unlink: [{ from: 'old', to: 'goal' }] }] }));
  const dry = run(['plan', 'backchain', '--draft', 'd.json', '--dry-run']);
  assert.equal(dry.status, 0, dry.err);
  assert.equal(dry.out.finding_handoff.recipient.created_by, 'bot-chart-rep');
  assert.deepEqual(dry.out.finding_handoff.items.map(({ task_id: id }) => id).sort(), ['lab', 'old']);
});

test('missing evidence alone is never handed off as a retirement candidate', async (context) => {
  const { run, root } = await repo(context, 'bot-chart-rep');
  await writeFile(path.join(root, 'd.json'), JSON.stringify({ schema: 'lattice.plan_draft.v1', plan_key: 'ship',
    steps: [{ before: 'goal', existing: { evidence_ref: 'gone.md' }, result: { capability: 'deployed', acceptance: 'seen', feature_id: 'deployed' } }] }));
  const dry = run(['plan', 'backchain', '--draft', 'd.json', '--dry-run']);
  assert.equal(dry.status, 0, dry.err);
  assert.deepEqual(dry.out.draft_findings.map(({ reason }) => reason), ['observation_unresolved']);
  assert.equal(dry.out.finding_handoff, null);
});

test('todo done returns the affected work and who to tell; the identical planned result needs recorded evidence, never evidence alone, and scope stays distinct', async (context) => {
  const { run, root } = await repo(context, 'bot-chart-rep');
  const goal = { purpose: 'p', outcome: 'o', acceptance: 'a' };
  const task = (id) => ({ task_id: id, purpose: 'Reach a verified state the next step can build on', title: id, kind: 'task', design_memo: id + 'を作る。' });
  const res = (cap, acc) => ({ capability: cap, acceptance: acc });
  await writeFile(path.join(root, 'd.json'), JSON.stringify({ schema: 'lattice.plan_draft.v1', plan_key: 'twin', goal,
    final: { task: task('goal'), result: res('goal', 'goal ok') },
    steps: [{ before: 'goal', task: task('sim'), result: res('same sentence', 'simulator') },
      { before: 'goal', task: task('same'), result: res('same sentence', 'simulator') },
      { before: 'goal', task: task('real'), result: res('same sentence', 'real provider') }] }));
  assert.equal(run(['plan', 'backchain', '--draft', 'd.json']).status, 0);
  assert.equal(run(['todo', 'start', '--plan', 'twin', '--task', 'sim']).status, 0);
  const done = run(['todo', 'done', '--plan', 'twin', '--task', 'sim', '--message', 'simulator run recorded']);
  assert.equal(done.status, 0, done.err);
  const hits = done.out.advice.findings.filter(({ reason }) => reason === 'completed_result_matches_planned');
  assert.deepEqual(hits.map(({ task_id: id }) => id), ['same']); // 'real' has another acceptance: a different result
  assert.equal(hits[0].evidence.message, 'simulator run recorded'); // the accepted record, not a flag
  assert.equal(done.out.advice.plan_version, done.out.plan_version); // the committed completion version
  assert.equal(done.out.status, 'done'); // completion and its recorded state are untouched
  assert.equal(done.out.advice.handoff.recipient.created_by, 'bot-chart-rep');
  assert.match(done.out.advice.handoff.ask, /same/u);
  const state = Object.fromEntries(run(['plan', 'show', 'twin']).out.tasks.map(({ task_id: id, state: s }) => [id, s]));
  assert.deepEqual([state.sim, state.same, state.real], ['done', 'pending', 'pending']);
  assert.equal(run(['todo', 'start', '--plan', 'twin', '--task', 'real']).status, 0);
  const bare = run(['todo', 'done', '--plan', 'twin', '--task', 'real']); // no evidence given: no equivalence claim
  assert.equal(bare.status, 0, bare.err);
  assert.equal(bare.out.advice?.findings.some(({ reason }) => reason === 'completed_result_matches_planned') ?? false, false);
});

test('a duplicate handoff names the real provider tasks, never a result id as a task; observation-only duplicates have no task to change', async (context) => {
  const { run, root } = await repo(context, 'bot-chart-rep');
  const res = { capability: 'same capability', acceptance: 'same acceptance' };
  const task = (id) => ({ task_id: id, purpose: 'Reach a verified state the next step can build on', title: id, kind: 'task', design_memo: id + 'を作る。' });
  await writeFile(path.join(root, 'd.json'), JSON.stringify({ schema: 'lattice.plan_draft.v1', plan_key: 'dup',
    goal: { purpose: 'p', outcome: 'o', acceptance: 'a' }, final: { task: task('goal'), result: { capability: 'goal', acceptance: 'goal ok' } },
    steps: [{ before: 'goal', task: task('stable'), result: { ...res, feature_id: 'current-capability' } },
      { before: 'goal', task: task('fallback'), result: { ...res, feature_id: 'second-capability' } }] }));
  const dry = run(['plan', 'backchain', '--draft', 'd.json', '--dry-run']);
  assert.equal(dry.status, 0, dry.err);
  const dup = dry.out.draft_findings.find(({ reason }) => reason === 'duplicate_result');
  assert.deepEqual([dup.feature_ids, dup.task_ids], [['current-capability', 'second-capability'], ['fallback', 'stable']]); // original finding kept
  assert.deepEqual(dry.out.finding_handoff.items.map(({ task_id: id }) => id).sort(), ['fallback', 'stable']);
  assert.ok(dry.out.finding_handoff.items.every(({ why }) => why.includes('current-capability') && /stable|fallback/u.test(why)));
  assert.equal(run(['plan', 'backchain', '--draft', 'd.json']).out.finding_handoff.items.length, 2);
  // F5: a retired provider no longer counts in duplicate_result; the active ones still do.
  assert.equal(run(['todo', 'retire', '--plan', 'dup', '--task', 'stable', '--reason', 'superseded']).status, 0);
  await writeFile(path.join(root, 'again.json'), JSON.stringify({ schema: 'lattice.plan_draft.v1', plan_key: 'dup',
    steps: [{ before: 'goal', task: task('third'), result: { ...res, feature_id: 'third-capability' } }] }));
  const finished = run(['plan', 'backchain', '--draft', 'again.json', '--dry-run']);
  assert.equal(finished.status, 0, finished.err);
  const left = finished.out.draft_findings.find(({ reason }) => reason === 'duplicate_result'); // active duplicates still report
  assert.deepEqual(left.task_ids, ['fallback', 'third']);
  await writeFile(path.join(root, 'o.json'), JSON.stringify({ schema: 'lattice.plan_draft.v1', plan_key: 'obs',
    goal: { purpose: 'p', outcome: 'o', acceptance: 'a' }, final: { task: task('goal'), result: { capability: 'goal', acceptance: 'goal ok' } },
    steps: [{ before: 'goal', existing: { evidence_ref: 'x.md' }, result: { ...res, feature_id: 'seen' } },
      { before: 'goal', unknown: { reason: 'r', question: 'q' }, result: { ...res, feature_id: 'open' } }] }));
  const only = run(['plan', 'backchain', '--draft', 'o.json', '--dry-run']);
  assert.equal(only.status, 0, only.err);
  assert.equal(only.out.draft_findings.some(({ reason }) => reason === 'duplicate_result'), true);
  assert.equal(only.out.finding_handoff, null);
});
