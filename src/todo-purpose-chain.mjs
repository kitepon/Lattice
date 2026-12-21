// Task purpose (ADR 0208, docs/architecture/dfd-purpose-chain.md): the deterministic authoring gate and the downstream
// purpose_chain projection. Pure: no Store read, no I/O. Callers pass plans (or create-shaped inputs) and live in-plan edges.

import { explainTodoDesignMemo, isTodoDesignMemo } from './todo-contracts.mjs';
import { TodoStoreError } from './todo-store-base.mjs';
import { projectTodoCrossPlanDependencies } from './todo-store-view.mjs';

export const PURPOSE_REQUIRED_PROMPT = 'この工程が終わった結果、次の工程や利用者がどうなれる状態にしたいか（これが無いと何が困るか）を purpose に書いてください。';
export const PURPOSE_PLACEHOLDER_PROMPT = 'purpose に NO_PLAN や雛形文字列は使えません。目的の無い工程は登録せず、実現したい状態を書くか工程自体を外してください。';
export const PURPOSE_RESTATES_WORK_PROMPT = 'purpose が作業名（title / design_memo）の言い換えになっています。『何をするか』ではなく『作業の結果、次の工程や利用者がどうなれる状態にしたいか』を書いてください。';
export const PURPOSE_CHAIN_PATH_LIMIT = 8;

// Longest first, so 'するためです' wins over 'するため'.
const JA_SUFFIXES = ['を実施するため', 'を実現するため', 'を行うため', 'を目的とする', 'を実現する', 'するためです', 'するため', 'すること', 'のため', 'する'];
const EN_PREFIXES = ['in order to ', 'so that ', 'to ', 'for '];
const EN_SUFFIXES = [' is implemented', ' is done'];

