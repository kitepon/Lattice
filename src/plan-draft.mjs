import { realpath } from 'node:fs/promises';

import {
  isTodoIdentifier, isTodoRef, isTodoTaskKind, todoSelfDigest,
} from './todo-contracts.mjs';
import { TodoStoreError, projectTodoCrossPlanDependencies } from './todo-store.mjs';
import { completeCreateInput } from './todo-authoring-input.mjs';
import { explainPurpose, purposeRefusal } from './todo-purpose-chain.mjs';
import {
  BACKCHAIN_SCHEMA, dropLostRequirements, existingReferenceProblem, readPlanBackchainBinding, sortFindings, taskSignature,
} from './plan-backchain.mjs';

// Goal-side authoring draft (docs/architecture/dfd-plan-draft.md). The AI writes steps downstream-first;
// this module only normalizes them into the existing backchain chain + create-shaped authoring. It reads
// the Store through the caller's member and writes nothing; publication stays in runPlanBackchain.
export const DRAFT_SCHEMA = 'lattice.plan_draft.v1';
const CREATE_SCHEMA = 'lattice.plan_create_input.v7';
const KEYS = ['schema', 'project_id', 'plan_key', 'plan_version', 'base_plan_version', 'actor', 'recorded_at',
  'goal', 'phases', 'final', 'steps', 'observations', 'retire', 'continuity', 'context'];
const MAX_TEXT_BYTES = 16_384; // protects: one text field of an authoring input (memory/store line size), not a count of anything

function fail(reason, pointer, detail = {}) {
  throw new TodoStoreError('PLAN_BACKCHAIN_INVALID', reason, undefined, { pointer, ...detail });
}
const rec = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value) => typeof value === 'string' && value.trim().length > 0
  && Buffer.byteLength(value, 'utf8') <= MAX_TEXT_BYTES;
const push = (list, value) => { if (!list.includes(value)) list.push(value); };

function only(value, allowed, pointer, required = []) {
  if (!rec(value)) fail('draft_shape_invalid', pointer, { expected: { type: 'object' } });
  const unexpected = Object.keys(value).filter((key) => !allowed.includes(key));
  const missing = required.filter((key) => value[key] === undefined);
  if (unexpected.length > 0 || missing.length > 0) {
    fail('draft_keys_invalid', pointer, { unexpected_keys: unexpected, missing_keys: missing, allowed_keys: allowed });
  }
}

function result(value, pointer, withId) {
  only(value, ['capability', 'acceptance', 'feature_id'], pointer, ['capability', 'acceptance']);
  if (!text(value.capability) || !text(value.acceptance)) fail('draft_result_invalid', pointer);
  if (value.feature_id !== undefined && !isTodoIdentifier(value.feature_id)) fail('draft_result_invalid', `${pointer}/feature_id`);
  if (withId && value.feature_id === undefined) {
    fail('draft_result_feature_id_required', `${pointer}/feature_id`, { cause: 'step has no task to name the result' });
  }
  return value;
}

function newTask(task, pointer) {
  only(task, ['task_id', 'purpose', 'title', 'lane', 'design_memo', 'phase_id', 'done', 'reason', 'owns', 'reads', 'kind'], pointer, ['task_id', 'purpose', 'title', 'design_memo']);
  const names = (value) => value === undefined || typeof value === 'string' || (Array.isArray(value) && value.every((v) => typeof v === 'string'));
  if (!isTodoTaskKind(task.kind)) {
    fail('draft_task_invalid', `${pointer}/kind`, { expected: ['task', 'bug'], actual: task.kind ?? null,
      next_action: 'Set kind to "task" (normal work) or "bug" (bug, incident, rejection or vulnerability fix).' });
  }
  // ADR 0208: the purpose gate runs before the shape checks below so a missing or work-restating purpose is named at its own pointer.
  const violation = explainPurpose(task);
  if (violation !== null) throw purposeRefusal(violation, `${pointer}/purpose`);
  if (!isTodoIdentifier(task.task_id) || !text(task.title) || !text(task.design_memo)
    || (task.done !== undefined && !text(task.done)) || (task.reason !== undefined && !text(task.reason))
    || !names(task.owns) || !names(task.reads)) fail('draft_task_invalid', pointer);
  return task;
}

