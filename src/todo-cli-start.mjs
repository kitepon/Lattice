import { publication } from './plan-operation.mjs';
import { readTaskBackchainContext } from './plan-backchain.mjs';
import { resolveTodoActor } from './todo-authoring-input.mjs';
import { TODO_DESIGN_MEMO_PROMPT, todoSelfDigest } from './todo-contracts.mjs';
import { appendTodoEvent, createTodoStoreWriter, TodoStoreError, readTodoIndependenceArtifact, readTodoStore, readTodoStructureBinding, readTodoStructureSource, resolveTodoStartRetractionBinding, readTodoWitnessSet, readTodoChartMeta } from './todo-store.mjs';
import { readTodoStructureState } from './todo-structure-store.mjs';
import { withStartRetractionGuard } from './runtime-pull-intake.mjs';
import { TODO_STATUS_DISPATCH_ONLY, projectTodoStatus } from './todo-status.mjs';
import { isTodoIndependenceLegacyMarker } from './todo-independence-contracts.mjs';
import { projectIndependenceFrontier } from './todo-independence.mjs';
import { selectIndependenceGuidance, todoIndependenceGuidance, scopeExpansionRecommendations } from './todo-independence-guidance.mjs';
import { readTodoExternalTasks } from './todo-external.mjs';
import { readTodoNoteContext } from './todo-note-store.mjs';
import { relationView } from './todo-judgment.mjs';
import { readTodoTaskRelations } from './todo-relation-store.mjs';
import { planSplitHold, splitGuide } from './todo-split-start.mjs';
import { cutCost } from './function-split-verify.mjs';
import { taskBriefings } from './todo-join-briefing.mjs';
import { readTodoStoreForReadiness, toReadinessView } from './todo-cli-display.mjs';
import { changedPathsSince, currentHeadSha } from './todo-cli-git.mjs';
import { externalValidator } from './todo-cli-guidance.mjs';
import { mutate, retireTask, unchangedTransition } from './todo-cli-mutate.mjs';
import { declareTaskRow } from './todo-cli-witness.mjs';

async function startStructureContext({ repoRoot, store, planKey, taskId }) {
  const member = store.members.find(({ descriptor }) => descriptor.plan_key === planKey);
  if (member === undefined) throw new TodoStoreError('STORE_INCONSISTENT', 'plan_not_active');
  const source = await readTodoStructureSource({ repoRoot, planKey });
  const binding = await readTodoStructureBinding({
    repoRoot, planKey, planVersion: member.plan.plan_version,
  });
  if (source === null || binding === null) return {
    status: 'not_enabled', enabled: false, freshness: null, stale_reasons: [],
    structure_set_digest: null, task: null, next_actions: [],
  };
  if (source.structure_set_digest !== binding.structure_set_digest) {
    return {
      status: 'unreadable', enabled: true, freshness: 'stale',
      stale_reasons: ['enabled_structure_source_unreadable'],
      structure_set_digest: source.structure_set_digest,
      task: null,
      next_actions: [`lattice todo structure compile --plan ${planKey} --input <file>`],
    };
  }
  const task = source.tasks.find(({ task_id: id }) => id === taskId);
  if (task === undefined) {
    return {
      status: 'unreadable', enabled: true, freshness: 'stale',
      stale_reasons: ['enabled_structure_task_missing'],
      structure_set_digest: source.structure_set_digest,
      task: null,
      next_actions: [`lattice todo structure compile --plan ${planKey} --input <file>`],
    };
  }
  const state = await readTodoStructureState({ repoRoot, store, planKey });
  return {
    status: 'available', enabled: true, freshness: state.status,
    stale_reasons: state.stale_reasons,
    structure_set_digest: source.structure_set_digest,
    task: structuredClone(task),
    next_actions: task.applicability === 'graph'
      ? [
        `lattice todo structure realize --plan ${planKey} --task ${taskId} --planned`,
        `lattice todo structure realize --plan ${planKey} --task ${taskId} --realized <actual-structure.json>`,
      ]
      : [],
  };
}

