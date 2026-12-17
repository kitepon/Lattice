// DFD: docs/architecture/dfd-todo-cause.md. `lattice todo cause`: a bug task states its root cause (or a labelled stopgap) as a canonical task note.
// State lives only in the existing note chain (appendTodoNote / readTodoNoteSource): no schema or journal change.
import { publication } from './plan-operation.mjs';
import { resolveTodoActor } from './todo-authoring-input.mjs';
import { explainTodoDesignMemo, todoSelfDigest } from './todo-contracts.mjs';
import { parsePredecessorTarget } from './todo-cli-dependency.mjs';
import { selectNoteTask } from './todo-cli-input.mjs';
import { appendTodoNote, readTodoNoteSource } from './todo-note-store.mjs';
import { TodoStoreError, readTodoStore } from './todo-store.mjs';

const CAUSE_LINE = /^原因: (\S.*)$/mu;
const MITIGATION_LINE = /^止血: (\S.*?) \/ 根治工程: (\S+)[ \t]*$/mu;
// A leading <...> is an unfilled template slot; the same rule as a purpose (todo-purpose-chain.mjs).
const PLACEHOLDER = /^\s*<[^<>\n]*>/u;
const NONE = Object.freeze({ has_cause: false, cause_mode: null, followup_task: null });

export const taskKindOf = (task) => (task?.kind === 'bug' ? 'bug' : 'task');

/** The newest current task note that states a cause: `noteContext` is a note read result (`{history}`) or a context (`{notes}`). */
export function deriveTaskCause(noteContext) {
  const notes = noteContext?.history ?? noteContext?.notes ?? noteContext?.context?.notes ?? [];
  for (const { scope, body } of notes) { // newest task note first (finishNoteContext order)
    if (scope === 'plan' || typeof body !== 'string') continue;
    const mitigation = MITIGATION_LINE.exec(body);
    if (mitigation !== null) return { has_cause: true, cause_mode: 'mitigation', followup_task: mitigation[2] };
    if (CAUSE_LINE.test(body)) return { has_cause: true, cause_mode: 'cause', followup_task: null };
  }
  return { ...NONE };
}

/**
 * D4: `todo done --note` is a plain task note. It is checked like one (clean INPUT_INVALID), and on a `kind: "bug"` task it may not
 * state a cause or mitigation line: the cause gate reads `--message` / `todo cause` only, so a --note must never create has_cause.
 */
export function checkDoneNote({ store, planKey, taskId, note }) {
  const explained = explainTodoDesignMemo(note);
  if (!explained.valid) {
    throw refuse('INPUT_INVALID', 'note_text_invalid', '--note', 'Give --note a non-blank text within the note size limit.', { expected: explained.expected, actual: explained.actual });
  }
  const task = store.members.find(({ plan }) => plan.plan_key === planKey)?.plan.tasks.find(({ task_id: id }) => id === taskId);
  if (taskKindOf(task) === 'bug' && (CAUSE_LINE.test(note) || MITIGATION_LINE.test(note))) {
    throw refuse('INPUT_INVALID', 'note_states_cause', '--note',
      `A kind:"bug" task states its cause with \`lattice todo cause --plan ${planKey} --task ${taskId} --cause <text>\` before done; --note does not count as the cause.`);
  }
}

/** `{task_kind, has_cause, cause_mode}` of one authored task; a normal task pays no note read. */
export async function causeFields({ repoRoot, store, planKey, task }) {
  const task_kind = taskKindOf(task);
  if (task_kind === 'task') return { task_kind, has_cause: false, cause_mode: null };
  try {
    const { has_cause, cause_mode } = deriveTaskCause((await readTodoNoteSource({ repoRoot, store, planKey, taskId: task.task_id })).project());
    return { task_kind, has_cause, cause_mode };
  } catch (error) {
    // shortcut: an unreadable note chain reads as "no cause stated" (it never fails a committed write); `todo note list` names the damage.
    if (!['NOTE_LOG_CORRUPT', 'NOTE_PROJECTION_INVALID'].includes(error?.code)) throw error;
    return { task_kind, has_cause: false, cause_mode: null };
  }
}

/** turn.own entries: add the cause fields to the bug entries (one store, notes read only for them). */
export async function withOwnCause(own, { repoRoot, store }) {
  return Promise.all(own.map(async (entry) => {
    if (entry.task_kind !== 'bug') return entry;
    const task = store.members.find(({ plan }) => plan.plan_key === entry.plan_key)?.plan.tasks.find(({ task_id: id }) => id === entry.task_id);
    return { ...entry, ...await causeFields({ repoRoot, store, planKey: entry.plan_key, task: task ?? { task_id: entry.task_id, kind: 'bug' } }) };
  }));
}

