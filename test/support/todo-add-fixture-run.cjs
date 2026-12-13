// Test fixture only (see todo-add-fixture.mjs). A .cjs file so the product test runner, which collects every .mjs under test/, does not run it.
const { execFileSync } = require('node:child_process');
const path = require('node:path');
(async () => {
  const { parseFlagMap } = await import('../../src/todo-authoring-input.mjs');
  const { readTodoStore } = await import('../../src/todo-store.mjs');
  const { applyPlanRevision, desiredFromPlan } = await import('../../src/plan-revise.mjs');
  const { todoAddNoteBody } = await import('../../src/todo-revision-note.mjs');
  const { flags } = parseFlagMap(process.argv.slice(2).filter((token) => token !== '--json'));
  const repoRoot = path.resolve(execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim());
  const store = await readTodoStore({ repoRoot });
  const member = store.members.find(({ plan }) => plan.plan_key === flags.plan);
  const ids = (value) => (typeof value === 'string' ? value.split(',').map((id) => id.trim()).filter(Boolean) : []);
  const ref = (id) => ({ project_id: store.project_id, plan_key: flags.plan, task_id: id });
  const task = { task_id: flags.task, ...(member.plan.schema === 'lattice.todo_plan.v10' ? { purpose: 'Reach a verified state the next step can build on' } : {}), title: flags.title, kind: 'task' };
  for (const [flag, field] of [['phase', 'phase_id'], ['lane', 'lane'], ['done-condition', 'done_condition'], ['design-memo', 'design_memo']]) {
    if (typeof flags[flag] === 'string') task[field] = flags[flag];
  }
  const desired = desiredFromPlan(member.plan, { env: process.env });
  desired.tasks = [...desired.tasks, task];
  desired.hard_dependencies = [...desired.hard_dependencies,
    ...ids(flags.after).map((id) => ({ from: ref(id), to: ref(flags.task) })),
    ...ids(flags.before).map((id) => ({ from: ref(flags.task), to: ref(id) }))];
  const reason = typeof flags.reason === 'string' ? flags.reason : null;
  const applied = await applyPlanRevision({ repoRoot, env: process.env, input: { schema: 'lattice.plan_revise_input.v1', desired },
    notes: [{ task_id: flags.task, body: todoAddNoteBody(flags.task, reason) }] });
  await (await import('../../src/todo-cli.mjs')).carryIndependenceAfterRevision({ cwd: process.cwd() });
  process.stdout.write(JSON.stringify({ schema: 'fixture.todo_add.v1', project_id: store.project_id, plan_key: flags.plan, task_id: flags.task,
    actor: desired.actor, plan_version: applied.plan_version, revision_digest: applied.revision?.revision_digest ?? null,
    rebound_task_ids: applied.rebound_task_ids, ...(applied.advice === undefined ? {} : { advice: applied.advice }) }) + '\n');
})().catch((error) => { process.stderr.write(`${error?.stack ?? error}\n`); process.exitCode = 1; });
