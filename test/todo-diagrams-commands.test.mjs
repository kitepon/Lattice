// `todo diagrams set | need | show`, the start option, the done notice and the display field. docs/architecture/dfd-task-diagrams.md

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

const CLI = path.resolve(import.meta.dirname, '../bin/lattice.mjs');
const DOC = ['## Function', '```mermaid\nflowchart LR\n  a --> b\n```', '## Data flow',
  '```mermaid\nsequenceDiagram\n  A->>B: go\n```', '## State', 'Stateless: none', ''].join('\n\n');
const REFS = ['--function', 'docs/d.md#Function', '--data-flow', 'docs/d.md#Data flow', '--state', 'docs/d.md#State'];

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8',
  env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid',
    GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' } }).trim();

/** A standalone chart repo holding a pushed design: root -> A, B (parallel) -> goal. */
async function workspace(context, schema = 'lattice.plan_create_input.v5') {
  const base = await mkdtemp(path.join(tmpdir(), 'lattice-diagrams-cli-'));
  context.after(() => rm(base, { recursive: true, force: true }));
  const origin = path.join(base, 'origin');
  await mkdir(path.join(origin, 'docs'), { recursive: true });
  git(origin, 'init', '--quiet', '-b', 'main');
  await writeFile(path.join(origin, 'docs/d.md'), DOC);
  git(origin, 'add', '-A');
  git(origin, 'commit', '--quiet', '-m', 'design');
  git(base, 'clone', '--quiet', origin, 'chart');
  const chart = path.join(base, 'chart');
  const run = (agent, args) => spawnSync(process.execPath, [CLI, ...args], { cwd: chart, encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1', LATTICE_DASHBOARD_AUTOSTART: '0', LATTICE_RUNTIME_ERROR_REPORTING: '0',
      LATTICE_TODO_ACTOR_HOST: 'fixture', LATTICE_TODO_ACTOR_SESSION: agent, LATTICE_TODO_ACTOR_AGENT: agent,
      LATTICE_SEAT_ID: agent, LATTICE_CHARTS_ROOT: '', LATTICE_PROJECT_ID: '', LATTICE_DIAGRAM_STORES: '' } });
  const ok = (agent, ...args) => {
    const result = run(agent, args);
    assert.equal(result.status, 0, `${args.join(' ')}\n${result.stderr}\n${result.stdout}`);
    return JSON.parse(result.stdout.trim().split('\n').at(-1));
  };
  const refused = (agent, ...args) => {
    const result = run(agent, args);
    assert.notEqual(result.status, 0, `${args.join(' ')} should refuse\n${result.stdout}`);
    return JSON.parse(result.stderr.trim().split('\n').at(-1));
  };
  const task = (id, lane) => ({ task_id: id, title: `Task ${id}`, lane, phase_id: 'p', kind: 'task', design_memo: 'NO_PLAN',
    ...(schema.endsWith('.v7') ? { purpose: `result ${id} is usable` } : {}) });
  const edge = (from, to) => ({ from: { plan_key: 'a', task_id: from }, to: { plan_key: 'a', task_id: to } });
  await writeFile(path.join(base, 'plan.json'), JSON.stringify({ schema, plan_key: 'a',
    phases: [{ phase_id: 'p', title: 'phase' }],
    tasks: [task('root', 'bot-r'), task('A', 'bot-a'), task('B', 'bot-b'), task('goal', 'bot-r')],
    hard_dependencies: [edge('root', 'A'), edge('root', 'B'), edge('A', 'goal'), edge('B', 'goal')] }));
  ok('bot-r', 'plan', 'create', '--input', path.join(base, 'plan.json'));
  const at = (id) => ['--plan', 'a', '--task', id];
  const show = (id) => ok('bot-r', 'todo', 'diagrams', 'show', ...at(id));
  const status = (id) => ok('bot-r', 'todo', 'show', ...at(id)).state.status;
  const display = () => ok('bot-r', 'todo', 'display', 'read', '--compact').store.members[0].diagrams;
  return { ok, refused, at, show, status, display };
}

