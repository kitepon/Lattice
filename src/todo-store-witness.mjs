// Store independence, seam proposal and witness artifacts.
// Part of the Store split (Issue #350); src/todo-store.mjs re-exports the public surface.
import { validateSeamProposal } from './seam-proposal-contracts.mjs';
import { TODO_INDEPENDENCE_LEGACY_MARKER_SCHEMA, isTodoIndependenceLegacyArtifactIdentity, validateTodoIndependence, validateTodoWitnessSet } from './todo-independence-contracts.mjs';
import path from 'node:path';
import { STORE_ROOT_REF, TODO_WITNESS_DONE_SCHEMA, TodoStoreError, atomicWrite, fail, validateTodoWitnessDone } from './todo-store-base.mjs';
import { canonicalLine, readArtifact } from './todo-store-journal.mjs';
import { operationManifest, publishTodoOperation, requireOperation, withTodoOperation } from './todo-store-operation.mjs';
import { readTodoStore, readTodoStoreLocked, readTodoStoreReadOnly } from './todo-store-read.mjs';
import { withLock } from './todo-store-write.mjs';

const INDEPENDENCE_ARTIFACT_NAME = 'independence.json';

/**
 * planと同じversionディレクトリに置く並置artifactのref（ADR 0127 Decision 1）。
 * manifestへは登録しない。plan versionが変われば旧artifactは自然に非アクティブになる。
 */
export function todoIndependenceRef(planKey, planVersion) {
  return `${STORE_ROOT_REF}/plans/${planKey}/${planVersion}/${INDEPENDENCE_ARTIFACT_NAME}`;
}

export function activeMember(store, planKey) {
  const member = store.members.find(({ descriptor }) => descriptor.plan_key === planKey);
  if (!member) fail('STORE_INCONSISTENT', 'plan_not_active', { plan_key: planKey });
  return member;
}

/**
 * independence artifactを、active planへbindしてから書く。
 *
 * plan versionとtopology digestが現在のactive planと一致しない記録は、書いた瞬間から
 * 別topologyについての主張になるため受理しない。planの正本（journal・snapshot・manifest）
 * には触れない。
 */
export async function writeTodoIndependenceArtifact(options = {}) {
  const repoRoot = path.resolve(options.repoRoot ?? process.cwd());
  const { artifact } = options;
  if (!validateTodoIndependence(artifact)) {
    fail('INDEPENDENCE_ARTIFACT_INVALID', 'independence_artifact_invalid');
  }
  return withLock(repoRoot, async () => {
    const store = await readTodoStoreLocked({ repoRoot, forWrite: true, now: options.now });
    if (store.project_id !== artifact.project_id) {
      fail('INDEPENDENCE_BINDING_MISMATCH', 'project_id_mismatch', {
        expected: store.project_id, actual: artifact.project_id,
      });
    }
    const member = activeMember(store, artifact.plan_key);
    if (member.plan.plan_version !== artifact.plan_version) {
      fail('INDEPENDENCE_BINDING_MISMATCH', 'plan_version_mismatch', {
        expected: member.plan.plan_version, actual: artifact.plan_version,
      });
    }
    if (member.plan.topology_digest !== artifact.topology_digest) {
      fail('INDEPENDENCE_BINDING_MISMATCH', 'topology_digest_mismatch', {
        expected: member.plan.topology_digest, actual: artifact.topology_digest,
      });
    }
    const planTaskIds = new Set(member.plan.tasks.map(({ task_id: taskId }) => taskId));
    const absent = artifact.task_ids.filter((taskId) => !planTaskIds.has(taskId));
    if (absent.length > 0) {
      fail('INDEPENDENCE_BINDING_MISMATCH', 'task_absent_from_plan', { task_ids: absent });
    }
    const ref = todoIndependenceRef(artifact.plan_key, artifact.plan_version);
    await atomicWrite(path.resolve(repoRoot, ref), canonicalLine(artifact));
    return { ref, artifact };
  });
}

/**
 * active planに紐づくindependence artifactを読む。
 *
 * 記録が無ければnull（「まだ判定していない」）を返す。壊れている・非canonical・
 * 契約違反はnullへ丸めずtyped failにする。無い状態と読めない状態を同じ顔にしない。
 */
