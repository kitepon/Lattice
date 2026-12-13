import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

const BIN = path.resolve(import.meta.dirname, '../bin/lattice.mjs');
const ACTOR = { host: 'fixture', session: 'fixture', agent: 'fixture' };

async function repo(context) {
  const root = await mkdtemp(path.join(tmpdir(), 'lattice-plan-draft-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '--quiet'], { cwd: root });
  execFileSync('git', ['config', 'user.name', 'Fixture'], { cwd: root });
  execFileSync('git', ['config', 'user.email', 'fixture@example.invalid'], { cwd: root });
  await writeFile(path.join(root, 'observed.md'), '# observed result\n');
  execFileSync('git', ['add', '.'], { cwd: root });
  execFileSync('git', ['commit', '--quiet', '-m', 'fixture'], { cwd: root });
  return root;
}

function run(root, args) {
  const out = spawnSync(process.execPath, [BIN, ...args], {
    cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env: {
      ...process.env, LATTICE_DASHBOARD_AUTOSTART: '0', LATTICE_RUNTIME_ERROR_REPORTING: '0', NO_COLOR: '1',
    },
  });
  return { status: out.status, out: out.stdout.trim() === '' ? null : JSON.parse(out.stdout),
    err: out.stderr.trim().startsWith('{') ? JSON.parse(out.stderr.trim().split('\n').pop()) : out.stderr };
}

const GOAL = { purpose: '利用者が結果を受け取る。', outcome: '結果が届く。', acceptance: '届いたことを観測できる。' };
const task = (id, extra = {}) => ({ task_id: id, purpose: 'Reach a verified state the next step can build on', title: id, kind: 'task', design_memo: `${id}を作る。`, ...extra });
const legacyTask = (id) => { const { purpose, ...rest } = task(id); return rest; };
const result = (name) => ({ capability: `${name}の結果`, acceptance: `${name}を確認できる`});

async function draft(root, name, value) {
  await writeFile(path.join(root, name), `${JSON.stringify({ schema: 'lattice.plan_draft.v1', ...value })}\n`);
}
const deps = (plan) => plan.hard_dependencies.map(({ from, to }) => `${from.task_id}>${to.task_id}`).sort();

test('new plan: goal task first, two predecessors written downstream-first, a second branch returns to a placed task', async (context) => {
  const root = await repo(context);
  const template = run(root, ['plan', 'backchain', '--template', '--json']);
  assert.equal(template.status, 0, JSON.stringify(template.err));
  assert.equal(template.out.schema, 'lattice.plan_draft.v1');
  await draft(root, 'd.json', { plan_key: 'ship', goal: GOAL, final: { task: task('goal'), result: result('goal') },
    steps: [
      { before: 'goal', task: task('build'), result: result('build') },
      { before: 'build', task: task('design'), result: result('design') },
      { before: 'build', task: task('fixtures'), result: result('fixtures'), after: ['design'] },
    ] });
  const dry = run(root, ['plan', 'backchain', '--draft', 'd.json', '--dry-run']);
  assert.equal(dry.status, 0, JSON.stringify(dry.err));
  assert.equal(dry.out.draft.mode, 'create');
  assert.deepEqual(dry.out.draft.added_task_ids, ['goal', 'build', 'design', 'fixtures']);
  const made = run(root, ['plan', 'backchain', '--draft', 'd.json']);
  assert.equal(made.status, 0, JSON.stringify(made.err));
  const shown = run(root, ['plan', 'show', 'ship']).out;
  assert.deepEqual(deps(shown), ['build>goal', 'design>build', 'design>fixtures', 'fixtures>build']);
  assert.equal(shown.goal.outcome, GOAL.outcome);
  const ready = run(root, ['todo', 'status']).out;
  assert.ok(JSON.stringify(ready).includes('design'));
});

async function abPlan(root) {
  await draft(root, 'base.json', { plan_key: 'ship', goal: GOAL, final: { task: task('goal'), result: result('goal') },
    steps: [{ before: 'goal', task: task('B'), result: result('B') },
      { before: 'B', task: task('A'), result: result('A') },
      { before: 'goal', task: task('other'), result: result('other') }] });
  assert.equal(run(root, ['plan', 'backchain', '--draft', 'base.json']).status, 0);
}

test('revision: Y before B, X before Y, link existing A, replace A to B; unrelated work keeps its state', async (context) => {
  const root = await repo(context);
  await abPlan(root);
  for (const id of ['A', 'other']) assert.equal(run(root, ['todo', 'start', '--plan', 'ship', '--task', id]).status, 0);
  assert.equal(run(root, ['todo', 'done', '--plan', 'ship', '--task', 'A', '--evidence', 'observed.md']).status, 0);
  const version = run(root, ['plan', 'show', 'ship']).out.plan_version;
  await draft(root, 'rev.json', { plan_key: 'ship', base_plan_version: version,
    steps: [
      { before: 'B', task: task('Y'), result: result('Y') },
      { before: 'Y', task: task('X'), result: result('X'), after: ['A'], unlink: [{ from: 'A', to: 'B' }] },
    ] });
  const dry = run(root, ['plan', 'backchain', '--draft', 'rev.json', '--dry-run']);
  assert.equal(dry.status, 0, JSON.stringify(dry.err));
  assert.equal(dry.out.operation, 'revise');
  assert.deepEqual(dry.out.draft.edge_changes.removed, [{ from: 'A', to: 'B' }]);
  assert.deepEqual(dry.out.draft.edge_changes.added.map(({ from, to }) => `${from}>${to}`).sort(), ['A>X', 'X>Y', 'Y>B']);
  const published = run(root, ['plan', 'backchain', '--draft', 'rev.json']);
  assert.equal(published.status, 0, JSON.stringify(published.err));
  const shown = run(root, ['plan', 'show', 'ship']).out;
  assert.deepEqual(deps(shown), ['A>X', 'B>goal', 'X>Y', 'Y>B', 'other>goal']);
  const state = Object.fromEntries(shown.tasks.map(({ task_id: id, state: s }) => [id, s]));
  assert.equal(state.A, 'done');
  assert.equal(state.other, 'in-progress');
  assert.equal(state.X, 'pending');
  // stale: the same draft against the new plan names a task that now exists, and an old base is refused
  const again = run(root, ['plan', 'backchain', '--draft', 'rev.json', '--dry-run']);
  assert.equal(again.status, 1);
  assert.equal(again.err.message, 'draft_base_stale');
  assert.equal(again.err.detail.current_plan_version, shown.plan_version);
});

test('legacy plan without a recorded chain: author starts at a task, nothing else resets', async (context) => {
  const root = await repo(context);
  await writeFile(path.join(root, 'plain.json'), JSON.stringify({ schema: 'lattice.plan_create_input.v4',
    project_id: 'x', plan_key: 'old', plan_version: 'v1', actor: ACTOR, recorded_at: new Date().toISOString(),
    tasks: ['a', 'b', 'c'].map((id) => ({ ...legacyTask(id), lane: 'main', narrative_ref: null, narrative_anchor: null,
      compile_binding: null, parent_task_id: null, phase_id: 'p' })),
    phases: [{ phase_id: 'p', title: 'p', gate_policy: 'heavy', predecessor_phase_ids: [], required_evidence_slots: ['proof'] }],
    hard_dependencies: [{ from: { task_id: 'a' }, to: { task_id: 'b' } }, { from: { task_id: 'b' }, to: { task_id: 'c' } }],
    joins: [], phase_accept_dependencies: [] }));
  assert.equal(run(root, ['plan', 'create', '--input', 'plain.json']).status, 0);
  assert.equal(run(root, ['todo', 'start', '--plan', 'old', '--task', 'a']).status, 0);
  await draft(root, 'rev.json', { plan_key: 'old', steps: [{ before: 'b', task: task('y'), result: result('y'), after: ['a'], unlink: [{ from: 'a', to: 'b' }] }] });
  const dry = run(root, ['plan', 'backchain', '--draft', 'rev.json', '--dry-run']);
  assert.equal(dry.status, 0, JSON.stringify(dry.err));
  assert.equal(dry.out.draft.unassessed_task_count, 1); // c is not on the declared branch
  assert.deepEqual(dry.out.task_migration.map(({ from_task_id: id, state_policy: p }) => `${id}:${p}`),
    ['a:carry_reconciled_metadata', 'b:carry_reconciled_metadata', 'c:carry_reconciled_metadata']);
  assert.equal(run(root, ['plan', 'backchain', '--draft', 'rev.json']).status, 0);
  assert.equal(run(root, ['plan', 'show', 'old']).out.tasks.find(({ task_id: id }) => id === 'a').state, 'in-progress');
});

test('findings are advisory: unused output, missing observation, matched observation, duplicate result; publish still works', async (context) => {
  const root = await repo(context);
  await draft(root, 'd.json', { plan_key: 'ship', goal: GOAL, final: { task: task('goal'), result: result('goal') },
    steps: [
      { before: 'goal', task: task('lab'), result: result('lab') },
      { before: 'goal', task: task('release'), result: { ...result('release'), capability: 'labの結果', acceptance: 'labを確認できる' } },
    ],
    observations: [{ feature_id: 'lab', evidence_ref: 'observed.md' }, { feature_id: 'release', evidence_ref: 'nowhere.md' }] });
  const dry = run(root, ['plan', 'backchain', '--draft', 'd.json', '--dry-run']);
  assert.equal(dry.status, 0, JSON.stringify(dry.err));
  assert.deepEqual(dry.out.draft_findings.map(({ reason }) => reason).sort(),
    ['duplicate_result', 'observation_unresolved', 'planned_provider_has_observation']);
  assert.equal(run(root, ['plan', 'backchain', '--draft', 'd.json']).status, 0);
});

test('misplaced step names the order problem and the available downstream tasks', async (context) => {
  const root = await repo(context);
  await draft(root, 'd.json', { plan_key: 'ship', goal: GOAL, final: { task: task('goal'), result: result('goal') },
    steps: [{ before: 'later', task: task('x'), result: result('x') }, { before: 'goal', task: task('later'), result: result('later') }] });
  const bad = run(root, ['plan', 'backchain', '--draft', 'd.json', '--dry-run']);
  assert.equal(bad.status, 1);
  assert.equal(bad.err.message, 'step_out_of_order');
  assert.equal(bad.err.detail.introduced_at_step, 1);
});

test('a plan that carries function-split metadata (v9) is revised by a draft and keeps its split task', async (context) => {
  const root = await mkdtemp(path.join(tmpdir(), 'lattice-draft-v9-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  git('init', '--quiet');
  await mkdir(path.join(root, 'src'));
  await writeFile(path.join(root, 'src', 'a.js'), 'export function alpha() { return 1; }\n');
  git('add', '.');
  git('-c', 'user.name=f', '-c', 'user.email=f@f', 'commit', '--quiet', '-m', 'base');
  await writeFile(path.join(root, 'plan.json'), JSON.stringify({
    schema: 'lattice.plan_create_input.v5', plan_key: 'dev', phases: [{ phase_id: 'p', title: 'phase' }],
    tasks: [['U', 'lane-a'], ['T', 'lane-b'], ['W', 'lane-a']].map(([task_id, lane]) => ({
      task_id, title: task_id, phase_id: 'p', kind: 'task', design_memo: 'NO_PLAN', lane })) }));
  const ok = (args) => { const r = run(root, args); assert.equal(r.status, 0, JSON.stringify(r.err)); return r.out; };
  ok(['plan', 'create', '--input', 'plan.json']);
  ok(['todo', 'independence', 'mode', '--plan', 'dev', '--set', 'witness', '--reason', 'fixture']);
  for (const id of ['U', 'T']) ok(['todo', 'independence', 'witness', 'declare', '--plan', 'dev', '--task', id, '--owns', 'src/a.js#alpha']);
  ok(['todo', 'start', '--plan', 'dev', '--task', 'U']);
  ok(['todo', 'start', '--plan', 'dev', '--task', 'T']);
  const before = run(root, ['plan', 'show', 'dev']).out;
  assert.equal(before.plan_schema, 'lattice.todo_plan.v9');
  await draft(root, 'rev.json', { plan_key: 'dev', steps: [{ before: 'W', task: task('V', { phase_id: 'p' }), result: result('V') }] });
  const published = run(root, ['plan', 'backchain', '--draft', 'rev.json']);
  assert.equal(published.status, 0, JSON.stringify(published.err));
  const after = run(root, ['plan', 'show', 'dev']).out;
  assert.equal(after.plan_schema, 'lattice.todo_plan.v10'); // a draft that states purposes upgrades the legacy plan (ADR 0208)
  assert.deepEqual(after.tasks.map(({ task_id: id }) => id).sort(), [...before.tasks.map(({ task_id: id }) => id), 'V'].sort());
  assert.equal(after.tasks.find(({ task_id: id }) => id === 'U').state, 'in-progress');
});

async function legacy(root, key, tasks, edges, joins = []) {
  await writeFile(path.join(root, key + '.json'), JSON.stringify({ schema: 'lattice.plan_create_input.v4',
    project_id: 'x', plan_key: key, plan_version: 'v1', actor: ACTOR, recorded_at: new Date().toISOString(),
    tasks: tasks.map((id) => ({ ...legacyTask(id), lane: 'main', narrative_ref: null, narrative_anchor: null,
      compile_binding: null, parent_task_id: null, phase_id: 'p' })),
    phases: [{ phase_id: 'p', title: 'p', gate_policy: 'heavy', predecessor_phase_ids: [], required_evidence_slots: ['proof'] }],
    hard_dependencies: edges.map(([from, to]) => ({ from: { task_id: from }, to: { task_id: to } })),
    joins: joins.map(([before, after], i) => ({ id: `join-${i}`, before: { task_id: before }, after: after.map((id) => ({ task_id: id })) })),
    phase_accept_dependencies: [] }));
  const made = run(root, ['plan', 'create', '--input', key + '.json']);
  assert.equal(made.status, 0, JSON.stringify(made.err));
}

test('same capability with different acceptance is two results, not a duplicate', async (context) => {
  const root = await repo(context);
  await draft(root, 'd.json', { plan_key: 'ship', goal: GOAL, final: { task: task('goal'), result: result('goal') },
    steps: [
      { before: 'goal', task: task('fixture'), result: { capability: '同じ文', acceptance: 'simulator で確認できる' } },
      { before: 'goal', task: task('native'), result: { capability: '同じ文', acceptance: '実機の provider で確認できる' } },
    ] });
  const dry = run(root, ['plan', 'backchain', '--draft', 'd.json', '--dry-run']);
  assert.equal(dry.status, 0, JSON.stringify(dry.err));
  assert.deepEqual(dry.out.draft_findings, []);
});

test('unreadable evidence is a finding: the result stays unresolved and the plan is published', async (context) => {
  const root = await repo(context);
  await draft(root, 'd.json', { plan_key: 'ship', goal: GOAL, final: { task: task('goal'), result: result('goal') },
    steps: [
      { before: 'goal', existing: { evidence_ref: 'missing.md' }, result: { ...result('seen'), feature_id: 'seen' } },
      { before: 'goal', existing: { evidence_ref: 'observed.md' }, result: { ...result('ok'), feature_id: 'ok' } },
    ],
    observations: [{ feature_id: 'ok', evidence_ref: 'observed.md' }, { feature_id: 'nothing', evidence_ref: 'observed.md' }] });
  const dry = run(root, ['plan', 'backchain', '--draft', 'd.json', '--dry-run']);
  assert.equal(dry.status, 0, JSON.stringify(dry.err));
  assert.deepEqual(dry.out.unknown_feature_ids, ['seen']);
  assert.deepEqual(dry.out.draft_findings.map(({ reason }) => reason).sort(),
    ['observation_noted', 'observation_unresolved', 'observation_unresolved']);
  assert.equal(run(root, ['plan', 'backchain', '--draft', 'd.json']).status, 0);
});

test('cutting a branch off the goal names that branch as unused and keeps other purposes', async (context) => {
  const root = await repo(context);
  await legacy(root, 'lab', ['lab-account', 'lab-test', 'old-release', 'goal', 'native-run'],
    [['lab-account', 'lab-test'], ['lab-test', 'old-release'], ['old-release', 'goal']]);
  await draft(root, 'd.json', { plan_key: 'lab', steps: [{ before: 'goal', existing: { evidence_ref: 'observed.md' },
    result: { ...result('deployed'), feature_id: 'deployed' }, unlink: [{ from: 'old-release', to: 'goal' }] }] });
  const dry = run(root, ['plan', 'backchain', '--draft', 'd.json', '--dry-run']);
  assert.equal(dry.status, 0, JSON.stringify(dry.err));
  const unused = dry.out.draft_findings.filter(({ reason }) => reason === 'unused_output').map(({ task_id: id }) => id).sort();
  assert.deepEqual(unused, ['lab-account', 'lab-test', 'old-release']);
  assert.equal(dry.out.draft.unassessed_task_count, 1); // native-run is another purpose: untouched, unjudged
  assert.equal(run(root, ['plan', 'backchain', '--draft', 'd.json']).status, 0);
  assert.equal(run(root, ['plan', 'show', 'lab']).out.tasks.length, 5);
});

test('a large ordinary plan takes one local insertion', async (context) => {
  const root = await repo(context);
  const ids = Array.from({ length: 2050 }, (_, i) => `t${i}`);
  await legacy(root, 'big', ids, ids.slice(1).filter((_, i) => (i + 1) % 10 !== 0).map((id, k) => [ids[ids.indexOf(id) - 1], id]));
  await draft(root, 'd.json', { plan_key: 'big', steps: [{ before: 't5', task: task('inserted'), result: result('inserted') }] });
  const dry = run(root, ['plan', 'backchain', '--draft', 'd.json', '--dry-run']);
  assert.equal(dry.status, 0, JSON.stringify(dry.err));
  const made = run(root, ['plan', 'backchain', '--draft', 'd.json']);
  assert.equal(made.status, 0, JSON.stringify(made.err));
  assert.equal(run(root, ['plan', 'show', 'big']).out.tasks.length, 2051);
});

test('the structured-input route (--input) takes a draft too', async (context) => {
  const root = await repo(context);
  await draft(root, 'd.json', { plan_key: 'ship', goal: GOAL, final: { task: task('goal'), result: result('goal') } });
  const made = run(root, ['plan', 'backchain', '--input', 'd.json']);
  assert.equal(made.status, 0, JSON.stringify(made.err));
  assert.equal(made.out.draft.mode, 'create');
});

test('a shared branch another task still joins on is kept; only the cut result is a candidate', async (context) => {
  const root = await repo(context);
  await legacy(root, 'lab', ['lab-account', 'lab-test', 'old-release', 'goal', 'native-run'],
    [['lab-account', 'lab-test'], ['lab-test', 'old-release'], ['old-release', 'goal']], [['native-run', ['lab-test']]]);
  await draft(root, 'd.json', { plan_key: 'lab', steps: [{ before: 'goal', existing: { evidence_ref: 'observed.md' },
    result: { ...result('deployed'), feature_id: 'deployed' }, unlink: [{ from: 'old-release', to: 'goal' }] }] });
  const dry = run(root, ['plan', 'backchain', '--draft', 'd.json', '--dry-run']);
  assert.equal(dry.status, 0, JSON.stringify(dry.err));
  assert.deepEqual(dry.out.draft_findings.filter(({ reason }) => reason === 'unused_output').map(({ task_id: id }) => id), ['old-release']);
});

test('a carried receipt that is gone later is an advisory finding and the draft stays usable', async (context) => {
  const root = await repo(context);
  await draft(root, 'd.json', { plan_key: 'ship', goal: GOAL, final: { task: task('goal'), result: result('goal') },
    steps: [{ before: 'goal', existing: { evidence_ref: 'observed.md' }, result: { ...result('seen'), feature_id: 'seen' } },
      { before: 'goal', task: task('native'), result: result('native') }] });
  assert.equal(run(root, ['plan', 'backchain', '--draft', 'd.json']).status, 0);
  execFileSync('git', ['rm', '-q', '-f', 'observed.md'], { cwd: root });
  const version = run(root, ['plan', 'show', 'ship']).out.plan_version;
  await draft(root, 'rev.json', { plan_key: 'ship', base_plan_version: version,
    steps: [{ before: 'native', task: task('indep'), result: result('indep') }] });
  const dry = run(root, ['plan', 'backchain', '--draft', 'rev.json', '--dry-run']);
  assert.equal(dry.status, 0, JSON.stringify(dry.err));
  const gap = dry.out.draft_findings.find(({ reason }) => reason === 'observation_unresolved');
  assert.deepEqual([gap.feature_id, gap.cause, gap.carried], ['seen', 'missing', true]);
  assert.equal(run(root, ['plan', 'backchain', '--draft', 'rev.json']).status, 0);
});

test('a task a light edit added to a bound plan (empty chain entry) can still be the downstream of a draft step, e.g. an approval-box predecessor', async (context) => {
  const root = await repo(context);
  await draft(root, 'base.json', { plan_key: 'maint', goal: GOAL, final: { task: task('goal'), result: result('goal') },
    steps: [{ before: 'goal', task: task('t05'), result: result('t05') }] });
  assert.equal(run(root, ['plan', 'backchain', '--draft', 'base.json']).status, 0);
  // a light revision adds a task to the bound plan: its chain entry provides nothing
  const shown = run(root, ['plan', 'show', 'maint']).out;
  const tasks = [...shown.tasks.map(({ task_id: id, purpose, title, lane, phase_id: ph, design_memo: memo }) => ({ task_id: id, purpose, title, lane, phase_id: ph, kind: 'task', design_memo: memo })),
    { task_id: 'extra', purpose: 'Reach a verified state the next step can build on', title: 'extra', lane: 'main', phase_id: 'main', kind: 'task', design_memo: 'extra memo' }];
  await writeFile(path.join(root, 'rev.json'), JSON.stringify({ schema: 'lattice.plan_create_input.v7', plan_key: 'maint',
    phases: shown.phases.map(({ phase_id: id, title }) => ({ phase_id: id, title })), tasks, hard_dependencies: shown.hard_dependencies }));
  const revised = run(root, ['plan', 'revise', '--input', path.join(root, 'rev.json'), '--json']);
  assert.equal(revised.status, 0, JSON.stringify(revised.err));
  await draft(root, 'gate.json', { plan_key: 'maint', steps: [{ before: 'extra', task: task('gate', { lane: 'approval-box' }), result: result('gate') }] });
  const dry = run(root, ['plan', 'backchain', '--draft', 'gate.json', '--dry-run']);
  assert.equal(dry.status, 0, JSON.stringify(dry.err));
  assert.equal(run(root, ['plan', 'backchain', '--draft', 'gate.json']).status, 0);
  assert.deepEqual(run(root, ['plan', 'show', 'maint']).out.hard_dependencies.map(({ from, to }) => from.task_id + '>' + to.task_id).sort(), ['gate>extra', 't05>goal']);
});

test('a draft that adds several steps declares each owns/reads cleanly (no .write.lock self-contention)', async (context) => {
  const root = await mkdtemp(path.join(tmpdir(), 'lattice-draft-decl-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  git('init', '--quiet');
  await mkdir(path.join(root, 'src'));
  await writeFile(path.join(root, 'src', 'a.js'), 'export function alpha() {}\nexport function beta() {}\nexport function gamma() {}\nexport function delta() {}\n');
  git('add', '.');
  git('-c', 'user.name=f', '-c', 'user.email=f@f', 'commit', '--quiet', '-m', 'base');
  await writeFile(path.join(root, 'plan.json'), JSON.stringify({
    schema: 'lattice.plan_create_input.v5', plan_key: 'dev', phases: [{ phase_id: 'p', title: 'phase' }],
    tasks: [{ task_id: 'W', title: 'W', phase_id: 'p', kind: 'task', design_memo: 'NO_PLAN', lane: 'lane-a' }] }));
  const ok = (args) => { const r = run(root, args); assert.equal(r.status, 0, JSON.stringify(r.err)); return r.out; };
  ok(['plan', 'create', '--input', 'plan.json']);
  ok(['todo', 'independence', 'mode', '--plan', 'dev', '--set', 'witness', '--reason', 'fixture']);
  const names = ['alpha', 'beta', 'gamma', 'delta'];
  await draft(root, 'rev.json', { plan_key: 'dev', steps: names.map((name, index) => ({ before: 'W',
    task: task(`N${index}`, { phase_id: 'p', owns: [`src/a.js#${name}`], reads: ['src/a.js#alpha'] }), result: result(`N${index}`) })) });
  const published = ok(['plan', 'backchain', '--draft', 'rev.json']);
  assert.deepEqual(Object.keys(published.declarations).sort(), ['N0', 'N1', 'N2', 'N3']);
  for (const [id, declaration] of Object.entries(published.declarations)) assert.equal(declaration.written, true, `${id}: ${JSON.stringify(declaration)}`);
});