test('set: the holder records an upstream set that the branches inherit; others are refused', async (context) => {
  const { ok, refused, at, show, display } = await workspace(context);
  assert.equal(refused('bot-r', 'todo', 'diagrams', 'set', ...at('root'), ...REFS).code, 'DIAGRAMS_NOT_HOLDER');
  assert.equal(refused('bot-a', 'todo', 'diagrams', 'set', ...at('A'), ...REFS).code, 'DIAGRAMS_BELONG_UPSTREAM');

  const started = ok('bot-r', 'todo', 'start', ...at('root'), '--function', 'docs/d.md#Function');
  assert.equal(started.status, 'in-progress');
  assert.deepEqual([started.diagrams.recorded, started.diagrams.failures.map(({ code }) => code)],
    [false, ['diagram_missing', 'diagram_missing']]);
  const failed = refused('bot-r', 'todo', 'diagrams', 'set', ...at('root'), ...REFS.slice(0, 4), '--state', 'docs/d.md#None');
  assert.deepEqual([failed.code, failed.detail.failures.map(({ code }) => code)], ['DIAGRAMS_REFUSED', ['heading_not_found']]);
  assert.equal(refused('bot-a', 'todo', 'diagrams', 'set', ...at('root'), ...REFS).code, 'DIAGRAMS_NOT_HOLDER');

  const again = ok('bot-r', 'todo', 'start', ...at('root'), ...REFS);
  assert.deepEqual([again.unchanged, again.diagrams.recorded], [true, true]);
  assert.equal(ok('bot-r', 'todo', 'diagrams', 'set', ...at('root'), ...REFS).unchanged, true);
  assert.deepEqual(show('A').sources.map(({ task_id: id, lane }) => [id, lane]), [['root', 'bot-r']]);
  assert.equal(show('A').recorded, true);
  assert.deepEqual(display().find(({ task_id: id }) => id === 'B'),
    { task_id: 'B', recorded: true, sources: ['root'], branched: true, drawing: false });
  assert.equal(ok('bot-r', 'todo', 'show', ...at('B')).diagrams.sources[0].state.heading, 'State');
  assert.equal(refused('bot-r', 'todo', 'diagrams', 'need', ...at('root'), '--lane', 'bot-d').code, 'DIAGRAMS_RECORDED');
});

test('need: one drawing task before the callers, an in-progress caller back to pending, join and the done notice', async (context) => {
  const { ok, refused, at, show, status, display } = await workspace(context);
  ok('bot-r', 'todo', 'start', ...at('root'));
  ok('bot-r', 'todo', 'done', ...at('root'), '--message', 'done');
  ok('bot-a', 'todo', 'start', ...at('A'));
  assert.equal(refused('bot-b', 'todo', 'diagrams', 'need', ...at('A'), '--lane', 'bot-d').code, 'DIAGRAMS_NOT_HOLDER');
  assert.equal(refused('bot-a', 'todo', 'diagrams', 'need', ...at('A')).code, 'INPUT_INVALID');

  const need = ok('bot-a', 'todo', 'diagrams', 'need', ...at('A'), '--lane', 'bot-d');
  assert.deepEqual([need.drawing_task_id, need.created, need.waiting, need.without_set], ['diagrams-A', true, ['A'], ['B']]);
  assert.equal(status('A'), 'pending');
  assert.deepEqual([show('A').recorded, show('A').gaps, show('diagrams-A').drawing], [false, ['diagrams-A'], true]);

  assert.equal(refused('bot-b', 'todo', 'diagrams', 'need', ...at('B'), '--lane', 'bot-d').code, 'DRAWING_TASK_EXISTS');
  assert.equal(refused('bot-b', 'todo', 'diagrams', 'need', ...at('B'), '--join', 'root').code, 'NOT_A_DRAWING_TASK');
  ok('bot-b', 'todo', 'start', ...at('B'));
  const joined = ok('bot-b', 'todo', 'diagrams', 'need', ...at('B'), '--join', 'diagrams-A');
  assert.deepEqual([joined.created, joined.waiting], [false, ['B']]);
  assert.equal(status('B'), 'pending');
  assert.equal(ok('bot-b', 'todo', 'diagrams', 'need', ...at('B'), '--join', 'diagrams-A').unchanged, true);

  ok('bot-d', 'todo', 'start', ...at('diagrams-A'));
  const done = ok('bot-d', 'todo', 'done', ...at('diagrams-A'), '--message', 'drawn');
  assert.match(done.diagrams_missing.next_action, /todo diagrams set --plan a --task diagrams-A/u);
  ok('bot-b', 'todo', 'start', ...at('B'));
  assert.equal(refused('bot-b', 'todo', 'diagrams', 'need', ...at('B'), '--join', 'diagrams-A').code, 'DRAWING_TASK_MISSING_SET');
  assert.equal(refused('bot-x', 'todo', 'diagrams', 'set', ...at('diagrams-A'), ...REFS).code, 'DIAGRAMS_NOT_HOLDER');
  ok('bot-d', 'todo', 'diagrams', 'set', ...at('diagrams-A'), ...REFS);
  assert.equal(show('B').recorded, true);
  assert.deepEqual(display().find(({ task_id: id }) => id === 'A').sources, ['diagrams-A']);
});

