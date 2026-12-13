import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { completeCreateInput, dropDefaultTaskKinds } from '../src/todo-authoring-input.mjs';
import { splitTouches } from '../src/todo-declaration.mjs';
import { validatePlanCreateInput } from '../src/project-cli.mjs';

const CLI = path.resolve(import.meta.dirname, '..', 'bin', 'lattice.mjs');
const ENV = {
  ...process.env,
  LATTICE_DASHBOARD_AUTOSTART: '0',
  LATTICE_TODO_ACTOR_HOST: 'h1',
  LATTICE_TODO_ACTOR_SESSION: 's1',
  LATTICE_TODO_ACTOR_AGENT: 'bot-test',
};

async function makeRepo(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lattice-task-kind-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  spawnSync('git', ['init', '-q'], { cwd: root });
  return root;
}

function run(cwd, args) {
  const res = spawnSync(process.execPath, [CLI, ...args], { cwd, env: ENV, encoding: 'utf8' });
  return {
    status: res.status,
    out: res.stdout.trim() ? JSON.parse(res.stdout) : null,
    err: res.stderr.trim() ? JSON.parse(res.stderr) : null,
    rawErr: res.stderr,
  };
}

test('plan create / revise / show / display read / display history support task kind ("bug" | "task") while keeping normal task shape unchanged', async (t) => {
  const root = await makeRepo(t);
  const badPath = path.join(root, 'bad.json');
  await writeFile(badPath, JSON.stringify({
    plan_key: 'p1',
    phases: [{ phase_id: 'ph1', title: 'Phase 1' }],
    tasks: [{ task_id: 't1', purpose: 'Reach a verified state the next step can build on', title: 'Bad kind', kind: 'chore', phase_id: 'ph1', design_memo: 'memo' }],
  }));
  const bad = run(root, ['plan', 'create', '--input', 'bad.json', '--json']);
  assert.notEqual(bad.status, 0);
  assert.equal(bad.err.code, 'INPUT_INVALID');
  assert.equal(bad.err.detail.pointer, '/tasks/0/kind');

  // Owner decision 2026-12-13: omitted or null kind is refused on create (no default "task").
  for (const [name, extra] of [['omitted', {}], ['null', { kind: null }]]) {
    await writeFile(path.join(root, name + '.json'), JSON.stringify({
      plan_key: 'p1', phases: [{ phase_id: 'ph1', title: 'Phase 1' }],
      tasks: [{ task_id: 't1', purpose: 'Reach a verified state the next step can build on', title: 'No kind', phase_id: 'ph1', design_memo: 'memo', ...extra }],
    }));
    const refused = run(root, ['plan', 'create', '--input', name + '.json', '--json']);
    assert.notEqual(refused.status, 0, name);
    assert.equal(refused.err.code, 'INPUT_INVALID');
    assert.equal(refused.err.detail.pointer, '/tasks/0/kind');
    assert.match(refused.err.detail.next_action, /"task".*"bug"/u);
  }

  const createPath = path.join(root, 'create.json');
  await writeFile(createPath, JSON.stringify({
    plan_key: 'p1',
    phases: [{ phase_id: 'ph1', title: 'Phase 1' }],
    tasks: [
      { task_id: 't1', purpose: 'Reach a verified state the next step can build on', title: 'Fix crash', kind: 'bug', phase_id: 'ph1', design_memo: 'prove upstream cause' },
      { task_id: 't2', purpose: 'Reach a verified state the next step can build on', title: 'Explicit normal', kind: 'task', phase_id: 'ph1', design_memo: 'normal work' },
      { task_id: 't3', purpose: 'Reach a verified state the next step can build on', title: 'Second normal', kind: 'task', phase_id: 'ph1', design_memo: 'default normal work' },
    ],
  }));
  const created = run(root, ['plan', 'create', '--input', 'create.json', '--json']);
  assert.equal(created.status, 0, created.rawErr);

  const shown = run(root, ['plan', 'show', 'p1', '--json']);
  assert.equal(shown.status, 0, shown.rawErr);
  assert.equal(shown.out.tasks.find((x) => x.task_id === 't1').kind, 'bug');
  assert.equal(Object.hasOwn(shown.out.tasks.find((x) => x.task_id === 't2'), 'kind'), false);
  assert.equal(Object.hasOwn(shown.out.tasks.find((x) => x.task_id === 't3'), 'kind'), false);

  const detail = run(root, ['todo', 'show', '--plan', 'p1', '--task', 't1', '--json']);
  assert.equal(detail.status, 0, detail.rawErr);
  assert.equal(detail.out.task.kind, 'bug');

  const openRead = run(root, ['todo', 'display', 'read', '--open', '--json']);
  assert.equal(openRead.status, 0, openRead.rawErr);
  const openTasks = openRead.out.store.members[0].plan.tasks;
  assert.equal(openTasks.find((x) => x.task_id === 't1').kind, 'bug');
  assert.equal(Object.hasOwn(openTasks.find((x) => x.task_id === 't2'), 'kind'), false);

  // Revise t1 from bug -> task and t3 from task -> bug; check revision note records changed: kind
  const revisePath = path.join(root, 'revise.json');
  await writeFile(revisePath, JSON.stringify({
    plan_key: 'p1',
    phases: [{ phase_id: 'ph1', title: 'Phase 1' }],
    tasks: [
      { task_id: 't1', purpose: 'Reach a verified state the next step can build on', title: 'Fix crash', kind: 'task', phase_id: 'ph1', design_memo: 'prove upstream cause' },
      { task_id: 't2', purpose: 'Reach a verified state the next step can build on', title: 'Explicit normal', kind: 'task', phase_id: 'ph1', design_memo: 'normal work' },
      { task_id: 't3', purpose: 'Reach a verified state the next step can build on', title: 'Second normal', kind: 'bug', phase_id: 'ph1', design_memo: 'default normal work' },
    ],
  }));
  const revised = run(root, ['plan', 'revise', '--input', 'revise.json', '--json']);
  assert.equal(revised.status, 0, revised.rawErr);

  await writeFile(path.join(root, 'revise-nokind.json'), JSON.stringify({
    plan_key: 'p1', phases: [{ phase_id: 'ph1', title: 'Phase 1' }],
    tasks: [{ task_id: 't1', purpose: 'Reach a verified state the next step can build on', title: 'Fix crash', phase_id: 'ph1', design_memo: 'prove upstream cause' }],
  }));
  const reviseRefused = run(root, ['plan', 'revise', '--input', 'revise-nokind.json', '--json']);
  assert.notEqual(reviseRefused.status, 0);
  assert.equal(reviseRefused.err.detail.pointer, '/tasks/0/kind');

  const afterRevise = run(root, ['plan', 'show', 'p1', '--json']);
  assert.equal(Object.hasOwn(afterRevise.out.tasks.find((x) => x.task_id === 't1'), 'kind'), false);
  assert.equal(afterRevise.out.tasks.find((x) => x.task_id === 't3').kind, 'bug');

  const notesT3 = run(root, ['todo', 'note', 'list', '--plan', 'p1', '--task', 't3', '--json']);
  assert.equal(notesT3.status, 0, notesT3.rawErr);
  assert.ok(JSON.stringify(notesT3.out).includes('changed: kind'));

  // Close all tasks so the tree enters closedDisplayHistory and check history projection
  for (const id of ['t1', 't2', 't3']) {
    assert.equal(run(root, ['todo', 'start', '--plan', 'p1', '--task', id, '--json']).status, 0);
    assert.equal(run(root, ['todo', 'done', '--plan', 'p1', '--task', id, '--message', 'done', '--json']).status, 0);
  }
  const history = run(root, ['todo', 'display', 'history', '--json']);
  assert.equal(history.status, 0, history.rawErr);
  assert.equal(history.out.tasks.find((x) => x.task_id === 't3').kind, 'bug');
  assert.equal(Object.hasOwn(history.out.tasks.find((x) => x.task_id === 't1'), 'kind'), false);
});

