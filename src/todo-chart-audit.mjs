// Open-tree audit as notices (i2, docs/architecture/dfd-finding-handoff.md): on every write that changes a plan or a task, the findings of the
// open trees become notices for the flagged task's lane. Advisory; never gates a write, readiness or completion.

import { digestTodoArtifact } from './todo-contracts.mjs';
import { readPlanBackchainBinding } from './plan-backchain.mjs';
import { IDENTICAL_RESULT_PROPOSAL, prerequisites, served } from './plan-edit-advice.mjs';
import { todoNoticeWaitingDigest } from './todo-notice-store.mjs';
import { readTodoChartMeta } from './todo-store.mjs';
import { isFinishedTodoTaskState, projectTodoCrossPlanDependencies } from './todo-store-view.mjs';
import { projectTodoTrees } from './todo-trees.mjs';

export const AUDIT_KIND = 'audit_finding';
const byText = (left, right) => (left < right ? -1 : left > right ? 1 : 0);

const WHY = {
  unused_output: (plan) => `no declared goal of plan ${plan} reaches its result`,
  goal_not_declared: (plan) => `it ends an open tree of plan ${plan}, which has no declared goal`,
  duplicate_result: (plan, task, related, capability) => `${[task, ...related].join(', ')} declare an identical result and acceptance for a shared consumer in plan ${plan}: "${capability}"`,
};
const PROPOSED = {
  unused_output: (plan, task) => `if it has no other purpose, retire it (lattice todo retire --plan ${plan} --task ${task} --reason <text>); otherwise link a consumer or, if this is a goal result, include {"goal":true,"task_id":"${task}"} in steps with lattice plan backchain --draft`,
  goal_not_declared: (plan, task) => `declare the goal this branch serves with lattice plan backchain --template --plan ${plan} --json and --draft, or retire the branch (lattice todo retire --plan ${plan} --task ${task} --reason <text>)`,
  duplicate_result: () => IDENTICAL_RESULT_PROPOSAL,
};
const NEXT = {
  unused_output: (plan, task) => `lattice todo retire --plan ${plan} --task ${task} --reason <text>`,
  goal_not_declared: (plan) => `lattice plan backchain --template --plan ${plan} --json`,
  duplicate_result: (plan) => `lattice plan show ${plan} --json`,
};

/** The audit findings of the open trees: `[{plan_key, task_id, finding, related, capability?}]`, unfinished tasks only. */
export async function auditFindings({ repoRoot, store }) {
  const open = new Set(projectTodoTrees(store).filter(({ finished, total }) => finished < total)
    .flatMap(({ tasks }) => tasks.map(({ plan_key: plan, task_id: task }) => `${plan}\0${task}`)));
  const crossFrom = new Set(projectTodoCrossPlanDependencies(store.members).map(({ from }) => `${from.plan_key}\0${from.task_id}`));
  const findings = [];
  for (const member of store.members) {
    const { plan } = member;
    const state = new Map(member.tasks.map((task) => [task.task_id, task]));
    const live = (id) => open.has(`${plan.plan_key}\0${id}`) && !isFinishedTodoTaskState(state.get(id));
    if (!plan.tasks.some(({ task_id: id }) => live(id))) continue;
    const mine = (ref) => ref?.plan_key === plan.plan_key;
    const joinAfter = new Map();
    const waited = new Set();
    for (const { from, to } of [...plan.hard_dependencies, ...(plan.phase_accept_dependencies ?? [])]) if (mine(from) && mine(to)) waited.add(from.task_id);
    for (const { before, after } of plan.joins ?? []) {
      if (!mine(before)) continue;
      const ids = after.filter(mine).map((ref) => ref.task_id);
      joinAfter.set(before.task_id, [...(joinAfter.get(before.task_id) ?? []), ...ids]);
      ids.forEach((id) => waited.add(id));
    }
    const binding = await readPlanBackchainBinding({ repoRoot, plan }).catch(() => null);
    if (binding === null) {
      // No recorded goal: every dead end would count as a goal, so the end of an open tree is the finding.
      for (const { task_id: id } of plan.tasks) {
        if (live(id) && !waited.has(id) && !crossFrom.has(`${plan.plan_key}\0${id}`)) {
          findings.push({ plan_key: plan.plan_key, task_id: id, finding: 'goal_not_declared', related: [] });
        }
      }
      continue;
    }
    // The plan's own edges are the truth (a light edit does not rewrite the chain); the chain gives the goal results and their
    // providers' capability and acceptance.
    const features = new Map(binding.chain.features.map((feature) => [feature.feature_id, feature]));
    const goalTasks = binding.chain.goal.required_feature_ids.map((id) => features.get(id)).filter((f) => f?.provider.kind === 'task')
      .map((f) => f.provider.task_id);
    const into = prerequisites(plan);
    const reached = served(into, goalTasks);
    for (const { task_id: id } of plan.tasks) {
      if (live(id) && goalTasks.length > 0 && !reached.has(id)) {
        findings.push({ plan_key: plan.plan_key, task_id: id, finding: 'unused_output', related: [] });
      }
    }
    const resultOf = (id) => {
      const entry = binding.chain.tasks.find((task) => task.task_id === id);
      const feature = features.get(entry?.provides_feature_ids[0]);
      return feature === undefined ? null : { key: `${feature.capability.trim()}\0${feature.acceptance.trim()}`, capability: feature.capability.trim() };
    };
    for (const feeders of into.values()) {
      const groups = new Map();
      for (const id of feeders) {
        const result = live(id) ? resultOf(id) : null;
        if (result !== null) groups.set(result.key, [...(groups.get(result.key) ?? []), { id, capability: result.capability }]);
      }
      for (const group of groups.values()) {
        const ids = group.map(({ id }) => id).sort(byText);
        if (ids.length < 2) continue;
        for (const id of ids) {
          findings.push({ plan_key: plan.plan_key, task_id: id, finding: 'duplicate_result', related: ids.filter((other) => other !== id), capability: group[0].capability });
        }
      }
    }
  }
  return findings;
}