test('need beside a drawing task done without a set: refused until set or retire, and --new repeats as --join', async (context) => {
  for (const way of ['set', 'retire']) {
    const { ok, refused, at, show } = await workspace(context);
    ok('bot-a', 'todo', 'diagrams', 'need', ...at('A'), '--lane', 'bot-d');
    const again = ['todo', 'diagrams', 'need', ...at('A'), '--lane', 'bot-d', '--new', 'second'];
    assert.equal(ok('bot-a', ...again).drawing_task_id, 'diagrams-A-2');
    const repeated = ok('bot-a', ...again, '--also', 'B');
    assert.deepEqual([repeated.drawing_task_id, repeated.created, show('B').gaps], ['diagrams-A-2', false, ['diagrams-A-2']]);
    assert.equal(ok('bot-a', ...again).unchanged, true);
    for (const id of ['diagrams-A', 'diagrams-A-2']) {
      ok('bot-d', 'todo', 'start', ...at(id));
      ok('bot-d', 'todo', 'done', ...at(id), '--message', 'no set');
    }
    for (const extra of [['--new', 'third'], [], ['--join', 'diagrams-A']]) {
      const no = refused('bot-a', 'todo', 'diagrams', 'need', ...at('A'), '--lane', 'bot-d', ...extra);
      assert.equal(no.code, 'DRAWING_TASK_MISSING_SET');
      assert.match(no.detail.next_action, /diagrams set .*retire/u);
      assert.doesNotMatch(no.detail.next_action, /out of --also/u);
    }
    // Only the --also task has the gap: leaving it out is a way on; a --join that is no gap never names retire.
    assert.match(refused('bot-r', 'todo', 'diagrams', 'need', ...at('root'), '--lane', 'bot-d', '--also', 'B')
      .detail.next_action, /leave B out of --also/u);
    const join = refused('bot-r', 'todo', 'diagrams', 'need', ...at('root'), '--join', 'diagrams-A');
    assert.equal(join.code, 'DRAWING_TASK_MISSING_SET');
    assert.doesNotMatch(join.detail.next_action, /retire|--new/u);
    for (const id of ['diagrams-A', 'diagrams-A-2']) {
      if (way === 'set') ok('bot-d', 'todo', 'diagrams', 'set', ...at(id), ...REFS);
      else ok('bot-r', 'todo', 'retire', ...at(id), '--reason', 'closed without a set');
    }
    if (way === 'retire') {
      const { drawing_task_id: id } = ok('bot-a', ...again);
      ok('bot-d', 'todo', 'start', ...at(id));
      ok('bot-d', 'todo', 'diagrams', 'set', ...at(id), ...REFS);
      ok('bot-d', 'todo', 'done', ...at(id), '--message', 'drawn');
    }
    assert.deepEqual([show('A').recorded, show('A').gaps], [true, []]);
  }
});

