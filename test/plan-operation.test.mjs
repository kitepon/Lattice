import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fingerprint } from '../src/plan-operation.mjs';

test('public v1 fingerprint vectors', () => {
  const base = { projectId: 'p', actor: 'owner', input: null };
  const task = { planKey: 'a', taskId: 't', role: 'task' };
  assert.equal(fingerprint({ ...base, action: 'todo note', targets: [task], args: { message: '雪' } }),
    'v1:7c985a2a168788dbb2e4fc1267aa68c0fa56b3ec054b19c1e8ebd658a08f45d7');
  assert.equal(fingerprint({ ...base, action: 'todo predecessor add', targets: [{ ...task, role: 'successor' },
    { planKey: 'b', role: 'predecessor', taskId: 'u' }], args: { reason: 'r' } }),
  'v1:55f3ab5e73914d0aa3f6ccc1240a4159e1e7fbf1403aa19261c6bb4a38d63807');
  const planKey = 'approval-k-x';
  assert.equal(fingerprint({ ...base, action: 'plan backchain', args: {}, targets: [
    { role: 'plan', planKey, taskId: null }, { role: 'final', planKey, taskId: 'decide' }],
  input: { plan_key: planKey, steps: [], final: { task: { task_id: 'decide', lane: 'approval-box' } } } }),
  'v1:6cafb14f764c9cae232037ca1b42d93bda31ea06ca7c4e6d40e5938977decd27');
});

