// `todo independence witness list` (docs/architecture/dfd-witness-declare.md).
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { canonicalizeTodoArtifact } from '../src/todo-contracts.mjs';
import { createTodoStoreWriter, readTodoStore } from '../src/todo-store.mjs';
import { appendTodoEvent } from './helpers/todo-authoring-store.mjs';
import { emptyTransform, structureSet } from './helpers/todo-structure-e2e-fixture.mjs';
import { fixtureArgv } from './support/todo-add-fixture.mjs';

const CLI = path.resolve(import.meta.dirname, '../bin/lattice.mjs');

function success(root, args) {
  const result = spawnSync(process.execPath, fixtureArgv(CLI, args), { cwd: root, encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1', LATTICE_DASHBOARD_AUTOSTART: '0', LATTICE_RUNTIME_ERROR_REPORTING: '0',
      LATTICE_TODO_ACTOR_HOST: 'fixture', LATTICE_TODO_ACTOR_SESSION: 'fixture', LATTICE_TODO_ACTOR_AGENT: 'fixture' } });
  assert.equal(result.status, 0, `${args.join(' ')}\n${result.stderr}\n${result.stdout}`);
  return JSON.parse(result.stdout);
}

async function fixture(context) {
  const root = await mkdtemp(path.join(tmpdir(), 'lattice-witness-list-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  git('init', '--quiet');
  await mkdir(path.join(root, 'src'));
  for (const name of ['a', 'b']) await writeFile(path.join(root, 'src', `${name}.js`), `export function ${name}() {}\n`);
  git('add', '.');
  git('-c', 'user.name=f', '-c', 'user.email=f@f', 'commit', '--quiet', '-m', 'base');
  for (const plan of ['dev', 'other']) {
    await writeFile(path.join(root, `${plan}.json`), JSON.stringify({
      schema: 'lattice.plan_create_input.v5', plan_key: plan, phases: [{ phase_id: 'p', title: 'phase' }],
      tasks: ['A', 'B', 'C'].map((task_id) => ({ task_id, title: task_id, phase_id: 'p', kind: 'task', design_memo: 'NO_PLAN' })),
      hard_dependencies: [],
    }));
    success(root, ['plan', 'create', '--input', `${plan}.json`]);
  }
  return root;
}
const witness = (...args) => ['todo', 'independence', 'witness', ...args];
const declare = (plan, task, ...flags) => witness('declare', '--plan', plan, '--task', task, ...flags);
const list = (root) => success(root, witness('list', '--json'));
const rowsOf = (result) => Object.fromEntries(result.plans.find(({ plan_key: key }) => key === 'dev')
  .tasks.map((task) => [task.task_id, task]));

test('a finished row stays listed after later writes, changes no verdict, and a broken set hides only its plan', async (context) => {
  const root = await fixture(context);
  success(root, declare('dev', 'A', '--owns', 'src/a.js#a', '--reads', 'src/b.js'));
  success(root, ['todo', 'start', '--plan', 'dev', '--task', 'A']);
  await writeFile(path.join(root, 'evidence.txt'), 'ok\n');
  success(root, ['todo', 'done', '--plan', 'dev', '--task', 'A', '--message', 'ok']);
  success(root, declare('dev', 'B', '--owns', 'src/a.js'));
  // `writes` is as recorded: it repeats the owned paths.
  const row = { owns: ['src/a.js'], reads: ['src/b.js'], writes: ['src/a.js'] };
  let rows = rowsOf(list(root));
  assert.deepEqual(rows.A, { task_id: 'A', status: 'done', declaration: row, deletes: null, diagrams: null });
  assert.equal(rows.C.declaration, null, 'never declared is no data, not an empty declaration');
  // The same across scaffold --input: a draft without B's row drops it, and an unfinished row is not kept.
  const draft = success(root, witness('scaffold', '--template', '--plan', 'dev'));
  delete draft.tasks.B;
  draft.tasks.C.owns = ['src/b.js'];
  await writeFile(path.join(root, 'draft.json'), JSON.stringify(draft));
  success(root, witness('scaffold', '--plan', 'dev', '--input', 'draft.json'));
  rows = rowsOf(list(root));
  assert.deepEqual([rows.A.declaration, rows.B.declaration, rows.C.declaration.owns], [row, null, ['src/b.js']]);
  // A's kept row shares src/a.js with B, and enters no verdict.
  const third = success(root, declare('dev', 'B', '--owns', 'src/a.js'));
  assert.deepEqual([third.compile.task_count, third.compile.conflict_count], [2, 0]);

  // A plan revision keeps the finished row.
  success(root, ['todo', 'add', '--plan', 'dev', '--task', 'S', '--title', 'S', '--phase', 'p', '--design-memo', 'NO_PLAN']);
  assert.deepEqual(rowsOf(list(root)).A.declaration, row);

  await writeFile(path.join(root, '.lattice/todo/witness/other.json'), '{');
  const result = list(root);
  assert.deepEqual(result.plans.map(({ plan_key: key }) => key), ['dev']);
  assert.deepEqual(result.unreadable.map(({ plan_key: key }) => key), ['other']);
});

test('a finished task carries its recorded diagrams, and the delete anchors of the structure input', async (context) => {
  const root = await fixture(context);
  const reference = { repository: 'o/r', commit: 'a'.repeat(40), path: 'docs/a.md', heading: 'h', blob: 'b'.repeat(40) };
  const diagrams = { function: reference, data_flow: reference, state: reference };
  await appendTodoEvent({ repoRoot: root, writer: createTodoStoreWriter({ caller: 'g5-authoring' }), planKey: 'dev',
    event: { kind: 'diagrams_recorded', actor: { host: 'h', session: 's', agent: 'a' }, recorded_at: new Date().toISOString(),
      payload: { task_id: 'A', ...diagrams } } });
  success(root, ['todo', 'start', '--plan', 'dev', '--task', 'A']);
  await writeFile(path.join(root, 'evidence.txt'), 'ok\n');
  success(root, ['todo', 'done', '--plan', 'dev', '--task', 'A', '--message', 'ok']);
  const store = await readTodoStore({ repoRoot: root });
  const members = new Map(store.members.map((member) => [member.plan.plan_key, member]));
  const anchor = (id, effect, file, symbol) => ({ anchor_id: id, effect, path: file, symbol, expected_at: 'current' });
  const source = structureSet({ members, baselineSha: 'c'.repeat(40) }, 'dev', [
    { task_id: 'A', applicability: 'graph', planned: emptyTransform('A', { codeAnchors: [
      anchor('a1', 'delete', 'src/b.js', 'b'), anchor('a2', 'delete', 'src/b.js', null), anchor('a3', 'modify', 'src/a.js', null),
    ] }) },
    { task_id: 'B', applicability: 'graph', planned: emptyTransform('B') },
    { task_id: 'C', applicability: 'excluded', excluded_reason: 'text only' },
  ]);
  await mkdir(path.join(root, '.lattice/todo/structure'), { recursive: true });
  await writeFile(path.join(root, '.lattice/todo/structure/dev.json'), `${canonicalizeTodoArtifact(source)}\n`);
  const rows = rowsOf(list(root));
  assert.deepEqual(rows.A.diagrams, [{ task_id: 'A', ...diagrams }]);
  assert.deepEqual(rows.A.deletes, [{ path: 'src/b.js', symbol: null }, { path: 'src/b.js', symbol: 'b' }]);
  assert.deepEqual([rows.B.deletes, rows.C.deletes, rows.B.diagrams], [[], null, null]);
  await writeFile(path.join(root, '.lattice/todo/structure/dev.json'), '{');
  assert.equal(rowsOf(list(root)).A.deletes, null);
});
