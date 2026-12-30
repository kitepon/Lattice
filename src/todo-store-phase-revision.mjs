// Store phase revision: phase V3 revision and phase revision under operation.
// Part of the Store split (Issue #350); src/todo-store.mjs re-exports the public surface.
import { fsyncDirectory } from './fs-dir-sync.mjs';
import { exactRecord, canonicalizeTodoArtifact, digestTodoArtifact, todoSelfDigest, validateTodoManifest } from './todo-contracts.mjs';
import { todoLegacyReconciliationDigest, validatePhaseTodoRevision } from './todo-revision.mjs';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { MANIFEST_REF, SOURCE_CUTOVER_BARRIER_REF, SOURCE_CUTOVER_RECOVERY_CAPABILITY, STORE_LOCK_HELD, STORE_ROOT_REF, TodoStoreError, atomicWrite, ensureSafeStoreDirectory, exactFileOrNull, fail, protocolStage, requireWriter } from './todo-store-base.mjs';
import { buildSourceCutoverImages, cleanupPhaseV3Staging, loadSourceCutoverStage, predecessorSourceInventory, publishRevisionArtifact, publishSourceCutover, rejectCompetingPhaseV3Transaction, stageSourceCutover, validatePhaseV3SourceInventoryDiff } from './todo-store-cutover.mjs';
import { structuralEvidenceVerifier, structuralImportSourceVerifier, verifyPlanNarrativeAnchors } from './todo-store-evidence.mjs';
import { validateMergedGraph } from './todo-store-graph.mjs';
import { boundPlanBackchain, buildPhaseRevisionGenesis } from './todo-store-import.mjs';
import { canonicalLine, decodeUtf8, readArtifact } from './todo-store-journal.mjs';
import { publishTodoOperation, withTodoOperation } from './todo-store-operation.mjs';
import { readTodoStoreLocked } from './todo-store-read.mjs';
import { replay } from './todo-store-replay.mjs';
import { buildPhaseV3SourceReceipt, parsePhaseRevisionMarker, phaseRevisionResult, phaseStateMigrationFor, sourceItemBytes, stateMigrationFor, validPhaseRevisionCommitReceipt, verifyPhaseV3SourceReceipt, verifyRevisionSources } from './todo-store-sources.mjs';
import { carriedPlanScopedChain, snapshotFor, withLock, writeCarriedPlanScopedChain } from './todo-store-write.mjs';

