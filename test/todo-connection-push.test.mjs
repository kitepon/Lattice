// a1-connect-push (docs/architecture/dfd-connect.md "Push on change"): a change of a task other charts wait on is written into the
// waiting connections and the waiting lanes are told, in the result of the command that changed it.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

const CLI = path.resolve(import.meta.dirname, '../bin/lattice.mjs');

function run(cwd, args, extra) {
  return spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1', LATTICE_DASHBOARD_AUTOSTART: '0', LATTICE_RUNTIME_ERROR_REPORTING: '0',
      LATTICE_TODO_ACTOR_HOST: 'fixture', LATTICE_TODO_ACTOR_SESSION: 'fixture', LATTICE_TODO_ACTOR_AGENT: 'bot-a', ...extra } });
}

/** alpha (plan a: P Q S U V) is waited on by beta (plan b: R waits P, R2 waits Q, R3 waits S, R4 waits U, R5 waits V). */
async function charts(context) {
  const root = await mkdtemp(path.join(tmpdir(), 'lattice-push-'));
  context.after(async () => {
    spawnSync('chmod', ['-R', 'u+w', root]);
    await rm(root, { recursive: true, force: true });
  });
  const env = { LATTICE_CHARTS_ROOT: root };
  const ok = (chart, args, extra = env) => {
    const result = run(path.join(root, chart), args, extra);
    assert.equal(result.status, 0, chart + ': ' + args.join(' ') + '\n' + result.stderr + '\n' + result.stdout);
    return JSON.parse(result.stdout);
  };
  for (const [chart, planKey, tasks] of [['alpha', 'a', ['P', 'Q', 'S', 'U', 'V']], ['beta', 'b', ['R', 'R2', 'R3', 'R4', 'R5']]]) {
    const dir = path.join(root, chart);
    await mkdir(dir);
    execFileSync('git', ['init', '--quiet'], { cwd: dir, stdio: 'pipe' });
    await writeFile(path.join(dir, 'plan.json'), JSON.stringify({
      schema: 'lattice.plan_create_input.v5', plan_key: planKey, phases: [{ phase_id: 'p', title: 'phase' }],
      tasks: tasks.map((id) => ({ task_id: id, title: id, phase_id: 'p', lane: chart === 'alpha' ? 'bot-a' : 'bot-' + id.toLowerCase(), kind: 'task', design_memo: 'NO_PLAN' })),
      hard_dependencies: [] }));
    ok(chart, ['plan', 'create', '--input', 'plan.json']);
  }
  for (const [from, to] of [['P', 'R'], ['Q', 'R2'], ['S', 'R3'], ['U', 'R4'], ['V', 'R5']]) {
    ok('beta', ['todo', 'dependency', 'connect', '--from-project', 'alpha', '--from-plan', 'a', '--from-task', from,
      '--to-plan', 'b', '--to-task', to, '--reason', to + ' uses ' + from]);
  }
  return { root, env, ok };
}
const connection = (shown) => shown.prerequisites.connections.map(({ state, state_reason: reason }) => [state, reason ?? null]);
const kinds = (result) => (result.notices ?? []).filter(({ project_id: p }) => p === 'beta').map(({ kind, task_id: id }) => [kind ?? 'startable', id]).sort();

test('R1: done writes settled into the waiting chart; its lane gets the ended connection and the startable notice', async (context) => {
  const { ok } = await charts(context);
  ok('alpha', ['todo', 'start', '--plan', 'a', '--task', 'P']);
  const done = ok('alpha', ['todo', 'done', '--plan', 'a', '--task', 'P', '--message', 'merged']);
  assert.deepEqual(done.connections.map(({ project_id: p, task_id: id, status }) => [p, id, status]), [['beta', 'R', 'applied']]);
  assert.deepEqual(kinds(done), [['connection_settled', 'R'], ['startable', 'R']]);
  const settled = done.notices.find(({ kind }) => kind === 'connection_settled');
  assert.deepEqual([settled.lane, settled.reason, settled.target], ['bot-r', 'target_done', { project_id: 'alpha', plan_key: 'a', task_id: 'P' }]);
  const shown = ok('beta', ['todo', 'show', '--plan', 'b', '--task', 'R', '--json']);
  assert.deepEqual(connection(shown), [['settled', 'target_done']]);
  // recoverable from the waiting chart, acked per lane
  const listed = ok('beta', ['todo', 'notice', 'list', '--lane', 'bot-r']).notices.filter(({ kind }) => kind === 'connection_settled');
  assert.equal(listed.length, 1);
  assert.equal(ok('beta', ['todo', 'notice', 'ack', '--lane', 'bot-r', '--notice', listed[0].notice_id]).acked[0], listed[0].notice_id);
  // a repeat is idempotent: the done is unchanged, nothing is pushed again
  assert.equal(ok('alpha', ['todo', 'done', '--plan', 'a', '--task', 'P', '--message', 'merged']).connections, undefined);
});

