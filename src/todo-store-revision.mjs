// Store revision: plan revision, revision sets and successor plans.
// Part of the Store split (Issue #350); src/todo-store.mjs re-exports the public surface.
import { fsyncDirectory } from './fs-dir-sync.mjs';
import { canonicalizeTodoArtifact, digestTodoArtifact, todoSelfDigest, validateTodoManifest } from './todo-contracts.mjs';
import { todoLegacyReconciliationDigest, validatePhaseTodoRevision, validateTodoRevision, validateTodoRevisionSet } from './todo-revision.mjs';
import { lstat, rm } from 'node:fs/promises';
import path from 'node:path';
import { MANIFEST_REF, SOURCE_CUTOVER_BARRIER_REF, SOURCE_CUTOVER_RECOVERY_CAPABILITY, STORE_LOCK_HELD, STORE_ROOT_REF, TodoStoreError, atomicWrite, ensureSafeStoreDirectory, exactFileOrNull, fail, protocolStage, requireWriter } from './todo-store-base.mjs';
import { buildSourceCutoverImages, loadSourceCutoverStage, publishRevisionArtifact, publishSourceCutover, rejectCompetingRevisionTransaction, rollbackSourceCutover, stageSourceCutover } from './todo-store-cutover.mjs';
import { structuralEvidenceVerifier, structuralImportSourceVerifier, verifyPlanNarrativeAnchors } from './todo-store-evidence.mjs';
import { validateMergedGraph } from './todo-store-graph.mjs';
import { buildPhaseRevisionGenesis, buildPlanGenesis, buildRevisionGenesis, buildTodoPlan } from './todo-store-import.mjs';
import { canonicalLine, decodeUtf8, readArtifact } from './todo-store-journal.mjs';
import { publishTodoOperation, withTodoOperation } from './todo-store-operation.mjs';
import { readTodoStoreLocked } from './todo-store-read.mjs';
import { replay } from './todo-store-replay.mjs';
import { parseRevisionMarker, parseRevisionSetMarker, phaseStateMigrationFor, rejectPurposeRemoved, revisionResult, stateMigrationFor, verifyRevisionSources } from './todo-store-sources.mjs';
import { carriedPlanScopedChain, snapshotFor, withLock, writeCarriedPlanScopedChain } from './todo-store-write.mjs';

/** G5 revision transaction: exact successor, state migration, and manifest-CAS activation. */
export async function applyTodoRevision(options = {}) {
  return withTodoOperation(options, applyTodoRevisionUnderOperation);
}

