// `todo diagrams set | need | show` and the references of `todo start`.
// docs/architecture/dfd-task-diagrams.md "State transition table", "The caller in need"

import { resolveTodoActor } from './todo-authoring-input.mjs';
import { todoSelfDigest } from './todo-contracts.mjs';
import { chartRepository, checkDiagramReferences, isModuleSet } from './diagram-check.mjs';
import { DIAGRAM_SNAPSHOT_ENV, readDiagramSnapshot } from './diagram-snapshot.mjs';
import { anchorsOf, claimsOf } from './todo-judgment.mjs';
import {
  appendTodoEvent, createTodoStoreWriter, readTodoPlanCreatedBy, readTodoStore, readTodoWitnessSet,
  resolveTodoStartRetractionBinding, TodoStoreError,
} from './todo-store.mjs';
import { withStartRetractionGuard } from './runtime-pull-intake.mjs';
import { holderOf, lastStart, projectTaskDiagrams } from './todo-diagrams.mjs';
import { applyPlanRevision, desiredFromPlan, lightRevisionExpresses } from './plan-revise.mjs';

/** The CLI flag of each reference. */
export const DIAGRAM_FLAGS = Object.freeze({ function: 'function', data_flow: 'data-flow', state: 'state' });

export const referencesFrom = (flags) => Object.fromEntries(Object.entries(DIAGRAM_FLAGS)
  .map(([kind, flag]) => [kind, typeof flags[flag] === 'string' ? flags[flag] : null]));

const setCommand = (planKey, taskId) => `lattice todo diagrams set --plan ${planKey} --task ${taskId}`
  + ' --function <ref> --data-flow <ref> --state <ref>';

const refuse = (code, reason, detail) => new TodoStoreError(code, reason, undefined, detail);

function selectTask(store, planKey, taskId) {
  const member = store.members.find(({ descriptor }) => descriptor.plan_key === planKey);
  if (member === undefined) throw refuse('STORE_INCONSISTENT', 'plan_not_active', { plan_key: planKey });
  const matches = member.plan.tasks.filter(({ task_id: id }) => id.toLowerCase() === taskId.toLowerCase());
  if (matches.length !== 1) throw refuse('TASK_NOT_FOUND', 'task_not_found', { requested_task_id: taskId });
  return { member, task: matches[0], status: member.tasks.find(({ task_id: id }) => id === matches[0].task_id)?.status };
}

const factsOf = (store, member) => projectTaskDiagrams({ member, members: store.members,
  branching: lightRevisionExpresses(member) });

function notHolder(member, planKey, taskId, agent) {
  const start = lastStart(member, taskId);
  const inProgress = member.tasks.find(({ task_id: id }) => id === taskId)?.status === 'in-progress';
  return refuse('DIAGRAMS_NOT_HOLDER', 'diagrams_not_holder', { plan_key: planKey, task_id: taskId,
    next_action: inProgress && start !== null && !start.current && start.agent === agent
      ? `lattice todo start --plan ${planKey} --task ${taskId} --rebind --reason <text>, then ${setCommand(planKey, taskId)}`
      : `Only the holder records diagrams: lattice todo start --plan ${planKey} --task ${taskId}, then ${setCommand(planKey, taskId)}` });
}

/** Who may record a set on this task now: null, or the refusal. `creator` = the plan's creator. */
function setRefusal({ store, member, taskId, agent, creator, shared }) {
  const { plan } = member;
  const planKey = plan.plan_key;
  const task = plan.tasks.find(({ task_id: id }) => id === taskId);
  const facts = factsOf(store, member);
  if (task === undefined || facts.status.get(taskId) === 'retired') {
    return refuse('TODO_TRANSITION_REFUSED', 'diagrams_task_retired', { plan_key: planKey, task_id: taskId,
      next_action: `${planKey}/${taskId} is retired and can hold no diagrams.` });
  }
  const holds = holderOf(member, taskId) === agent;
  // A drawing task and a source may also be recorded by the task's lane and the plan's creator.
  if (facts.marks.has(taskId) || facts.records.has(taskId)) {
    return holds || task.lane === agent || creator === agent ? null : notHolder(member, planKey, taskId, agent);
  }
  const { branched, parallel, sources } = facts.of(taskId);
  if (branched && !shared) {
    const lane = (id) => plan.tasks.find((other) => other.task_id === id)?.lane ?? null;
    return refuse('DIAGRAMS_BELONG_UPSTREAM', 'diagrams_belong_upstream', { plan_key: planKey, task_id: taskId,
      parallel_tasks: parallel,
      sources: sources.map((id) => ({ task_id: id, lane: lane(id) })),
      drawing_tasks: [...facts.marks.keys()].filter((id) => facts.status.get(id) !== 'retired'),
      next_action: `${taskId} runs beside ${parallel.join(', ')}: the set belongs upstream of them.`
        + ` lattice todo diagrams need --plan ${planKey} --task ${taskId} --lane <drawer>` });
  }
  return holds ? null : notHolder(member, planKey, taskId, agent);
}

