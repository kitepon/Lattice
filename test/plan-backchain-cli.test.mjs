import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { todoSelfDigest } from '../src/todo-contracts.mjs';

const BIN = path.resolve(import.meta.dirname, '../bin/lattice.mjs');
const ACTOR = { host: 'fixture', session: 'fixture', agent: 'fixture' };

async function repo(context) {
  const root = await mkdtemp(path.join(tmpdir(), 'lattice-backchain-cli-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '--quiet'], { cwd: root });
  execFileSync('git', ['config', 'user.name', 'Fixture'], { cwd: root });
  execFileSync('git', ['config', 'user.email', 'fixture@example.invalid'], { cwd: root });
  await writeFile(path.join(root, 'plan.md'), '# 計画\n- 検索画面\n');
  execFileSync('git', ['add', 'plan.md'], { cwd: root });
  execFileSync('git', ['commit', '--quiet', '-m', 'fixture'], { cwd: root });
  return root;
}

function run(root, args) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd: root, encoding: 'utf8', env: {
      ...process.env, LATTICE_DASHBOARD_AUTOSTART: '0',
      LATTICE_RUNTIME_ERROR_REPORTING: '0', NO_COLOR: '1',
    },
  });
}

const ref = (planKey, taskId) => ({ project_id: 'example', plan_key: planKey, task_id: taskId });

function createInput() {
  return {
    schema: 'lattice.plan_create_input.v4', project_id: 'example', plan_key: 'search',
    plan_version: 'v1', actor: ACTOR, recorded_at: new Date().toISOString(),
    tasks: [
      { task_id: 'index', title: '索引', lane: 'implementation', kind: 'task', design_memo: '索引を作る。',
        narrative_ref: null, narrative_anchor: null, compile_binding: null,
        parent_task_id: null, phase_id: 'delivery' },
      { task_id: 'search', title: '検索', lane: 'implementation', kind: 'task', design_memo: '検索を作る。',
        narrative_ref: null, narrative_anchor: null, compile_binding: null,
        parent_task_id: null, phase_id: 'delivery' },
    ],
    phases: [{ phase_id: 'delivery', title: '利用可能にする', gate_policy: 'heavy',
      predecessor_phase_ids: [], required_evidence_slots: ['proof'] }],
    hard_dependencies: [{ from: ref('search', 'index'), to: ref('search', 'search') }],
    joins: [], phase_accept_dependencies: [],
  };
}

function chain(planKey = 'search', authoringRef = 'plan.json', taskIds = ['index', 'search']) {
  const multi = taskIds.length === 2;
  return {
    schema: 'lattice.plan_backchain.v1', authoring_ref: authoringRef,
    project_id: 'example', plan_key: planKey, plan_version: 'v1',
    goal: {
      purpose: '利用者が必要な文書を見つける。', outcome: '検索結果から文書へ到達する。',
      acceptance: '利用者が検索語から対象文書へ移動できる。',
      required_feature_ids: [multi ? 'results' : 'archive'],
    },
    features: multi ? [
      { feature_id: 'index', capability: '文書を索引に登録する', acceptance: '検索対象へ入る',
        requires_feature_ids: [], provider: { kind: 'task', task_id: 'index' } },
      { feature_id: 'results', capability: '結果を表示する', acceptance: '一覧から文書を開ける',
        requires_feature_ids: ['index'], provider: { kind: 'task', task_id: 'search' } },
    ] : [{
      feature_id: 'archive', capability: '結果を保管する', acceptance: '保管した結果を読める',
      requires_feature_ids: [], provider: { kind: 'task', task_id: taskIds[0] },
    }],
    tasks: multi ? [
      { task_id: 'index', requires_feature_ids: [], provides_feature_ids: ['index'] },
      { task_id: 'search', requires_feature_ids: ['index'], provides_feature_ids: ['results'] },
    ] : [{ task_id: taskIds[0], requires_feature_ids: [], provides_feature_ids: ['archive'] }],
  };
}

