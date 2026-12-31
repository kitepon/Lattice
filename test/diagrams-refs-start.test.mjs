// The .c4 / .machine.json / #module references, `todo start` with the snapshot and the wiring of `diagrams compare`.
// docs/architecture/dfd-diagrams-compare.md "References to the new diagrams", "todo start"

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { checkDiagramReferences } from '../src/diagram-check.mjs';
import { runDiagramsCli } from '../src/diagram-store.mjs';

const CLI = path.resolve(import.meta.dirname, '../bin/lattice.mjs');
const FILES = {
  'docs/m/module.c4': `// view commented { include * }
model { m = module 'M' { metadata { note 'view fake {' } } link https://example.invalid/x }
views {
  view whole of m { include * }
  view empty { title 'no include' }
  view twice { include * }
  view twice { include * }
  dynamic view flow { m.a -> m.b 'go' }
  dynamic view silent { title 'a -> b' }
}
`,
  'docs/m/still.c4': "model { x = module { metadata { stateless 'keeps nothing' } } }\n",
  'docs/m/blank.c4': "model { x = module { metadata { stateless '' } } }\n",
  'docs/m/s.machine.json': '{"id":"seat","states":{"idle":{}}}',
  'docs/m/none.machine.json': '{"id":"seat","states":{}}',
  'docs/m/bad.machine.json': '{',
  'docs/n/module.c4': 'model { n = module }\n',
  'docs/d.md': ['## Function', '```mermaid\nflowchart LR\n  a --> b\n```', '## Data flow',
    '```mermaid\nsequenceDiagram\n  A->>B: go\n```', '## State', 'Stateless: none', ''].join('\n\n'),
};

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8',
  env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid',
    GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' } }).trim();

/** A standalone chart repo of `o/r` with the files pushed. */
async function repository(context) {
  const base = await mkdtemp(path.join(tmpdir(), 'lattice-diagrams-refs-'));
  context.after(() => rm(base, { recursive: true, force: true }));
  const origin = path.join(base, 'origin');
  for (const [file, text] of Object.entries(FILES)) {
    await mkdir(path.dirname(path.join(origin, file)), { recursive: true });
    await writeFile(path.join(origin, file), text);
  }
  git(origin, 'init', '--quiet', '-b', 'main');
  git(origin, 'add', '-A');
  git(origin, 'commit', '--quiet', '-m', 'design');
  git(base, 'clone', '--quiet', origin, 'chart');
  const chart = path.join(base, 'chart');
  git(chart, 'config', 'remote.origin.url', 'https://github.com/o/r.git');
  return { base, chart, commit: git(chart, 'rev-parse', 'HEAD') };
}

const snapshot = (commit, extra = {}) => ({ schema: 'diagrams.snapshot.v1', repository: 'o/r', commit,
  model: { modules: [{ id: 'm', source: ['src/m/'] }, { id: 'n', source: ['src/n'] }] },
  modules: [
    { id: 'm', botId: 'bot-a', file: 'docs/m/module.c4', moved: true, functionView: 'whole',
      flows: [{ view: 'flow', anchors: ['src/m/a.mjs#go'] }], machines: ['seat'],
      neighbours: [{ module: 'n', direction: 'out', port: 'p', botId: 'bot-b' }] },
    { id: 'n', botId: 'bot-b', file: 'docs/n/module.c4', moved: false },
    { id: 'n2', botId: 'bot-b', file: 'docs/n2/module.c4', moved: true },
  ],
  mermaid: { whole: 'flowchart LR', flow: 'sequenceDiagram' },
  findings: [{ code: 'connection_not_drawn', modules: ['m', 'n'], detail: 'd', write: 'w' }], ...extra });

