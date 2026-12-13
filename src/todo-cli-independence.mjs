import { validateProspectiveEvent } from './todo-readiness.mjs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { resolveTodoActor } from './todo-authoring-input.mjs';
import { todoSelfDigest } from './todo-contracts.mjs';
import { appendTodoEvent, createTodoStoreWriter, TodoStoreError, readTodoIndependenceArtifact, readTodoStore, readTodoWitnessSet, todoWitnessRef, writeTodoWitnessSet, writeTodoIndependenceArtifact, writeTodoSeamProposalArtifact } from './todo-store.mjs';
import { computeReadyFrontier, TODO_STATUS_DISPATCH_ONLY, projectTodoStatus } from './todo-status.mjs';
import { TODO_INDEPENDENCE_PROJECTION_SCHEMA, isTodoIndependenceLegacyMarker, validateTodoIndependence, validateTodoIndependenceProjection } from './todo-independence-contracts.mjs';
import { collectWitnessSensorEvidence, compileTodoIndependence, migrateWitnessSetTaskIds, projectIndependenceFrontier, TodoIndependenceError } from './todo-independence.mjs';
import { selectIndependenceGuidance, scopeExpansionRecommendations } from './todo-independence-guidance.mjs';
import { buildSeamProposalQuerySet, collectSeamProposalEvidenceBundle } from './seam-proposal-queries.mjs';
import { compileSeamProposalArtifact, declaredConcernSymbols } from './seam-proposal.mjs';
import { collectTodoIndependenceAuthoritativeObservation } from './todo-independence-authoritative-observation.mjs';
import { resolveDeclaredRanges } from './todo-declaration.mjs';
import { anchorsOf, claimsOf, rangeIndex } from './todo-judgment.mjs';
import { resolveRepoRoot, witnessRoute } from './todo-cli-core.mjs';
import { changedPathsSince, currentHeadSha } from './todo-cli-git.mjs';
import { readWitnessSetInput } from './todo-cli-input.mjs';
import { headResolves } from './todo-cli-start.mjs';

/**
 * 調整方式を宣言する（ob03・オーナー裁定C①）。
 *
 * witnessが全planの暗黙義務だった時、「誰がやるか」が誰にも属さず、正確な案内が素通りされた。
 * 起票後にこのコマンドで明示選択させ、eventのactorへ帰属を残す。宣言はdispatchを変えない
 * ——未宣言でもready frontierは通常どおり出る（ADR 0160・ob04のProtected behavior）。
 */
