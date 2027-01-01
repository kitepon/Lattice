import { publication } from './plan-operation.mjs';
import { createTodoReadiness } from './todo-readiness.mjs';
import { readTaskBackchainContext } from './plan-backchain.mjs';
import { resolveTodoActor } from './todo-authoring-input.mjs';
import { todoSelfDigest } from './todo-contracts.mjs';
import { adoptTodoDashboardActivity } from './todo-dashboard-registry.mjs';
import { resolveProjectIdentity } from './project-identity.mjs';
import { TodoStoreError, isUninitializedTodoStore, readTodoStore, readTodoStoreReadOnly, readTodoTaskAdded, readTodoStoreStable } from './todo-store.mjs';
import { confirmTodoPlanStillHere, todoStoreForPlan } from './todo-archive-lookup.mjs';
import { readTodoStructureFinalizationsForStatus } from './todo-structure-store.mjs';
import { buildTodoGraph, projectTodoStatus, todoStartedSession } from './todo-status.mjs';
import { readWaitAlerts } from './todo-wait-graph.mjs';
import { deriveTaskCause, taskKindOf } from './todo-cause.mjs';
import { appendTodoNote, appendTodoNotes, readTodoNoteContext, readTodoNoteSource, readTodoNoteEvents, readTodoPlanNotesForStatus } from './todo-note-store.mjs';
import { splitLabelsOf } from './todo-split-labels.mjs';
import { readTodoSplit } from './todo-split-store.mjs';
import { readTodoParallelCandidatesForStatus } from './todo-parallel-candidates.mjs';
import { readTodoStoreForReadiness, toReadinessView } from './todo-cli-display.mjs';
import { changedPathsSince, currentHeadSha } from './todo-cli-git.mjs';
import { readNoteTextInput, selectMembers, selectNoteTask } from './todo-cli-input.mjs';
import { designMemoProjection, taskRelations } from './todo-cli-start.mjs';
import { derivePurposeChain, liveInPlanEdges } from './todo-purpose-chain.mjs';
import { waitersFields } from './todo-cli-waiters.mjs';
import { taskBriefings } from './todo-join-briefing.mjs';
import { projectTodoTaskDiagrams } from './todo-store.mjs';
import { diagramDetail } from './todo-cli-diagrams.mjs';