async function fixture(t, linked = false) {
  const root = await mkdtemp(path.join(tmpdir(), 'operation-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const charts = linked ? root + '-link' : root;
  if (linked) {
    await symlink(root, charts, 'junction');
    t.after(() => rm(charts, { force: true }));
  }
  const run = (args, id, invocation, ok = true, actor = 'owner') => {
    const env = { ...process.env, LATTICE_CHARTS_ROOT: charts, LATTICE_PROJECT_ID: 'p',
      LATTICE_TODO_ACTOR_AGENT: actor, LATTICE_OPERATION_ID: id, LATTICE_INVOCATION_ID: invocation,
      LATTICE_DASHBOARD_AUTOSTART: '0', LATTICE_RUNTIME_ERROR_REPORTING: '0' };
    const result = spawnSync(process.execPath, [path.resolve(import.meta.dirname, '../bin/lattice.mjs'), ...args],
      { cwd: root, env, encoding: 'utf8' });
    assert.equal(result.status, ok ? 0 : 1, result.stderr + result.stdout);
    return JSON.parse(ok ? result.stdout : result.stderr);
  };
  const show = (id) => run(['todo', 'operation', 'show', '--json'], id);
  const write = (args, status = 'committed') => {
    const id = randomUUID();
    run(args, id, 'original');
    const receipt = show(id);
    assert.equal(receipt.status, status, JSON.stringify(receipt));
    assert.equal(receipt.invocationId, 'original');
    return receipt;
  };
  return { root, run, show, write };
}

test('addressed CLI observations and writes across fresh processes via a linked charts root', async (t) => {
  const { root, run, show, write } = await fixture(t, true);
  const id = randomUUID();
  assert.equal(show(id).status, 'unknown');
  const create = ['plan', 'create', '--input', 'plan.json'];
  run(create, id, undefined, false);
  run(create, id, 'inv', false, 'bot');
  assert.equal(run([...create, '--commit-store'], id, 'inv', false).code, 'OPERATION_COMMIT_STORE_UNSUPPORTED');
  assert.deepEqual(await readdir(root), []);
  const plan = { schema: 'lattice.plan_create_input.v6', plan_key: 'a', phases: [{ phase_id: 'p', title: 'phase' }],
    tasks: ['t', 'u', 'v'].map((task_id) => ({ task_id, title: task_id, phase_id: 'p', kind: 'task', design_memo: 'NO_PLAN', lane: 'owner' })) };
  plan.tasks[0].touches = { owns: [] };
  await writeFile(path.join(root, 'plan.json'), JSON.stringify(plan));
  assert.deepEqual(write(create).completedEffects.map((e) => e.id), ['primary', 'declaration:0']);
  const task = ['--plan', 'a', '--task', 't'];
  const note = ['todo', 'note', ...task, '--message', '雪'];
  const receipt = write(note);
  assert.equal(receipt.fingerprint, 'v1:7c985a2a168788dbb2e4fc1267aa68c0fa56b3ec054b19c1e8ebd658a08f45d7');
  assert.deepEqual(run(note, receipt.operationId, 'again'), receipt);
  assert.equal(run([...note.slice(0, -1), 'changed'], receipt.operationId, 'again').status, 'collision');
  assert.deepEqual(show(receipt.operationId), receipt);
  await writeFile(path.join(root, 'answer.txt'), '雪');
  assert.deepEqual(run(['todo', 'note', ...task, '--input', 'answer.txt'], receipt.operationId, 'again'), receipt);
  const refused = randomUUID();
  const failure = run(['todo', 'note', '--plan', 'a', '--task', 'absent', '--message', 'private'], refused, 'inv', false);
  assert.equal(JSON.stringify(failure).includes('private'), false);
  assert.equal(show(refused).status, 'refused');
  assert.equal(write(['todo', 'start', ...task]).reference.kind, 'event');
  const edge = ['--plan', 'a', '--task', 'u', '--after', 'a/v', '--reason', 'edge'];
  for (const verb of ['add', 'remove']) {
    const proof = write(['todo', 'predecessor', verb, ...edge]);
    const history = proof.completedEffects.slice(1, -1);
    assert.equal(proof.completedEffects.at(-1).id, 'rebind:0');
    assert.deepEqual(history.map((e) => e.id), history.map((_, i) => 'history:' + i));
    assert.equal(history.at(-1).reference.scope, 'plan');
    assert.equal(Object.hasOwn(history.at(-1).reference, 'taskId'), false);
  }
  write(['todo', 'retract', ...task, '--reason', 'pause']);
  write(['todo', 'retire', ...task, '--reason', 'end']);
  write(['todo', 'retire', ...task, '--reason', 'end'], 'noop');
  plan.plan_key = 'b';
  delete plan.tasks[0].touches;
  await writeFile(path.join(root, 'plan.json'), JSON.stringify(plan));
  write(create);
  for (const verb of ['add', 'remove']) {
    const proof = write(['todo', 'predecessor', verb, '--plan', 'a', '--task', 'u', '--after', 'b/v', '--reason', 'edge']);
    assert.equal(proof.reference.kind, 'event');
    assert.deepEqual(proof.reference.targets.map((e) => e.role), ['successor', 'predecessor']);
  }
  const work = ['--plan', 'b', '--task', 'u'];
  write(['todo', 'start', ...work]);
  write(['todo', 'done', ...work, '--message', 'verified']);
});

test('final-only draft and revision freeze history and declarations', async (t) => {
  const { root, write, show, run } = await fixture(t);
  const step = (id) => ({ task: { task_id: id, purpose: 'Reach a verified state the next step can build on', title: id, kind: 'task', design_memo: 'NO_PLAN', lane: 'approval-box' },
    result: { capability: id, acceptance: 'verified' } });
  const draft = async (input, status) => {
    await writeFile(path.join(root, 'draft.json'), JSON.stringify({ schema: 'lattice.plan_draft.v1',
      plan_key: 'ship', steps: [], observations: [], ...input }));
    return write(['plan', 'backchain', '--input', 'draft.json'], status);
  };
  const first = await draft({ final: step('decide'), goal: { purpose: 'ship', outcome: 'sent', acceptance: 'verified' } });
  assert.equal(first.reference.targets[1].role, 'final');
  const added = step('before');
  added.task.reason = 'new';
  added.task.reads = [];
  const next = await draft({ steps: [{ before: 'decide', ...added }] });
  assert.deepEqual(next.completedEffects.map((e) => e.id), ['primary', 'history:0', 'declaration:0']);
  const partial = step('partial');
  partial.task.reason = 'private reason';
  partial.task.owns = ['file.mjs#bad/name'];
  const pending = await draft({ steps: [{ before: 'before', ...partial }] }, 'unknown');
  assert.deepEqual(pending.requiredEffects.map((e) => e.id), ['primary', 'history:0', 'declaration:0']);
  assert.deepEqual(pending.completedEffects.map((e) => e.id), ['primary', 'history:0']);
  assert.equal(JSON.stringify(pending).includes('private reason'), false);
  assert.deepEqual(run(['plan', 'backchain', '--draft', 'draft.json'], pending.operationId, 'retry'), pending);
  assert.deepEqual(show(pending.operationId), pending);

  // The same isolated broken-chain fixture as plan-revise-u12, now behind the owner CLI.
  await writeFile(path.join(root, 'p/.lattice/todo/notes/ship/plan-active.jsonl'), 'not json\n');
  const broken = step('broken');
  broken.task.reason = 'private decision';
  await writeFile(path.join(root, 'draft.json'), JSON.stringify({ schema: 'lattice.plan_draft.v1',
    plan_key: 'ship', steps: [{ before: 'partial', ...broken }] }));
  const id = randomUUID();
  const error = run(['plan', 'backchain', '--draft', 'draft.json'], id, 'first', false);
  assert.equal(error.code, 'PLAN_HISTORY_NOTE_PENDING', JSON.stringify(error));
  assert.equal(error.detail.revision_applied, true);
  assert.doesNotMatch(JSON.stringify(error), /pending_history|private decision|next_action|--message/);
  const interrupted = show(id);
  assert.equal(interrupted.status, 'unknown');
  assert.deepEqual(interrupted.completedEffects.map((e) => e.id), ['primary']);
  assert.equal(interrupted.reference.planVersion, error.detail.plan_version);
  assert.deepEqual(show(id), interrupted);
});
