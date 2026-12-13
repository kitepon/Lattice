// Store revision sources: source verification, migration helpers and revision markers.
// Part of the Store split (Issue #350); src/todo-store.mjs re-exports the public surface.
import { sha256Bytes } from './hash-chain.mjs';
import { canonicalizeTodoArtifact, digestTodoArtifact, exactRecord, isStrictTodoTimestamp, isTodoDigest, isTodoIdentifier, todoSelfDigest, validateTodoEvent } from './todo-contracts.mjs';
import { parseTodoSourceRef, todoCutoverArchiveSourceRef, validatePhaseTodoRevision, validateTodoRevision } from './todo-revision.mjs';
import { matchesTodoSourceLineDigest } from './todo-source-line-eol.mjs';
import { isPhaseTodoPlanSchema } from './todo-store-view.mjs';
import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { STORE_ROOT_REF, exactFileOrNull, fail } from './todo-store-base.mjs';
import { safeRepoFile } from './todo-store-cutover.mjs';
import { markdownCheckboxState } from './todo-store-evidence.mjs';
import { decodeUtf8, parseCanonicalJsonLine } from './todo-store-journal.mjs';

export async function sourceItemBytes(repoRoot, sourceRef) {
  const parsed = parseTodoSourceRef(sourceRef);
  if (parsed === null) fail('RECONCILIATION_INCOMPLETE', 'source_ref_invalid', { source_ref: sourceRef });
  const canonicalRoot = await realpath(repoRoot);
  const absolute = path.resolve(canonicalRoot, parsed.path);
  if (!absolute.startsWith(`${canonicalRoot}${path.sep}`)) {
    fail('RECONCILIATION_INCOMPLETE', 'source_path_outside_repo', { source_ref: sourceRef });
  }
  let current = canonicalRoot;
  for (const part of path.relative(canonicalRoot, absolute).split(path.sep)) {
    current = path.join(current, part);
    let state;
    try { state = await lstat(current); }
    catch { fail('RECONCILIATION_INCOMPLETE', 'source_path_missing', { source_ref: sourceRef }); }
    if (state.isSymbolicLink()) {
      fail('RECONCILIATION_INCOMPLETE', 'source_path_symlink', { source_ref: sourceRef });
    }
  }
  const state = await lstat(absolute);
  if (!state.isFile() || await realpath(absolute) !== absolute) {
    fail('RECONCILIATION_INCOMPLETE', 'source_path_not_regular', { source_ref: sourceRef });
  }
  const bytes = await readFile(absolute);
  decodeUtf8(bytes, 'RECONCILIATION_INCOMPLETE', 'source_invalid_utf8');
  const lines = [];
  let start = 0;
  for (let index = 0; index <= bytes.length; index += 1) {
    if (index === bytes.length || bytes[index] === 0x0a) {
      lines.push(bytes.subarray(start, index));
      start = index + 1;
    }
  }
  const line = lines[parsed.line - 1];
  if (line === undefined) fail('RECONCILIATION_INCOMPLETE', 'source_line_missing', { source_ref: sourceRef });
  return line;
}

export async function verifyRevisionSources(repoRoot, inventory) {
  for (const entry of [...inventory.active, ...inventory.excluded_tombstones]) {
    const line = await sourceItemBytes(repoRoot, entry.source_ref);
    if (!matchesTodoSourceLineDigest(line, entry.source_digest)) {
      fail('RECONCILIATION_INCOMPLETE', 'source_digest_mismatch', { source_ref: entry.source_ref });
    }
    if (markdownCheckboxState(line) === null) {
      fail('RECONCILIATION_INCOMPLETE', 'source_item_not_todo', { source_ref: entry.source_ref });
    }
  }
}

export async function verifyTodoRevisionSources(options = {}) {
  const revision = options.revision;
  if (!validateTodoRevision(revision)) fail('REVISION_INVALID', 'revision_schema_or_digest_invalid');
  await verifyRevisionSources(path.resolve(options.repoRoot ?? process.cwd()), revision.source_inventory);
  return true;
}