/** Normalizes the draft into { chain, authoring, report }. member is the active plan member or null. */
export async function compilePlanDraft({ repoRoot, draft, draftRef, member, store, env, now = new Date() }) {
  only(draft, KEYS, '/', ['schema', 'plan_key']);
  if (draft.schema !== DRAFT_SCHEMA) fail('schema_invalid', '/schema', { expected: DRAFT_SCHEMA, actual: draft.schema });
  if (!isTodoIdentifier(draft.plan_key)) fail('identifier_invalid', '/plan_key');
  const plan = member?.plan ?? null;
  const planKey = draft.plan_key;
  const projectId = draft.project_id ?? store?.project_id
    ?? (await import('./project-cli.mjs')).identifierFromRepoRoot(repoRoot, 'project');
  if (!isTodoIdentifier(projectId)) fail('identifier_invalid', '/project_id');
  const steps = draft.steps ?? [];
  if (!Array.isArray(steps)) fail('draft_shape_invalid', '/steps', { expected: { type: 'array' } });
  if (plan !== null) {
    if (draft.final !== undefined) {
      fail('final_on_existing_plan', '/final', { next_action: 'Use a step with goal: true and either task + result or task_id.' });
    }
    if (draft.base_plan_version !== undefined && draft.base_plan_version !== plan.plan_version) {
      fail('draft_base_stale', '/base_plan_version', {
        current_plan_version: plan.plan_version,
        next_action: 'Run lattice plan backchain --template --plan ' + planKey + ' --json, keep your steps, set base_plan_version to the current value, then rerun.',
      });
    }
  } else {
    only(draft.final, ['task', 'result'], '/final', ['task', 'result']);
    if (!rec(draft.goal)) fail('goal_missing', '/goal', { expected: ['purpose', 'outcome', 'acceptance'] });
  }
  if (draft.goal !== undefined) {
    only(draft.goal, ['purpose', 'outcome', 'acceptance'], '/goal', ['purpose', 'outcome', 'acceptance']);
    if (!Object.values(draft.goal).every(text)) fail('goal_invalid', '/goal');
  }

  const ref = (id) => ({ project_id: projectId, plan_key: planKey, task_id: id });
  const edgeKey = ({ from, to }) => `${from.plan_key}/${from.task_id}->${to.plan_key}/${to.task_id}`;
  const tasks = new Map((plan?.tasks ?? []).map((task) => [task.task_id, { ...task }]));
  const baseIds = new Set(tasks.keys());
  const edges = [...(plan?.hard_dependencies ?? [])];
  const initialEdges = new Set(edges.map(edgeKey));
  const oldChain = plan === null ? null : (await readPlanBackchainBinding({ repoRoot, plan }))?.chain ?? null;
  const features = new Map((oldChain?.features ?? []).map((f) =>
    [f.feature_id, { ...f, requires_feature_ids: [...f.requires_feature_ids] }]));
  const ctasks = new Map((oldChain?.tasks ?? []).map((t) => [t.task_id, {
    task_id: t.task_id, requires_feature_ids: [...t.requires_feature_ids],
    provides_feature_ids: [...t.provides_feature_ids] }]));
  const placeFindings = [];
  const canonicalRoot = await realpath(repoRoot);
  const taskState = new Map((member?.tasks ?? []).map((t) => [t.task_id, t.status]));
  const added = [];
  const stepContext = [];
  // A draft always writes the current plan version (v10: done_condition and purpose are fields of every task).
  const doneField = true;
  const defaultPhase = draft.phases?.[0]?.phase_id ?? 'main';

  // A join (task waits for several) is a consumption too: its `after` tasks serve the task that waits.
  const joinAfter = new Map();
  for (const join of plan?.joins ?? []) {
    if (join.before.plan_key !== planKey) continue;
    joinAfter.set(join.before.task_id, [...(joinAfter.get(join.before.task_id) ?? []),
      ...join.after.filter((r) => r.plan_key === planKey).map((r) => r.task_id)]);
  }
  const joinNeeded = new Set();
  const introduced = new Map();
  steps.forEach((step, index) => { if (rec(step?.task)) introduced.set(step.task.task_id, index); });

  // A task in the plan that the feature chain does not describe yet is described by its own title, so a legacy
  // plan can be edited from the task the author names (the draft declares only the branch it touches).
  const ensure = (id, pointer) => {
    if (!tasks.has(id)) fail('task_unknown', pointer, { task_id: id, available_task_ids: [...tasks.keys()].sort() });
    // A task a light edit added to a bound plan has an empty chain entry (provides nothing): it is described by its own title too.
    if (!ctasks.has(id) || ctasks.get(id).provides_feature_ids.length === 0) {
      const task = tasks.get(id);
      let featureId = id;
      if (features.has(featureId)) featureId = `${id}-result`;
      if (features.has(featureId)) fail('feature_id_taken', pointer, { feature_id: featureId });
      features.set(featureId, { feature_id: featureId, capability: task.title,
        acceptance: task.done_condition ?? task.title, requires_feature_ids: [],
        provider: { kind: 'task', task_id: id } });
      ctasks.set(id, { task_id: id, requires_feature_ids: ctasks.get(id)?.requires_feature_ids ?? [], provides_feature_ids: [featureId] });
    }
    return ctasks.get(id);
  };
  const soleFeature = (ctask, wanted, pointer) => {
    if (wanted !== undefined) {
      if (!ctask.provides_feature_ids.includes(wanted)) {
        fail('feature_not_provided', pointer, { task_id: ctask.task_id, provides_feature_ids: ctask.provides_feature_ids });
      }
      return wanted;
    }
    if (ctask.provides_feature_ids.length !== 1) {
      fail('feature_ambiguous', pointer, { task_id: ctask.task_id, provides_feature_ids: ctask.provides_feature_ids });
    }
    return ctask.provides_feature_ids[0];
  };
  // A plan with no chain is described whole (the Store revision needs every task covered): each task by its own
  // title, wired by its existing edges. Only the branch the draft touches is assessed afterwards.
  const touched = new Set();
  if (plan !== null && oldChain === null) {
    for (const id of tasks.keys()) ensure(id, '/');
    for (const { from, to } of edges) {
      if (from.plan_key !== planKey || to.plan_key !== planKey) continue;
      const feature = ctasks.get(from.task_id).provides_feature_ids[0];
      push(ctasks.get(to.task_id).requires_feature_ids, feature);
      push(features.get(ctasks.get(to.task_id).provides_feature_ids[0]).requires_feature_ids, feature);
    }
  }
  const addEdge = (from, to) => {
    const edge = { from: ref(from), to: ref(to) };
    if (!edges.some((e) => edgeKey(e) === edgeKey(edge))) edges.push(edge);
  };
  const place = async (step, pointer, phase) => {
    const result0 = result(step.result, `${pointer}/result`, step.task === undefined);
    const provided = [step.task, step.existing, step.unknown].filter((x) => x !== undefined).length;
    if (provided !== 1) fail('draft_provider_invalid', pointer, { expected: 'exactly one of task, existing, unknown' });
    let provider;
    let featureId = result0.feature_id;
    if (step.task !== undefined) {
      const task = newTask(step.task, `${pointer}/task`);
      featureId ??= task.task_id;
      if (tasks.has(task.task_id)) {
        fail('step_task_exists', `${pointer}/task/task_id`, { task_id: task.task_id,
          next_action: 'The plan already has this task: re-read it with lattice plan show and rebase the draft.' });
      }
      provider = { kind: 'task', task_id: task.task_id };
      added.push({ task_id: task.task_id, title: task.title, design_memo: task.design_memo, reason: task.reason ?? null, owns: task.owns, reads: task.reads });
      const phaseId = task.phase_id ?? phase;
      const memo = doneField || task.done === undefined ? task.design_memo : `${task.design_memo}\n完了条件: ${task.done}`;
      tasks.set(task.task_id, { task_id: task.task_id, purpose: task.purpose, title: task.title, lane: task.lane ?? 'main',
        design_memo: memo, narrative_ref: null, narrative_anchor: null, compile_binding: null,
        parent_task_id: null, phase_id: phaseId,
        ...(doneField ? { done_condition: task.done ?? null } : {}),
        ...(task.kind === 'bug' ? { kind: 'bug' } : {}) });
    } else if (step.existing !== undefined) {
      only(step.existing, ['evidence_ref'], `${pointer}/existing`, ['evidence_ref']);
      const given = step.existing.evidence_ref;
      // An observation that cannot be read is a finding, not a refusal: the result stays unresolved and the plan usable.
      const cause = typeof given === 'string' && isTodoRef(given)
        ? await existingReferenceProblem(canonicalRoot, given) : 'not_a_repo_file';
      if (cause === null) provider = { kind: 'existing', evidence_ref: given };
      else {
        provider = { kind: 'unknown', reason: `observation ${typeof given === 'string' ? given : '(invalid)'} is not readable (${cause})`,
          question: 'Which readable repo file records this result, or is it still unobserved?' };
        placeFindings.push({ reason: 'observation_unresolved', pointer: `${pointer}/existing`, evidence_ref: given, cause });
      }
    } else {
      only(step.unknown, ['reason', 'question'], `${pointer}/unknown`, ['reason', 'question']);
      if (!text(step.unknown.reason) || !text(step.unknown.question)) fail('draft_provider_invalid', `${pointer}/unknown`);
      provider = { kind: 'unknown', reason: step.unknown.reason, question: step.unknown.question };
    }
    if (features.has(featureId)) fail('feature_id_taken', `${pointer}/result/feature_id`, { feature_id: featureId });
    features.set(featureId, { feature_id: featureId, capability: result0.capability,
      acceptance: result0.acceptance, requires_feature_ids: [], provider });
    if (provider.kind === 'task') {
      ctasks.set(provider.task_id, { task_id: provider.task_id, requires_feature_ids: [], provides_feature_ids: [featureId] });
    }
    return { featureId, provider };
  };

  for (const afters of joinAfter.values()) for (const id of afters) for (const f of ctasks.get(id)?.provides_feature_ids ?? []) joinNeeded.add(f);
  // Goals of a plan with no chain are its own sinks as they stand before the draft: an edit that cuts a branch off a goal
  // must not turn that branch into a new goal (it is reported as unused instead), and unrelated goals are not rewritten.
  let goalIds = oldChain?.goal.required_feature_ids.slice() ?? (plan === null ? null
    : [...features.keys()].filter((id) => ![...features.values()].some((f) => f.requires_feature_ids.includes(id))
      && !joinNeeded.has(id)));
  if (plan === null) {
    const { featureId } = await place(draft.final, '/final', defaultPhase);
    goalIds = [featureId];
  }
  for (const [index, step] of steps.entries()) {
    const pointer = `/steps/${index}`;
    const goalStep = step?.goal === true;
    if (goalStep && step.task_id !== undefined) {
      only(step, ['goal', 'task_id', 'feature_id'], pointer);
      const task = ensure(step.task_id, `${pointer}/task_id`);
      push(goalIds, soleFeature(task, step.feature_id, `${pointer}/feature_id`));
      touched.add(step.task_id);
      continue;
    }
    if (goalStep) only(step, ['goal', 'task', 'result', 'after'], pointer, ['task', 'result']);
    else only(step, ['before', 'task', 'existing', 'unknown', 'result', 'for', 'after', 'unlink'], pointer, ['before', 'result']);
    const befores = goalStep ? [] : typeof step.before === 'string' ? [step.before] : step.before;
    if (!Array.isArray(befores) || (!goalStep && befores.length === 0) || !befores.every((id) => typeof id === 'string')) {
      fail('draft_step_invalid', `${pointer}/before`, { expected: 'a task id, or a list of task ids that need this result' });
    }
    for (const before of befores) {
      if (tasks.has(before)) continue;
      if (introduced.has(before) && introduced.get(before) > index) {
        fail('step_out_of_order', `${pointer}/before`, { task_id: before, introduced_at_step: introduced.get(before),
          next_action: 'Write the step that adds this task first, or name a task already in the plan.' });
      }
      fail('before_unknown', `${pointer}/before`, { task_id: before, available_task_ids: [...tasks.keys()].sort() });
    }
    // Who already feeds each downstream task (title, lane, state), so a duplicate addition is visible before it is published.
    for (const before of befores) {
      const feeders = new Set([...edges.filter((e) => e.to.plan_key === planKey && e.to.task_id === before && e.from.plan_key === planKey)
        .map((e) => e.from.task_id), ...(joinAfter.get(before) ?? [])]);
      stepContext.push({ step: index, before, already_feeding: [...feeders].sort().filter((id) => tasks.has(id)).map((id) => ({
        task_id: id, title: tasks.get(id).title, lane: tasks.get(id).lane, state: baseIds.has(id) ? taskState.get(id) ?? null : 'new' })) });
    }
    befores.forEach((before) => touched.add(before));
    const consumers = befores.map((before) => {
      const consumer = ensure(before, `${pointer}/before`);
      return { before, consumer, feature: soleFeature(consumer, step.for, `${pointer}/for`) };
    });
    const { featureId, provider } = await place(step, pointer,
      goalStep ? plan?.phases[0]?.phase_id ?? defaultPhase : tasks.get(befores[0]).phase_id);
    if (goalStep) push(goalIds, featureId);
    if (provider.kind === 'task') touched.add(provider.task_id);
    for (const { before, consumer, feature } of consumers) {
      push(consumer.requires_feature_ids, featureId);
      push(features.get(feature).requires_feature_ids, featureId);
      if (provider.kind === 'task') addEdge(provider.task_id, before);
    }
    const after = step.after ?? [];
    if (!Array.isArray(after) || (after.length > 0 && provider.kind !== 'task')) {
      fail('draft_after_invalid', `${pointer}/after`, { expected: 'a list of task ids, only on a step that adds a task' });
    }
    after.forEach((upstream, i) => {
      const at = `${pointer}/after/${i}`;
      const id = typeof upstream === 'string' ? upstream : upstream?.task_id;
      touched.add(id);
      if (!tasks.has(id) || id === provider.task_id) fail('task_unknown', at, { task_id: id, available_task_ids: [...tasks.keys()].sort() });
      const feature = soleFeature(ensure(id, at), typeof upstream === 'string' ? undefined : upstream.feature_id, at);
      push(ctasks.get(provider.task_id).requires_feature_ids, feature);
      push(features.get(featureId).requires_feature_ids, feature);
      addEdge(id, provider.task_id);
    });
    (step.unlink ?? []).forEach((edge, i) => {
      const at = `${pointer}/unlink/${i}`;
      only(edge, ['from', 'to'], at, ['from', 'to']);
      const index2 = edges.findIndex((e) => e.from.plan_key === planKey && e.to.plan_key === planKey
        && e.from.task_id === edge.from && e.to.task_id === edge.to);
      if (index2 < 0) {
        fail('unlink_edge_missing', at, { from: edge.from, to: edge.to,
          next_action: `The plan has no ${edge.from} -> ${edge.to} edge. To drop a requirement left without it, run \`lattice todo predecessor remove --plan ${planKey} --task ${edge.to} --after ${planKey}/${edge.from} --reason <text>\`.` });
      }
      edges.splice(index2, 1);
      touched.add(edge.from); touched.add(edge.to);
      const removed = edgeKey({ from: ref(edge.from), to: ref(edge.to) });
      const stillFed = [...(joinAfter.get(edge.to) ?? []).map((from) => ({ from: ref(from), to: ref(edge.to) })),
        ...projectTodoCrossPlanDependencies(store?.members ?? [])]
        .some((e) => e.from.project_id === projectId && edgeKey(e) === removed);
      if (!stillFed) dropLostRequirements([...features.values()], [...ctasks.values()], [edge]);
    });
  }

  const continuity = [];
  const retired = new Set();
  (draft.retire ?? []).forEach((entry, i) => {
    const at = `/retire/${i}`;
    only(entry, ['task_id', 'reason'], at, ['task_id', 'reason']);
    if (!baseIds.has(entry.task_id) || retired.has(entry.task_id) || !text(entry.reason)) {
      fail('retire_invalid', at, { task_id: entry.task_id, cause: 'must name a task of the active plan once, with a reason' });
    }
    const dependent = [...(plan.joins ?? []), ...(plan.phase_accept_dependencies ?? [])].some((e) =>
      JSON.stringify(e).includes(`"task_id":"${entry.task_id}"`));
    if (dependent) fail('retire_task_referenced', at, { task_id: entry.task_id, cause: 'a join or phase accept names it' });
    retired.add(entry.task_id);
    for (const e of edges) { if (e.from.task_id === entry.task_id) touched.add(e.to.task_id); }
    tasks.delete(entry.task_id);
    for (let k = edges.length - 1; k >= 0; k -= 1) {
      if (edges[k].from.task_id === entry.task_id || edges[k].to.task_id === entry.task_id) {
        if (edges[k].from.plan_key === planKey && edges[k].to.plan_key === planKey) edges.splice(k, 1);
      }
    }
    for (const id of ctasks.get(entry.task_id)?.provides_feature_ids ?? []) {
      if (goalIds?.includes(id)) fail('retire_goal_feature', at, { task_id: entry.task_id, feature_id: id });
      features.delete(id);
      for (const f of features.values()) f.requires_feature_ids = f.requires_feature_ids.filter((r) => r !== id);
      for (const t of ctasks.values()) t.requires_feature_ids = t.requires_feature_ids.filter((r) => r !== id);
    }
    ctasks.delete(entry.task_id);
    continuity.push({ task_id: entry.task_id, policy: 'retire', reason: entry.reason });
  });

  goalIds = goalIds.filter((id) => features.has(id));
  const goal = {
    purpose: draft.goal?.purpose ?? oldChain?.goal.purpose ?? `${planKey}`,
    outcome: draft.goal?.outcome ?? oldChain?.goal.outcome ?? '(plan goal not recorded)',
    acceptance: draft.goal?.acceptance ?? oldChain?.goal.acceptance ?? '(plan goal not recorded)',
    required_feature_ids: goalIds,
  };
  const chain = {
    schema: BACKCHAIN_SCHEMA, authoring_ref: isTodoRef(draftRef) ? draftRef : 'plan-draft.json',
    project_id: projectId, plan_key: planKey, plan_version: plan?.plan_version ?? draft.plan_version ?? 'v1',
    goal, features: [...features.values()], tasks: [...ctasks.values()], chain_digest: '',
  };
  // Existing work keeps its state unless the author says otherwise; a first draft over a plan with no chain
  // must not read "no record" as "everything changed" (it would reset the history).
  const explicit = new Map((draft.continuity ?? []).map((entry, i) => {
    only(entry, ['task_id', 'policy', 'reason'], `/continuity/${i}`, ['task_id', 'policy', 'reason']);
    if (!baseIds.has(entry.task_id) || retired.has(entry.task_id) || !['carry', 'reset'].includes(entry.policy) || !text(entry.reason)) {
      fail('continuity_invalid', `/continuity/${i}`, { task_id: entry.task_id });
    }
    return [entry.task_id, entry];
  }));
  continuity.push(...explicit.values());
  for (const id of baseIds) {
    if (retired.has(id) || explicit.has(id) || !ctasks.has(id)) continue;
    const incomingOf = (list) => list.filter((e) => e.to.task_id === id).map(edgeKey).sort().join();
    if ((oldChain !== null && taskSignature(oldChain, id) !== taskSignature(chain, id))
      || incomingOf(plan.hard_dependencies) !== incomingOf(edges)) {
      continuity.push({ task_id: id, policy: 'carry', reason: 'draft changed its inputs or outputs; recorded state is kept' });
    }
  }
  if (continuity.length > 0) chain.continuity = continuity.sort((a, b) => a.task_id.localeCompare(b.task_id));
  chain.chain_digest = todoSelfDigest(chain, 'chain_digest');

  const authoring = completeCreateInput({
    schema: CREATE_SCHEMA, project_id: projectId, plan_key: planKey, plan_version: chain.plan_version,
    ...(draft.actor !== undefined ? { actor: draft.actor } : {}),
    ...(draft.recorded_at !== undefined ? { recorded_at: draft.recorded_at } : {}),
    tasks: [...tasks.values()],
    phases: plan?.phases ?? draft.phases ?? [{ phase_id: defaultPhase, title: planKey }],
    hard_dependencies: edges, joins: plan?.joins ?? [],
    phase_accept_dependencies: plan?.phase_accept_dependencies ?? [],
  }, { env, now });

  const { findings, unreachedTaskIds } = await draftFindings({ repoRoot, draft, chain, member, baseIds, extra: placeFindings,
    scope: oldChain === null && plan !== null ? touched : null, joinAfter });
  const finalEdges = new Set(edges.map(edgeKey));
  const pairs = (keys) => keys.map((key) => { const [from, to] = key.split('->'); return { from: from.split('/')[1], to: to.split('/')[1] }; });
  return { chain, authoring, report: {
    summary: {
      mode: plan === null ? (store === null ? 'create' : 'add') : 'revise', plan_key: planKey,
      added_task_ids: [...tasks.keys()].filter((id) => !baseIds.has(id)),
      retired_task_ids: [...retired].sort(),
      edge_changes: {
        added: pairs([...finalEdges].filter((k) => !initialEdges.has(k))),
        removed: pairs([...initialEdges].filter((k) => !finalEdges.has(k))),
      },
      steps: stepContext,
      unassessed_task_count: oldChain === null && plan !== null ? [...tasks.keys()].filter((id) => !touched.has(id) && baseIds.has(id) && !unreachedTaskIds.includes(id)).length : 0,
    },
    findings,
    added,
  } };
}

