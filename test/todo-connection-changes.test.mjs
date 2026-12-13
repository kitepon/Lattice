// s1: Store write that ends a task 接続 on the WAITING chart (applyTodoConnectionChanges), idempotent, never throws.
// docs/architecture/dfd-todo-connections.md#task-接続-resolution-s1-2026-12-05

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { applyTodoConnectionChanges, readTodoOutgoingConnections } from '../src/todo-store.mjs';

const CLI = path.resolve(import.meta.dirname, '../bin/lattice.mjs');
const DONE = 'a'.repeat(64);
const ACTOR = { host: 'fixture', session: 'fixture', agent: 'bot-x' };

/** Two charts under one root: alpha (plan a: P) and beta (plan b: R, a 接続 to alpha/a/P). */
async function charts(context) {
  const root = await mkdtemp(path.join(tmpdir(), 'lattice-conn-write-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const env = { LATTICE_CHARTS_ROOT: root };
  const ok = (chart, args) => {
    const result = spawnSync(process.execPath, [CLI, ...args], { cwd: path.join(root, chart), encoding: 'utf8',
      env: { ...process.env, ...env, NO_COLOR: '1', LATTICE_DASHBOARD_AUTOSTART: '0', LATTICE_RUNTIME_ERROR_REPORTING: '0',
        LATTICE_TODO_ACTOR_HOST: 'fixture', LATTICE_TODO_ACTOR_SESSION: 'fixture', LATTICE_TODO_ACTOR_AGENT: 'bot-a' } });
    assert.equal(result.status, 0, `${chart}: ${args.join(' ')}\n${result.stderr}\n${result.stdout}`);
    return JSON.parse(result.stdout);
  };
  for (const [chart, planKey, taskId] of [['alpha', 'a', 'P'], ['beta', 'b', 'R']]) {
    const dir = path.join(root, chart);
    await mkdir(dir);
    execFileSync('git', ['init', '--quiet'], { cwd: dir, stdio: 'pipe' });
    await writeFile(path.join(dir, 'plan.json'), JSON.stringify({
      schema: 'lattice.plan_create_input.v5', plan_key: planKey, phases: [{ phase_id: 'p', title: 'phase' }],
      tasks: [{ task_id: taskId, title: taskId, phase_id: 'p', lane: 'bot-c', kind: 'task', design_memo: 'NO_PLAN' }], hard_dependencies: [],
    }));
    ok(chart, ['plan', 'create', '--input', 'plan.json']);
  }
  ok('beta', ['todo', 'connect', 'condition', 'add', '--plan', 'b', '--task', 'R', '--to', 'task:alpha/a/P', '--reason', 'R uses P']);
  const beta = path.join(root, 'beta');
  const entry = () => ok('beta', ['todo', 'show', '--plan', 'b', '--task', 'R', '--json']).prerequisites.connections
    .map(({ state, state_reason: reason }) => [state, reason ?? null]);
  const ready = () => ok('beta', ['todo', 'status', '--json']).next_ready.map(({ task_id: id }) => id);
  const apply = (...changes) => applyTodoConnectionChanges({ repoRoot: beta, now: '2026-12-05T12:00:00.000Z', actor: ACTOR,
    changes: changes.map((change) => ({ from: { project_id: 'alpha', plan_key: 'a', task_id: 'P' },
      to: { project_id: 'beta', plan_key: 'b', task_id: 'R' }, ...change })) });
  const settled = { change: { kind: 'settled', evidence: { event_digest: DONE, recorded_at: '2026-12-05T11:59:00.000Z', actor: { ...ACTOR, agent: 'bot-c' } } } };
  const removed = (reason, extra = {}) => ({ change: { kind: 'removed', reason, ...extra } });
  return { root, beta, ok, entry, ready, apply, settled, removed };
}

const statuses = ({ results }) => results.map(({ status }) => status);

test('settled is written on the waiting chart even when the target chart cannot be read; a retry writes nothing', async (context) => {
  const { root, beta, entry, ready, apply, settled } = await charts(context);
  await rename(path.join(root, 'alpha'), path.join(root, 'alpha-moved'));
  assert.deepEqual([entry(), ready()], [[['open', 'chart_unreadable']], []]);
  const first = await apply(settled);
  assert.deepEqual(statuses(first), ['applied']);
  assert.match(first.results[0].event_digest, /^[0-9a-f]{64}$/u);
  assert.deepEqual([entry(), ready()], [[['settled', 'target_done']], ['R']]);
  const { edges } = await readTodoOutgoingConnections({ repoRoot: beta });
  assert.deepEqual(edges[0].resolution, { kind: 'settled', at: '2026-12-05T12:00:00.000Z', actor: ACTOR,
    evidence: { event_digest: DONE, recorded_at: '2026-12-05T11:59:00.000Z', actor: { ...ACTOR, agent: 'bot-c' } } });
  const retry = await apply(settled, { change: { ...settled.change, evidence: { event_digest: 'b'.repeat(64) } } });
  assert.deepEqual(statuses(retry), ['already', 'already']);
  assert.equal((await readTodoOutgoingConnections({ repoRoot: beta })).edges[0].resolution.evidence.event_digest, DONE);
});

test('removed carries a machine reason, frees the waiter, is idempotent and stays gone through a plan revision', async (context) => {
  const { beta, ok, entry, ready, apply, settled, removed } = await charts(context);
  assert.deepEqual([entry(), ready()], [[['open', null]], []]);
  const change = removed('target_content_changed', { target_event_digest: DONE });
  assert.deepEqual(statuses(await apply(change)), ['applied']);
  assert.deepEqual([entry(), ready()], [[['gone', 'target_content_changed']], ['R']]);
  assert.deepEqual(statuses(await apply(change, removed('target_retired'))), ['already', 'already']);
  assert.deepEqual(statuses(await apply(settled)), ['no_edge']);
  const [{ resolution }] = (await readTodoOutgoingConnections({ repoRoot: beta })).edges;
  assert.deepEqual([resolution.kind, resolution.reason, resolution.target_event_digest], ['removed', 'target_content_changed', DONE]);
  await writeFile(path.join(beta, 'plan2.json'), JSON.stringify({
    schema: 'lattice.plan_create_input.v5', plan_key: 'b', phases: [{ phase_id: 'p', title: 'phase' }],
    tasks: ['R', 'C'].map((id) => ({ task_id: id, title: id, phase_id: 'p', lane: 'bot-c', kind: 'task', design_memo: 'NO_PLAN' })), hard_dependencies: [] }));
  ok('beta', ['plan', 'revise', '--plan', 'b', '--input', 'plan2.json']);
  assert.deepEqual([entry(), ready()], [[], ['C', 'R']]);
  assert.deepEqual((await readTodoOutgoingConnections({ repoRoot: beta })).edges, []);
});

test('a removal supersedes a settle (reopen after done); a settle after a removal has no edge', async (context) => {
  const { beta, entry, ready, apply, settled, removed } = await charts(context);
  assert.deepEqual(statuses(await apply(settled)), ['applied']);
  assert.deepEqual(statuses(await apply(removed('target_reopened'))), ['applied']);
  assert.deepEqual([entry(), ready()], [[['gone', 'target_reopened']], ['R']]);
  assert.equal((await readTodoOutgoingConnections({ repoRoot: beta })).edges[0].resolution.kind, 'removed');
  assert.deepEqual(statuses(await apply(removed('target_reopened'), settled)), ['already', 'no_edge']);
});

test('no edge, a bad change and an unusable chart are answered per change; nothing throws', async (context) => {
  const { beta, apply, settled, removed } = await charts(context);
  const other = { to: { project_id: 'beta', plan_key: 'b', task_id: 'Q' } };
  const bad = await apply(other && { ...settled, ...other }, removed('because'), { change: { kind: 'settled', evidence: {} } });
  assert.deepEqual(statuses(bad), ['no_edge', 'failed', 'failed']);
  assert.equal(bad.results[1].reason, 'change_invalid');
  assert.equal((await readTodoOutgoingConnections({ repoRoot: beta })).edges[0].resolution, null);
  const empty = await mkdtemp(path.join(tmpdir(), 'lattice-conn-write-empty-'));
  context.after(() => rm(empty, { recursive: true, force: true }));
  for (const repoRoot of [empty, path.join(empty, 'missing')]) {
    const answer = await applyTodoConnectionChanges({ repoRoot, actor: ACTOR, changes: [
      { from: { project_id: 'alpha', plan_key: 'a', task_id: 'P' }, to: { project_id: 'beta', plan_key: 'b', task_id: 'R' }, ...settled }] });
    assert.deepEqual(statuses(answer), ['failed']);
    assert.equal(typeof answer.results[0].reason, 'string');
  }
});

// The Owner's no-deadlock rule: a settled and a removed entry must survive the waiting chart's later writes and the
// stale-binding repair (the target chart's revision makes the pinned topology stale) and never re-block.
test('a settled and a removed entry stay ended across the target chart revision, a repair-bearing write and a waiting-chart revision', async (context) => {
  const { root, beta, ok, apply, settled, removed } = await charts(context);
  const plan = (chart, key, ids) => writeFile(path.join(root, chart, 'plan2.json'), JSON.stringify({
    schema: 'lattice.plan_create_input.v5', plan_key: key, phases: [{ phase_id: 'p', title: 'phase' }],
    tasks: ids.map((id) => ({ task_id: id, title: id, phase_id: 'p', lane: 'bot-c', kind: 'task', design_memo: 'NO_PLAN' })), hard_dependencies: [] }));
  await plan('beta', 'b', ['R', 'S']);
  ok('beta', ['plan', 'revise', '--plan', 'b', '--input', 'plan2.json']);
  ok('beta', ['todo', 'connect', 'condition', 'add', '--plan', 'b', '--task', 'S', '--to', 'task:alpha/a/P', '--reason', 'S uses P']);
  const R = { to: { project_id: 'beta', plan_key: 'b', task_id: 'R' } };
  const S = { to: { project_id: 'beta', plan_key: 'b', task_id: 'S' } };
  assert.deepEqual(statuses(await apply({ ...R, ...settled }, { ...S, ...removed('target_content_changed') })), ['applied', 'applied']);
  const shown = () => ['R', 'S'].map((task) => ok('beta', ['todo', 'show', '--plan', 'b', '--task', task, '--json'])
    .prerequisites.connections.map(({ state, state_reason: reason }) => [state, reason ?? null]));
  const ready = () => ok('beta', ['todo', 'status', '--json']).next_ready.map(({ task_id: id }) => id).sort();
  const want = [[['settled', 'target_done']], [['gone', 'target_content_changed']]];
  assert.deepEqual([shown(), ready()], [want, ['R', 'S']]);
  // The target chart changes its topology: every pin on it is now stale.
  await plan('alpha', 'a', ['P', 'Q']);
  ok('alpha', ['plan', 'revise', '--plan', 'a', '--input', 'plan2.json']);
  // A locked write on the waiting chart (the repair runs after it), then a revision of the waiting chart itself.
  assert.deepEqual(statuses(await apply({ ...R, ...settled })), ['already']);
  assert.deepEqual([shown(), ready()], [want, ['R', 'S']]);
  await plan('beta', 'b', ['R', 'S', 'C']);
  ok('beta', ['plan', 'revise', '--plan', 'b', '--input', 'plan2.json']);
  assert.deepEqual(ready(), ['C', 'R', 'S']);
  // No open edge is left or made anywhere: nothing can block R or S again.
  assert.deepEqual((await readTodoOutgoingConnections({ repoRoot: beta })).edges.filter(({ resolution }) => resolution === null), []);
  assert.equal(ok('beta', ['todo', 'start', '--plan', 'b', '--task', 'S']).status, 'in-progress');
});
