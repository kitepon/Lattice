import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

// i2: open-tree audit findings are notices for the flagged task's lane (docs/architecture/dfd-finding-handoff.md).
const BIN = path.resolve(import.meta.dirname, '../bin/lattice.mjs');

async function chart(context, extraEnv = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'lattice-audit-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '--quiet'], { cwd: root });
  const run = (args) => {
    const out = spawnSync(process.execPath, [BIN, ...args], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 26,
      env: { ...process.env, NO_COLOR: '1', LATTICE_DASHBOARD_AUTOSTART: '0', LATTICE_RUNTIME_ERROR_REPORTING: '0', LATTICE_SEAT_ID: 'bot-chart-owner', ...extraEnv } });
    return { status: out.status, out: out.stdout.trim() ? JSON.parse(out.stdout) : null, err: out.stderr };
  };
  const write = (name, value) => writeFile(path.join(root, name), JSON.stringify(value));
  return { root, run, write };
}
const task = (id, lane) => ({ task_id: id, purpose: 'Reach a verified state the next step can build on', title: id, phase_id: 'p', kind: 'task', design_memo: id + ' memo', lane });
const result = (name) => ({ capability: name + ' result', acceptance: name + ' seen' });
const audit = (notices) => (notices ?? []).filter(({ kind }) => kind === 'audit_finding');

test('a plan with no recorded goal: the end of an open tree is a goal_not_declared notice for its lane, acked until it changes', async (context) => {
  const { run, write } = await chart(context);
  await write('plan.json', { schema: 'lattice.plan_create_input.v7', plan_key: 'old', phases: [{ phase_id: 'p', title: 'p' }],
    tasks: [task('a', 'bot-a'), task('b', 'bot-b'), task('c', 'bot-c')].map((t) => ({ ...t })),
    hard_dependencies: [{ from: { task_id: 'a' }, to: { task_id: 'b' } }] });
  const created = run(['plan', 'create', '--input', 'plan.json']);
  assert.equal(created.status, 0, created.err);
  assert.deepEqual(audit(created.out.notices).map(({ task_id: id }) => id).sort(), ['b', 'c']); // a feeds b: not an end
  const listed = run(['todo', 'notice', 'list', '--lane', 'bot-b']).out.notices.filter(({ kind }) => kind === 'audit_finding');
  assert.equal(listed.length, 1);
  const [note] = listed;
  assert.deepEqual([note.finding, note.lane, note.chart_owner, note.related_task_ids, note.waiting], ['goal_not_declared', 'bot-b', 'bot-chart-owner', [], []]);
  assert.match(note.summary, /^old\/b 「b」: .* Proposed: .* Report this to the chart owner bot-chart-owner\.$/u);
  assert.equal(run(['todo', 'notice', 'ack', '--lane', 'bot-b', '--notice', note.notice_id]).out.acked[0], note.notice_id);
  assert.equal(run(['todo', 'notice', 'list', '--lane', 'bot-b']).out.notices.filter(({ kind }) => kind === 'audit_finding').length, 0);
  // a write that changes nothing about b keeps the id (and the ack); a write that adds a dependent closes it
  const started = run(['todo', 'start', '--plan', 'old', '--task', 'a']);
  assert.equal(audit(started.out.notices).length, 0);
  assert.equal(run(['todo', 'notice', 'list', '--lane', 'bot-b', '--include-acked']).out.notices.find(({ kind }) => kind === 'audit_finding').notice_id, note.notice_id);
});