test('逆算した初回工程を一回で作り、担当者へ目的・必要機能・後続用途を渡す', async (context) => {
  const root = await repo(context);
  await writeFile(path.join(root, 'plan.json'), `${JSON.stringify(createInput(), null, 2)}\n`);
  await writeFile(path.join(root, 'chain.json'), `${JSON.stringify(chain(), null, 2)}\n`);
  const schema = run(root, ['plan', 'backchain', '--schema', '--json']);
  assert.equal(schema.status, 0, schema.stderr);
  assert.equal(JSON.parse(schema.stdout).title, 'lattice.plan_backchain.v1');
  const preview = run(root, ['plan', 'backchain', '--input', 'chain.json', '--dry-run', '--json']);
  assert.equal(preview.status, 0, preview.stderr);
  assert.equal(JSON.parse(preview.stdout).valid, true);
  const created = run(root, ['plan', 'backchain', '--input', 'chain.json', '--json']);
  assert.equal(created.status, 0, created.stderr);
  const createdResult = JSON.parse(created.stdout);
  assert.equal(createdResult.authoring_result.schema, 'lattice.plan_create_result.v1');
  assert.equal(createdResult.result_digest, todoSelfDigest(createdResult, 'result_digest'));
  const binding = JSON.parse(await readFile(path.join(root,
    '.lattice/todo/plans/search/v1/backchain.json')));
  assert.equal(binding.schema, 'lattice.plan_backchain_binding.v1');
  const detail = run(root, ['todo', 'show', '--plan', 'search', '--task', 'index', '--json']);
  assert.equal(detail.status, 0, detail.stderr);
  const item = JSON.parse(detail.stdout);
  assert.equal(item.schema, 'lattice.todo_detail_result.v4');
  assert.equal(item.feature_context.goal.purpose, '利用者が必要な文書を見つける。');
  assert.deepEqual(item.feature_context.downstream_task_ids, ['search']);
  const started = run(root, ['todo', 'start', '--plan', 'search', '--task', 'index']);
  assert.equal(started.status, 0, started.stderr);
  const start = JSON.parse(started.stdout);
  assert.equal(start.schema, 'lattice.todo_mutation_result.v6');
  assert.equal(start.feature_context.provides[0].feature_id, 'index');
});

test('壊れたbackchain bindingでもstartは通り、feature_contextの無いv5結果と警告を返す（u03 A88）', async (context) => {
  for (const [label, corrupt] of [
    ['invalid_json', () => '{ not json'],
    ['digest不一致', (text) => text.replace(/"plan_digest":"[0-9a-f]{64}"/u, `"plan_digest":"${'0'.repeat(64)}"`)],
  ]) {
    const root = await repo(context);
    await writeFile(path.join(root, 'plan.json'), `${JSON.stringify(createInput(), null, 2)}\n`);
    await writeFile(path.join(root, 'chain.json'), `${JSON.stringify(chain(), null, 2)}\n`);
    const created = run(root, ['plan', 'backchain', '--input', 'chain.json', '--json']);
    assert.equal(created.status, 0, created.stderr);
    const bindingRef = path.join(root, '.lattice/todo/plans/search/v1/backchain.json');
    const original = await readFile(bindingRef, 'utf8');
    const broken = corrupt(original);
    assert.notEqual(broken, original, label);
    await writeFile(bindingRef, broken);

    const started = run(root, ['todo', 'start', '--plan', 'search', '--task', 'index']);
    assert.equal(started.status, 0, `${label}: ${started.stderr}`);
    assert.match(started.stderr, /LATTICE_START_BACKCHAIN_UNUSABLE/u, label);
    const start = JSON.parse(started.stdout);
    assert.equal(start.schema, 'lattice.todo_mutation_result.v5', label);
    assert.equal(start.kind, 'start');
    assert.equal(start.status, 'in-progress');
    assert.equal('feature_context' in start, false, label);
  }
});

test('後続の必要機能の工程依存が欠けても登録し、feature_chain_findingsで知らせる(u03p A85)', async (context) => {
  const root = await repo(context);
  const plan = createInput();
  plan.hard_dependencies = [];
  await writeFile(path.join(root, 'plan.json'), `${JSON.stringify(plan)}\n`);
  await writeFile(path.join(root, 'chain.json'), `${JSON.stringify(chain())}\n`);
  const dry = run(root, ['plan', 'backchain', '--input', 'chain.json', '--dry-run', '--json']);
  assert.equal(dry.status, 0, dry.stderr);
  assert.deepEqual(JSON.parse(dry.stdout).feature_chain_findings.map(({ reason }) => reason), ['dependency_missing']);
  const result = run(root, ['plan', 'backchain', '--input', 'chain.json', '--json']);
  assert.equal(result.status, 0, result.stderr);
  const created = JSON.parse(result.stdout);
  assert.deepEqual(created.feature_chain_findings.map(({ reason }) => reason), ['dependency_missing']);
  assert.equal(JSON.parse(run(root, ['status', '--json']).stdout).state !== 'uninitialized', true);
});