const refuse = (code, reason, pointer, nextAction, extra = {}) => new TodoStoreError(code, reason, undefined, {
  pointer, next_action: nextAction, ...extra });

function checkText(text, pointer) {
  const explained = explainTodoDesignMemo(text);
  if (!explained.valid) {
    throw refuse('INPUT_INVALID', 'cause_text_invalid', pointer, `Give ${pointer} a non-blank text within the note size limit.`, { expected: explained.expected, actual: explained.actual });
  }
  if (text.trim() === 'NO_PLAN' || PLACEHOLDER.test(text)) {
    throw refuse('INPUT_INVALID', 'cause_placeholder_refused', pointer, `${pointer} must state the real upstream mechanism and its primary evidence, not NO_PLAN or a <...> template slot.`);
  }
}

function resolveFollowup(store, followup, selfKey) {
  const target = parsePredecessorTarget(followup, store.project_id);
  if (target === null || !target.sameChart) {
    throw refuse('INPUT_INVALID', 'followup_invalid', '--followup', 'Name the root-cause task as `<plan>/<task>` on this chart.');
  }
  const key = `${target.planKey}/${target.taskId}`;
  const task = store.members.find(({ plan }) => plan.plan_key === target.planKey)?.plan.tasks.find(({ task_id: id }) => id === target.taskId);
  const state = store.members.find(({ plan }) => plan.plan_key === target.planKey)?.tasks.find(({ task_id: id }) => id === target.taskId);
  const open = state !== undefined && ['pending', 'in-progress'].includes(state.status);
  if (key === selfKey || task === undefined || !open || task.kind !== 'bug') {
    const reason = key === selfKey ? 'followup_is_self' : task === undefined ? 'followup_not_found' : task.kind !== 'bug' ? 'followup_not_bug' : 'followup_not_open';
    throw refuse('INPUT_INVALID', reason, '--followup', 'Add the root-cause work to the chart as an open `kind: "bug"` task (a draft step, `plan backchain --draft`), then pass it as `<plan>/<task>`.', { followup: key });
  }
  return key;
}

/** `lattice todo cause`: validate, then append the canonical note; returns lattice.todo_cause_result.v1. */
export async function recordTodoCause({ repoRoot, env, planKey, taskId, cause, mitigation, followup }) {
  const store = await readTodoStore({ repoRoot });
  const member = store.members.find(({ descriptor }) => descriptor.plan_key === planKey);
  if (member === undefined) throw new TodoStoreError('STORE_INCONSISTENT', 'plan_not_active');
  const task = selectNoteTask(member, taskId);
  if (taskKindOf(task) !== 'bug') {
    throw refuse('NOT_A_BUG_TASK', 'task_is_not_a_bug', '--task', `${planKey}/${task.task_id} is a normal task: nothing to declare; \`todo cause\` is only for \`kind: "bug"\` tasks.`);
  }
  const hasCause = cause !== undefined;
  const hasMitigation = mitigation !== undefined || followup !== undefined;
  if (hasCause === hasMitigation) {
    throw refuse('INPUT_INVALID', 'cause_flags_exclusive', '--cause',
      'Pass either --cause <upstream mechanism and evidence>, or --mitigation <stopgap> with --followup <plan/task>, not both and not neither.');
  }
  let body;
  let followupTask = null;
  if (hasCause) {
    checkText(cause, '--cause');
    body = `原因: ${cause}`;
  } else {
    if (mitigation === undefined || followup === undefined) {
      throw refuse('INPUT_INVALID', 'mitigation_needs_followup', mitigation === undefined ? '--mitigation' : '--followup', '--mitigation and --followup go together.');
    }
    checkText(mitigation, '--mitigation');
    followupTask = resolveFollowup(store, followup, `${planKey}/${task.task_id}`);
    body = `止血: ${mitigation} / 根治工程: ${followupTask}`;
  }
  const event = await appendTodoNote({
    ...publication('note'), repoRoot, projectId: store.project_id, planKey, planVersion: member.plan.plan_version,
    taskId: task.task_id, actor: resolveTodoActor(env), recordedAt: new Date().toISOString(), body,
    supersedes: null, eligibleSupersedes: [],
  });
  const result = {
    schema: 'lattice.todo_cause_result.v1', project_id: store.project_id, plan_key: planKey, task_id: task.task_id,
    kind: 'cause', task_kind: 'bug', has_cause: true,
    cause_mode: hasCause ? 'cause' : 'mitigation', followup_task: followupTask,
    note_digest: event.event_digest, recorded_at: event.recorded_at, result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}