test('a bound plan: a branch no goal reaches and two providers of one result are notices for their lanes; a write returns only the new ones', async (context) => {
  const { run, write } = await chart(context);
  await write('d.json', { schema: 'lattice.plan_draft.v1', plan_key: 'bound', phases: [{ phase_id: 'p', title: 'p' }],
    goal: { purpose: 'p', outcome: 'o', acceptance: 'a' },
    final: { task: task('goal', 'bot-g'), result: result('goal') },
    steps: [{ before: 'goal', task: task('left', 'bot-l'), result: { capability: 'same', acceptance: 'same seen' } },
      { before: 'goal', task: task('right', 'bot-r'), result: { capability: 'same', acceptance: 'same seen' } },
      { before: 'left', task: task('lab', 'bot-lab'), result: result('lab') }] });
  const made = run(['plan', 'backchain', '--draft', 'd.json']);
  assert.equal(made.status, 0, made.err);
  assert.deepEqual(audit(made.out.notices).map(({ task_id: id, finding }) => [id, finding]).sort(),
    [['left', 'duplicate_result'], ['right', 'duplicate_result']]);
  const dup = audit(made.out.notices).find(({ task_id: id }) => id === 'left');
  assert.deepEqual(dup.related_task_ids, ['right']);
  assert.equal(dup.lane, 'bot-l');
  // cut lab off its consumer: it is unused, and only that notice is new
  const cut = run(['todo', 'predecessor', 'remove', '--plan', 'bound', '--task', 'left', '--after', 'bound/lab', '--reason', 'obsolete']);
  assert.equal(cut.status, 0, cut.err);
  assert.deepEqual(audit(cut.out.notices).map(({ task_id: id, finding }) => [id, finding]), [['lab', 'unused_output']]);
  assert.equal(audit(cut.out.notices)[0].lane, 'bot-lab');
  // retiring it closes the finding; nothing was deleted by the machine
  const retired = run(['todo', 'retire', '--plan', 'bound', '--task', 'lab', '--reason', 'obsolete']);
  assert.equal(retired.status, 0, retired.err);
  assert.equal(run(['todo', 'notice', 'list', '--lane', 'bot-lab']).out.notices.length, 0);
});

test('providers of one identical result get one notice each: finishing, retiring or adding a sibling never sends it again', async (context) => {
  const { run, write } = await chart(context);
  const ok = (args) => { const out = run(args); assert.equal(out.status, 0, out.err); return out.out; };
  const same = { capability: 'same', acceptance: 'same seen' };
  const step = (id, before = 'goal', value = same) => ({ before, task: task(id, `bot-${id}`), result: { ...value, feature_id: id } });
  await write('d.json', { schema: 'lattice.plan_draft.v1', plan_key: 'four', phases: [{ phase_id: 'p', title: 'p' }],
    goal: { purpose: 'p', outcome: 'o', acceptance: 'a' }, final: { task: task('goal', 'bot-g'), result: result('goal') },
    steps: [step('p1'), step('p2'), step('p3'), step('p4'), step('mid', 'goal', result('mid')), step('q', 'mid')] });
  ok(['plan', 'backchain', '--draft', 'd.json']);
  const listed = (lane, ...flags) => audit(ok(['todo', 'notice', 'list', '--lane', lane, ...flags]).notices);
  const first = listed('bot-p4');
  assert.deepEqual(first.map(({ related_task_ids: ids }) => ids), [['p1', 'p2', 'p3']]);
  assert.match(first[0].summary, /nothing is to be done if each task covers a different part; retire one only if they are the same work/u);
  // p1 now feeds two consumers: still one notice, naming the siblings of both
  ok(['todo', 'predecessor', 'add', '--plan', 'four', '--task', 'mid', '--after', 'four/p1', '--reason', 'mid needs it']);
  assert.deepEqual(listed('bot-p1').map(({ related_task_ids: ids }) => ids), [['p2', 'p3', 'p4', 'q']]);
  ok(['todo', 'notice', 'ack', '--lane', 'bot-p4', '--notice', first[0].notice_id]);
  const quiet = (written) => {
    assert.deepEqual(audit(written.notices), []);
    assert.deepEqual(listed('bot-p4'), []);
  };
  ok(['todo', 'start', '--plan', 'four', '--task', 'p2']);
  quiet(ok(['todo', 'done', '--plan', 'four', '--task', 'p2', '--message', 'ok']));
  quiet(ok(['todo', 'retire', '--plan', 'four', '--task', 'p3', '--reason', 'not needed']));
  await write('more.json', { schema: 'lattice.plan_draft.v1', plan_key: 'four', steps: [step('p5')] });
  const added = ok(['plan', 'backchain', '--draft', 'more.json']);
  assert.deepEqual(audit(added.notices).map(({ task_id: id }) => id), ['p5']);
  assert.deepEqual(listed('bot-p4'), []);
  assert.deepEqual(listed('bot-p4', '--include-acked').map(({ notice_id: id, related_task_ids: ids }) => [id, ids]),
    [[first[0].notice_id, ['p1', 'p5']]]);
});

