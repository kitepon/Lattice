import { carriedStartActors, rebindCarriedWork } from './plan-backchain.mjs';
import { resolveTodoActor } from './todo-authoring-input.mjs';
import { todoSelfDigest } from './todo-contracts.mjs';
import { applyPhaseTodoRevision, applyTodoRevision, applyTodoRevisionSet, buildTodoPlan, createTodoStoreWriter, TodoStoreError, predecessorSourceInventory, readTodoStore, readTodoWitnessSet, todoWitnessRef, writeTodoWitnessSet } from './todo-store.mjs';
import { completePhaseTodoRevision, explainPhaseTodoRevision, explainTodoRevisionSet, validatePhaseTodoRevision, validateTodoRevisionSet } from './todo-revision.mjs';
import { compileTodoSplit, prepareTodoSplitWitnessMigration } from './todo-split.mjs';
import { witnessRoute } from './todo-cli-core.mjs';
import { readMigrationInput, readRevisionInput } from './todo-cli-input.mjs';

export async function revise({ repoRoot, env, planKey, inputRef }) {
  const revision = await readRevisionInput(repoRoot, inputRef);
  if (revision.plan_key !== planKey) {
    throw new TodoStoreError('REVISION_INVALID', 'requested_plan_mismatch');
  }
  const member = (await readTodoStore({ repoRoot }).catch(() => null))?.members.find(({ plan }) => plan.plan_key === planKey);
  const receipt = await applyTodoRevision({
    repoRoot, writer: createTodoStoreWriter({ caller: 'g5-authoring' }), revision,
    actor: resolveTodoActor(env), recordedAt: new Date().toISOString(),
  });
  await keepCarriedHolders({ repoRoot, env, revision, member });
  return withEditAdvice({ repoRoot, member, desired: revision.desired_plan, receipt });
}

/**
 * Rebinds the in-progress work a published revision carried, keeping the seat that started it
 * (docs/architecture/dfd-started-session-and-status-conflicts.md §3.1). `member` is the predecessor read before publication.
 */
async function keepCarriedHolders({ repoRoot, env, revision, member }) {
  try {
    await rebindCarriedWork({ repoRoot, planKey: revision.plan_key, env,
      reason: '工程改訂後のplan versionへ作業中ToDoを結び直す', failureCode: 'PLAN_REBIND_PENDING',
      carriedActors: carriedStartActors(member, revision.task_migration) });
  } catch (error) {
    // the revision is already published: a failure after that must say so
    if (error instanceof TodoStoreError) {
      error.detail = { ...error.detail, revision_applied: true, revision_digest: revision.revision_digest,
        plan_version: revision.desired_plan.plan_version };
    }
    throw error;
  }
}

/** The advisory of an ordinary plan edit (docs/architecture/dfd-finding-handoff.md) rides on the receipt; it never changes the write. */
async function withEditAdvice({ repoRoot, member, desired, receipt }) {
  if (member === undefined || desired === undefined) return receipt;
  const { planEditAdvice } = await import('./plan-edit-advice.mjs');
  const advice = await planEditAdvice({ repoRoot, before: member.plan, after: desired, states: member.tasks }).catch(() => null);
  if (advice === null) return receipt;
  const next = { ...receipt, advice };
  if (typeof receipt.result_digest === 'string') next.result_digest = todoSelfDigest({ ...next, result_digest: '' }, 'result_digest');
  return next;
}

export async function reviseSet({ repoRoot, env, inputRef }) {
  const revisionSet = await readRevisionInput(repoRoot, inputRef, {
    validate: validateTodoRevisionSet,
    invalidCode: 'REVISION_SET_INVALID',
    invalidReason: 'revision_set_schema_invalid',
    explain: explainTodoRevisionSet,
  });
  const members = (await readTodoStore({ repoRoot }).catch(() => null))?.members ?? [];
  const receipt = await applyTodoRevisionSet({
    repoRoot, writer: createTodoStoreWriter({ caller: 'g5-authoring' }), revisionSet,
    actor: resolveTodoActor(env), recordedAt: new Date().toISOString(),
  });
  for (const revision of revisionSet.revisions) {
    await keepCarriedHolders({ repoRoot, env, revision,
      member: members.find(({ plan }) => plan.plan_key === revision.plan_key) });
  }
  return receipt;
}

