import { publication } from './plan-operation.mjs';
import { listTodoConnections, validateProspectiveEvent } from './todo-readiness.mjs';
import { resolveTodoActor } from './todo-authoring-input.mjs';
import { isTodoIdentifier, todoSelfDigest, todoTaskPin } from './todo-contracts.mjs';
import { appendTodoEvent, createTodoStoreWriter, TodoStoreError, projectTodoCrossPlanDependencies, readTodoStore, assertTodoPlanNotArchived } from './todo-store.mjs';
import { externalCycle, readTodoExternalChart, TODO_CHARTS_ROOT_ENV } from './todo-external.mjs';
import { TODO_PLAN_NOT_HERE, readTodoArchivedPlanOfChart } from './todo-archive-lookup.mjs';
import { dependencyNoteBody, todoUpdateNoteBody } from './todo-revision-note.mjs';
import { proposeFromText } from './todo-declaration.mjs';
import { readTodoStoreForReadiness } from './todo-cli-display.mjs';
import { headResolves } from './todo-cli-start.mjs';
import { declarationNextAction, declareTaskRow } from './todo-cli-witness.mjs';

const dependencyRef = (store, planKey, taskId) => ({
  project_id: store.project_id, plan_key: planKey, task_id: taskId });

/**
 * 同一plan内の依存の変更を軽量改訂として適用する(a14)。現行planから作った desired の辺だけを
 * 足す/外し、共有の applyPlanRevision(公開→履歴note→作業中taskの結び直し)に任せる。
 * 理由は plan の履歴noteに `dependency <operation> <from>→<to>: <reason>` として残る。
 */