function sealed(fields) {
  const result = { ...fields, result_digest: '' };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

/** `todo diagrams set`: V1-V7, then one append judged again under the write lock. */
export async function setDiagrams({ repoRoot, env, planKey, taskId, references }) {
  const store = await readTodoStore({ repoRoot });
  const { member, task } = selectTask(store, planKey, taskId);
  const agent = resolveTodoActor(env).agent;
  const creator = (await readTodoPlanCreatedBy({ repoRoot, member }))?.agent ?? null;
  const shared = isModuleSet(references);
  const early = setRefusal({ store, member, taskId: task.task_id, agent, creator, shared });
  if (early !== null) throw early;
  const { diagrams, failures } = await checkDiagramReferences({ repoRoot, references, env });
  if (diagrams === null) {
    throw refuse('DIAGRAMS_REFUSED', 'diagrams_refused', { plan_key: planKey, task_id: task.task_id, failures,
      next_action: `Fix every failure and run: ${setCommand(planKey, task.task_id)} (ref = [owner/repo@][commit:]path#heading;`
        + ' or a .c4 view, .machine.json id, .c4#stateless or module.c4#module; push the file first, and fetch with `lattice diagrams fetch` on a host that keeps diagram stores).' });
  }
  const recorded = await appendTodoEvent({
    repoRoot, writer: createTodoStoreWriter({ caller: 'g5-authoring' }), planKey,
    event: { kind: 'diagrams_recorded', actor: resolveTodoActor(env), payload: { task_id: task.task_id, ...diagrams } },
    validateProspectiveEvent: ({ store: locked, member: current }) => {
      const refusal = current.plan.plan_version !== member.plan.plan_version
        ? refuse('STORE_WRITE_CONFLICT', 'plan_version_changed', { next_action: setCommand(planKey, task.task_id) })
        : setRefusal({ store: locked, member: current, taskId: task.task_id, agent, creator, shared });
      return refusal === null ? { ok: true }
        : { ok: false, code: refusal.code, detail: { ...refusal.detail, reason: refusal.detail?.reason ?? refusal.message } };
    },
  });
  return sealed({ schema: 'lattice.todo_diagrams_result.v1', project_id: member.plan.project_id, plan_key: planKey,
    plan_version: member.plan.plan_version, task_id: task.task_id, diagrams,
    event_digest: recorded.unchanged === true ? recorded.target_event_digest : recorded.event.event_digest,
    ...(recorded.unchanged === true ? { unchanged: true } : {}) });
}

/** `todo start` with references: the start stands; the set adds `diagrams: {recorded, failures}`. */
export async function startWithDiagrams({ repoRoot, env, planKey, taskId, references, started }) {
  if (started.kind !== 'start') return started; // a split hold did not start it
  let diagrams = { recorded: true, failures: [] };
  try {
    await setDiagrams({ repoRoot, env, planKey, taskId, references });
  } catch (error) {
    if (!(error instanceof TodoStoreError)) throw error;
    diagrams = { recorded: false,
      failures: error.detail?.failures ?? [{ code: error.code, next_action: error.detail?.next_action ?? null }] };
  }
  const { result_digest: _digest, ...rest } = started;
  return sealed({ ...rest, diagrams });
}

const MAX_FULL_MODULES = 3;
const MAX_MERMAID_BYTES = 32 * 1024;

/** The module that owns `file`: the longest `source` entry; a tie between two modules owns nothing. */
function ownerOf(sources, file) {
  let best = 0;
  let owners = [];
  for (const { id, source } of sources) {
    for (const entry of source ?? []) {
      const name = String(entry).replace(/\/$/u, '');
      if (file !== name && !file.startsWith(`${name}/`)) continue;
      if (name.length > best) [best, owners] = [name.length, [id]];
      else if (name.length === best && !owners.includes(id)) owners.push(id);
    }
  }
  return owners.length === 1 ? owners[0] : null;
}

/** The modules a task touches, first rule that gives any: declared functions, recorded diagrams, the lane. */
function touchedModules({ snapshot, claims, records, lane }) {
  const known = new Map(snapshot.modules.map((module) => [module.id, module]));
  const owned = new Map();
  for (const [file, list] of claims) {
    const id = ownerOf(snapshot.sources, file);
    if (known.has(id)) owned.set(id, (owned.get(id) ?? 0) + list.filter(({ access }) => access === 'write').length);
  }
  if (owned.size > 0) {
    return { sure: true, modules: [...owned].sort(([a, x], [b, y]) => y - x || (a < b ? -1 : 1)).map(([id]) => known.get(id)) };
  }
  const paths = new Set(records.flatMap((record) => [record.function, record.data_flow, record.state].map((ref) => ref.path)));
  const named = snapshot.modules.filter((module) => paths.has(module.file));
  if (named.length > 0) return { sure: false, modules: named };
  const mine = lane ? snapshot.modules.filter((module) => module.botId === lane) : [];
  return { sure: mine.length === 1, modules: mine };
}

/** The first modules in full: views, flows through a declared function or file, neighbours, open findings. */
function moduleViews(snapshot, modules, declared) {
  let room = MAX_MERMAID_BYTES;
  const view = (name) => {
    const mermaid = snapshot.mermaid[name];
    if (typeof mermaid !== 'string' || Buffer.byteLength(mermaid) > room) return { view: name, show: `diagrams show ${name}` };
    room -= Buffer.byteLength(mermaid);
    return { view: name, mermaid };
  };
  return modules.slice(0, MAX_FULL_MODULES).map((module) => ({
    id: module.id,
    moved: module.moved === true,
    function_view: module.functionView ? view(module.functionView) : null,
    flows: (module.flows ?? []).filter((flow) => flow.anchors?.some((anchor) => declared.has(anchor)))
      .map((flow) => view(flow.view)),
    machines: module.machines ?? [],
    neighbours: (module.neighbours ?? []).map((next) => `${next.direction} ${next.module} ${next.port} ${next.botId ?? '-'}`),
    findings: snapshot.findings.filter((finding) => finding.modules?.includes(module.id))
      .map(({ code, detail, write }) => ({ code, detail, write })),
  }));
}

/** `record` = the start gave no references of its own, so a moved module may be recorded. */
async function readDiagramContext({ repoRoot, env, planKey, taskId, record }) {
  const unavailable = (reason) => ({ status: 'unavailable', reason,
    message: '`diagrams show` prints them from your clone' });
  const { snapshot, reason } = await readDiagramSnapshot(env);
  if (snapshot === undefined) return unavailable(reason);
  const repository = await chartRepository({ repoRoot, env });
  if (repository?.toLowerCase() !== snapshot.repository.toLowerCase()) return unavailable('other_repository');
  const store = await readTodoStore({ repoRoot });
  const { member, task } = selectTask(store, planKey, taskId);
  const facts = factsOf(store, member);
  const { sources, gaps } = facts.of(task.task_id);
  const witness = await readTodoWitnessSet({ repoRoot, planKey }).catch(() => null);
  const row = witness?.manual_witness?.[task.task_id];
  const claims = row === undefined ? new Map() : claimsOf(row);
  // A flow anchor is `path#symbol`, or a bare path for code at the top level of a file.
  const declared = new Set([...claims.keys(), ...anchorsOf(claims).map(({ path: file, symbol }) => `${file}#${symbol}`)]);
  const { sure, modules } = touchedModules({ snapshot, claims, lane: task.lane,
    records: sources.map((id) => facts.records.get(id)) });
  let recorded = false;
  let failures = [];
  if (record && sure && modules.length > 0 && modules.every((module) => module.moved === true)
    && sources.length === 0 && gaps.length === 0) {
    const ref = `${snapshot.repository}@${snapshot.commit}:${modules[0].file}#module`;
    try {
      await setDiagrams({ repoRoot, env, planKey, taskId: task.task_id,
        references: { function: ref, data_flow: ref, state: ref } });
      recorded = true;
    } catch (error) {
      if (!(error instanceof TodoStoreError)) throw error;
      failures = error.detail?.failures ?? [{ code: error.code, next_action: error.detail?.next_action ?? null }];
    }
  }
  return { status: 'available', commit: snapshot.commit, modules: moduleViews(snapshot, modules, declared),
    other_modules: modules.slice(MAX_FULL_MODULES).map(({ id }) => id), recorded, failures };
}

/** `todo start` on a host that names a snapshot adds `diagram_context`. No problem with it changes the start. */
export async function startWithDiagramContext({ repoRoot, env, planKey, taskId, record, started }) {
  if (!env[DIAGRAM_SNAPSHOT_ENV] || started.kind !== 'start') return started;
  let context;
  try {
    context = await readDiagramContext({ repoRoot, env, planKey, taskId, record });
  } catch (error) {
    // The start is already recorded: an unknown failure here is named in the answer, never thrown.
    context = { status: 'unavailable', reason: 'unreadable', message: String(error?.message ?? error).slice(0, 500) };
  }
  const { result_digest: _digest, ...rest } = started;
  return sealed({ ...rest, diagram_context: context });
}

const clip = (text, limit) => ([...text].length <= limit ? text : `${[...text].slice(0, limit - 1).join('')}…`);

/** The drawing task, made only from the arguments and the plan, so the same call builds the same revision. */
function drawingTask({ plan, caller, targets, lane }) {
  const taken = new Set(plan.tasks.map(({ task_id: id }) => id.toLowerCase()));
  const stem = `diagrams-${caller.task_id}`.slice(0, 120);
  let id = stem;
  for (let n = 2; taken.has(id.toLowerCase()); n += 1) id = `${stem}-${n}`;
  const ancestors = (phaseId, seen = new Set()) => {
    for (const parent of plan.phases.find((phase) => phase.phase_id === phaseId)?.predecessor_phase_ids ?? []) {
      if (!seen.has(parent)) { seen.add(parent); ancestors(parent, seen); }
    }
    return seen;
  };
  // The earliest phase among the targets, so no target's phase gate waits on the drawing.
  const phase = targets.reduce((earliest, task) => (ancestors(earliest).has(task.phase_id) ? task.phase_id : earliest),
    caller.phase_id);
  const names = targets.map((task) => `「${clip(task.title, 40)}」`).join('');
  const list = targets.map((task) => `- ${task.task_id}: ${task.title}`).join('\n');
  return { task_id: id, title: `図を描く: ${clip(caller.title, 80)}`, lane, phase_id: phase, kind: 'task',
    ...(plan.schema === 'lattice.todo_plan.v10'
      ? { purpose: `${names}の担当が、関数・データの流れ・状態の図を指して実装に入れる状態になる` } : {}),
    design_memo: `次の工程の図（関数・データの流れ・状態）を描いて送信し、この工程に記録する。\n${list}\n\n`
      + `${setCommand(plan.plan_key, id)}` };
}

/** `todo diagrams need`: one plan revision (drawing task, its mark, edges, an in-progress caller back to pending). */
export async function needDiagrams({ repoRoot, env, planKey, taskId, lane = null, also = [], join = null, reason = null }) {
  const store = await readTodoStore({ repoRoot });
  const { member, task, status } = selectTask(store, planKey, taskId);
  const { plan } = member;
  const agent = resolveTodoActor(env).agent;
  const detail = { plan_key: planKey, task_id: task.task_id };
  const facts = factsOf(store, member);
  if (!['pending', 'in-progress'].includes(status)) {
    throw refuse('TODO_TRANSITION_REFUSED', 'diagrams_need_task_state', { ...detail, status,
      next_action: `need takes a pending task or your own in-progress one; ${task.task_id} is ${status}.` });
  }
  if (status === 'in-progress' && holderOf(member, task.task_id) !== agent) throw notHolder(member, planKey, task.task_id, agent);
  if (!lightRevisionExpresses(member)) {
    throw refuse('DIAGRAMS_NEED_UNSUPPORTED', 'diagrams_need_unsupported', { ...detail,
      next_action: `This plan takes no drawing task: record the set on the task itself, ${setCommand(planKey, task.task_id)}` });
  }
  if (facts.records.has(task.task_id)) {
    throw refuse('DIAGRAMS_RECORDED', 'diagrams_recorded_already', { ...detail,
      next_action: `${task.task_id} has its own set; replace it with ${setCommand(planKey, task.task_id)}` });
  }
  if (facts.marks.has(task.task_id)) {
    throw refuse('TODO_TRANSITION_REFUSED', 'diagrams_need_on_drawing_task', { ...detail,
      next_action: `${task.task_id} is itself a drawing task: ${setCommand(planKey, task.task_id)}` });
  }
  const others = [];
  for (const name of also) {
    const other = selectTask(store, planKey, name);
    if (other.task.task_id === task.task_id) continue;
    if (['done', 'retired'].includes(other.status)) {
      throw refuse('TODO_TRANSITION_REFUSED', 'diagrams_need_task_state', { plan_key: planKey, task_id: other.task.task_id,
        status: other.status, next_action: `Drop ${other.task.task_id} from --also: it is ${other.status}.` });
    }
    others.push(other);
  }
  // Another drawing cannot close the gap a done drawing task left: refused before anything is added.
  const gapsOf = (id) => facts.of(id).gaps.filter((gap) => facts.status.get(gap) === 'done');
  const callerGaps = gapsOf(task.task_id);
  const behind = others.filter((other) => gapsOf(other.task.task_id).length > 0).map((other) => other.task.task_id);
  const dead = [...new Set([...callerGaps, ...behind.flatMap(gapsOf)])].sort();
  if (dead.length > 0) {
    const ways = [`set on it (its lane or the plan's creator): ${dead.map((id) => setCommand(planKey, id)).join(' ; ')}`,
      ...(callerGaps.length === 0 ? [`leave ${behind.join(', ')} out of --also`] : []),
      `retire it, which cannot be undone, and call need again: ${dead
        .map((id) => `lattice todo retire --plan ${planKey} --task ${id} --reason <text>`).join(' ; ')}`];
    throw refuse('DRAWING_TASK_MISSING_SET', 'drawing_task_missing_set', { ...detail, drawing_tasks: dead,
      next_action: `${dead.join(', ')} is done without a set, and another drawing task cannot close that. Either ${ways.join('; or ')}` });
  }
  const open = [...facts.marks.keys()].filter((id) => ['pending', 'in-progress', 'blocked'].includes(facts.status.get(id)));
  let drawing = null; // the drawing task to add
  let target; // the drawing task the callers will wait on
  let finished = false;
  // The same `--new` again (a lost answer) joins the drawing task the caller already waits on.
  const repeated = join === null && reason !== null
    ? facts.of(task.task_id).gaps.find((id) => open.includes(id) && facts.marks.get(id).reason === reason) : undefined;
  if (repeated !== undefined) target = repeated;
  else if (join !== null) {
    const joined = selectTask(store, planKey, join);
    target = joined.task.task_id;
    if (!facts.marks.has(target)) {
      throw refuse('NOT_A_DRAWING_TASK', 'not_a_drawing_task', { ...detail, join: target,
        next_action: `Open drawing tasks: ${open.join(', ') || 'none; use need --new <reason>'}` });
    }
    if (joined.status === 'retired') {
      throw refuse('DRAWING_TASK_RETIRED', 'drawing_task_retired', { ...detail, join: target,
        next_action: `lattice todo diagrams need --plan ${planKey} --task ${task.task_id} --lane <drawer> --new <reason>` });
    }
    finished = joined.status === 'done';
    if (finished && !facts.records.has(target)) {
      throw refuse('DRAWING_TASK_MISSING_SET', 'drawing_task_missing_set', { ...detail, join: target,
        next_action: `${setCommand(planKey, target)}, or need without --join ${target}`
          + (open.length > 0 ? ' and with --new <reason>' : '') });
    }
  } else {
    if (open.length > 0 && reason === null) {
      throw refuse('DRAWING_TASK_EXISTS', 'drawing_task_exists', { ...detail, drawing_tasks: open,
        next_action: `lattice todo diagrams need --plan ${planKey} --task ${task.task_id} --join ${open[0]}, or --new <reason>` });
    }
    if (lane === null) {
      throw refuse('INPUT_INVALID', 'diagrams_need_lane_missing', { ...detail, pointer: '--lane',
        next_action: `A new drawing task needs --lane <drawer>: lattice todo diagrams need --plan ${planKey} --task ${task.task_id} --lane <drawer>` });
    }
    drawing = drawingTask({ plan, caller: task, targets: [task, ...others.filter((other) => other.status === 'pending')
      .map((other) => other.task)], lane });
    target = drawing.task_id;
  }
  // In-progress --also tasks are never stopped: they join by themselves.
  const waiting = [task.task_id, ...others.filter((other) => other.status === 'pending').map((other) => other.task.task_id)];
  const linked = new Set(plan.hard_dependencies.filter(({ from }) => from.task_id === target && from.plan_key === planKey)
    .map(({ to }) => to.task_id));
  const added = waiting.filter((id) => !linked.has(id));
  const reset = status === 'in-progress' && !finished;
  let planVersion = plan.plan_version;
  if (added.length > 0 || drawing !== null) {
    const desired = desiredFromPlan(plan, { env });
    const ref = (id) => ({ project_id: plan.project_id, plan_key: planKey, task_id: id });
    if (drawing !== null) desired.tasks = [...desired.tasks, drawing];
    desired.hard_dependencies = [...desired.hard_dependencies, ...added.map((id) => ({ from: ref(target), to: ref(id) }))];
    const apply = () => applyPlanRevision({ repoRoot, env,
      input: { schema: 'lattice.plan_revise_input.v1', desired,
        continuity: reset ? [{ task_id: task.task_id, policy: 'reset', reason: `waits for the diagrams of ${target}` }] : [] },
      diagramMarks: drawing === null ? [] : [{ task_id: target, reason }] });
    // A start of this plan version may be bound to a runtime intake: release it as a retract does.
    const applied = reset && lastStart(member, task.task_id)?.current
      ? await withStartRetractionGuard({ repoRoot, planKey, taskId: task.task_id,
        activationEventDigest: resolveTodoStartRetractionBinding(store, { planKey, taskId: task.task_id })
          .activation_event_digest,
        action: apply })
      : await apply();
    planVersion = applied.plan_version;
  }
  const after = await readTodoStore({ repoRoot });
  const current = after.members.find(({ descriptor }) => descriptor.plan_key === planKey);
  const now = factsOf(after, current);
  const running = others.filter((other) => other.status !== 'pending').map((other) => other.task.task_id);
  const parallel = now.of(task.task_id).parallel.filter((id) => !now.of(id).recorded);
  const withoutSet = [...new Set([...running, ...parallel])].filter((id) => !waiting.includes(id)).sort();
  return sealed({ schema: 'lattice.todo_diagrams_need_result.v1', project_id: plan.project_id, plan_key: planKey,
    plan_version: planVersion, task_id: task.task_id, drawing_task_id: target, created: drawing !== null,
    waiting, without_set: withoutSet,
    ...(added.length === 0 && drawing === null ? { unchanged: true } : {}),
    next_action: finished ? `${task.task_id} inherits the set of ${target}.`
      : `${task.task_id} waits for ${target}; the chart offers it again when ${target} is done.`
        + (withoutSet.length > 0 ? ` Still without a set (each joins with need --join ${target}): ${withoutSet.join(', ')}.` : '') });
}

/** The set, the mark and the derived facts of one task, with the references of each source. */
export function diagramDetail({ store, member, taskId }) {
  const facts = factsOf(store, member);
  const { recorded, sources, gaps, branched, drawing } = facts.of(taskId);
  const lane = (id) => member.plan.tasks.find((task) => task.task_id === id)?.lane ?? null;
  return { task_id: taskId, recorded, branched, drawing, gaps,
    sources: sources.map((id) => {
      const { function: fn, data_flow: dataFlow, state, actor, recorded_at: recordedAt } = facts.records.get(id);
      return { task_id: id, lane: lane(id), function: fn, data_flow: dataFlow, state, actor, recorded_at: recordedAt };
    }) };
}

export async function showDiagrams({ repoRoot, planKey, taskId }) {
  const store = await readTodoStore({ repoRoot });
  const { member, task } = selectTask(store, planKey, taskId);
  return sealed({ schema: 'lattice.todo_diagrams_show_result.v1', project_id: member.plan.project_id, plan_key: planKey,
    plan_version: member.plan.plan_version, ...diagramDetail({ store, member, taskId: task.task_id }) });
}