test('references: each form passes and each defect is named', async (context) => {
  const { base, chart, commit } = await repository(context);
  const file = path.join(base, 'snapshot.json');
  await writeFile(file, JSON.stringify(snapshot(commit)));
  const env = { ...process.env, LATTICE_DIAGRAM_STORES: '', LATTICE_DIAGRAM_SNAPSHOT: file };
  const good = { function: 'docs/m/module.c4#whole', data_flow: 'docs/m/module.c4#flow', state: 'docs/m/s.machine.json#seat' };
  const check = (references, over = env) => checkDiagramReferences({ repoRoot: chart, references, env: over });
  assert.deepEqual((await check(good)).failures, []);
  assert.deepEqual((await check({ ...good, state: 'docs/m/still.c4#stateless' })).failures, []);
  const moved = 'docs/m/module.c4#module';
  const all = await check({ function: moved, data_flow: moved, state: moved });
  assert.deepEqual([all.failures, all.diagrams.state.commit, all.diagrams.state.heading], [[], commit, 'module']);
  assert.deepEqual((await check({ function: moved, data_flow: 'docs/d.md#Data flow', state: 'docs/d.md#State' })).failures, []);
  const codeOf = async (kind, ref, over) => (await check({ ...good, [kind]: ref }, over)).failures
    .find((failure) => failure.kind === kind)?.code;
  for (const [kind, ref, code] of [
    ['function', 'docs/m/module.c4#commented', 'heading_not_found'],
    ['function', 'docs/m/module.c4#fake', 'heading_not_found'],
    ['function', 'docs/m/module.c4#flow', 'heading_not_found'],
    ['function', 'docs/m/module.c4#empty', 'no_diagram_in_section'],
    ['function', 'docs/m/module.c4#twice', 'heading_ambiguous'],
    ['function', 'docs/m/s.machine.json#seat', 'no_diagram_in_section'],
    ['function', 'docs/m/absent.c4#whole', 'file_not_found'],
    ['data_flow', 'docs/m/module.c4#whole', 'heading_not_found'],
    ['data_flow', 'docs/m/module.c4#silent', 'no_diagram_in_section'],
    ['state', 'docs/m/blank.c4#stateless', 'no_diagram_in_section'],
    ['state', 'docs/m/module.c4#stateless', 'heading_not_found'],
    ['state', 'docs/m/s.machine.json#other', 'heading_not_found'],
    ['state', 'docs/m/none.machine.json#seat', 'no_diagram_in_section'],
    ['state', 'docs/m/bad.machine.json#seat', 'no_diagram_in_section'],
    ['state', 'docs/n/module.c4#module', 'module_not_moved'],
    ['state', `${'0'.repeat(40)}:${moved}`, 'snapshot_commit_differs'],
  ]) assert.equal(await codeOf(kind, ref), code, `${kind} ${ref}`);
  assert.equal(await codeOf('state', moved, { ...env, LATTICE_DIAGRAM_SNAPSHOT: '' }), 'snapshot_unavailable');
});

async function workspace(context) {
  const { base, chart, commit } = await repository(context);
  const file = path.join(base, 'snapshot.json');
  const run = (agent, args, env = {}) => spawnSync(process.execPath, [CLI, ...args], { cwd: chart, encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1', LATTICE_DASHBOARD_AUTOSTART: '0', LATTICE_RUNTIME_ERROR_REPORTING: '0',
      LATTICE_TODO_ACTOR_HOST: 'fixture', LATTICE_TODO_ACTOR_SESSION: agent, LATTICE_TODO_ACTOR_AGENT: agent,
      LATTICE_SEAT_ID: agent, LATTICE_CHARTS_ROOT: '', LATTICE_PROJECT_ID: '', LATTICE_DIAGRAM_STORES: '',
      LATTICE_DIAGRAM_SNAPSHOT: '', ...env } });
  const ok = (agent, args, env) => {
    const result = run(agent, args, env);
    assert.equal(result.status, 0, `${args.join(' ')}\n${result.stderr}\n${result.stdout}`);
    return JSON.parse(result.stdout.trim().split('\n').at(-1));
  };
  const task = (id, lane) => ({ task_id: id, title: `Task ${id}`, lane, phase_id: 'p', kind: 'task', design_memo: 'NO_PLAN' });
  const edge = (from, to) => ({ from: { plan_key: 'a', task_id: from }, to: { plan_key: 'a', task_id: to } });
  await writeFile(path.join(base, 'plan.json'), JSON.stringify({ schema: 'lattice.plan_create_input.v5', plan_key: 'a',
    phases: [{ phase_id: 'p', title: 'phase' }],
    tasks: [task('root', 'bot-r'), task('A', 'bot-a'), task('B', 'bot-b'), task('goal', 'bot-r')],
    hard_dependencies: [edge('root', 'A'), edge('root', 'B'), edge('A', 'goal'), edge('B', 'goal')] }));
  ok('bot-r', ['plan', 'create', '--input', path.join(base, 'plan.json')]);
  ok('bot-r', ['todo', 'start', '--plan', 'a', '--task', 'root']);
  ok('bot-r', ['todo', 'done', '--plan', 'a', '--task', 'root', '--message', 'done']);
  const start = (agent, id, env) => ok(agent, ['todo', 'start', '--plan', 'a', '--task', id], env);
  return { base, commit, file, ok, start };
}

