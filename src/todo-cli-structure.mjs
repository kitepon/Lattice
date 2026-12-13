import { gitSync } from './git-process.mjs';
import { isAuthoringPathToken, resolveTodoActor } from './todo-authoring-input.mjs';
import { canonicalizeTodoArtifact, isTodoIdentifier, todoSelfDigest } from './todo-contracts.mjs';
import { appendTodoStructureRealization, TodoStoreError, readTodoStore, readTodoStructureBinding, readTodoStructureRealizationChain, readTodoStructureSource, todoStructureSourceRef, writeTodoStructureBinding, writeTodoStructureCompileArtifact, writeTodoStructureFinalization, writeTodoStructureSource } from './todo-store.mjs';
import { TODO_STRUCTURE_BINDING_SCHEMA, TODO_STRUCTURE_REALIZATION_SCHEMA, digestTodoStructureTransform, explainTodoStructureTransform, explainTodoStructureRealization, explainTodoStructureSet } from './todo-structure-contracts.mjs';
import { collectTodoStructureAuthoritativeObservation } from './todo-structure-authoritative-observation.mjs';
import { compileTodoStructureOverlay } from './todo-structure-overlay.mjs';
import { buildTodoStructureCompileArtifact, projectTodoStructureEffective, readTodoStructureFinalizationState, readTodoStructureState } from './todo-structure-store.mjs';
import { currentHeadSha } from './todo-cli-git.mjs';
import { mergedTopology, readJsonInput, readStructureSetDraft } from './todo-cli-input.mjs';

