import { publication } from './plan-operation.mjs';
import { createTodoReadiness } from './todo-readiness.mjs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isTodoIdentifier, isTodoRef, todoSelfDigest } from './todo-contracts.mjs';
import { createTodoStoreWriter, TodoStoreError, readTodoIndependenceArtifact, readTodoSeamProposalArtifact, readTodoStore, readTodoStoreReadOnly, readTodoStructureSource, readTodoWitnessDone, readTodoWitnessSet, todoWitnessRef, writeTodoWitnessSet, projectTodoCrossPlanDependencies } from './todo-store.mjs';
import { projectTaskDiagrams } from './todo-diagrams.mjs';
import { computeReadyFrontier, TODO_STATUS_DISPATCH_ONLY, projectTodoStatus } from './todo-status.mjs';
import { validateTodoIndependence } from './todo-independence-contracts.mjs';
import { collectWitnessSensorEvidence, compileTodoIndependence } from './todo-independence.mjs';
import { selectWitnessScaffoldGuidance, selectSeamProposalGuidance } from './todo-independence-guidance.mjs';
import { SEAM_PROPOSAL_PROJECTION_SCHEMA, validateSeamProposalProjection } from './seam-proposal-contracts.mjs';
import { collectSensorEvidence } from './sensor-adapter.mjs';
import { applySeamProposal } from './seam-apply.mjs';
import { todoPlanPrecedences } from './seam-verification.mjs';
import { buildWitnessObservationQuerySet, buildWitnessSet, explainWitnessDraft, validateWitnessDraft, witnessDraftTemplate } from './witness-scaffold.mjs';
import { buildDeclarationRow, declaredPaths } from './todo-declaration.mjs';
import { judgeTask, neededAnchors, rangeIndex, relationView } from './todo-judgment.mjs';
import { transactTodoRelations } from './todo-relation-store.mjs';
import { witnessRoute } from './todo-cli-core.mjs';
import { readTodoStoreForReadiness } from './todo-cli-display.mjs';
import { currentHeadSha } from './todo-cli-git.mjs';
import { independenceCompile, independenceCompileCommand } from './todo-cli-independence.mjs';
import { readJsonInput } from './todo-cli-input.mjs';
import { headResolves } from './todo-cli-start.mjs';

/**
 * 下書きとfresh観測から、そのまま通るwitness setを書き出す。
 *
 * 推定はしない。何を所有し何を触るかは下書きが述べ、ここが供給するのはAIには作れないもの——
 * affected testのfresh観測、query setとprovenanceの配線、canonical bytesと自己digest——だけである。
 */
/** a32: the starting draft for `planKey`: its tasks that are not done or retired, nothing declared yet. */
export async function witnessDraftTemplateFor({ repoRoot, planKey }) {
  const store = await readTodoStore({ repoRoot });
  const member = store.members.find(({ descriptor }) => descriptor.plan_key === planKey);
  if (member === undefined) throw new TodoStoreError('STORE_INCONSISTENT', 'plan_not_active', undefined, { plan_key: planKey });
  // a35: start from what is already declared. An unreadable set only loses the prefill, not the template.
  const witnessSet = await readTodoWitnessSet({ repoRoot, planKey }).catch(() => null);
  return witnessDraftTemplate({ projectId: member.plan.project_id, planKey, witnessSet,
    taskIds: member.tasks.filter(({ status }) => !['done', 'retired'].includes(status)).map(({ task_id: id }) => id) });
}

export async function witnessScaffold({ repoRoot, planKey, inputRef }) {
  let explained = null;
  const draft = await readJsonInput(repoRoot, inputRef, {
    validate: (value) => (explained = explainWitnessDraft(value)).valid,
    invalidCode: 'WITNESS_DRAFT_INVALID',
  }).catch((error) => {
    // a32: name the failing field and where the draft shape is, not a schema command that does not exist.
    if (error?.code === 'WITNESS_DRAFT_INVALID' && explained !== null && !explained.valid) {
      const { valid: _valid, reason, path: at, ...keys } = explained;
      throw new TodoStoreError('WITNESS_DRAFT_INVALID', reason, undefined, {
        input_ref: inputRef, pointer: at, ...keys, next_action: witnessRoute(planKey),
      });
    }
    throw error;
  });
  if (draft.plan_key !== planKey) {
    throw new TodoStoreError('INPUT_INVALID', 'witness_draft_plan_mismatch', undefined, {
      draft_plan_key: draft.plan_key, plan_key: planKey,
    });
  }
  return scaffoldWitnessDraft({ repoRoot, planKey, draft });
}