test('closed trees are never audited, and startable notices gain kind startable', async (context) => {
  const { run, write } = await chart(context);
  await write('plan.json', { schema: 'lattice.plan_create_input.v7', plan_key: 'done', phases: [{ phase_id: 'p', title: 'p' }],
    tasks: [task('x', 'bot-x'), task('y', 'bot-y')], hard_dependencies: [{ from: { task_id: 'x' }, to: { task_id: 'y' } }] });
  assert.equal(run(['plan', 'create', '--input', 'plan.json']).status, 0);
  const x = run(['todo', 'start', '--plan', 'done', '--task', 'x']);
  assert.equal(x.status, 0, x.err);
  const finished = run(['todo', 'done', '--plan', 'done', '--task', 'x', '--message', 'ok']);
  assert.deepEqual(finished.out.notices.map(({ kind, task_id: id }) => [kind, id]), [['startable', 'y']]);
  run(['todo', 'start', '--plan', 'done', '--task', 'y']);
  const last = run(['todo', 'done', '--plan', 'done', '--task', 'y', '--message', 'ok']);
  assert.deepEqual(last.out.notices, []); // the tree is closed: its end is no finding
  assert.equal(run(['todo', 'notice', 'list']).out.notices.length, 0);
});

test('F5: a chart with no recorded creator still names who to report to (the agent that made the plan), never nobody', async (context) => {
  const { run, write } = await chart(context, { LATTICE_SEAT_ID: '', LATTICE_TODO_ACTOR_AGENT: 'bot-maker', LATTICE_TODO_ACTOR_HOST: 'h', LATTICE_TODO_ACTOR_SESSION: 's' });
  await write('plan.json', { schema: 'lattice.plan_create_input.v7', plan_key: 'first', phases: [{ phase_id: 'p', title: 'p' }],
    tasks: [task('a', 'bot-a')], hard_dependencies: [] });
  const created = run(['plan', 'create', '--input', 'plan.json']);
  assert.equal(created.status, 0, created.err);
  const [note] = audit(created.out.notices);
  assert.equal(note.finding, 'goal_not_declared');
  assert.equal(note.chart_owner, 'bot-maker');
  assert.match(note.summary, /Report this to bot-maker \(no chart owner is recorded; this agent made plan first\)\.$/u);
  assert.equal(note.lane, 'bot-a');
});

test('goal links clear an existing audit finding and add a terminal result without a downstream edge', async (context) => {
  const { run, write } = await chart(context);
  const base = { schema: 'lattice.plan_draft.v1', plan_key: 'ship' };
  const publish = ['plan', 'backchain', '--input', 'link.json'];
  await write('link.json', { ...base, phases: [{ phase_id: 'p', title: 'p' }],
    goal: { purpose: 'p', outcome: 'o', acceptance: 'a' },
    final: { task: task('goal', 'bot-g'), result: result('goal') },
    steps: [{ before: 'goal', task: task('lab', 'bot-lab'), result: result('lab') }] });
  assert.equal(run(publish).status, 0);
  const cut = run(['todo', 'predecessor', 'remove', '--plan', 'ship', '--task', 'goal', '--after', 'ship/lab', '--reason', 'independent']);
  assert.equal(audit(cut.out.notices)[0].finding, 'unused_output');
  assert.ok(audit(cut.out.notices)[0].summary.includes('{"goal":true,"task_id":"lab"}'));
  const notices = () => audit(run(['todo', 'notice', 'list', '--lane', 'bot-lab']).out.notices);
  await write('link.json', { ...base, steps: [{ goal: true, task_id: 'lab' }] });
  const dry = run([...publish, '--dry-run']);
  assert.equal(dry.status, 0, dry.err);
  assert.equal(notices().length, 1);
  const linked = run(publish);
  assert.equal(linked.status, 0, linked.err);
  assert.deepEqual(notices(), []);
  const { phase_id, ...report } = task('report', 'bot-lab');
  await write('link.json', { ...base, steps: [{ goal: true, task_id: 'lab' },
    { goal: true, task: report, result: { ...result('report'), feature_id: 'published' } }] });
  const added = run(publish);
  assert.equal(added.status, 0, added.err);
  const shown = run(['plan', 'show', 'ship']).out;
  assert.deepEqual(shown.goal.required_feature_ids, ['goal', 'lab', 'published']);
  assert.deepEqual(shown.hard_dependencies, []);
  assert.deepEqual(notices(), []);
});