export async function readTodoIndependenceArtifact(options = {}) {
  const repoRoot = path.resolve(options.repoRoot ?? process.cwd());
  const store = options.store ?? await readTodoStore({ repoRoot, now: options.now });
  const member = activeMember(store, options.planKey);
  const ref = todoIndependenceRef(member.plan.plan_key, member.plan.plan_version);
  try {
    const artifact = await readArtifact(repoRoot, ref, {
      code: 'INDEPENDENCE_ARTIFACT_INVALID',
      // 旧契約は本体を信用せず、canonical JSONと版をまたいで不変なidentityの型だけを見る。
      // schema名だけの壊れた記録や現行v3をこの分岐へ逃がさず、旧版集合も明示したものだけに閉じる。
      validate: (value) => validateTodoIndependence(value)
        || isTodoIndependenceLegacyArtifactIdentity(value),
      missing: true,
    });
    if (artifact === null || validateTodoIndependence(artifact)) return artifact;
    return {
      schema: TODO_INDEPENDENCE_LEGACY_MARKER_SCHEMA,
      legacy_schema: artifact.schema,
      project_id: member.plan.project_id,
      plan_key: member.plan.plan_key,
      plan_version: null,
      topology_digest: null,
      base_sha: null,
    };
  } catch (error) {
    // 読めない記録は握りつぶさない。ただしどのplanをどう直すかまで言わないと、
    // 消費者は「壊れている」以上のことができない。
    if (error instanceof TodoStoreError && error.code === 'INDEPENDENCE_ARTIFACT_INVALID') {
      throw new TodoStoreError(error.code, error.detail.reason, undefined, {
        ...error.detail,
        plan_key: member.plan.plan_key,
        artifact_ref: ref,
        next_action: 'recompile_independence_or_remove_stale_record',
      });
    }
    throw error;
  }
}

const SEAM_PROPOSAL_ARTIFACT_NAME = 'seam-proposal.json';

/** independence.jsonと同じplan versionディレクトリへ並置し、manifestへ登録しない。 */
export function todoSeamProposalRef(planKey, planVersion) {
  return `${STORE_ROOT_REF}/plans/${planKey}/${planVersion}/${SEAM_PROPOSAL_ARTIFACT_NAME}`;
}

/**
 * seam proposal artifactをactive planと現在のindependence artifactへbindして書く。
 * planの正本とmanifestには触れない。
 */
export async function writeTodoSeamProposalArtifact(options = {}) {
  const repoRoot = path.resolve(options.repoRoot ?? process.cwd());
  const { artifact } = options;
  if (!validateSeamProposal(artifact)) {
    fail('SEAM_PROPOSAL_ARTIFACT_INVALID', 'seam_proposal_artifact_invalid');
  }
  return withLock(repoRoot, async () => {
    const store = await readTodoStoreLocked({ repoRoot, forWrite: true, now: options.now });
    if (store.project_id !== artifact.project_id) {
      fail('SEAM_PROPOSAL_BINDING_MISMATCH', 'project_id_mismatch', {
        expected: store.project_id, actual: artifact.project_id,
      });
    }
    const member = activeMember(store, artifact.plan_key);
    const binding = artifact.source_binding;
    if (member.plan.plan_version !== binding.plan_version) {
      fail('SEAM_PROPOSAL_BINDING_MISMATCH', 'plan_version_mismatch', {
        expected: member.plan.plan_version, actual: binding.plan_version,
      });
    }
    if (member.plan.topology_digest !== binding.topology_digest) {
      fail('SEAM_PROPOSAL_BINDING_MISMATCH', 'topology_digest_mismatch', {
        expected: member.plan.topology_digest, actual: binding.topology_digest,
      });
    }
    const independenceArtifact = await readTodoIndependenceArtifact({
      repoRoot, store, planKey: artifact.plan_key,
    });
    if (independenceArtifact === null
      || !validateTodoIndependence(independenceArtifact)
      || independenceArtifact.schema !== binding.independence_schema
      || independenceArtifact.result_digest !== binding.independence_result_digest
      || independenceArtifact.witness_set_digest !== binding.witness_set_digest
      || independenceArtifact.plan_version !== binding.plan_version
      || independenceArtifact.topology_digest !== binding.topology_digest
      || independenceArtifact.base_sha !== binding.base_sha) {
      fail('SEAM_PROPOSAL_BINDING_MISMATCH', 'independence_binding_mismatch');
    }
    const ref = todoSeamProposalRef(artifact.plan_key, binding.plan_version);
    await atomicWrite(path.resolve(repoRoot, ref), canonicalLine(artifact));
    return { ref, artifact };
  });
}

/**
 * active planに並置されたseam proposal artifactを読む。
 * 無ければnull、壊れた記録はtyped failureとし、missingへ丸めない。
 */
export async function readTodoSeamProposalArtifact(options = {}) {
  const repoRoot = path.resolve(options.repoRoot ?? process.cwd());
  const store = options.store ?? await readTodoStore({ repoRoot, now: options.now });
  const member = activeMember(store, options.planKey);
  const ref = todoSeamProposalRef(member.plan.plan_key, member.plan.plan_version);
  try {
    return await readArtifact(repoRoot, ref, {
      code: 'SEAM_PROPOSAL_ARTIFACT_INVALID',
      validate: validateSeamProposal,
      missing: true,
    });
  } catch (error) {
    if (error instanceof TodoStoreError && error.code === 'SEAM_PROPOSAL_ARTIFACT_INVALID') {
      throw new TodoStoreError(error.code, error.detail.reason, undefined, {
        ...error.detail,
        plan_key: member.plan.plan_key,
        artifact_ref: ref,
        next_action: 'recompile_seam_proposal_or_remove_stale_record',
      });
    }
    throw error;
  }
}