export async function verifyPhaseTodoRevisionSources(options = {}) {
  const revision = options.revision;
  if (!validatePhaseTodoRevision(revision)) {
    fail('REVISION_INVALID', 'phase_revision_schema_or_digest_invalid');
  }
  if (revision.schema !== 'lattice.phase_todo_revision.v3') {
    fail('REVISION_INVALID', 'phase_revision_source_inventory_unsupported');
  }
  await verifyRevisionSources(path.resolve(options.repoRoot ?? process.cwd()), revision.source_inventory);
  return true;
}

export function stateMigrationFor(previous, revision) {
  if (['lattice.todo_plan.v6', 'lattice.todo_plan.v7', 'lattice.todo_plan.v8', 'lattice.todo_plan.v9', 'lattice.todo_plan.v10'].includes(previous.plan.schema)
    && !['lattice.todo_plan.v6', 'lattice.todo_plan.v7', 'lattice.todo_plan.v8', 'lattice.todo_plan.v9', 'lattice.todo_plan.v10']
      .includes(revision.desired_plan.schema)) {
    fail('REVISION_INVALID', 'design_memo_schema_downgrade', {
      predecessor_schema: previous.plan.schema, desired_schema: revision.desired_plan.schema,
    });
  }
  if (['lattice.todo_plan.v8', 'lattice.todo_plan.v9', 'lattice.todo_plan.v10'].includes(previous.plan.schema)
    && !['lattice.todo_plan.v8', 'lattice.todo_plan.v9', 'lattice.todo_plan.v10'].includes(revision.desired_plan.schema)) {
    fail('REVISION_INVALID', 'done_condition_schema_downgrade', {
      predecessor_schema: previous.plan.schema, desired_schema: revision.desired_plan.schema,
    });
  }
  if (['lattice.todo_plan.v9', 'lattice.todo_plan.v10'].includes(previous.plan.schema)
    && !['lattice.todo_plan.v9', 'lattice.todo_plan.v10'].includes(revision.desired_plan.schema)) {
    fail('REVISION_INVALID', 'function_split_schema_downgrade', {
      predecessor_schema: previous.plan.schema, desired_schema: revision.desired_plan.schema,
    });
  }
  if (previous.plan.schema === 'lattice.todo_plan.v10' && revision.desired_plan.schema !== 'lattice.todo_plan.v10') {
    fail('REVISION_INVALID', 'purpose_schema_downgrade', {
      predecessor_schema: previous.plan.schema, desired_schema: revision.desired_plan.schema,
    });
  }
  rejectPurposeRemoved(previous.plan, revision.desired_plan, revision.task_migration);
  const oldIds = previous.plan.tasks.map(({ task_id }) => task_id);
  const migrationIds = revision.task_migration.map(({ from_task_id }) => from_task_id);
  if (canonicalizeTodoArtifact([...oldIds].sort()) !== canonicalizeTodoArtifact([...migrationIds].sort())) {
    fail('REVISION_INVALID', 'predecessor_task_migration_incomplete');
  }
  const states = new Map(previous.tasks.map((state) => [state.task_id, state]));
  return revision.task_migration.map((migration) => {
    const carriesState = ['carry', 'carry_reconciled_metadata', 'acquire_phase'].includes(migration.state_policy);
    if (!carriesState) return { ...migration, state: null };
    const state = states.get(migration.from_task_id);
    if (!state) fail('STORE_INCONSISTENT', 'predecessor_task_state_missing');
    // u03 A38/A39: every schema uses the u12 light-carry rule. Authored fields, edges, joins and
    // phase assignment may change at any state; only the id mapping and compile_binding bind
    // carried state (the claim 1-4 impact binding must not carry onto another compiled spec).
    const predecessorTask = previous.plan.tasks.find(({ task_id }) => task_id === migration.from_task_id);
    const desiredTask = revision.desired_plan.tasks.find(({ task_id }) => task_id === migration.to_task_id);
    if (!desiredTask || canonicalizeTodoArtifact(predecessorTask?.compile_binding ?? null)
      !== canonicalizeTodoArtifact(desiredTask.compile_binding ?? null)) {
      fail('REVISION_INVALID', 'carry_semantics_changed', { from_task_id: migration.from_task_id });
    }
    return { ...migration, state: {
      status: state.status, started_at: state.started_at, done_at: state.done_at,
      blocked_reason: state.blocked_reason, evidence: state.evidence, imported: state.imported,
      ...(typeof state.test_result === 'string' ? { test_result: state.test_result } : {}),
    } };
  });
}