export function designMemoProjection(task) {
  if (typeof task.design_memo === 'string') {
    // 書かれたmemo（NO_PLANを含む）には促しを繰り返さない（a27）。促しは欠けたmemoにだけ要る。
    return { status: 'available', markdown: task.design_memo, prompt: null };
  }
  return { status: 'missing_legacy', markdown: null, prompt: TODO_DESIGN_MEMO_PROMPT };
}

/**
 * 着手しようとしているtaskについて、記録済みの独立性から助言を組む（ADR 0128 Decision 5）。
 *
 * どの ready を取るかは助言のまま。記録があるのに対象工程が未検証なら呼び出し側が
 * start を拒否する（ADR 0182）。助言を計算できない状況——git HEADが読めない等——は
 * silent degradeせず、呼び出し側でstart自体を止める。
 */
async function startAdvisory({ repoRoot, store, projection, planKey, taskId }) {
  // u03 B16/B7: an unreadable record or an unresolved HEAD makes the record unusable for this
  // start; the start is recorded with the no-record advisory and a warning naming why.
  let unusable = null;
  let artifact = null;
  let currentBaseSha = null;
  try {
    artifact = await readTodoIndependenceArtifact({ repoRoot, store, planKey });
    if (artifact !== null) currentBaseSha = currentHeadSha(repoRoot);
  } catch (error) {
    if (!['INDEPENDENCE_ARTIFACT_INVALID', 'INDEPENDENCE_BASE_UNRESOLVED'].includes(error?.code)) throw error;
    unusable = error.code === 'INDEPENDENCE_ARTIFACT_INVALID' ? 'independence_record_unreadable' : 'git_head_unresolved';
    process.emitWarning(`todo start: independence record not used (${unusable}: ${error.detail?.reason ?? error.message})`,
      { code: 'LATTICE_START_INDEPENDENCE_UNUSABLE' });
    artifact = null;
  }
  // 調整方式の宣言（ob03）。未宣言はnullで、「まだ選んでいない」を意味する。
  const coordinationMode = store.members
    .find(({ descriptor }) => descriptor.plan_key === planKey)?.coordination?.mode ?? null;
  if (artifact === null && unusable === null && await declaredWithoutHead({ repoRoot, planKey, taskId })) {
    // declare-without-git: the row is recorded but a Store root with no commit cannot be observed.
    // Declared, never "safe": coverage says so and gate 1 lets the declared task start.
    return {
      coverage: 'declared_unobserved',
      drift_intersecting: null,
      conflicts_with_active: [],
      scope_expansion_recommendations: [],
      uncovered_active_task_ids: projection.active_set
        .filter((task) => task.plan_key === planKey).map(({ task_id: id }) => id),
      self_unknowns: [{ kind: 'observation_unavailable', ref: 'git_head_unresolved' }],
      guidance: todoIndependenceGuidance('independence_declared_unobserved', { planKey }),
    };
  }
  if (artifact === null) {
    // 記録が無ければ鮮度を語る相手がいない。HEADを要求すると、commitがまだ無いrepoで
    // 「判定できない」でなく「startできない」になってしまう。
    return {
      coverage: 'missing',
      drift_intersecting: null,
      conflicts_with_active: [],
      scope_expansion_recommendations: [],
      uncovered_active_task_ids: projection.active_set
        .filter((task) => task.plan_key === planKey).map(({ task_id: id }) => id),
      self_unknowns: [{ kind: 'witness_missing', ref: unusable ?? 'no_independence_record' }],
      guidance: selectIndependenceGuidance({
        coverage: 'missing', taskDeclared: false, taskStale: false, coordinationMode, planKey,
      }),
    };
  }
  const changedPaths = artifact.base_sha !== null && artifact.base_sha !== currentBaseSha
    ? changedPathsSince(repoRoot, artifact.base_sha) : null;
  const member = store.members.find(({ descriptor }) => descriptor.plan_key === planKey);
  const projected = projectIndependenceFrontier({
    artifact,
    readyTaskIds: projection.next_ready
      .filter((task) => task.plan_key === planKey).map(({ task_id: id }) => id),
    activeTaskIds: projection.active_set
      .filter((task) => task.plan_key === planKey).map(({ task_id: id }) => id),
    plan: member?.plan ?? { plan_version: null, topology_digest: null },
    currentBaseSha,
    changedPaths,
  });
  const selfUnknowns = projected.frontier.unknown
    .find((entry) => entry.task_id === taskId)?.unknowns ?? [];
  const conflictsWithActive = projected.frontier.conflicts_with_active
    .filter((entry) => entry.ready_task_id === taskId)
    .map((entry) => ({
      active_task_id: entry.active_task_id,
      type: entry.type,
      detail: entry.detail,
      kind: entry.kind,
      severability: entry.severability,
    }));
  const readyConflict = projected.frontier.serialize_pairs
    .find((pair) => pair.task_ids.includes(taskId)) ?? null;
  const declared = !selfUnknowns.some(({ kind }) => kind === 'witness_missing');
  return {
    coverage: projected.coverage,
    drift_intersecting: projected.drift === null
      ? null : projected.drift.intersecting_task_ids.includes(taskId),
    conflicts_with_active: conflictsWithActive,
    scope_expansion_recommendations: scopeExpansionRecommendations(
      Array.isArray(artifact.scope_expanded) ? artifact.scope_expanded : [],
    ).filter(({ task_id: expandedTaskId }) => expandedTaskId === taskId),
    uncovered_active_task_ids: projected.uncovered_active_task_ids,
    self_unknowns: selfUnknowns,
    guidance: selectIndependenceGuidance({
      coverage: projected.coverage,
      taskDeclared: declared,
      taskStale: selfUnknowns.some(({ kind }) => kind === 'record_stale'),
      contractSuperseded: isTodoIndependenceLegacyMarker(artifact),
      conflictWithActive: conflictsWithActive[0]?.severability ?? null,
      conflictBetweenReady: readyConflict?.severability ?? null,
      verdictsAbsent: selfUnknowns.some(({ kind }) => kind === 'plan_verdicts_absent'),
      coordinationMode, planKey,
    }),
  };
}