test('todo start: no snapshot problem stops it, and a moved module is recorded by itself', async (context) => {
  const { base, commit, file, start } = await workspace(context);
  const env = { LATTICE_DIAGRAM_SNAPSHOT: file };
  assert.equal(Object.hasOwn(start('bot-a', 'A'), 'diagram_context'), false);
  const reason = () => {
    const answer = start('bot-a', 'A', env);
    assert.equal(answer.status, 'in-progress');
    return answer.diagram_context.reason;
  };
  assert.equal(reason(), 'missing');
  await writeFile(path.join(base, 'real.json'), JSON.stringify(snapshot(commit)));
  await symlink(path.join(base, 'real.json'), file);
  assert.equal(reason(), 'unreadable');
  await rm(file);
  await writeFile(file, '');
  await truncate(file, 16 * 1024 * 1024 + 1);
  assert.equal(reason(), 'too_large');
  await writeFile(file, '{');
  assert.equal(reason(), 'unreadable');
  await writeFile(file, JSON.stringify({ schema: 'diagrams.snapshot.v0' }));
  assert.equal(reason(), 'schema_unknown');
  await writeFile(file, JSON.stringify(snapshot(commit, { repository: 'other/repo' })));
  assert.equal(reason(), 'other_repository');

  // bot-b's lane owns two modules: a guess, shown and not recorded. A store without the commit is named.
  await writeFile(file, JSON.stringify(snapshot(commit)));
  const guess = start('bot-b', 'B', env).diagram_context;
  assert.deepEqual([guess.modules.map(({ id }) => id), guess.recorded], [['n', 'n2'], false]);
  await writeFile(file, JSON.stringify(snapshot('1'.repeat(40))));
  const absent = start('bot-a', 'A', env).diagram_context;
  assert.deepEqual([absent.recorded, absent.failures[0].code], [false, 'commit_not_found']);

  // A is branched (B runs beside it): the shared module model is recorded all the same, once.
  await writeFile(file, JSON.stringify(snapshot(commit)));
  const first = start('bot-a', 'A', env).diagram_context;
  assert.deepEqual([first.status, first.commit, first.recorded, first.failures], ['available', commit, true, []]);
  assert.deepEqual(first.modules[0], { id: 'm', moved: true, function_view: { view: 'whole', mermaid: 'flowchart LR' },
    flows: [], machines: ['seat'], neighbours: ['out n p bot-b'],
    findings: [{ code: 'connection_not_drawn', detail: 'd', write: 'w' }] });
  const again = start('bot-a', 'A', env).diagram_context;
  assert.deepEqual([again.recorded, again.failures, again.modules[0].id], [false, [], 'm']);
});

test('todo start: a flow anchored at a bare file shows for that file or a function in it', async (context) => {
  const { base, commit, file, ok, start } = await workspace(context);
  const anchors = { inFile: 'src/m/a.mjs', whole: 'src/m/b.mjs', other: 'src/m/c.mjs', fn: 'src/m/a.mjs#go',
    fnOfWhole: 'src/m/b.mjs#go' };
  const views = snapshot(commit);
  views.modules[0].flows = Object.entries(anchors).map(([view, anchor]) => ({ view, anchors: [anchor] }));
  await writeFile(file, JSON.stringify(views));
  ok('bot-a', ['todo', 'independence', 'witness', 'declare', '--plan', 'a', '--task', 'A',
    '--owns', 'src/m/a.mjs#go,src/m/b.mjs']);
  const shown = start('bot-a', 'A', { LATTICE_DIAGRAM_SNAPSHOT: file }).diagram_context.modules[0].flows;
  assert.deepEqual(shown.map(({ view }) => view), ['inFile', 'whole', 'fn']);
});

test('diagrams compare hands the model and the checkout to the code graph', async () => {
  let out = '';
  let err = '';
  const call = (argv, compare) => runDiagramsCli({ argv, env: {}, compare,
    stdout: { write: (text) => { out += text; } }, stderr: { write: (text) => { err += text; } } });
  const argv = ['diagrams', 'compare', '--model', 'model.json', '--path', '.', '--json'];
  assert.equal(await call(argv, async (input) => ({ ...input, findings: [{}] })), 0);
  assert.deepEqual(JSON.parse(out), { modelPath: path.resolve('model.json'), checkout: path.resolve('.'), findings: [{}] });
  assert.equal(await call(argv, async () => { throw Object.assign(new Error('bad'), { code: 'DIAGRAM_MODEL_INVALID' }); }), 2);
  assert.equal(await call(['diagrams', 'compare', '--model', 'm']), 2);
  assert.match(err, /DIAGRAM_MODEL_INVALID[\s\S]*diagrams compare --model/u);
});
