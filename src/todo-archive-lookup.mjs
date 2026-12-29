// Reads of the archive of finished trees (docs/architecture/dfd-store-archive.md). Index only, except the one plan a reader names.
import path from 'node:path';

import { readTodoArchiveIndex, readTodoArchivedPlan } from './todo-store.mjs';

/** The refusals of a reader whose plan's files are no longer here (docs/architecture/dfd-store-offload.md "Readers"), by `stored`. */
export const TODO_PLAN_NOT_HERE = Object.freeze({ PLAN_STORED_ELSEWHERE: 'elsewhere', PLAN_DELETED: 'deleted' });

/**
 * A missing notes folder reads as "no notes": a reader of an archived plan asks again after reading them, so a removal
 * in between answers by its code and never shows the plan without its notes.
 */
export async function confirmTodoPlanStillHere({ repoRoot, store, planKey }) {
  if (store.archived === true) await readTodoArchivedPlan({ repoRoot, planKey, now: new Date() });
}

/** One chart's archive index. `unread` is never "not archived": a caller keeps waiting and never says gone. */
export async function readTodoArchiveLookup(repoRoot) {
  let index;
  try { index = await readTodoArchiveIndex({ repoRoot }); } catch { index = { state: 'unread' }; }
  const plans = new Map((index.plans ?? []).map((plan) => [plan.plan_key, plan]));
  return { unread: index.state !== 'read', plans,
    task: (planKey, taskId) => plans.get(planKey)?.tasks.find(({ task_id: id }) => id === taskId) ?? null };
}

/** `store`, or the one-plan view of `planKey` (`archived: true`) when that plan left the working store. */
export async function todoStoreForPlan({ repoRoot, store, planKey }) {
  if (planKey === null || store.members.some(({ plan }) => plan.plan_key === planKey)) return store;
  return await readTodoArchivedPlan({ repoRoot, planKey, now: new Date() }) ?? store;
}

/** The same for a chart under the charts root. */
export const readTodoArchivedPlanOfChart = ({ root, projectId, planKey }) =>
  readTodoArchivedPlan({ repoRoot: path.join(path.resolve(root), projectId), planKey, now: new Date() });