/** ADR 0208: a carried task keeps a recorded purpose; only a task that never had one may stay `null` on v10. */
export function rejectPurposeRemoved(previousPlan, desiredPlan, migration) {
  if (desiredPlan.schema !== 'lattice.todo_plan.v10') return;
  const desired = new Map(desiredPlan.tasks.map((task) => [task.task_id, task]));
  for (const { from_task_id: fromId, to_task_id: toId } of migration) {
    if (toId === 'removed') continue;
    const before = previousPlan.tasks.find(({ task_id: id }) => id === fromId)?.purpose ?? null;
    if (before !== null && (desired.get(toId)?.purpose ?? null) === null) {
      fail('REVISION_INVALID', 'purpose_removed_on_revision', { from_task_id: fromId, to_task_id: toId });
    }
  }
}

export function phaseStateMigrationFor(previous, revision) {
  const predecessorPhases = isPhaseTodoPlanSchema(previous.plan.schema)
    ? previous.plan.phases : [];
  const sourceIds = revision.phase_migration
    .filter(({ from_phase_id }) => from_phase_id !== null).map(({ from_phase_id }) => from_phase_id);
  if (canonicalizeTodoArtifact([...sourceIds].sort())
    !== canonicalizeTodoArtifact(predecessorPhases.map(({ phase_id }) => phase_id).sort())) {
    fail('REVISION_INVALID', 'predecessor_phase_migration_incomplete');
  }
  const previousStates = new Map((previous.snapshot.phases ?? []).map((state) => [state.phase_id, state]));
  return revision.phase_migration
    .filter(({ to_phase_id }) => to_phase_id !== 'removed')
    .map((migration) => {
      if (migration.state_policy === 'reset') {
        return { phase_id: migration.to_phase_id, state_policy: 'reset', state: null };
      }
      const after = revision.desired_plan.phases.find(({ phase_id }) => phase_id === migration.to_phase_id);
      // u12/u03 A38: the revision chose carry vs reset; Store checks only the id mapping.
      if (!after) fail('REVISION_INVALID', 'phase_carry_semantics_changed', { from_phase_id: migration.from_phase_id });
      const state = previousStates.get(migration.from_phase_id);
      if (state === undefined) fail('STORE_INCONSISTENT', 'predecessor_phase_state_missing');
      return { phase_id: migration.to_phase_id, state_policy: 'carry', state: {
        status: state.status, review_event_digest: state.review_event_digest,
        decision_event_digest: state.decision_event_digest, decision_evidence: state.decision_evidence,
      } };
    }).sort((left, right) => left.phase_id.localeCompare(right.phase_id));
}

