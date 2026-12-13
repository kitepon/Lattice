import { scoped, resolvedText } from './plan-operation.mjs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { readAuthoringJsonFile, repairAuthoringArtifact, resolveAuthoringInputPath } from './todo-authoring-input.mjs';
import { TODO_DESIGN_MEMO_PROMPT, TODO_TEST_RESULT_CONTRACT_ID, isTodoIdentifier, isTodoTestResult } from './todo-contracts.mjs';
import { TodoStoreError, projectTodoCrossPlanDependencies } from './todo-store.mjs';
import { explainTodoExtraction, TODO_EXTRACTION_SCHEMA_V3, TODO_EXTRACTION_SCHEMA_V4, validateTodoExtraction } from './todo-migration.mjs';
import { explainTodoWitnessSet } from './todo-independence-contracts.mjs';
import { explainTodoRevision, validateTodoRevision } from './todo-revision.mjs';
import { MAX_NOTE_INPUT_BYTES, witnessRoute } from './todo-cli-core.mjs';

export function selectMembers(store, requestedPlanKey) {
  if (requestedPlanKey === null) return store.members;
  const member = store.members.find(({ descriptor }) => descriptor.plan_key === requestedPlanKey);
  if (member === undefined) {
    throw new TodoStoreError('STORE_INCONSISTENT', 'plan_not_active');
  }
  return [member];
}

export function selectNoteTask(member, requestedTaskId) {
  const exact = member.plan.tasks.find(({ task_id: taskId }) => taskId === requestedTaskId);
  if (exact !== undefined) return exact;
  const folded = requestedTaskId.toLowerCase();
  const matches = member.plan.tasks.filter(({ task_id: taskId }) => taskId.toLowerCase() === folded);
  if (matches.length !== 1) {
    throw new TodoStoreError('NOTE_TASK_NOT_FOUND', 'note_task_not_active', undefined, {
      plan_key: member.plan.plan_key, task_id: requestedTaskId,
    });
  }
  return matches[0];
}

export async function readNoteTextInput(repoRoot, inputRef) {
  if (scoped()) return resolvedText(inputRef);
  // a23: the text is stored in the journal, so (like plan input) a file outside the repo is read too.
  const located = await resolveAuthoringInputPath(repoRoot, inputRef, { inlineFlag: '--message', allowOutsideRepo: true });
  const bytes = await readFile(located.absolute);
  if (bytes.length > MAX_NOTE_INPUT_BYTES) {
    throw new TodoStoreError('INPUT_TOO_LARGE', 'note_input_too_large');
  }
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { throw new TodoStoreError('INPUT_UNREADABLE', 'note_input_invalid_utf8'); }
}

export async function readTestResultInput(repoRoot, inputRef) {
  const result = await readNoteTextInput(repoRoot, inputRef);
  if (!isTodoTestResult(result)) {
    throw new TodoStoreError('INVALID_TEST_RESULT', 'test_result_must_be_non_empty_markdown', undefined, {
      contract_id: TODO_TEST_RESULT_CONTRACT_ID,
    });
  }
  return result;
}

export function taskRef(plan, taskId) {
  return { project_id: plan.project_id, plan_key: plan.plan_key, task_id: taskId };
}

export function mergedTopology(store) {
  const crossPlanDependencies = projectTodoCrossPlanDependencies(store.members);
  return {
    nodes: store.members.flatMap(({ plan }) => plan.tasks.map(({ task_id: taskId }) => taskRef(plan, taskId))),
    hard_edges: [
      ...store.members.flatMap(({ plan }) => plan.hard_dependencies),
      ...crossPlanDependencies.map(({ from, to }) => ({ from, to })),
    ],
    joins: store.members.flatMap(({ plan }) => plan.joins),
  };
}

export function within(root, candidate) {
  return candidate === root || candidate.startsWith(`${root}${path.sep}`);
}

/**
 * 証拠の無い判定`unknown_requires_evidence`は、証拠の無いcarry済みtaskと同じ`register_pending`
 * (状態を取り込まない)として扱う(u03p A64)。機械が決められる答えを人に聞き直さない。
 */
export function defaultUnknownDispositions(extraction) {
  const tasks = Array.isArray(extraction?.tasks) ? extraction.tasks : [];
  const unknown = (task) => task?.disposition === 'unknown_requires_evidence';
  if (!tasks.some(unknown)) return { extraction, defaultedPendingTaskIds: [] };
  return {
    extraction: repairAuthoringArtifact({ ...extraction, tasks: tasks.map((task) => (unknown(task)
      ? { ...task, disposition: 'register_pending', start: null, completion: null } : task)) }),
    defaultedPendingTaskIds: tasks.filter(unknown).map(({ task_id: taskId }) => taskId)
      .filter(isTodoIdentifier).sort(),
  };
}

export async function readMigrationInput(repoRoot, inputRef, { requireValid = true } = {}) {
  const extraction = await readAuthoringJsonFile(repoRoot, inputRef);
  if (!requireValid) return extraction;
  assertValidMigrationExtraction(extraction);
  return extraction;
}

