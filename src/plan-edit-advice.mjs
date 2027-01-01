import { readTodoChartMeta } from './todo-store.mjs';

// Advisory only (never a gate, never a message sent): what an edit cut off from its goals, and who to tell.
// Contract: docs/architecture/dfd-finding-handoff.md.
export const ADVICE_SCHEMA = 'lattice.plan_edit_advice.v1';
export const HANDOFF_SCHEMA = 'lattice.finding_handoff.v1';
// Missing or unreadable evidence alone is never a retirement candidate, so it is not handed off.
const HANDOFF_REASONS = new Set(['unused_output', 'duplicate_result', 'planned_provider_has_observation', 'completed_result_matches_planned']);

/** Prerequisite lists inside one plan: hard edges, joins (before waits for each after) and phase accepts. */
export function prerequisites(plan) {
  const into = new Map(plan.tasks.map(({ task_id: id }) => [id, new Set()]));
  const wait = (to, from) => { if (into.has(to) && into.has(from)) into.get(to).add(from); };
  const mine = (ref) => ref?.plan_key === plan.plan_key;
  for (const { from, to } of plan.hard_dependencies ?? []) if (mine(from) && mine(to)) wait(to.task_id, from.task_id);
  for (const { before, after } of plan.joins ?? []) {
    if (mine(before)) for (const ref of after) if (mine(ref)) wait(before.task_id, ref.task_id);
  }
  for (const { from, to } of plan.phase_accept_dependencies ?? []) if (mine(from) && mine(to)) wait(to.task_id, from.task_id);
  return into;
}

export function served(into, goals) {
  const seen = new Set();
  const stack = goals.filter((id) => into.has(id));
  while (stack.length > 0) {
    const id = stack.pop();
    if (seen.has(id)) continue;
    seen.add(id);
    stack.push(...into.get(id));
  }
  return seen;
}

/**
 * Tasks of `before` that served one of its goals (a goal = a task nothing waits for) and no longer serve a goal in `after`.
 * Only the span the edit cut off is returned; new tasks and unrelated purposes are not judged.
 */
export function cutOffByEdit(before, after) {
  const was = prerequisites(before);
  const waited = new Set([...was.values()].flatMap((set) => [...set]));
  const goals = [...was.keys()].filter((id) => !waited.has(id));
  const now = served(prerequisites(after), goals);
  const earlier = served(was, goals);
  return after.tasks.map(({ task_id: id }) => id).filter((id) => earlier.has(id) && !now.has(id));
}

/** The advisory returned with an ordinary plan edit; null when nothing was cut off. */
export async function planEditAdvice({ repoRoot, before, after, states = [] }) {
  const state = new Map(states.map((task) => [task.task_id, task.status]));
  const findings = cutOffByEdit(before, after).filter((id) => state.get(id) !== 'retired').map((id) => ({
    reason: 'unused_output', pointer: `/tasks/${id}`, task_id: id, task_state: state.get(id) ?? null,
    candidate: 'retirement', cause: 'cut_off_by_edit' }));
  if (findings.length === 0) return null;
  return { schema: ADVICE_SCHEMA, advisory: true, plan_key: after.plan_key, findings,
    handoff: await findingHandoff({ repoRoot, planKey: after.plan_key, findings }) };
}

const WHY = {
  unused_output: (f) => f.cause === 'cut_off_by_edit'
    ? 'this edit left nothing waiting for its result, so no goal of the plan needs it any more'
    : 'no goal result of the plan reaches its result',
  planned_provider_has_observation: (f) => `its result was matched to the observation ${f.evidence_ref}`,
  completed_result_matches_planned: (f) => `${f.completed_task} already completed a result with the identical capability and acceptance and recorded completion evidence (an evidence file or message alone does not prove equivalence)`,
};
/** Identical declared text is a hint, not proof of duplicate work; the open-tree notice says the same. */
export const IDENTICAL_RESULT_PROPOSAL = 'nothing is to be done if each task covers a different part; retire one only if they are the same work';
const PROPOSE = (planKey) => ({
  unused_output: (f) => `if it has no other purpose, retire it (lattice todo retire --plan ${planKey} --task ${f.task_id} --reason <text>); otherwise link a task that needs its result`,
  duplicate_result: () => IDENTICAL_RESULT_PROPOSAL,
  completed_result_matches_planned: (f) => `compare the completion evidence of ${f.completed_task} with this task's scope (version, environment, behavior); if it already covers the result, retire this task`,
  planned_provider_has_observation: () => 'compare that observation with the planned result (version, environment, behavior); if it already covers the result, retire the planned task',
});