test('R2: retire removes the connection with a recorded reason and tells the lane', async (context) => {
  const { ok } = await charts(context);
  const retired = ok('alpha', ['todo', 'retire', '--plan', 'a', '--task', 'Q', '--reason', 'not needed']);
  assert.deepEqual(kinds(retired), [['connection_removed', 'R2'], ['startable', 'R2']]);
  assert.equal(retired.notices.find(({ kind }) => kind === 'connection_removed').reason, 'target_retired');
  assert.deepEqual(connection(ok('beta', ['todo', 'show', '--plan', 'b', '--task', 'R2', '--json'])), [['gone', 'target_retired']]);
});

test('R2: removing the task by a revision, or changing its content, removes the connection', async (context) => {
  const { root, ok } = await charts(context);
  const shown = ok('alpha', ['plan', 'show', 'a', '--json']);
  const tasks = shown.tasks.filter(({ task_id: id }) => id !== 'S').map(({ task_id, title, lane, phase_id, design_memo }) => (
    { task_id, title: task_id === 'U' ? 'U renamed' : title, lane, phase_id, kind: 'task', design_memo }));
  await writeFile(path.join(root, 'revise.json'), JSON.stringify({ schema: 'lattice.plan_create_input.v5', plan_key: 'a',
    phases: [{ phase_id: 'p', title: 'phase' }], tasks, hard_dependencies: [] }));
  // the revision continuity retires S (removed from the plan)
  const revised = ok('alpha', ['plan', 'revise', '--input', path.join(root, 'revise.json'), '--json']);
  const ended = Object.fromEntries((revised.connections ?? []).map(({ task_id: id, status }) => [id, status]));
  assert.deepEqual(ended, { R3: 'applied', R4: 'applied' });
  assert.deepEqual(connection(ok('beta', ['todo', 'show', '--plan', 'b', '--task', 'R3', '--json'])), [['gone', 'target_removed']]);
  assert.deepEqual(connection(ok('beta', ['todo', 'show', '--plan', 'b', '--task', 'R4', '--json'])), [['gone', 'target_content_changed']]);
  assert.deepEqual(kinds(revised).filter(([kind]) => kind === 'connection_removed'), [['connection_removed', 'R3'], ['connection_removed', 'R4']]);
});

test('R2: reopen removes a settled connection too, so nothing re-blocks', async (context) => {
  const { ok } = await charts(context);
  ok('alpha', ['todo', 'start', '--plan', 'a', '--task', 'V']);
  ok('alpha', ['todo', 'done', '--plan', 'a', '--task', 'V', '--message', 'ok']);
  assert.deepEqual(connection(ok('beta', ['todo', 'show', '--plan', 'b', '--task', 'R5', '--json'])), [['settled', 'target_done']]);
  const reopened = ok('alpha', ['todo', 'reopen', '--plan', 'a', '--task', 'V', '--reason', 'redo']);
  assert.equal(reopened.connections[0].status, 'applied');
  assert.equal(reopened.notices.find(({ kind }) => kind === 'connection_removed').reason, 'target_reopened');
  assert.deepEqual(connection(ok('beta', ['todo', 'show', '--plan', 'b', '--task', 'R5', '--json'])), [['gone', 'target_reopened']]);
});

test('a settled connection no longer waits when the target chart becomes unreadable', async (context) => {
  const { root, ok } = await charts(context);
  ok('alpha', ['todo', 'start', '--plan', 'a', '--task', 'P']);
  ok('alpha', ['todo', 'done', '--plan', 'a', '--task', 'P', '--message', 'ok']);
  await rename(path.join(root, 'alpha'), path.join(root, 'alpha-moved'));
  assert.deepEqual(ok('beta', ['todo', 'status', '--json']).next_ready.map(({ task_id: id }) => id), ['R']);
  await rename(path.join(root, 'alpha-moved'), path.join(root, 'alpha'));
});

test('a waiting chart that cannot be written is reported failed and never fails the target command', { skip: process.platform === 'win32' }, async (context) => {
  const { root, ok } = await charts(context);
  // beta cannot be written: the push is reported failed and Q's own retire still succeeds
  execFileSync('chmod', ['-R', 'a-w', path.join(root, 'beta', '.lattice')]);
  const retired = ok('alpha', ['todo', 'retire', '--plan', 'a', '--task', 'Q', '--reason', 'gone']);
  assert.equal(retired.status, 'retired');
  assert.deepEqual(retired.connections.map(({ task_id: id, status }) => [id, status]), [['R2', 'failed']]);
  assert.equal(typeof retired.connections[0].reason, 'string');
});