async function applyPhaseTodoRevisionV3(options, revision, repoRoot) {
  return withLock(repoRoot, async () => {
    const barrierAbsolute = path.resolve(repoRoot, SOURCE_CUTOVER_BARRIER_REF);
    const barrierBytes = await exactFileOrNull(barrierAbsolute);
    let recovering = false;
    if (barrierBytes !== null) {
      let barrier;
      try { barrier = JSON.parse(decodeUtf8(barrierBytes,
        'SOURCE_CUTOVER_RECOVERY_REQUIRED', 'barrier_invalid')); }
      catch (error) {
        if (error instanceof TodoStoreError) throw error;
        fail('SOURCE_CUTOVER_RECOVERY_REQUIRED', 'barrier_invalid');
      }
      if (barrier?.schema !== 'lattice.todo_source_cutover_barrier.v1'
        || barrier.revision_digest !== revision.revision_digest) {
        fail('SOURCE_CUTOVER_RECOVERY_REQUIRED', 'source_cutover_recovery_required');
      }
      recovering = true;
    }
    const store = await readTodoStoreLocked({ repoRoot, forWrite: true, now: options.now,
      bypassCachePlanKeys: [revision.plan_key],
      ...(recovering ? { allowSourceCutoverRevisionDigest: revision.revision_digest,
        sourceCutoverRecoveryCapability: SOURCE_CUTOVER_RECOVERY_CAPABILITY } : {}) });
    const previous = store.members.find(({ descriptor }) => descriptor.plan_key === revision.plan_key);
    if (!previous || revision.project_id !== store.project_id) fail('STORE_INCONSISTENT', 'plan_not_active');
    const base = `${STORE_ROOT_REF}/plans/${revision.plan_key}/${revision.desired_plan.plan_version}`;
    const revisionRef = `${base}/revision.json`; const planRef = `${base}/plan.json`;
    const journalRef = `${base}/journal/active.jsonl`; const snapshotRef = `${base}/snapshot.json`;
    const sourceReceiptRef = `${base}/source-cutover-receipt.json`;
    const commitReceiptRef = `${base}/phase-revision-commit-receipt.json`;
    const transactionRef = `${STORE_ROOT_REF}/transactions/phase-v3/${revision.plan_key}/${revision.desired_plan.plan_version}`;
    const transaction = path.resolve(repoRoot, transactionRef);
    const activeGenesis = previous.journal.events[0];
    if (previous.plan.plan_digest === revision.desired_plan.plan_digest
      && activeGenesis.schema === 'lattice.todo_event.v4'
      && activeGenesis.revision_digest === revision.revision_digest) {
      const sourceReceiptBytes = await exactFileOrNull(path.resolve(repoRoot, sourceReceiptRef));
      const commitReceiptBytes = await exactFileOrNull(path.resolve(repoRoot, commitReceiptRef));
      if (sourceReceiptBytes === null || commitReceiptBytes === null
        || previous.descriptor.active_revision_digest !== revision.revision_digest) {
        fail('STORE_INCONSISTENT', 'phase_revision_receipt_missing');
      }
      const sourceReceipt = JSON.parse(decodeUtf8(sourceReceiptBytes,
        'STORE_INCONSISTENT', 'phase_revision_receipt_invalid'));
      const commitReceipt = JSON.parse(decodeUtf8(commitReceiptBytes,
        'STORE_INCONSISTENT', 'phase_revision_receipt_invalid'));
      if (!sourceReceiptBytes.equals(canonicalLine(sourceReceipt))
        || !commitReceiptBytes.equals(canonicalLine(commitReceipt))
        || !await verifyPhaseV3SourceReceipt(repoRoot, revision, sourceReceipt)
        || !validPhaseRevisionCommitReceipt(commitReceipt, revision, previous.descriptor,
          activeGenesis, sourceReceipt)) fail('STORE_INCONSISTENT', 'phase_revision_receipt_invalid');
      await rm(barrierAbsolute, { force: true });
      await rm(transaction, { recursive: true, force: true });
      return commitReceipt;
    }
    if (previous.plan.plan_digest !== revision.predecessor.plan_digest
      || previous.plan.plan_version !== revision.predecessor.plan_version
      || previous.journal.events.at(-1).event_digest !== revision.predecessor.journal_head_digest) {
      fail('STORE_WRITE_CONFLICT', 'stale_predecessor');
    }
    const predecessorGenesis = previous.journal.events[0];
    const predecessorReconciliationDigest = predecessorGenesis.schema === 'lattice.todo_event.v2'
      ? predecessorGenesis.reconciliation_digest
      : previous.revision?.reconciliation?.reconciliation_digest
        ?? todoLegacyReconciliationDigest({ planDigest: previous.plan.plan_digest,
          journalHeadDigest: previous.journal.events.at(-1).event_digest });
    if (revision.reconciliation.predecessor_reconciliation_digest
      !== predecessorReconciliationDigest) fail('STORE_WRITE_CONFLICT', 'stale_predecessor');
    const previousInventory = await predecessorSourceInventory(repoRoot, previous);
    await verifyRevisionSources(repoRoot, previousInventory);
    validatePhaseV3SourceInventoryDiff(previousInventory, revision);
    await rejectCompetingPhaseV3Transaction(repoRoot, revision);
    verifyPlanNarrativeAnchors(repoRoot, revision.desired_plan, previous.plan);
    const stateMigration = stateMigrationFor(previous, revision);
    const phaseStateMigration = phaseStateMigrationFor(previous, revision);
    const carriedChain = carriedPlanScopedChain(store, previous, revision.desired_plan, journalRef, stateMigration);
    validateMergedGraph(store.members.map((member) => member === previous
      ? { ...member, plan: revision.desired_plan, plan_scoped: carriedChain } : member));
    const candidateGenesis = buildPhaseRevisionGenesis(revision.desired_plan, {
      previous_digest: revision.predecessor.journal_head_digest, actor: options.actor,
      recorded_at: options.recordedAt, provenance: options.provenance ?? null,
      revision_digest: revision.revision_digest, state_migration: stateMigration,
      phase_state_migration: phaseStateMigration,
    });
    await ensureSafeStoreDirectory(repoRoot, transaction);
    for (const ref of [revisionRef, planRef, journalRef, snapshotRef,
      sourceReceiptRef, commitReceiptRef]) {
      await ensureSafeStoreDirectory(repoRoot, path.dirname(path.resolve(repoRoot, ref)));
    }
    const markerAbsolute = path.join(transaction, 'marker.json');
    const markerBytes = await exactFileOrNull(markerAbsolute);
    let genesis = candidateGenesis;
    if (markerBytes === null) {
      await atomicWrite(markerAbsolute, canonicalLine({
        schema: 'lattice.phase_todo_revision_transaction.v1', revision, genesis,
      }));
    } else {
      const marker = parsePhaseRevisionMarker(markerBytes);
      if (canonicalizeTodoArtifact(marker.revision) !== canonicalizeTodoArtifact(revision)
        || canonicalizeTodoArtifact(marker.genesis.state_migration)
          !== canonicalizeTodoArtifact(stateMigration)
        || canonicalizeTodoArtifact(marker.genesis.phase_state_migration)
          !== canonicalizeTodoArtifact(phaseStateMigration)) {
        fail('REVISION_CONFLICT', 'revision_bytes_conflict');
      }
      genesis = marker.genesis;
    }
    await protocolStage(options, 'phase_v3_marker_durable');
    const tasks = replay(revision.desired_plan, [genesis], {
      now: options.now ? new Date(options.now) : new Date(),
      verifyEvidence: structuralEvidenceVerifier(store.manifest),
      verifyImportSource: structuralImportSourceVerifier,
    });
    const snapshot = snapshotFor(revision.desired_plan, [genesis], tasks);
    for (const [stage, ref, bytes] of [
      ['phase_v3_revision_durable', revisionRef, canonicalLine(revision)],
      ['phase_v3_plan_durable', planRef, canonicalLine(revision.desired_plan)],
      ['phase_v3_genesis_durable', journalRef, canonicalLine(genesis)],
      ['phase_v3_snapshot_durable', snapshotRef, canonicalLine(snapshot)],
    ]) {
      await publishRevisionArtifact(path.join(transaction, path.basename(ref)),
        path.resolve(repoRoot, ref), bytes);
      await protocolStage(options, stage);
    }
    let sourceReceiptBytes = await exactFileOrNull(path.resolve(repoRoot, sourceReceiptRef));
    let sourceReceipt;
    if (sourceReceiptBytes === null) {
      let staged;
      if (recovering) {
        try { staged = await loadSourceCutoverStage(repoRoot, transaction, revision); }
        catch (error) {
          if (!(error instanceof TodoStoreError)
            || error.code !== 'SOURCE_CUTOVER_RECOVERY_REQUIRED'
            || error.detail?.reason !== 'source_cutover_stage_missing') throw error;
          staged = { descriptor: { files: [] }, files: [] };
        }
      } else {
        const images = await buildSourceCutoverImages(repoRoot, revision);
        const originals = await Promise.all(revision.source_cutover_batch.operations
          .map((operation) => sourceItemBytes(repoRoot, operation.source_ref)));
        await atomicWrite(path.join(transaction, 'source-originals.md'),
          Buffer.concat(originals.flatMap((bytes) => [bytes, Buffer.from('\n')])));
        await stageSourceCutover(transaction, revision, images);
        staged = await loadSourceCutoverStage(repoRoot, transaction, revision);
        await atomicWrite(barrierAbsolute, canonicalLine({
          schema: 'lattice.todo_source_cutover_barrier.v1', revision_digest: revision.revision_digest,
        }));
        await protocolStage(options, 'phase_v3_cutover_barrier_durable');
      }
      if (staged.descriptor.files.length > 0) await publishSourceCutover(repoRoot, staged);
      await protocolStage(options, 'phase_v3_source_published');
      try {
        await verifyRevisionSources(repoRoot, revision.source_inventory);
        sourceReceipt = await buildPhaseV3SourceReceipt(repoRoot, revision, transactionRef);
      } catch (error) {
        if (!(error instanceof TodoStoreError)) throw error;
        fail('SOURCE_CUTOVER_RECOVERY_REQUIRED', 'source_cutover_postimage_invalid');
      }
      await cleanupPhaseV3Staging(transaction, staged);
      await protocolStage(options, 'phase_v3_source_cleanup');
      await publishRevisionArtifact(path.join(transaction, 'source-cutover-receipt.json'),
        path.resolve(repoRoot, sourceReceiptRef), canonicalLine(sourceReceipt));
      await protocolStage(options, 'phase_v3_source_receipt_durable');
    } else {
      sourceReceipt = JSON.parse(decodeUtf8(sourceReceiptBytes,
        'SOURCE_CUTOVER_RECOVERY_REQUIRED', 'source_receipt_invalid'));
      if (!sourceReceiptBytes.equals(canonicalLine(sourceReceipt))
        || !await verifyPhaseV3SourceReceipt(repoRoot, revision, sourceReceipt)) {
        fail('SOURCE_CUTOVER_RECOVERY_REQUIRED', 'source_receipt_invalid');
      }
    }
    const currentManifest = await readArtifact(repoRoot, MANIFEST_REF, {
      code: 'STORE_INCONSISTENT', validate: validateTodoManifest,
    });
    if (currentManifest.manifest_digest !== store.manifest.manifest_digest) {
      fail('STORE_WRITE_CONFLICT', 'manifest_digest_changed');
    }
    const members = currentManifest.members.map((member) => ({ ...member,
      active_revision_digest: member.plan_key === revision.plan_key ? revision.revision_digest
        : store.members.find(({ descriptor }) => descriptor.plan_key === member.plan_key)
          ?.revision?.revision_digest ?? store.members.find(({ descriptor }) => (
          descriptor.plan_key === member.plan_key))?.plan.plan_digest }));
    const descriptor = members.find(({ plan_key: key }) => key === revision.plan_key);
    Object.assign(descriptor, { active_plan_version: revision.desired_plan.plan_version,
      plan_ref: planRef, journal_ref: journalRef, snapshot_ref: snapshotRef,
      topology_digest: revision.desired_plan.topology_digest,
      journal_head_digest: genesis.event_digest, active_revision_digest: revision.revision_digest });
    const commitReceipt = { schema: 'lattice.phase_revision_commit_receipt.v1',
      project_id: revision.project_id, plan_key: revision.plan_key,
      plan_version: revision.desired_plan.plan_version, revision_digest: revision.revision_digest,
      committed_member_digest: digestTodoArtifact(descriptor),
      active_plan_digest: revision.desired_plan.plan_digest,
      journal_genesis_digest: genesis.event_digest,
      reconciliation_digest: revision.reconciliation.reconciliation_digest,
      source_cutover_receipt_digest: sourceReceipt.receipt_digest,
      committed_at: genesis.recorded_at, receipt_digest: '' };
    commitReceipt.receipt_digest = todoSelfDigest(commitReceipt, 'receipt_digest');
    await publishRevisionArtifact(path.join(transaction, 'phase-revision-commit-receipt.json'),
      path.resolve(repoRoot, commitReceiptRef), canonicalLine(commitReceipt));
    await protocolStage(options, 'phase_v3_commit_receipt_durable');
    await writeCarriedPlanScopedChain(repoRoot, carriedChain);
    const nextManifest = { schema: 'lattice.todo_manifest.v2', project_id: currentManifest.project_id,
      repositories: currentManifest.repositories, members, manifest_digest: '' };
    nextManifest.manifest_digest = todoSelfDigest(nextManifest, 'manifest_digest');
    if (!validateTodoManifest(nextManifest)) fail('REVISION_INVALID', 'manifest_v2_invalid');
    await publishTodoOperation(options, path.resolve(repoRoot, MANIFEST_REF), canonicalLine(nextManifest),
      'plan', [{ ...revision.desired_plan, revision_digest: revision.revision_digest }]);
    await protocolStage(options, 'phase_v3_manifest_activated');
    await rm(barrierAbsolute, { force: true });
    await fsyncDirectory(path.dirname(barrierAbsolute));
    await rm(transaction, { recursive: true, force: true });
    return commitReceipt;
  }, { lockCapability: options[STORE_LOCK_HELD],
    repairAfter: { actor: options.actor, recordedAt: options.recordedAt,
      onRepairs: options.onCrossPlanRepairs } });
}