/**
 * Who to tell and what to say. Recipient = the chart representative = K4 `readTodoChartMeta({repoRoot}).created_by`
 * (K1 `charts list --json` `charts[].created_by`); unreadable or unrecorded stays an advisory with a manual lookup.
 * Returns null when no finding is a candidate. Nothing is sent and nothing waits for an answer.
 */
export async function findingHandoff({ repoRoot, planKey, findings }) {
  const eligible = findings.filter(({ reason }) => HANDOFF_REASONS.has(reason));
  const items = eligible.flatMap((finding) => {
    if (finding.reason === 'duplicate_result') {
      // One item per provider task; results provided by an observation or an open question have no task to change.
      const others = (tid) => finding.task_ids.filter((id) => id !== tid);
      return (finding.task_ids ?? []).map((tid) => ({ task_id: tid, finding: finding.reason,
        why: `${tid} provides the result "${finding.capability}" (${finding.feature_ids.join(', ')}), declared with the identical capability and acceptance${others(tid).length > 0 ? ` as ${others(tid).join(', ')}` : ' by another result'}`,
        proposed_change: PROPOSE(planKey).duplicate_result() }));
    }
    return [{ task_id: finding.task_id ?? null, finding: finding.reason,
      why: WHY[finding.reason](finding), proposed_change: PROPOSE(planKey)[finding.reason](finding),
      ...(finding.task_state === undefined ? {} : { task_state: finding.task_state }) }];
  });
  if (items.length === 0) return null;
  const meta = await readTodoChartMeta({ repoRoot }).catch(() => null);
  const createdBy = typeof meta?.created_by === 'string' && meta.created_by !== '' ? meta.created_by : null;
  return {
    schema: HANDOFF_SCHEMA, request: 'advisory', delivery: 'none',
    recipient: {
      role: 'chart_representative', created_by: createdBy,
      source: 'readTodoChartMeta({repoRoot}).created_by; lattice charts list --json charts[].created_by',
      lookup: createdBy === null
        ? 'created_by is not recorded here: read charts[].created_by of this chart in `lattice charts list --json`, or ask who created the chart' : null,
    },
    items,
    ask: `Advisory, not a gate: tell ${createdBy ?? 'the chart representative'} the affected task, why it was flagged and the proposed change: `
      + items.map((item) => `${item.task_id ?? '(result)'}: ${item.why}; ${item.proposed_change}`).join(' | '),
  };
}

/**
 * `todo done`: the tasks the completion makes unnecessary, from the completed task and the evidence recorded with it.
 * With recorded evidence and a feature chain, a live task that
 * provides a feature with the identical capability and acceptance as one the completed task provides. Scope differences keep
 * results distinct; missing evidence never creates a candidate. Null when nothing is affected. The completion itself is untouched.
 * `plan` and `states` are the committed completion version (what the Store returned from the write), so no chart read is added
 * and a concurrent edit cannot make the advisory describe another version.
 */
export async function completionAdvice({ repoRoot, plan, states, taskId, planVersion, evidence }) {
  const state = new Map(states.map((task) => [task.task_id, task.status]));
  const live = (id) => id !== taskId && !['done', 'retired'].includes(state.get(id));
  const findings = [];
  const binding = evidence === null ? null
    : await (await import('./plan-backchain.mjs')).readPlanBackchainBinding({ repoRoot, plan }).catch(() => null);
  if (binding !== null) {
    const features = new Map(binding.chain.features.map((f) => [f.feature_id, f]));
    const doneTask = binding.chain.tasks.find((t) => t.task_id === taskId);
    for (const id of doneTask?.provides_feature_ids ?? []) {
      const done = features.get(id);
      for (const other of binding.chain.tasks) {
        if (!live(other.task_id)) continue;
        for (const fid of other.provides_feature_ids) {
          const twin = features.get(fid);
          if (twin?.capability.trim() === done.capability.trim() && twin.acceptance.trim() === done.acceptance.trim()) {
            findings.push({ reason: 'completed_result_matches_planned', pointer: `/tasks/${other.task_id}`, task_id: other.task_id,
              task_state: state.get(other.task_id) ?? null, candidate: 'retirement', completed_task: taskId,
              feature_id: fid, completed_feature_id: id, evidence });
          }
        }
      }
    }
  }
  if (findings.length === 0) return null;
  return { schema: ADVICE_SCHEMA, advisory: true, trigger: 'done', plan_key: plan.plan_key, plan_version: planVersion, completed_task: taskId, findings,
    handoff: await findingHandoff({ repoRoot, planKey: plan.plan_key, findings }) };
}