async function dependencyRevision({
  repoRoot, env, store, member, operation, fromTaskId, toTaskId, reason, drop = [],
}) {
  const { applyPlanRevision, desiredFromPlan } = await import('./plan-revise.mjs');
  const planKey = member.plan.plan_key;
  const desired = desiredFromPlan(member.plan, { env });
  const from = dependencyRef(store, planKey, fromTaskId);
  const to = dependencyRef(store, planKey, toTaskId);
  desired.hard_dependencies = operation === 'connect'
    ? [...desired.hard_dependencies, { from, to }]
    : desired.hard_dependencies.filter((edge) => !(edge.from.task_id === fromTaskId
      && edge.to.task_id === toTaskId));
  let applied;
  try {
    applied = await applyPlanRevision({
      repoRoot, env, input: { schema: 'lattice.plan_revise_input.v1', desired }, drop,
      // A provider that already left the plan cannot carry a note; the downstream task does.
      notes: [{ task_id: member.plan.tasks.some(({ task_id: id }) => id === fromTaskId) ? fromTaskId : toTaskId,
        body: dependencyNoteBody(operation, fromTaskId, toTaskId, reason) }],
    });
  } catch (error) {
    // a18: the new edge closes a cycle; nothing stored is inconsistent, so name the edge and the path.
    if (operation === 'connect' && error instanceof TodoStoreError && error.detail?.reason === 'merged_cycle') {
      throw new TodoStoreError('DEPENDENCY_CYCLE', 'dependency_cycle', undefined, {
        from, to, cycle: error.detail.cycle ?? null });
    }
    throw error;
  }
  const result = {
    schema: 'lattice.todo_dependency_revision_result.v1', project_id: store.project_id,
    plan_key: planKey, operation, from, to, reason, actor: desired.actor,
    plan_version: applied.plan_version, revision_digest: applied.revision.revision_digest,
    rebound_task_ids: applied.rebound_task_ids,
    ...(applied.dropped_requirements === undefined ? {} : { dropped_requirements: applied.dropped_requirements }),
    ...(applied.advice === undefined ? {} : { advice: applied.advice }),
    result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

/**
 * `todo update`: a pending task's title and/or design memo, through the same light revision as `todo predecessor`
 * (every other task, edge, 接続 and in-progress actor is carried; a backchain-bound plan keeps its binding, so a later
 * `plan backchain --draft` stays valid; the memo given is the task's own text, the generated 機能契約 is appended again).
 */
export async function updateTask({ repoRoot, env, planKey, taskId, title, designMemo, reason }) {
  const blank = (value) => value !== undefined && value.trim() === '';
  if ((title === undefined && designMemo === undefined) || blank(title) || blank(designMemo)) {
    throw new TodoStoreError('INPUT_INVALID', 'todo_update_requires_field', undefined, {
      pointer: title === undefined ? '--design-memo' : '--title', plan_key: planKey, task_id: taskId,
      next_action: `lattice todo update --plan ${planKey} --task ${taskId} [--title <text>] [--design-memo <text>] --reason <text>: give at least one of --title or --design-memo, non-empty.` });
  }
  const store = await readTodoStore({ repoRoot });
  const member = store.members.find(({ plan }) => plan.plan_key === planKey);
  if (member === undefined) throw new TodoStoreError('STORE_INCONSISTENT', 'plan_not_active', undefined, { plan_key: planKey });
  if (!member.plan.tasks.some(({ task_id: id }) => id === taskId)) {
    throw new TodoStoreError('TASK_NOT_FOUND', 'task_not_found', undefined, { requested_task_id: taskId });
  }
  const status = member.tasks.find(({ task_id: id }) => id === taskId)?.status;
  if (status !== 'pending') {
    throw new TodoStoreError('TODO_TRANSITION_REFUSED', 'todo_update_requires_pending', undefined, {
      plan_key: planKey, task_id: taskId, status,
      next_action: status === 'in-progress'
        ? `${taskId} is in progress: record the change with \`lattice todo note --plan ${planKey} --task ${taskId}\`, or \`lattice todo retract --plan ${planKey} --task ${taskId} --reason <text>\` first and update it while it is pending.`
        : `${taskId} is ${status}: only a pending task is updated (\`lattice todo show --plan ${planKey} --task ${taskId} --json\`).` });
  }
  const { applyPlanRevision, desiredFromPlan } = await import('./plan-revise.mjs');
  const desired = desiredFromPlan(member.plan, { env });
  desired.tasks = desired.tasks.map((task) => (task.task_id !== taskId ? task
    : { ...task, ...(title === undefined ? {} : { title }), ...(designMemo === undefined ? {} : { design_memo: designMemo }) }));
  const applied = await applyPlanRevision({ repoRoot, env, input: { schema: 'lattice.plan_revise_input.v1', desired },
    notes: [{ task_id: taskId, body: todoUpdateNoteBody(taskId, reason) }] });
  const result = {
    schema: 'lattice.todo_update_result.v1', project_id: store.project_id, plan_key: planKey, task_id: taskId,
    updated: [...(title === undefined ? [] : ['title']), ...(designMemo === undefined ? [] : ['design_memo'])],
    reason, actor: desired.actor, unchanged: applied.revision === null,
    plan_version: applied.plan_version, revision_digest: applied.revision?.revision_digest ?? null,
    rebound_task_ids: applied.rebound_task_ids, ...(applied.advice === undefined ? {} : { advice: applied.advice }),
    result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

/**
 * ADR 0204: the functions the new task changes, written once now. The task is already added; nothing here can refuse the add,
 * so a failure comes back as `declaration` (`written: false`) and the same flags are given again to `witness declare`.
 * Without seeds the title and design memo are searched for names that exist in the code graph; those are proposed, never recorded.
 */
export async function declareOnAdd({ repoRoot, planKey, taskId, flags }) {
  const seeded = (value) => typeof value === 'string' || Array.isArray(value);
  if (!seeded(flags.owns) && !seeded(flags.reads)) {
    const proposed = await proposeFromText({ root: repoRoot, observable: headResolves(repoRoot), title: flags.title, memo: flags['design-memo'] });
    return { written: false, resolved: [], unresolved: [], malformed: [], proposed };
  }
  try {
    const { declaration } = await declareTaskRow({ repoRoot, planKey, taskId, flags, observable: headResolves(repoRoot) });
    // as witness declare: a row not written says what to correct and that the same flags go to `witness declare` (ADR 0204 §7.4)
    return declaration.written || declaration.malformed.length + declaration.unresolved.length === 0 ? declaration
      : { ...declaration, next_action: declarationNextAction(planKey, taskId, declaration) };
  } catch (error) {
    if (!(error instanceof TodoStoreError)) throw error;
    return { written: false, resolved: [], unresolved: [], malformed: [],
      refused: { code: error.code, ...error.detail } };
  }
}

/**
 * Plan create/revise input `tasks[].touches` (ADR 0204 §6): declared after the plan is written, one row per task through the same
 * path as `todo add`. A task's failure comes back under its id and never undoes the plan. → `{task_id: declaration}`, or null.
 * shortcut: one Resolve and one witness write per task; batch them when a plan routinely declares dozens of tasks.
 */
export async function declareTouches({ repoRoot, planKey, touches }) {
  if (touches.length === 0) return null;
  const declarations = {};
  for (const { task_id: taskId, owns, reads } of touches) {
    declarations[taskId] = await declareOnAdd({ repoRoot, planKey, taskId, flags: { owns, reads } });
  }
  return declarations;
}

const samePlanEdge = (member, fromTaskId, toTaskId) => member.plan.hard_dependencies.some((edge) => (
  edge.from.task_id === fromTaskId && edge.to.task_id === toTaskId));

/**
 * 開発中に発見した依存を接続する。同一planの辺はplan本体の軽量改訂(a14)、plan跨ぎは
 * consumer planのplan-scoped chainへ。
 */
export async function dependencyConnect(options) {
  const { repoRoot, env, fromProjectId = null, fromPlanKey, fromTaskId, toPlanKey, toTaskId, reason } = options;
  const store = await readTodoStore({ repoRoot });
  // xchart: --from-project omitted or this project = the in-chart routes below, unchanged.
  if (fromProjectId !== null && fromProjectId !== store.project_id) return dependencyConnectExternal({ ...options, store });
  if (fromPlanKey !== toPlanKey) return dependencyConnectLedger(options);
  const member = store.members.find(({ plan }) => plan.plan_key === fromPlanKey);
  const tasks = member?.plan.tasks ?? [];
  // 台帳経路と同じ事前検査(plan不在・task不在・自己辺・既存辺・完了済み終点)の拒否を保つ。
  if (member === undefined || !tasks.some(({ task_id: id }) => id === fromTaskId)
    || !tasks.some(({ task_id: id }) => id === toTaskId) || fromTaskId === toTaskId) {
    return dependencyConnectLedger(options);
  }
  // a28: an edge already in the plan body or the ledger is the requested state; nothing is added twice.
  if (samePlanEdge(member, fromTaskId, toTaskId) || liveLedgerEdge(store, options)) {
    return dependencyUnchanged(store, options);
  }
  if (member.tasks.find(({ task_id: id }) => id === toTaskId)?.status === 'done') {
    throw new TodoStoreError('DEPENDENCY_INVALID', 'dependency_target_terminal');
  }
  const { lightRevisionExpresses } = await import('./plan-revise.mjs');
  // 軽量改訂で表せないplan(create v1〜v3由来・源泉束縛・compile_binding付き)は、従来どおり台帳へ積む。
  if (!lightRevisionExpresses(member)) return dependencyConnectLedger(options);
  return dependencyRevision({
    repoRoot, env, store, member, operation: 'connect', fromTaskId, toTaskId, reason });
}

/** A live ledger edge with these endpoints (cross-plan, or an earlier same-plan connect). */
function liveLedgerEdge(store, { fromProjectId = null, fromPlanKey, fromTaskId, toPlanKey, toTaskId }) {
  return projectTodoCrossPlanDependencies(store.members).some((dependency) => (
    dependency.from.project_id === (fromProjectId ?? store.project_id) && dependency.from.plan_key === fromPlanKey && dependency.from.task_id === fromTaskId
    && dependency.to.plan_key === toPlanKey && dependency.to.task_id === toTaskId));
}

/** a28: connect of an existing edge succeeds unchanged, like a repeated done/block/retire (a12). */
function dependencyUnchanged(store, { fromProjectId = null, fromPlanKey, fromTaskId, toPlanKey, toTaskId }) {
  const from = { project_id: fromProjectId ?? store.project_id, plan_key: fromPlanKey, task_id: fromTaskId };
  const to = { project_id: store.project_id, plan_key: toPlanKey, task_id: toTaskId };
  const result = {
    schema: 'lattice.todo_dependency_unchanged_result.v1', project_id: store.project_id,
    operation: 'connect', from, to, unchanged: true,
    next_action: `${fromPlanKey}/${fromTaskId} -> ${toPlanKey}/${toTaskId} already exists; nothing was recorded`
      + ` (see \`lattice plan show ${toPlanKey} --json\`).`,
    result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

/** 台帳(cross_plan_dependency event)への接続。plan跨ぎの本線。 */
async function dependencyConnectLedger({
  repoRoot, env, fromPlanKey, fromTaskId, toPlanKey, toTaskId, reason,
}) {
  const store = await readTodoStore({ repoRoot });
  const dependencyMember = (planKey) => {
    const member = store.members.find(({ plan }) => plan.plan_key === planKey);
    if (member === undefined) {
      throw new TodoStoreError('DEPENDENCY_INVALID', 'dependency_plan_not_found', undefined, {
        plan_key: planKey,
      });
    }
    return member;
  };
  const source = dependencyMember(fromPlanKey);
  const target = dependencyMember(toPlanKey);
  const endpoints = { fromPlanKey, fromTaskId, toPlanKey, toTaskId };
  if (!source.plan.tasks.some(({ task_id: taskId }) => taskId === fromTaskId)) {
    throw new TodoStoreError('DEPENDENCY_INVALID', 'dependency_task_not_found', undefined, {
      plan_key: fromPlanKey, task_id: fromTaskId,
    });
  }
  if (!target.plan.tasks.some(({ task_id: taskId }) => taskId === toTaskId)) {
    throw new TodoStoreError('DEPENDENCY_INVALID', 'dependency_task_not_found', undefined, {
      plan_key: toPlanKey, task_id: toTaskId,
    });
  }
  if (liveLedgerEdge(store, endpoints)) return dependencyUnchanged(store, endpoints);
  const from = {
    project_id: store.project_id, plan_key: fromPlanKey, task_id: fromTaskId,
  };
  from.expected_topology_digest = todoTaskPin(from); // ADR 0206: the edge depends on its source task, not on the plan's other tasks
  const to = {
    project_id: store.project_id, plan_key: toPlanKey, task_id: toTaskId,
    expected_topology_digest: target.plan.topology_digest,
  };
  return appendLedgerEdge({ repoRoot, env, store, from, to, reason });
}

async function appendLedgerEdge({ repoRoot, env, store, from, to, reason }) {
  const { event } = await appendTodoEvent({
    validateProspectiveEvent,
    ...publication('event'), repoRoot, writer: createTodoStoreWriter({ caller: 'g5-authoring' }), planKey: to.plan_key,
    event: {
      kind: 'cross_plan_dependency', actor: resolveTodoActor(env), payload: { from, to, reason },
    },
  });
  const result = {
    schema: 'lattice.todo_dependency_connect_result.v1', project_id: store.project_id,
    from: event.payload.from, to: event.payload.to, reason: event.payload.reason,
    connected_by: event.actor, connected_at: event.recorded_at,
    event_digest: event.event_digest, plan_scoped_head_digest: event.event_digest,
    result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

/**
 * xchart: wait on a task of another chart. The other chart is read read-only (plan, task, topology, cycle);
 * the edge is the existing ledger event on this chart's to-plan, nothing is written there.
 */
async function dependencyConnectExternal({
  repoRoot, env, store, fromProjectId, fromPlanKey, fromTaskId, toPlanKey, toTaskId, reason,
}) {
  const target = store.members.find(({ plan }) => plan.plan_key === toPlanKey);
  if (target === undefined) {
    throw new TodoStoreError('DEPENDENCY_INVALID', 'dependency_plan_not_found', undefined, { plan_key: toPlanKey });
  }
  if (!target.plan.tasks.some(({ task_id: taskId }) => taskId === toTaskId)) {
    throw new TodoStoreError('DEPENDENCY_INVALID', 'dependency_task_not_found', undefined, {
      plan_key: toPlanKey, task_id: toTaskId,
    });
  }
  const endpoints = { fromProjectId, fromPlanKey, fromTaskId, toPlanKey, toTaskId };
  if (liveLedgerEdge(store, endpoints)) return dependencyUnchanged(store, endpoints);
  let other = await readTodoExternalChart(env, fromProjectId);
  // A predecessor in an archived plan is finished; only that plan is read, for its pin and cycle walk.
  if (!other.members.some(({ plan }) => plan.plan_key === fromPlanKey)) {
    const past = await readTodoArchivedPlanOfChart({ root: env[TODO_CHARTS_ROOT_ENV], projectId: fromProjectId,
      planKey: fromPlanKey }).catch((error) => {
      // its pin and cycle walk need the files: the typed answer, never "no such plan"
      if (Object.hasOwn(TODO_PLAN_NOT_HERE, error?.code)) throw error;
      return null;
    });
    if (past !== null) other = { ...other, members: [...other.members, ...past.members] };
  }
  const source = other.members.find(({ plan }) => plan.plan_key === fromPlanKey);
  if (source === undefined) {
    throw new TodoStoreError('DEPENDENCY_INVALID', 'dependency_plan_not_found', undefined, {
      project_id: fromProjectId, plan_key: fromPlanKey,
    });
  }
  if (!source.plan.tasks.some(({ task_id: taskId }) => taskId === fromTaskId)) {
    throw new TodoStoreError('DEPENDENCY_INVALID', 'dependency_task_not_found', undefined, {
      project_id: fromProjectId, plan_key: fromPlanKey, task_id: fromTaskId,
    });
  }
  const from = { project_id: fromProjectId, plan_key: fromPlanKey, task_id: fromTaskId,
    expected_topology_digest: source.plan.topology_digest };
  const to = { project_id: store.project_id, plan_key: toPlanKey, task_id: toTaskId,
    expected_topology_digest: target.plan.topology_digest };
  const cycle = await externalCycle({ env, fromStore: other, from, to, localStore: store });
  if (cycle !== null) {
    throw new TodoStoreError('DEPENDENCY_CYCLE', 'cross_plan_dependency_cycle', undefined, { from, to, cycle });
  }
  return appendLedgerEdge({ repoRoot, env, store, from, to, reason });
}

// connectの対。同一planでplan本体が持つ辺は軽量改訂で外し(a14)、それ以外は台帳の除去へ。
export async function dependencyDisconnect(options) {
  const { repoRoot, env, fromPlanKey, fromTaskId, toPlanKey, toTaskId, reason } = options;
  // xchart: --from-project equal to this project is the in-chart route.
  const fromProjectId = options.fromProjectId === null || options.fromProjectId === undefined
    || options.fromProjectId === (await readTodoStore({ repoRoot })).project_id ? null : options.fromProjectId;
  if (fromProjectId !== null) return dependencyDisconnectLedger({ ...options, fromProjectId });
  if (fromPlanKey === toPlanKey) {
    const store = await readTodoStore({ repoRoot });
    const member = store.members.find(({ plan }) => plan.plan_key === fromPlanKey);
    if (member === undefined) await assertTodoPlanNotArchived({ repoRoot, planKey: toPlanKey });
    else {
      const revision = { repoRoot, env, store, member, operation: 'disconnect', fromTaskId, toTaskId, reason };
      if (samePlanEdge(member, fromTaskId, toTaskId)) return dependencyRevision(revision);
      if (await staleRequirement(repoRoot, store, member, fromTaskId, toTaskId)) {
        return dependencyRevision({ ...revision, drop: [{ from: fromTaskId, to: toTaskId }] });
      }
    }
  }
  return dependencyDisconnectLedger(options);
}

/** No edge, join or ledger line P → T is left, yet the bound chain still has T requiring what P provides. */
async function staleRequirement(repoRoot, store, member, fromTaskId, toTaskId) {
  const planKey = member.plan.plan_key;
  const is = (ref, taskId) => ref.plan_key === planKey && ref.task_id === taskId;
  const fed = [...member.plan.joins.flatMap(({ after, before }) => after.map((from) => ({ from, to: before }))),
    ...projectTodoCrossPlanDependencies(store.members).filter(({ from }) => from.project_id === store.project_id)]
    .some(({ from, to }) => is(from, fromTaskId) && is(to, toTaskId));
  if (fed) return false;
  const { dropLostRequirements, readPlanBackchainBinding } = await import('./plan-backchain.mjs');
  const binding = await readPlanBackchainBinding({ repoRoot, plan: member.plan });
  if (binding === null) return false;
  return dropLostRequirements(binding.chain.features.map((feature) => ({ ...feature })),
    binding.chain.tasks.map((task) => ({ ...task })), [{ from: fromTaskId, to: toTaskId }]).length > 0;
}

// 誤って張った線の除去（tombstone）。端点で一意に生きた接続を特定し、
// その接続eventが積まれているplanのplan-scoped chainへ除去eventを積む。
async function dependencyDisconnectLedger({
  repoRoot, env, fromProjectId = null, fromPlanKey, fromTaskId, toPlanKey, toTaskId, reason,
}) {
  const store = await readTodoStore({ repoRoot });
  const live = projectTodoCrossPlanDependencies(store.members).filter((dependency) => (
    dependency.from.project_id === (fromProjectId ?? store.project_id) && dependency.from.plan_key === fromPlanKey && dependency.from.task_id === fromTaskId
    && dependency.to.plan_key === toPlanKey && dependency.to.task_id === toTaskId
  ));
  if (live.length === 0) {
    const from = { ...(fromProjectId === null ? {} : { project_id: fromProjectId }), plan_key: fromPlanKey, task_id: fromTaskId };
    const to = { plan_key: toPlanKey, task_id: toTaskId };
    if (fromPlanKey === toPlanKey && fromProjectId === null) {
      const member = store.members.find(({ plan }) => plan.plan_key === toPlanKey);
      const predecessors = (member?.plan.hard_dependencies ?? [])
        .filter((edge) => edge.to.task_id === toTaskId).map((edge) => edge.from.task_id).sort();
      throw new TodoStoreError('DEPENDENCY_NOT_FOUND', 'dependency_not_found', undefined, {
        from, to, predecessors,
        next_action: `${toPlanKey} has no dependency ${fromTaskId} -> ${toTaskId}`
          + ` (${toTaskId} depends on ${predecessors.length === 0 ? 'nothing in this plan' : predecessors.join(', ')});`
          + ` see \`lattice plan show ${toPlanKey} --json\`.`,
      });
    }
    throw new TodoStoreError('DEPENDENCY_NOT_FOUND', 'cross_plan_dependency_not_found', undefined, { from, to });
  }
  const [target] = live;
  const owner = store.members.find((member) => (member.plan_scoped?.events ?? [])
    .some((event) => event.event_digest === target.event_digest));
  const { event } = await appendTodoEvent({
    validateProspectiveEvent,
    ...publication('event'), repoRoot, writer: createTodoStoreWriter({ caller: 'g5-authoring' }), planKey: owner.plan.plan_key,
    event: {
      kind: 'cross_plan_dependency_removed', actor: resolveTodoActor(env),
      payload: { target_event_digest: target.event_digest, reason },
    },
  });
  const result = {
    schema: 'lattice.todo_dependency_disconnect_result.v1', project_id: store.project_id,
    from: target.from, to: target.to, reason,
    removed_event_digest: target.event_digest,
    disconnected_by: event.actor, disconnected_at: event.recorded_at,
    event_digest: event.event_digest,
    result_digest: '',
  };
  // Removing a ledger line inside one plan leaves the requirement; a second remove clears it.
  if (fromPlanKey === toPlanKey && fromProjectId === null) {
    const after = await readTodoStore({ repoRoot });
    const member = after.members.find(({ plan }) => plan.plan_key === toPlanKey);
    if (member !== undefined && await staleRequirement(repoRoot, after, member, fromTaskId, toTaskId)) {
      result.next_action = `${toPlanKey}/${toTaskId} still requires what ${fromTaskId} provides: run the same \`lattice todo predecessor remove\` again to drop it.`;
    }
  }
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

/** `dependency connect|disconnect` is an alias for one minor version: each run says which of the two commands replaces it. */
export function retiredDependencyCommand(stderr, operation, flags, result) {
  const edge = `--plan ${flags['to-plan']} --task ${flags['to-task']}`;
  const use = flags['from-project'] === undefined
    ? `lattice todo predecessor ${operation} ${edge} --after ${flags['from-plan']}/${flags['from-task']} --reason <text>`
    : `lattice todo connect condition ${operation} ${edge} --to task:${flags['from-project']}/${flags['from-plan']}/${flags['from-task']} --reason <text>`;
  stderr.write(`${JSON.stringify({ schema: 'lattice.todo_command_retired.v1', command: `todo dependency ${operation === 'add' ? 'connect' : 'disconnect'}`,
    still_works_until: 'the next minor version', use })}\n`);
  return result;
}

// 前工程 (`todo predecessor`) and 他条件に接続 (`todo connect condition`) are two commands with disjoint targets
// ([connect flow](../docs/architecture/dfd-connect.md)): each refuses the other's target and names the right command.

/** `<plan>/<task>` (this chart); `<project>/<plan>/<task>` or a `task:`/`schedule:` target are another chart or a schedule. */
export function parsePredecessorTarget(text, projectId) {
  if (typeof text !== 'string') return null;
  if (/^schedule:/u.test(text)) return { sameChart: false };
  const parts = text.replace(/^task:/u, '').split('/');
  if (parts.length < 2 || parts.length > 3 || !parts.every(isTodoIdentifier)) return null;
  const [owner, planKey, taskId] = parts.length === 3 ? parts : [projectId, ...parts];
  return { sameChart: owner === projectId, projectId: owner, planKey, taskId };
}

/** `task:<project>/<plan>/<task>` or `schedule:<id>` (id: printable ASCII, no spaces, <= 128). null when malformed (exit 2, pointer --to). */
export function parseConditionTarget(text, projectId) {
  if (typeof text !== 'string') return null;
  if (text.startsWith('schedule:')) {
    const id = text.slice('schedule:'.length);
    return /^[!-~]{1,128}$/u.test(id) ? { kind: 'schedule', id, ref: id } : null;
  }
  const parts = text.startsWith('task:') ? text.slice('task:'.length).split('/') : [];
  if (parts.length !== 3 || !parts.every(isTodoIdentifier)) return null;
  const [owner, planKey, taskId] = parts;
  return { kind: 'task', projectId: owner, planKey, taskId, ref: `${owner}/${planKey}/${taskId}`, sameChart: owner === projectId };
}

export async function predecessorChange({ repoRoot, env, operation, planKey, taskId, after, reason }) {
  const store = await readTodoStore({ repoRoot });
  const target = parsePredecessorTarget(after, store.project_id);
  if (target === null) {
    throw new TodoStoreError('DEPENDENCY_INVALID', 'predecessor_target_invalid', undefined, {
      after, next_action: 'Name the 前工程 as `<plan>/<task>`, a task on this chart (task ids: `lattice plan show <plan> --json`).' });
  }
  if (!target.sameChart) {
    throw new TodoStoreError('CONNECTION_INVALID', 'predecessor_target_not_same_chart', undefined, {
      after,
      next_action: `${after} is not a task on this chart, so it is a 接続, not a 前工程: \`lattice todo connect condition ${operation}`
        + ` --plan ${planKey} --task ${taskId} --to ${/^(task|schedule):/u.test(after) ? after : `task:${after}`} --reason <text>\`.`,
    });
  }
  const options = {
    repoRoot, env, fromProjectId: null, fromPlanKey: target.planKey, fromTaskId: target.taskId,
    toPlanKey: planKey, toTaskId: taskId, reason,
  };
  return operation === 'add' ? dependencyConnect(options) : dependencyDisconnect(options);
}

function connectionResult(store, { operation, planKey, taskId, target, event = null, unchanged = false, reason = null, evidence = null, next_action = null }) {
  const result = {
    schema: unchanged ? 'lattice.todo_connection_unchanged_result.v1' : 'lattice.todo_connection_result.v1',
    project_id: store.project_id, operation, plan_key: planKey, task_id: taskId,
    to: { kind: target.kind, ref: target.ref },
    ...(reason === null ? {} : { reason }), ...(evidence === null ? {} : { evidence }),
    ...(event === null ? { unchanged: true } : {
      event_digest: event.event_digest, recorded_at: event.recorded_at, actor: event.actor }),
    next_action,
    result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

/** Whether this plan's chain ever recorded a cross-chart edge to the target (a removed edge is not listed; a retried remove stays safe). */
function everConnected(member, taskId, target) {
  return (member.plan_scoped?.events ?? []).some((event) => event.kind === 'cross_plan_dependency'
    && event.payload?.to?.task_id === taskId && event.payload?.from?.project_id === target.projectId
    && event.payload?.from?.plan_key === target.planKey && event.payload?.from?.task_id === target.taskId);
}

/**
 * `todo connect condition add|remove|resolve`: a task on another chart, or a BellTeam schedule, as a 接続.
 * Every write is idempotent (a retry after an unknown outcome is safe): add of an open identical 接続, resolve of a
 * settled one and remove with nothing open answer `unchanged: true`; only a target never added is refused.
 */
export async function connectCondition({ repoRoot, env, operation, planKey, taskId, to, reason = null, message = null }) {
  const store = await readTodoStoreForReadiness({ repoRoot, env });
  const target = parseConditionTarget(to, store.project_id);
  const refuse = (code, why, detail) => new TodoStoreError(code, why, undefined, { to, ...detail });
  if (target.kind === 'task' && target.sameChart) {
    throw refuse('CONNECTION_INVALID', 'condition_target_same_chart', {
      next_action: `${target.planKey}/${target.taskId} is on this chart, so it is a 前工程, not a 接続: \`lattice todo predecessor ${operation === 'remove' ? 'remove' : 'add'}`
        + ` --plan ${planKey} --task ${taskId} --after ${target.planKey}/${target.taskId} --reason <text>\`.` });
  }
  const member = store.members.find(({ plan }) => plan.plan_key === planKey);
  if (member === undefined) throw new TodoStoreError('STORE_INCONSISTENT', 'plan_not_active', undefined, { plan_key: planKey });
  if (!member.plan.tasks.some(({ task_id: id }) => id === taskId)) {
    throw new TodoStoreError('TASK_NOT_FOUND', 'task_not_found', undefined, { requested_task_id: taskId });
  }
  const base = { operation, planKey, taskId, target };
  const addAgain = `lattice todo connect condition add --plan ${planKey} --task ${taskId} --to ${to} --reason <text>`;
  const notFound = () => refuse('CONNECTION_INVALID', 'connection_not_found', {
    next_action: `${planKey}/${taskId} has no 接続 to ${to}; add it with \`${addAgain}\` (list them with \`lattice todo show --plan ${planKey} --task ${taskId} --json\`, prerequisites.connections).` });
  if (target.kind === 'task') {
    if (operation === 'resolve') {
      throw refuse('CONNECTION_INVALID', 'condition_task_target_settles_itself', {
        next_action: `A 接続 to a task settles when ${target.ref} is done or retired; only \`schedule:<id>\` is resolved by hand.` });
    }
    const edge = { repoRoot, env, fromProjectId: target.projectId, fromPlanKey: target.planKey, fromTaskId: target.taskId,
      toPlanKey: planKey, toTaskId: taskId, reason };
    if (operation === 'add') return dependencyConnect(edge);
    try {
      return await dependencyDisconnect(edge);
    } catch (error) {
      if (error?.code !== 'DEPENDENCY_NOT_FOUND') throw error;
      if (!everConnected(member, taskId, target)) throw notFound();
      return connectionResult(store, { ...base, unchanged: true, next_action: `${to} is already removed; nothing was recorded.` });
    }
  }
  // Store is idempotent (appendTodoEvent answers `unchanged`), so no pre-check; the newest entry for this ref names the target.
  const shown = listTodoConnections(store, planKey, taskId)
    .filter((entry) => entry.kind === 'schedule' && entry.ref === target.id)
    .sort((left, right) => (left.since < right.since ? 1 : left.since > right.since ? -1 : 0))[0] ?? null;
  if (operation !== 'add' && shown === null) throw notFound();
  const event = {
    add: { kind: 'connection_added', payload: { task_id: taskId, to: { kind: 'schedule', id: target.id }, reason } },
    remove: { kind: 'connection_removed', payload: { target_event_digest: shown?.event_digest, reason } },
    resolve: { kind: 'connection_resolved', payload: { target_event_digest: shown?.event_digest, evidence: message } },
  }[operation];
  const recorded = await appendTodoEvent({
    validateProspectiveEvent, repoRoot, writer: createTodoStoreWriter({ caller: 'g5-authoring' }), planKey,
    event: { ...event, actor: resolveTodoActor(env) },
  });
  if (recorded.unchanged === true) {
    return connectionResult(store, { ...base, unchanged: true, next_action: `${to} is already ${{ add: 'connected', remove: 'removed', resolve: 'settled' }[operation]}; nothing was recorded.` });
  }
  return connectionResult(store, { ...base, event: recorded.event, reason, evidence: message,
    next_action: operation === 'add'
      ? `${planKey}/${taskId} cannot start until ${to} settles; the schedule's command settles it with \`lattice todo connect condition resolve\`.`
      : null });
}