export function phaseRevisionResult(revision, genesis, recovered = false) {
  const result = {
    schema: 'lattice.phase_todo_revise_result.v1', project_id: revision.project_id,
    plan_key: revision.plan_key, predecessor_plan_digest: revision.predecessor.plan_digest,
    predecessor_journal_head_digest: revision.predecessor.journal_head_digest,
    plan_version: revision.desired_plan.plan_version, plan_digest: revision.desired_plan.plan_digest,
    topology_digest: revision.desired_plan.topology_digest, journal_head_digest: genesis.event_digest,
    revision_digest: revision.revision_digest, recovered, result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

function sourceCutoverCleanupBinding(revision, stagingRef) {
  return { schema: 'lattice.source_cutover_cleanup_binding.v1',
    revision_digest: revision.revision_digest, staging_ref: stagingRef,
    cleanup_state: 'cleanup_complete' };
}

function sourceCutoverArchiveRootList(revision, entries) {
  return { schema: 'lattice.source_cutover_archive_root_list.v1', roots: [{
    archive_ref: revision.source_cutover_batch.archive_ref,
    entry_digests: entries.map(({ entry_digest: digest }) => digest),
  }] };
}

export async function buildPhaseV3SourceReceipt(repoRoot, revision, transactionRef) {
  const stagingRef = `${transactionRef}/source-originals.md`;
  const entries = [];
  for (const [operationIndex, operation] of revision.source_cutover_batch.operations.entries()) {
    const publishedBytes = await sourceItemBytes(repoRoot, operation.source_ref);
    const archiveRef = todoCutoverArchiveSourceRef(revision.source_cutover_batch, operationIndex);
    const archivedBytes = await sourceItemBytes(repoRoot, archiveRef);
    const expectedPublishedBytes = phaseV3PublishedSourceBytes(operation, archivedBytes);
    const entry = { operation_index: operationIndex, task_id: operation.task_id,
      disposition: operation.disposition, source_ref: operation.source_ref,
      staging_ref: `${stagingRef}#L${operationIndex + 1}`, published_ref: operation.source_ref,
      archive_ref: archiveRef, replacement: operation.live_replacement,
      staged_source_bytes_digest: operation.source_digest,
      published_source_bytes_digest: sha256Bytes(publishedBytes),
      archived_source_bytes_digest: operation.source_digest, entry_digest: '' };
    if (entry.published_source_bytes_digest !== sha256Bytes(expectedPublishedBytes)
      || !matchesTodoSourceLineDigest(archivedBytes, operation.source_digest)) {
      fail('SOURCE_CUTOVER_RECOVERY_REQUIRED', 'source_receipt_bytes_mismatch');
    }
    entry.entry_digest = todoSelfDigest(entry, 'entry_digest');
    entries.push(entry);
  }
  const cleanupBinding = sourceCutoverCleanupBinding(revision, stagingRef);
  const receipt = { schema: 'lattice.source_cutover_receipt.v1', project_id: revision.project_id,
    plan_key: revision.plan_key, plan_version: revision.desired_plan.plan_version,
    revision_digest: revision.revision_digest,
    source_cutover_batch_digest: revision.source_cutover_batch.batch_digest, entries,
    archive_root_list_digest: digestTodoArtifact(sourceCutoverArchiveRootList(revision, entries)),
    published_state: 'source_and_archive_published',
    cleanup_binding_digest: digestTodoArtifact(cleanupBinding), receipt_digest: '' };
  receipt.receipt_digest = todoSelfDigest(receipt, 'receipt_digest');
  return receipt;
}

export function phaseV3PublishedSourceBytes(operation, archivedBytes) {
  return Buffer.from(`${operation.live_replacement}${archivedBytes.at(-1) === 0x0d ? '\r' : ''}`,
    'utf8');
}

function validSourceCutoverReceipt(value, revision) {
  if (!exactRecord(value, ['schema', 'project_id', 'plan_key', 'plan_version', 'revision_digest',
    'source_cutover_batch_digest', 'entries', 'archive_root_list_digest', 'published_state',
    'cleanup_binding_digest', 'receipt_digest'])
    || value.schema !== 'lattice.source_cutover_receipt.v1'
    || value.project_id !== revision.project_id || value.plan_key !== revision.plan_key
    || value.plan_version !== revision.desired_plan.plan_version
    || value.revision_digest !== revision.revision_digest
    || value.source_cutover_batch_digest !== revision.source_cutover_batch.batch_digest
    || value.published_state !== 'source_and_archive_published'
    || !Array.isArray(value.entries)
    || value.entries.length !== revision.source_cutover_batch.operations.length
    || value.receipt_digest !== todoSelfDigest(value, 'receipt_digest')) return false;
  for (const [index, entry] of value.entries.entries()) {
    const operation = revision.source_cutover_batch.operations[index];
    if (!exactRecord(entry, ['operation_index', 'task_id', 'disposition', 'source_ref',
      'staging_ref', 'published_ref', 'archive_ref', 'replacement',
      'staged_source_bytes_digest', 'published_source_bytes_digest',
      'archived_source_bytes_digest', 'entry_digest'])
      || entry.operation_index !== index || entry.task_id !== operation.task_id
      || entry.disposition !== operation.disposition || entry.source_ref !== operation.source_ref
      || entry.published_ref !== operation.source_ref
      || entry.archive_ref !== todoCutoverArchiveSourceRef(revision.source_cutover_batch, index)
      || entry.replacement !== operation.live_replacement
      || entry.staged_source_bytes_digest !== operation.source_digest
      || !isTodoDigest(entry.published_source_bytes_digest)
      || entry.archived_source_bytes_digest !== operation.source_digest
      || entry.entry_digest !== todoSelfDigest(entry, 'entry_digest')) return false;
  }
  const expectedRootDigest = digestTodoArtifact(sourceCutoverArchiveRootList(revision, value.entries));
  const stagingRef = value.entries[0].staging_ref.replace(/#L[1-9]\d*$/u, '');
  const expectedStagingRef = `${STORE_ROOT_REF}/transactions/phase-v3/${revision.plan_key}/${revision.desired_plan.plan_version}/source-originals.md`;
  return stagingRef === expectedStagingRef
    && value.entries.every((entry, index) => entry.staging_ref === `${stagingRef}#L${index + 1}`)
    && value.archive_root_list_digest === expectedRootDigest
    && value.cleanup_binding_digest
      === digestTodoArtifact(sourceCutoverCleanupBinding(revision, stagingRef));
}

export async function verifyPhaseV3SourceReceipt(repoRoot, revision, receipt) {
  if (!validSourceCutoverReceipt(receipt, revision)) return false;
  const stagingRef = receipt.entries[0].staging_ref.replace(/#L[1-9]\d*$/u, '');
  if (await exactFileOrNull(path.resolve(repoRoot, stagingRef)) !== null) return false;
  for (const [index, entry] of receipt.entries.entries()) {
    const source = parseTodoSourceRef(entry.published_ref);
    const archive = parseTodoSourceRef(entry.archive_ref);
    if (source === null || archive === null) return false;
    await safeRepoFile(repoRoot, source.path);
    await safeRepoFile(repoRoot, archive.path);
    const publishedBytes = await sourceItemBytes(repoRoot, entry.published_ref);
    const archivedBytes = await sourceItemBytes(repoRoot, entry.archive_ref);
    if (!matchesTodoSourceLineDigest(publishedBytes, entry.published_source_bytes_digest)
      || !matchesTodoSourceLineDigest(archivedBytes, entry.archived_source_bytes_digest)
      || !matchesTodoSourceLineDigest(phaseV3PublishedSourceBytes(
        revision.source_cutover_batch.operations[index], archivedBytes),
      entry.published_source_bytes_digest)) return false;
  }
  return true;
}

export function validPhaseRevisionCommitReceipt(value, revision, descriptor, genesis, sourceReceipt) {
  return exactRecord(value, ['schema', 'project_id', 'plan_key', 'plan_version', 'revision_digest',
    'committed_member_digest', 'active_plan_digest', 'journal_genesis_digest',
    'reconciliation_digest', 'source_cutover_receipt_digest', 'committed_at', 'receipt_digest'])
    && value.schema === 'lattice.phase_revision_commit_receipt.v1'
    && value.project_id === revision.project_id && value.plan_key === revision.plan_key
    && value.plan_version === revision.desired_plan.plan_version
    && value.revision_digest === revision.revision_digest
    && value.committed_member_digest === digestTodoArtifact(descriptor)
    && value.active_plan_digest === revision.desired_plan.plan_digest
    && value.journal_genesis_digest === genesis.event_digest
    && value.reconciliation_digest === revision.reconciliation.reconciliation_digest
    && value.source_cutover_receipt_digest === sourceReceipt.receipt_digest
    && isStrictTodoTimestamp(value.committed_at)
    && value.receipt_digest === todoSelfDigest(value, 'receipt_digest');
}

export function revisionResult(revision, genesis, { recovered = false } = {}) {
  const result = {
    schema: revision.schema === 'lattice.todo_revision.v2'
      ? 'lattice.todo_revise_result.v2' : 'lattice.todo_revise_result.v1',
    project_id: revision.project_id,
    plan_key: revision.plan_key, predecessor_plan_digest: revision.predecessor.plan_digest,
    predecessor_journal_head_digest: revision.predecessor.journal_head_digest,
    plan_version: revision.desired_plan.plan_version, plan_digest: revision.desired_plan.plan_digest,
    topology_digest: revision.desired_plan.topology_digest, journal_head_digest: genesis.event_digest,
    revision_digest: revision.revision_digest,
    reconciliation_digest: revision.reconciliation.reconciliation_digest,
    ...(revision.schema === 'lattice.todo_revision.v2' ? { source_cutover: {
      batch_id: revision.source_cutover_batch.batch_id,
      operation_count: revision.source_cutover_batch.operations.length,
      archive_ref: revision.source_cutover_batch.archive_ref,
      recovered,
    } } : {}),
    result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

export function parseRevisionMarker(bytes) {
  return parseCanonicalJsonLine(bytes, {
    code: 'REVISION_CONFLICT', reason: 'revision_marker_invalid',
    validate: (value) => exactRecord(value, ['schema', 'revision', 'genesis'])
      && value.schema === 'lattice.todo_revision_transaction.v1'
      && validateTodoRevision(value.revision) && validateTodoEvent(value.genesis),
  });
}

export function parsePhaseRevisionMarker(bytes) {
  return parseCanonicalJsonLine(bytes, {
    code: 'REVISION_CONFLICT', reason: 'phase_revision_marker_invalid',
    validate: (value) => exactRecord(value, ['schema', 'revision', 'genesis'])
      && value.schema === 'lattice.phase_todo_revision_transaction.v1'
      && validatePhaseTodoRevision(value.revision) && validateTodoEvent(value.genesis),
  });
}

export function parseRevisionSetMarker(bytes) {
  return parseCanonicalJsonLine(bytes, {
    code: 'REVISION_CONFLICT', reason: 'revision_set_marker_invalid',
    validate: (value) => exactRecord(value, [
      'schema', 'project_id', 'revision_set_digest', 'entries',
    ]) && ['lattice.todo_revision_set_transaction.v1',
      'lattice.todo_revision_set_transaction.v2'].includes(value.schema)
      && isTodoIdentifier(value.project_id) && isTodoDigest(value.revision_set_digest)
      && Array.isArray(value.entries) && value.entries.length > 0
      && value.entries.every((entry) => {
        const phase = ['lattice.phase_todo_revision.v1', 'lattice.phase_todo_revision.v2']
          .includes(entry?.revision?.schema);
        return exactRecord(entry, phase && value.schema.endsWith('.v2') ? [
          'revision', 'state_migration', 'phase_state_migration', 'genesis',
        ] : ['revision', 'state_migration', 'genesis'])
          && (phase ? validatePhaseTodoRevision(entry.revision) : validateTodoRevision(entry.revision))
          && Array.isArray(entry.state_migration)
          && (!phase || Array.isArray(entry.phase_state_migration))
          && validateTodoEvent(entry.genesis);
      }),
  });
}