export async function independenceMode({ repoRoot, env, planKey, mode, reason }) {
  const { event } = await appendTodoEvent({
    validateProspectiveEvent,
    repoRoot, writer: createTodoStoreWriter({ caller: 'g5-authoring' }), planKey,
    event: { kind: 'coordination_mode', actor: resolveTodoActor(env), payload: { mode, reason } },
  });
  const result = {
    schema: 'lattice.todo_coordination_mode_result.v1', project_id: event.project_id,
    plan_key: event.plan_key, plan_version: event.plan_version,
    mode: event.payload.mode, reason: event.payload.reason,
    declared_by: event.actor, declared_at: event.recorded_at,
    // 宣言はplan-scoped chainのheadを進める。lifecycle journalのheadは動かない——
    // 「作業が進んだ」の意味をここへ混ぜないため、journal_head_digestは返さない。
    sequence: event.sequence, event_digest: event.event_digest,
    plan_scoped_head_digest: event.event_digest,
    result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

export async function independenceCompile({ repoRoot, planKey, inputRef }) {
  const witnessSet = await readWitnessSetInput(repoRoot, inputRef, planKey);
  const storeForReady = await readTodoStore({ repoRoot });
  const memberForReady = storeForReady.members.find(({ descriptor }) => descriptor.plan_key === planKey);
  if (!memberForReady) {
    throw new TodoStoreError('STORE_INCONSISTENT', 'plan_not_active', undefined, { plan_key: planKey });
  }
  const planTaskIds = new Set(memberForReady.plan.tasks.map(({ task_id: taskId }) => taskId));
  const declaredIds = Object.keys(witnessSet.manual_witness ?? {});
  const absentFromPlan = declaredIds.filter((taskId) => !planTaskIds.has(taskId)).sort();
  if (absentFromPlan.length > 0) {
    throw new TodoIndependenceError(
      'INDEPENDENCE_TASK_ABSENT',
      'witness_task_absent_from_plan',
      { task_ids: absentFromPlan },
    );
  }
  // g4: a ready task nobody declared is `witness_missing` for itself only (projectIndependenceFrontier), so it no longer stops the compile.
  const observation = await collectTodoIndependenceAuthoritativeObservation({ repoRoot, witnessSet });
  const baseSha = observation.head_sha;
  const store = storeForReady;
  const member = store.members.find(({ descriptor }) => descriptor.plan_key === planKey);
  if (!member) throw new TodoStoreError('STORE_INCONSISTENT', 'plan_not_active', undefined, { plan_key: planKey });

  // 前回artifactを渡して膨張の履歴を継ぐ。**例外を握り潰さない。**
  // `readTodoIndependenceArtifact` は「欠落だけnull・旧版はlegacy marker・壊れた記録は
  // INDEPENDENCE_ARTIFACT_INVALIDでtyped fail」を既に区別している。ここでcatchすると
  // **corrupt/permission/I-Oまで「初回」へ化けて履歴が黙って切れる**（suzune の監査で実測・room [1148]）。
  const previousArtifact = await readTodoIndependenceArtifact({ repoRoot, store, planKey });
  // a5b: resolve the declared functions once so the compile judges a path declared with functions by those functions only.
  const anchors = Object.values(witnessSet.manual_witness).flatMap((row) => anchorsOf(claimsOf(row)));
  const functionRanges = anchors.length === 0 ? null
    : rangeIndex(await resolveDeclaredRanges({ root: repoRoot, anchors }));
  const artifact = compileTodoIndependence({
    witnessSet,
    plan: member.plan,
    baseSha,
    compiledAt: new Date().toISOString(),
    sensorEvidence: observation.sensor_evidence,
    previousArtifact,
    functionRanges,
  });
  const { ref } = await writeTodoIndependenceArtifact({ repoRoot, artifact });
  // compile成功後にだけ、受理した宣言をruntime readerが要求するcanonical bytesで固定する。
  // inputがstore自身でも外部draftでも、唯一の正規writerを通して同じ契約へ収束させる。
  await writeTodoWitnessSet({ repoRoot, witnessSet });

  const result = {
    schema: 'lattice.todo_independence_compile_result.v2',
    project_id: artifact.project_id,
    plan_key: artifact.plan_key,
    plan_version: artifact.plan_version,
    base_sha: artifact.base_sha,
    artifact_ref: ref,
    outcome: artifact.outcome,
    task_count: artifact.task_ids.length,
    conflict_count: artifact.conflicts.length,
    unknown_count: artifact.unknowns.length,
    scope_expansion_recommendations: scopeExpansionRecommendations(artifact.scope_expanded),
    result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

/**
 * revision後のwitness宣言をtask migrationで写す（ADR 0128 Decision 6）。
 *
 * compileしないので証拠を固定化せず、dirty worktreeを拒否しない。
 * 想定運用は「移行 → commit → cleanな状態でcompile」である。
 */
export async function independenceWitnessMigrate({ repoRoot, planKey }) {
  const store = await readTodoStore({ repoRoot });
  const member = store.members.find(({ descriptor }) => descriptor.plan_key === planKey);
  if (!member) {
    throw new TodoStoreError('STORE_INCONSISTENT', 'plan_not_active', undefined, { plan_key: planKey });
  }
  const witnessSet = await readTodoWitnessSet({ repoRoot, planKey });
  if (witnessSet === null) {
    throw new TodoStoreError('WITNESS_MIGRATION_UNAVAILABLE', 'witness_set_absent', undefined, {
      witness_ref: todoWitnessRef(planKey), next_action: witnessRoute(planKey),
    });
  }
  const revision = member.revision;
  if (!revision || !Array.isArray(revision.task_migration)) {
    // revisionを経ていないplanには写す先が無い。「移行済み」と装わない。
    throw new TodoStoreError('WITNESS_MIGRATION_UNAVAILABLE', 'plan_has_no_revision', undefined, {
      plan_key: planKey, plan_version: member.plan.plan_version,
    });
  }

  const migration = migrateWitnessSetTaskIds({
    witnessSet,
    taskMigration: revision.task_migration,
    planTaskIds: member.plan.tasks.map(({ task_id: taskId }) => taskId),
  });
  const { ref } = await writeTodoWitnessSet({ repoRoot, witnessSet: migration.witnessSet });

  const result = {
    schema: 'lattice.todo_witness_migrate_result.v1',
    project_id: store.project_id,
    plan_key: planKey,
    plan_version: member.plan.plan_version,
    witness_ref: ref,
    migrated_count: migration.migrated_count,
    removed_count: migration.removed_count,
    unchanged_count: migration.unchanged_count,
    witness_set_digest: migration.witnessSet.witness_set_digest,
    result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

/**
 * g4: the independence artifact is keyed to the plan version, so a revision (todo add, predecessor, plan revise ...) leaves the
 * new version without a record and an enforced plan refuses every start. After a revision, move the recorded declarations to the
 * new version and recompile over them: unchanged tasks keep their verdicts, a new undeclared task is `witness_missing` for itself
 * only. Best effort: the revision is already recorded, so a failure is one warning with the way out, never an error.
 */
export async function carryIndependenceAfterRevision({ cwd }) {
  let planKey = null;
  try {
    const repoRoot = resolveRepoRoot(cwd);
    const store = await readTodoStore({ repoRoot });
    for (const member of store.members) {
      planKey = member.plan.plan_key;
      if (!['witness', 'enforced'].includes(member.coordination?.mode) || !headResolves(repoRoot)) continue;
      const artifact = await readTodoIndependenceArtifact({ repoRoot, store, planKey });
      if (artifact !== null && !isTodoIndependenceLegacyMarker(artifact)) continue;
      if (await readTodoWitnessSet({ repoRoot, planKey }) === null) continue;
      if (Array.isArray(member.revision?.task_migration)) await independenceWitnessMigrate({ repoRoot, planKey });
      await independenceCompile({ repoRoot, planKey, inputRef: todoWitnessRef(planKey) });
    }
  } catch (error) {
    process.emitWarning(`independence record not carried to the new plan version${planKey === null ? '' : ` of ${planKey}`}`
      + ` (${error?.detail?.reason ?? error?.message ?? error}): declare a task again, or run \`lattice todo independence witness migrate --plan <key>\``
      + ' and then compile', { code: 'LATTICE_INDEPENDENCE_NOT_CARRIED' });
  }
}

export async function independence({ repoRoot, requestedPlanKey }) {
  const store = await readTodoStore({ repoRoot });
  if (requestedPlanKey !== null
    && !store.members.some(({ descriptor }) => descriptor.plan_key === requestedPlanKey)) {
    throw new TodoStoreError('STORE_INCONSISTENT', 'plan_not_active', undefined, {
      plan_key: requestedPlanKey,
    });
  }
  const frontier = computeReadyFrontier(store);
  const readyPlanKeys = [...new Set(frontier.map(({ plan_key: key }) => key))].sort();
  // planを絞らない呼び出しではreadyがどのplanを指しているかで決める。readyが無い時は
  // 全planが候補になる。どちらの場合も候補が複数なら、片方だけ見せて答えたことにしない。
  // ここで黙ってnullへ倒すと、記録があるのにcoverage missingと報告してしまう。
  const candidatePlanKeys = readyPlanKeys.length > 0
    ? readyPlanKeys
    : store.members.map(({ descriptor }) => descriptor.plan_key).sort();
  if (requestedPlanKey === null && candidatePlanKeys.length > 1) {
    throw new TodoStoreError('INDEPENDENCE_PLAN_AMBIGUOUS', 'plan_selection_ambiguous', undefined, {
      plan_keys: candidatePlanKeys,
      ready_plan_keys: readyPlanKeys,
      next_action: 'rerun_with_plan_flag',
    });
  }
  const planKey = requestedPlanKey ?? candidatePlanKeys[0] ?? null;

  const currentBaseSha = currentHeadSha(repoRoot);
  const ready = frontier.filter((task) => task.plan_key === planKey);
  const member = planKey === null
    ? undefined : store.members.find(({ descriptor }) => descriptor.plan_key === planKey);
  const artifact = member === undefined
    ? null : await readTodoIndependenceArtifact({ repoRoot, store, planKey });
  const active = projectTodoStatus(store, TODO_STATUS_DISPATCH_ONLY).active_set
    .filter((task) => task.plan_key === planKey);
  // HEADが進んでいる時だけdiffを取る。一致していれば宣言境界を見るまでもない。
  const changedPaths = artifact !== null && artifact.base_sha !== null
    && artifact.base_sha !== currentBaseSha
    ? changedPathsSince(repoRoot, artifact.base_sha) : null;

  const projected = projectIndependenceFrontier({
    artifact,
    readyTaskIds: ready.map(({ task_id: taskId }) => taskId),
    activeTaskIds: active.map(({ task_id: taskId }) => taskId),
    plan: member?.plan ?? { plan_version: null, topology_digest: null },
    currentBaseSha,
    changedPaths,
  });

  const result = {
    schema: TODO_INDEPENDENCE_PROJECTION_SCHEMA,
    project_id: store.project_id,
    plan_key: planKey,
    coverage: projected.coverage,
    compiled_base_sha: artifact?.base_sha ?? null,
    current_base_sha: currentBaseSha,
    plan_version: artifact?.plan_version ?? null,
    topology_digest: artifact?.topology_digest ?? null,
    active_task_ids: projected.active_task_ids,
    uncovered_active_task_ids: projected.uncovered_active_task_ids,
    drift: projected.drift,
    // planを読みに来た人にも、着手する人と同じ文言を返す（ADR 0130 Decision 1）。
    guidance: selectIndependenceGuidance({
      coverage: projected.coverage,
      // 旧契約markerはreadyが空でも「対象なし」へ隠さず、superseded guidanceを返す。
      readyCount: isTodoIndependenceLegacyMarker(artifact) ? null : ready.length,
      contractSuperseded: isTodoIndependenceLegacyMarker(artifact),
      taskDeclared: projected.frontier.unknown
        .every(({ unknowns }) => !unknowns.some(({ kind }) => kind === 'witness_missing')),
      taskStale: projected.frontier.unknown
        .some(({ unknowns }) => unknowns.some(({ kind }) => kind === 'record_stale')),
      conflictWithActive: projected.frontier.conflicts_with_active[0]?.severability ?? null,
      conflictBetweenReady: projected.frontier.serialize_pairs[0]?.severability ?? null,
      // 案内の正本は1つ（ADR 0130 Decision 1）。着手する人と読みに来た人が同じ状況について
      // 違う文言を受け取らないよう、調整方式もここへ渡す。
      coordinationMode: member?.coordination?.mode ?? null, planKey,
      verdictsAbsent: projected.frontier.unknown
        .some(({ unknowns }) => unknowns.some(({ kind }) => kind === 'plan_verdicts_absent')),
    }),
    frontier: projected.frontier,
    result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  if (!validateTodoIndependenceProjection(result)) {
    throw new TodoStoreError('INDEPENDENCE_PROJECTION_INVALID', 'independence_projection_invalid');
  }
  return result;
}

/**
 * 切断コストの内訳を投影する（read-only、docs/plan_seam-cost.md）。
 *
 * 係争fileについて「何を共有しているから単純に切れないのか」を数えられる事実として出す。
 * task別のsymbol帰属はwitness setのconcern_anchorsから取る——係争資源に対する宣言は
 * そこに既に在り、ここで発明しない。閾値も可否判定も返さない。
 *
 * 投影であって記録ではない。sensorが進めば変わる値なので、artifactへ焼き込まず
 * stdoutへ返すだけにする（ADR 0127のindependence記録と同じ線）。
 */
export async function seamProfile({ repoRoot, planKey, filePath }) {
  const witnessSet = await readTodoWitnessSet({ repoRoot, planKey });
  if (witnessSet === null) {
    throw new TodoStoreError('SEAM_PROFILE_UNAVAILABLE', 'witness_set_absent', undefined, {
      plan_key: planKey, next_action: 'declare_witness_set',
    });
  }
  const ownedSymbolsByTask = {};
  for (const [taskId, witness] of Object.entries(witnessSet.manual_witness ?? {})) {
    const symbols = (witness.concern_anchors ?? [])
      .filter((anchor) => anchor.within?.target === filePath)
      .flatMap((anchor) => anchor.symbols);
    if (symbols.length > 0) ownedSymbolsByTask[taskId] = [...symbols].sort();
  }
  if (Object.keys(ownedSymbolsByTask).length < 2) {
    // 帰属が2 task未満なら「切断のコスト」という問いが立たない。宣言が無いことを
    // 空の内訳へ丸めず、何を書けば観測できるかを返す（ADR 0130の案内規律）。
    throw new TodoStoreError('SEAM_PROFILE_UNAVAILABLE', 'concern_anchors_below_two_tasks', undefined, {
      plan_key: planKey, file: filePath,
      next_action: 'declare_concern_anchors_for_contested_file',
    });
  }
  let sourceText;
  try {
    sourceText = await readFile(path.join(repoRoot, filePath), 'utf8');
  } catch {
    throw new TodoStoreError('SEAM_PROFILE_UNAVAILABLE', 'contested_file_unreadable', undefined, {
      file: filePath,
    });
  }
  const { computeSeamCostProfile } = await import('./seam-cost.mjs');
  const { profile, reasons } = await computeSeamCostProfile({
    repoRoot, sourcePath: filePath, sourceText, ownedSymbolsByTask,
  });
  if (profile === null) {
    throw new TodoStoreError('SEAM_PROFILE_UNAVAILABLE', reasons[0] ?? 'profile_unavailable');
  }
  return profile;
}

export const independenceCompileCommand = (planKey, input = '<file>') => `lattice todo independence compile --plan ${planKey} --input ${input}`;

export async function seamProposalCompile({ repoRoot, planKey }) {
  const currentBaseSha = currentHeadSha(repoRoot);
  const store = await readTodoStore({ repoRoot });
  const member = store.members.find(({ descriptor }) => descriptor.plan_key === planKey);
  if (!member) {
    throw new TodoStoreError('STORE_INCONSISTENT', 'plan_not_active', undefined, {
      plan_key: planKey,
    });
  }
  const independenceArtifact = await readTodoIndependenceArtifact({ repoRoot, store, planKey });
  if (independenceArtifact === null || !validateTodoIndependence(independenceArtifact)) {
    throw new TodoStoreError(
      'SEAM_PROPOSAL_COMPILE_UNAVAILABLE',
      independenceArtifact === null ? 'independence_artifact_absent' : 'independence_artifact_superseded',
      undefined,
      { next_action: independenceCompileCommand(planKey) },
    );
  }
  if (independenceArtifact.outcome !== 'compiled') {
    throw new TodoStoreError('SEAM_PROPOSAL_COMPILE_UNAVAILABLE', 'independence_outcome_not_compiled', undefined, {
      outcome: independenceArtifact.outcome,
      next_action: independenceCompileCommand(planKey),
    });
  }
  if (independenceArtifact.base_sha !== currentBaseSha) {
    throw new TodoStoreError('SEAM_PROPOSAL_COMPILE_UNAVAILABLE', 'independence_artifact_stale', undefined, {
      independence_base_sha: independenceArtifact.base_sha,
      current_base_sha: currentBaseSha,
      next_action: independenceCompileCommand(planKey),
    });
  }
  const witnessSet = await readTodoWitnessSet({ repoRoot, planKey });
  if (witnessSet === null) {
    throw new TodoStoreError('SEAM_PROPOSAL_COMPILE_UNAVAILABLE', 'witness_set_absent', undefined, {
      next_action: independenceCompileCommand(planKey),
    });
  }
  if (witnessSet.witness_set_digest !== independenceArtifact.witness_set_digest) {
    throw new TodoStoreError('SEAM_PROPOSAL_COMPILE_UNAVAILABLE', 'witness_set_changed', undefined, {
      next_action: independenceCompileCommand(planKey),
    });
  }

  const { query_set: querySet } = buildSeamProposalQuerySet({
    conflictResources: independenceArtifact.conflict_resources,
    concernSymbols: declaredConcernSymbols(witnessSet.manual_witness),
  });
  const [sensorEvidence, proposalEvidence] = await Promise.all([
    collectWitnessSensorEvidence({ cwd: repoRoot, witnessSet }),
    collectSeamProposalEvidenceBundle({ cwd: repoRoot, querySet }),
  ]);
  const artifact = compileSeamProposalArtifact({
    independenceArtifact,
    witnessSet,
    plan: member.plan,
    compiledAt: new Date().toISOString(),
    sensorEvidence,
    evidence: proposalEvidence.evidence,
    rawCollected: proposalEvidence.raw_collected,
  });
  const { ref } = await writeTodoSeamProposalArtifact({ repoRoot, artifact });
  const verdictCounts = {
    seam_candidate: artifact.decisions.filter(({ verdict }) => verdict === 'seam_candidate').length,
    intentional_serial: artifact.decisions
      .filter(({ verdict }) => verdict === 'intentional_serial').length,
    unknown_requires_evidence: artifact.decisions
      .filter(({ verdict }) => verdict === 'unknown_requires_evidence').length,
  };
  const result = {
    schema: 'lattice.seam_proposal_compile_result.v1',
    project_id: artifact.project_id,
    plan_key: artifact.plan_key,
    plan_version: artifact.source_binding.plan_version,
    base_sha: artifact.source_binding.base_sha,
    artifact_ref: ref,
    component_count: artifact.decisions.length,
    conflict_resource_count: artifact.decisions
      .reduce((count, decision) => count + decision.conflicts.length, 0),
    verdict_counts: verdictCounts,
    result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}