export async function status({ repoRoot, env }) {
  // No plan yet is an empty project, not a broken store: answer zero plans and how to make one.
  if (await isUninitializedTodoStore({ repoRoot })) {
    const result = {
      schema: 'lattice.todo_status_uninitialized.v1',
      plan_count: 0,
      next_actions: ['lattice plan create --template --json', 'lattice plan create --input <file>'],
      result_digest: '',
    };
    result.result_digest = todoSelfDigest(result, 'result_digest');
    return result;
  }
  const store = await readTodoStoreForReadiness({ repoRoot, env });
  const graph = buildTodoGraph(store);
  const result = projectTodoStatus(store, {
    planNotes: await readTodoPlanNotesForStatus({ repoRoot, store }),
    parallelCandidates: await readTodoParallelCandidatesForStatus({
      repoRoot, store, gitHead: currentHeadSha, changedPathsSince, graph,
    }),
    structureFinalizations: await readTodoStructureFinalizationsForStatus({ repoRoot, store }),
  }, null, graph);
  const waitAlerts = await readWaitAlerts({ repoRoot, env, projectId: store.project_id });
  if (waitAlerts !== null) result.wait_alerts = waitAlerts;
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

export async function adoptDashboardRoot({ repoRoot, env }) {
  const store = await readTodoStoreStable({ repoRoot });
  const actor = resolveTodoActor(env);
  const identity = await resolveProjectIdentity({ repoRoot, projectId: store.project_id, env });
  await adoptTodoDashboardActivity({
    repoRoot, projectId: store.project_id, displayName: identity.displayName,
    sessionId: actor.session, env,
  });
  const result = {
    schema: 'lattice.todo_dashboard_adopt_result.v1',
    project_id: store.project_id,
    adopted: true,
    next_action: `open /projects/${encodeURIComponent(store.project_id)}/ on the dynamic dashboard`,
    result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

/**
 * `planKey` and the plans it names (predecessor tasks and phases live there): the rest of the chart cannot change an
 * answer about this plan. A state the read-only view refuses goes to the full read, which recovers or refuses as ever.
 */
async function readStoreForPlan(repoRoot, planKey) {
  const load = (planKeys) => readTodoStoreReadOnly({ repoRoot, planKeys });
  try {
    const own = await load(new Set([planKey]));
    const named = new Set([planKey]);
    JSON.stringify(own.members.map(({ plan, plan_scoped: chain }) => [plan, chain?.events]), (key, value) => {
      if (key === 'plan_key') named.add(value);
      return value;
    });
    const listed = new Set(own.manifest.members.map(({ plan_key: key }) => key));
    return [...named].some((key) => key !== planKey && listed.has(key)) ? await load(named) : own;
  } catch { return readTodoStore({ repoRoot }); }
}

export async function todoDetail({ repoRoot, env, planKey, taskId }) {
  const current = await toReadinessView(await readStoreForPlan(repoRoot, planKey), { repoRoot, env });
  const store = await todoStoreForPlan({ repoRoot, planKey, store: current });
  const [member] = selectMembers(store, planKey);
  const task = selectNoteTask(member, taskId);
  const state = member.tasks.find(({ task_id: current }) => current === task.task_id);
  if (state === undefined) throw new TodoStoreError('STORE_INCONSISTENT', 'task_state_missing');
  const noteRead = await readTodoNoteContext({
    repoRoot, store, planKey, taskId: task.task_id,
  });
  const { context } = noteRead;
  const cause = taskKindOf(task) === 'bug' ? deriveTaskCause(noteRead) : { has_cause: false, cause_mode: null }; // a normal task reads no note for it
  const featureContext = await readTaskBackchainContext({
    repoRoot, plan: member.plan, taskId: task.task_id,
  });
  const relations = await taskRelations({ repoRoot, planKey, taskId: task.task_id });
  const labels = splitLabelsOf(member).filter(({ task_id: id }) => id === task.task_id).map(({ label }) => label);
  // the verify record is read by `todo show S` only (ADR 0205 §2); an unreadable one is named, never a refusal
  const splitRecord = task.function_split ? await readTodoSplit({ repoRoot, planKey, taskId: task.task_id })
    .catch((error) => ({ unreadable: error?.detail?.reason ?? error?.code ?? 'split_record_unreadable' })) : undefined;
  const briefings = await taskBriefings({ repoRoot, store, planKey, taskId: task.task_id });
  await confirmTodoPlanStillHere({ repoRoot, store, planKey });
  const result = {
    schema: featureContext === null ? 'lattice.todo_detail_result.v3' : 'lattice.todo_detail_result.v4',
    project_id: store.project_id,
    plan_key: planKey,
    plan_version: member.plan.plan_version,
    // v7以前のtaskは欄を持たないのでnullで投影する（u12）。
    task: { ...task, done_condition: task.done_condition ?? null,
      added: (await readTodoTaskAdded({ repoRoot, member }).catch(() => new Map())).get(task.task_id) ?? null },
    design_memo: designMemoProjection(task),
    // ADR 0208: why the task exists and the one-line route to the goal task (live in-plan edges, so a new predecessor shows at once)
    purpose: task.purpose ?? null,
    purpose_chain: derivePurposeChain(member.plan, task.task_id, liveInPlanEdges(store, member.plan)),
    state,
    started_session: todoStartedSession(member, state),
    prerequisites: taskPrerequisites(store, member, task.task_id),
    ...await taskWaiters(store, env, planKey, task.task_id, repoRoot),
    ...(store.archived === true ? { archived: true } : {}),
    note_context: context,
    task_kind: taskKindOf(task),
    has_cause: cause.has_cause,
    cause_mode: cause.cause_mode,
    ...(relations === null ? {} : { relations }),
    ...(labels.length === 0 ? {} : { labels }),
    ...(splitRecord === undefined ? {} : { split_record: splitRecord }),
    ...diagramsOf(store, member, task.task_id),
    ...(featureContext === null ? {} : { feature_context: featureContext }),
    ...briefings,
    result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

/** todo diagrams: the references of a task, on charts whose plan records any. */
function diagramsOf(store, member, taskId) {
  const { records, marks } = projectTodoTaskDiagrams(member.plan_scoped?.events);
  return records.size + marks.size === 0 ? {} : { diagrams: diagramDetail({ store, member, taskId }) };
}

/** n2: `waiters` (all states) and `waiters_unread` of one task; a failed scan is `waiters: null` + the reason. */
async function taskWaiters(store, env, planKey, taskId, repoRoot) {
  const fields = await waitersFields(store, env, { planKey, taskId, repoRoot });
  return fields.waiters == null ? fields : { ...fields, waiters: fields.waiters[0]?.waiters ?? [] };
}

/** xchart: what a task waits on, by the readiness predicate (`ready` is the start path's own answer). */
function taskPrerequisites(store, member, taskId) {
  const readiness = createTodoReadiness(store);
  const key = readiness.key({ ...member.plan, task_id: taskId });
  const { blocking } = readiness.prerequisites(key);
  return { ready: readiness.isReady(key), tasks: readiness.prerequisiteRefs(key).tasks,
    blocking_tasks: blocking.blocking_tasks ?? [], blocking_phases: blocking.blocking_phases ?? [],
    connections: readiness.allConnections(key) };
}

/**
 * `taskId === null`はplan単位note。task noteと違い宛先taskが無いので、
 * 訂正できる相手はplan noteだけ、返すcontextも特定taskのものにできない。
 */
export async function appendNote({ repoRoot, env, planKey, taskId, message, inputRef, supersedes, messages = null }) {
  const store = await readTodoStore({ repoRoot });
  const [member] = selectMembers(store, planKey);
  const task = taskId === null ? null : selectNoteTask(member, taskId);
  const body = inputRef === null ? message : await readNoteTextInput(repoRoot, inputRef);
  // 訂正はscopeを跨げない。plan noteはplan chainの中だけ、task noteは自分のtaskの中だけを
  // 訂正できる。contextはplan noteも載せるので、task側はscopeで絞らないと跨げてしまう。
  // w2: the note chains and the version lineage are read once, before anything is written (a broken history still refuses first),
  // and the context is projected once, after the append. Only a correction needs the history before it (eligibleSupersedes
  // is read only when supersedes is set).
  const source = task === null ? null : await readTodoNoteSource({ repoRoot, store, planKey, taskId: task.task_id });
  let eligibleSupersedes = [];
  if (supersedes !== null) {
    eligibleSupersedes = task === null
      ? (await readTodoNoteEvents({ repoRoot, planKey, scope: 'plan' })).events.map(({ event_digest: digest }) => digest)
      : source.project().history.filter(({ scope }) => scope === 'task').map(({ event_digest: digest }) => digest);
  }
  // B12: several --message flags are one Store batch (one lock, bodies validated before the first write).
  const events = messages === null ? null : await appendTodoNotes({
    ...publication('note'),
    repoRoot,
    projectId: store.project_id,
    planKey,
    planVersion: member.plan.plan_version,
    notes: messages.map((text) => ({ taskId: task?.task_id ?? null, actor: resolveTodoActor(env),
      recordedAt: new Date().toISOString(), body: text })),
  });
  const event = events?.at(-1) ?? await appendTodoNote({
    ...publication('note'),
    repoRoot,
    projectId: store.project_id,
    planKey,
    planVersion: member.plan.plan_version,
    taskId: task?.task_id ?? null,
    actor: resolveTodoActor(env),
    recordedAt: new Date().toISOString(),
    body,
    supersedes,
    eligibleSupersedes,
  });
  // plan noteはどのtaskのcontextにも載るので、1つを選んで返すと嘘になる。全部読むなら
  // `note list --plan <k>`。書けたことの証拠はeventそのものが持つ。
  const context = source === null ? null : source.project(events ?? [event]).context;
  const result = {
    schema: 'lattice.todo_note_append_result.v2',
    project_id: store.project_id,
    plan_key: planKey,
    scope: task === null ? 'plan' : 'task',
    task_id: task?.task_id ?? null,
    event,
    ...(events === null ? {} : { events }),
    note_context: context,
    result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

export async function listNotes({ repoRoot, planKey, taskId }) {
  const store = await todoStoreForPlan({ repoRoot, planKey, store: await readStoreForPlan(repoRoot, planKey) });
  const [member] = selectMembers(store, planKey);
  const chain = await readTodoNoteEvents({ repoRoot, planKey });
  const planChain = await readTodoNoteEvents({ repoRoot, planKey, scope: 'plan' });
  // plan全体の一覧は両chainを返す。`full_history_command`がこの形を指す以上、片方でも
  // 落とせば「full」と名乗りながら全部を取りに行けない。並びはcontextと同じくplanが先。
  let notes = [...planChain.events, ...chain.events];
  let archived = [];
  let resolvedTaskId = null;
  if (taskId !== null) {
    const task = selectNoteTask(member, taskId);
    resolvedTaskId = task.task_id;
    const projected = await readTodoNoteContext({
      repoRoot, store, planKey, taskId: task.task_id,
    });
    // `--task`は「そのtaskのnote」を問う形。plan noteはtaskのものではないので混ぜない
    // ——欲しければ`--task`を外す。
    notes = projected.history.filter(({ scope }) => scope === 'task');
    archived = projected.archived;
  }
  await confirmTodoPlanStillHere({ repoRoot, store, planKey });
  const result = {
    schema: 'lattice.todo_note_list_result.v2',
    project_id: store.project_id,
    plan_key: planKey,
    requested_task_id: resolvedTaskId,
    notes,
    archived,
    note_head_digest: chain.head_digest,
    plan_note_head_digest: planChain.head_digest,
    ...(store.archived === true ? { archived: true } : {}),
    result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}
