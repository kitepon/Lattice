// Store graph validation: merged plan graph and cross-plan dependency shape checks.
// Part of the Store split (Issue #350); src/todo-store.mjs re-exports the public surface.
import { canonicalizeTodoArtifact, todoTaskPin } from './todo-contracts.mjs';
import { isDecoupledPhaseTodoPlanSchema, projectTodoCrossPlanDependencies } from './todo-store-view.mjs';
import { fail } from './todo-store-base.mjs';

/**
 * Validates the merged graph and returns cross-plan findings (u03 A24/A25b/N6): a reference into
 * another plan never refuses for a stale digest or a removed endpoint; a removed endpoint's edge
 * is left out of the graph. Same-plan shape and merged cycles still refuse.
 */
export function validateMergedGraph(members, crossPlanDependencies = projectTodoCrossPlanDependencies(members),
  { newPlanKey = null } = {}) {
  const findings = [];
  const tasks = new Map();
  for (const member of members) for (const task of member.plan.tasks) {
    tasks.set(`${member.plan.project_id}\0${member.plan.plan_key}\0${task.task_id}`, member.plan.topology_digest);
  }
  const adjacency = new Map([...tasks.keys()].map((key) => [key, []]));
  const phases = new Map();
  for (const member of members) {
    if (!isDecoupledPhaseTodoPlanSchema(member.plan.schema)) continue;
    for (const phase of member.plan.phases) {
      const key = `phase\0${member.plan.project_id}\0${member.plan.plan_key}\0${phase.phase_id}`;
      phases.set(key, member.plan.topology_digest);
      adjacency.set(key, []);
    }
  }
  // Returns the node key, or null when a foreign endpoint is gone (the edge is then skipped).
  const bindIn = (nodes, key, ref, ownerPlan, eventDigest, side, danglingReason) => {
    const foreign = ref.project_id !== ownerPlan.project_id || ref.plan_key !== ownerPlan.plan_key;
    const topology = nodes.get(key);
    const finding = (reason) => findings.push({ owner_plan_key: ownerPlan.plan_key,
      event_digest: eventDigest, side, ref: structuredClone(ref), reason });
    // A plan being created is new input: it must name existing endpoints at their current topology.
    const strict = !foreign || ownerPlan.plan_key === newPlanKey;
    if (topology === undefined) {
      if (strict) fail('STORE_INCONSISTENT', danglingReason);
      finding('endpoint_missing');
      return null;
    }
    if (foreign && ref.expected_topology_digest === undefined) fail('STORE_INCONSISTENT', 'cross_plan_binding_missing');
    // A task pin (ADR 0206) names the task: it never goes stale while the task exists (its absence is endpoint_missing above).
    // Any other pin is a topology digest. shortcut: a remap onto ids that all stay in the plan (a swap) is not seen, upgrade to a migration check if one occurs.
    const stale = ref.expected_topology_digest !== undefined && topology !== ref.expected_topology_digest
      && ref.expected_topology_digest !== todoTaskPin(ref);
    if (stale) {
      if (foreign && ownerPlan.plan_key === newPlanKey) fail('STORE_INCONSISTENT', 'binding_stale');
      finding('binding_stale');
    }
    return key;
  };
  const bind = (ref, ownerPlan, eventDigest = null, side = null) => bindIn(tasks,
    `${ref.project_id}\0${ref.plan_key}\0${ref.task_id}`, ref, ownerPlan, eventDigest, side, 'dangling_dependency');
  const bindPhase = (ref, ownerPlan) => bindIn(phases,
    `phase\0${ref.project_id}\0${ref.plan_key}\0${ref.phase_id}`, ref, ownerPlan, null, 'from',
    'dangling_phase_dependency');
  for (const { plan } of members) {
    for (const edge of plan.hard_dependencies) {
      const from = bind(edge.from, plan, null, 'from'); const to = bind(edge.to, plan, null, 'to');
      if (from === null || to === null) continue;
      if (from === to) fail('STORE_INCONSISTENT', 'self_edge');
      adjacency.get(from).push(to);
    }
    for (const join of plan.joins) {
      const before = bind(join.before, plan, null, 'to');
      for (const afterRef of join.after) {
        const after = bind(afterRef, plan, null, 'from');
        if (before === null || after === null) continue;
        if (after === before) fail('STORE_INCONSISTENT', 'join_self_edge');
        adjacency.get(after).push(before);
      }
    }
    if (isDecoupledPhaseTodoPlanSchema(plan.schema)) {
      for (const task of plan.tasks) {
        const taskKey = `${plan.project_id}\0${plan.plan_key}\0${task.task_id}`;
        const phaseKey = `phase\0${plan.project_id}\0${plan.plan_key}\0${task.phase_id}`;
        adjacency.get(taskKey).push(phaseKey);
      }
      for (const phase of plan.phases) {
        const to = `phase\0${plan.project_id}\0${plan.plan_key}\0${phase.phase_id}`;
        for (const predecessor of phase.predecessor_phase_ids) {
          adjacency.get(`phase\0${plan.project_id}\0${plan.plan_key}\0${predecessor}`).push(to);
        }
      }
      for (const edge of plan.phase_accept_dependencies) {
        const from = bindPhase(edge.from, plan); const to = bind(edge.to, plan, null, 'to');
        if (from !== null && to !== null) adjacency.get(from).push(to);
      }
    }
  }
  for (const dependency of crossPlanDependencies) {
    const owner = members.find(({ plan }) => plan.project_id === dependency.to.project_id
      && plan.plan_key === dependency.to.plan_key);
    if (owner === undefined) fail('STORE_INCONSISTENT', 'cross_plan_dependency_owner_missing');
    // xchart S2: a predecessor on another chart is Plan's node (read there); no finding, no adjacency here.
    if (dependency.from.project_id !== owner.plan.project_id) continue;
    const digest = dependency.event_digest ?? null;
    const from = bind(dependency.from, owner.plan, digest, 'from');
    const to = bind(dependency.to, owner.plan, digest, 'to');
    if (from === null || to === null) continue;
    if (from === to) fail('STORE_INCONSISTENT', 'self_edge');
    adjacency.get(from).push(to);
  }
  const colors = new Map();
  const stack = [];
  // a18: name the closed path (first node repeated last), not just that one exists.
  const nodeRef = (key) => {
    const parts = key.split('\0');
    return parts[0] === 'phase' ? { plan_key: parts[2], phase_id: parts[3] } : { plan_key: parts[1], task_id: parts[2] };
  };
  const visit = (node) => {
    if (colors.get(node) === 1) {
      fail('STORE_INCONSISTENT', 'merged_cycle', { cycle: [...stack.slice(stack.indexOf(node)), node].map(nodeRef) });
    }
    if (colors.get(node) === 2) return;
    colors.set(node, 1); stack.push(node);
    for (const next of adjacency.get(node)) visit(next);
    stack.pop(); colors.set(node, 2);
  };
  for (const node of adjacency.keys()) visit(node);
  // A join binds `before` once per member: keep one finding per identity, in code-unit order.
  const order = (finding) => JSON.stringify([finding.owner_plan_key, finding.event_digest ?? '',
    finding.side, finding.ref.plan_key, finding.ref.task_id ?? finding.ref.phase_id, finding.reason]);
  return [...new Map(findings.map((finding) => [canonicalizeTodoArtifact(finding), finding])).values()]
    .sort((left, right) => (order(left) < order(right) ? -1 : order(left) > order(right) ? 1 : 0));
}

export function crossPlanDependencyTask(store, ref) {
  const member = store.members.find(({ plan }) => plan.project_id === ref.project_id
    && plan.plan_key === ref.plan_key);
  if (member === undefined) fail('DEPENDENCY_INVALID', 'dependency_plan_not_found', { ref });
  if (member.plan.topology_digest !== ref.expected_topology_digest && ref.expected_topology_digest !== todoTaskPin(ref)) {
    fail('DEPENDENCY_STALE', 'dependency_topology_stale', {
      ref, actual_topology_digest: member.plan.topology_digest,
    });
  }
  const task = member.tasks.find(({ task_id: taskId }) => taskId === ref.task_id);
  if (task === undefined) fail('DEPENDENCY_INVALID', 'dependency_task_not_found', { ref });
  return { member, task };
}