/** The fresh observation a witness set carries: the affected tests of every owned path. → `{paths, observationByPath}`. */
async function observeWitnessDraft({ repoRoot, draft }) {
  const { queries, paths } = buildWitnessObservationQuerySet(draft);
  const collected = await collectSensorEvidence({ cwd: repoRoot, querySet: { queries } });
  const observationByPath = {};
  queries.forEach((query, index) => {
    if (query.operation !== 'affected') return;
    const entry = collected.outcomes[index]?.targets?.[0];
    // 観測できていないものを空配列へ丸めない。丸めるとdriftでcompileが落ちる。
    // 不存在（absent）は観測**できている**——fsのlstat結果である。未観測と混ぜると、
    // 創作境界を宣言したToDoが「まだ確かめていない」側へ落ちる（ADR 0136）。
    if (!Array.isArray(entry?.data?.affectedTests) || !Array.isArray(entry?.data?.changedFiles)) return;
    observationByPath[query.target] = {
      state: entry.path_state === 'absent' ? 'absent' : 'present',
      affectedTests: [...entry.data.affectedTests],
      changedFiles: [...entry.data.changedFiles],
    };
  });
  return { paths, observationByPath };
}

/** The scaffold itself: fresh observation, wiring and digest for a checked draft, then the write. */
async function scaffoldWitnessDraft({ repoRoot, planKey, draft }) {
  const { paths, observationByPath } = await observeWitnessDraft({ repoRoot, draft });
  const { witnessSet, reasons } = buildWitnessSet({ draft, observationByPath });
  if (witnessSet === null) {
    // 理由コードは具体的なのに次の一手が汎用だと、何をどう直すのかが伝わらない。
    const guidance = selectWitnessScaffoldGuidance(reasons);
    throw new TodoStoreError('WITNESS_SCAFFOLD_INCOMPLETE', 'witness_scaffold_incomplete', undefined, {
      reasons, guidance, next_action: guidance.next_action,
    });
  }
  const { ref } = await writeTodoWitnessSet({ repoRoot, witnessSet });
  return {
    schema: 'lattice.todo_witness_scaffold_result.v1',
    project_id: draft.project_id,
    plan_key: planKey,
    witness_ref: ref,
    observed_paths: paths,
    task_count: Object.keys(witnessSet.manual_witness).length,
    witness_set_digest: witnessSet.witness_set_digest,
    next_action: independenceCompileCommand(planKey, ref),
  };
}

// One task's declared paths, read the way the Store keeps finished rows: symbol-kind owns are not paths.
const declaredRow = ({ owns, reads, writes }) => ({
  owns: owns.filter(({ kind }) => kind === 'path').map(({ target }) => target), reads, writes,
});

/** What the recorded structure input marks `delete`, per task. Extra information: an unreadable input is no data. */
async function plannedDeletes({ repoRoot, planKey }) {
  const source = await readTodoStructureSource({ repoRoot, planKey }).catch(() => null);
  return new Map((source?.tasks ?? []).filter(({ applicability }) => applicability === 'graph').map((task) => {
    // A NUL separator sorts by path, then symbol, with the whole-file entry (no symbol) first.
    const keys = new Set(task.planned.code_anchors.filter(({ effect }) => effect === 'delete')
      .map((anchor) => `${anchor.path}\0${anchor.symbol ?? ''}`));
    return [task.task_id, [...keys].sort().map((key) => {
      const [file, symbol] = key.split('\0');
      return { path: file, symbol: symbol === '' ? null : symbol };
    })];
  }));
}

/** One row per task that is not retired (docs/architecture/dfd-witness-declare.md, "witness list"). */
async function listedTasks({ repoRoot, member, members, ledger }) {
  const planKey = member.plan.plan_key;
  // Set first, kept file second: the writer goes kept → set and readers take no lock.
  const recorded = await readTodoWitnessSet({ repoRoot, planKey });
  const kept = await readTodoWitnessDone({ repoRoot, planKey });
  const deletes = await plannedDeletes({ repoRoot, planKey });
  const diagrams = projectTaskDiagrams({ member, members, ledger, branching: false });
  return member.tasks.filter(({ status }) => status !== 'retired').map(({ task_id: taskId, status }) => {
    const live = recorded?.manual_witness[taskId];
    const done = status === 'done' ? kept?.tasks[taskId] : undefined;
    const sources = diagrams.of(taskId).sources.map((id) => {
      const { function: functionRef, data_flow: dataFlow, state } = diagrams.records.get(id);
      return { task_id: id, function: functionRef, data_flow: dataFlow, state };
    });
    return { task_id: taskId, status, declaration: live ? declaredRow(live) : done ?? null,
      deletes: deletes.get(taskId) ?? null, diagrams: sources.length > 0 ? sources : null };
  });
}

