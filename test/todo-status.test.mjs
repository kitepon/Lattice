import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import {
  mkdir, mkdtemp, readFile, readdir, rm,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { todoSelfDigest } from '../src/todo-contracts.mjs';
import {
  TODO_STATUS_CAPTURE_LIMIT,
  TODO_STATUS_DISPATCH_ONLY,
  TODO_STATUS_FINDING_LIMIT,
  TODO_STATUS_LABEL_LIMIT,
  TODO_STATUS_LIST_LIMIT,
  TODO_STATUS_REASON_LIMIT,
  TodoStatusProjectionError,
  isTodoStatusBoundedText,
  projectTodoStatus,
  validateTodoStatusResult,
} from '../src/todo-status.mjs';
import {
  createTodoStoreWriter,
  initializeTodoStore,
} from '../src/todo-store.mjs';
import { appendTodoEvent } from './helpers/todo-authoring-store.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(REPO_ROOT, 'bin', 'lattice.mjs');
const ACTOR = Object.freeze({ host: 'host-1', session: 'session-1', agent: 'agent-1' });
const NOW = '2026-07-18T00:00:00.000Z';

function task(taskId, title = taskId) {
  return { task_id: taskId, title, lane: 'main', narrative_ref: null, compile_binding: null };
}

function ref(taskId, planKey = 'main', projectId = 'project-1') {
  return { project_id: projectId, plan_key: planKey, task_id: taskId };
}

async function workspace(context) {
  const root = await mkdtemp(path.join(tmpdir(), 'lattice-todo-status-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  assert.equal(spawnSync('git', ['init', '--quiet'], { cwd: root }).status, 0);
  await initializeTodoStore({
    repoRoot: root,
    writer: createTodoStoreWriter({ caller: 'g4-migration' }),
    projectId: 'project-1',
    repositories: [{ repo_id: 'self', path: '.' }],
    plans: [{
      plan: {
        schema: 'lattice.todo_plan.v1', project_id: 'project-1', plan_key: 'main', plan_version: 'v1',
        predecessor_plan_digest: null,
        tasks: [
          task('A', 'Active work'), task('B', 'Blocked work'), task('C', 'Ready work'),
          task('D', 'Waiting work'), task('E', 'Completed prerequisite'),
        ],
        hard_dependencies: [
          { from: ref('A'), to: ref('D') },
          { from: ref('E'), to: ref('C') },
        ],
        joins: [],
      },
      genesis: { actor: ACTOR, recorded_at: NOW },
    }],
    now: NOW,
  });
  const writer = createTodoStoreWriter({ caller: 'g5-authoring' });
  const append = (taskId, kind, recordedAt, payload) => appendTodoEvent({
    repoRoot: root, writer, planKey: 'main', now: recordedAt,
    event: { task_id: taskId, kind, actor: ACTOR, recorded_at: recordedAt, payload },
  });
  await append('A', 'start', '2026-07-18T00:01:00.000Z', { override_reason: null });
  await append('B', 'start', '2026-07-18T00:02:00.000Z', { override_reason: null });
  await append('B', 'block', '2026-07-18T00:03:00.000Z', { reason: 'Waiting for owner approval' });
  await append('E', 'start', '2026-07-18T00:04:00.000Z', { override_reason: null });
  const evidenceBytes = Buffer.from('status fixture evidence\n');
  const object = spawnSync('git', ['hash-object', '-w', '--stdin'], {
    cwd: root, input: evidenceBytes, encoding: 'utf8',
  });
  assert.equal(object.status, 0, object.stderr);
  await append('E', 'done', '2026-07-18T00:05:00.000Z', { evidence: {
    evidence_id: 'status-fixture', repo_id: 'self', path: 'evidence.txt',
    git_blob_oid: object.stdout.trim(),
    content_digest: createHash('sha256').update(evidenceBytes).digest('hex'),
    media_type: 'text/plain', anchor_digest: null,
  } });
  return root;
}

function runStatus(root, extraEnv = {}) {
  const env = { ...process.env, NO_COLOR: '1', ...extraEnv };
  delete env.FORCE_COLOR;
  const result = spawnSync(process.execPath, [CLI, 'todo', 'status'], {
    cwd: root, encoding: 'utf8', env,
  });
  assert.equal(result.error, undefined);
  return result;
}

async function storeDigest(root) {
  const entries = [];
  async function visit(directory, prefix = '') {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const refValue = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) await visit(path.join(directory, entry.name), refValue);
      else entries.push([refValue, await readFile(path.join(directory, entry.name))]);
    }
  }
  await visit(path.join(root, '.lattice', 'todo'));
  entries.sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
  const hash = createHash('sha256');
  for (const [refValue, bytes] of entries) hash.update(refValue).update('\0').update(bytes).update('\0');
  return hash.digest('hex');
}

function assertExactKeys(value, keys) {
  assert.deepEqual(Object.keys(value).sort(), [...keys].sort());
}

test('todo statusはactive/next-ready/blockedを混在投影しstore bytesを変えない', async (context) => {
  const root = await workspace(context);
  const before = await storeDigest(root);
  const execution = runStatus(root);
  assert.equal(execution.status, 0, execution.stderr);
  assert.equal(execution.stderr, '');
  assert.match(execution.stdout, /^\{.*\}\n$/u);
  assert.equal(await storeDigest(root), before);
  const result = JSON.parse(execution.stdout);
  assertExactKeys(result, [
    'schema', 'project_id', 'focus_plan_key', 'focus_goal_card_ids', 'focus_tree_card_ids', 'active_set', 'next_ready', 'dispatch_frontier',
    'blocked', 'connection_pending', 'audit_pending', 'structure_finalization_pending', 'plan_notes',
    'coordination', 'parallel_candidates', 'cross_plan_findings',
    'member_heads', 'truncated', 'result_digest',
  ]);
  assert.equal(result.schema, 'lattice.todo_status_result.v14');
  assert.deepEqual(result.truncated, []);
  // このstoreはまだ全taskがdoneではない(Phaseはactive)ので監査前は無い。
  assert.deepEqual(result.audit_pending, []);
  assert.deepEqual(result.active_set, [{
    plan_key: 'main', task_id: 'A', label: 'Active work', started_session: 'session-1', unmet_dependencies: [], connections: [],
  }]);
  assert.deepEqual(result.next_ready, [{ plan_key: 'main', task_id: 'C', label: 'Ready work', done_condition: null,
    severity_rank: 2, goal_created_at: NOW, tree_rank: 1, tree_severity_rank: 2, tree_goal_created_at: NOW }]);
  assert.equal(result.focus_plan_key, 'main');
  assert.deepEqual(result.dispatch_frontier, {
    schema: 'lattice.todo_dispatch_frontier.v1',
    selection_source: 'next_ready',
    policy: 'all_ready_parallel_by_default',
    recommended_parallelism: 1,
    subset_requires_reason: false,
    parallel_start_flag: '--parallel-frontier',
    frontier_digest: result.dispatch_frontier.frontier_digest,
  });
  assert.match(result.dispatch_frontier.frontier_digest, /^[0-9a-f]{64}$/u);
  assert.deepEqual(result.blocked, [{
    plan_key: 'main', task_id: 'B', reason: 'Waiting for owner approval',
  }]);
  assert.equal(result.member_heads.length, 1);
  assertExactKeys(result.member_heads[0], [
    'plan_key', 'plan_version', 'through_sequence', 'journal_head_digest',
    'reconciliation_state', 'revision_digest', 'reconciliation_digest',
  ]);
  assert.equal(result.member_heads[0].plan_key, 'main');
  assert.equal(result.member_heads[0].plan_version, 'v1');
  assert.equal(result.member_heads[0].through_sequence, 5);
  assert.equal(result.member_heads[0].reconciliation_state, 'registered_unreconciled');
  assert.equal(result.member_heads[0].revision_digest, null);
  assert.match(result.member_heads[0].journal_head_digest, /^[0-9a-f]{64}$/u);
  assert.match(result.member_heads[0].reconciliation_digest, /^[0-9a-f]{64}$/u);
  assert.equal(result.result_digest, todoSelfDigest(result, 'result_digest'));
  assert.equal(validateTodoStatusResult(result), true);
});

test('依存未達のin-progressはactiveのまま未完predecessorを明示する', async (context) => {
  const root = await workspace(context);
  await appendTodoEvent({
    repoRoot: root,
    writer: createTodoStoreWriter({ caller: 'g5-authoring' }),
    planKey: 'main',
    now: '2026-07-18T00:06:00.000Z',
    event: {
      task_id: 'D', kind: 'start', actor: ACTOR, recorded_at: '2026-07-18T00:06:00.000Z',
      payload: { override_reason: 'Dependency state imported from existing work' },
    },
  });

  const execution = runStatus(root);
  assert.equal(execution.status, 0, execution.stderr);
  const result = JSON.parse(execution.stdout);
  assert.deepEqual(result.active_set, [
    { plan_key: 'main', task_id: 'A', label: 'Active work', started_session: 'session-1', unmet_dependencies: [], connections: [] },
    {
      plan_key: 'main', task_id: 'D', label: 'Waiting work', started_session: 'session-1',
      unmet_dependencies: [{ plan_key: 'main', task_id: 'A' }], connections: [],
    },
  ]);
  assert.equal(result.result_digest, todoSelfDigest(result, 'result_digest'));
  assert.equal(validateTodoStatusResult(result), true);
});

test('空store projectionは全list空の固定digest resultを返す', () => {
  const result = projectTodoStatus({
    schema: 'lattice.todo_store_read.v1', project_id: 'empty-project', members: [],
  }, { parallelCandidates: [], planNotes: [] });
  assert.deepEqual(result.active_set, []);
  assert.deepEqual(result.next_ready, []);
  assert.equal(result.dispatch_frontier.recommended_parallelism, 0);
  assert.equal(result.dispatch_frontier.subset_requires_reason, false);
  assert.deepEqual(result.blocked, []);
  assert.deepEqual(result.member_heads, []);
  assert.equal(result.result_digest, todoSelfDigest(result, 'result_digest'));
  assert.equal(validateTodoStatusResult(result), true);
});

test('計画の無いstoreは計画0件と作り方を返し、bytesを変えない', async (context) => {
  const root = await mkdtemp(path.join(tmpdir(), 'lattice-todo-status-empty-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  assert.equal(spawnSync('git', ['init', '--quiet'], { cwd: root }).status, 0);
  for (const layout of ['absent', 'empty directory']) {
    if (layout === 'empty directory') await mkdir(path.join(root, '.lattice', 'todo'), { recursive: true });
    const before = layout === 'absent' ? null : await storeDigest(root);
    const execution = runStatus(root);
    assert.equal(execution.status, 0, layout);
    assert.equal(execution.stderr, '', layout);
    const result = JSON.parse(execution.stdout);
    assert.equal(result.schema, 'lattice.todo_status_uninitialized.v1');
    assert.equal(result.plan_count, 0);
    assert.deepEqual(result.next_actions,
      ['lattice plan create --template --json', 'lattice plan create --input <file>']);
    assert.equal(result.result_digest, todoSelfDigest(result, 'result_digest'));
    if (before === null) assert.equal(existsSync(path.join(root, '.lattice')), false);
    else assert.equal(await storeDigest(root), before, layout);
  }
});

test('gitの外では次の手としてgit initを示す', async (context) => {
  const root = await mkdtemp(path.join(tmpdir(), 'lattice-todo-status-nogit-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const execution = runStatus(root, { GIT_CEILING_DIRECTORIES: path.dirname(root) });
  assert.equal(execution.status, 1);
  const error = JSON.parse(execution.stderr);
  assert.equal(error.code, 'REPO_UNRESOLVED');
  assert.match(error.detail.next_action, /git init/u);
});

function syntheticReadModel(activeCount) {
  const members = [];
  for (let offset = 0; offset < activeCount; offset += 500) {
    const memberIndex = members.length;
    const planKey = `p${String(memberIndex).padStart(3, '0')}`;
    const count = Math.min(500, activeCount - offset);
    const tasks = Array.from({ length: count }, (_, index) => task(`t${String(index).padStart(3, '0')}`, 'x'));
    members.push({
      descriptor: { plan_key: planKey },
      phases: [], // Canonical projected view; synthetic fixtures need no snapshot cache.
      plan: {
        project_id: 'scale-project', plan_key: planKey, plan_version: 'v1',
        plan_digest: 'c'.repeat(64), tasks,
        hard_dependencies: [], joins: [],
      },
      tasks: tasks.map(({ task_id: taskId }) => ({
        task_id: taskId, status: 'in-progress', blocked_reason: null,
      })),
      journal: { events: [{ schema: 'lattice.todo_event.v1', sequence: 0,
        event_digest: 'a'.repeat(64) }] },
    });
  }
  return { schema: 'lattice.todo_store_read.v1', project_id: 'scale-project', members };
}

function syntheticStatusResult(activeCount) {
  const result = {
    schema: 'lattice.todo_status_result.v14',
    project_id: 'scale-project',
    focus_plan_key: 'main',
    focus_goal_card_ids: [],
    focus_tree_card_ids: [],
    active_set: Array.from({ length: activeCount }, (_, index) => ({
      plan_key: 'main', task_id: `t${String(index).padStart(4, '0')}`, label: 'x', started_session: null, unmet_dependencies: [], connections: [],
    })),
    next_ready: [],
    dispatch_frontier: {
      schema: 'lattice.todo_dispatch_frontier.v1', selection_source: 'next_ready',
      policy: 'all_ready_parallel_by_default', recommended_parallelism: 0,
      subset_requires_reason: false, parallel_start_flag: '--parallel-frontier',
      frontier_digest: todoSelfDigest({
        schema: 'lattice.todo_dispatch_frontier.v1', project_id: 'scale-project', tasks: [],
        frontier_digest: '',
      }, 'frontier_digest'),
    },
    blocked: [],
    connection_pending: [],
    audit_pending: [],
    structure_finalization_pending: [],
    plan_notes: [],
    coordination: [],
    parallel_candidates: [],
    cross_plan_findings: { total: 0, entries: [] },
    member_heads: [],
    truncated: [],
    result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

test('list上限2000とconsumer capture上限64 KiBは、出力呼び出しでだけ切り詰めて記録し、検証器とdispatch専用は件数で拒否しない', () => {
  // 件数の拒否は無い（増え続けるlistで status が永久に落ちない）。
  assert.equal(validateTodoStatusResult(syntheticStatusResult(TODO_STATUS_LIST_LIMIT)), true);
  assert.equal(validateTodoStatusResult(syntheticStatusResult(TODO_STATUS_LIST_LIMIT + 1)), true);

  // dispatch専用（出力しない呼び出し）は切らず、2001件でも拒否しない。
  const beyond = projectTodoStatus(syntheticReadModel(TODO_STATUS_LIST_LIMIT + 1), TODO_STATUS_DISPATCH_ONLY);
  assert.equal(beyond.active_set.length, TODO_STATUS_LIST_LIMIT + 1);
  assert.deepEqual(beyond.truncated, []);
  const uncut = projectTodoStatus(syntheticReadModel(TODO_STATUS_LIST_LIMIT), TODO_STATUS_DISPATCH_ONLY);
  assert.equal(uncut.active_set.length, TODO_STATUS_LIST_LIMIT);
  assert.deepEqual(uncut.truncated, []);
  assert.ok(Buffer.byteLength(`${JSON.stringify(uncut)}\n`) > TODO_STATUS_CAPTURE_LIMIT, 'dispatch専用にはbyte上限が無い');

  // u03 A77: 出力呼び出しは拒否せず、切った分をtruncatedに残す。
  const listCut = projectTodoStatus(syntheticReadModel(TODO_STATUS_LIST_LIMIT + 1), { parallelCandidates: [], planNotes: [] });
  const listEntry = listCut.truncated.find(({ list }) => list === 'active_set');
  assert.equal(listEntry.total, 2_001);
  assert.equal(listEntry.shown, listCut.active_set.length);
  assert.ok(listEntry.shown < 2_000);
  assert.ok(Buffer.byteLength(`${JSON.stringify(listCut)}\n`) <= TODO_STATUS_CAPTURE_LIMIT);
  assert.equal(validateTodoStatusResult(listCut), true);

  // 上限内のlistでもbyte上限を超えるなら最長のlistを半分にして収める。
  const model = syntheticReadModel(TODO_STATUS_LIST_LIMIT);
  const openPlans = new Map(model.members.map(({ plan }) => [plan.plan_key, {
    plan_key: plan.plan_key, open_count: 0, startable_ids: [], in_progress_ids: [],
  }]));
  const byteCut = projectTodoStatus(model, { parallelCandidates: [], planNotes: [] }, openPlans);
  for (const member of model.members) {
    const row = openPlans.get(member.plan.plan_key);
    assert.equal(row.open_count, member.tasks.length);
    assert.deepEqual(row.in_progress_ids, member.tasks.map(task => task.task_id));
  }
  assert.ok(Buffer.byteLength(`${JSON.stringify(byteCut)}\n`) <= TODO_STATUS_CAPTURE_LIMIT);
  assert.deepEqual(byteCut.truncated, [{
    list: 'active_set', total: TODO_STATUS_LIST_LIMIT, shown: byteCut.active_set.length,
  }]);
  assert.ok(byteCut.active_set.length < TODO_STATUS_LIST_LIMIT);
  assert.equal(validateTodoStatusResult(byteCut), true);

  const capturable = projectTodoStatus(syntheticReadModel(500), { parallelCandidates: [], planNotes: [] });
  assert.ok(Buffer.byteLength(`${JSON.stringify(capturable)}\n`) <= TODO_STATUS_CAPTURE_LIMIT);
  assert.deepEqual(capturable.truncated, []);
});

test('consumer境界はPython同様code point数・control拒否・safe integerを使う', () => {
  assert.equal(isTodoStatusBoundedText('😀'.repeat(TODO_STATUS_LABEL_LIMIT), TODO_STATUS_LABEL_LIMIT), true);
  assert.equal(isTodoStatusBoundedText('😀'.repeat(TODO_STATUS_LABEL_LIMIT + 1), TODO_STATUS_LABEL_LIMIT), false);
  assert.equal(isTodoStatusBoundedText('x'.repeat(TODO_STATUS_REASON_LIMIT), TODO_STATUS_REASON_LIMIT), true);
  assert.equal(isTodoStatusBoundedText('line\nbreak', TODO_STATUS_REASON_LIMIT), false);
  assert.equal(isTodoStatusBoundedText('\x7f', TODO_STATUS_REASON_LIMIT), false);

  const maximumSequence = projectTodoStatus({
    schema: 'lattice.todo_store_read.v1', project_id: 'sequence-project',
    members: [{
      descriptor: { plan_key: 'main' },
      plan: { project_id: 'sequence-project', plan_key: 'main', plan_version: 'v1',
        plan_digest: 'c'.repeat(64), tasks: [], hard_dependencies: [], joins: [] },
      tasks: [], journal: { events: [{ schema: 'lattice.todo_event.v1',
        sequence: Number.MAX_SAFE_INTEGER, event_digest: 'b'.repeat(64) }] },
    }],
  }, { parallelCandidates: [], planNotes: [] });
  assert.equal(maximumSequence.member_heads[0].through_sequence, 9_007_199_254_740_991);
  assert.equal(validateTodoStatusResult(maximumSequence), true);
  const invalid = structuredClone(maximumSequence);
  invalid.member_heads[0].through_sequence = Number.MAX_SAFE_INTEGER + 1;
  assert.equal(validateTodoStatusResult(invalid), false);
  invalid.member_heads[0].through_sequence = 0;
  invalid.extra = true;
  invalid.result_digest = todoSelfDigest(invalid, 'result_digest');
  assert.equal(validateTodoStatusResult(invalid), false);
});

test('v8 cross_plan_findings: Store findings pass through, the body is cut at the limit, total stays exact', () => {
  const finding = (index) => ({
    owner_plan_key: 'p000', event_digest: index % 2 === 0 ? null : 'd'.repeat(64),
    side: index % 3 === 0 ? 'from' : 'to', reason: index % 2 === 0 ? 'endpoint_missing' : 'binding_stale',
    ref: index % 5 === 0
      ? { project_id: 'other', plan_key: 'up', phase_id: `ph${index}`, expected_topology_digest: 'e'.repeat(64) }
      : { project_id: 'other', plan_key: 'up', task_id: `t${index}`, expected_topology_digest: 'e'.repeat(64) },
  });
  const readModel = syntheticReadModel(1);
  readModel.cross_plan_findings = Array.from({ length: 40 }, (_, index) => finding(index * 3));
  const result = projectTodoStatus(readModel, { planNotes: [], parallelCandidates: [] });
  assert.equal(result.cross_plan_findings.total, 40);
  assert.equal(result.cross_plan_findings.entries.length, TODO_STATUS_FINDING_LIMIT);
  assert.deepEqual(result.cross_plan_findings.entries[0], readModel.cross_plan_findings[0]);
  assert.equal(validateTodoStatusResult(result), true);
  const broken = structuredClone(result);
  broken.cross_plan_findings.entries[1].ref.phase_id = 'ph';
  broken.result_digest = todoSelfDigest({ ...broken, result_digest: '' }, 'result_digest');
  assert.equal(validateTodoStatusResult(broken), false);
});

test('F7 cross_plan_findings: the same (ref, reason) recorded per member head is reported once; total counts the distinct findings', () => {
  const finding = (taskId, reason, side) => ({ owner_plan_key: 'p000', event_digest: null, side, reason,
    ref: { project_id: 'other', plan_key: 'up', task_id: taskId, expected_topology_digest: 'e'.repeat(64) } });
  const readModel = syntheticReadModel(1);
  readModel.cross_plan_findings = [finding('t1', 'endpoint_missing', 'from'), finding('t1', 'endpoint_missing', 'to'),
    finding('t1', 'endpoint_missing', 'from'), finding('t1', 'binding_stale', 'from'), finding('t2', 'endpoint_missing', 'from')];
  const result = projectTodoStatus(readModel, { planNotes: [], parallelCandidates: [] });
  assert.equal(result.cross_plan_findings.total, 3);
  assert.deepEqual(result.cross_plan_findings.entries, [readModel.cross_plan_findings[0], readModel.cross_plan_findings[3], readModel.cross_plan_findings[4]]);
  assert.equal(validateTodoStatusResult(result), true);
});
