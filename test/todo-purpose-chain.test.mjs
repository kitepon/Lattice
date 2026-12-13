import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { PURPOSE_CHAIN_PATH_LIMIT, derivePurposeChain, explainPurpose } from '../src/todo-purpose-chain.mjs';

// ADR 0208 / dfd-purpose-chain.md: the purpose authoring gate and the purpose_chain projection.
const BIN = path.resolve(import.meta.dirname, '../bin/lattice.mjs');

async function repo(context) {
  const root = await mkdtemp(path.join(tmpdir(), 'lattice-purpose-chain-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '--quiet'], { cwd: root });
  return root;
}
function run(root, args) {
  const out = spawnSync(process.execPath, [BIN, ...args], { cwd: root, encoding: 'utf8', env: {
    ...process.env, LATTICE_DASHBOARD_AUTOSTART: '0', LATTICE_RUNTIME_ERROR_REPORTING: '0', NO_COLOR: '1' } });
  return { status: out.status, out: out.stdout.trim() === '' ? null : JSON.parse(out.stdout),
    err: out.stderr.trim().startsWith('{') ? JSON.parse(out.stderr.trim().split('\n').pop()) : out.stderr };
}
const ok = (root, args) => { const r = run(root, args); assert.equal(r.status, 0, JSON.stringify(r.err)); return r.out; };
const task = (id, purpose, extra = {}) => ({ task_id: id, purpose, title: `Do ${id}`, kind: 'task', phase_id: 'p', design_memo: `${id}を作る。`, lane: 'main', ...extra });
const edge = (from, to) => ({ from: { task_id: from }, to: { task_id: to } });
async function input(root, name, value) {
  await writeFile(path.join(root, name), JSON.stringify({ phases: [{ phase_id: 'p', title: 'phase' }], ...value }));
  return name;
}
const chain3 = (extra = {}) => ({ schema: 'lattice.plan_create_input.v7', plan_key: 'p',
  tasks: [task('a', '設計が確定し実装に入れる'), task('b', '実装が揃い検証に出せる'), task('c', '利用者が結果を受け取れる')],
  hard_dependencies: [edge('a', 'b'), edge('b', 'c')], ...extra });

test('explainPurpose: empty, placeholder and restatement are refused; a stated outcome passes', () => {
  const base = { title: 'Add retry', design_memo: 'retry wrapper' };
  assert.equal(explainPurpose({ ...base, purpose: '利用者が再試行なしで送信できる' }), null);
  for (const purpose of [undefined, null, '', '  ']) assert.equal(explainPurpose({ ...base, purpose }).code, 'PURPOSE_REQUIRED');
  for (const purpose of ['NO_PLAN', '<purpose>']) assert.equal(explainPurpose({ ...base, purpose }).reason, 'purpose_placeholder_refused');
  for (const purpose of ['Add retry', 'to add retry', 'Retry wrapper is implemented', 'Add retryするため', 'retry wrapperを実施するため']) {
    assert.equal(explainPurpose({ ...base, purpose }).reason, 'purpose_restates_work', purpose);
  }
});

test('derivePurposeChain: a linear route, a branch with additional_paths, and the path cap', () => {
  const plan = { tasks: ['a', 'b', 'c', 'd'].map((id) => ({ task_id: id, purpose: `purpose ${id}`, title: id })),
    hard_dependencies: [edge('a', 'b'), edge('a', 'c'), edge('b', 'd'), edge('c', 'd')], joins: [] };
  const chain = derivePurposeChain(plan, 'a');
  assert.deepEqual(chain.path.map(({ task_id: id }) => id), ['a', 'b', 'd']);
  assert.equal(chain.line, '[a] purpose a → [b] purpose b → [d] purpose d');
  assert.deepEqual(chain.additional_paths.map(({ path: p }) => p.map(({ task_id: id }) => id)), [['a', 'c', 'd']]);
  assert.equal(derivePurposeChain(plan, 'd').additional_paths, undefined);
  const fan = { tasks: [{ task_id: 's', purpose: 's', title: 's' }, { task_id: 'z', purpose: 'z', title: 'z' }],
    hard_dependencies: [], joins: [] };
  for (let i = 0; i < PURPOSE_CHAIN_PATH_LIMIT + 3; i += 1) {
    const id = `m${String(i).padStart(2, '0')}`;
    fan.tasks.push({ task_id: id, purpose: id, title: id });
    fan.hard_dependencies.push(edge('s', id), edge(id, 'z'));
  }
  const capped = derivePurposeChain(fan, 's');
  assert.equal(capped.additional_paths.length, PURPOSE_CHAIN_PATH_LIMIT);
  assert.equal(capped.truncated, true);
  const legacy = derivePurposeChain({ tasks: [{ task_id: 'x', purpose: null, title: 'Old work' }], hard_dependencies: [], joins: [] }, 'x');
  assert.equal(legacy.line, '[x] Old work (purpose未記録)');
});

test('plan create v7: purpose first, refusals at the pointer, purpose_chains on create / show, purpose_chain on todo show and start', async (context) => {
  const root = await repo(context);
  const template = ok(root, ['plan', 'create', '--template', '--json']);
  assert.equal(template.schema, 'lattice.plan_create_input.v7');
  assert.deepEqual(Object.keys(template.tasks[0]).slice(0, 2), ['task_id', 'purpose']);
  const bad = chain3();
  bad.tasks[1].purpose = '';
  let refused = run(root, ['plan', 'create', '--input', await input(root, 'bad.json', bad)]);
  assert.equal(refused.err.code, 'PURPOSE_REQUIRED');
  assert.equal(refused.err.detail.pointer, '/tasks/1/purpose');
  bad.tasks[1].purpose = 'NO_PLAN';
  refused = run(root, ['plan', 'create', '--input', await input(root, 'bad.json', bad)]);
  assert.equal(refused.err.detail.reason, 'purpose_placeholder_refused');
  bad.tasks[1].purpose = 'Do bするため';
  refused = run(root, ['plan', 'create', '--input', await input(root, 'bad.json', bad)]);
  assert.equal(refused.err.detail.reason, 'purpose_restates_work');
  const created = ok(root, ['plan', 'create', '--input', await input(root, 'plan.json', chain3())]);
  assert.match(JSON.stringify(created.purpose_chains), /\[a\] 設計が確定し実装に入れる → \[b\] 実装が揃い検証に出せる → \[c\] 利用者が結果を受け取れる/u);
  const shown = ok(root, ['plan', 'show', 'p']);
  assert.equal(shown.plan_schema, 'lattice.todo_plan.v10');
  assert.equal(shown.tasks.find(({ task_id: id }) => id === 'b').purpose, '実装が揃い検証に出せる');
  const detail = ok(root, ['todo', 'show', '--plan', 'p', '--task', 'b']);
  assert.equal(detail.purpose_chain.line, '[b] 実装が揃い検証に出せる → [c] 利用者が結果を受け取れる');
  const started = ok(root, ['todo', 'start', '--plan', 'p', '--task', 'a']);
  assert.equal(started.purpose, '設計が確定し実装に入れる');
  assert.equal(started.purpose_chain.path.length, 3);
});

test('a legacy plan is upgraded by a v7 revision: untouched tasks keep null, new or edited tasks need a purpose, no downgrade', async (context) => {
  const root = await repo(context);
  const legacy = { schema: 'lattice.plan_create_input.v5', plan_key: 'p',
    tasks: ['a', 'b'].map((id) => { const { purpose, ...rest } = task(id, 'x'); return rest; }), hard_dependencies: [edge('a', 'b')] };
  ok(root, ['plan', 'create', '--input', await input(root, 'legacy.json', legacy)]);
  assert.equal(ok(root, ['plan', 'show', 'p']).plan_schema, 'lattice.todo_plan.v8');
  const shown = ok(root, ['plan', 'show', 'p']);
  const carried = shown.tasks.map(({ task_id: id, title, lane, phase_id, design_memo }) =>
    ({ task_id: id, purpose: null, title, lane, phase_id, kind: 'task', design_memo }));
  const revise = () => run(root, ['plan', 'revise', '--input', path.join(root, 'rev.json'), '--json']);
  const write = (tasks, schema) => input(root, 'rev.json', { schema, plan_key: 'p', tasks, hard_dependencies: [edge('a', 'b')] });
  await write([...carried, task('c', '')], 'lattice.plan_create_input.v7');
  assert.equal(revise().err.code, 'PURPOSE_REQUIRED');
  await write([...carried, task('c', '利用者が結果を受け取れる')], 'lattice.plan_create_input.v7');
  const upgraded = revise();
  assert.equal(upgraded.status, 0, JSON.stringify(upgraded.err));
  const after = ok(root, ['plan', 'show', 'p']);
  assert.equal(after.plan_schema, 'lattice.todo_plan.v10');
  assert.equal(after.tasks.find(({ task_id: id }) => id === 'a').purpose, null);
  assert.equal(after.tasks.find(({ task_id: id }) => id === 'c').purpose, '利用者が結果を受け取れる');
  await write(after.tasks.map(({ task_id: id, title, lane, phase_id, design_memo }) => ({ task_id: id, title, lane, phase_id, kind: 'task', design_memo })), 'lattice.plan_create_input.v5');
  const downgrade = revise();
  assert.equal(downgrade.err.detail.reason, 'purpose_schema_downgrade');
});

test('plan backchain --draft needs a purpose on each new task and reports purpose_chains', async (context) => {
  const root = await repo(context);
  const goal = { purpose: '利用者が結果を受け取る。', outcome: '結果が届く。', acceptance: '届いたことを観測できる。' };
  const result = (name) => ({ capability: `${name}の結果`, acceptance: `${name}を確認できる` });
  const t = (id, purpose) => ({ task_id: id, ...(purpose === undefined ? {} : { purpose }), title: id, kind: 'task', design_memo: `${id}を作る。`, phase_id: 'p', lane: 'main' });
  const draft = (purpose) => ({ schema: 'lattice.plan_draft.v1', plan_key: 'dp', phases: [{ phase_id: 'p', title: 'p' }], goal,
    final: { task: t('goal', '利用者が結果を受け取れる'), result: result('goal') },
    steps: [{ before: 'goal', task: t('mid', purpose), result: result('mid') }] });
  await writeFile(path.join(root, 'd.json'), JSON.stringify({ ...draft(undefined) }));
  assert.equal(run(root, ['plan', 'backchain', '--draft', 'd.json']).err.detail.reason, 'draft_keys_invalid');
  await writeFile(path.join(root, 'd.json'), JSON.stringify(draft('')));
  assert.equal(run(root, ['plan', 'backchain', '--draft', 'd.json']).err.code, 'PURPOSE_REQUIRED');
  await writeFile(path.join(root, 'd.json'), JSON.stringify(draft('結果の元になる部品が揃う')));
  const dry = ok(root, ['plan', 'backchain', '--draft', 'd.json', '--dry-run']);
  assert.match(JSON.stringify(dry.purpose_chains), /\[mid\] 結果の元になる部品が揃う → \[goal\] 利用者が結果を受け取れる/u);
  const published = ok(root, ['plan', 'backchain', '--draft', 'd.json']);
  assert.match(JSON.stringify(published.purpose_chains), /\[mid\]/u);
});