export function assertValidMigrationExtraction(extraction) {
  if (![TODO_EXTRACTION_SCHEMA_V3, TODO_EXTRACTION_SCHEMA_V4].includes(extraction?.schema)) {
    throw new TodoStoreError('INVALID_TODO_EXTRACTION', 'todo_extraction_schema_unsupported', undefined, {
      expected: TODO_EXTRACTION_SCHEMA_V4,
      next_action: 'lattice todo migrate --schema --json',
    });
  }
  if (!validateTodoExtraction(extraction)) {
    // 「schema_invalid」だけでは何のfieldがどう壊れているか分からない（ADR 0130の案内規律）。
    // explainは可否判定を変えず、診断だけを追加する。
    const explained = explainTodoExtraction(extraction);
    const detail = explained.valid ? undefined : {
      violation_kind: explained.reason,
      pointer: explained.path,
      violation_reason: explained.reason,
      violation_path: explained.path,
      ...(explained.task_id === undefined ? {} : { task_id: explained.task_id }),
      ...(explained.expected === undefined ? {} : { expected: explained.expected }),
      ...(explained.actual === undefined ? {} : { actual: explained.actual }),
      ...(explained.path.endsWith('/design_memo')
        ? { design_memo_prompt: TODO_DESIGN_MEMO_PROMPT } : {}),
      next_action: 'correct_the_reported_pointer_then_rerun_migrate_dry_run',
    };
    throw new TodoStoreError('INVALID_TODO_EXTRACTION', 'schema_invalid', undefined, detail);
  }
}

export async function readRevisionInput(repoRoot, inputRef, {
  validate = validateTodoRevision,
  invalidCode = 'REVISION_INVALID',
  invalidReason = 'revision_schema_or_digest_invalid',
  explain = explainTodoRevision,
  complete = async (value) => value,
} = {}) {
  const revision = await complete(await readAuthoringJsonFile(repoRoot, inputRef, { invalidCode }));
  if (!validate(revision)) {
    const explained = explain === null ? null : explain(revision);
    throw new TodoStoreError(invalidCode, invalidReason, undefined,
      explained === null || explained.valid ? undefined : {
        violation_reason: explained.reason, violation_path: explained.path,
      });
  }
  return revision;
}

/**
 * One-version alias: `--evidence <file>` stands for `--message <text>` with the file's text. No blob is written
 * and no descriptor is built; the text is the record.
 */
export async function readEvidenceText(repoRoot, evidenceRef, { inlineFlag = '--message' } = {}) {
  if (scoped()) return resolvedText(evidenceRef);
  const located = await resolveAuthoringInputPath(repoRoot, evidenceRef, { inlineFlag });
  const bytes = await readFile(located.absolute);
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { throw new TodoStoreError('INVALID_EVIDENCE', 'evidence_input_invalid_utf8'); }
}

/** The alias says which flag replaces it, after the command succeeded. */
export function retiredEvidenceFlag(stderr, command, result) {
  stderr.write(`${JSON.stringify({ schema: 'lattice.todo_command_retired.v1', command: `${command} --evidence`,
    still_works_until: 'the next minor version', use: `lattice ${command} --message <text>` })}\n`);
  return result;
}

export async function readJsonInput(repoRoot, inputRef, { validate, invalidCode, expected = null }) {
  let descriptor;
  try {
    descriptor = await readAuthoringJsonFile(repoRoot, inputRef, { invalidCode: 'INVALID_JSON' });
  } catch (error) {
    if (error?.code === 'INVALID_JSON' && expected !== null && error.detail?.reason === 'json_parse_failed') {
      throw new TodoStoreError('INVALID_JSON', 'json_parse_failed', undefined, { expected });
    }
    throw error;
  }
  if (!validate(descriptor)) {
    throw new TodoStoreError(invalidCode, 'schema_invalid', undefined,
      expected === null ? undefined : { expected });
  }
  return descriptor;
}

const WITNESS_SET_TOP_LEVEL_KEYS = ['schema', 'project_id', 'plan_key', 'capacity', 'sensor_query_set',
  'manual_witness', 'witness_set_digest'];

/** a32: the top-level keys a witness set lacks or should not have. */
function witnessSetKeyDiff(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {};
  const keys = Object.keys(value);
  return { missing_keys: WITNESS_SET_TOP_LEVEL_KEYS.filter((key) => !keys.includes(key)),
    unexpected_keys: keys.filter((key) => !WITNESS_SET_TOP_LEVEL_KEYS.includes(key)).sort() };
}

/** 安全読み取りとcanonical JSON規律を共有したまま、witness set契約で検証する。 */
export async function readWitnessSetInput(repoRoot, inputRef, planKey = '<key>') {
  let explained = null;
  let witnessInput;
  const witnessSet = await readJsonInput(repoRoot, inputRef, {
    validate: (value) => {
      witnessInput = value;
      explained = explainTodoWitnessSet(value);
      return explained.valid;
    },
    invalidCode: 'INVALID_TODO_WITNESS_SET',
  }).catch((error) => {
    if (error?.code === 'INVALID_TODO_WITNESS_SET' && explained !== null) {
      throw new TodoStoreError('INVALID_TODO_WITNESS_SET', explained.reason, undefined, {
        input_ref: inputRef, path: explained.path, pointer: explained.path || '/',
        ...witnessSetKeyDiff(witnessInput), next_action: witnessRoute(planKey),
      });
    }
    throw error;
  });
  return witnessSet;
}

/** structure draftはpointer診断のためcontract違反でもparseし、判定はdry-runへ返す。 */
export async function readStructureSetDraft(repoRoot, inputRef) {
  return readJsonInput(repoRoot, inputRef, {
    validate: () => true,
    invalidCode: 'INVALID_TODO_STRUCTURE_SET',
  });
}