/** Native successor transaction for first-class Phase plans; no Markdown source inventory is involved. */
export async function applyPhaseTodoRevision(options = {}) {
  return withTodoOperation(options, applyPhaseTodoRevisionUnderOperation);
}

async function applyPhaseTodoRevisionUnderOperation(options) {
  requireWriter(options.writer, 'g5-authoring');
  const repoRoot = path.resolve(options.repoRoot ?? process.cwd());
  const revision = options.revision;
  if (!validatePhaseTodoRevision(revision)) fail('REVISION_INVALID', 'phase_revision_schema_or_digest_invalid');
  const addedDiagramMarks = options.addedDiagramMarks ?? [];
  if (revision.schema === 'lattice.phase_todo_revision.v3') {
    if (addedDiagramMarks.length > 0) fail('REVISION_INVALID', 'added_diagram_marks_unsupported');
    return applyPhaseTodoRevisionV3(options, revision, repoRoot);
  }
  return withLock(repoRoot, async () => {
    const store = await readTodoStoreLocked({ repoRoot, forWrite: true, now: options.now,
      bypassCachePlanKeys: [revision.plan_key] });
    const previous = store.members.find(({ descriptor }) => descriptor.plan_key === revision.plan_key);
    if (!previous || revision.project_id !== store.project_id) fail('STORE_INCONSISTENT', 'plan_not_active');
    const transaction = path.join(repoRoot, STORE_ROOT_REF, 'transactions', 'phase-revisions',
      revision.plan_key, revision.desired_plan.plan_version);
    const markerAbsolute = path.join(transaction, 'marker.json');
    const activeGenesis = previous.journal.events[0];
    if (previous.plan.plan_digest === revision.desired_plan.plan_digest
      && activeGenesis.schema === 'lattice.todo_event.v4'
      && activeGenesis.revision_digest === revision.revision_digest) {
      await rm(transaction, { recursive: true, force: true });
      return phaseRevisionResult(revision, activeGenesis, true);
    }
    if (previous.plan.plan_digest !== revision.predecessor.plan_digest
      || previous.plan.plan_version !== revision.predecessor.plan_version
      || previous.journal.events.at(-1).event_digest !== revision.predecessor.journal_head_digest) {
      fail('STORE_WRITE_CONFLICT', 'stale_predecessor');
    }
    verifyPlanNarrativeAnchors(repoRoot, revision.desired_plan, previous.plan);
    const stateMigration = stateMigrationFor(previous, revision);
    const phaseStateMigration = phaseStateMigrationFor(previous, revision);
    const base = `${STORE_ROOT_REF}/plans/${revision.plan_key}/${revision.desired_plan.plan_version}`;
    const revisionRef = `${base}/revision.json`; const planRef = `${base}/plan.json`;
    const journalRef = `${base}/journal/active.jsonl`; const snapshotRef = `${base}/snapshot.json`;
    // todo diagrams: a mark rides only on a task this revision adds, so it appears with the same manifest switch.
    const kept = new Set([...previous.plan.tasks.map(({ task_id: id }) => id),
      ...stateMigration.map(({ to_task_id: id }) => id)]);
    const added = new Set(revision.desired_plan.tasks.map(({ task_id: id }) => id).filter((id) => !kept.has(id)));
    if (!addedDiagramMarks.every((mark) => exactRecord(mark, ['task_id', 'reason']) && added.delete(mark.task_id))) {
      fail('REVISION_INVALID', 'added_diagram_marks_invalid');
    }
    const carriedChain = carriedPlanScopedChain(store, previous, revision.desired_plan, journalRef, stateMigration,
      { marks: addedDiagramMarks, actor: options.actor, recorded_at: options.recordedAt, provenance: options.provenance ?? null });
    const prospective = store.members.map((member) => member === previous
      ? { ...member, plan: revision.desired_plan, plan_scoped: carriedChain } : member);
    validateMergedGraph(prospective);
    const candidateGenesis = buildPhaseRevisionGenesis(revision.desired_plan, {
      previous_digest: revision.predecessor.journal_head_digest,
      actor: options.actor, recorded_at: options.recordedAt, provenance: options.provenance ?? null,
      revision_digest: revision.revision_digest, state_migration: stateMigration,
      phase_state_migration: phaseStateMigration,
    });
    await ensureSafeStoreDirectory(repoRoot, transaction);
    const markerBytes = await exactFileOrNull(markerAbsolute);
    let genesis = candidateGenesis;
    if (markerBytes !== null) {
      const marker = parsePhaseRevisionMarker(markerBytes);
      if (canonicalizeTodoArtifact(marker.revision) !== canonicalizeTodoArtifact(revision)
        || canonicalizeTodoArtifact(marker.genesis.state_migration)
          !== canonicalizeTodoArtifact(stateMigration)
        || canonicalizeTodoArtifact(marker.genesis.phase_state_migration)
          !== canonicalizeTodoArtifact(phaseStateMigration)) {
        fail('REVISION_CONFLICT', 'revision_bytes_conflict');
      }
      genesis = marker.genesis;
    } else {
      await atomicWrite(markerAbsolute, canonicalLine({
        schema: 'lattice.phase_todo_revision_transaction.v1', revision, genesis,
      }));
    }
    await protocolStage(options, 'phase_revision_marker_durable');
    const tasks = replay(revision.desired_plan, [genesis], {
      now: options.now ? new Date(options.now) : new Date(),
      verifyEvidence: structuralEvidenceVerifier(store.manifest),
      verifyImportSource: structuralImportSourceVerifier,
    });
    const snapshot = snapshotFor(revision.desired_plan, [genesis], tasks);
    const artifacts = [
      ['phase_revision_input_durable', revisionRef, canonicalLine(revision)],
      ['phase_revision_plan_durable', planRef, canonicalLine(revision.desired_plan)],
      ['phase_revision_genesis_durable', journalRef, canonicalLine(genesis)],
      ['phase_revision_snapshot_durable', snapshotRef, canonicalLine(snapshot)],
      ...(revision.schema === 'lattice.phase_todo_revision.v4'
        ? [['phase_revision_backchain_durable', `${base}/backchain.json`,
          canonicalLine(boundPlanBackchain(revision.desired_plan, revision.backchain))]] : []),
    ];
    for (const [stage, ref, bytes] of artifacts) {
      const absolute = path.resolve(repoRoot, ref);
      const existing = await exactFileOrNull(absolute);
      if (existing === null) await atomicWrite(absolute, bytes);
      else if (!existing.equals(bytes)) fail('REVISION_CONFLICT', 'revision_bytes_conflict');
      await protocolStage(options, stage);
    }
    await writeCarriedPlanScopedChain(repoRoot, carriedChain);
    const currentManifest = await readArtifact(repoRoot, MANIFEST_REF, {
      code: 'STORE_INCONSISTENT', validate: validateTodoManifest,
    });
    if (currentManifest.manifest_digest !== store.manifest.manifest_digest) {
      fail('STORE_WRITE_CONFLICT', 'manifest_digest_changed');
    }
    const descriptor = currentManifest.members.find(({ plan_key }) => plan_key === revision.plan_key);
    Object.assign(descriptor, { active_plan_version: revision.desired_plan.plan_version,
      plan_ref: planRef, journal_ref: journalRef, snapshot_ref: snapshotRef,
      topology_digest: revision.desired_plan.topology_digest, journal_head_digest: genesis.event_digest,
      // manifest v2はactive_revision_digestがgenesisのrevision_digestと一致することを読み取り時に
      // 要求する。v3昇格後のstoreでここを据え置くと、書込みは成功したように見えるのに以後の
      // readがmanifest_revision_binding_mismatchで落ちる。v1 memberはこのkeyを持てない。
      ...(currentManifest.schema === 'lattice.todo_manifest.v2'
        ? { active_revision_digest: revision.revision_digest } : {}) });
    currentManifest.manifest_digest = todoSelfDigest(currentManifest, 'manifest_digest');
    await publishTodoOperation(options, path.resolve(repoRoot, MANIFEST_REF), canonicalLine(currentManifest),
      'plan', [{ ...revision.desired_plan, revision_digest: revision.revision_digest }]);
    await protocolStage(options, 'phase_revision_manifest_activated');
    await rm(transaction, { recursive: true, force: true });
    return phaseRevisionResult(revision, genesis, false);
  }, { lockCapability: options[STORE_LOCK_HELD],
    repairAfter: { actor: options.actor, recordedAt: options.recordedAt,
      onRepairs: options.onCrossPlanRepairs } });
}