/**
 * witness set宣言の置き場（ADR 0128 Decision 6）。
 *
 * 運用規約だった規則をコードの所有へ移す。`todoIndependenceRef`が判定結果のpathを持つのに対し、
 * こちらは入力のpathを持つ。plan versionで分けないのは、宣言はtopologyでなくtaskについての
 * 記述であり、revisionを跨いで移行して使い続けるためである。
 */
export function todoWitnessRef(planKey) {
  return `${STORE_ROOT_REF}/witness/${planKey}.json`;
}

/** witness setを読む。無ければnull、壊れていればtyped fail（両者を同じ顔にしない）。 */
export async function readTodoWitnessSet(options = {}) {
  const repoRoot = path.resolve(options.repoRoot ?? process.cwd());
  return readArtifact(repoRoot, todoWitnessRef(options.planKey), {
    code: 'INVALID_TODO_WITNESS_SET',
    validate: validateTodoWitnessSet,
    missing: true,
  });
}

const todoWitnessDoneRef = (planKey) => `${STORE_ROOT_REF}/witness-done/${planKey}.json`;

/** Kept rows `{tasks: {<task_id>: {owns, reads, writes}}}` of finished tasks; null when absent, typed failure when damaged or newer. */
export async function readTodoWitnessDone(options = {}) {
  const repoRoot = path.resolve(options.repoRoot ?? process.cwd());
  return readArtifact(repoRoot, todoWitnessDoneRef(options.planKey), {
    code: 'INVALID_TODO_WITNESS_DONE',
    validate: validateTodoWitnessDone,
    missing: true,
  });
}

/** Copies the rows of `done` tasks that the new set drops into the kept file, before the set is published. */
async function keepFinishedRows(repoRoot, witnessSet) {
  const { plan_key: planKey, project_id: projectId } = witnessSet;
  const recorded = await readTodoWitnessSet({ repoRoot, planKey }).catch((error) => {
    // A damaged set holds nothing to keep and this rewrite is its repair; a newer one is refused.
    if (error.code === 'INVALID_TODO_WITNESS_SET') return null;
    throw error;
  });
  const leaving = Object.entries(recorded?.manual_witness ?? {})
    .filter(([taskId]) => !Object.hasOwn(witnessSet.manual_witness, taskId));
  if (leaving.length === 0) return;
  if (!(await operationManifest(repoRoot))?.members.some((entry) => entry.plan_key === planKey)) return;
  const [member] = (await readTodoStoreReadOnly({ repoRoot, planKeys: new Set([planKey]) })).members;
  const done = new Set(member.tasks.filter(({ status }) => status === 'done').map(({ task_id: taskId }) => taskId));
  const finished = leaving.filter(([taskId]) => done.has(taskId));
  if (finished.length === 0) return;
  const kept = await readTodoWitnessDone({ repoRoot, planKey });
  const tasks = { ...kept?.tasks, ...Object.fromEntries(finished.map(([taskId, row]) => [taskId, {
    owns: row.owns.filter(({ kind }) => kind === 'path').map(({ target }) => target), reads: row.reads, writes: row.writes,
  }])) };
  await atomicWrite(path.resolve(repoRoot, todoWitnessDoneRef(planKey)),
    canonicalLine({ schema: TODO_WITNESS_DONE_SCHEMA, project_id: projectId, plan_key: planKey, tasks }));
}

/** witness setを書く。canonical JSON+LFで、契約を満たさないものは書かせない。 */
export async function writeTodoWitnessSet(options = {}) {
  return withTodoOperation(options, writeTodoWitnessSetUnderOperation);
}

export async function writeTodoWitnessSetUnderOperation(options) {
  const repoRoot = path.resolve(options.repoRoot ?? process.cwd());
  const { witnessSet } = options;
  if (!validateTodoWitnessSet(witnessSet)) {
    fail('INVALID_TODO_WITNESS_SET', 'witness_set_invalid');
  }
  const ref = todoWitnessRef(witnessSet.plan_key);
  return withLock(repoRoot, async () => {
    const member = options.operation && (await operationManifest(repoRoot)).members.find((m) => m.plan_key === witnessSet.plan_key);
    if (options.operation) requireOperation(member);
    await keepFinishedRows(repoRoot, witnessSet);
    await publishTodoOperation(options, path.resolve(repoRoot, ref), canonicalLine(witnessSet), 'witness',
      [{ ...witnessSet, plan_version: member?.active_plan_version }]);
    return { ref, witnessSet };
  });
}