/**
 * Advisory only (never blocks publish or readiness). Mechanical facts over the declared scope:
 * an output nobody consumes, one capability string claimed by two providers, and a planned provider whose result
 * the author matched to an observation file. A matched file is a candidate for comparison, not equivalence.
 */
async function draftFindings({ repoRoot, draft, chain, member, baseIds, scope, extra, joinAfter }) {
  const found = [];
  const state = new Map((member?.tasks ?? []).map((task) => [task.task_id, task.status]));
  const features = new Map(chain.features.map((f) => [f.feature_id, f]));
  // Reachable from a goal result through requirements. A task result outside it serves no goal: the branch an edit cut off
  // (with everything only it needed) is the retirement candidate, found from the edit and not from the whole plan.
  const reached = new Set();
  const byTask = new Map(chain.tasks.map((t) => [t.task_id, t]));
  const walk = (id) => {
    if (reached.has(id) || !features.has(id)) return;
    reached.add(id);
    const feature = features.get(id);
    feature.requires_feature_ids.forEach(walk);
    if (feature.provider.kind === 'task') {
      (byTask.get(feature.provider.task_id)?.requires_feature_ids ?? []).forEach(walk);
      for (const after of joinAfter.get(feature.provider.task_id) ?? []) (byTask.get(after)?.provides_feature_ids ?? []).forEach(walk);
    }
  };
  chain.goal.required_feature_ids.forEach(walk);
  const stateOf = (id) => (baseIds.has(id) ? state.get(id) ?? null : 'new');
  const inScope = (feature) => scope === null || (feature.provider.kind === 'task' && scope.has(feature.provider.task_id));
  for (const [index, feature] of chain.features.entries()) {
    if (feature.provider.kind === 'task' && !reached.has(feature.feature_id)) {
      found.push({ reason: 'unused_output', pointer: `/features/${index}`, feature_id: feature.feature_id,
        task_id: feature.provider.task_id, task_state: stateOf(feature.provider.task_id),
        candidate: 'retirement' });
    }
  }
  const byCapability = new Map();
  // finished providers are history, not a duplicate to resolve (same filter as todo-chart-audit live())
  const live = (feature) => !(feature.provider.kind === 'task' && ['done', 'retired'].includes(stateOf(feature.provider.task_id)));
  for (const feature of chain.features.filter((f) => inScope(f) && live(f))) {
    const key = `${feature.capability.trim()}\u0000${feature.acceptance.trim()}`; // same capability with another acceptance/scope is a different result
    byCapability.set(key, [...(byCapability.get(key) ?? []), feature]);
  }
  for (const [capability, group] of byCapability) {
    if (group.length > 1) {
      found.push({ reason: 'duplicate_result', pointer: '/features', capability: capability.split('\u0000')[0],
        feature_ids: group.map((f) => f.feature_id).sort(),
        task_ids: group.filter((f) => f.provider.kind === 'task').map((f) => f.provider.task_id).sort() });
    }
  }
  const canonicalRoot = await realpath(repoRoot);
  for (const [index, entry] of (draft.observations ?? []).entries()) {
    const at = `/observations/${index}`;
    only(entry, ['feature_id', 'evidence_ref'], at, ['feature_id', 'evidence_ref']);
    const feature = features.get(entry.feature_id);
    const cause = typeof entry.evidence_ref === 'string' && isTodoRef(entry.evidence_ref)
      ? await existingReferenceProblem(canonicalRoot, entry.evidence_ref) : 'not_a_repo_file';
    if (feature === undefined) {
      found.push({ reason: 'observation_unresolved', pointer: at, feature_id: entry.feature_id, evidence_ref: entry.evidence_ref,
        cause: 'feature_unknown' });
    } else if (cause !== null) {
      found.push({ reason: 'observation_unresolved', pointer: at, feature_id: feature.feature_id, evidence_ref: entry.evidence_ref, cause });
    } else if (feature.provider.kind === 'task') {
      found.push({ reason: 'planned_provider_has_observation', pointer: at, feature_id: feature.feature_id,
        task_id: feature.provider.task_id, task_state: stateOf(feature.provider.task_id), evidence_ref: entry.evidence_ref });
    } else {
      // A result that has no planned task (an existing observation or an open question): the file is noted, never a refusal.
      found.push({ reason: 'observation_noted', pointer: at, feature_id: feature.feature_id, provider_kind: feature.provider.kind,
        evidence_ref: entry.evidence_ref });
    }
  }
  return { findings: sortFindings([...found, ...extra]),
    unreachedTaskIds: chain.features.filter((f) => f.provider.kind === 'task' && !reached.has(f.feature_id)).map((f) => f.provider.task_id) };
}