test('既存機能を申告する参照が実在しない時は作成前に理由を返す', async (context) => {
  const root = await repo(context);
  await writeFile(path.join(root, 'plan.json'), `${JSON.stringify(createInput())}\n`);
  const input = chain();
  input.features.push({ feature_id: 'format', capability: '既存形式を読む',
    acceptance: '対象形式を扱える', requires_feature_ids: [],
    provider: { kind: 'existing', evidence_ref: 'missing-format.md' } });
  input.features.find(({ feature_id: id }) => id === 'index').requires_feature_ids = ['format'];
  input.tasks.find(({ task_id: id }) => id === 'index').requires_feature_ids = ['format'];
  await writeFile(path.join(root, 'chain.json'), `${JSON.stringify(input)}\n`);
  const result = run(root, ['plan', 'backchain', '--input', 'chain.json', '--json']);
  assert.equal(result.status, 1);
  const failure = JSON.parse(result.stderr);
  assert.equal(failure.code, 'PLAN_BACKCHAIN_INVALID');
  assert.equal(failure.message, 'existing_feature_reference_missing');
});

test('repo内の既存機能を参照し、必要機能として担当者へ渡す', async (context) => {
  const root = await repo(context);
  await writeFile(path.join(root, 'format.md'), '# 既存の文書形式\n');
  await writeFile(path.join(root, 'plan.json'), `${JSON.stringify(createInput())}\n`);
  const input = chain();
  input.features.push({ feature_id: 'format', capability: '既存形式を読む',
    acceptance: '対象形式を扱える', requires_feature_ids: [],
    provider: { kind: 'existing', evidence_ref: 'format.md' } });
  input.features.find(({ feature_id: id }) => id === 'index').requires_feature_ids = ['format'];
  input.tasks.find(({ task_id: id }) => id === 'index').requires_feature_ids = ['format'];
  await writeFile(path.join(root, 'chain.json'), `${JSON.stringify(input)}\n`);
  const created = run(root, ['plan', 'backchain', '--input', 'chain.json', '--json']);
  assert.equal(created.status, 0, created.stderr);
  const detail = run(root, ['todo', 'show', '--plan', 'search', '--task', 'index', '--json']);
  assert.equal(detail.status, 0, detail.stderr);
  assert.equal(JSON.parse(detail.stdout).feature_context.requires[0].provider.evidence_ref, 'format.md');
});

test('既存storeへのplan追加も同じ逆算入口で行う', async (context) => {
  const root = await repo(context);
  const base = createInput();
  base.plan_key = 'base';
  base.tasks = base.tasks.slice(0, 1);
  base.hard_dependencies = [];
  await writeFile(path.join(root, 'base.json'), `${JSON.stringify(base)}\n`);
  assert.equal(run(root, ['plan', 'create', '--input', 'base.json']).status, 0);
  const archive = createInput();
  archive.plan_key = 'archive';
  archive.tasks = [{ ...archive.tasks[0], task_id: 'save', title: '保存' }];
  archive.hard_dependencies = [];
  await writeFile(path.join(root, 'archive.json'), `${JSON.stringify(archive)}\n`);
  await writeFile(path.join(root, 'chain.json'), `${JSON.stringify(chain('archive', 'archive.json', ['save']))}\n`);
  const created = run(root, ['plan', 'backchain', '--input', 'chain.json', '--json']);
  assert.equal(created.status, 0, created.stderr);
  assert.equal(JSON.parse(created.stdout).authoring_result.schema, 'lattice.plan_backchain_add_result.v1');
  const manifest = JSON.parse(await readFile(path.join(root, '.lattice/todo/manifest.json'), 'utf8'));
  const added = manifest.members.find(({ plan_key }) => plan_key === 'archive');
  const genesis = JSON.parse((await readFile(path.join(root, added.journal_ref), 'utf8')).trim());
  assert.equal(genesis.payload.historical_import, undefined);
  const detail = JSON.parse(run(root, ['todo', 'show', '--plan', 'archive', '--task', 'save', '--json']).stdout);
  assert.equal(detail.feature_context.provides[0].feature_id, 'archive');
});