test('plan backchain --draft supports kind: "bug" on new and existing plans and refuses invalid kind', async (t) => {
  const root = await makeRepo(t);
  const template = run(root, ['plan', 'backchain', '--template', '--json']);
  assert.equal(template.status, 0);
  assert.equal(template.out.steps[0].task.kind, '<task | bug>');

  const badDraft = path.join(root, 'bad-draft.json');
  await writeFile(badDraft, JSON.stringify({
    schema: 'lattice.plan_draft.v1',
    plan_key: 'inc',
    goal: { purpose: 'p', outcome: 'o', acceptance: 'a' },
    final: {
      task: { task_id: 'verify', purpose: 'Reach a verified state the next step can build on', title: 'Verify', kind: 'task', design_memo: 'verify fix' },
      result: { capability: 'verified', acceptance: 'green' },
    },
    steps: [{
      before: 'verify',
      task: { task_id: 'fix1', purpose: 'Reach a verified state the next step can build on', title: 'Fix', kind: 'invalid', design_memo: 'fix root cause' },
      result: { capability: 'fixed', acceptance: 'tested' },
    }],
  }));
  const badRes = run(root, ['plan', 'backchain', '--draft', 'bad-draft.json', '--json']);
  assert.notEqual(badRes.status, 0);
  assert.equal(badRes.err.detail.pointer, '/steps/0/task/kind');

  // A draft task without kind is refused with the same pointer.
  const noKind = JSON.parse(await readFile(badDraft, 'utf8'));
  delete noKind.steps[0].task.kind;
  await writeFile(badDraft, JSON.stringify(noKind));
  const noKindRes = run(root, ['plan', 'backchain', '--draft', 'bad-draft.json', '--json']);
  assert.notEqual(noKindRes.status, 0);
  assert.equal(noKindRes.err.detail.pointer, '/steps/0/task/kind');

  const draft1 = path.join(root, 'draft1.json');
  await writeFile(draft1, JSON.stringify({
    schema: 'lattice.plan_draft.v1',
    plan_key: 'inc',
    goal: { purpose: 'p', outcome: 'o', acceptance: 'a' },
    final: {
      task: { task_id: 'verify', purpose: 'Reach a verified state the next step can build on', title: 'Verify', kind: 'task', design_memo: 'verify fix' },
      result: { capability: 'verified', acceptance: 'green' },
    },
    steps: [{
      before: 'verify',
      task: { task_id: 'fix1', purpose: 'Reach a verified state the next step can build on', title: 'Fix 1', kind: 'bug', design_memo: 'fix root cause' },
      result: { capability: 'fixed', acceptance: 'tested' },
    }],
  }));
  const draft = JSON.parse(await readFile(draft1, 'utf8'));
  draft.final.task.kind = false;
  await writeFile(draft1, JSON.stringify(draft));
  const invalidFinal = run(root, ['plan', 'backchain', '--draft', 'draft1.json', '--json']);
  assert.equal(invalidFinal.err.detail.pointer, '/final/task/kind');
  draft.final.task.kind = 'bug';
  await writeFile(draft1, JSON.stringify(draft));
  const pub1 = run(root, ['plan', 'backchain', '--draft', 'draft1.json', '--json']);
  assert.equal(pub1.status, 0, pub1.rawErr);

  // Add a follow-up root-cause bug task before verify, ensuring existing fix1 keeps kind: 'bug'
  const draft2 = path.join(root, 'draft2.json');
  await writeFile(draft2, JSON.stringify({
    schema: 'lattice.plan_draft.v1',
    plan_key: 'inc',
    steps: [{
      before: 'verify',
      task: { task_id: 'root2', purpose: 'Reach a verified state the next step can build on', title: 'Root cause removal', kind: 'bug', design_memo: 'remove stopgap' },
      result: { capability: 'clean', acceptance: 'no stopgap' },
    }],
  }));
  const pub2 = run(root, ['plan', 'backchain', '--draft', 'draft2.json', '--json']);
  assert.equal(pub2.status, 0, pub2.rawErr);

  const openRead = run(root, ['todo', 'display', 'read', '--open', '--json']);
  const tasks = openRead.out.store.members[0].plan.tasks;
  assert.equal(tasks.find((x) => x.task_id === 'fix1').kind, 'bug');
  assert.equal(tasks.find((x) => x.task_id === 'root2').kind, 'bug');
  assert.equal(tasks.find((x) => x.task_id === 'verify').kind, 'bug');
});