/** `todo independence witness list`: every plan with an open task, finished tasks included. A read: no lock, no write. */
export async function witnessList({ repoRoot }) {
  const store = await readTodoStoreReadOnly({ repoRoot });
  const ledger = projectTodoCrossPlanDependencies(store.members);
  const open = store.members.filter(({ tasks }) => tasks.some(({ status }) => !['done', 'retired'].includes(status)))
    .sort((left, right) => (left.plan.plan_key < right.plan.plan_key ? -1 : 1));
  const plans = [];
  const unreadable = [];
  for (const member of open) {
    const { plan_key: planKey, plan_version: planVersion } = member.plan;
    try {
      plans.push({ plan_key: planKey, plan_version: planVersion,
        tasks: await listedTasks({ repoRoot, member, members: store.members, ledger }) });
    } catch (error) {
      if (!(error instanceof TodoStoreError)) throw error;
      unreadable.push({ plan_key: planKey, reason: error.code });
    }
  }
  const result = { schema: 'lattice.todo_witness_list_result.v1', project_id: store.project_id, plans, unreadable, result_digest: '' };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

/**
 * declare-hint-knows-order: offer `todo start` only for a task the start path accepts now; otherwise name what it
 * waits on (the blocking set a start refusal computes), so the hint never leads into predecessor_unfinished.
 */
function declaredStartHint(store, member, state) {
  const { plan_key: planKey } = member.plan;
  const taskId = state.task_id;
  if (state.status !== 'pending') return `${taskId} is already ${state.status}; no start is needed.`;
  const readiness = createTodoReadiness(store);
  const key = readiness.key({ ...member.plan, task_id: taskId });
  if (readiness.isReady(key)) return `The declared task can start: \`lattice todo start --plan ${planKey} --task ${taskId}\`.`;
  const { blocking } = readiness.prerequisites(key);
  const waits = [
    ...(blocking.blocking_tasks ?? []).map((ref) => `${ref.plan_key}/${ref.task_id} (${ref.status})`),
    ...(blocking.blocking_phases ?? []).map((ref) => `phase ${ref.plan_key}/${ref.phase_id} (${ref.status})`),
  ];
  const on = waits.length > 0 ? `it waits on ${waits.join(', ')}`
    : `its phase is ${readiness.ownPhaseStatus(key) ?? 'not active'}`;
  return `${taskId} cannot start yet: ${on}. Start it once \`lattice todo status --json\` lists it in next_ready.`;
}

/**
 * a40: one task's witness row, declared by its member. Rows nobody declared stay out (an empty row
 * would claim "touches nothing"); compile runs on the declared rows (g4), `waiting_for` names the ready tasks still undeclared.
 */
export async function witnessDeclare({ repoRoot, env, planKey, flags }) {
  const store = await readTodoStoreForReadiness({ repoRoot, env });
  const member = store.members.find(({ descriptor }) => descriptor.plan_key === planKey);
  if (member === undefined) throw new TodoStoreError('STORE_INCONSISTENT', 'plan_not_active', undefined, { plan_key: planKey });
  const taskId = flags.task;
  const state = member.tasks.find(({ task_id: id }) => id === taskId);
  if (state === undefined) {
    throw new TodoStoreError('TASK_NOT_FOUND', 'task_not_found', undefined, { requested_task_id: taskId });
  }
  if (['done', 'retired'].includes(state.status)) {
    throw new TodoStoreError('INPUT_INVALID', 'witness_declare_task_finished', undefined, {
      plan_key: planKey, task_id: taskId, status: state.status,
      next_action: `${planKey}/${taskId} is ${state.status}; only unfinished tasks are declared (see \`lattice todo status --json\`).`,
    });
  }
  const observable = headResolves(repoRoot);
  const declared = await declareTaskRow({ repoRoot, planKey, taskId, flags, observable });
  const base = {
    schema: 'lattice.todo_witness_declare_result.v2', project_id: member.plan.project_id, plan_key: planKey,
    task_id: taskId, declaration: declared.declaration,
  };
  if (declared.scaffolded === null) {
    // Names that do not resolve never fail the command (ADR 0204 §6): the row stays unwritten and the same declare retries.
    const result = { ...base, witness_ref: null, witness_set_digest: null, compiled: false, waiting_for: [], compile: null,
      next_action: declarationNextAction(planKey, taskId, declared.declaration), result_digest: '' };
    result.result_digest = todoSelfDigest(result, 'result_digest');
    return result;
  }
  const { row, scaffolded, keep } = declared;
  const waitingFor = projectTodoStatus(await readTodoStoreForReadiness({ repoRoot, env }), TODO_STATUS_DISPATCH_ONLY).next_ready
    .filter((task) => task.plan_key === planKey && !keep.has(task.task_id))
    .map(({ task_id: id }) => id).sort();
  // declare-without-git: a Store root with no commit cannot be observed, so the row is recorded and not compiled.
  const compile = observable
    ? await independenceCompile({ repoRoot, planKey, inputRef: scaffolded.witness_ref }) : null;
  const result = {
    ...base, owns: row.owns, reads: row.reads, writes: row.writes, witness_ref: scaffolded.witness_ref,
    witness_set_digest: scaffolded.witness_set_digest, compiled: compile !== null, waiting_for: waitingFor,
    compile,
    ...(observable ? {} : {
      observation: 'unavailable',
      next_action: `The Store root has no commit (git HEAD unresolved), so ${taskId}'s row is recorded but not observed or compiled:`
        + ` coverage reads declared_unobserved (not judged safe). ${declaredStartHint(store, member, state)}`,
    }),
    result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

/** What to do when a declaration was not written: the names that failed, with the nearest ones. */
export function declarationNextAction(planKey, taskId, declaration) {
  const parts = [];
  for (const { text, reason } of declaration.malformed) parts.push(`${text} (${reason}; write path#function, e.g. src/a.mjs#foo or src/a.mjs#Klass.method)`);
  for (const entry of declaration.unresolved) {
    const near = entry.nearest.length > 0 ? ` nearest: ${entry.nearest.join(', ')}` : '';
    const where = entry.elsewhere.length > 0 ? ` found elsewhere: ${entry.elsewhere.join(', ')}` : '';
    parts.push(`${entry.path}#${entry.symbol} (${entry.reason});${near}${where}`.replace(/;$/u, ''));
  }
  return `${planKey}/${taskId}'s functions were not recorded: ${parts.join('; ')}. Correct the names and run the same declaration again;`
    + ' the task itself is unchanged.';
}

/**
 * One task's witness row from `--owns/--reads/--writes` (paths, or path#function): resolves the functions through the
 * code graph and, when every name resolves, writes the plan's witness set with the row and the task's conflict relations
 * in one `transactTodoRelations` call (ADR 0204 §3, a5). `scaffolded: null` = not written. Never refused for a conflict:
 * `conflicts` lists the tasks this one overlaps, `[]` when none.
 * Resolve and the fresh observation run before the Store lock; if another declaration changed the set meanwhile (a row or
 * path this attempt did not resolve or observe), the call writes nothing and the attempt runs again (three at most).
 */
export async function declareTaskRow({ repoRoot, planKey, taskId, flags, observable, strict = false }) {
  const store = await readTodoStore({ repoRoot });
  const member = store.members.find(({ descriptor }) => descriptor.plan_key === planKey);
  if (member === undefined) throw new TodoStoreError('STORE_INCONSISTENT', 'plan_not_active', undefined, { plan_key: planKey });
  const writer = createTodoStoreWriter({ caller: 'todo-relations' });
  const mine = declaredPaths(flags);
  const task = member.plan.tasks.find(({ task_id: id }) => id === taskId);
  const headSha = observable ? currentHeadSha(repoRoot) : null;
  const peek = await readTodoWitnessSet({ repoRoot, planKey }).catch(() => null);
  let alsoResolve = neededAnchors(peek?.plan_key === planKey ? peek.manual_witness : {}, taskId, mine);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const { row, declaration, ranges } = await buildDeclarationRow({
      root: repoRoot, observable, owns: flags.owns, reads: flags.reads, writes: flags.writes, alsoResolve, strict,
      text: { title: task?.title, memo: typeof task?.design_memo === 'string' ? task.design_memo : undefined } });
    if (row === null) return { declaration, scaffolded: null };
    const resolved = new Set([...alsoResolve, ...declaration.resolved].map(({ path: where, symbol }) => `${where}\0${symbol}`));
    const draftFor = (witnessSet, unfinishedTaskIds) => {
      const template = witnessDraftTemplate({ projectId: member.plan.project_id, planKey,
        witnessSet: witnessSet?.plan_key === planKey ? witnessSet : null, taskIds: unfinishedTaskIds });
      const keep = new Set([...Object.keys(witnessSet?.plan_key === planKey ? witnessSet.manual_witness : {}), taskId]);
      const draft = { ...template, tasks: Object.fromEntries(Object.entries(template.tasks)
        .filter(([id]) => keep.has(id)).map(([id, task]) => [id, id === taskId ? row : task])) };
      if (!validateWitnessDraft(draft)) {
        const { valid: _valid, reason, path: at, ...keys } = explainWitnessDraft(draft);
        throw new TodoStoreError('WITNESS_DRAFT_INVALID', reason, undefined, {
          pointer: at, ...keys, next_action: witnessRoute(planKey) });
      }
      return { draft, keep };
    };
    const unfinishedNow = member.tasks.filter(({ status }) => !['done', 'retired'].includes(status)).map(({ task_id: id }) => id);
    const first = draftFor(peek, unfinishedNow);
    const observed = await observeWitnessDraft({ repoRoot, draft: first.draft });
    const known = new Set(observed.paths);
    let outcome = null;
    let stale = null;
    await transactTodoRelations({ ...publication('declare', taskId), repoRoot, planKey, writer, update: ({ witnessSet, openRelations, unfinishedTaskIds }) => {
      const { draft, keep } = draftFor(witnessSet, unfinishedTaskIds);
      const missingPaths = buildWitnessObservationQuerySet(draft).paths.filter((target) => !known.has(target));
      const needed = neededAnchors(witnessSet?.plan_key === planKey ? witnessSet.manual_witness : {}, taskId, mine);
      if (missingPaths.length > 0 || needed.some(({ path: where, symbol }) => !resolved.has(`${where}\0${symbol}`))) {
        stale = needed;
        return {};
      }
      const built = buildWitnessSet({ draft, observationByPath: observed.observationByPath });
      if (built.witnessSet === null) {
        const guidance = selectWitnessScaffoldGuidance(built.reasons);
        throw new TodoStoreError('WITNESS_SCAFFOLD_INCOMPLETE', 'witness_scaffold_incomplete', undefined, {
          reasons: built.reasons, guidance, next_action: guidance.next_action });
      }
      const judged = judgeTask({ taskId, rows: built.witnessSet.manual_witness, ranges: rangeIndex(ranges), openRelations });
      outcome = { witnessSet: built.witnessSet, judged, keep, paths: observed.paths };
      return { witnessSet: built.witnessSet, relations: judged.relations, gone: judged.gone, headSha,
        unresolvedCount: judged.unresolved };
    } });
    if (outcome !== null) {
      const { witnessSet, judged, keep, paths } = outcome;
      declaration.conflicts = judged.relations.map((relation) => relationView(taskId, relation));
      const ref = todoWitnessRef(planKey);
      return { row, declaration, keep, scaffolded: {
        schema: 'lattice.todo_witness_scaffold_result.v1', project_id: member.plan.project_id, plan_key: planKey, witness_ref: ref,
        observed_paths: paths, task_count: Object.keys(witnessSet.manual_witness).length,
        witness_set_digest: witnessSet.witness_set_digest, next_action: independenceCompileCommand(planKey, ref) } };
    }
    alsoResolve = stale;
  }
  throw new TodoStoreError('STORE_WRITE_CONFLICT', 'witness_set_changing', undefined, {
    next_action: `Other declarations on ${planKey} kept changing the witness set; run the same declaration again.` });
}

/**
 * 着地時に使うsurface名。提案が出すhash由来の仮名を、人が読む名前へ置き換える。
 *
 * 名前を付けるのは判断なので製品が発明しない（AGENTS.md「装置の境界」）。与えられた名前は
 * 導出の入力として最初から使う——後から改名すると、生成済みのimport指定子が旧名を指す。
 */
export async function readSeamPathNames(repoRoot, inputRef) {
  const value = await readJsonInput(repoRoot, inputRef, {
    validate: (candidate) => candidate !== null && typeof candidate === 'object'
      && !Array.isArray(candidate)
      && candidate.schema === 'lattice.seam_path_names.v1'
      && typeof candidate.names === 'object' && candidate.names !== null
      && !Array.isArray(candidate.names)
      && Object.entries(candidate.names)
        .every(([key, target]) => isTodoIdentifier(key) && isTodoRef(target)),
    invalidCode: 'SEAM_PATH_NAMES_INVALID',
    expected: {
      schema: 'lattice.seam_path_names.v1',
      shape: '{ "schema": "lattice.seam_path_names.v1", "names": { "<task_id>": "<repo相対path>" } }',
      note: '所有面はtask_idごとに、共有面は"shared"というkeyで名前を与える',
    },
  });
  return value.names;
}

/**
 * 記録済みseam提案を隔離worktreeで適用し、五条件で採否を決める（ADR 0137・0138）。
 *
 * 本repositoryは変更しない。採用された変換の着地は別入口が持つ——検証と着地を同じ操作に
 * すると、五条件を満たさない変換が「途中まで着地した」状態を作りうる。
 */
export async function seamProposalApply({ repoRoot, planKey, pathNames = {}, land = false }) {
  const store = await readTodoStore({ repoRoot });
  const member = store.members.find(({ descriptor }) => descriptor.plan_key === planKey);
  if (!member) {
    throw new TodoStoreError('STORE_INCONSISTENT', 'plan_not_active', undefined, { plan_key: planKey });
  }
  const artifact = await readTodoSeamProposalArtifact({ repoRoot, store, planKey });
  if (artifact === null) {
    throw new TodoStoreError('SEAM_PROPOSAL_COMPILE_UNAVAILABLE', 'seam_proposal_absent', undefined, {
      plan_key: planKey, next_action: `lattice todo seam-proposal compile --plan ${planKey}`,
    });
  }
  const witnessSet = await readTodoWitnessSet({ repoRoot, planKey });
  if (witnessSet === null) {
    throw new TodoStoreError('SEAM_PROPOSAL_COMPILE_UNAVAILABLE', 'witness_set_absent', undefined, {
      plan_key: planKey, next_action: independenceCompileCommand(planKey),
    });
  }
  const baseArtifact = await readTodoIndependenceArtifact({ repoRoot, store, planKey });
  const { outcome: result, files } = await applySeamProposal({
    repoRoot,
    planKey,
    pathNames,
    sourceProposal: artifact,
    witnessSet,
    // 配布物内の自分自身を指す。repoRoot配下を指すと、Lattice自身のrepositoryでしか動かない
    // ——消費側のprojectに`bin/lattice.mjs`は存在しない。
    latticeBin: fileURLToPath(new URL('../bin/lattice.mjs', import.meta.url)),
    sharedPathFor: (sourcePath) => sourcePath.replace(/(\.[^./]+)$/u, '.seam-shared$1'),
    executors: witnessSet.capacity.executors,
    precedences: todoPlanPrecedences(member.plan),
    compileIndependence: {
      baseArtifact,
      // 変換後のworktreeで、写した宣言と再indexした索引から実compileする。
      // 仮想再compileの再実行では、実ソースで残余0である証拠にならない（ADR 0137 Decision 4）。
      inWorktree: async ({ worktreePath, witnessSet: postWitness }) => compileTodoIndependence({
        witnessSet: postWitness,
        plan: member.plan,
        baseSha: artifact.source_binding.base_sha,
        compiledAt: new Date().toISOString(),
        sensorEvidence: await collectWitnessSensorEvidence({
          cwd: worktreePath, witnessSet: postWitness,
        }),
      }),
    },
  });
  if (!land) return result;
  // 着地は採用された変換だけへ。検証と着地を同じ操作にしないのは、五条件を満たさない変換が
  // 途中まで着地した状態を作らないためである（ADR 0137）。
  if (result.decision !== 'accepted' || files === null) {
    return { ...result, landed: false, landed_paths: [] };
  }
  const landed = [];
  for (const [target, text] of Object.entries(files)) {
    const absolute = path.join(repoRoot, target);
    await mkdir(path.dirname(absolute), { recursive: true });
    await writeFile(absolute, text);
    landed.push(target);
  }
  return { ...result, landed: true, landed_paths: landed.sort() };
}

export function summarizeSeamProposalDecision(decision) {
  return {
    component_id: decision.component_id,
    verdict: decision.verdict,
    task_ids: decision.task_ids,
    conflicts: decision.conflicts.map(({
      resource_id: resourceId, kind, target, task_pairs: taskPairs,
    }) => ({
      resource_id: resourceId,
      kind,
      target,
      task_pairs: taskPairs,
    })),
    proposed_surfaces: decision.seam_candidate?.proposed_surfaces ?? [],
    affected_tests: decision.seam_candidate?.affected_tests ?? [],
    limits: decision.seam_candidate?.limits ?? [],
    reasons: decision.reasons,
    unknowns: decision.unknowns,
  };
}

export async function seamProposal({ repoRoot, requestedPlanKey }) {
  const store = await readTodoStore({ repoRoot });
  if (requestedPlanKey !== null
    && !store.members.some(({ descriptor }) => descriptor.plan_key === requestedPlanKey)) {
    throw new TodoStoreError('STORE_INCONSISTENT', 'plan_not_active', undefined, {
      plan_key: requestedPlanKey,
    });
  }
  const frontier = computeReadyFrontier(store);
  const readyPlanKeys = [...new Set(frontier.map(({ plan_key: key }) => key))].sort();
  const candidatePlanKeys = readyPlanKeys.length > 0
    ? readyPlanKeys
    : store.members.map(({ descriptor }) => descriptor.plan_key).sort();
  if (requestedPlanKey === null && candidatePlanKeys.length > 1) {
    throw new TodoStoreError('SEAM_PROPOSAL_PLAN_AMBIGUOUS', 'plan_selection_ambiguous', undefined, {
      plan_keys: candidatePlanKeys,
      ready_plan_keys: readyPlanKeys,
      next_action: 'rerun_with_plan_flag',
    });
  }
  const planKey = requestedPlanKey ?? candidatePlanKeys[0] ?? null;
  const member = store.members.find(({ descriptor }) => descriptor.plan_key === planKey);
  const currentBaseSha = currentHeadSha(repoRoot);
  const independenceArtifact = member === undefined
    ? null : await readTodoIndependenceArtifact({ repoRoot, store, planKey });
  const artifact = member === undefined
    ? null : await readTodoSeamProposalArtifact({ repoRoot, store, planKey });

  let coverage = 'verified';
  if (artifact === null) coverage = 'missing';
  else {
    const binding = artifact.source_binding;
    const independenceMatches = independenceArtifact !== null
      && validateTodoIndependence(independenceArtifact)
      && independenceArtifact.schema === binding.independence_schema
      && independenceArtifact.result_digest === binding.independence_result_digest
      && independenceArtifact.witness_set_digest === binding.witness_set_digest
      && independenceArtifact.plan_version === binding.plan_version
      && independenceArtifact.topology_digest === binding.topology_digest
      && independenceArtifact.base_sha === binding.base_sha;
    const planMatches = member !== undefined
      && member.plan.plan_version === binding.plan_version
      && member.plan.topology_digest === binding.topology_digest;
    if (!independenceMatches || !planMatches) coverage = 'superseded';
    else if (binding.base_sha !== currentBaseSha) coverage = 'stale';
  }

  const components = artifact?.decisions.map(summarizeSeamProposalDecision) ?? [];
  const result = {
    schema: SEAM_PROPOSAL_PROJECTION_SCHEMA,
    project_id: store.project_id,
    plan_key: planKey,
    coverage,
    compiled_base_sha: artifact?.source_binding.base_sha ?? null,
    current_base_sha: currentBaseSha,
    plan_version: artifact?.source_binding.plan_version ?? null,
    topology_digest: artifact?.source_binding.topology_digest ?? null,
    independence_result_digest: artifact?.source_binding.independence_result_digest ?? null,
    compiled_at: artifact?.compiled_at ?? null,
    guidance: selectSeamProposalGuidance({
      coverage,
      unknownKinds: components.flatMap(({ unknowns }) => unknowns.map(({ kind }) => kind)),
      planKey,
    }),
    component_count: artifact === null ? null : components.length,
    conflict_resource_count: artifact === null ? null : components
      .reduce((count, component) => count + component.conflicts.length, 0),
    components,
    result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  if (!validateSeamProposalProjection(result)) {
    throw new TodoStoreError('SEAM_PROPOSAL_PROJECTION_INVALID', 'seam_proposal_projection_invalid');
  }
  return result;
}