/** One notice per task and finding (recipient = the flagged task's lane; a task with no lane has no recipient). */
export async function projectAuditNotices({ repoRoot, store }) {
  const findings = await auditFindings({ repoRoot, store });
  if (findings.length === 0) return [];
  const meta = await readTodoChartMeta({ repoRoot }).catch(() => null);
  const recorded = typeof meta?.created_by === 'string' && meta.created_by !== '' ? meta.created_by : null;
  const members = new Map(store.members.map((member) => [member.plan.plan_key, member]));
  // A task that feeds two consumers sits in two sibling groups: one notice naming the siblings of both.
  const merged = new Map();
  for (const finding of findings) {
    const key = `${finding.plan_key}\0${finding.task_id}\0${finding.finding}`;
    merged.set(key, { ...finding, related: [...new Set([...(merged.get(key)?.related ?? []), ...finding.related])] });
  }
  const notices = [];
  for (const finding of merged.values()) {
    const member = members.get(finding.plan_key);
    const task = member.plan.tasks.find(({ task_id: id }) => id === finding.task_id);
    if (typeof task.lane !== 'string' || task.lane === '') continue;
    // Never a finding addressed to nobody: with no chart creator recorded, the agent that made the plan is who to report to.
    const planner = member.journal.events[0]?.actor?.agent;
    const owner = recorded ?? (typeof planner === 'string' && planner !== '' ? planner : null);
    const related = [...finding.related].sort(byText);
    // No siblings in the id, so a sibling's done or retire never re-sends it; the empty list keeps the ids of the other findings.
    const noticeId = digestTodoArtifact([AUDIT_KIND, finding.plan_key, finding.task_id, finding.finding, []]);
    const why = WHY[finding.finding](finding.plan_key, finding.task_id, related, finding.capability);
    const proposed = PROPOSED[finding.finding](finding.plan_key, finding.task_id);
    notices.push({
      kind: AUDIT_KIND, notice_id: noticeId, plan_key: finding.plan_key, plan_version: member.plan.plan_version,
      task_id: finding.task_id, title: task.title, lane: task.lane, done_condition: task.done_condition ?? null,
      coordination_mode: member.coordination?.mode ?? null, triggers: [],
      finding: finding.finding, why, proposed_change: proposed, related_task_ids: related, chart_owner: owner,
      waiting: [], waiting_digest: todoNoticeWaitingDigest([]),
      summary: `${finding.plan_key}/${finding.task_id} 「${task.title}」: ${why}. Proposed: ${proposed}. Report this to ${recorded !== null ? `the chart owner ${recorded}` : owner !== null ? `${owner} (no chart owner is recorded; this agent made plan ${finding.plan_key})` : 'whoever made this chart (no creator is recorded: lattice chart set --created-by <id> records one)'}.`,
      next_action: NEXT[finding.finding](finding.plan_key, finding.task_id),
    });
  }
  return notices.sort((left, right) => byText(`${left.plan_key}\0${left.task_id}\0${left.finding}`, `${right.plan_key}\0${right.task_id}\0${right.finding}`));
}
