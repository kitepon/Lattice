// docs/architecture/dfd-started-session-and-status-conflicts.md §3.1, §3.3, §3.5: who holds an in-progress task.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { todoStartedSession } from '../src/todo-status.mjs';

const CLI = path.resolve(import.meta.dirname, '../bin/lattice.mjs');
const desired = (ids) => ({ schema: 'lattice.plan_create_input.v4', project_id: 'example', plan_key: 'work',
  plan_version: 'v1', actor: { host: 'fixture', session: 'fixture', agent: 'fixture' },
  recorded_at: new Date().toISOString(), tasks: ids.map((task_id) => ({ task_id,
    title: task_id, lane: 'main', kind: 'task', design_memo: 'NO_PLAN', narrative_ref: null,
    narrative_anchor: null, parent_task_id: null, compile_binding: null, phase_id: 'p' })),
  phases: [{ phase_id: 'p', title: 'phase', gate_policy: 'heavy',
    predecessor_phase_ids: [], required_evidence_slots: ['proof'] }],
  hard_dependencies: [], joins: [], phase_accept_dependencies: [] });

function run(root, session, args) {
  const result = spawnSync(process.execPath, [CLI, ...args], { cwd: root, encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1', LATTICE_DASHBOARD_AUTOSTART: '0', LATTICE_RUNTIME_ERROR_REPORTING: '0',
      LATTICE_TODO_ACTOR_HOST: 'fixture', LATTICE_TODO_ACTOR_SESSION: session, LATTICE_TODO_ACTOR_AGENT: 'fixture',
      LATTICE_SEAT_ID: 'fixture' } });
  assert.equal(result.status, 0, `${args.join(' ')}\n${result.stderr}\n${result.stdout}`);
  return JSON.parse(result.stdout);
}

/** The three in-progress surfaces must name the same holder. */
function holders(root) {
  const bySeat = (entries) => entries.find(({ task_id: id }) => id === 'a')?.started_session;
  return [
    bySeat(run(root, 'reader', ['todo', 'status', '--json']).active_set),
    run(root, 'reader', ['todo', 'show', '--plan', 'work', '--task', 'a', '--json']).started_session,
    bySeat(run(root, 'reader', ['session-context', '--json']).turn.own),
  ];
}

test('started_session is the last starter, survives revise-phase and plan revise, and is gone after retract', async (context) => {
  const root = await mkdtemp(path.join(tmpdir(), 'lattice-started-session-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '--quiet'], { cwd: root });
  execFileSync('git', ['-c', 'user.name=f', '-c', 'user.email=f@example.invalid', 'commit', '--quiet', '--allow-empty',
    '-m', 'base'], { cwd: root });
  const put = (name, value) => writeFile(path.join(root, name), JSON.stringify(value));
  const revision = (ids, carried) => ({ schema: 'lattice.plan_revise_input.v1', desired: desired(ids),
    continuity: carried.map((task_id) => ({ task_id, policy: 'carry', reason: 'carry' })) });

  await put('plan.json', desired(['a', 'b']));
  run(root, 'author', ['plan', 'create', '--input', 'plan.json']);
  run(root, 'seat-1', ['todo', 'start', '--plan', 'work', '--task', 'a']);
  assert.deepEqual(holders(root), ['seat-1', 'seat-1', 'seat-1']);

  await put('revise.json', revision(['a', 'b', 'c'], ['a', 'b']));
  const preview = { ...run(root, 'reviser', ['plan', 'revise', '--input', 'revise.json', '--dry-run', '--json']).revision };
  delete preview.revision_digest;
  await put('revision.json', preview);
  run(root, 'reviser', ['todo', 'revise-phase', '--plan', 'work', '--input', 'revision.json']);
  assert.deepEqual(holders(root), ['seat-1', 'seat-1', 'seat-1']);

  await put('revise.json', revision(['a', 'b', 'c', 'd'], ['a', 'b', 'c']));
  run(root, 'reviser', ['plan', 'revise', '--input', 'revise.json', '--json']);
  assert.deepEqual(holders(root), ['seat-1', 'seat-1', 'seat-1']);

  run(root, 'seat-1', ['todo', 'retract', '--plan', 'work', '--task', 'a', '--reason', 'hand over']);
  assert.equal(run(root, 'reader', ['todo', 'show', '--plan', 'work', '--task', 'a', '--json']).started_session, null);
  run(root, 'seat-2', ['todo', 'start', '--plan', 'work', '--task', 'a']);
  assert.deepEqual(holders(root), ['seat-2', 'seat-2', 'seat-2']);
});

test('a historical import names no holder, and only in-progress has one', () => {
  const start = (session, start_mode) => ({ kind: 'start', task_id: 'a', actor: { session },
    payload: start_mode === undefined ? {} : { start_mode } });
  const of = (events, status = 'in-progress') => todoStartedSession({ journal: { events } }, { task_id: 'a', status });
  assert.equal(of([start('importer', 'historical_import')]), null);
  assert.equal(of([start('seat-1'), start('importer', 'historical_import')]), 'seat-1');
  assert.equal(of([start('seat-1'), start('seat-2', 'rebind')]), 'seat-2');
  assert.equal(of([]), null);
  for (const status of ['pending', 'blocked', 'done', 'retired']) assert.equal(of([start('seat-1')], status), null);
});