function structureGitIdentity(repoRoot, baselineSha, violations) {
  let currentHeadSha = null;
  try {
    currentHeadSha = gitSync(['rev-parse', 'HEAD'], {
      cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).replace(/\r?\n$/u, '');
  } catch {
    violations.push({
      code: 'git_head_unresolved', path: '/baseline_sha',
      expected: 'current repository HEAD commit', actual: null,
      next_action: 'repair_git_head_then_rerun_structure_input_dry_run',
    });
    return { currentHeadSha: null };
  }
  if (!/^[0-9a-f]{40}$/u.test(currentHeadSha)) {
    violations.push({
      code: 'git_head_invalid', path: '/baseline_sha',
      expected: '40 lowercase hex commit OID', actual: currentHeadSha,
      next_action: 'repair_git_head_then_rerun_structure_input_dry_run',
    });
    return { currentHeadSha: null };
  }
  try {
    gitSync(['cat-file', '-e', `${baselineSha}^{commit}`], {
      cwd: repoRoot, stdio: ['ignore', 'ignore', 'ignore'],
    });
  } catch {
    violations.push({
      code: 'baseline_commit_unresolved', path: '/baseline_sha',
      expected: 'commit object reachable in this repository', actual: baselineSha,
      next_action: 'fetch_the_baseline_or_correct_baseline_sha',
    });
    return { currentHeadSha };
  }
  try {
    gitSync(['merge-base', '--is-ancestor', baselineSha, currentHeadSha], {
      cwd: repoRoot, stdio: ['ignore', 'ignore', 'ignore'],
    });
  } catch {
    violations.push({
      code: 'baseline_not_ancestor', path: '/baseline_sha',
      expected: { ancestor_of: currentHeadSha }, actual: baselineSha,
      next_action: 'select_an_ancestor_baseline_or_rebase_the_structure_input',
    });
  }
  return { currentHeadSha };
}

async function analyzeStructureInput({ repoRoot, planKey, inputRef }) {
  const structureSet = await readStructureSetDraft(repoRoot, inputRef);
  const violations = [];
  const explained = explainTodoStructureSet(structureSet);
  if (!explained.valid) {
    violations.push({
      code: explained.reason,
      path: explained.path,
      ...(explained.detail === undefined ? {} : { actual: explained.detail }),
      next_action: 'correct_the_reported_pointer_then_rerun_structure_input_dry_run',
    });
  }

  const store = await readTodoStore({ repoRoot });
  const member = store.members.find(({ descriptor }) => descriptor.plan_key === planKey) ?? null;
  if (member === null) {
    violations.push({
      code: 'plan_not_active', path: '/plan_key', expected: planKey,
      actual: typeof structureSet?.plan_key === 'string' ? structureSet.plan_key : null,
      next_action: 'define_the_plan_before_adding_structure_input',
    });
  }

  let currentHeadSha = null;
  if (explained.valid && member !== null) {
    const identities = [
      ['project_id', store.project_id, structureSet.project_id],
      ['plan_key', planKey, structureSet.plan_key],
      ['plan_version', member.plan.plan_version, structureSet.plan_version],
      ['topology_digest', member.plan.topology_digest, structureSet.topology_digest],
    ];
    for (const [field, expected, actual] of identities) {
      if (actual !== expected) {
        violations.push({
          code: `${field}_mismatch`, path: `/${field}`, expected, actual,
          next_action: 'regenerate_structure_input_for_the_active_plan_identity',
        });
      }
    }
    const expectedTaskIds = member.tasks.filter(({ status }) => status !== 'done')
      .map(({ task_id: taskId }) => taskId);
    const coverage = explainTodoStructureSet(structureSet, { expectedTaskIds });
    if (!coverage.valid && ['coverage_missing', 'coverage_extra'].includes(coverage.reason)) {
      violations.push({
        code: coverage.reason, path: coverage.path,
        expected: { task_ids: [...expectedTaskIds].sort() },
        actual: coverage.detail,
        next_action: 'list_every_unfinished_task_as_graph_or_excluded',
      });
    }
    ({ currentHeadSha } = structureGitIdentity(repoRoot, structureSet.baseline_sha, violations));
  }

  const bounded = violations.slice(0, 64);
  const result = {
    schema: 'lattice.todo_structure_input_dry_run_result.v1',
    valid: bounded.length === 0,
    project_id: member?.plan.project_id ?? null,
    plan_key: member?.plan.plan_key ?? planKey,
    plan_version: member?.plan.plan_version ?? null,
    input_ref: inputRef,
    source_ref: todoStructureSourceRef(planKey),
    current_head_sha: currentHeadSha,
    violations: bounded,
    overflow_count: Math.max(0, violations.length - bounded.length),
    next_action: bounded.length === 0
      ? `lattice todo structure input --plan ${planKey} --input ${inputRef}`
      : 'correct_the_reported_violations_then_rerun_structure_input_dry_run',
    result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return { result, structureSet };
}

export async function structureInputDryRun({ repoRoot, planKey, inputRef }) {
  return (await analyzeStructureInput({ repoRoot, planKey, inputRef })).result;
}

export async function structureInput({ repoRoot, planKey, inputRef }) {
  const analyzed = await analyzeStructureInput({ repoRoot, planKey, inputRef });
  if (!analyzed.result.valid) {
    throw new TodoStoreError('INVALID_TODO_STRUCTURE_SET', 'structure_input_dry_run_failed', undefined, {
      violations: analyzed.result.violations,
      overflow_count: analyzed.result.overflow_count,
      next_action: `lattice todo structure input --plan ${planKey} --input ${inputRef} --dry-run --json`,
    });
  }
  const written = await writeTodoStructureSource({ repoRoot, structureSet: analyzed.structureSet });
  const result = {
    schema: 'lattice.todo_structure_input_result.v1',
    project_id: analyzed.structureSet.project_id,
    plan_key: analyzed.structureSet.plan_key,
    plan_version: analyzed.structureSet.plan_version,
    topology_digest: analyzed.structureSet.topology_digest,
    baseline_sha: analyzed.structureSet.baseline_sha,
    structure_set_digest: analyzed.structureSet.structure_set_digest,
    source_ref: written.ref,
    enabled: false,
    next_action: `commit ${written.ref}, then run lattice todo structure compile --plan ${planKey} --input ${written.ref}`,
    result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

function structurePlanMember(store, requestedPlanKey) {
  if (requestedPlanKey !== null) {
    const member = store.members.find(({ plan }) => plan.plan_key === requestedPlanKey);
    if (member === undefined) {
      throw new TodoStoreError('STRUCTURE_PLAN_NOT_FOUND', 'plan_not_active', undefined, {
        plan_key: requestedPlanKey,
      });
    }
    return member;
  }
  if (store.members.length !== 1) {
    throw new TodoStoreError('STRUCTURE_PLAN_AMBIGUOUS', 'plan_selection_ambiguous', undefined, {
      plan_keys: store.members.map(({ plan }) => plan.plan_key).sort(),
      next_action: 'rerun_with_plan_flag',
    });
  }
  return store.members[0];
}

export function parseAutomatedStructureRealizeArgs(argv) {
  if (argv[0] !== 'structure' || argv[1] !== 'realize'
    || argv[2] !== '--plan' || !isTodoIdentifier(argv[3])
    || argv[4] !== '--task' || !isTodoIdentifier(argv[5])) return null;
  let cursor;
  let usePlanned;
  let realizedRef = null;
  if (argv[6] === '--planned') {
    cursor = 7; usePlanned = true;
  } else if (argv[6] === '--realized' && isAuthoringPathToken(argv[7])) {
    cursor = 8; usePlanned = false; realizedRef = argv[7];
  } else {
    return null;
  }
  const commitRefs = [];
  while (cursor < argv.length) {
    if (argv[cursor] !== '--commit' || typeof argv[cursor + 1] !== 'string') return null;
    commitRefs.push(argv[cursor + 1]);
    cursor += 2;
  }
  return {
    planKey: argv[3], taskId: argv[5], usePlanned, realizedRef, commitRefs,
  };
}

function structureNextActions({ coverage, planKey, findings = [], staleReasons = [] }) {
  const actions = [];
  const add = (value) => { if (!actions.includes(value)) actions.push(value); };
  if (coverage === 'missing') {
    add(`lattice todo structure input --plan ${planKey} --input <structure-set.json> --dry-run --json`);
    add(`lattice todo structure input --plan ${planKey} --input <structure-set.json>`);
    add(`lattice todo structure compile --plan ${planKey} --input .lattice/todo/structure/${planKey}.json`);
  } else if (['inconsistent', 'unknown'].includes(coverage)) {
    findings.forEach(({ next_action: nextAction }) => add(nextAction));
    add(`lattice todo structure input --plan ${planKey} --input <corrected-structure-set.json> --dry-run --json`);
    add(`lattice todo structure compile --plan ${planKey} --input .lattice/todo/structure/${planKey}.json`);
  } else if (coverage === 'stale') {
    if (staleReasons.includes('realization_head_digest')) {
      add(`lattice todo structure --plan ${planKey} --json`);
    } else {
      add(`lattice todo structure realize --plan ${planKey} --task <task-id> --planned`);
      add(`lattice todo structure realize --plan ${planKey} --task <task-id> --realized <actual-structure.json>`);
    }
    add(`lattice todo structure finalize --plan ${planKey} --json`);
  } else if (coverage === 'superseded') {
    add(`lattice todo structure input --plan ${planKey} --input <migrated-structure-set.json> --dry-run --json`);
  } else if (coverage === 'consistent') {
    add(`lattice todo structure --plan ${planKey} --json`);
    add(`lattice todo structure realize --plan ${planKey} --task <task-id> --planned`);
    add(`lattice todo structure realize --plan ${planKey} --task <task-id> --realized <actual-structure.json>`);
    add(`lattice todo structure finalize --plan ${planKey} --json`);
  }
  return actions;
}

export async function structureCompile({ repoRoot, env, planKey, inputRef }) {
  const structureSet = await readStructureSetDraft(repoRoot, inputRef);
  const explained = explainTodoStructureSet(structureSet);
  if (!explained.valid) {
    throw new TodoStoreError('INVALID_TODO_STRUCTURE_SET', explained.reason, undefined, {
      input_ref: inputRef, path: explained.path,
      next_action: `lattice todo structure input --plan ${planKey} --input ${inputRef} --dry-run --json`,
    });
  }
  const store = await readTodoStore({ repoRoot });
  const member = structurePlanMember(store, planKey);
  const source = await readTodoStructureSource({ repoRoot, planKey });
  if (source === null) {
    throw new TodoStoreError('STRUCTURE_SOURCE_MISSING', 'planned_source_missing', undefined, {
      plan_key: planKey,
      next_action: `lattice todo structure input --plan ${planKey} --input ${inputRef}`,
    });
  }
  if (canonicalizeTodoArtifact(source) !== canonicalizeTodoArtifact(structureSet)) {
    throw new TodoStoreError('STRUCTURE_SOURCE_MISMATCH', 'compile_input_is_not_saved_source', undefined, {
      input_ref: inputRef, source_ref: todoStructureSourceRef(planKey),
      next_action: `lattice todo structure input --plan ${planKey} --input ${inputRef}`,
    });
  }
  const existingBinding = await readTodoStructureBinding({
    repoRoot, planKey, planVersion: member.plan.plan_version,
  });
  if (existingBinding !== null) {
    throw new TodoStoreError('STRUCTURE_ALREADY_ENABLED', 'immutable_binding_exists', undefined, {
      plan_key: planKey, plan_version: member.plan.plan_version,
      next_action: `lattice todo structure --plan ${planKey} --json`,
    });
  }
  const actor = resolveTodoActor(env);
  const observation = await collectTodoStructureAuthoritativeObservation({ repoRoot, structureSet });
  const sourceEvidence = observation.source_evidence;
  const gitProvenance = observation.git_provenance;
  const realizations = [];
  for (const task of structureSet.tasks.filter(({ applicability }) => applicability === 'graph')) {
    realizations.push(...await readTodoStructureRealizationChain({
      repoRoot, structureSet, taskId: task.task_id,
    }));
  }
  const overlay = compileTodoStructureOverlay({
    structureSet,
    topology: mergedTopology(store),
    taskStates: member.tasks.map(({ task_id: taskId, status }) => ({ task_id: taskId, status })),
    sourceProjection: sourceEvidence.projection,
    gitProvenance,
    realizations,
  });
  const compiledAt = new Date().toISOString();
  const artifact = buildTodoStructureCompileArtifact({
    structureSet, sourceProjection: sourceEvidence.projection, gitProvenance, overlay,
    realizations, compiledAt, actor,
  });
  const written = await writeTodoStructureCompileArtifact({ repoRoot, artifact });
  let bindingRef = null;
  if (overlay.verdict === 'consistent') {
    const binding = {
      schema: TODO_STRUCTURE_BINDING_SCHEMA,
      project_id: structureSet.project_id, plan_key: structureSet.plan_key,
      plan_version: structureSet.plan_version, topology_digest: structureSet.topology_digest,
      profile: structureSet.profile, baseline_sha: structureSet.baseline_sha,
      structure_set_digest: structureSet.structure_set_digest,
      compiled_head_sha: artifact.current_head_sha,
      compile_artifact_digest: artifact.artifact_digest,
      activated_at: compiledAt, actor, binding_digest: '',
    };
    binding.binding_digest = todoSelfDigest(binding, 'binding_digest');
    bindingRef = (await writeTodoStructureBinding({ repoRoot, binding })).ref;
  }
  const nextActions = structureNextActions({
    coverage: overlay.verdict, planKey, findings: overlay.findings,
  });
  const result = {
    schema: 'lattice.todo_structure_compile_result.v1',
    project_id: structureSet.project_id, plan_key: planKey,
    plan_version: structureSet.plan_version, topology_digest: structureSet.topology_digest,
    structure_set_digest: structureSet.structure_set_digest,
    current_head_sha: artifact.current_head_sha,
    verdict: overlay.verdict, enabled: bindingRef !== null,
    artifact_ref: written.ref, binding_ref: bindingRef,
    finding_summary: overlay.finding_summary, findings: overlay.findings,
    next_actions: nextActions, result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

async function readStructureRealizationInput(repoRoot, inputRef) {
  let explained = null;
  return readJsonInput(repoRoot, inputRef, {
    validate: (value) => {
      explained = explainTodoStructureRealization(value);
      return explained.valid;
    },
    invalidCode: 'INVALID_TODO_STRUCTURE_REALIZATION',
  }).catch((error) => {
    if (error?.code === 'INVALID_TODO_STRUCTURE_REALIZATION' && explained !== null) {
      throw new TodoStoreError(error.code, explained.reason, undefined, {
        input_ref: inputRef, path: explained.path,
      });
    }
    throw error;
  });
}

async function readStructureRealizedTransformInput(repoRoot, inputRef) {
  let explained = null;
  return readJsonInput(repoRoot, inputRef, {
    validate: (value) => {
      explained = explainTodoStructureTransform(value);
      return explained.valid;
    },
    invalidCode: 'INVALID_TODO_STRUCTURE_TRANSFORM',
  }).catch((error) => {
    if (error?.code === 'INVALID_TODO_STRUCTURE_TRANSFORM' && explained !== null) {
      throw new TodoStoreError(error.code, explained.reason, undefined, {
        input_ref: inputRef, path: explained.path,
      });
    }
    throw error;
  });
}

async function readCurrentStructureEffective(repoRoot, structureSet) {
  const realizations = [];
  for (const task of structureSet.tasks.filter(({ applicability }) => applicability === 'graph')) {
    realizations.push(...await readTodoStructureRealizationChain({
      repoRoot, structureSet, taskId: task.task_id,
    }));
  }
  return projectTodoStructureEffective({ structureSet, realizations });
}

async function recordStructureRealization({ repoRoot, planKey, taskId, realization }) {
  const appended = await appendTodoStructureRealization({ repoRoot, realization });
  const structureSet = await readTodoStructureSource({ repoRoot, planKey });
  const effective = await readCurrentStructureEffective(repoRoot, structureSet);
  const taskProjection = effective.tasks.find(({ task_id: id }) => id === taskId);
  const result = {
    schema: 'lattice.todo_structure_realize_result.v1',
    project_id: realization.project_id, plan_key: planKey,
    plan_version: realization.plan_version, task_id: taskId,
    realization_ref: appended.ref,
    realization_digest: realization.realization_digest,
    previous_realization_digest: appended.previous_realization_digest,
    history_length: appended.history_length,
    effective: taskProjection,
    next_action: `lattice todo done --plan ${planKey} --task ${taskId} --message <text>`,
    result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

export async function structureRealize({ repoRoot, env, planKey, taskId, inputRef }) {
  const realization = await readStructureRealizationInput(repoRoot, inputRef);
  const actor = resolveTodoActor(env);
  if (realization.plan_key !== planKey || realization.task_id !== taskId) {
    throw new TodoStoreError('STRUCTURE_REALIZATION_BINDING_MISMATCH',
      'cli_target_mismatch', undefined, {
        expected: { plan_key: planKey, task_id: taskId },
        actual: { plan_key: realization.plan_key, task_id: realization.task_id },
      });
  }
  if (canonicalizeTodoArtifact(realization.actor) !== canonicalizeTodoArtifact(actor)) {
    throw new TodoStoreError('STRUCTURE_REALIZATION_BINDING_MISMATCH',
      'actor_environment_mismatch', undefined, {
      expected_actor: actor, actual_actor: realization.actor,
    });
  }
  return recordStructureRealization({ repoRoot, planKey, taskId, realization });
}

function resolveStructureRealizationCommits(repoRoot, refs) {
  const requested = refs.length === 0 ? ['HEAD'] : refs;
  const resolved = [];
  for (const ref of requested) {
    if (!(ref === 'HEAD' || /^[0-9a-f]{40}$/u.test(ref))) {
      throw new TodoStoreError('STRUCTURE_REALIZATION_COMMIT_REF_INVALID',
        'commit_ref_must_be_head_or_full_sha', undefined, { commit_ref: ref });
    }
    let oid;
    try {
      oid = gitSync(['rev-parse', '--verify', `${ref}^{commit}`], {
        cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
    } catch {
      throw new TodoStoreError('STRUCTURE_REALIZATION_COMMIT_REF_INVALID',
        'commit_ref_unresolved', undefined, { commit_ref: ref });
    }
    if (!/^[0-9a-f]{40}$/u.test(oid)) {
      throw new TodoStoreError('STRUCTURE_REALIZATION_COMMIT_REF_INVALID',
        'commit_ref_resolved_invalid_oid', undefined, { commit_ref: ref });
    }
    if (resolved.includes(oid)) {
      throw new TodoStoreError('STRUCTURE_REALIZATION_COMMIT_REF_INVALID',
        'duplicate_commit_ref', undefined, { commit_ref: ref, commit_oid: oid });
    }
    resolved.push(oid);
  }
  return resolved.sort();
}

export async function structureRealizeActual({
  repoRoot, env, planKey, taskId, realizedRef, usePlanned, commitRefs,
}) {
  const structureSet = await readTodoStructureSource({ repoRoot, planKey });
  if (structureSet === null) {
    throw new TodoStoreError('STRUCTURE_REALIZATION_BINDING_MISMATCH',
      'planned_structure_source_missing', undefined, { plan_key: planKey });
  }
  const task = structureSet.tasks.find(({ task_id: id }) => id === taskId);
  if (task?.applicability !== 'graph') {
    throw new TodoStoreError('STRUCTURE_REALIZATION_BINDING_MISMATCH',
      'task_not_graph_applicable', undefined, { plan_key: planKey, task_id: taskId });
  }
  const realized = usePlanned
    ? structuredClone(task.planned)
    : await readStructureRealizedTransformInput(repoRoot, realizedRef);
  const chain = await readTodoStructureRealizationChain({
    repoRoot, structureSet, taskId,
  });
  const previous = chain.at(-1) ?? null;
  const realization = {
    schema: TODO_STRUCTURE_REALIZATION_SCHEMA,
    project_id: structureSet.project_id,
    plan_key: structureSet.plan_key,
    plan_version: structureSet.plan_version,
    task_id: taskId,
    sequence: (previous?.sequence ?? 0) + 1,
    previous_digest: previous?.realization_digest ?? null,
    structure_set_digest: structureSet.structure_set_digest,
    planned_digest: digestTodoStructureTransform(task.planned),
    head_sha: currentHeadSha(repoRoot),
    commit_oids: resolveStructureRealizationCommits(repoRoot, commitRefs),
    realized,
    supersedes: previous?.realization_digest ?? null,
    actor: resolveTodoActor(env),
    recorded_at: new Date().toISOString(),
    realization_digest: '',
  };
  realization.realization_digest = todoSelfDigest(realization, 'realization_digest');
  return recordStructureRealization({ repoRoot, planKey, taskId, realization });
}

export async function structureFinalize({ repoRoot, env, planKey }) {
  const store = await readTodoStore({ repoRoot });
  const member = structurePlanMember(store, planKey);
  const source = await readTodoStructureSource({ repoRoot, planKey });
  const binding = await readTodoStructureBinding({
    repoRoot, planKey, planVersion: member.plan.plan_version,
  });
  if (source === null || binding === null
    || source.structure_set_digest !== binding.structure_set_digest) {
    throw new TodoStoreError('STRUCTURE_FINALIZATION_UNAVAILABLE',
      'structure_not_enabled_or_stale', undefined, {
        plan_key: planKey,
        next_action: `lattice todo structure compile --plan ${planKey} --input .lattice/todo/structure/${planKey}.json`,
      });
  }
  const incompleteTaskIds = member.tasks
    .filter(({ status }) => status !== 'done')
    .map(({ task_id: taskId }) => taskId).sort();
  if (incompleteTaskIds.length > 0) {
    throw new TodoStoreError('STRUCTURE_FINALIZATION_UNAVAILABLE',
      'plan_not_fully_done', undefined, {
        plan_key: planKey, incomplete_task_ids: incompleteTaskIds,
      });
  }
  const realizations = [];
  const effectiveTransforms = new Map();
  for (const task of source.tasks.filter(({ applicability }) => applicability === 'graph')) {
    const chain = await readTodoStructureRealizationChain({
      repoRoot, structureSet: source, taskId: task.task_id,
    });
    const latest = chain.at(-1);
    if (latest === undefined) {
      throw new TodoStoreError('STRUCTURE_FINALIZATION_UNAVAILABLE',
        'realization_missing', undefined, {
          plan_key: planKey, task_id: task.task_id,
          next_action: `lattice todo structure realize --plan ${planKey} --task ${task.task_id} --realized <actual-structure.json>`,
        });
    }
    realizations.push(...chain);
    effectiveTransforms.set(task.task_id, latest.realized);
  }
  const actor = resolveTodoActor(env);
  const observation = await collectTodoStructureAuthoritativeObservation({
    repoRoot, structureSet: source, effectiveTransforms,
  });
  const sourceEvidence = observation.source_evidence;
  const gitProvenance = observation.git_provenance;
  const overlay = compileTodoStructureOverlay({
    structureSet: source,
    topology: mergedTopology(store),
    taskStates: member.tasks.map(({ task_id: taskId, status }) => ({ task_id: taskId, status })),
    sourceProjection: sourceEvidence.projection,
    gitProvenance,
    realizations,
  });
  const artifact = buildTodoStructureCompileArtifact({
    structureSet: source, sourceProjection: sourceEvidence.projection,
    gitProvenance, overlay, realizations,
    compiledAt: new Date().toISOString(), actor,
  });
  let finalizationRef = null;
  if (overlay.verdict === 'consistent') {
    finalizationRef = (await writeTodoStructureFinalization({ repoRoot, artifact })).ref;
  }
  const finalizationNextActions = [...new Set([
    ...overlay.findings.map(({ next_action: nextAction }) => nextAction),
    `lattice todo structure finalize --plan ${planKey} --json`,
  ])];
  const result = {
    schema: 'lattice.todo_structure_finalize_result.v1',
    project_id: source.project_id, plan_key: source.plan_key,
    plan_version: source.plan_version, topology_digest: source.topology_digest,
    structure_set_digest: source.structure_set_digest,
    current_head_sha: artifact.current_head_sha,
    realization_head_digest: artifact.realization_head_digest,
    verdict: overlay.verdict, finalized: finalizationRef !== null,
    finalization_ref: finalizationRef,
    finalization_digest: finalizationRef === null ? null : artifact.artifact_digest,
    finding_summary: overlay.finding_summary, findings: overlay.findings,
    next_actions: finalizationRef === null
      ? finalizationNextActions
      : [`lattice todo phase status --plan ${planKey}`],
    result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

export async function structure({ repoRoot, requestedPlanKey }) {
  const store = await readTodoStore({ repoRoot });
  const member = structurePlanMember(store, requestedPlanKey);
  const state = await readTodoStructureState({
    repoRoot, store, planKey: member.plan.plan_key,
  });
  const unboundVerdict = state.status === 'missing'
    && state.reason === 'activation_binding_missing'
    && ['inconsistent', 'unknown'].includes(state.compiled_verdict)
    ? state.compiled_verdict : null;
  const coverage = unboundVerdict
    ?? (state.status === 'fresh' ? state.effective_verdict : state.status);
  const findings = state.artifact?.overlay?.findings ?? [];
  const source = await readTodoStructureSource({ repoRoot, planKey: member.plan.plan_key });
  const effective = source !== null && source.plan_version === member.plan.plan_version
    ? await readCurrentStructureEffective(repoRoot, source) : null;
  const nextActions = structureNextActions({
    coverage, planKey: member.plan.plan_key, findings, staleReasons: state.stale_reasons,
  });
  const finalization = await readTodoStructureFinalizationState({
    repoRoot, store, planKey: member.plan.plan_key,
  });
  const result = {
    schema: 'lattice.todo_structure_projection.v1',
    project_id: store.project_id, plan_key: member.plan.plan_key,
    plan_version: member.plan.plan_version, topology_digest: member.plan.topology_digest,
    coverage, freshness: state.status,
    enabled: state.binding_digest !== null,
    structure_set_digest: state.structure_set_digest,
    artifact_digest: state.artifact_digest,
    compiled_verdict: state.compiled_verdict,
    verdict: unboundVerdict ?? state.effective_verdict,
    stale_reasons: state.stale_reasons,
    graph: state.artifact?.overlay?.graph ?? null,
    finding_summary: state.artifact?.overlay?.finding_summary ?? null,
    findings,
    effective,
    finalization: {
      required: finalization.required, status: finalization.status,
      reason: finalization.reason, finalization_digest: finalization.finalization_digest,
      stale_reasons: finalization.stale_reasons,
    },
    next_actions: nextActions,
    result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}
