import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { runSensorCli } from '../src/sensor-cli.mjs';
import { GOAL_GUIDANCE, JOIN_GUIDANCE } from '../src/todo-join-briefing.mjs';

// j3: join-point and goal briefings on `todo start` / `todo show`. Advice only: nothing here may block a start or a done.
const BIN = path.resolve(import.meta.dirname, '../bin/lattice.mjs');
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const sink = { write() {} };
const LIB = (n) => `export function wired() { return ${n}; }\n\nexport function unwired() { return ${n}; }\n`;

function cli(root, args) {
  const out = spawnSync(process.execPath, [BIN, ...args], { cwd: root, encoding: 'utf8', env: {
    ...process.env, LATTICE_DASHBOARD_AUTOSTART: '0', LATTICE_RUNTIME_ERROR_REPORTING: '0', NO_COLOR: '1' } });
  return { status: out.status, out: out.stdout.trim() === '' ? null : JSON.parse(out.stdout), err: out.stderr };
}
const ok = (root, args) => { const r = cli(root, args); assert.equal(r.status, 0, r.err); return r.out; };

// a, b -> c (join) -> m -> d (goal); a and b land on the real commit c2 in their done message.
async function fixture(t, { index }) {
  const root = await mkdtemp(path.join(tmpdir(), 'lattice-join-briefing-cli-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  git(root, 'init', '--quiet');
  git(root, 'config', 'user.email', 'test@example.com');
  git(root, 'config', 'user.name', 'test');
  await mkdir(path.join(root, 'src'));
  await mkdir(path.join(root, 'test'));
  await writeFile(path.join(root, 'src/lib.mjs'), LIB(1));
  await writeFile(path.join(root, 'src/app.mjs'), "import { wired } from './lib.mjs';\nexport function run() { return wired(); }\n");
  await writeFile(path.join(root, 'test/lib.test.mjs'), "import { wired, unwired } from '../src/lib.mjs';\nexport function check() { return [wired(), unwired()]; }\n");
  await writeFile(path.join(root, '.git/info/exclude'), '.lattice/\nplan.json\n');
  git(root, 'add', '.');
  git(root, 'commit', '--quiet', '-m', 'c1');
  await writeFile(path.join(root, 'src/lib.mjs'), LIB(2));
  git(root, 'commit', '--quiet', '-am', 'c2');
  const c2 = git(root, 'rev-parse', 'HEAD');
  if (index) assert.equal(await runSensorCli({ argv: ['init', root, '--json'], stdout: sink, stderr: sink }), 0);
  const task = (id) => ({ task_id: id, title: id, kind: 'task', phase_id: 'ph', design_memo: 'NO_PLAN' });
  await writeFile(path.join(root, 'plan.json'), JSON.stringify({ schema: 'lattice.plan_create_input.v5', plan_key: 'p',
    phases: [{ phase_id: 'ph', title: 'phase' }], tasks: ['a', 'b', 'c', 'm', 'd'].map(task),
    hard_dependencies: [['a', 'c'], ['b', 'c'], ['c', 'm'], ['m', 'd']].map(([from, to]) => ({ from: { task_id: from }, to: { task_id: to } })) }));
  ok(root, ['plan', 'create', '--input', 'plan.json']);
  for (const id of ['a', 'b']) {
    ok(root, ['todo', 'start', '--plan', 'p', '--task', id]);
    ok(root, ['todo', 'done', '--plan', 'p', '--task', id, '--message', `merged ${c2}`]);
  }
  return { root, c2 };
}

test('join task: guidance, predecessors and wiring highlight with a sensor; non-join tasks get nothing; done is never blocked', async (t) => {
  const { root } = await fixture(t, { index: true });
  const shown = ok(root, ['todo', 'show', '--plan', 'p', '--task', 'c', '--json']);
  assert.equal(shown.join_briefing.guidance, JOIN_GUIDANCE);
  assert.deepEqual(shown.join_briefing.predecessor_ids, ['a', 'b']);
  assert.equal(shown.goal_briefing, undefined);
  assert.deepEqual(shown.join_briefing.wiring.unwired.map(({ symbol }) => symbol), ['unwired']);
  assert.equal(shown.join_briefing.wiring.functions.find(({ symbol }) => symbol === 'wired').test_only_or_unwired, false);
  const started = ok(root, ['todo', 'start', '--plan', 'p', '--task', 'c']);
  assert.equal(started.join_briefing.guidance, JOIN_GUIDANCE);
  assert.equal(started.goal_briefing, undefined);
  // done carries no gate: no test result, no wiring evidence, yet it closes
  assert.equal(ok(root, ['todo', 'done', '--plan', 'p', '--task', 'c', '--message', 'wired to nothing']).status, 'done');
  const finished = ok(root, ['todo', 'show', '--plan', 'p', '--task', 'c', '--json']);
  assert.equal(finished.join_briefing, undefined);
  assert.equal(finished.goal_briefing, undefined);
  const middle = ok(root, ['todo', 'start', '--plan', 'p', '--task', 'm']);
  assert.equal(middle.join_briefing, undefined);
  assert.equal(middle.goal_briefing, undefined);
  ok(root, ['todo', 'done', '--plan', 'p', '--task', 'm', '--message', 'done']);
  const goal = ok(root, ['todo', 'start', '--plan', 'p', '--task', 'd']);
  assert.equal(goal.goal_briefing.guidance, GOAL_GUIDANCE);
  assert.equal(goal.join_briefing, undefined);
  assert.equal(ok(root, ['todo', 'done', '--plan', 'p', '--task', 'd', '--message', 'ok']).status, 'done');
});

test('join task without a sensor index: guidance stays, the wiring part is silently omitted', async (t) => {
  const { root } = await fixture(t, { index: false });
  const shown = ok(root, ['todo', 'show', '--plan', 'p', '--task', 'c', '--json']);
  assert.equal(shown.join_briefing.guidance, JOIN_GUIDANCE);
  assert.equal(Object.hasOwn(shown.join_briefing, 'wiring'), false);
  const started = ok(root, ['todo', 'start', '--plan', 'p', '--task', 'c']);
  assert.equal(started.status, 'in-progress');
  assert.equal(Object.hasOwn(started.join_briefing, 'wiring'), false);
});
