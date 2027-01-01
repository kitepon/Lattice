// The diagrams of a task, derived from one plan's records, marks and edges. Pure.
// docs/architecture/dfd-task-diagrams.md "Words"

import { projectTodoCrossPlanDependencies, projectTodoTaskDiagrams } from './todo-store.mjs';

const OPEN = new Set(['pending', 'in-progress', 'blocked']);

/** `Map<task_id, [upstream task_id]>`: hard dependencies, joins and the plan's own live ledger edges (from `ledger`). */
function upstreamEdges(member, ledger) {
  const planKey = member.plan.plan_key;
  const parents = new Map(member.plan.tasks.map(({ task_id: id }) => [id, []]));
  const add = (from, to) => {
    if (from.plan_key === planKey && to.plan_key === planKey && from.project_id === to.project_id
      && parents.has(from.task_id)) parents.get(to.task_id)?.push(from.task_id);
  };
  for (const { from, to } of member.plan.hard_dependencies ?? []) add(from, to);
  for (const { after, before } of member.plan.joins ?? []) for (const from of after) add(from, before);
  for (const { from, to, resolution } of ledger) {
    if (resolution?.kind !== 'removed') add(from, to);
  }
  return parents;
}

function ancestorsOf(parents, taskId) {
  const found = new Set();
  const queue = [...parents.get(taskId) ?? []];
  while (queue.length > 0) {
    const id = queue.pop();
    if (found.has(id)) continue;
    found.add(id);
    queue.push(...parents.get(id) ?? []);
  }
  return found;
}

/**
 * One plan's diagram facts. `branching` false = the plan takes no light revision, so no task counts as branched.
 * `ledger` = `projectTodoCrossPlanDependencies` of the chart; a caller that asks for many plans computes it once.
 * `of(taskId)` → `{recorded, sources, gaps, branched, drawing, parallel}` (`parallel`: the tasks that branch it).
 */
export function projectTaskDiagrams({ member, members = [member], ledger = projectTodoCrossPlanDependencies(members), branching = true }) {
  const parents = upstreamEdges(member, ledger);
  const { records, marks } = projectTodoTaskDiagrams(member.plan_scoped?.events);
  const status = new Map((member.tasks ?? []).map(({ task_id: id, status: value }) => [id, value]));
  const ancestors = new Map([...parents.keys()].map((id) => [id, ancestorsOf(parents, id)]));
  const openOthers = [...parents.keys()].filter((id) => OPEN.has(status.get(id)) && !marks.has(id));
  const of = (taskId) => {
    const sources = [];
    const gaps = [];
    const seen = new Set();
    const queue = [taskId];
    while (queue.length > 0) {
      const id = queue.shift();
      if (seen.has(id)) continue;
      seen.add(id);
      const retired = status.get(id) === 'retired';
      if (!retired && records.has(id)) sources.push(id);
      else if (!retired && marks.has(id)) gaps.push(id);
      else queue.push(...parents.get(id) ?? []);
    }
    const mine = ancestors.get(taskId) ?? new Set();
    const parallel = !branching || marks.has(taskId) || !OPEN.has(status.get(taskId)) ? [] : openOthers.filter((other) => {
      const theirs = ancestors.get(other);
      return other !== taskId && !mine.has(other) && !theirs.has(taskId) && [...mine].some((id) => theirs.has(id));
    });
    return { recorded: sources.length > 0 && gaps.length === 0, sources: sources.sort(), gaps: gaps.sort(),
      branched: parallel.length > 0, drawing: marks.has(taskId), parallel: parallel.sort() };
  };
  return { of, records, marks, status, ancestors };
}

/** The `member.diagrams` rows of the display read: the open tasks only. */
export function displayDiagrams({ member, ledger, branching }) {
  const facts = projectTaskDiagrams({ member, ledger, branching });
  return member.plan.tasks.filter(({ task_id: id }) => OPEN.has(facts.status.get(id))).map(({ task_id: id }) => {
    const { recorded, sources, branched, drawing } = facts.of(id);
    return { task_id: id, recorded, sources, branched, drawing };
  });
}

/** The start that holds the task now or last: `{agent, current}` (current = made in this plan version), or null. */
export function lastStart(member, taskId) {
  const start = member.journal.events.findLast((event) => event.kind === 'start' && event.task_id === taskId
    && event.payload?.start_mode !== 'historical_import');
  return start === undefined ? null : { agent: start.actor.agent, current: start.plan_version === member.plan.plan_version };
}

/** The agent holding an in-progress task (the last `start` of this plan version), or null. */
export function holderOf(member, taskId) {
  if (member.tasks.find(({ task_id: id }) => id === taskId)?.status !== 'in-progress') return null;
  const start = lastStart(member, taskId);
  return start?.current ? start.agent : null;
}