export async function startTask({
  repoRoot, env, planKey, taskId, overrideReason, store: preWrite = null,
}) {
  const store = preWrite ?? await readTodoStoreForReadiness({ repoRoot, env });
  // startはready判定にしかprojectionを使わず、resultを出力しない。
  const projection = projectTodoStatus(store, TODO_STATUS_DISPATCH_ONLY);
  const readyTask = projection.next_ready.find((task) => (
    task.plan_key === planKey && task.task_id.toLowerCase() === taskId.toLowerCase()
  ));
  // u03 B8: `--parallel-frontier` is a policy flag; on a non-ready target it is simply ignored.
  const member = store.members.find(({ descriptor }) => descriptor.plan_key === planKey);
  if (member === undefined) throw new TodoStoreError('STORE_INCONSISTENT', 'plan_not_active');
  const taskMatches = member.plan.tasks.filter(({ task_id: candidate }) => (
    candidate.toLowerCase() === taskId.toLowerCase()
  ));
  if (taskMatches.length === 0) {
    throw new TodoStoreError('TASK_NOT_FOUND', 'task_not_found', undefined, {
      requested_task_id: taskId,
    });
  }
  if (taskMatches.length > 1) {
    throw new TodoStoreError('TASK_ID_AMBIGUOUS', 'task_id_case_ambiguous', undefined, {
      requested_task_id: taskId,
      matching_task_ids: taskMatches.map(({ task_id: candidate }) => candidate).sort(),
    });
  }
  const resolvedTaskId = readyTask?.task_id ?? taskMatches[0].task_id;
  const unchanged = await unchangedTransition(store, { env, planKey, taskId: resolvedTaskId, kind: 'start' });
  if (unchanged !== null) return unchanged;
  // noteはjournal appendより前に読む。壊れていてもstartは通す（ADR 0166 / 0181）。
  let noteContext;
  try {
    ({ context: noteContext } = await readTodoNoteContext({
      repoRoot, store, planKey, taskId: resolvedTaskId,
    }));
  } catch (error) {
    if (!['NOTE_LOG_CORRUPT', 'NOTE_PROJECTION_INVALID'].includes(error?.code)) {
      throw error;
    }
    noteContext = {
      schema: 'lattice.todo_note_context.unreadable.v1',
      project_id: member.plan.project_id,
      plan_key: planKey,
      task_id: resolvedTaskId,
      code: error.code,
      reason: error.detail?.reason ?? 'note_context_unreadable',
      next_action: `lattice todo note list --plan ${planKey} --json`,
    };
  }
  // 助言はjournalへ書く前に確定させる。助言はstartを止めない（u03 B1–B6）。
  const startAdvice = await startAdvisory({
    repoRoot, store, projection, planKey, taskId: resolvedTaskId,
  });
  const got = await readTaskRelations({ repoRoot, planKey, taskId: resolvedTaskId });
  const relations = relationsFrom(resolvedTaskId, got);
  const advisory = relations === null ? startAdvice : { ...startAdvice, relations };
  // ADR 0205 §1: a held task never reaches the gates; --override-reason (witness or enforced) starts it as today.
  if (readyTask !== undefined) {
    const held = await holdForSplit({ repoRoot, env, member, planKey, taskId: resolvedTaskId, read: got.read ?? null, overrideReason });
    if (held !== null) return held;
  }
  if (member.coordination?.mode === 'enforced' && !(await noCodeTask({ repoRoot, member, taskId: resolvedTaskId }))) {
    enforcedStartGate({ advisory, planKey, taskId: resolvedTaskId, overrideReason });
  }
  const structureContext = await startStructureContext({
    repoRoot, store, planKey, taskId: resolvedTaskId,
  });
  // u03 A88: feature context is advisory; an unusable backchain degrades to the v5 result.
  let featureContext = null;
  try {
    featureContext = await readTaskBackchainContext({
      repoRoot, plan: member.plan, taskId: resolvedTaskId,
    });
  } catch (error) {
    if (error?.code !== 'PLAN_BACKCHAIN_INVALID') throw error;
    process.emitWarning(`todo start: backchain not used (${error.detail?.reason ?? error.message}: ${error.detail?.pointer ?? ''})`,
      { code: 'LATTICE_START_BACKCHAIN_UNUSABLE' });
  }
  let post = null;
  const readAfter = () => post ??= readTodoStore({ repoRoot });
  const started = await mutate({ repoRoot, readAfter, env, planKey, taskId: resolvedTaskId, kind: 'start',
    payload: { override_reason: overrideReason }, advisory, noteContext,
    structureContext, featureContext, externalTasks: store.external_tasks ?? [] });
  return withJoinBriefing({ repoRoot, env, readAfter, planKey, taskId: resolvedTaskId, started: await withSplitGuide({ repoRoot, member, planKey, taskId: resolvedTaskId, started }) });
}

