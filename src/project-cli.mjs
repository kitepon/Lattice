import { publication, planEffects, scoped } from './plan-operation.mjs';
import { withTodoExternalTasks } from './todo-external.mjs';
import { derivePurposeChainRoots, explainPurpose, liveInPlanEdges } from './todo-purpose-chain.mjs';
import { withTodoPriorityWaits } from './todo-notices.mjs';
import { gitSync } from './git-process.mjs';
import { constants as fsConstants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import path from 'node:path';

import {
  TODO_DESIGN_MEMO_PROMPT,
  TODO_TASK_KINDS,
  exactRecord,
  isTodoTaskKind,
  explainTodoDesignMemo,
  isTodoDesignMemo,
  isStrictTodoTimestamp,
  isTodoDigest,
  isTodoIdentifier,
  todoSelfDigest,
} from './todo-contracts.mjs';
import { isOpenTree } from './todo-store-view.mjs';
import { todoStoreForPlan } from './todo-archive-lookup.mjs';
import { projectTodoTrees } from './todo-trees.mjs';
import { buildTodoGraph, projectTodoStatus, todoStartedSession, todoStatusBlockedReason, todoStatusTaskDisplay } from './todo-status.mjs';
import { readTodoPlanNotesForStatus } from './todo-note-store.mjs';
import { projectIndependenceFrontier } from './todo-independence.mjs';
import { readTodoParallelCandidatesForStatus } from './todo-parallel-candidates.mjs';
import {
  readTodoStructureArtifactDiagnostics,
  readTodoStructureFinalizationsForStatus,
} from './todo-structure-store.mjs';
import { isTodoIndependenceLegacyMarker } from './todo-independence-contracts.mjs';
import { selectIndependenceGuidance } from './todo-independence-guidance.mjs';
import { ensureTodoDashboardActivity } from './todo-dashboard-registry.mjs';
import { seatIdentityFields } from './seat-identity.mjs';
import { reportProjectDashboardDelivery } from './dashboard-delivery.mjs';
import { resolveProjectIdentity } from './project-identity.mjs';
import {
  appendAuthoredTodoPlan,
  buildTodoPlan,
  createTodoStoreWriter,
  initializeAuthoredTodoStore,
  isUninitializedTodoStore,
  isPhaseTodoPlanSchema,
  isPhaselessTodoPlanSchema,
  readTodoIndependenceArtifact,
  readTodoStore,
  TodoStoreError,
} from './todo-store.mjs';
import {
  computeTodoDispatchShapeForPlan,
} from './todo-dispatch-shape.mjs';
import { splitTouches } from './todo-declaration.mjs';
import { withOwnCause } from './todo-cause.mjs';
import { readTodoRelationSummary } from './todo-relation-store.mjs';
import { readWaitAlerts } from './todo-wait-graph.mjs';
import { splitLabels } from './todo-split-labels.mjs';
import { completeCreateInput, dropDefaultTaskKinds, explainFlagCommand, readAuthoringJsonFile, resolveTodoActor } from './todo-authoring-input.mjs';
import { publicRefusalCode, withRefusalGuidance } from './cli-refusal-guidance.mjs';

const STORE_REF = '.lattice/todo';
const MANIFEST_REF = `${STORE_REF}/manifest.json`;
const STATUS_SCHEMA = 'lattice.project_status.v1';
const SESSION_CONTEXT_SCHEMA = 'lattice.session_context.v2';
/** HEADが読めない環境でも投影を組めるようにする。記録があるときは実HEADで置き換わる。 */
const PLACEHOLDER_SHA = '0'.repeat(40);
const CREATE_INPUT_SCHEMA = 'lattice.plan_create_input.v1';
const PHASE_CREATE_INPUT_SCHEMA = 'lattice.plan_create_input.v2';
const DECOUPLED_PHASE_CREATE_INPUT_SCHEMA = 'lattice.plan_create_input.v3';
const MEMO_PHASE_CREATE_INPUT_SCHEMA = 'lattice.plan_create_input.v4';
// v5 = v4 + 作成者が書く終了条件`done_condition`（u12）。planはv8になる。既定入力はa11でv5になった。
const DONE_CONDITION_CREATE_INPUT_SCHEMA = 'lattice.plan_create_input.v5';
// v6 = v5 + tasks[].touches (read by splitTouches, stored as v5). v7 = v6 + required task purpose (ADR 0208); plan v10.
const PURPOSE_CREATE_INPUT_SCHEMA = 'lattice.plan_create_input.v7';
const CURRENT_CREATE_INPUT_SCHEMA = PURPOSE_CREATE_INPUT_SCHEMA;
const CURRENT_CREATE_SCHEMA_COMMAND = 'lattice plan create --schema-version 7 --json';
/** Create inputs whose tasks carry design_memo and kind (v4+) / done_condition (v5+) / purpose (v7). */
const MEMO_CREATE_SCHEMAS = [MEMO_PHASE_CREATE_INPUT_SCHEMA, DONE_CONDITION_CREATE_INPUT_SCHEMA, PURPOSE_CREATE_INPUT_SCHEMA];
const DONE_CREATE_SCHEMAS = [DONE_CONDITION_CREATE_INPUT_SCHEMA, PURPOSE_CREATE_INPUT_SCHEMA];
const CREATE_RESULT_SCHEMA = 'lattice.plan_create_result.v1';

/** create入力schemaが作るplan schema。v4→v7、v5→v8。 */
function planSchemaForCreateInput(schema) {
  return schema === PURPOSE_CREATE_INPUT_SCHEMA ? 'lattice.todo_plan.v10'
    : schema === DONE_CONDITION_CREATE_INPUT_SCHEMA ? 'lattice.todo_plan.v8'
    : schema === MEMO_PHASE_CREATE_INPUT_SCHEMA ? 'lattice.todo_plan.v7'
      : schema === DECOUPLED_PHASE_CREATE_INPUT_SCHEMA ? 'lattice.todo_plan.v5'
        : schema === PHASE_CREATE_INPUT_SCHEMA ? 'lattice.todo_plan.v4' : 'lattice.todo_plan.v3';
}

/** The task rows the stored plan holds: a v10 task also carries `function_split` (null; only `todo start` writes a mark, ADR 0205). */
function storedTasks(input) {
  return input.schema === PURPOSE_CREATE_INPUT_SCHEMA ? input.tasks.map((task) => ({ ...task, function_split: null })) : input.tasks;
}

function resolveRepoRoot(cwd) {
  try {
    // gitはWindowsでもforward slashを返すため、OS nativeへ正規化して
    // path.join由来のabsolute_pathと区切りを揃える。末尾newline以外（末尾空白等）は改変しない。
    return path.resolve(gitSync(['rev-parse', '--show-toplevel'], {
      cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).replace(/\r?\n$/u, ''));
  } catch {
    return null;
  }
}

function gitHead(repoRoot) {
  try {
    return gitSync(['rev-parse', 'HEAD'], {
      cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).replace(/\r?\n$/u, '');
  } catch {
    return null;
  }
}

function resultDigest(value) {
  return todoSelfDigest(value, 'result_digest');
}

function plain(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.getPrototypeOf(value) === Object.prototype;
}

export function validateProjectStatus(value) {
  try {
    if (!exactRecord(value, [
      'schema', 'cli', 'project', 'state', 'store', 'active_plans', 'active_runs',
      'can_create_plan', 'next_action', 'result_digest',
    ]) || value.schema !== STATUS_SCHEMA
      || !exactRecord(value.cli, ['available', 'version']) || value.cli.available !== true
      || typeof value.cli.version !== 'string' || value.cli.version.length > 64
      || !['uninitialized', 'ready', 'active_run', 'invalid'].includes(value.state)
      || !exactRecord(value.store, ['ref', 'absolute_path']) || value.store.ref !== STORE_REF
      || (value.store.absolute_path !== null && typeof value.store.absolute_path !== 'string')
      || !Array.isArray(value.active_plans)
      || !value.active_plans.every((entry) => exactRecord(entry, ['plan_key', 'plan_version'])
        && isTodoIdentifier(entry.plan_key) && isTodoIdentifier(entry.plan_version))
      || !Array.isArray(value.active_runs)
      || !value.active_runs.every((entry) => exactRecord(entry, ['plan_key', 'task_id', 'label'])
        && isTodoIdentifier(entry.plan_key) && isTodoIdentifier(entry.task_id)
        && typeof entry.label === 'string' && [...entry.label].length > 0 && [...entry.label].length <= 160)
      || typeof value.can_create_plan !== 'boolean' || !plain(value.next_action)
      || typeof value.next_action.command !== 'string' || value.next_action.command.length === 0
      || !isTodoDigest(value.result_digest) || value.result_digest !== resultDigest(value)) return false;
    if (value.project !== null && (!exactRecord(value.project, ['root', 'git_head', 'project_id'])
      || typeof value.project.root !== 'string' || value.project.root.length === 0
      || (value.project.git_head !== null && !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(value.project.git_head))
      || (value.project.project_id !== null && !isTodoIdentifier(value.project.project_id)))) return false;
    if (value.state === 'uninitialized') {
      return value.project !== null && value.project.project_id === null && value.can_create_plan === true
        && exactRecord(value.next_action, ['command', 'input_schema', 'schema_command'])
        && value.next_action.input_schema === CURRENT_CREATE_INPUT_SCHEMA
        && value.next_action.schema_command === CURRENT_CREATE_SCHEMA_COMMAND;
    }
    if (value.state === 'invalid') {
      return value.can_create_plan === false && exactRecord(value.next_action, ['command', 'reason'])
        && typeof value.next_action.reason === 'string' && value.next_action.reason.length > 0;
    }
    return value.project !== null && isTodoIdentifier(value.project.project_id)
      && value.can_create_plan === true && exactRecord(value.next_action, ['command', 'reason'])
      && typeof value.next_action.reason === 'string' && value.next_action.reason.length > 0
      && (value.state !== 'active_run' || value.active_runs.length > 0)
      && (value.state !== 'ready' || value.active_runs.length === 0);
  } catch { return false; }
}

/**
 * readyのあるplanについてだけ並列可否を要約する（ADR 0131 Decision 5）。
 *
 * store読みは呼び出し側が済ませている。ここが払うのはplanごとの小さな記録ファイルと、
 * 記録があるときだけのHEAD照合である。readyが無いplanは述べる対象が無いので載せない。
 */
/** a5c: the plan's function-level relation count from its one summary file (ADR 0204 §5), or null when it has none. */
async function relationSummaryOf(repoRoot, planKey) {
  try {
    const summary = await readTodoRelationSummary({ repoRoot, planKey });
    return summary === null || summary.relation_count === 0 ? null
      : { relation_count: summary.relation_count, unresolved_count: summary.unresolved_count, head_sha: summary.head_sha };
  } catch (error) { return { unreadable: error?.detail?.reason ?? error?.code ?? 'relations_unreadable' }; }
}

async function summarizeIndependence({ repoRoot, store, todo }) {
  const readyPlanKeys = [...new Set(todo.next_ready.map(({ plan_key: key }) => key))].sort();
  if (readyPlanKeys.length === 0) return [];
  const activeByPlan = new Map();
  for (const task of todo.active_set) {
    if (!activeByPlan.has(task.plan_key)) activeByPlan.set(task.plan_key, []);
    activeByPlan.get(task.plan_key).push(task.task_id);
  }
  let currentBaseSha = null;
  const summaries = [];
  for (const planKey of readyPlanKeys) {
    const member = store.members.find(({ descriptor }) => descriptor.plan_key === planKey);
    if (member === undefined) continue;
    let artifact = null;
    try {
      artifact = await readTodoIndependenceArtifact({ repoRoot, store, planKey });
    } catch (error) {
      // 読めない記録を「記録なし」へ丸めない。理由を載せて先へ進む。
      summaries.push({
        plan_key: planKey, coverage: null,
        guidance: { code: 'independence_unrecorded', message: null, next_action: 'none' },
        unreadable_reason: error instanceof TodoStoreError
          ? `${error.code}:${error.detail?.reason ?? error.message}` : 'independence_unreadable',
        parallel_groups: [], serialize_pair_count: 0,
        conflict_with_active_count: 0, unknown_task_ids: [],
      });
      continue;
    }
    if (currentBaseSha === null && artifact !== null) currentBaseSha = gitHead(repoRoot);
    const projected = projectIndependenceFrontier({
      artifact,
      readyTaskIds: todo.next_ready.filter((task) => task.plan_key === planKey)
        .map(({ task_id: taskId }) => taskId),
      activeTaskIds: activeByPlan.get(planKey) ?? [],
      plan: member.plan,
      currentBaseSha: currentBaseSha ?? PLACEHOLDER_SHA,
      changedPaths: null,
    });
    const functionConflicts = await relationSummaryOf(repoRoot, planKey);
    summaries.push({
      plan_key: planKey,
      ...(functionConflicts === null ? {} : { function_conflicts: functionConflicts }),
      coverage: projected.coverage,
      guidance: selectIndependenceGuidance({
        coverage: projected.coverage,
        contractSuperseded: isTodoIndependenceLegacyMarker(artifact),
        readyCount: todo.next_ready.filter((task) => task.plan_key === planKey).length,
        taskDeclared: projected.frontier.unknown
          .every(({ unknowns }) => !unknowns.some(({ kind }) => kind === 'witness_missing')),
        taskStale: projected.frontier.unknown
          .some(({ unknowns }) => unknowns.some(({ kind }) => kind === 'record_stale')),
        conflictWithActive: projected.frontier.conflicts_with_active[0]?.severability ?? null,
        conflictBetweenReady: projected.frontier.serialize_pairs[0]?.severability ?? null,
        coordinationMode: member.coordination?.mode ?? null, planKey,
      }),
      unreadable_reason: null,
      parallel_groups: projected.frontier.parallel_groups.map(({ task_ids: ids }) => [...ids]),
      serialize_pair_count: projected.frontier.serialize_pairs.length,
      conflict_with_active_count: projected.frontier.conflicts_with_active.length,
      unknown_task_ids: projected.frontier.unknown.map(({ task_id: taskId }) => taskId),
    });
  }
  return summaries;
}

function statusResult(fields) {
  const result = { schema: STATUS_SCHEMA, ...fields, result_digest: '' };
  result.result_digest = resultDigest(result);
  if (!validateProjectStatus(result)) throw new TypeError('project status result contract invalid');
  return result;
}

function invalidStatus({ cliVersion, repoRoot, reason, nextAction = null }) {
  return statusResult({
    cli: { available: true, version: cliVersion },
    project: repoRoot === null ? null : { root: repoRoot, git_head: gitHead(repoRoot), project_id: null },
    state: 'invalid',
    store: { ref: STORE_REF, absolute_path: repoRoot === null ? null : path.join(repoRoot, STORE_REF) },
    active_plans: [], active_runs: [], can_create_plan: false,
    next_action: nextAction ?? {
      // a27: repoの外では、もう一度失敗するgit statusでなく、repoを作るgit initを示す。
      command: repoRoot === null ? 'git init' : 'lattice todo verify', reason,
    },
  });
}

/**
 * discoveryとstore読みを1回で済ませ、status結果と（読めたなら）storeを返す。
 *
 * `runProjectStatus`と`runSessionContext`が同じ判定を二度書かないための共有点。
 * store読みはここでしか行わない——session開始経路が同じstoreを二度払っていたのが
 * ADR 0131で直した欠陥である。
 */
async function resolveProjectState({ cwd, cliVersion, diagnoseStructureArtifacts = false, env = process.env }) {
  const repoRoot = resolveRepoRoot(cwd);
  if (repoRoot === null) {
    return { exitCode: 1, repoRoot: null, store: null, todo: null,
      result: invalidStatus({ cliVersion, repoRoot: null, reason: 'git_repository_unresolved' }) };
  }
  const storeAbsolute = path.join(repoRoot, STORE_REF);
  const manifestAbsolute = path.join(repoRoot, MANIFEST_REF);
  const latticeAbsolute = path.join(repoRoot, '.lattice');
  let latticeState;
  let storeState;
  let manifestState;
  const invalid = (reason) => ({
    exitCode: 1, repoRoot, store: null, todo: null,
    result: invalidStatus({ cliVersion, repoRoot, reason }),
  });
  try { latticeState = await lstat(latticeAbsolute); } catch (error) {
    if (error?.code !== 'ENOENT') return invalid('lattice_root_unreadable');
  }
  if (latticeState !== undefined && (latticeState.isSymbolicLink() || !latticeState.isDirectory())) {
    return invalid('lattice_root_invalid');
  }
  try { storeState = await lstat(storeAbsolute); } catch (error) {
    if (error?.code !== 'ENOENT') return invalid('store_unreadable');
  }
  try { manifestState = await lstat(manifestAbsolute); } catch (error) {
    if (error?.code !== 'ENOENT') return invalid('manifest_unreadable');
  }
  let uninitialized;
  try { uninitialized = await isUninitializedTodoStore({ repoRoot }); }
  catch { return invalid('store_unreadable'); }
  if (uninitialized) {
    return { exitCode: 0, repoRoot, store: null, todo: null, result: statusResult({
      cli: { available: true, version: cliVersion },
      project: { root: repoRoot, git_head: gitHead(repoRoot), project_id: null },
      state: 'uninitialized',
      store: { ref: STORE_REF, absolute_path: storeAbsolute },
      active_plans: [], active_runs: [], can_create_plan: true,
      next_action: {
        command: 'lattice plan create --template --json',
        input_schema: CURRENT_CREATE_INPUT_SCHEMA,
        schema_command: CURRENT_CREATE_SCHEMA_COMMAND,
      },
    }) };
  }
  if (storeState?.isSymbolicLink() || !storeState?.isDirectory()
    || manifestState?.isSymbolicLink() || !manifestState?.isFile()) {
    return invalid('store_layout_invalid');
  }
  try {
    // xchart: predecessors on other charts count for next_ready here too.
    const store = await withTodoPriorityWaits(await withTodoExternalTasks(await readTodoStore({ repoRoot }), env), { repoRoot });
    if (diagnoseStructureArtifacts) {
      const diagnostics = await readTodoStructureArtifactDiagnostics({ repoRoot, store });
      if (diagnostics.length > 0) {
        throw new TodoStoreError(
          'STRUCTURE_ARTIFACT_INVALID', diagnostics[0].reason, undefined, { diagnostics },
        );
      }
    }
    const trees = projectTodoTrees(store).filter(isOpenTree);
    const openKeys = [...new Set(trees.flatMap(({ tasks }) => tasks.map(task => task.plan_key)))].sort();
    const openPlans = new Map(openKeys.map(key => [key, {
      plan_key: key, open_count: 0, startable_ids: [], in_progress_ids: [],
    }]));
    const graph = buildTodoGraph(store);
    const todo = projectTodoStatus(store, {
      planNotes: await readTodoPlanNotesForStatus({ repoRoot, store }),
      parallelCandidates: await readTodoParallelCandidatesForStatus({ repoRoot, store, gitHead, graph }),
      structureFinalizations: await readTodoStructureFinalizationsForStatus({ repoRoot, store }),
    }, openPlans, graph);
    const versions = new Map(store.members.map(({ plan }) => [plan.plan_key, plan.plan_version]));
    const activeRuns = todo.active_set.map((entry) => ({
      plan_key: entry.plan_key, task_id: entry.task_id, label: entry.label,
    }));
    const state = activeRuns.length > 0 ? 'active_run' : 'ready';
    const next = activeRuns.length > 0
      ? { command: 'lattice session-context --json', reason: 'active_run_present' }
      : todo.next_ready.length > 0
        ? { command: `lattice todo start --plan ${todo.next_ready[0].plan_key} --task ${todo.next_ready[0].task_id}`, // --parallel-frontier is an optional policy record, never needed to start (README, product contract)
          reason: todo.next_ready.length > 1 ? 'parallel_frontier_present' : 'next_ready_present' }
        // 監査／構造finalization待ちが在る限り「残作業なし」と答えない。優先順位は
        // active_run > next_ready > structure finalization > audit_pending > なし。
        // ready frontierが在る間はADR 0063の並列開始コマンドが勝つ
        // ——ここを監査で上書きするとdispatchが再直列化する。監査前はtodo statusの
        // audit_pending欄に常在するので、順位を下げても消えない。
        // gate_ready（全taskが終わり監査も未着手）は軽い出口close-unauditedを1行で示す（a22）。
        // 監査を始めた後（reviewing／rejected）は読み取り専用の`todo phase status`が両分岐を示す。
        : todo.structure_finalization_pending.length > 0
          ? { command: todo.structure_finalization_pending[0].next_commands[0],
            reason: 'structure_finalization_pending' }
          : todo.audit_pending.length > 0
          ? { command: todo.audit_pending[0].phase_status === 'gate_ready'
            // close-unaudited when offered; an enforced heavy phase offers only review (ADR 0200).
            ? todo.audit_pending[0].next_commands.at(-1)
            : `lattice todo phase status --plan ${todo.audit_pending[0].plan_key}`,
            reason: 'audit_pending' }
          : { command: 'lattice todo status', reason: 'no_ready_task' };
    const result = statusResult({
      cli: { available: true, version: cliVersion },
      project: { root: repoRoot, git_head: gitHead(repoRoot), project_id: store.project_id },
      state,
      store: { ref: STORE_REF, absolute_path: storeAbsolute },
      active_plans: openKeys.map((key) => ({
        plan_key: key, plan_version: versions.get(key),
      })),
      active_runs: activeRuns,
      can_create_plan: true,
      next_action: next,
    });
    return { exitCode: 0, repoRoot, store, todo, openPlans, result };
  } catch (error) {
    if (error?.code === 'STRUCTURE_ARTIFACT_INVALID') throw error;
    const reason = error instanceof TodoStoreError
      ? `${error.code}:${error.detail?.reason ?? error.message}` : 'store_validation_failed';
    const nextAction = error instanceof TodoStoreError
      && error.detail?.next_action === 'lattice todo repair-eol --json'
      ? { command: error.detail.next_action, reason: `${reason}:${error.detail.ref}` }
      : null;
    return {
      exitCode: 1, repoRoot, store: null, todo: null,
      result: invalidStatus({ cliVersion, repoRoot, reason, nextAction }),
    };
  }
}

export async function runProjectStatus({ cwd, stdout, stderr = process.stderr, cliVersion, env = process.env,
  ensureDashboardActivity = ensureTodoDashboardActivity,
  reportDelivery = reportProjectDashboardDelivery }) {
  const state = await resolveProjectState({
    cwd, cliVersion, diagnoseStructureArtifacts: true, env,
  });
  // dashboard活動の登録はdiscovery面の副作用として維持する（ADR 0131 Decision 4で
  // session-context側だけが持たない、と決めた面である）。
  if (state.store !== null && env.LATTICE_DASHBOARD_AUTOSTART !== '0') {
    try {
      const identity = await resolveProjectIdentity({
        repoRoot: state.repoRoot, projectId: state.store.project_id, env,
      });
      const actorSession = env.LATTICE_TODO_ACTOR_SESSION;
      const activity = await ensureDashboardActivity({
        repoRoot: state.repoRoot, projectId: state.store.project_id,
        displayName: identity.displayName,
        sessionId: isTodoIdentifier(actorSession) ? actorSession : `status-${process.pid}`, env, stderr,
      });
      if (activity !== undefined) {
        await reportDelivery({ projectId: state.store.project_id, env, stderr });
      }
    } catch (error) {
      // dashboardはdiscoveryの副作用。statusをdashboard故障で止めない（ADR 0181）。
      stderr.write(`${JSON.stringify({ schema: 'lattice.dashboard_delivery.v1', state: 'failed',
        reason: error.code ?? 'DASHBOARD_FAILED', project_ids: [state.store.project_id], urls: [],
        next_action: 'lattice todo dashboard ensure --json' })}\n`);
    }
  }
  stdout.write(`${JSON.stringify(state.result)}\n`);
  return state.exitCode;
}

/**
 * turn開始時にseatが見る「次に取れる工程」と「自分の途中の工程」（a3、seat-contract）。記録して見せるだけで、選びも割り当てもしない。
 * `own`は、現在のjournalで最後の`start`を同じagentが記録した in-progress/blocked の工程。
 * storeまたはtodoが無い（未初期化・読めない）ときは空2つと`warning`を返し、投げない。
 */
export function projectTurn({ store, todo, actor, reason = 'store_unavailable' }) {
  if (store === null || todo === null) return { actor, startable: [], own: [], warning: { reason } };
  const own = [];
  for (const member of store.members) {
    const lastStart = new Map();
    for (const event of member.journal.events) if (event.kind === 'start') lastStart.set(event.task_id, event);
    for (const state of member.tasks) {
      if (state.status !== 'in-progress' && state.status !== 'blocked') continue;
      if (lastStart.get(state.task_id)?.actor?.agent !== actor.agent) continue;
      const task = member.plan.tasks.find(({ task_id: id }) => id === state.task_id);
      const { label, done_condition: doneCondition } = todoStatusTaskDisplay(task);
      own.push({
        plan_key: member.plan.plan_key, task_id: state.task_id, label, status: state.status,
        started_at: state.started_at,
        started_session: todoStartedSession(member, state),
        blocked_reason: state.status === 'blocked' ? todoStatusBlockedReason(state.blocked_reason) : null,
        done_condition: doneCondition,
        task_kind: task?.kind === 'bug' ? 'bug' : 'task', has_cause: false, cause_mode: null,
      });
    }
  }
  const order = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  own.sort((a, b) => order(a.plan_key, b.plan_key) || order(a.task_id, b.task_id));
  return { actor, startable: todo.next_ready, own };
}

/** dfd-todo-cause.md: the bug entries of turn.own learn whether a cause is stated (normal tasks read no note). */
async function withTurnCause(turn, state) {
  return state.store === null ? turn : { ...turn, own: await withOwnCause(turn.own, { repoRoot: state.repoRoot, store: state.store }) };
}

/**
 * session開始時の現在地を1プロセス・1 store読みで返す（ADR 0131）。
 *
 * `lattice status`と`lattice todo status`は同じ`readTodoStore`を別プロセスで二重に払う。
 * hostのSessionStartはその両方を呼ぶため、storeが育ったprojectでは実行枠を超えて
 * 案内ごと捨てられていた。ここは合成であって置き換えではない——既存2面は不変で、
 * それぞれの消費者を持ち続ける。
 *
 * dashboard活動の登録は行わない。現在地を知るために呼ぶ面であり、常駐面を起こす面ではない。
 */
export async function runSessionContext({ cwd, stdout, cliVersion, env = process.env }) {
  const state = await resolveProjectState({ cwd, cliVersion, env });
  const independence = state.store === null || state.todo === null
    ? [] : await summarizeIndependence({ repoRoot: state.repoRoot, store: state.store, todo: state.todo });
  const result = {
    schema: SESSION_CONTEXT_SCHEMA,
    ...seatIdentityFields(env),
    // project discoveryの答えをそのまま埋める。hostは既存の検証器を再利用できる。
    status: state.result,
    open_plans: state.openPlans ? [...state.openPlans.values()] : [],
    todo: state.todo,
    independence,
    // ADR 0205 §7: additive; `todo` above is the status projection and keeps its exact shape
    ...(state.store === null || splitLabels(state.store).length === 0 ? {} : { labels: splitLabels(state.store) }),
    // dfd-wait-graph.md: one index read, only when this chart is in a deadlock or has a broken wait
    ...(state.store === null ? {} : await readWaitAlerts({ repoRoot: state.repoRoot, env, projectId: state.store.project_id }).then((alerts) => (alerts === null ? {} : { wait_alerts: alerts }))),
    turn: await withTurnCause(projectTurn({
      store: state.store, todo: state.todo, actor: resolveTodoActor(env),
      // 名乗れないときの理由はstatusが既に持つ（invalidはnext_action.reason、未初期化はstate）。
      reason: state.result.state === 'invalid' ? state.result.next_action.reason : state.result.state,
    }), state),
    result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  stdout.write(`${JSON.stringify(result)}\n`);
  return state.exitCode;
}

async function readCanonicalInput(repoRoot, inputRef) {
  try {
    return await readAuthoringJsonFile(repoRoot, inputRef, { invalidCode: 'INPUT_INVALID' });
  } catch (error) {
    if (error instanceof TodoStoreError && [
      'INPUT_UNREADABLE', 'INPUT_TOO_LARGE', 'INVALID_JSON',
    ].includes(error.code)) {
      throw new TodoStoreError('INPUT_INVALID', error.detail?.reason ?? 'input_unreadable', undefined,
        error.detail);
    }
    throw error;
  }
}

const isPlainRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const typeOf = (value) => (value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value);

/** keyの過不足を`missing_keys`/`unexpected_keys`で名指す。recordでなければ全keyが足りない。 */
// a27: 機械が整列するので、隣と等しいidは重複である。順序の違反と言わない。
const orderViolation = (previous, current) => (previous === current ? 'duplicate' : 'unsorted');

function keyShapeViolation(pointer, value, keys) {
  const actual = isPlainRecord(value) ? Object.keys(value).sort() : null;
  return {
    violation_kind: 'unexpected_or_missing_keys', pointer,
    expected: { keys: [...keys].sort() },
    actual: actual === null ? { type: typeOf(value) } : { keys: actual },
    missing_keys: keys.filter((key) => actual === null || !actual.includes(key)).sort(),
    unexpected_keys: actual === null ? [] : actual.filter((key) => !keys.includes(key)),
  };
}

/**
 * buildTodoPlanは通ったか否かしか返さない。authorが実際に書くtasks・phasesについて、
 * 落ちた条件を独立なものすべてpointer付きで名指しする（a11）。整列要求（task_id昇順など）は
 * JSON Schemaに書けないので、ここが唯一の案内面になる。機械が整列するので`unsorted`は
 * めったに出ないが、他の指摘を隠さない。文書順で返す。
 */
function describePlanShapeViolation(value, { phaseInput }) {
  const problems = [];
  const TASK_KEYS = ['task_id', 'title', 'lane', 'narrative_ref',
    'narrative_anchor', 'compile_binding', 'parent_task_id',
    ...(phaseInput ? ['phase_id'] : []),
    ...(MEMO_CREATE_SCHEMAS.includes(value.schema) ? ['design_memo'] : []),
    ...(DONE_CREATE_SCHEMAS.includes(value.schema) ? ['done_condition'] : []),
    ...(value.schema === PURPOSE_CREATE_INPUT_SCHEMA ? ['purpose'] : [])];
  const PHASE_KEYS = ['phase_id', 'title', 'gate_policy', 'predecessor_phase_ids',
    'required_evidence_slots'];

  if (value.tasks.length === 0) {
    problems.push({ violation_kind: 'empty', pointer: '/tasks',
      expected: { min_items: 1 }, actual: { length: 0 } });
  }
  const kindAllowed = MEMO_CREATE_SCHEMAS.includes(value.schema);
  for (const [index, task] of value.tasks.entries()) {
    const hasKind = kindAllowed && isPlainRecord(task) && Object.hasOwn(task, 'kind');
    const expectedTaskKeys = hasKind ? [...TASK_KEYS, 'kind'] : TASK_KEYS;
    if (!exactRecord(task, expectedTaskKeys)) problems.push(keyShapeViolation(`/tasks/${index}`, task, expectedTaskKeys));
    if (!isPlainRecord(task)) continue;
    // Owner decision 2026-12-13: authors must state "task" or "bug"; omission no longer defaults to "task".
    if (kindAllowed && !isTodoTaskKind(task.kind)) {
      problems.push({ violation_kind: hasKind ? 'enum_mismatch' : 'required_missing', pointer: `/tasks/${index}/kind`,
        expected: { one_of: [...TODO_TASK_KINDS] }, actual: hasKind ? task.kind : { missing: true },
        next_action: `Set /tasks/${index}/kind to "task" (normal work) or "bug" (bug, incident, rejection or vulnerability fix).` });
    }
    for (const field of ['task_id', 'lane', 'phase_id']) {
      if (field in task && !isTodoIdentifier(task[field])) {
        problems.push({ violation_kind: 'identifier_invalid', pointer: `/tasks/${index}/${field}`,
          expected: { format: 'todo_identifier' }, actual: task[field] });
      }
    }
    const previous = value.tasks[index - 1]?.task_id;
    if (index > 0 && isTodoIdentifier(previous) && isTodoIdentifier(task.task_id) && !(previous < task.task_id)) {
      problems.push({ violation_kind: orderViolation(previous, task.task_id), pointer: `/tasks/${index}/task_id`,
        expected: { greater_than: previous, order: 'ascending_unique' }, actual: task.task_id });
    }
  }
  if (!phaseInput) return problems;

  if (!Array.isArray(value.phases) || value.phases.length === 0) {
    problems.push({ violation_kind: 'empty', pointer: '/phases', expected: { min_items: 1 },
      actual: Array.isArray(value.phases) ? { length: 0 } : { type: typeof value.phases } });
    return problems;
  }
  for (const [index, phase] of value.phases.entries()) {
    if (!exactRecord(phase, PHASE_KEYS)) problems.push(keyShapeViolation(`/phases/${index}`, phase, PHASE_KEYS));
    if (!isPlainRecord(phase)) continue;
    for (const field of ['phase_id', 'gate_policy']) {
      if (field in phase && !isTodoIdentifier(phase[field])) {
        problems.push({ violation_kind: 'identifier_invalid', pointer: `/phases/${index}/${field}`,
          expected: { format: 'todo_identifier' }, actual: phase[field] });
      }
    }
    const slots = phase.required_evidence_slots;
    if ('required_evidence_slots' in phase && (!Array.isArray(slots) || slots.length === 0)) {
      problems.push({ violation_kind: 'empty',
        pointer: `/phases/${index}/required_evidence_slots`,
        expected: { min_items: 1, note: 'Phase gateが要求する証跡slotを1つ以上挙げる' },
        actual: Array.isArray(slots) ? { length: 0 } : { type: typeof slots } });
    }
    for (const field of ['predecessor_phase_ids', 'required_evidence_slots']) {
      const list = phase[field];
      if (!Array.isArray(list)) {
        if (field in phase && field === 'predecessor_phase_ids') {
          problems.push({ violation_kind: 'type', pointer: `/phases/${index}/${field}`,
            expected: { type: 'array' }, actual: { type: typeOf(list) } });
        }
        continue;
      }
      const unsorted = list.findIndex((entry, i) => i > 0 && !(list[i - 1] < entry));
      if (unsorted > 0) {
        problems.push({ violation_kind: orderViolation(list[unsorted - 1], list[unsorted]),
          pointer: `/phases/${index}/${field}/${unsorted}`,
          expected: { greater_than: list[unsorted - 1], order: 'ascending_unique' },
          actual: list[unsorted] });
      }
    }
    const previous = value.phases[index - 1]?.phase_id;
    if (index > 0 && isTodoIdentifier(previous) && isTodoIdentifier(phase.phase_id)
      && !(previous < phase.phase_id)) {
      problems.push({ violation_kind: orderViolation(previous, phase.phase_id), pointer: `/phases/${index}/phase_id`,
        expected: { greater_than: previous, order: 'ascending_unique' }, actual: phase.phase_id });
    }
  }
  const phaseIds = new Set(value.phases.map((phase) => phase?.phase_id));
  for (const [index, task] of value.tasks.entries()) {
    if (isPlainRecord(task) && isTodoIdentifier(task.phase_id) && !phaseIds.has(task.phase_id)) {
      problems.push({ violation_kind: 'unknown_reference', pointer: `/tasks/${index}/phase_id`,
        expected: { one_of: [...phaseIds].filter(isTodoIdentifier).sort() }, actual: task.phase_id });
    }
  }
  return problems;
}

// 最初に返す違反の優先順（従来どおり）。同じ順位なら文書順で先のもの。
const RANK = Object.freeze({ memo: 0, purpose: 0.5, done: 1, input: 2, authorable: 3, shape: 4, graph: 5 });

/**
 * plan create入力の違反を、通ったか否かでなく「どこがどう違うか」で、独立なものすべて返す(a11)。
 * 以前は巨大な `||` 連鎖と `catch { return false }` で理由を捨てており、呼び手には pointer `/` と
 * `validation: failed` しか届かなかった。直せない指摘は指摘ではないので、各違反をpointer付きで返し、
 * 呼び手が1回で直せるようにする。{ rank, violation }の文書順の配列。違反が無ければ空。
 */
function describeCreateInputViolations(value, options = {}) {
  const found = [];
  const add = (rank, violation) => found.push({ rank, violation });
  const phaseInput = [PHASE_CREATE_INPUT_SCHEMA, DECOUPLED_PHASE_CREATE_INPUT_SCHEMA, ...MEMO_CREATE_SCHEMAS].includes(value?.schema);
  const decoupledPhaseInput = [DECOUPLED_PHASE_CREATE_INPUT_SCHEMA, ...MEMO_CREATE_SCHEMAS].includes(value?.schema);
  const keys = [
    'schema', 'project_id', 'plan_key', 'plan_version', 'actor', 'recorded_at',
    'tasks', 'hard_dependencies', 'joins', 'input_digest',
  ];
  if (phaseInput) keys.push('phases');
  if (decoupledPhaseInput) keys.push('phase_accept_dependencies');

  const topLevelOk = exactRecord(value, keys);
  if (!topLevelOk) add(RANK.input, keyShapeViolation('/', value, keys));
  if (!isPlainRecord(value)) return found;
  const present = (field) => field in value;
  const schemas = [CREATE_INPUT_SCHEMA, PHASE_CREATE_INPUT_SCHEMA,
    DECOUPLED_PHASE_CREATE_INPUT_SCHEMA, ...MEMO_CREATE_SCHEMAS];
  if (present('schema') && !schemas.includes(value.schema)) {
    add(RANK.input, { violation_kind: 'const_mismatch', pointer: '/schema',
      expected: { one_of: schemas }, actual: value.schema });
  }
  for (const field of ['project_id', 'plan_key', 'plan_version']) {
    if (present(field) && !isTodoIdentifier(value[field])) {
      add(RANK.input, { violation_kind: 'identifier_invalid', pointer: `/${field}`,
        expected: { format: 'todo_identifier' }, actual: value[field] });
    }
  }
  if (present('actor')) {
    if (!exactRecord(value.actor, ['host', 'session', 'agent'])) {
      add(RANK.input, keyShapeViolation('/actor', value.actor, ['host', 'session', 'agent']));
    }
    if (isPlainRecord(value.actor)) {
      for (const field of ['host', 'session', 'agent']) {
        if (field in value.actor && !isTodoIdentifier(value.actor[field])) {
          add(RANK.input, { violation_kind: 'identifier_invalid', pointer: `/actor/${field}`,
            expected: { format: 'todo_identifier' }, actual: value.actor[field] });
        }
      }
    }
  }
  if (present('recorded_at') && !isStrictTodoTimestamp(value.recorded_at)) {
    add(RANK.input, { violation_kind: 'timestamp_invalid', pointer: '/recorded_at',
      expected: { format: 'strict_iso8601_utc_milliseconds' }, actual: value.recorded_at });
  }
  if (topLevelOk && (!isTodoDigest(value.input_digest)
    || value.input_digest !== todoSelfDigest(value, 'input_digest'))) {
    add(RANK.input, { violation_kind: 'input_digest_mismatch', pointer: '/input_digest',
      expected: todoSelfDigest(value, 'input_digest'),
      actual: { type: typeof value.input_digest, matches_canonical_input: false } });
  }
  if (!Array.isArray(value.tasks)) {
    if (present('tasks')) {
      add(RANK.input, { violation_kind: 'type', pointer: '/tasks', expected: { type: 'array' },
        actual: { type: value.tasks === null ? 'null' : typeof value.tasks } });
    }
    return found;
  }
  // 設計メモ・終了条件は従来どおり専用のcode/reasonで先に返す(validatePlanCreateInput)。
  if (MEMO_CREATE_SCHEMAS.includes(value.schema)) {
    for (const [index, task] of value.tasks.entries()) {
      if (isTodoDesignMemo(task?.design_memo)) continue;
      const explained = explainTodoDesignMemo(task?.design_memo);
      add(RANK.memo, { violation_kind: explained.reason, pointer: `/tasks/${index}/design_memo`,
        expected: explained.expected, actual: explained.actual });
    }
  }
  if (DONE_CREATE_SCHEMAS.includes(value.schema)) {
    // design_memoと同じ本文規則。違いはnull（終了条件なし）を許すことだけ。
    for (const [index, task] of value.tasks.entries()) {
      if (task?.done_condition === null || isTodoDesignMemo(task?.done_condition)) continue;
      const explained = explainTodoDesignMemo(task?.done_condition);
      add(RANK.done, { violation_kind: explained.reason, pointer: `/tasks/${index}/done_condition`,
        expected: { ...explained.expected, nullable: true }, actual: explained.actual });
    }
  }
  if (value.schema === PURPOSE_CREATE_INPUT_SCHEMA) {
    // ADR 0208: a deterministic gate; plan revise lets a task carried untouched from a legacy plan keep purpose null (options.carriedLegacy).
    for (const [index, task] of value.tasks.entries()) {
      if (options.carriedLegacy?.has(task?.task_id) && (task?.purpose === null || task?.purpose === undefined)) continue;
      const violation = explainPurpose(task ?? {});
      if (violation !== null) add(RANK.purpose, { violation_kind: violation.reason, pointer: `/tasks/${index}/purpose`, code: violation.code,
        prompt: violation.prompt, next_action: violation.prompt, ...(violation.expected === undefined ? {} : { expected: violation.expected }),
        ...(violation.actual === undefined ? {} : { actual: violation.actual }) });
    }
  }
  for (const [index, task] of value.tasks.entries()) {
    for (const field of ['narrative_anchor', 'compile_binding']) {
      if (task?.[field] !== null) {
        add(RANK.authorable, { violation_kind: 'not_authorable_at_create',
          pointer: `/tasks/${index}/${field}`, expected: null, actual: task?.[field] });
      }
    }
  }
  if (schemas.includes(value.schema)) {
    for (const violation of describePlanShapeViolation(value, { phaseInput })) add(RANK.shape, violation);
  }
  // 形の指摘が1つも無い時だけ、グラフ(循環・未知の辺の端)を調べる。
  if (found.length === 0) {
    try {
      buildTodoPlan({
        schema: planSchemaForCreateInput(value.schema), project_id: value.project_id,
        plan_key: value.plan_key, plan_version: value.plan_version,
        predecessor_plan_digest: null, tasks: storedTasks(dropDefaultTaskKinds(value)),
        hard_dependencies: value.hard_dependencies, joins: value.joins,
        ...(phaseInput ? { phases: value.phases } : {}),
        ...(decoupledPhaseInput ? { phase_accept_dependencies: value.phase_accept_dependencies } : {}),
      });
    } catch (error) {
      add(RANK.graph, {
        violation_kind: error?.detail?.violation_kind ?? error?.reason ?? error?.code ?? 'topology_invalid',
        pointer: error?.detail?.pointer ?? '/',
        expected: error?.detail?.expected ?? { schema: value.schema },
        actual: error?.detail?.actual ?? { message: String(error?.message ?? error) },
      });
    }
  }
  return found;
}

/** 辺の端が同じplanのtaskか。plan_key/project_idは補完済み（completeCreateInput）。 */
function ownRef(value, ref) {
  return isPlainRecord(ref) && ref.plan_key === value.plan_key && ref.project_id === value.project_id;
}

/**
 * a27: 同じplanのtaskだけで、無いtaskを指す辺と循環を、名指しで返す。plan跨ぎの辺はStoreが判定する。
 * 循環は依存辺(from→to)とjoin(after→before)の有向graphで、最初に見つけた1つを`cycle`に載せる。
 */
function describeCreateGraphViolations(value) {
  const ids = new Set(value.tasks.map(({ task_id: id }) => id));
  const known = [...ids].sort();
  const problems = [];
  const edges = [];
  const endpoint = (ref, pointer) => {
    if (!ownRef(value, ref)) return null;
    if (ids.has(ref.task_id)) return ref.task_id;
    problems.push({ violation_kind: 'unknown_reference', pointer: `${pointer}/task_id`,
      expected: { one_of: known }, actual: ref.task_id });
    return null;
  };
  for (const [index, edge] of (Array.isArray(value.hard_dependencies) ? value.hard_dependencies : []).entries()) {
    const from = endpoint(edge?.from, `/hard_dependencies/${index}/from`);
    const to = endpoint(edge?.to, `/hard_dependencies/${index}/to`);
    if (from !== null && to !== null) edges.push([from, to]);
  }
  for (const [index, join] of (Array.isArray(value.joins) ? value.joins : []).entries()) {
    const before = endpoint(join?.before, `/joins/${index}/before`);
    for (const [at, ref] of (Array.isArray(join?.after) ? join.after : []).entries()) {
      const after = endpoint(ref, `/joins/${index}/after/${at}`);
      if (after !== null && before !== null) edges.push([after, before]);
    }
  }
  const cycle = findCycle(known, edges);
  if (cycle !== null) {
    problems.push({ violation_kind: 'dependency_cycle_in_input', pointer: '/hard_dependencies',
      expected: { acyclic: true }, actual: { cycle }, cycle });
  }
  return problems;
}

/** 有向graphの循環を1つ、閉じた路（先頭と末尾が同じ）で返す。無ければnull。 */
function findCycle(nodes, edges) {
  const next = new Map(nodes.map((node) => [node, []]));
  for (const [from, to] of edges) next.get(from).push(to);
  const state = new Map();
  const stack = [];
  const visit = (node) => {
    state.set(node, 'open');
    stack.push(node);
    for (const target of next.get(node)) {
      if (state.get(target) === 'open') return [...stack.slice(stack.indexOf(target)), target];
      if (!state.has(target)) {
        const found = visit(target);
        if (found !== null) return found;
      }
    }
    stack.pop();
    state.set(node, 'closed');
    return null;
  };
  for (const node of nodes) {
    if (state.has(node)) continue;
    const found = visit(node);
    if (found !== null) return found;
  }
  return null;
}

export function validatePlanCreateInput(input, options = {}) {
  const found = describeCreateInputViolations(input, options);
  const problems = found.map(({ violation }) => violation);
  if (!Array.isArray(input?.tasks)) {
    throw new TodoStoreError('INPUT_INVALID', 'plan_create_schema_invalid', undefined, {
      violation_kind: 'type', pointer: '/tasks', expected: { type: 'array', min_items: 1 },
      actual: { type: input?.tasks === null ? 'null' : typeof input?.tasks },
      problems, next_action: CURRENT_CREATE_SCHEMA_COMMAND,
    });
  }
  if (found.length === 0) return;
  // 返す先頭の違反は従来の優先順(設計メモ→終了条件→その他)。problemsは文書順の全件。
  const first = found.reduce((best, entry) => (entry.rank < best.rank ? entry : best));
  const { violation } = first;
  if (first.rank === RANK.purpose) {
    const { code, ...rest } = violation;
    throw new TodoStoreError(code, violation.violation_kind, undefined, { ...rest, problems });
  }
  if (first.rank === RANK.memo) {
    throw new TodoStoreError('DESIGN_MEMO_REQUIRED', 'plan_create_design_memo_required', undefined, {
      ...violation, problems, prompt: TODO_DESIGN_MEMO_PROMPT, next_action: CURRENT_CREATE_SCHEMA_COMMAND,
    });
  }
  throw new TodoStoreError('INPUT_INVALID',
    first.rank === RANK.done ? 'plan_create_done_condition_invalid' : 'plan_create_schema_invalid',
    undefined, {
      ...violation, problems,
      next_action: violation.next_action ?? 'correct_the_reported_pointer_then_rerun_plan_create',
    });
}

/** a17: repo root名をtodo identifierへ寄せる。小文字化し、使えない文字は'-'へ、前後の記号は落とす。 */
export function identifierFromRepoRoot(repoRoot, fallback) {
  const name = path.basename(repoRoot).toLowerCase().replace(/[^0-9a-z._-]+/gu, '-')
    .replace(/^[^0-9a-z]+|[^0-9a-z]+$/gu, '').slice(0, 128);
  return isTodoIdentifier(name) ? name : fallback;
}

export async function runPlanCreate({
  cwd, inputRef, stdout, inputValue = null, featureChain = null, env = process.env,
}) {
  const repoRoot = resolveRepoRoot(cwd);
  if (repoRoot === null) throw new TodoStoreError('REPO_UNRESOLVED', 'git_toplevel_unresolved');
  const manifest = await lstat(path.join(repoRoot, MANIFEST_REF)).catch((error) => {
    if (!['ENOENT', 'ENOTDIR'].includes(error?.code)) throw error;
    return null;
  });
  // a17: project_idは機械が決める。storeがあればそのid、無ければrepo root名。
  const projectId = manifest === null
    ? identifierFromRepoRoot(repoRoot, 'project') : (await readTodoStore({ repoRoot })).project_id;
  const given = inputValue ?? await readCanonicalInput(repoRoot, inputRef);
  if (manifest !== null && isPlainRecord(given) && given.project_id !== undefined
    && given.project_id !== null && given.project_id !== projectId) {
    throw new TodoStoreError('INPUT_INVALID', 'project_id_mismatch', undefined, {
      pointer: '/project_id', expected: projectId, actual: given.project_id,
      next_action: `Omit project_id (the machine fills "${projectId}") or set it to "${projectId}".`,
    });
  }
  // F8: an optional top-level goal is not part of the stored plan; it becomes the plan's backchain binding.
  const { splitCreateGoal, attachBackchainMemos } = await import('./plan-backchain.mjs');
  const { goal: authoredGoal, ...withoutGoal } = isPlainRecord(given) ? given : {};
  const { input: authored, touches } = splitTouches(isPlainRecord(given) ? withoutGoal : given, '', scoped());
  const completed = completeCreateInput(authored, { env, now: new Date(), projectId, planVersion: 'v1' });
  validatePlanCreateInput(completed);
  const completedInput = dropDefaultTaskKinds(completed);
  const goalChain = authoredGoal !== undefined && featureChain === null
    ? splitCreateGoal({ ...completedInput, goal: authoredGoal }, inputRef ?? 'plan-create.json').goal : null;
  const input = goalChain === null ? completedInput : attachBackchainMemos(goalChain, completedInput);
  if (goalChain !== null) featureChain = goalChain;
  // a27: 同じplanの中の無いtaskを指す辺と循環は、入力の誤りとして作業を名指して返す。
  // createだけで見る（revise・dependency connectは自分の辺を名指す拒否を持つ）。Storeの検査は最後の砦のまま。
  const graphProblems = describeCreateGraphViolations(input);
  if (graphProblems.length > 0) {
    throw new TodoStoreError('INPUT_INVALID', 'plan_create_schema_invalid', undefined, {
      ...graphProblems[0], problems: graphProblems,
      next_action: 'correct_the_reported_pointer_then_rerun_plan_create',
    });
  }
  // dispatch_shapeは結果へ載せる観測であり、直列度では初期化を拒まない（ADR 0180）。
  const dispatchShape = computeTodoDispatchShapeForPlan({
    projectId: input.project_id,
    planKey: input.plan_key,
    taskIds: input.tasks.map(({ task_id: taskId }) => taskId),
    hardDependencies: input.hard_dependencies,
    joins: input.joins,
  });
  planEffects({ declarations: touches });
  const options = {
    ...publication('plan'),
    repoRoot, writer: createTodoStoreWriter({ caller: 'g5-authoring' }),
    plan: buildTodoPlan({
      schema: planSchemaForCreateInput(input.schema), project_id: input.project_id,
      plan_key: input.plan_key, plan_version: input.plan_version,
      predecessor_plan_digest: null, tasks: storedTasks(input),
      hard_dependencies: input.hard_dependencies, joins: input.joins,
      ...([PHASE_CREATE_INPUT_SCHEMA, DECOUPLED_PHASE_CREATE_INPUT_SCHEMA, ...MEMO_CREATE_SCHEMAS].includes(input.schema)
        ? { phases: input.phases } : {}),
      ...([DECOUPLED_PHASE_CREATE_INPUT_SCHEMA, ...MEMO_CREATE_SCHEMAS].includes(input.schema)
        ? { phase_accept_dependencies: input.phase_accept_dependencies } : {}),
    }),
    genesis: { actor: input.actor, recorded_at: input.recorded_at, provenance: null },
    ...(featureChain === null ? {} : { featureChain }),
  };
  const store = manifest === null
    ? await initializeAuthoredTodoStore({ ...options,
      projectId: input.project_id, repositories: [{ repo_id: 'self', path: '.' }],
      // K4 (a101): the seat that creates the Store is the chart's creator unless one is already recorded.
      chartCreator: env.LATTICE_SEAT_ID || null })
    : await appendAuthoredTodoPlan(options).catch((error) => {
      // a27: Storeの拒否はkeyを持たないので、断りの文が名指せるようにここで添える。
      if (error?.detail?.reason !== 'plan_key_already_exists') throw error;
      throw new TodoStoreError(error.code, 'plan_key_already_exists', undefined, {
        ...error.detail, plan_key: input.plan_key,
      });
    });
  const member = store.members.find(({ plan }) => plan.plan_key === input.plan_key);
  const declarations = touches.length === 0 ? null
    : await (await import('./todo-cli.mjs')).declareTouches({ repoRoot, planKey: input.plan_key, touches });
  const result = {
    schema: CREATE_RESULT_SCHEMA, project_id: store.project_id,
    plan_key: member.plan.plan_key, plan_version: member.plan.plan_version,
    store_ref: STORE_REF, plan_ref: member.descriptor.plan_ref,
    journal_ref: member.descriptor.journal_ref, snapshot_ref: member.descriptor.snapshot_ref,
    plan_digest: member.plan.plan_digest,
    dispatch_shape: {
      task_count: dispatchShape.task_count,
      critical_path_length: dispatchShape.critical_path_length,
      max_frontier_width: dispatchShape.max_frontier_width,
      serialization_ratio: dispatchShape.serialization_ratio,
    },
    // ADR 0147裁定3: phase無し(v3)のplan createは拒否せず、終端監査が要ることを結果へ
    // 明示するに留める。phase入力(v4/v5)ならfalse——既存のPhase gateがそのまま重監査を担う。
    terminal_audit_required: isPhaselessTodoPlanSchema(member.plan.schema),
    // ADR 0208: the purpose chains opened at registration (v10 plans only), so a work-step 'purpose' shows at once.
    ...(member.plan.schema === 'lattice.todo_plan.v10' ? { purpose_chains: derivePurposeChainRoots(member.plan) } : {}),
    ...(declarations === null ? {} : { declarations }),
    result_digest: '',
  };
  result.result_digest = resultDigest(result);
  stdout.write(`${JSON.stringify(result)}\n`);
  return 0;
}

/**
 * `--schema --json`（版指定なし）の既定はCURRENT_CREATE_INPUT_SCHEMAと同じv5にする。
 * 既定がv1のままだと、素の`--schema`を叩いたAIが古いv1（Phaseを表現できない）を
 * 受け取り、実運用で通らない入力を作ってしまう（実際に踏んだ）。
 * `--schema-version 1`は互換のため引き続き取得できる（bin/lattice.mjs側で許可）。
 *
 * 「どの版を返したか」は返すJSON Schema自身の`title`（例: `lattice.plan_create_input.v5`）が
 * 既に機械可読に持っている。壊さずに追加のkeyを足す理由が無いので足さない。
 */
export async function runPlanCreateSchema({ stdout, version = 7 }) {
  if (![1, 2, 3, 4, 5, 6, 7].includes(version)) throw new TypeError('unsupported plan create schema version');
  const expected = version === 7 ? PURPOSE_CREATE_INPUT_SCHEMA : version === 6 ? 'lattice.plan_create_input.v6' : version === 5 ? DONE_CONDITION_CREATE_INPUT_SCHEMA : version === 4 ? MEMO_PHASE_CREATE_INPUT_SCHEMA
    : version === 3 ? DECOUPLED_PHASE_CREATE_INPUT_SCHEMA
    : version === 2 ? PHASE_CREATE_INPUT_SCHEMA : CREATE_INPUT_SCHEMA;
  const schemaUrl = new URL(`../docs/schemas/lattice.plan_create_input.v${version}.schema.json`, import.meta.url);
  const handle = await open(schemaUrl, fsConstants.O_RDONLY);
  try {
    const schema = JSON.parse(await handle.readFile('utf8'));
    if (schema?.title !== expected) throw new TypeError('bundled plan create schema invalid');
    stdout.write(`${JSON.stringify(schema)}\n`);
    return 0;
  } finally {
    await handle.close();
  }
}

/**
 * `plan create --template --json`（a11・a17）。作者が書くkeyだけの最小のv5入力を出す。
 * 機械が決めるkey(project_id・plan_version・actor・recorded_at・input_digest・定数のkey・辺のproject_id/plan_key)は載せない。
 * plan_keyだけは、git repo内ならrepo root名から導いた値、repo外なら'main'。
 * 決定的で、storeを読まない。id・題名を書き換え、各taskの設計メモを書けば`plan create`が受理する。
 * 設計メモは空のまま出す: Latticeは自分でNO_PLANを書かず、写しただけの入力は欄名と促しで断られる。
 */
export const PLAN_CREATE_TEMPLATE = Object.freeze({
  schema: PURPOSE_CREATE_INPUT_SCHEMA,
  plan_key: 'main',
  phases: [
    { phase_id: 'p1', title: 'First phase' },
    { phase_id: 'p2', title: 'Second phase' },
  ],
  tasks: [
    // The author writes each memo (or NO_PLAN); Lattice never writes one (memo-no-fabrication).
    // kind is required: "task" for normal work, "bug" for bug/incident/rejection/vulnerability fixes.
    // purpose comes first (ADR 0208): the state the work achieves for the next task or the user, never the work steps (those are design_memo).
    { task_id: 't1', purpose: '', title: 'First task', kind: 'task', phase_id: 'p1', design_memo: '' },
    { task_id: 't2', purpose: '', title: 'Second task', kind: 'task', phase_id: 'p1', design_memo: '' },
    { task_id: 't3', purpose: '', title: 'Third task', kind: 'task', phase_id: 'p2', design_memo: '' },
  ],
  // from is the prerequisite; to starts after from is done.
  hard_dependencies: [{ from: { task_id: 't1' }, to: { task_id: 't3' } }],
});

export async function runPlanCreateTemplate({ stdout, cwd = process.cwd() }) {
  const repoRoot = resolveRepoRoot(cwd);
  const template = repoRoot === null ? PLAN_CREATE_TEMPLATE
    : { ...PLAN_CREATE_TEMPLATE, plan_key: identifierFromRepoRoot(repoRoot, 'main') };
  stdout.write(`${JSON.stringify(template)}\n`);
  return 0;
}

const PLAN_SHOW_RESULT_SCHEMA = 'lattice.plan_show_result.v1';

/**
 * `todo bindings`はcompile_binding付きtaskだけを投影するので、通常planでは空配列を返す。
 * それを見て「planが空だ」と誤読された実績があるため、plan本体（task・依存・phase・状態）を
 * 1コマンドで読める面を別に持つ。読み出しは既存store readerとtodo status projectionの
 * 再利用に留め、journalを独自に再実装しない。
 */
export async function runPlanShow({ cwd, planKey, stdout }) {
  const repoRoot = resolveRepoRoot(cwd);
  if (repoRoot === null) throw new TodoStoreError('REPO_UNRESOLVED', 'git_toplevel_unresolved');
  const store = await todoStoreForPlan({ repoRoot, planKey, store: await readTodoStore({ repoRoot }) });
  const member = store.members.find(({ descriptor }) => descriptor.plan_key === planKey);
  if (member === undefined) {
    // 既存read commands（independence compile等）と同じcode/reasonを踏襲する。
    // 未知のplan_keyを「store不整合」と同じ扱いにするのはこのCLI全体の既定であり、
    // ここだけ別codeへ逸れると呼び出し側の分岐が増える。
    throw new TodoStoreError('STORE_INCONSISTENT', 'plan_not_active', undefined, {
      plan_key: planKey, pointer: '<plan_key>',
      next_action: `'${planKey}' is not an active plan: run \`lattice todo status --json\` to list the active plan keys, then rerun \`lattice plan show <plan_key> --json\` with one of them.`,
    });
  }
  const { plan, tasks, phases } = member;
  const phaseInput = isPhaseTodoPlanSchema(plan.schema);
  const stateByTaskId = new Map(tasks.map((state) => [state.task_id, state]));
  // snapshot artifactの形式(v1にはphasesキーが無い)には縛られない導出ビューを読む
  // (readTodoStoreが常に member.phases として埋める。ADR 0147)。
  const phaseStatusById = new Map((phases ?? []).map((phase) => [phase.phase_id, phase.status]));

  // 依存の本数: このplanの中でそのtaskへ入ってくるhard_dependencies辺と、joinで
  // 合流するafter辺の合計。cross-plan参照は数えない（plan showは単一planの投影のため）。
  // retiredの端点を持つ辺は数えない（a13: retireは辺を除く。a18）。
  const retired = (ref) => ref.plan_key === planKey && stateByTaskId.get(ref.task_id)?.status === 'retired';
  const dependsOnCount = new Map(plan.tasks.map((task) => [task.task_id, 0]));
  for (const edge of plan.hard_dependencies) {
    if (edge.to.plan_key === planKey && dependsOnCount.has(edge.to.task_id)
      && !retired(edge.from) && !retired(edge.to)) {
      dependsOnCount.set(edge.to.task_id, dependsOnCount.get(edge.to.task_id) + 1);
    }
  }
  for (const join of plan.joins) {
    if (join.before.plan_key === planKey && dependsOnCount.has(join.before.task_id) && !retired(join.before)) {
      dependsOnCount.set(join.before.task_id,
        dependsOnCount.get(join.before.task_id) + join.after.filter((ref) => !retired(ref)).length);
    }
  }

  const binding = await (await import('./plan-backchain.mjs')).readPlanBackchainBinding({ repoRoot, plan }).catch(() => null);
  const goal = binding?.chain.goal ?? null;
  // F9: the goal is returned once at the top level, so the generated 機能契約 footer is not repeated in every memo (todo show/start keep it).
  const { localDesignMemo } = await import('./plan-backchain.mjs');
  const memoOf = (task) => (goal !== null && typeof task.design_memo === 'string' ? localDesignMemo(task.design_memo, binding.chain, task.task_id) : task.design_memo ?? null);
  const taskList = plan.tasks.map((task) => ({
    task_id: task.task_id,
    title: task.title,
    ...(task.kind === 'bug' ? { kind: 'bug' } : {}),
    lane: task.lane,
    phase_id: phaseInput ? task.phase_id : null,
    state: stateByTaskId.get(task.task_id).status,
    done_condition: task.done_condition ?? null,
    purpose: task.purpose ?? null,
    // a39: with design_memo, plan show holds every authored field a plan revise input needs.
    design_memo: memoOf(task),
    depends_on_count: dependsOnCount.get(task.task_id) ?? 0,
  }));

  const phaseList = phaseInput ? plan.phases.map((phase) => ({
    phase_id: phase.phase_id,
    title: phase.title,
    gate_policy: phase.gate_policy,
    predecessor_phase_ids: phase.predecessor_phase_ids,
    status: phaseStatusById.get(phase.phase_id) ?? null,
  })) : [];

  // dispatch形状はplan create時に既に計算している同じ関数を再利用する。
  // critical path長・frontier幅を独自に計算し直さない。
  const dispatchShape = computeTodoDispatchShapeForPlan({
    projectId: plan.project_id, planKey,
    taskIds: plan.tasks.map(({ task_id: taskId }) => taskId),
    hardDependencies: plan.hard_dependencies, joins: plan.joins,
  });

  const result = {
    schema: PLAN_SHOW_RESULT_SCHEMA,
    project_id: plan.project_id,
    plan_key: plan.plan_key,
    plan_version: plan.plan_version,
    plan_schema: plan.schema,
    has_phases: phaseInput,
    phases: phaseList,
    tasks: taskList,
    // a11: 辺の向きは from=前提、to=fromが終わってから始まる。planが持つとおりに出す。
    hard_dependencies: plan.hard_dependencies,
    joins: plan.joins,
    // ADR 0208: the one-line routes from every root task to the plan's goal tasks (live in-plan predecessor edges included).
    // F9: path nodes are already in tasks[]; only the task id and the one-line route (plus other routes' lines) are repeated.
    purpose_chains: derivePurposeChainRoots(plan, liveInPlanEdges(store, plan)).map(({ task_id: taskId, purpose_chain: chain }) => ({
      task_id: taskId, line: chain.line,
      ...(chain.additional_paths === undefined ? {} : { additional_lines: chain.additional_paths.map(({ line }) => line) }),
    })),
    phase_accept_dependencies: plan.phase_accept_dependencies ?? [],
    topology: {
      task_count: dispatchShape.task_count,
      critical_path_length: dispatchShape.critical_path_length,
      max_frontier_width: dispatchShape.max_frontier_width,
      serialization_ratio: dispatchShape.serialization_ratio,
    },
    // The goal bound by `plan backchain` (null when the plan has none or its binding is unreadable), so the next author starts from it.
    goal,
    ...(store.archived === true ? { archived: true } : {}),
    result_digest: '',
  };
  result.result_digest = resultDigest(result);
  stdout.write(`${JSON.stringify(result)}\n`);
  return 0;
}

export function projectStatusFailure({ cwd, stdout, cliVersion, error }) {
  if (error?.code === 'STRUCTURE_ARTIFACT_INVALID') {
    const payload = {
      schema: 'lattice.cli_error.v2', code: error.code,
      message: error.message ?? 'structure artifact invalid',
      detail: error.detail,
    };
    stdout.write(`${JSON.stringify(payload)}\n`);
    return 1;
  }
  const projectRootConflict = error?.code === 'PROJECT_ROOT_CONFLICT';
  const result = invalidStatus({
    cliVersion, repoRoot: resolveRepoRoot(cwd),
    reason: projectRootConflict
      ? 'project_root_conflict'
      : `status_internal_failure:${error?.constructor?.name ?? 'Error'}`,
    ...(projectRootConflict ? { nextAction: {
      command: 'lattice todo dashboard adopt --json', reason: 'project_root_conflict',
    } } : {}),
  });
  stdout.write(`${JSON.stringify(result)}\n`);
  return 1;
}

export function projectCliFailure(stderr, error, context = {}) {
  const code = publicRefusalCode(error?.code ?? 'INTERNAL_FAILURE', error?.detail?.reason);
  const message = error?.message ?? 'project command failed';
  const payload = {
    schema: 'lattice.cli_error.v2', code, message,
    detail: withRefusalGuidance({ code, message, detail: error?.detail }, { family: 'plan', ...context }),
  };
  stderr.write(`${JSON.stringify(payload)}\n`);
  return 1;
}

/**
 * `plan create|revise|backchain`の引数違反（exit 2）。usage文1行ではなく、直すflagと規則を
 * cli_error.v2で返す（u05）。`--json`必須のcommandで欠けていればそれを名指す。
 */
export function planArgumentFailure(stderr, args, spec) {
  const head = args.slice(0, 2);
  const explained = explainFlagCommand(args, head, spec)
    ?? (spec.booleans?.includes('json') ? { pointer: '--json', rule: 'flag_missing', expected: { type: 'boolean' } } : {});
  const message = 'plan_arguments_invalid';
  const payload = {
    schema: 'lattice.cli_error.v2', code: 'INVALID_ARGUMENTS', message,
    detail: withRefusalGuidance({ code: 'INVALID_ARGUMENTS', message,
      detail: { command: head.join(' '), arguments: args, ...explained } },
    { family: 'plan', command: head[1] }),
  };
  stderr.write(`${JSON.stringify(payload)}\n`);
  return 2;
}