test('need on a plan that records purposes: --also pending tasks join the same revision, a cycle is refused', async (context) => {
  const { ok, refused, at, show, status } = await workspace(context, 'lattice.plan_create_input.v7');
  const need = ok('bot-a', 'todo', 'diagrams', 'need', ...at('A'), '--lane', 'bot-d', '--also', 'B,A');
  assert.deepEqual([need.waiting, need.without_set], [['A', 'B'], []]);
  assert.deepEqual([show('A').gaps, show('B').gaps, show('goal').gaps], [['diagrams-A'], ['diagrams-A'], ['diagrams-A']]);
  assert.equal(status('A'), 'pending');
  // A drawing task that waits on the root cannot also come before it.
  ok('bot-r', 'todo', 'predecessor', 'add', ...at('diagrams-A'), '--after', 'a/root', '--reason', 'after the root');
  assert.match(refused('bot-r', 'todo', 'diagrams', 'need', ...at('root'), '--join', 'diagrams-A').code, /CYCLE|DEPENDENCY|REVISION|STORE|INVALID/u);
});

test('need on a plan bound to a feature chain (a goal-side draft) adds the drawing task and keeps the chain', async (context) => {
  const root = await mkdtemp(path.join(tmpdir(), 'lattice-diagrams-bound-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  git(root, 'init', '--quiet');
  const run = (...args) => {
    const result = spawnSync(process.execPath, [CLI, ...args], { cwd: root, encoding: 'utf8',
      env: { ...process.env, NO_COLOR: '1', LATTICE_DASHBOARD_AUTOSTART: '0', LATTICE_RUNTIME_ERROR_REPORTING: '0',
        LATTICE_TODO_ACTOR_HOST: 'fixture', LATTICE_TODO_ACTOR_SESSION: 's', LATTICE_TODO_ACTOR_AGENT: 'bot-a',
        LATTICE_CHARTS_ROOT: '', LATTICE_PROJECT_ID: '', LATTICE_DIAGRAM_STORES: '' } });
    assert.equal(result.status, 0, `${args.join(' ')}\n${result.stderr}\n${result.stdout}`);
    return JSON.parse(result.stdout.trim().split('\n').at(-1));
  };
  const task = (id) => ({ task_id: id, purpose: 'Reach a verified state the next step can build on', title: id, kind: 'task',
    design_memo: `make ${id}` });
  const result = (id) => ({ feature_id: `f-${id}`, capability: `${id} result`, acceptance: `${id} observable` });
  await writeFile(path.join(root, 'd.json'), JSON.stringify({ schema: 'lattice.plan_draft.v1', plan_key: 'ship',
    goal: { purpose: 'p', outcome: 'o', acceptance: 'a' }, final: { task: task('goal'), result: result('goal') },
    steps: [{ before: 'goal', task: task('b'), result: result('b') }, { before: 'goal', task: task('z'), result: result('z') }] }));
  run('plan', 'backchain', '--draft', 'd.json');
  const need = run('todo', 'diagrams', 'need', '--plan', 'ship', '--task', 'b', '--lane', 'bot-d', '--also', 'z');
  assert.deepEqual([need.drawing_task_id, need.waiting], ['diagrams-b', ['b', 'z']]);
  const shown = run('todo', 'show', '--plan', 'ship', '--task', 'b', '--json');
  assert.deepEqual(shown.feature_context.provides.map(({ feature_id: id }) => id), ['f-b']);
  assert.deepEqual(shown.diagrams.gaps, ['diagrams-b']);
});