async function applyTodoRevisionUnderOperation(options) {
  requireWriter(options.writer, 'g5-authoring');
  const repoRoot = path.resolve(options.repoRoot ?? process.cwd());
  const revision = options.revision;
  if (!validateTodoRevision(revision)) fail('REVISION_INVALID', 'revision_schema_or_digest_invalid');
  return withLock(repoRoot, async () => {
    const barrierAbsolute = path.resolve(repoRoot, SOURCE_CUTOVER_BARRIER_REF);
    const barrierBytes = await exactFileOrNull(barrierAbsolute);
    let recovering = false;
    if (barrierBytes !== null) {
      let barrier;
      try { barrier = JSON.parse(decodeUtf8(barrierBytes, 'SOURCE_CUTOVER_RECOVERY_REQUIRED', 'barrier_invalid')); }
      catch (error) {
        if (error instanceof TodoStoreError) throw error;
        fail('SOURCE_CUTOVER_RECOVERY_REQUIRED', 'barrier_invalid');
      }
      if (revision.schema !== 'lattice.todo_revision.v2'
        || barrier?.schema !== 'lattice.todo_source_cutover_barrier.v1'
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
    const activeGenesis = previous.journal.events[0];
    if (previous.plan.plan_digest === revision.desired_plan.plan_digest
      && activeGenesis.schema === 'lattice.todo_event.v2'
      && activeGenesis.revision_digest === revision.revision_digest) {
      const transaction = path.join(repoRoot, STORE_ROOT_REF, 'transactions', 'revisions',
        revision.plan_key, revision.desired_plan.plan_version);
      if (revision.schema === 'lattice.todo_revision.v2' && recovering) {
        const staged = await loadSourceCutoverStage(repoRoot, transaction, revision);
        await publishSourceCutover(repoRoot, staged);
        await rm(barrierAbsolute, { force: true });
        await fsyncDirectory(path.dirname(barrierAbsolute));
      }
      await rm(transaction, { recursive: true, force: true });
      return revisionResult(revision, activeGenesis, { recovered: recovering });
    }
    if (activeGenesis.schema === 'lattice.todo_event.v2'
      && activeGenesis.payload.predecessor_plan_digest === revision.predecessor.plan_digest
      && activeGenesis.previous_digest === revision.predecessor.journal_head_digest) {
      fail('REVISION_CONFLICT', 'revision_bytes_conflict');
    }
    if (previous.plan.plan_digest !== revision.predecessor.plan_digest
      || previous.plan.plan_version !== revision.predecessor.plan_version
      || previous.journal.events.at(-1).event_digest !== revision.predecessor.journal_head_digest) {
      fail('STORE_WRITE_CONFLICT', 'stale_predecessor');
    }
    const predecessorReconciliationDigest = activeGenesis.schema === 'lattice.todo_event.v2'
      ? activeGenesis.reconciliation_digest
      : todoLegacyReconciliationDigest({
        planDigest: previous.plan.plan_digest,
        journalHeadDigest: previous.journal.events.at(-1).event_digest,
      });
    if (revision.reconciliation.predecessor_reconciliation_digest
      !== predecessorReconciliationDigest) fail('STORE_WRITE_CONFLICT', 'stale_predecessor');

    await rejectCompetingRevisionTransaction(repoRoot, revision);
    const cutoverImages = revision.schema === 'lattice.todo_revision.v2' && !recovering
      ? await buildSourceCutoverImages(repoRoot, revision) : null;
    if (revision.schema === 'lattice.todo_revision.v1') {
      await verifyRevisionSources(repoRoot, revision.source_inventory);
    }
    verifyPlanNarrativeAnchors(repoRoot, revision.desired_plan, previous.plan);
    const stateMigration = stateMigrationFor(previous, revision);
    const carriedChain = carriedPlanScopedChain(store, previous, revision.desired_plan,
      `${STORE_ROOT_REF}/plans/${revision.plan_key}/${revision.desired_plan.plan_version}/journal/active.jsonl`,
      stateMigration);
    const prospective = store.members.map((member) => member === previous
      ? { ...member, plan: revision.desired_plan, plan_scoped: carriedChain } : member);
    validateMergedGraph(prospective);

    const candidateGenesis = buildRevisionGenesis(revision.desired_plan, {
      previous_digest: revision.predecessor.journal_head_digest,
      actor: options.actor, recorded_at: options.recordedAt,
      provenance: options.provenance ?? null, state_migration: stateMigration,
      revision_digest: revision.revision_digest,
      reconciliation_digest: revision.reconciliation.reconciliation_digest,
    });
    const base = `${STORE_ROOT_REF}/plans/${revision.plan_key}/${revision.desired_plan.plan_version}`;
    const revisionRef = `${base}/revision.json`;
    const planRef = `${base}/plan.json`;
    const journalRef = `${base}/journal/active.jsonl`;
    const snapshotRef = `${base}/snapshot.json`;
    const transactionRef = `${STORE_ROOT_REF}/transactions/revisions/${revision.plan_key}/${revision.desired_plan.plan_version}`;
    const transaction = path.resolve(repoRoot, transactionRef);
    const markerAbsolute = path.join(transaction, 'marker.json');
    await ensureSafeStoreDirectory(repoRoot, transaction);
    await ensureSafeStoreDirectory(repoRoot, path.dirname(path.resolve(repoRoot, planRef)));
    const markerBytes = await exactFileOrNull(markerAbsolute);
    let genesis = candidateGenesis;
    if (markerBytes !== null) {
      const marker = parseRevisionMarker(markerBytes);
      if (canonicalizeTodoArtifact(marker.revision) !== canonicalizeTodoArtifact(revision)
        || canonicalizeTodoArtifact(marker.genesis.state_migration)
          !== canonicalizeTodoArtifact(stateMigration)) {
        fail('REVISION_CONFLICT', 'revision_bytes_conflict');
      }
      genesis = marker.genesis;
    } else {
      await atomicWrite(markerAbsolute, canonicalLine({
        schema: 'lattice.todo_revision_transaction.v1', revision, genesis,
      }));
    }
    await protocolStage(options, 'revision_marker_durable');

    const verifyEvidence = structuralEvidenceVerifier(store.manifest);
    const verifyImportSource = structuralImportSourceVerifier;
    const tasks = replay(revision.desired_plan, [genesis], {
      now: options.now ? new Date(options.now) : new Date(), verifyEvidence, verifyImportSource,
    });
    const snapshot = snapshotFor(revision.desired_plan, [genesis], tasks);
    const planBytes = canonicalLine(revision.desired_plan);
    const journalBytes = canonicalLine(genesis);
    const snapshotBytes = canonicalLine(snapshot);
    await publishRevisionArtifact(path.join(transaction, 'revision.json'),
      path.resolve(repoRoot, revisionRef), canonicalLine(revision));
    await protocolStage(options, 'revision_input_durable');
    await publishRevisionArtifact(path.join(transaction, 'plan.json'), path.resolve(repoRoot, planRef), planBytes);
    await protocolStage(options, 'revision_plan_durable');
    await publishRevisionArtifact(path.join(transaction, 'active.jsonl'), path.resolve(repoRoot, journalRef), journalBytes);
    await protocolStage(options, 'revision_genesis_durable');
    await publishRevisionArtifact(path.join(transaction, 'snapshot.json'), path.resolve(repoRoot, snapshotRef), snapshotBytes);
    await protocolStage(options, 'revision_snapshot_durable');

    let stagedCutover = null;
    if (revision.schema === 'lattice.todo_revision.v2') {
      if (recovering) stagedCutover = await loadSourceCutoverStage(repoRoot, transaction, revision);
      else {
        const descriptor = await stageSourceCutover(transaction, revision, cutoverImages);
        stagedCutover = await loadSourceCutoverStage(repoRoot, transaction, revision);
        if (descriptor.revision_digest !== revision.revision_digest) {
          fail('REVISION_CONFLICT', 'source_cutover_stage_invalid');
        }
        await protocolStage(options, 'source_cutover_staged');
        await atomicWrite(barrierAbsolute, canonicalLine({
          schema: 'lattice.todo_source_cutover_barrier.v1',
          revision_digest: revision.revision_digest,
        }));
        await protocolStage(options, 'source_cutover_barrier_durable');
      }
      await publishSourceCutover(repoRoot, stagedCutover);
      await protocolStage(options, 'source_cutover_published');
    }

    try {
      await writeCarriedPlanScopedChain(repoRoot, carriedChain);
      const currentManifest = await readArtifact(repoRoot, MANIFEST_REF, {
        code: 'STORE_INCONSISTENT', validate: validateTodoManifest,
      });
      if (currentManifest.manifest_digest !== store.manifest.manifest_digest) {
        fail('STORE_WRITE_CONFLICT', 'manifest_digest_changed');
      }
      const descriptor = currentManifest.members.find(({ plan_key }) => plan_key === revision.plan_key);
      if (!descriptor || descriptor.active_plan_version !== revision.predecessor.plan_version
        || descriptor.journal_head_digest !== revision.predecessor.journal_head_digest) {
        fail('STORE_WRITE_CONFLICT', 'stale_predecessor');
      }
      Object.assign(descriptor, {
        active_plan_version: revision.desired_plan.plan_version, plan_ref: planRef,
        journal_ref: journalRef, snapshot_ref: snapshotRef,
        topology_digest: revision.desired_plan.topology_digest,
        journal_head_digest: genesis.event_digest,
        ...(currentManifest.schema === 'lattice.todo_manifest.v2'
          ? { active_revision_digest: revision.revision_digest } : {}),
      });
      currentManifest.manifest_digest = todoSelfDigest(currentManifest, 'manifest_digest');
      await publishTodoOperation(options, path.resolve(repoRoot, MANIFEST_REF), canonicalLine(currentManifest),
        'plan', [{ ...revision.desired_plan, revision_digest: revision.revision_digest }]);
      await protocolStage(options, 'revision_manifest_activated');
    } catch (error) {
      if (stagedCutover !== null && error instanceof TodoStoreError) {
        const rolledBack = await rollbackSourceCutover(stagedCutover, barrierAbsolute);
        if (!rolledBack) fail('SOURCE_CUTOVER_RECOVERY_REQUIRED', 'rollback_incomplete');
      }
      throw error;
    }
    if (revision.schema === 'lattice.todo_revision.v2') {
      await rm(barrierAbsolute, { force: true });
      await fsyncDirectory(path.dirname(barrierAbsolute));
      await protocolStage(options, 'source_cutover_cleanup');
    }
    await rm(transaction, { recursive: true, force: true });
    return revisionResult(revision, genesis, { recovered: recovering });
  }, { lockCapability: options[STORE_LOCK_HELD],
    repairAfter: { actor: options.actor, recordedAt: options.recordedAt,
      onRepairs: options.onCrossPlanRepairs } });
}

function revisionSetResult(projectId, revisionSetDigest, entries, { recovered }) {
  const result = {
    schema: 'lattice.todo_revision_set_result.v1',
    project_id: projectId,
    revision_set_digest: revisionSetDigest,
    members: entries.map(({ revision, genesis }) => ({
      plan_key: revision.plan_key,
      plan_version: revision.desired_plan.plan_version,
      revision_digest: revision.revision_digest,
      journal_head_digest: genesis.event_digest,
    })),
    recovered,
    result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

/**
 * Multiple plan successors are prepared independently but become active through one manifest replace.
 * Set v2 additionally binds all Markdown cutovers behind one recovery barrier.
 */
export async function applyTodoRevisionSet(options = {}) {
  requireWriter(options.writer, 'g5-authoring');
  const repoRoot = path.resolve(options.repoRoot ?? process.cwd());
  const revisionSet = options.revisionSet ?? null;
  if (revisionSet !== null && !validateTodoRevisionSet(revisionSet)) {
    fail('REVISION_SET_INVALID', 'revision_set_schema_invalid');
  }
  const revisions = revisionSet?.revisions ?? options.revisions;
  if (!Array.isArray(revisions) || revisions.length < 2 || revisions.length > 64
    || revisions.some((revision) => !validateTodoRevision(revision)
      && !validatePhaseTodoRevision(revision))) {
    fail('REVISION_SET_INVALID', 'revision_set_schema_invalid');
  }
  if (revisionSet === null && revisions.some((revision) => revision.schema !== 'lattice.todo_revision.v1')) {
    fail('REVISION_SET_INVALID', 'revision_set_v2_required');
  }
  if (revisions.some((revision, index) => index > 0
    && revisions[index - 1].plan_key >= revision.plan_key)) {
    fail('REVISION_SET_INVALID', 'revision_set_order_invalid');
  }
  const projectId = revisions[0].project_id;
  if (revisions.some((revision) => revision.project_id !== projectId)) {
    fail('REVISION_SET_INVALID', 'revision_set_project_mismatch');
  }
  const revisionSetDigest = revisionSet?.revision_set_digest ?? digestTodoArtifact({
    schema: 'lattice.todo_revision_set.v1',
    project_id: projectId,
    revision_digests: revisions.map(({ plan_key, revision_digest }) => ({ plan_key, revision_digest })),
  });

  return withLock(repoRoot, async () => {
    const transactionRef = `${STORE_ROOT_REF}/transactions/revision-sets/${revisionSetDigest}`;
    const transaction = path.resolve(repoRoot, transactionRef);
    const barrierAbsolute = path.resolve(repoRoot, SOURCE_CUTOVER_BARRIER_REF);
    const barrierBytes = await exactFileOrNull(barrierAbsolute);
    let recovering = false;
    if (barrierBytes !== null) {
      let barrier;
      try { barrier = JSON.parse(decodeUtf8(barrierBytes, 'SOURCE_CUTOVER_RECOVERY_REQUIRED', 'barrier_invalid')); }
      catch (error) {
        if (error instanceof TodoStoreError) throw error;
        fail('SOURCE_CUTOVER_RECOVERY_REQUIRED', 'barrier_invalid');
      }
      if (barrier?.schema !== 'lattice.todo_source_cutover_set_barrier.v1'
        || barrier.revision_set_digest !== revisionSetDigest) {
        fail('SOURCE_CUTOVER_RECOVERY_REQUIRED', 'source_cutover_recovery_required');
      }
      recovering = true;
    }
    const store = await readTodoStoreLocked({ repoRoot, forWrite: true, now: options.now,
      bypassCachePlanKeys: revisions.map(({ plan_key: key }) => key),
      ...(recovering ? {
        allowSourceCutoverRevisionSetDigest: revisionSetDigest,
        sourceCutoverRecoveryCapability: SOURCE_CUTOVER_RECOVERY_CAPABILITY,
      } : {}) });
    if (store.project_id !== projectId) fail('REVISION_SET_INVALID', 'revision_set_project_mismatch');
    const byPlan = new Map(store.members.map((member) => [member.descriptor.plan_key, member]));
    const activeDesired = revisions.map((revision) => {
      const member = byPlan.get(revision.plan_key);
      const genesis = member?.journal.events[0];
      const expectedGenesisSchema = ['lattice.phase_todo_revision.v1', 'lattice.phase_todo_revision.v2']
        .includes(revision.schema)
        ? 'lattice.todo_event.v4' : 'lattice.todo_event.v2';
      return member !== undefined
        && member.plan.plan_digest === revision.desired_plan.plan_digest
        && genesis.schema === expectedGenesisSchema
        && genesis.revision_digest === revision.revision_digest;
    });
    if (activeDesired.every(Boolean)) {
      const entries = revisions.map((revision) => ({
        revision,
        genesis: byPlan.get(revision.plan_key).journal.events[0],
      }));
      if (recovering) {
        for (const entry of entries.filter(({ revision }) => revision.schema === 'lattice.todo_revision.v2')) {
          const staged = await loadSourceCutoverStage(repoRoot,
            path.join(transaction, entry.revision.plan_key, 'source'), entry.revision);
          await publishSourceCutover(repoRoot, staged);
        }
        await rm(barrierAbsolute, { force: true });
        await fsyncDirectory(path.dirname(barrierAbsolute));
        await rm(transaction, { recursive: true, force: true });
      }
      return revisionSetResult(projectId, revisionSetDigest, entries, { recovered: true });
    }
    if (activeDesired.some(Boolean)) fail('REVISION_SET_RECOVERY_REQUIRED', 'partial_manifest_activation');

    const prepared = [];
    for (const revision of revisions) {
      const previous = byPlan.get(revision.plan_key);
      if (previous === undefined) fail('STORE_INCONSISTENT', 'plan_not_active');
      if (previous.plan.plan_digest !== revision.predecessor.plan_digest
        || previous.plan.plan_version !== revision.predecessor.plan_version
        || previous.journal.events.at(-1).event_digest !== revision.predecessor.journal_head_digest) {
        fail('STORE_WRITE_CONFLICT', 'stale_predecessor');
      }
      const phaseRevision = ['lattice.phase_todo_revision.v1', 'lattice.phase_todo_revision.v2']
        .includes(revision.schema);
      const activeGenesis = previous.journal.events[0];
      if (!phaseRevision) {
        const predecessorReconciliationDigest = activeGenesis.schema === 'lattice.todo_event.v2'
          ? activeGenesis.reconciliation_digest
          : todoLegacyReconciliationDigest({
            planDigest: previous.plan.plan_digest,
            journalHeadDigest: previous.journal.events.at(-1).event_digest,
          });
        if (revision.reconciliation.predecessor_reconciliation_digest
          !== predecessorReconciliationDigest) fail('STORE_WRITE_CONFLICT', 'stale_predecessor');
        await rejectCompetingRevisionTransaction(repoRoot, revision);
      }
      const cutoverImages = revision.schema === 'lattice.todo_revision.v2' && !recovering
        ? await buildSourceCutoverImages(repoRoot, revision) : null;
      if (revision.schema === 'lattice.todo_revision.v1') {
        await verifyRevisionSources(repoRoot, revision.source_inventory);
      }
      verifyPlanNarrativeAnchors(repoRoot, revision.desired_plan, previous.plan);
      const stateMigration = stateMigrationFor(previous, revision);
      const phaseStateMigration = phaseRevision ? phaseStateMigrationFor(previous, revision) : null;
      const commonGenesis = {
        previous_digest: revision.predecessor.journal_head_digest, actor: options.actor,
        recorded_at: options.recordedAt, provenance: options.provenance ?? null,
        state_migration: stateMigration, revision_digest: revision.revision_digest,
      };
      const genesis = phaseRevision
        ? buildPhaseRevisionGenesis(revision.desired_plan, {
          ...commonGenesis, phase_state_migration: phaseStateMigration,
        })
        : buildRevisionGenesis(revision.desired_plan, {
          ...commonGenesis, reconciliation_digest: revision.reconciliation.reconciliation_digest,
        });
      const carriedChain = carriedPlanScopedChain(store, previous, revision.desired_plan,
        `${STORE_ROOT_REF}/plans/${revision.plan_key}/${revision.desired_plan.plan_version}/journal/active.jsonl`,
        stateMigration);
      prepared.push({ revision, previous, stateMigration, phaseStateMigration, genesis, cutoverImages, carriedChain });
    }

    const desiredByPlan = new Map(prepared.map((entry) => [entry.revision.plan_key, entry]));
    validateMergedGraph(store.members.map((member) => desiredByPlan.has(member.descriptor.plan_key)
      ? { ...member, plan: desiredByPlan.get(member.descriptor.plan_key).revision.desired_plan,
        plan_scoped: desiredByPlan.get(member.descriptor.plan_key).carriedChain } : member));

    await ensureSafeStoreDirectory(repoRoot, transaction);
    const mixedPhaseSet = prepared.some(({ revision }) => ([
      'lattice.phase_todo_revision.v1', 'lattice.phase_todo_revision.v2',
    ].includes(revision.schema)));
    let marker = {
      schema: mixedPhaseSet
        ? 'lattice.todo_revision_set_transaction.v2' : 'lattice.todo_revision_set_transaction.v1',
      project_id: projectId,
      revision_set_digest: revisionSetDigest,
      entries: prepared.map(({ revision, stateMigration, phaseStateMigration, genesis }) => ({
        revision, state_migration: stateMigration,
        ...(phaseStateMigration === null ? {} : { phase_state_migration: phaseStateMigration }), genesis,
      })),
    };
    const markerAbsolute = path.join(transaction, 'marker.json');
    const existingMarker = await exactFileOrNull(markerAbsolute);
    if (existingMarker === null) await atomicWrite(markerAbsolute, canonicalLine(marker));
    else {
      const durable = parseRevisionSetMarker(existingMarker);
      const expectedIdentity = marker.entries.map(({ revision, state_migration: stateMigration,
        phase_state_migration: phaseStateMigration }) => ({
        revision, state_migration: stateMigration,
        ...(phaseStateMigration === undefined ? {} : { phase_state_migration: phaseStateMigration }),
      }));
      const durableIdentity = durable.entries.map(({ revision, state_migration: stateMigration,
        phase_state_migration: phaseStateMigration }) => ({
        revision, state_migration: stateMigration,
        ...(phaseStateMigration === undefined ? {} : { phase_state_migration: phaseStateMigration }),
      }));
      if (durable.project_id !== projectId || durable.revision_set_digest !== revisionSetDigest
        || canonicalizeTodoArtifact(durableIdentity) !== canonicalizeTodoArtifact(expectedIdentity)) {
        fail('REVISION_CONFLICT', 'revision_set_bytes_conflict');
      }
      marker = durable;
      for (const [index, entry] of prepared.entries()) entry.genesis = marker.entries[index].genesis;
    }
    await protocolStage(options, 'revision_set_marker_durable');

    const verifyEvidence = structuralEvidenceVerifier(store.manifest);
    const verifyImportSource = structuralImportSourceVerifier;
    for (const entry of prepared) {
      const { revision, genesis } = entry;
      const tasks = replay(revision.desired_plan, [genesis], {
        now: options.now ? new Date(options.now) : new Date(), verifyEvidence, verifyImportSource,
      });
      const snapshot = snapshotFor(revision.desired_plan, [genesis], tasks);
      const base = `${STORE_ROOT_REF}/plans/${revision.plan_key}/${revision.desired_plan.plan_version}`;
      entry.refs = {
        revision_ref: `${base}/revision.json`,
        plan_ref: `${base}/plan.json`,
        journal_ref: `${base}/journal/active.jsonl`,
        snapshot_ref: `${base}/snapshot.json`,
      };
      const staged = path.join(transaction, revision.plan_key);
      await publishRevisionArtifact(path.join(staged, 'revision.json'),
        path.resolve(repoRoot, entry.refs.revision_ref), canonicalLine(revision));
      await publishRevisionArtifact(path.join(staged, 'plan.json'),
        path.resolve(repoRoot, entry.refs.plan_ref), canonicalLine(revision.desired_plan));
      await publishRevisionArtifact(path.join(staged, 'active.jsonl'),
        path.resolve(repoRoot, entry.refs.journal_ref), canonicalLine(genesis));
      await publishRevisionArtifact(path.join(staged, 'snapshot.json'),
        path.resolve(repoRoot, entry.refs.snapshot_ref), canonicalLine(snapshot));
    }
    await protocolStage(options, 'revision_set_artifacts_durable');

    const stagedCutovers = [];
    if (prepared.some(({ revision }) => revision.schema === 'lattice.todo_revision.v2')) {
      const sourceRefs = new Set();
      const archiveRefs = new Set();
      for (const entry of prepared.filter(({ revision }) => revision.schema === 'lattice.todo_revision.v2')) {
        if (archiveRefs.has(entry.revision.source_cutover_batch.archive_ref)) {
          fail('REVISION_SET_INVALID', 'source_cutover_archive_conflict');
        }
        archiveRefs.add(entry.revision.source_cutover_batch.archive_ref);
        for (const operation of entry.revision.source_cutover_batch.operations) {
          if (sourceRefs.has(operation.source_ref)) {
            fail('REVISION_SET_INVALID', 'source_cutover_source_conflict');
          }
          sourceRefs.add(operation.source_ref);
        }
        const sourceTransaction = path.join(transaction, entry.revision.plan_key, 'source');
        if (!recovering) await stageSourceCutover(sourceTransaction, entry.revision, entry.cutoverImages);
        stagedCutovers.push(await loadSourceCutoverStage(repoRoot, sourceTransaction, entry.revision));
      }
      if (!recovering) {
        await atomicWrite(barrierAbsolute, canonicalLine({
          schema: 'lattice.todo_source_cutover_set_barrier.v1',
          revision_set_digest: revisionSetDigest,
          revision_digests: prepared.filter(({ revision }) => revision.schema === 'lattice.todo_revision.v2')
            .map(({ revision }) => revision.revision_digest),
        }));
        await protocolStage(options, 'revision_set_source_barrier_durable');
      }
      for (const [index, staged] of stagedCutovers.entries()) {
        await publishSourceCutover(repoRoot, staged);
        await protocolStage(options, `revision_set_source_published_${index}`);
      }
    }

    try {
      for (const entry of prepared) await writeCarriedPlanScopedChain(repoRoot, entry.carriedChain);
      const currentManifest = await readArtifact(repoRoot, MANIFEST_REF, {
        code: 'STORE_INCONSISTENT', validate: validateTodoManifest,
      });
      if (currentManifest.manifest_digest !== store.manifest.manifest_digest) {
        fail('STORE_WRITE_CONFLICT', 'manifest_digest_changed');
      }
      for (const entry of prepared) {
        const descriptor = currentManifest.members.find(({ plan_key }) => plan_key === entry.revision.plan_key);
        if (descriptor === undefined
          || descriptor.active_plan_version !== entry.revision.predecessor.plan_version
          || descriptor.journal_head_digest !== entry.revision.predecessor.journal_head_digest) {
          fail('STORE_WRITE_CONFLICT', 'stale_predecessor');
        }
        Object.assign(descriptor, {
          active_plan_version: entry.revision.desired_plan.plan_version,
          plan_ref: entry.refs.plan_ref,
          journal_ref: entry.refs.journal_ref,
          snapshot_ref: entry.refs.snapshot_ref,
          topology_digest: entry.revision.desired_plan.topology_digest,
          journal_head_digest: entry.genesis.event_digest,
        });
      }
      currentManifest.manifest_digest = todoSelfDigest(currentManifest, 'manifest_digest');
      await atomicWrite(path.resolve(repoRoot, MANIFEST_REF), canonicalLine(currentManifest));
      await protocolStage(options, 'revision_set_manifest_activated');
    } catch (error) {
      if (stagedCutovers.length > 0 && error instanceof TodoStoreError) {
        let rolledBack = true;
        for (const staged of [...stagedCutovers].reverse()) {
          rolledBack = await rollbackSourceCutover(staged, barrierAbsolute, { removeBarrier: false })
            && rolledBack;
        }
        if (!rolledBack) fail('SOURCE_CUTOVER_RECOVERY_REQUIRED', 'rollback_incomplete');
        await rm(barrierAbsolute, { force: true });
        await fsyncDirectory(path.dirname(barrierAbsolute));
      }
      throw error;
    }
    if (stagedCutovers.length > 0) {
      await rm(barrierAbsolute, { force: true });
      await fsyncDirectory(path.dirname(barrierAbsolute));
      await protocolStage(options, 'revision_set_source_cleanup');
    }
    await rm(transaction, { recursive: true, force: true });
    return revisionSetResult(projectId, revisionSetDigest, prepared, { recovered: recovering });
  }, { lockCapability: options[STORE_LOCK_HELD],
    repairAfter: { actor: options.actor, recordedAt: options.recordedAt,
      onRepairs: options.onCrossPlanRepairs } });
}

/** G5 revise primitive: topology changes only by publishing a successor version. */
export async function createSuccessorTodoPlan(options = {}) {
  requireWriter(options.writer, 'g5-authoring');
  const repoRoot = path.resolve(options.repoRoot ?? process.cwd());
  return withLock(repoRoot, async () => {
    const store = await readTodoStoreLocked({ repoRoot, forWrite: true, now: options.now,
      bypassCachePlanKeys: [options.planKey] });
    const previous = store.members.find(({ descriptor }) => descriptor.plan_key === options.planKey);
    if (!previous) fail('STORE_INCONSISTENT', 'plan_not_active');
    if (options.plan.predecessor_plan_digest !== previous.plan.plan_digest
      || options.plan.plan_version === previous.plan.plan_version) throw new TypeError('successor predecessor/version binding invalid');
    const plan = buildTodoPlan(options.plan);
    if (plan.project_id !== store.project_id || plan.plan_key !== previous.plan.plan_key) {
      throw new TypeError('successor identity must match active plan');
    }
    const schemaRank = new Map([
      ['lattice.todo_plan.v1', 1], ['lattice.todo_plan.v2', 2], ['lattice.todo_plan.v3', 3],
      // v6はphase無しv3へdesign_memoを追加した枝であり、phase世代より後という意味ではない。
      ['lattice.todo_plan.v4', 4], ['lattice.todo_plan.v5', 5], ['lattice.todo_plan.v6', 3],
      ['lattice.todo_plan.v7', 5], ['lattice.todo_plan.v8', 5], ['lattice.todo_plan.v9', 5],
      ['lattice.todo_plan.v10', 5],
    ]);
    if (schemaRank.get(plan.schema) < schemaRank.get(previous.plan.schema)) {
      throw new TypeError(previous.plan.schema === 'lattice.todo_plan.v2'
        && plan.schema === 'lattice.todo_plan.v1'
        ? 'todo plan schema cannot regress from v2 to v1'
        : 'todo plan schema cannot regress');
    }
    if (['lattice.todo_plan.v6', 'lattice.todo_plan.v7', 'lattice.todo_plan.v8', 'lattice.todo_plan.v9', 'lattice.todo_plan.v10'].includes(previous.plan.schema)
      && !['lattice.todo_plan.v6', 'lattice.todo_plan.v7', 'lattice.todo_plan.v8', 'lattice.todo_plan.v9', 'lattice.todo_plan.v10'].includes(plan.schema)) {
      fail('REVISION_INVALID', 'design_memo_schema_downgrade', {
        predecessor_schema: previous.plan.schema, desired_schema: plan.schema,
      });
    }
    if (['lattice.todo_plan.v8', 'lattice.todo_plan.v9', 'lattice.todo_plan.v10'].includes(previous.plan.schema)
      && !['lattice.todo_plan.v8', 'lattice.todo_plan.v9', 'lattice.todo_plan.v10'].includes(plan.schema)) {
      fail('REVISION_INVALID', 'done_condition_schema_downgrade', {
        predecessor_schema: previous.plan.schema, desired_schema: plan.schema,
      });
    }
    if (['lattice.todo_plan.v9', 'lattice.todo_plan.v10'].includes(previous.plan.schema)
      && !['lattice.todo_plan.v9', 'lattice.todo_plan.v10'].includes(plan.schema)) {
      fail('REVISION_INVALID', 'function_split_schema_downgrade', {
        predecessor_schema: previous.plan.schema, desired_schema: plan.schema,
      });
    }
    if (previous.plan.schema === 'lattice.todo_plan.v10' && plan.schema !== 'lattice.todo_plan.v10') {
      fail('REVISION_INVALID', 'purpose_schema_downgrade', {
        predecessor_schema: previous.plan.schema, desired_schema: plan.schema,
      });
    }
    verifyPlanNarrativeAnchors(repoRoot, plan, previous.plan);
    const migration = options.genesis.task_migration ?? [];
    rejectPurposeRemoved(previous.plan, plan, migration);
    const oldIds = previous.plan.tasks.map(({ task_id }) => task_id).sort();
    const migrationIds = migration.map(({ from_task_id }) => from_task_id).sort();
    if (canonicalizeTodoArtifact(oldIds) !== canonicalizeTodoArtifact(migrationIds)
      || new Set(migrationIds).size !== migrationIds.length) throw new TypeError('every predecessor task requires one migration entry');
    const newIds = new Set(plan.tasks.map(({ task_id }) => task_id));
    if (migration.some(({ to_task_id }) => to_task_id !== 'removed' && !newIds.has(to_task_id))) {
      throw new TypeError('task migration targets missing successor task');
    }
    const genesis = buildPlanGenesis(plan, {
      ...options.genesis, previous_digest: previous.journal.events.at(-1).event_digest,
    });
    const base = `${STORE_ROOT_REF}/plans/${plan.plan_key}/${plan.plan_version}`;
    const planRef = `${base}/plan.json`; const journalRef = `${base}/journal/active.jsonl`; const snapshotRef = `${base}/snapshot.json`;
    const carriedChain = carriedPlanScopedChain(store, previous, plan, journalRef, migration);
    const prospective = store.members.map((member) => member === previous ? { ...member, plan, plan_scoped: carriedChain } : member);
    validateMergedGraph(prospective);
    try { await lstat(path.resolve(repoRoot, planRef)); fail('STORE_WRITE_CONFLICT', 'successor_version_exists'); }
    catch (error) { if (error instanceof TodoStoreError) throw error; if (error?.code !== 'ENOENT') throw error; }
    const tasks = replay(plan, [genesis], { now: options.now ? new Date(options.now) : new Date() });
    const snapshot = snapshotFor(plan, [genesis], tasks);
    // Required order: plan, genesis journal, then manifest activation. Snapshot is
    // prepared before activation so a newly active version is immediately writable.
    await atomicWrite(path.resolve(repoRoot, planRef), canonicalLine(plan));
    await atomicWrite(path.resolve(repoRoot, journalRef), canonicalLine(genesis));
    await atomicWrite(path.resolve(repoRoot, snapshotRef), canonicalLine(snapshot));
    await writeCarriedPlanScopedChain(repoRoot, carriedChain);
    Object.assign(previous.descriptor, {
      active_plan_version: plan.plan_version, plan_ref: planRef, journal_ref: journalRef,
      snapshot_ref: snapshotRef, topology_digest: plan.topology_digest,
      journal_head_digest: genesis.event_digest,
    });
    store.manifest.manifest_digest = todoSelfDigest(store.manifest, 'manifest_digest');
    await atomicWrite(path.resolve(repoRoot, MANIFEST_REF), canonicalLine(store.manifest));
    return { plan, genesis, snapshot };
  }, { repairAfter: { actor: options.genesis.actor, recordedAt: options.genesis.recorded_at,
    onRepairs: options.onCrossPlanRepairs } });
}