/** j3: a join-point / goal task gets its fail-open briefing on start (advice only: nothing here can refuse the start). */
async function withJoinBriefing({ repoRoot, env, readAfter, planKey, taskId, started }) {
  if (started.kind !== 'start') return started;
  const store = await readAfter().then((after) => toReadinessView(after, { repoRoot, env })).catch(() => null);
  const briefings = store === null ? {} : await taskBriefings({ repoRoot, store, planKey, taskId, goal: true });
  if (Object.keys(briefings).length === 0) return started;
  const { result_digest: _digest, ...rest } = started;
  const result = { ...rest, ...briefings, result_digest: '' };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

/**
 * ADR 0205 §1 (b4): `todo start T` writes a function an in-progress task of another lane writes → add S (or join the open S on
 * that function) in one revision and keep T pending. null = start as today: no such overlap, no lane, override, a conversation
 * plan, or a plan a light revision cannot take (an unknown state is not dangerous: the warning names it, nothing is refused).
 */
async function holdForSplit({ repoRoot, env, member, planKey, taskId, read, overrideReason }) {
  if (overrideReason !== null || member.coordination?.mode === 'conversation') return null;
  const hold = planSplitHold({ member, taskId, read });
  if (hold === null) return null;
  const { applyPlanRevision, desiredFromPlan, lightRevisionExpresses } = await import('./plan-revise.mjs');
  const unsupported = (reason) => { process.emitWarning(`todo start: split not used (${reason})`, { code: 'LATTICE_START_SPLIT_UNSUPPORTED' }); return null; };
  if (!lightRevisionExpresses(member)) return unsupported('split_unsupported: the plan cannot take a light revision');
  const desired = desiredFromPlan(member.plan, { env });
  const ref = (id) => ({ project_id: member.plan.project_id, plan_key: planKey, task_id: id });
  desired.tasks = [...desired.tasks, ...hold.tasks];
  desired.hard_dependencies = [...desired.hard_dependencies, ...hold.edges.map(({ from, to }) => ({ from: ref(from), to: ref(to) }))];
  let applied;
  try {
    applied = await applyPlanRevision({ repoRoot, env, input: { schema: 'lattice.plan_revise_input.v1', desired },
      notes: hold.notes, splitMarks: hold.marks });
  } catch (error) {
    if (error?.detail?.reason === 'plan_revise_split_unsupported') {
      return unsupported('split_unsupported: the plan is bound to a feature chain');
    }
    throw error;
  }
  const lanes = hold.splits.map(({ task_id: id }) => [...hold.tasks, ...member.plan.tasks].find(({ task_id: other }) => other === id)?.lane);
  const result = { schema: 'lattice.todo_start_split_result.v1', project_id: member.plan.project_id, plan_key: planKey,
    plan_version: applied.plan_version, task_id: taskId, status: 'pending', splits: hold.splits,
    next_action: `wait: ${hold.splits.map(({ task_id: id }, index) => `${id} is in lane ${lanes[index]}`).join('; ')}; the chart offers ${taskId} again when every split it waits on is done or withdrawn.`,
    result_digest: '' };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

/** What the function-split commands need from this module: retire a task, and declare a row again (resolved at HEAD). */
export const splitDeps = (repoRoot, planKey) => ({
  retire: (options) => retireTask(options),
  // strict: the cut must be on HEAD (ADR 0205 §5); the new-name rule (ADR 0204 §7) is for a member's own declare/add.
  declareRow: ({ taskId, flags }) => declareTaskRow({ repoRoot, planKey, taskId, flags, observable: headResolves(repoRoot), strict: true }),
});

/** ADR 0205 §3: starting the split task S shows the worker its members, the size of the cut and what to do (no member rule exists). */
async function withSplitGuide({ repoRoot, member, planKey, taskId, started }) {
  const mark = member.plan.tasks.find(({ task_id: id }) => id === taskId)?.function_split ?? null;
  if (mark === null || started.kind !== 'start') return started;
  const cost = await cutCost({ repoRoot, target: { path: mark.path, symbol: mark.symbol }, memberTaskIds: mark.members })
    .catch(() => ({ profile: null, reasons: ['cut_cost_failed'] }));
  const { result_digest: _digest, ...rest } = started;
  const result = { ...rest, function_split: { path: mark.path, symbol: mark.symbol, members: mark.members, cut_cost: cost,
    guide: splitGuide({ planKey, taskId, mark }) }, result_digest: '' };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

/**
 * a5c/a5d: the open function-level relations of one task, for `todo start` and `todo show` (ADR 0204 §5). One call reads the
 * plan's summary and this task's own small file, never the history (ADR 0203, a4c).
 * → null when the plan has none (the field is then left out), else `{open: [relationView], plan_relation_count, unresolved_count,
 * head_sha}`; an unreadable record is named, never refused: an unknown state is not dangerous.
 */
export async function taskRelations({ repoRoot, planKey, taskId }) {
  return relationsFrom(taskId, await readTaskRelations({ repoRoot, planKey, taskId }));
}

/** `{read}` (null = the plan has none) or `{unreadable}`: `todo start` keeps the raw read for the split check. */
async function readTaskRelations({ repoRoot, planKey, taskId }) {
  try {
    return { read: await readTodoTaskRelations({ repoRoot, planKey, taskId }) };
  } catch (error) {
    return { unreadable: error?.detail?.reason ?? error?.code ?? 'relations_unreadable' };
  }
}

function relationsFrom(taskId, { read = null, unreadable = null }) {
  if (unreadable !== null) return { unreadable };
  if (read === null) return null;
  return { open: read.open.map((relation) => relationView(taskId, relation)),
    plan_relation_count: read.relation_count, unresolved_count: read.unresolved_count, head_sha: read.head_sha };
}

/** declare-without-git: HEAD does not resolve (no commit) and the plan's witness set records this task's row. */
async function declaredWithoutHead({ repoRoot, planKey, taskId }) {
  if (headResolves(repoRoot)) return false;
  const recorded = await readTodoWitnessSet({ repoRoot, planKey }).catch(() => null);
  return recorded?.plan_key === planKey && Object.hasOwn(recorded.manual_witness, taskId);
}

export function headResolves(repoRoot) {
  try {
    currentHeadSha(repoRoot);
    return true;
  } catch (error) {
    if (error?.code === 'INDEPENDENCE_BASE_UNRESOLVED') return false;
    throw error;
  }
}

const declareCommand = (planKey, taskId) => `lattice todo independence witness declare --plan ${planKey} --task ${taskId}`
  + ' --owns <path>#<function>[,...] [--reads <path>#<function>,...] [--writes <path>,...]'
  + ' (a path alone only for a file with no functions or a new file)';

/**
 * g3: a task in a lane the host marked `no_code_lanes` (`chart set --no-code-lane`) touches no code, so gates 1–3 do not apply:
 * it counts as declared with an empty boundary and can neither conflict nor go stale. Lattice names no lane itself.
 * An unreadable chart meta means no lane is marked (the gates apply).
 */
async function noCodeTask({ repoRoot, member, taskId }) {
  const { lane, function_split: split } = member.plan.tasks.find(({ task_id: id }) => id === taskId) ?? {};
  // ADR 0205 §3: a split task overlaps its own members by construction and carries no witness row.
  if (split) return true;
  return (await readTodoChartMeta({ repoRoot }).catch(() => null))?.no_code_lanes?.includes(lane) ?? false;
}

/** ADR 0200 gates 1–3: an enforced plan does not start undeclared, stale or conflicting work. Reads the advisory only. */
function enforcedStartGate({ advisory, planKey, taskId, overrideReason }) {
  const unknown = (kind) => advisory.self_unknowns.some((entry) => entry.kind === kind);
  const refuse = (reason, detail) => {
    throw new TodoStoreError('TODO_TRANSITION_REFUSED', reason, undefined, { plan_key: planKey, task_id: taskId, ...detail });
  };
  if (advisory.coverage === 'missing' || unknown('witness_missing')) {
    refuse('enforced_witness_undeclared', { next_action: `Declare the functions ${taskId} touches, then start again: \`${declareCommand(planKey, taskId)}\`.` });
  }
  if (advisory.drift_intersecting === true || unknown('record_stale')) {
    refuse('enforced_witness_stale', { next_action: `Main changed under ${taskId}'s declared files since the check: declare them again (it recompiles), then start: \`${declareCommand(planKey, taskId)}\`.` });
  }
  if (advisory.conflicts_with_active.length > 0 && overrideReason === null) {
    const active = advisory.conflicts_with_active.map(({ active_task_id: id }) => id);
    refuse('enforced_conflict_with_active', { conflicts_with_active: advisory.conflicts_with_active,
      next_action: `${taskId} overlaps in-progress ${active.join(', ')}: make it a 前工程 with \`lattice todo predecessor add --plan ${planKey} --task ${taskId} --after ${planKey}/${active[0]} --reason <text>\`,`
        + ` or start anyway with \`lattice todo start --plan ${planKey} --task ${taskId} --override-reason <text>\` (the reason is recorded).` });
  }
}

// plan改訂でcarryされたin-progress ToDoの再束縛入口（ADR 0191）。task状態・開始時刻は
// 変えず、現plan_version・現actorのstart束縛だけをjournalへ積む。runtime intakeは
// literal startだけを束縛に使いcarryを推定しないため、改訂を跨いだ進行中工程の
// 再開はこの入口だけが正規経路になる。advisory・independence gateは初回startで
// 済んでいるため再適用しない。
// actor: 改訂が運ぶstartの記録者。渡せば現在の席でなくその記録者でrebind startを積む（a16）。
export async function rebindStart({ repoRoot, env, planKey, taskId, reason, actor = null }) {
  const store = await readTodoStore({ repoRoot });
  const member = store.members.find(({ descriptor }) => descriptor.plan_key === planKey);
  if (member === undefined) throw new TodoStoreError('STORE_INCONSISTENT', 'plan_not_active');
  const task = member.tasks.find(({ task_id: candidate }) => candidate === taskId);
  if (task === undefined) {
    throw new TodoStoreError('TASK_NOT_FOUND', 'task_not_found', undefined, {
      requested_task_id: taskId,
    });
  }
  if (task.status !== 'in-progress') {
    throw new TodoStoreError('TASK_START_BINDING_UNSUPPORTED', 'rebind_requires_in_progress', undefined, {
      task_id: taskId, status: task.status,
    });
  }
  let noteContext;
  try {
    ({ context: noteContext } = await readTodoNoteContext({ repoRoot, store, planKey, taskId }));
  } catch (error) {
    if (!['NOTE_LOG_CORRUPT', 'NOTE_PROJECTION_INVALID'].includes(error?.code)) throw error;
    noteContext = {
      schema: 'lattice.todo_note_context.unreadable.v1',
      project_id: member.plan.project_id,
      plan_key: planKey,
      task_id: taskId,
      code: error.code,
      reason: error.detail?.reason ?? 'note_context_unreadable',
      next_action: `lattice todo note list --plan ${planKey} --json`,
    };
  }
  return mutate({
    repoRoot, env, planKey, taskId, kind: 'start',
    payload: { start_mode: 'rebind', reason }, noteContext, actor,
  });
}

/**
 * perf-rebind: rebind every carried in-progress task after a revision with the same start event and validator as
 * `rebindStart`, but one store read and one external-chart read for all of them (the caller has the store and drops the
 * per-task result, so no per-task store or note-context read). Each event is still its own locked append, so a
 * refusal names its task. `tasks: [{task_id, actor}]`; calls `onFailure(taskId, error)` and stops at the first refusal.
 */
export async function rebindCarriedStarts({ repoRoot, env, store, planKey, tasks, reason, onFailure }) {
  if (tasks.length === 0) return;
  const validator = externalValidator((await readTodoExternalTasks(store, env)).external_tasks);
  const writer = createTodoStoreWriter({ caller: 'g5-authoring' });
  for (const { task_id: taskId, actor } of tasks) {
    try {
      await appendTodoEvent({ ...publication('rebind', taskId), validateProspectiveEvent: validator, repoRoot, writer, planKey,
        event: { kind: 'start', task_id: taskId, actor: actor ?? resolveTodoActor(env),
          payload: { start_mode: 'rebind', reason } } });
    } catch (error) {
      onFailure(taskId, error);
    }
  }
}

export async function retractStart({ repoRoot, env, planKey, taskId, reason, store: preWrite = null }) {
  const store = preWrite ?? await readTodoStore({ repoRoot });
  const binding = resolveTodoStartRetractionBinding(store, { planKey, taskId });
  return withStartRetractionGuard({
    repoRoot,
    planKey,
    taskId: binding.task_id,
    activationEventDigest: binding.activation_event_digest,
    action: () => mutate({
      repoRoot, env, planKey, taskId: binding.task_id, kind: 'start_retracted',
      payload: { reason, target_start_digest: binding.activation_event_digest },
    }),
  });
}