test('create schemas and CLI agree on task kind and preserve ordinary input digests', async () => {
  for (const version of [4, 5, 6, 7]) {
    const schema = 'lattice.plan_create_input.v' + version;
    const file = new URL('../docs/schemas/' + schema + '.schema.json', import.meta.url);
    const { $defs: { task } } = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(task.required.includes('kind'), true);
    assert.deepEqual(task.properties.kind.enum, ['task', 'bug']);
    const complete = (extra) => completeCreateInput(splitTouches({
      schema, plan_key: 'p1', phases: [{ phase_id: 'ph1', title: 'Phase' }],
      tasks: [{ task_id: 't1', ...(version === 7 ? { purpose: 'Reach a verified state the next step can build on' } : {}), title: 'Fix', design_memo: 'memo', phase_id: 'ph1', ...extra }],
    }).input, { env: ENV, now: new Date(0), projectId: 'test', planVersion: 'v1' });
    const ordinary = complete({ kind: 'task' });
    validatePlanCreateInput(ordinary);
    // "task" is canonicalized to the stored shape (kind omitted) so ordinary input digests are unchanged.
    assert.equal(Object.hasOwn(dropDefaultTaskKinds(ordinary).tasks[0], 'kind'), false);
    for (const extra of [{}, { kind: null }]) {
      assert.throws(() => validatePlanCreateInput(complete(extra)), (error) => error.detail.pointer === '/tasks/0/kind');
    }
    const bug = complete({ kind: 'bug' });
    validatePlanCreateInput(bug);
    assert.equal(bug.tasks[0].kind, 'bug');
    assert.notEqual(bug.input_digest, ordinary.input_digest);
    assert.throws(() => validatePlanCreateInput(complete({ kind: 'other' })),
      (error) => error.detail.pointer === '/tasks/0/kind');
  }
});

test('plans stored before kind was required still read and display without kind', async (t) => {
  const root = await makeRepo(t);
  await writeFile(path.join(root, 'plan.json'), JSON.stringify({
    plan_key: 'old', phases: [{ phase_id: 'ph1', title: 'Phase 1' }],
    tasks: [{ task_id: 't1', purpose: 'Reach a verified state the next step can build on', title: 'Old normal', kind: 'task', phase_id: 'ph1', design_memo: 'stored without kind' }],
  }));
  assert.equal(run(root, ['plan', 'create', '--input', 'plan.json', '--json']).status, 0);
  // The stored task has no kind field; every reader keeps working and a light revision (todo update) re-states it.
  const shown = run(root, ['plan', 'show', 'old', '--json']);
  assert.equal(Object.hasOwn(shown.out.tasks[0], 'kind'), false);
  assert.equal(run(root, ['todo', 'display', 'read', '--open', '--json']).status, 0);
  const updated = run(root, ['todo', 'update', '--plan', 'old', '--task', 't1', '--title', 'Renamed', '--reason', 'kind-free stored plan', '--json']);
  assert.equal(updated.status, 0, updated.rawErr);
});