export async function revisePhase({ repoRoot, env, planKey, inputRef }) {
  const revision = await readRevisionInput(repoRoot, inputRef, {
    validate: validatePhaseTodoRevision, invalidCode: 'REVISION_INVALID',
    invalidReason: 'phase_revision_schema_or_digest_invalid',
    explain: explainPhaseTodoRevision,
    complete: async (value) => {
      // 先行を読めない/無いときは補わず、検証と適用が通常の診断を返す。
      const store = await readTodoStore({ repoRoot }).catch(() => null);
      const member = store?.members.find(({ plan }) => plan.plan_key === value?.plan_key);
      if (member === undefined) return value;
      return completePhaseTodoRevision(value, { member, buildPlan: buildTodoPlan,
        predecessorInventory: value?.schema === 'lattice.phase_todo_revision.v3'
          ? await predecessorSourceInventory(repoRoot, member) : null });
    },
  });
  if (revision.plan_key !== planKey) throw new TodoStoreError('REVISION_INVALID', 'requested_plan_mismatch');
  const member = (await readTodoStore({ repoRoot }).catch(() => null))?.members.find(({ plan }) => plan.plan_key === planKey);
  const receipt = await applyPhaseTodoRevision({
    repoRoot, writer: createTodoStoreWriter({ caller: 'g5-authoring' }),
    revision, actor: resolveTodoActor(env), recordedAt: new Date().toISOString() });
  await keepCarriedHolders({ repoRoot, env, revision, member });
  return withEditAdvice({ repoRoot, member, desired: revision.desired_plan, receipt });
}

export async function splitTodo({ repoRoot, env, planKey, inputRef }) {
  const proposal = await readMigrationInput(repoRoot, inputRef, { requireValid: false });
  const store = await readTodoStore({ repoRoot });
  const member = store.members.find(({ descriptor }) => descriptor.plan_key === planKey);
  if (member === undefined) throw new TodoStoreError('STORE_INCONSISTENT', 'plan_not_active');
  const witnessSet = await readTodoWitnessSet({ repoRoot, planKey });
  if (witnessSet === null) {
    throw new TodoStoreError('WITNESS_MIGRATION_UNAVAILABLE', 'witness_set_absent', undefined, {
      witness_ref: todoWitnessRef(planKey), next_action: witnessRoute(planKey),
    });
  }
  const compiled = await compileTodoSplit({ repoRoot, member, proposal });
  const actor = resolveTodoActor(env);
  const recordedAt = new Date().toISOString();
  // splitのmigrationは既存taskへのidentity写像だけである。宣言を純粋に移行・検査し、
  // 同じcanonical bytesをwitness先へ書けることまでapply前に確定する。これにより、
  // witness失敗をrevision適用後に返してplan/sourceだけ進んだ状態を作らない。
  const preparedWitness = prepareTodoSplitWitnessMigration({
    witnessSet, revision: compiled.revision,
  });
  const { ref: witnessRef } = await writeTodoWitnessSet({
    repoRoot, witnessSet: preparedWitness.witnessSet,
  });
  const witnessMigration = {
    schema: 'lattice.todo_witness_migrate_result.v1',
    project_id: store.project_id,
    plan_key: planKey,
    plan_version: compiled.revision.desired_plan.plan_version,
    witness_ref: witnessRef,
    migrated_count: preparedWitness.migrated_count,
    removed_count: preparedWitness.removed_count,
    unchanged_count: preparedWitness.unchanged_count,
    witness_set_digest: preparedWitness.witnessSet.witness_set_digest,
    result_digest: '',
  };
  witnessMigration.result_digest = todoSelfDigest(witnessMigration, 'result_digest');
  const receipt = compiled.revision.schema === 'lattice.phase_todo_revision.v3'
    ? await applyPhaseTodoRevision({
      repoRoot, writer: createTodoStoreWriter({ caller: 'g5-authoring' }),
      revision: compiled.revision, actor, recordedAt,
    })
    : await applyTodoRevision({
      repoRoot, writer: createTodoStoreWriter({ caller: 'g5-authoring' }),
      revision: compiled.revision, actor, recordedAt,
    });
  await keepCarriedHolders({ repoRoot, env, revision: compiled.revision, member });
  const result = {
    schema: 'lattice.todo_split_result.v1',
    project_id: store.project_id,
    plan_key: planKey,
    predecessor_task_id: proposal.task_id,
    residual_task_id: proposal.task_id,
    extracted_task_ids: compiled.extracted_task_ids,
    plan_version: compiled.revision.desired_plan.plan_version,
    revision_digest: compiled.revision.revision_digest,
    revision_receipt_digest: receipt.receipt_digest ?? receipt.result_digest,
    witness_migration_result_digest: witnessMigration.result_digest,
    result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}