/** The authoring entry: a skeleton to fill in, seeded from the active plan on revision. */
export async function draftTemplate({ repoRoot, member, store }) {
  const projectId = store?.project_id ?? (await import('./project-cli.mjs')).identifierFromRepoRoot(repoRoot, 'project');
  const step = { before: '<downstream task id already in the plan or an earlier step>',
    task: { task_id: '<new task id>', purpose: '<the state reached for the next task or user once this is done; what breaks without it. Not the work steps>', title: '<title>', kind: '<task | bug>', design_memo: '<what to do>', done: '<completion condition>', lane: '<lane, optional>', phase_id: '<phase, optional>', reason: '<why it is added, optional>', owns: [], reads: [] },
    result: { capability: '<what the downstream task needs from this one>', acceptance: '<how to tell it is there>' },
    after: ['<existing upstream task id to link, optional>'],
    unlink: [{ from: '<upstream task id of an edge to remove; delete unlink if none>', to: '<downstream task id>' }] };
  // A result someone already observed takes `existing` in place of `task`; delete this step if none.
  const observed = { before: step.before, existing: { evidence_ref: '<repo file that records the result>' },
    result: { capability: '<what the downstream task needs>', acceptance: '<how to tell it is there>' } };
  if (member === null || member === undefined) {
    return { schema: DRAFT_SCHEMA, project_id: projectId, plan_key: '<plan key>',
      goal: { purpose: '<why>', outcome: '<final result>', acceptance: '<how the goal is judged>' },
      final: { task: { task_id: '<goal task id>', purpose: '<the state reached for the user once the goal is done; what breaks without it. Not the work steps>', title: '<title>', design_memo: '<what to do>', done: '<completion condition>' },
        result: { capability: '<the observable result>', acceptance: '<how to tell it is there>' } },
      steps: [step, observed], observations: [] };
  }
  const binding = await readPlanBackchainBinding({ repoRoot, plan: member.plan });
  const states = new Map(member.tasks.map((task) => [task.task_id, task.status]));
  return { schema: DRAFT_SCHEMA, project_id: projectId, plan_key: member.plan.plan_key,
    base_plan_version: member.plan.plan_version,
    ...(binding === null ? {} : { goal: {
      purpose: binding.chain.goal.purpose, outcome: binding.chain.goal.outcome,
      acceptance: binding.chain.goal.acceptance } }),
    steps: [step, observed], observations: [],
    context: { tasks: member.plan.tasks.map(({ task_id: id, title }) => ({ task_id: id, title, state: states.get(id) })) } };
}
