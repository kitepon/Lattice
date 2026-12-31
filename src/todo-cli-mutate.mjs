import { publication } from './plan-operation.mjs';
import { retireStateConflict } from './todo-readiness.mjs';
import { isAuthoringPathToken, resolveTodoActor } from './todo-authoring-input.mjs';
import { todoSelfDigest } from './todo-contracts.mjs';
import { projectTodoTaskDiagrams } from './todo-store.mjs';
import { appendTodoEvent, createTodoStoreWriter, projectTodoCrossPlanDependencies, readTodoStore } from './todo-store.mjs';
import { withStartRetractionGuard } from './runtime-pull-intake.mjs';
import { withTodoExternalTasks } from './todo-external.mjs';
import { DONE_WITHOUT_MESSAGE } from './todo-cli-core.mjs';
import { externalValidator, reopenAdvisory, terminalAuditDoneAdvisory } from './todo-cli-guidance.mjs';
import { readEvidenceText, readTestResultInput } from './todo-cli-input.mjs';
import { designMemoProjection } from './todo-cli-start.mjs';
import { causeFields, taskKindOf } from './todo-cause.mjs';
import { derivePurposeChain, liveInPlanEdges } from './todo-purpose-chain.mjs';

export async function mutate({
  repoRoot, env, planKey, taskId, kind, payload, message = null,
  advisory = null, noteContext = null, structureContext = null, featureContext = null,
  testResultRef = null, actor: carriedActor = null, externalTasks = null, note = null,
  store = null, readAfter = null,
}) {
  // store is this command's pre-write read; readAfter is its one post-write read. Neither crosses the append.
  let after = null;
  const readPost = readAfter ?? (() => after ??= readTodoStore({ repoRoot }));
  const actor = carriedActor ?? resolveTodoActor(env);
  // xchart: start and authored done check predecessors on other charts too, read before the lock.
  const external = externalTasks ?? (kind === 'start' || (kind === 'done' && payload === 'authored')
    ? (await withTodoExternalTasks(store ?? await readTodoStore({ repoRoot }), env)).external_tasks ?? [] : []);
  const validator = externalValidator(external);
  const testResult = testResultRef === null ? null : await readTestResultInput(repoRoot, testResultRef);
  let eventPayload = payload;
  if (kind === 'done' && payload === 'authored') {
    // The store canonicalizes only the legacy {evidence} input, so the CLI sends the recorded shape itself.
    eventPayload = { done_mode: 'authored', imported: false, message, ...(testResult === null ? {} : { test_result: testResult }) };
  }
  const { event, snapshot, plan, phases, note_event: noteEvent = null } = await appendTodoEvent({
    ...publication('event'), validateProspectiveEvent: validator,
    repoRoot,
    writer: createTodoStoreWriter({ caller: 'g5-authoring' }),
    planKey,
    event: { kind, task_id: taskId, actor, payload: eventPayload },
    ...(note === null ? {} : { note: { body: note } }), // D4: the Store writes it with the done, or neither
  });
  const task = snapshot.tasks.find(({ task_id: current }) => current === event.task_id);
  const authoredTask = plan.tasks.find(({ task_id: current }) => current === event.task_id);
  if (authoredTask === undefined) throw new TypeError('mutation task content is missing');
  // advisoryは呼び出し側(startTask)がstart用に既に組んでいればそれを尊重し、無ければ
  // done時は終端監査の要否、reopen時は受入が古くなったphase(u03 A15)を返す。block/unblockはnull。
  // Phase状態はsnapshot(v1にはphasesキーが無い)でなく、appendTodoEventが別途返す
  // 導出ビュー`phases`から読む。
  const resolvedAdvisory = advisory ?? (kind === 'done' ? terminalAuditDoneAdvisory(plan, phases)
    : kind === 'reopen' ? reopenAdvisory(plan, phases, event.task_id) : null);
  // The completion advisory reads what this write committed (plan version + task states returned by the Store), so it adds
  // no chart read and cannot describe another version. Evidence-free completion skips it; it never changes the completion.
  const recordedMessage = kind === 'done' && payload === 'authored' && message !== DONE_WITHOUT_MESSAGE ? message : null;
  const completionAdvice = recordedMessage === null && testResult === null ? null
    : kind !== 'done' || payload !== 'authored' ? null
      : await (await import('./plan-edit-advice.mjs')).completionAdvice({
        repoRoot, plan, states: snapshot.tasks, taskId: event.task_id, planVersion: event.plan_version,
        evidence: { event_digest: event.event_digest,
          message: recordedMessage === null ? null : recordedMessage.slice(0, 400),
          test_result: testResult === null ? null : String(testResult).slice(0, 400) },
      }).catch(() => null);
  const includesNoteContext = kind === 'start';
  if (includesNoteContext && noteContext === null) {
    throw new TypeError('start mutation requires note context');
  }
  // ADR 0208: the route from this task to the plan's goal along its live forward edges (a failed read leaves only the plan's own edges).
  const purposeChain = includesNoteContext ? derivePurposeChain(plan, event.task_id,
    await readPost().then((post) => liveInPlanEdges(post, plan), () => [])) : null;
  const result = {
    schema: includesNoteContext
      ? featureContext === null ? 'lattice.todo_mutation_result.v5' : 'lattice.todo_mutation_result.v6'
      : 'lattice.todo_mutation_result.v2',
    project_id: event.project_id,
    plan_key: event.plan_key,
    plan_version: event.plan_version,
    task_id: event.task_id,
    kind: event.kind,
    sequence: event.sequence,
    event_digest: event.event_digest,
    journal_head_digest: event.event_digest,
    snapshot_digest: snapshot.snapshot_digest,
    status: task.status,
    advisory: resolvedAdvisory,
    ...(completionAdvice === null ? {} : { advice: completionAdvice }),
    ...(noteEvent === null ? {} : { note_event: noteEvent }),
    ...(kind === 'done' && payload === 'authored' ? diagramsMissing(store ?? await readPost(), event) : {}),
    ...(['start', 'done', 'start_retracted'].includes(kind)
      ? await causeFields({ repoRoot, store: taskKindOf(authoredTask) === 'task' ? null : await readPost(),
        planKey: event.plan_key, task: authoredTask }) : {}),
    ...(includesNoteContext ? {
      design_memo: designMemoProjection(authoredTask),
      done_condition: authoredTask.done_condition ?? null,
      purpose: authoredTask.purpose ?? null,
      purpose_chain: purposeChain,
      note_context: noteContext,
      structure_context: structureContext,
      ...(featureContext === null ? {} : { feature_context: featureContext }),
    } : {}),
    result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

/** todo diagrams: a drawing task done without its set still succeeds, and says so with the command. */
function diagramsMissing(store, event) {
  const { records, marks } = projectTodoTaskDiagrams(store.members
    .find(({ descriptor }) => descriptor.plan_key === event.plan_key)?.plan_scoped?.events);
  return !marks.has(event.task_id) || records.has(event.task_id) ? {} : { diagrams_missing: {
    next_action: `lattice todo diagrams set --plan ${event.plan_key} --task ${event.task_id}`
      + ' --function <ref> --data-flow <ref> --state <ref>' } };
}

/** ブロック is the last resort; its result says what to use first (前工程: predecessor, 接続: connect condition). */
const BLOCK_GUIDANCE = '待っているものが自分の工程表の工程なら todo predecessor add（前工程）、それ以外で名指しや確認ができるもの（別の工程表の工程、予定表の確認）は'
  + ' todo connect condition add（他条件に接続）を使う。ブロックは最後の手段（`lattice todo unblock`で外す）。';

export function withBlockGuidance(result) {
  const guided = { ...result, next_action: BLOCK_GUIDANCE, result_digest: '' };
  guided.result_digest = todoSelfDigest(guided, 'result_digest');
  return guided;
}

/** retract-anyone: a reopened task is unstarted again; the redo records a start (from any seat). */
export async function reopenTask({ repoRoot, env, planKey, taskId, payload }) {
  const result = await mutate({ repoRoot, env, planKey, taskId, kind: 'reopen', payload });
  const hinted = {
    ...result,
    next_action: `${result.plan_key}/${result.task_id} is unstarted again; redo it with`
      + ` \`lattice todo start --plan ${result.plan_key} --task ${result.task_id}\`.`,
    result_digest: '',
  };
  hinted.result_digest = todoSelfDigest(hinted, 'result_digest');
  return hinted;
}

/**
 * 恒久除去（u12）。どの状態からでも`{reason, prior_status}`で閉じる。
 * in-progressは、最新のauthored startに束ねられた未acceptのintakeをRuntimeの解放手順で
 * 先に解放してから閉じる（u03 A14r）。
 * 既にretiredなら成功を返しeventは足さない（応答を失った再試行をエラーにしない）。
 */
// a12: a transition whose target state already holds appends nothing and succeeds
// (`unchanged: true`), so a retry after a lost response is not an error (retire's u12 precedent).
const UNCHANGED_WHEN = {
  start: ({ status }) => status === 'in-progress',
  done: ({ status }) => status === 'done',
  block: ({ status }) => status === 'blocked',
  unblock: ({ status }) => status !== 'blocked',
  retire: ({ status }) => status === 'retired',
};

// a23: what a repeated transition drops (given content differing from the record), and how to keep it.
const NOT_RECORDED_NEXT = {
  done: (on, flags) => `was already done; ${flags} not recorded. Keep the text with \`lattice todo note ${on} --message <text>\`,`
    + ` or replace the record: \`lattice todo reopen ${on} --reason <text>\`, then start and done again.`,
  block: (on, flags) => `was already blocked; ${flags} not recorded. Keep the text with \`lattice todo note ${on} --message <text>\`,`
    + ` or record the new reason: \`lattice todo unblock ${on}\`, then \`lattice todo block ${on} --reason <text>\`.`,
  retire: (on, flags) => `was already retired (permanent); ${flags} not recorded.`
    + ` Keep the text with \`lattice todo note ${on} --message <text>\`.`,
};

/**
 * Unchanged result, or null when the transition must go to the append path.
 * `dropped(recordedEvent)` returns the given flags whose content the record does not hold.
 */
export async function unchangedTransition(store, { env, planKey, taskId, kind, dropped = async () => [] }) {
  const member = store.members.find(({ descriptor }) => descriptor.plan_key === planKey);
  const matches = member?.tasks.filter(({ task_id: current }) => current.toLowerCase() === taskId.toLowerCase()) ?? [];
  // Unknown or ambiguous plan/task: the append path keeps Store's refusal.
  if (matches.length !== 1 || !UNCHANGED_WHEN[kind](matches[0])) return null;
  const [state] = matches;
  const events = member.journal.events;
  const recorded = events.findLast((event) => event.kind === kind && event.task_id === state.task_id);
  // Another seat's in-progress task is not this seat's repeated start; keep the task_state refusal.
  if (kind === 'start' && recorded?.actor?.agent !== resolveTodoActor(env).agent) return null;
  const shown = recorded ?? events.findLast((event) => event.task_id === state.task_id) ?? events.at(-1);
  const notRecorded = await dropped(recorded);
  const result = {
    schema: 'lattice.todo_mutation_result.v2',
    project_id: member.plan.project_id, plan_key: planKey, plan_version: member.plan.plan_version,
    task_id: state.task_id, kind, sequence: shown.sequence, event_digest: shown.event_digest,
    journal_head_digest: events.at(-1).event_digest, snapshot_digest: member.snapshot.snapshot_digest,
    status: state.status, advisory: null, unchanged: true,
    // a18: a repeated transition appends nothing, so say which given content was not recorded.
    ...(notRecorded.length === 0 ? (kind === 'block' ? { next_action: BLOCK_GUIDANCE } : {}) : {
      not_recorded: notRecorded,
      next_action: `${planKey}/${state.task_id} ${NOT_RECORDED_NEXT[kind](`--plan ${planKey} --task ${state.task_id}`, notRecorded.join(', '))}`,
    }),
    result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

/** block/unblock/done: an unchanged no-op first, else the append path. */
export async function mutateUnlessUnchanged(options) {
  const store = options.store ?? await readTodoStore({ repoRoot: options.repoRoot });
  return (await unchangedTransition(store, options)) ?? options.action();
}

/** a23: block/retire drop a --reason that differs from the recorded one. */
export const reasonDropped = (reason) => async (recorded) => (recorded?.payload?.reason === reason ? [] : ['--reason']);

/** The text a `todo done` records: --message, else the text of the one-version `--evidence <file>` alias, else the default. */
export async function doneMessage({ repoRoot, flags }) {
  if (typeof flags.message === 'string' && flags.message.length > 0) return flags.message;
  if (isAuthoringPathToken(flags.evidence)) return readEvidenceText(repoRoot, flags.evidence);
  return DONE_WITHOUT_MESSAGE;
}

/** a23: the content flags of a repeated done that the recorded done does not hold. */
export async function doneDropped({ repoRoot, flags, recorded }) {
  const sameMessage = async () => (await doneMessage({ repoRoot, flags })) === recorded?.payload?.message;
  const sameTestResult = async () => (await readTestResultInput(repoRoot, flags['test-result'])) === recorded?.payload?.test_result;
  const differs = async (same) => { try { return !(await same()); } catch { return true; } };
  const given = ['message', 'evidence'].filter((name) => flags[name] !== undefined).map((name) => `--${name}`);
  return [
    ...(flags.note !== undefined ? ['--note'] : []), // a repeated done appends nothing, so its note is never written
    ...(given.length > 0 && await differs(sameMessage) ? given : []),
    ...(flags['test-result'] !== undefined && await differs(sameTestResult) ? ['--test-result'] : []),
  ];
}

/** a18: the live tasks with an edge (plan, join or ledger) from the task being retired, sorted. */
function retireDependents(store, member, taskId) {
  const planKey = member.plan.plan_key;
  const fromIt = (ref) => ref.plan_key === planKey && ref.task_id === taskId;
  const targets = [
    ...member.plan.hard_dependencies.filter((edge) => fromIt(edge.from)).map((edge) => edge.to),
    ...member.plan.joins.filter((join) => join.after.some(fromIt)).map((join) => join.before),
    ...projectTodoCrossPlanDependencies(store.members).filter((edge) => fromIt(edge.from)).map((edge) => edge.to),
  ];
  const byKey = new Map();
  for (const ref of targets) {
    const status = store.members.find(({ plan }) => plan.plan_key === ref.plan_key)
      ?.tasks.find(({ task_id: id }) => id === ref.task_id)?.status;
    if (status !== undefined && status !== 'retired') {
      byKey.set(`${ref.plan_key}\0${ref.task_id}`, { plan_key: ref.plan_key, task_id: ref.task_id, status });
    }
  }
  return [...byKey.entries()].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)).map(([, task]) => task);
}

export async function retireTask({ repoRoot, env, planKey, taskId, reason, store: preWrite = null }) {
  const store = preWrite ?? await readTodoStore({ repoRoot });
  const member = store.members.find(({ descriptor }) => descriptor.plan_key === planKey);
  const state = member?.tasks.find(({ task_id: current }) => current === taskId);
  if (state === undefined) {
    // 未知のplan/taskはStoreの既存の拒否をそのまま通す。
    return mutate({ repoRoot, env, planKey, taskId, kind: 'retire', payload: { reason } });
  }
  if (state.status === 'retired') {
    return unchangedTransition(store, { env, planKey, taskId, kind: 'retire', dropped: reasonDropped(reason) });
  }
  const dependents = retireDependents(store, member, taskId);
  const append = async () => {
    let result;
    try {
      result = await mutate({ repoRoot, env, planKey, taskId, kind: 'retire',
        payload: { reason, prior_status: state.status } });
    } catch (error) {
      throw retireStateConflict(error, { planKey, taskId, priorStatus: state.status });
    }
    const { result_digest: _replaced, ...recorded } = result;
    // The chain keeps the requirement with the edge; name the command that removes both (a join: plan revise).
    const direct = dependents.filter((task) => task.plan_key === planKey && member.plan.hard_dependencies
      .some(({ from, to }) => from.plan_key === planKey && from.task_id === taskId && to.task_id === task.task_id));
    const joined = member.plan.joins.some(({ after }) => after.some((ref) => ref.plan_key === planKey && ref.task_id === taskId));
    const drop = direct.map((task) => ` To drop the edge and its requirement: \`lattice todo predecessor remove --plan ${planKey}`
      + ` --task ${task.task_id} --after ${planKey}/${taskId} --reason <text>\`.`).join('')
      + (joined ? ' A join member is removed with `lattice plan revise`.' : '');
    const named = { ...recorded, dependents, ...(dependents.length === 0 ? {} : {
      next_action: `${dependents.map((task) => `${task.plan_key}/${task.task_id} (${task.status})`).join(', ')}`
        + ` no longer wait on ${planKey}/${taskId}; see \`lattice todo status --json\`.${drop}`,
    }), result_digest: '' };
    named.result_digest = todoSelfDigest(named, 'result_digest');
    return named;
  };
  // retract-anyone: a reopened task is pending yet may still hold the intake of its earlier start.
  if (!['in-progress', 'pending'].includes(state.status)) return append();
  // Runtime binds an intake to the latest literal start and ignores later done/reopen, so the
  // release targets that start (a reopened task keeps it; a retracted start left in-progress never).
  const start = member.journal.events.findLast((event) => event.task_id === taskId && event.kind === 'start');
  if (start === undefined || start.payload.start_mode === 'historical_import') return append();
  return withStartRetractionGuard({
    repoRoot, planKey, taskId, activationEventDigest: start.event_digest,
    releaseReason: 'task_retired', action: append,
  });
}
