// Archive of finished plans (docs/architecture/dfd-store-archive.md). Store ports; Plan consumes them through
// the facade src/todo-store.mjs. There is no restore (Owner, 2026-12-29): a move is a rename and deletes nothing.
import { TodoStoreError } from './todo-store-base.mjs';
import { isOpenTree, projectTodoCrossPlanDependencies } from './todo-store-view.mjs';
import { projectTodoTrees } from './todo-trees.mjs';

export const ARCHIVE_ROOT_REF = '.lattice/todo/archive';

const notImplemented = (name) => { throw new Error(`${name}: port published, not implemented yet`); };

/**
 * The plans of a verified Store view that leave the working store, sorted. Pure.
 * A plan stays when it holds a task of an open tree, has a pending audit, is in `heldPlanKeys` (Plan: pending
 * structure finalization), or a live reference links it to a plan that stays. If every plan would move, the
 * group finished last stays (a manifest needs one plan).
 */
export function finishedTodoArchivePlanKeys(store, { heldPlanKeys }) {
  const links = new Map(store.members.map(({ plan }) => [plan.plan_key, new Set()]));
  const link = (from, to) => {
    if (from?.project_id !== store.project_id || to?.project_id !== store.project_id) return;
    if (!links.has(from.plan_key) || !links.has(to.plan_key)) return;
    links.get(from.plan_key).add(to.plan_key);
    links.get(to.plan_key).add(from.plan_key);
  };
  for (const { plan } of store.members) {
    for (const edge of plan.hard_dependencies) link(edge.from, edge.to);
    for (const join of plan.joins) for (const after of join.after) link(after, join.before);
    for (const edge of plan.phase_accept_dependencies ?? []) link(edge.from, edge.to);
  }
  for (const edge of projectTodoCrossPlanDependencies(store.members)) link(edge.from, edge.to);

  const groupOf = (planKey, seen) => {
    const group = [planKey];
    seen.add(planKey);
    for (const current of group) {
      for (const next of links.get(current)) if (!seen.has(next)) { seen.add(next); group.push(next); }
    }
    return group;
  };
  const staying = new Set(heldPlanKeys);
  for (const tree of projectTodoTrees(store).filter(isOpenTree)) {
    for (const { plan_key: planKey } of tree.tasks) staying.add(planKey);
  }
  for (const { plan, phases } of store.members) {
    if (!phases.every(({ status }) => status === 'accepted' || status === 'closed_unaudited')) staying.add(plan.plan_key);
  }
  const seen = new Set();
  const groups = store.members.map(({ plan }) => plan.plan_key)
    .flatMap((planKey) => (seen.has(planKey) ? [] : [groupOf(planKey, seen)]));
  let moving = groups.filter((group) => !group.some((planKey) => staying.has(planKey)));
  if (moving.length === groups.length && moving.length > 0) {
    const finishedAt = new Map(store.members.map(({ plan, journal }) => [plan.plan_key, journal.events.at(-1).recorded_at]));
    const last = (group) => group.map((planKey) => finishedAt.get(planKey)).sort().at(-1);
    const newest = moving.reduce((best, group) => (last(group) > last(best) ? group : best));
    moving = moving.filter((group) => group !== newest);
  }
  return moving.flat().sort();
}

/**
 * Move every plan `finishedTodoArchivePlanKeys` names, under the Store lock then the notes lock, judged again
 * there with `await heldPlanKeys(view)`. Do not call it while holding either lock.
 * Returns `{archived: [plan_key], skipped: [{plan_key, reason: 'target_exists'}]}`; throws TodoStoreError on a
 * failed move (a caller that archives as its last step catches it: the command itself already succeeded).
 */
export async function archiveFinishedTodoTrees({ repoRoot, heldPlanKeys, now } = {}) {
  return notImplemented('archiveFinishedTodoTrees');
}

/**
 * Reads only the index; never an archived plan. `{state: 'unread', reason}` when missing or unreadable while
 * plans are archived (never treat it as "not archived"), else
 * `{state: 'read', plans: [{plan_key, plan_version, finished_at, group: [plan_key], tasks: [{task_id, status, title,
 * content_digest, tree_id, done_at, finished_at, last_event: {kind, event_digest, recorded_at, actor} | null,
 * waits_on: [<projectTodoCrossPlanDependencies record>]}]}]}`. A chart without an archive is read with `plans: []`.
 */
export async function readTodoArchiveIndex({ repoRoot } = {}) {
  return notImplemented('readTodoArchiveIndex');
}

/** `{state: 'read', closed: {trees, tasks}, last_activity_at: string | null}` of the archive, or `{state: 'unread', reason}`. */
export async function readTodoArchiveSummary({ repoRoot } = {}) {
  return notImplemented('readTodoArchiveSummary');
}

/**
 * One archived plan as a `readTodoStore` view with exactly that member plus `archived: true`, or null when the
 * key is not archived. Its notes need no other port: the note readers find an archived plan's notes by key.
 */
export async function readTodoArchivedPlan({ repoRoot, planKey, now } = {}) {
  return notImplemented('readTodoArchivedPlan');
}

/** The answer to any write aimed at an archived plan. */
export function todoPlanArchivedError(planKey) {
  return new TodoStoreError('PLAN_ARCHIVED', 'plan_archived', `plan ${planKey} is archived`, {
    plan_key: planKey,
    next_action: 'The plan is finished and archived, so nothing was written. Put follow-up work into a new plan.',
  });
}

/**
 * Throws `todoPlanArchivedError` when the plan is archived (decided from its archive folder, not the index);
 * returns otherwise. Call it where a write command does not find its plan. Store writers (event, note, plan
 * creation with an archived key) refuse by themselves.
 */
export async function assertTodoPlanNotArchived({ repoRoot, planKey } = {}) {
  return notImplemented('assertTodoPlanNotArchived');
}