/** NFKC + lowercase + boilerplate-affix stripping; two texts with the same stem say the same work. */
export function purposeStem(value) {
  let text = String(value ?? '').normalize('NFKC').trim().toLowerCase();
  for (const prefix of EN_PREFIXES) if (text.startsWith(prefix)) { text = text.slice(prefix.length); break; }
  for (const suffix of EN_SUFFIXES) if (text.endsWith(suffix)) { text = text.slice(0, -suffix.length); break; }
  const punctuation = /[\s、。.,:：;；!！?？「」『』()（）[\]`'"]/gu;
  text = text.replace(punctuation, '');
  for (const suffix of JA_SUFFIXES) {
    if (text.length > suffix.length && text.endsWith(suffix)) {
      // 'を実現する' keeps the object ('Xを実現する' -> 'X'); a bare 'する' keeps the verb stem ('Xを実装する' -> 'Xを実装').
      text = text.slice(0, -suffix.length);
      break;
    }
  }
  return text;
}

/** True when the purpose says the same thing as the title or the design memo. */
export function isPurposeWorkRestatement(purpose, title, designMemo) {
  const stem = purposeStem(purpose);
  return stem === '' || stem === purposeStem(title) || (typeof designMemo === 'string' && designMemo.trim() !== '' && stem === purposeStem(designMemo));
}

const PLACEHOLDER = /^\s*<[^<>\n]*>/u;

/**
 * The first violation of one task's purpose as { code, reason, prompt, expected?, actual? }, or null.
 * code is the CLI error code: PURPOSE_REQUIRED for a missing value, INPUT_INVALID otherwise.
 */
export function explainPurpose({ purpose, title, design_memo: designMemo }) {
  if (typeof purpose !== 'string' || purpose.trim() === '') {
    return { code: 'PURPOSE_REQUIRED', reason: 'purpose_empty', prompt: PURPOSE_REQUIRED_PROMPT,
      expected: { type: 'string', non_whitespace: true }, actual: { type: purpose === null ? 'null' : typeof purpose } };
  }
  if (purpose.trim() === 'NO_PLAN' || PLACEHOLDER.test(purpose)) {
    return { code: 'INPUT_INVALID', reason: 'purpose_placeholder_refused', prompt: PURPOSE_PLACEHOLDER_PROMPT };
  }
  if (!isTodoDesignMemo(purpose)) {
    const explained = explainTodoDesignMemo(purpose);
    return { code: 'INPUT_INVALID', reason: 'purpose_invalid', prompt: PURPOSE_REQUIRED_PROMPT, expected: explained.expected, actual: explained.actual };
  }
  if (isPurposeWorkRestatement(purpose, title, designMemo)) {
    return { code: 'INPUT_INVALID', reason: 'purpose_restates_work', prompt: PURPOSE_RESTATES_WORK_PROMPT };
  }
  return null;
}

/** The refusal for one violation at pointer (the Store error shape the authoring entrances already throw). */
export function purposeRefusal(violation, pointer, extra = {}) {
  const { code, reason, prompt, expected, actual } = violation;
  return new TodoStoreError(code, reason, undefined, {
    violation_kind: reason, pointer, ...(expected === undefined ? {} : { expected }), ...(actual === undefined ? {} : { actual }),
    prompt, next_action: prompt, ...extra,
  });
}

/** Throws the refusal for the first task whose purpose is not acceptable. tasks: [{purpose, title, design_memo}] with pointer(i). */
export function assertTaskPurposes(tasks, pointer) {
  for (const [index, task] of tasks.entries()) {
    const violation = explainPurpose(task ?? {});
    if (violation !== null) throw purposeRefusal(violation, pointer(index));
  }
}

const samePlan = (plan, ref) => ref?.plan_key === plan.plan_key && (ref.project_id === undefined || ref.project_id === plan.project_id);

/** Forward adjacency (prerequisite -> sorted dependents) over the plan's own edges plus live in-plan predecessor edges. */
export function planForwardEdges(plan, extraEdges = []) {
  const next = new Map(plan.tasks.map((task) => [task.task_id, new Set()]));
  const add = (from, to) => { if (next.has(from) && next.has(to) && from !== to) next.get(from).add(to); };
  for (const { from, to } of plan.hard_dependencies ?? []) if (samePlan(plan, from) && samePlan(plan, to)) add(from.task_id, to.task_id);
  for (const { before, after } of plan.joins ?? []) {
    if (!samePlan(plan, before)) continue;
    for (const ref of after ?? []) if (samePlan(plan, ref)) add(ref.task_id, before.task_id);
  }
  for (const { from, to } of extraEdges) if (samePlan(plan, from) && samePlan(plan, to)) add(from.task_id, to.task_id);
  return new Map([...next].map(([id, set]) => [id, [...set].sort()]));
}

const node = (byId, id, goal) => {
  const task = byId.get(id);
  return { task_id: id, title: task.title ?? null, purpose: task.purpose ?? null, is_goal: goal };
};
const lineOf = (path) => path.map((step) => '[' + step.task_id + '] ' + (typeof step.purpose === 'string' && step.purpose !== '' ? step.purpose : (step.title ?? step.task_id) + ' (purpose未記録)')).join(' → ');

const shapeChain = (routes, truncated, nodeFor) => {
  const shaped = routes.slice(0, PURPOSE_CHAIN_PATH_LIMIT + 1).map((ids) => {
    const path = ids.map((id, index) => nodeFor(id, index === ids.length - 1));
    return { path, line: lineOf(path) };
  });
  const [primary, ...others] = shaped;
  const extra = others.slice(0, PURPOSE_CHAIN_PATH_LIMIT);
  return { path: primary.path, line: primary.line,
    ...(extra.length === 0 ? {} : { additional_paths: extra, ...(truncated || others.length > PURPOSE_CHAIN_PATH_LIMIT ? { truncated: true } : {}) }) };
};

// Trail-aware DFS: the reference enumeration (and the only one that is right for nodes that can reach a cycle).
const walkRoutes = (forward, taskId) => {
  const routes = [];
  let truncated = false;
  const walk = (id, trail) => {
    if (routes.length > PURPOSE_CHAIN_PATH_LIMIT) { truncated = true; return; }
    const successors = (forward.get(id) ?? []).filter((next) => !trail.includes(next));
    if (successors.length === 0) { routes.push([...trail]); return; }
    for (const next of successors) walk(next, [...trail, next]);
  };
  walk(taskId, [taskId]);
  return { routes, truncated };
};

/**
 * purpose_chain of one task: { path, line, additional_paths?, truncated? }. path = the lexicographically first route along
 * existing forward edges to a sink (goal) task. additional_paths = the other routes (same shape), capped, in lexicographic order.
 */
export function derivePurposeChain(plan, taskId, extraEdges = [], forward = planForwardEdges(plan, extraEdges)) {
  const byId = new Map(plan.tasks.map((task) => [task.task_id, task]));
  if (!byId.has(taskId)) return null;
  const { routes, truncated } = walkRoutes(forward, taskId);
  return shapeChain(routes, truncated, (id, last) => node(byId, id, last && (forward.get(id) ?? []).length === 0));
}

/**
 * purpose_chain of every task of a plan in O(V+E): Kahn reverse-peeling gives each acyclic-downstream node its capped suffix routes
 * from its successors' (same order and truncation as the DFS above); nodes that can reach a cycle fall back to the trail-aware walk.
 * Returns Map<task_id, purpose_chain> with the exact derivePurposeChain shape.
 */
export function derivePurposeChainsForPlan(plan, extraEdges = [], forward = planForwardEdges(plan, extraEdges)) {
  const byId = new Map(plan.tasks.map((task) => [task.task_id, task]));
  const plain = new Map();
  const goal = new Map();
  for (const id of byId.keys()) { plain.set(id, node(byId, id, false)); goal.set(id, { ...plain.get(id), is_goal: true }); }
  const nodeFor = (id, last) => (last && (forward.get(id) ?? []).length === 0 ? goal : plain).get(id);
  const preds = new Map([...byId.keys()].map((id) => [id, []]));
  const outdegree = new Map();
  for (const [id, successors] of forward) { outdegree.set(id, successors.length); for (const next of successors) preds.get(next)?.push(id); }
  const queue = [...byId.keys()].filter((id) => (outdegree.get(id) ?? 0) === 0);
  const memo = new Map();
  for (let head = 0; head < queue.length; head++) {
    const id = queue[head];
    const successors = forward.get(id) ?? [];
    if (successors.length === 0) memo.set(id, { routes: [[id]], truncated: false });
    else {
      const routes = [];
      let truncated = false;
      for (const next of successors) {
        const below = memo.get(next);
        if (below.truncated) truncated = true;
        for (const route of below.routes) {
          if (routes.length > PURPOSE_CHAIN_PATH_LIMIT) { truncated = true; break; }
          routes.push([id, ...route]);
        }
      }
      memo.set(id, { routes, truncated });
    }
    for (const before of preds.get(id)) {
      outdegree.set(before, outdegree.get(before) - 1);
      if (outdegree.get(before) === 0) queue.push(before);
    }
  }
  const chains = new Map();
  for (const id of byId.keys()) {
    const { routes, truncated } = memo.get(id) ?? walkRoutes(forward, id);
    chains.set(id, shapeChain(routes, truncated, nodeFor));
  }
  return chains;
}

/** purpose_chain for each named task: [{ task_id, purpose, purpose_chain }]. */
export function derivePurposeChains(plan, taskIds, extraEdges = []) {
  const byId = new Map(plan.tasks.map((task) => [task.task_id, task]));
  const chains = derivePurposeChainsForPlan(plan, extraEdges);
  return taskIds.filter((id) => byId.has(id)).map((id) => ({ task_id: id, purpose: byId.get(id).purpose ?? null,
    purpose_chain: chains.get(id) }));
}

/** Live in-plan predecessor edges of a Store view (cross_plan_dependency ledger) as {from, to} refs of one plan. */
export function ledgerEdgesOf(plan, crossPlanDependencies) {
  return (crossPlanDependencies ?? []).filter(({ from, to, resolution }) => (resolution ?? null) === null
    && from?.plan_key === plan.plan_key && to?.plan_key === plan.plan_key && from.project_id === to.project_id)
    .map(({ from, to }) => ({ from, to }));
}

/** Live in-plan predecessor edges of the store's plan (read at call time, so a later `todo predecessor add` shows at once). */
export function liveInPlanEdges(store, plan) {
  return ledgerEdgesOf(plan, projectTodoCrossPlanDependencies(store.members));
}

/** purpose_chain of every root task (no prerequisite in the plan): the one-line routes a plan opens with, down to its goals. */
export function derivePurposeChainRoots(plan, extraEdges = []) {
  const forward = planForwardEdges(plan, extraEdges);
  const hasPrerequisite = new Set([...forward.values()].flat());
  return derivePurposeChains(plan, plan.tasks.map(({ task_id: id }) => id).filter((id) => !hasPrerequisite.has(id)), extraEdges);
}

const AUTHORED_FIELDS = ['title', 'kind', 'lane', 'design_memo', 'done_condition', 'phase_id'];
const authoredKey = (task) => JSON.stringify(AUTHORED_FIELDS.map((field) => (field === 'kind' ? task?.kind ?? 'task' : task?.[field] ?? null)));

/**
 * ADR 0208 §2.4: the tasks of a desired plan that keep `purpose: null` because they are carried untouched from a plan that never
 * recorded one (previous task exists, has no purpose, and none of its authored fields change). Everything else needs a purpose.
 */
export function legacyCarriedTaskIds(previousPlan, desiredTasks) {
  const previous = new Map((previousPlan?.tasks ?? []).map((task) => [task.task_id, task]));
  return new Set((desiredTasks ?? []).filter((task) => {
    const before = previous.get(task?.task_id);
    return before !== undefined && (before.purpose ?? null) === null && authoredKey(before) === authoredKey(task);
  }).map((task) => task.task_id));
}

/** Refuses the first desired task that lacks an acceptable purpose, except tasks carried untouched from a legacy plan. */
export function assertRevisionPurposes(previousPlan, desiredTasks, pointer) {
  const carried = legacyCarriedTaskIds(previousPlan, desiredTasks);
  for (const [index, task] of desiredTasks.entries()) {
    if (carried.has(task?.task_id) && (task.purpose === null || task.purpose === undefined)) continue;
    const violation = explainPurpose(task ?? {});
    if (violation !== null) throw purposeRefusal(violation, pointer(index));
  }
}
