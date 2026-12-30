// Store write core: store lock, event append (lifecycle and plan-scoped), connection changes.
// Part of the Store split (Issue #350); src/todo-store.mjs re-exports the public surface.
import { sha256Bytes } from './hash-chain.mjs';
import { LOCK_WAIT_MS, StoreLockError, withStoreLock } from './store-lock.mjs';
import { TODO_LIMITS, TODO_NOTE_EVENT_SCHEMA, TODO_PLAN_SCOPED_EVENT_KINDS, exactRecord, validateTodoNoteEvent, todoSelfDigest, validateTodoEvent } from './todo-contracts.mjs';
import { isPhaseTodoPlanSchema, projectTodoCrossPlanDependencies, projectTodoScheduleConnections, projectTodoTaskDiagrams } from './todo-store-view.mjs';
import { lstat, rm } from 'node:fs/promises';
import path from 'node:path';
import { CROSS_PLAN_RECOVERY_CLAIMS_REF, MANIFEST_REF, STORE_LOCK_HELD, STORE_ROOT_REF, TodoStoreError, atomicWrite, fail, failUninitialized, protocolStage, requireWriter, canonicalRepoRoot, resolveCanonicalTaskId } from './todo-store-base.mjs';
import { mergedTaskKey, structuralEvidenceVerifier, structuralImportSourceVerifier } from './todo-store-evidence.mjs';
import { crossPlanDependencyTask, validateMergedGraph } from './todo-store-graph.mjs';
import { isDeepStrictEqual } from 'node:util';
import { PLAN_SCOPED_SEALED_DIRECTORY, canonicalLine, ensurePlanScopedBuffers, planScopedJournalRef } from './todo-store-journal.mjs';
import { appendTodoNote } from './todo-note-store.mjs';
import { assertTodoPlanNotArchived, recoverTodoArchive } from './todo-store-archive.mjs';
import { invalidateTodoStoreMemo } from './todo-store-read-cache.mjs';
import { publishTodoOperation, settleTodoOperation, withTodoOperation } from './todo-store-operation.mjs';
import { readTodoStoreLocked, readTodoStoreView, repairCrossPlanBindings } from './todo-store-read.mjs';
import { projectPhaseStates, projectTodoCoordination, replay } from './todo-store-replay.mjs';
import { compactSupersededVersions } from './todo-store-retained.mjs';

export function snapshotFor(plan, events, tasks) {
  const head = events.at(-1);
  // snapshot artifactの形式は変えない(store canonical形式の非目標)。既存on-disk snapshot
  // (phase無しplanはv1・`phases`キー無し)との canonical比較がここで外れると、全既存storeが
  // snapshot_staleになりforWrite(start/done/revise等)が丸ごとSTORE_WRITE_REFUSEDへ落ちる
  // ——ADR 0147以降の暗黙terminal-audit Phaseの状態は、この関数の外(readTodoStore/
  // appendTodoEventが返す`phases`という導出ビュー)で供給する。
  const phasePlan = isPhaseTodoPlanSchema(plan.schema);
  const resultAware = events.some((event) => event.kind === 'done'
    && typeof event.payload?.test_result === 'string')
    || events.some((event) => event.kind === 'plan_genesis'
      && event.state_migration?.some(({ state }) => typeof state?.test_result === 'string'));
  const snapshotTasks = resultAware ? tasks.map((task) => ({ ...task, test_result: task.test_result ?? null }))
    : tasks.map(({ test_result: _testResult, ...task }) => task);
  const snapshot = {
    schema: resultAware
      ? (phasePlan ? 'lattice.todo_snapshot.v4' : 'lattice.todo_snapshot.v3')
      : (phasePlan ? 'lattice.todo_snapshot.v2' : 'lattice.todo_snapshot.v1'),
    project_id: plan.project_id, plan_key: plan.plan_key,
    plan_version: plan.plan_version,
    projection_version: resultAware ? (phasePlan ? 4 : 3) : (phasePlan ? 2 : 1),
    through_sequence: head.sequence,
    journal_head_digest: head.event_digest, tasks: snapshotTasks, snapshot_digest: '',
    ...(phasePlan ? { phases: projectPhaseStates(plan, events,
      new Map(tasks.map((task) => [task.task_id, task]))) } : {}),
  };
  snapshot.snapshot_digest = todoSelfDigest(snapshot, 'snapshot_digest');
  return snapshot;
}

/**
 * xchart S3: only `todo connect condition add` (`dependency connect --from-project`, retired alias) (appendTodoEvent, `foreignFrom`) may record a predecessor on another
 * chart; Plan checked it there just before. Genesis, import and connectionOnly keep refusing a foreign from.
 */
export function validateCrossPlanDependencyTransition(store, owner, input, { foreignFrom = false } = {}) {
  const { from, to } = input.payload;
  const foreign = from.project_id !== store.project_id;
  if ((foreign && !foreignFrom) || to.project_id !== store.project_id) {
    fail('DEPENDENCY_INVALID', 'dependency_project_mismatch');
  }
  // 同一plan内の後追い接続も受ける（2026-08-25 オーナー裁定）。「工程の線を誤ったので足す」という
  // 当たり前の修理を、source cutover込みのplan改訂トランザクションへ格上げする門は、能力を守らない
  // 防御でしかなかった。ready計算・gantt描画・start/doneゲートはmergedTaskKeyでplan非依存に動くため、
  // 跨ぎと同じ台帳・同じ検査（束縛digest・重複・自己辺・循環）でそのまま成立する。
  if (mergedTaskKey(from) === mergedTaskKey(to)) {
    fail('DEPENDENCY_INVALID', 'dependency_self_reference');
  }
  if (to.plan_key !== owner.plan.plan_key || to.project_id !== owner.plan.project_id) {
    fail('DEPENDENCY_INVALID', 'dependency_owner_mismatch');
  }
  // 同一planでは、plan本体が既に持つhard依存と同じ辺を二重に記録しない
  if (from.plan_key === to.plan_key && owner.plan.hard_dependencies.some((edge) => (
    edge.from.task_id === from.task_id && edge.to.task_id === to.task_id))) {
    fail('DEPENDENCY_EXISTS', 'dependency_already_in_plan', { from, to });
  }
  if (!foreign) crossPlanDependencyTask(store, from);
  const target = crossPlanDependencyTask(store, to);
  // A completed source already satisfies the prerequisite. Keep the existing
  // completion record as the proof instead of creating a second ledger entry.
  // The dependency event still records the topology edge for the target and
  // must pass all of the usual binding, duplicate, and cycle checks below.
  if (target.task.status === 'done') fail('DEPENDENCY_INVALID', 'dependency_target_terminal');
  const existing = projectTodoCrossPlanDependencies(store.members);
  if (existing.some((dependency) => mergedTaskKey(dependency.from) === mergedTaskKey(from)
    && mergedTaskKey(dependency.to) === mergedTaskKey(to))) {
    fail('DEPENDENCY_EXISTS', 'cross_plan_dependency_duplicate', { from, to });
  }
  try {
    validateMergedGraph(store.members, [...existing, { from, to }]);
  } catch (error) {
    if (error instanceof TodoStoreError && error.detail?.reason === 'merged_cycle') {
      fail('DEPENDENCY_CYCLE', 'cross_plan_dependency_cycle', { from, to, cycle: error.detail.cycle });
    }
    throw error;
  }
}

export async function withLock(repoRoot, callback, {
  onProtocolStage = null, lockCapability = null, initialize = false, repairAfter = null,
} = {}) {
  if (lockCapability === STORE_LOCK_HELD) return callback(async () => {});
  // u03 A24/A25b: a successor writer rebinds or tombstones the connections it left stale.
  const run = repairAfter === null ? callback : async (assertHeld) => {
    const result = await callback(assertHeld);
    // The successor is already published: a failed repair leaves findings for the next locked write.
    try {
      const view = await readTodoStoreView({ repoRoot });
      // b10: the version this write superseded keeps only its difference; a failure leaves the full files, retried next write.
      for (const member of view.members) await compactSupersededVersions(repoRoot, member).catch(() => {});
      const repairs = await repairCrossPlanBindings(repoRoot, view,
        { assertHeld, actor: repairAfter.actor, recordedAt: repairAfter.recordedAt ?? new Date().toISOString() });
      // Results stay digest-bound; the caller learns the repairs through its own callback.
      if (repairs.length > 0 && typeof repairAfter.onRepairs === 'function') await repairAfter.onRepairs(repairs);
    } catch (error) {
      if (!(error instanceof TodoStoreError || error instanceof StoreLockError)) throw error;
    }
    return result;
  };
  try {
    if (!initialize) {
      const root = await lstat(path.join(repoRoot, STORE_ROOT_REF)).catch((error) => {
        if (error?.code === 'ENOENT') failUninitialized();
        throw error;
      });
      const parent = await lstat(path.join(repoRoot, '.lattice')).catch((error) => {
        if (error?.code === 'ENOENT') failUninitialized();
        throw error;
      });
      if (!root.isDirectory() || root.isSymbolicLink()
        || !parent.isDirectory() || parent.isSymbolicLink()) {
        fail('STORE_INCONSISTENT', 'unsafe_artifact_path', { ref: STORE_ROOT_REF });
      }
    }
    return await withStoreLock({
      lockPath: path.join(repoRoot, STORE_ROOT_REF, '.write.lock'),
      createParent: initialize,
      waitMs: LOCK_WAIT_MS,
      recoveryClaimsPath: path.join(repoRoot, CROSS_PLAN_RECOVERY_CLAIMS_REF),
      onRecoveryClaim: typeof onProtocolStage === 'function'
        ? () => onProtocolStage('cross_plan_lock_recovery_mutex_acquired') : null,
    }, async (assertHeld) => {
      await settleTodoOperation(repoRoot, 'todo');
      await recoverTodoArchive(repoRoot);
      return run(assertHeld);
    });
  } catch (error) {
    if (error instanceof StoreLockError) fail('STORE_WRITE_CONFLICT', error.reason, error.detail);
    throw error;
  } finally {
    invalidateTodoStoreMemo(await canonicalRepoRoot(repoRoot));
  }
}

export async function rebuildTodoSnapshot(options = {}) {
  const repoRoot = path.resolve(options.repoRoot ?? process.cwd());
  return withLock(repoRoot, async () => {
    const store = await readTodoStoreLocked({ repoRoot, now: options.now });
    const member = store.members.find(({ descriptor }) => descriptor.plan_key === options.planKey);
    if (!member) fail('STORE_INCONSISTENT', 'plan_not_active');
    await atomicWrite(path.resolve(repoRoot, member.descriptor.snapshot_ref), canonicalLine(member.snapshot));
    return member.snapshot;
  });
}

function nextEvent(input, storeMember) {
  const previous = storeMember.journal.events.at(-1);
  let payload = input.payload;
  if (input.kind === 'done' && (exactRecord(input.payload, ['evidence'])
    || exactRecord(input.payload, ['evidence', 'test_result']))) {
    payload = {
      done_mode: 'authored', imported: false, evidence: input.payload.evidence,
      ...(input.payload.test_result === undefined ? {} : { test_result: input.payload.test_result }),
    };
  }
  const phaseCapablePlan = isPhaseTodoPlanSchema(storeMember.plan.schema);
  const phaseKind = ['phase_review', 'phase_accept', 'phase_reject', 'phase_reopen', 'phase_close_unaudited']
    .includes(input.kind);
  // ADR 0147: phase無しplanでも、暗黙のterminal-audit Phaseへのphase_*eventだけは
  // v3 tail eventとして書く(readJournalのlegacyOrImplicitPhaseTailが同じ規則で受理する)。
  // task側のevent(start/done等)はphase無しplanのままv1で書き続ける——既存の
  // canonical形式を変えるのはphase_*eventの新設分だけに限る。
  const usesPhaseEventShape = phaseCapablePlan || phaseKind;
  const event = {
    schema: usesPhaseEventShape ? 'lattice.todo_event.v3' : 'lattice.todo_event.v1',
    project_id: storeMember.plan.project_id,
    plan_key: storeMember.plan.plan_key, plan_version: storeMember.plan.plan_version,
    sequence: previous.sequence + 1, previous_digest: previous.event_digest,
    kind: input.kind, task_id: input.task_id ?? null,
    ...(usesPhaseEventShape ? { phase_id: input.phase_id ?? null } : {}),
    actor: input.actor, recorded_at: input.recorded_at,
    provenance: input.provenance ?? null, payload, event_digest: '',
  };
  event.event_digest = todoSelfDigest(event, 'event_digest');
  if (!validateTodoEvent(event)) throw new TypeError('todo event input violates its declared schema');
  return event;
}

/**
 * The digest replay binds a task's completion to.
 *
 * A ToDo completed inside this plan version binds to its own `done` event. A
 * ToDo carried across a revision has no `done` event in the successor journal —
 * its completion arrives with the `plan_genesis` state migration, and replay
 * binds it to the genesis digest (see the carry branch in `replay`). Resolving
 * only the first case is what made `reopen` unusable on carried work.
 *
 * Returns null when the task has no completion to bind to at all.
 */
function resolveDoneBindingDigest(storeMember, taskId) {
  const events = storeMember.journal.events;
  const authored = [...events].reverse().find((event) => (
    event.kind === 'done' && event.task_id === taskId
  ));
  if (authored !== undefined) return authored.event_digest;
  const genesis = events[0];
  if (genesis?.kind !== 'plan_genesis' || !Array.isArray(genesis.state_migration)) return null;
  const carried = genesis.state_migration.some((migration) => (
    ['carry', 'carry_reconciled_metadata', 'acquire_phase'].includes(migration.state_policy)
    && migration.to_task_id === taskId && migration.state?.status === 'done'
  ));
  return carried ? genesis.event_digest : null;
}

function resolveTargetedEvent(input, storeMember) {
  if (input.kind === 'reopen' && exactRecord(input.payload, [
    'reason', 'override_reason',
  ])) {
    // a32: only a done task reopens; any other state is the seat's order, not a damaged store.
    const status = storeMember.tasks?.find(({ task_id: id }) => id === input.task_id)?.status;
    if (status !== undefined && status !== 'done') {
      fail('TODO_TRANSITION_REFUSED', 'invalid_reopen_transition', {
        cause: 'task_state', status, plan_key: storeMember.plan.plan_key, task_id: input.task_id });
    }
    const targetDigest = resolveDoneBindingDigest(storeMember, input.task_id);
    if (targetDigest === null) fail('STORE_INCONSISTENT', 'invalid_reopen_binding');
    return {
      ...input,
      // retract-anyone (B1): a reopened task is unstarted; the redo records a start.
      payload: { ...input.payload, target_done_digest: targetDigest, to_status: 'pending' },
    };
  }
  if (input.kind === 'done'
    && (exactRecord(input.payload, ['done_mode', 'evidence'])
      || exactRecord(input.payload, ['done_mode', 'imported', 'evidence']))
    && input.payload.done_mode === 'evidence_promotion') {
    // Same binding as `reopen`: a completion carried across a revision is bound
    // to the carrying `plan_genesis`, while an authored/re-promoted completion is
    // bound to its latest done event. imported/authored is canonical state, not a
    // caller assertion; resolving both under the store lock avoids a stale read.
    const targetDigest = resolveDoneBindingDigest(storeMember, input.task_id);
    const state = storeMember.tasks.find(({ task_id: taskId }) => taskId === input.task_id);
    if (targetDigest === null || state?.status !== 'done') {
      fail('STORE_INCONSISTENT', 'invalid_evidence_promotion', {
        task_id: input.task_id,
        status: state?.status ?? null,
        expected_target_done_digest: targetDigest,
        eligible_status: 'done',
        next_action: 'complete_the_task_before_promoting_evidence',
      });
    }
    return {
      ...input,
      payload: {
        done_mode: 'evidence_promotion',
        imported: state.imported,
        target_done_digest: targetDigest,
        evidence: input.payload.evidence,
      },
    };
  }
  if (input.kind === 'phase_reopen' && exactRecord(input.payload, ['reason', 'override_reason'])) {
    // ADR 0148裁定5: closed_unauditedもaccept/rejectと同じ「決定event」なので、reopenの
    // 結びつけ先として同列に探す。ここへ足し忘れると、監査なしで閉じたPhaseをreopenする
    // 手段が無くなる(target_decision_digestを解決できずphase_reopen_binding_invalidで拒否される)。
    const target = [...storeMember.journal.events].reverse().find((event) => (
      ['phase_accept', 'phase_reject', 'phase_close_unaudited'].includes(event.kind)
      && event.phase_id === input.phase_id
    ));
    if (target === undefined) fail('STORE_INCONSISTENT', 'phase_reopen_binding_invalid');
    return { ...input, payload: { ...input.payload, target_decision_digest: target.event_digest } };
  }
  return input;
}

/**
 * 接続: every write is idempotent so a retry after an unknown outcome replays to the same state. Returns
 * `{unchanged: true, target_event_digest}` (nothing is appended) for: an add whose task + schedule is already open,
 * a resolve of an entry already settled (the first evidence wins), a remove when the entry is not open. Anything
 * else that cannot apply is refused.
 */
function validateConnectionTransition(member, event) {
  if (!['connection_added', 'connection_removed', 'connection_resolved'].includes(event.kind)) return null;
  const entries = projectTodoScheduleConnections(member.plan_scoped?.events ?? []);
  if (event.kind === 'connection_added') {
    const { task_id: taskId, to } = event.payload;
    const open = entries.find((entry) => entry.state === 'open' && entry.task_id === taskId && entry.ref === to.id);
    return open === undefined ? null : { unchanged: true, target_event_digest: open.event_digest };
  }
  const digest = event.payload.target_event_digest;
  const entry = entries.find((candidate) => candidate.event_digest === digest);
  if (entry === undefined) fail('DEPENDENCY_NOT_FOUND', 'connection_not_found', { target_event_digest: digest });
  if (event.kind === 'connection_removed') {
    return entry.state === 'open' ? null : { unchanged: true, target_event_digest: digest };
  }
  if (entry.ended === 'removed') fail('DEPENDENCY_INVALID', 'connection_already_removed', { target_event_digest: digest });
  return entry.state === 'settled' ? { unchanged: true, target_event_digest: digest } : null;
}

/**
 * todo diagrams: Plan's `validateProspectiveEvent` judges the holder and the plan version under this lock. An identical
 * latest set (or mark) appends nothing. No operation effect kind covers these, so a caller passes no `operation`.
 */
async function appendDiagramEvent({ repoRoot, store, member, assertHeld, options, event }) {
  const taskId = resolveCanonicalTaskId(member.plan, event.payload.task_id);
  const input = { ...event, payload: { ...event.payload, task_id: taskId },
    recorded_at: event.recorded_at ?? new Date().toISOString() };
  const validation = options.validateProspectiveEvent({ store, member, event: input });
  if (validation?.ok === false) {
    const { reason, ...detail } = validation.detail;
    fail(validation.code, reason, detail);
  }
  const { records, marks } = projectTodoTaskDiagrams(member.plan_scoped?.events);
  const latest = (input.kind === 'diagrams_recorded' ? records : marks).get(taskId);
  const { task_id: _taskId, ...payload } = input.payload;
  if (latest !== undefined && Object.entries(payload).every(([key, value]) => isDeepStrictEqual(latest[key], value))) {
    return { unchanged: true, target_event_digest: latest.event_digest };
  }
  return appendPlanScopedEvent({ repoRoot, member, assertHeld, options, input });
}

const CONNECTION_REMOVE_REASONS = new Set(['target_retired', 'target_removed', 'target_content_changed', 'target_reopened']);
const connectionRefOk = (ref) => ['project_id', 'plan_key', 'task_id'].every((key) => typeof ref?.[key] === 'string' && ref[key] !== '');

/**
 * s1 (dfd-todo-connections.md "Task 接続 resolution"): write "settled" / "removed" into the waiting tasks' task 接続 on
 * ONE waiting chart (`repoRoot`), under that chart's own lock. Each change is
 * `{from: target ref, to: waiting task ref, change: {kind: 'settled', evidence: {event_digest, recorded_at?, actor?}}
 * | {kind: 'removed', reason: <machine reason>, target_event_digest?}, actor, now}`.
 * Records reuse the schedule payloads: `connection_resolved.evidence` / `connection_removed.reason` hold canonical JSON text.
 * Per change `status`: applied | already (same end exists; the first one wins) | no_edge (no live edge from -> to, or a
 * settle after a removal) | failed (+reason). Idempotent, so a retry replays to the same state. A removal supersedes a
 * settle. Never throws: a locked, unwritable or unreadable chart answers `failed` for every change.
 */
export async function applyTodoConnectionChanges(options = {}) {
  const changes = Array.isArray(options.changes) ? options.changes : [];
  const answer = (change, status, extra = {}) => ({ from: change?.from ?? null, to: change?.to ?? null, status, ...extra });
  const failedAll = (error) => ({ results: changes.map((change) => answer(change, 'failed', {
    reason: error?.detail?.reason ?? error?.code ?? String(error?.message ?? error) })) });
  try {
    const repoRoot = path.resolve(options.repoRoot ?? process.cwd());
    return await withLock(repoRoot, async (assertHeld) => {
      const store = await readTodoStoreLocked({
        repoRoot, forWrite: true, now: options.now, assertHeld,
        repairContext: { assertHeld, actor: options.actor ?? changes[0]?.actor ?? 'lattice',
          recordedAt: new Date(options.now ?? Date.now()).toISOString() },
      });
      const results = [];
      for (const change of changes) {
        try {
          const { from, to, change: end } = change;
          const evidence = end?.evidence;
          const actor = change.actor ?? options.actor;
          if (['host', 'session', 'agent'].some((key) => typeof actor?.[key] !== 'string') || !connectionRefOk(from) || !connectionRefOk(to)
            || !((end?.kind === 'settled' && typeof evidence?.event_digest === 'string' && evidence.event_digest !== '')
              || (end?.kind === 'removed' && CONNECTION_REMOVE_REASONS.has(end.reason)))) {
            results.push(answer(change, 'failed', { reason: 'change_invalid' }));
            continue;
          }
          const member = store.members.find(({ plan }) => plan.project_id === to.project_id && plan.plan_key === to.plan_key);
          const edge = member === undefined ? undefined : projectTodoCrossPlanDependencies([member]).find((entry) => (
            entry.from.project_id === from.project_id && entry.from.plan_key === from.plan_key
            && entry.from.task_id === from.task_id && entry.to.task_id === to.task_id
            && entry.from.project_id !== entry.to.project_id));
          if (edge === undefined) { results.push(answer(change, 'no_edge')); continue; }
          const ended = edge.resolution?.kind;
          if (ended === end.kind || (ended === 'removed')) {
            // settle after removal has no edge to settle; the same end again is already written.
            results.push(answer(change, ended === end.kind ? 'already' : 'no_edge', { event_digest: edge.event_digest }));
            continue;
          }
          const recordedAt = new Date(change.now ?? options.now ?? Date.now()).toISOString();
          const payload = end.kind === 'settled'
            ? { target_event_digest: edge.event_digest, evidence: JSON.stringify({ event_digest: evidence.event_digest,
              recorded_at: evidence.recorded_at ?? null, actor: evidence.actor ?? null }) }
            : { target_event_digest: edge.event_digest, reason: JSON.stringify({ reason: end.reason,
              ...(end.target_event_digest === undefined ? {} : { target_event_digest: end.target_event_digest }) }) };
          const written = await appendPlanScopedEvent({ repoRoot, member, assertHeld,
            input: { kind: end.kind === 'settled' ? 'connection_resolved' : 'connection_removed', actor,
              recorded_at: recordedAt, payload } });
          pushPlanScopedEvent(member.plan_scoped, written.event);
          results.push(answer(change, 'applied', { event_digest: written.event.event_digest }));
        } catch (error) {
          results.push(answer(change, 'failed', { reason: error?.detail?.reason ?? error?.code ?? String(error?.message ?? error) }));
        }
      }
      return { results };
    });
  } catch (error) {
    return failedAll(error);
  }
}

export async function appendTodoEvent(options = {}) {
  return withTodoOperation(options, appendTodoEventUnderOperation);
}

async function appendTodoEventUnderOperation(options) {
  requireWriter(options.writer, 'g5-authoring');
  if (typeof options.validateProspectiveEvent !== 'function') {
    throw new TypeError('appendTodoEvent requires a Plan-supplied validateProspectiveEvent');
  }
  // D4: the optional note rides on a done only, and is checked with the note contract before anything is written,
  // so a bad note never commits the done.
  const note = options.note ?? null;
  if (note !== null) {
    const probe = { schema: TODO_NOTE_EVENT_SCHEMA, project_id: 'probe', plan_key: 'probe', task_id: 'probe', plan_version: 'v1',
      sequence: 1, previous_digest: null, actor: options.event.actor,
      recorded_at: options.event.recorded_at ?? new Date().toISOString(), body: note?.body, supersedes: null, event_digest: '' };
    probe.event_digest = todoSelfDigest(probe, 'event_digest');
    if (options.event.kind !== 'done' || !exactRecord(note, ['body']) || !validateTodoNoteEvent(probe)) {
      throw new TypeError('appendTodoEvent note invalid');
    }
  }
  const repoRoot = path.resolve(options.repoRoot ?? process.cwd());
  const committed = await withLock(repoRoot, async (assertHeld) => {
    const store = await readTodoStoreLocked({
      repoRoot, forWrite: true, now: options.now, assertHeld, bypassCachePlanKeys: [options.planKey],
      repairContext: { assertHeld, actor: options.event.actor,
        recordedAt: options.event.recorded_at ?? new Date().toISOString() },
    });
    const member = store.members.find(({ descriptor }) => descriptor.plan_key === options.planKey);
    if (!member) {
      await assertTodoPlanNotArchived({ repoRoot, planKey: options.planKey });
      fail('STORE_INCONSISTENT', 'plan_not_active');
    }
    // planへ帰属するeventは別chainへ積む。task状態もPhase状態も直接は動かさないので、
    // replay・snapshot・manifestへは触れない——lifecycle journalのheadを進めるのは
    // 「作業が進んだ」の意味であり、方式選択や依存接続でそこを動かすと意味がずれる。
    if (TODO_PLAN_SCOPED_EVENT_KINDS.includes(options.event.kind)) {
      if (options.event.kind === 'cross_plan_dependency') {
        validateCrossPlanDependencyTransition(store, member, options.event, { foreignFrom: true });
      }
      if (options.event.kind === 'cross_plan_dependency_removed') {
        const digest = options.event.payload.target_event_digest;
        const events = member.plan_scoped?.events ?? [];
        const target = events.find((entry) => entry.kind === 'cross_plan_dependency'
          && entry.event_digest === digest);
        if (target === undefined) {
          fail('DEPENDENCY_NOT_FOUND', 'cross_plan_dependency_not_found', { target_event_digest: digest });
        }
        if (events.some((entry) => entry.kind === 'cross_plan_dependency_removed'
          && entry.payload.target_event_digest === digest)) {
          fail('DEPENDENCY_INVALID', 'cross_plan_dependency_already_removed', { target_event_digest: digest });
        }
      }
      const event = options.event.kind === 'connection_added'
        ? { ...options.event, payload: { ...options.event.payload,
          task_id: resolveCanonicalTaskId(member.plan, options.event.payload.task_id) } }
        : options.event;
      if (event.kind === 'diagrams_recorded' || event.kind === 'diagrams_needed') {
        return { cross_plan_repairs: store.cross_plan_repairs, ...await appendDiagramEvent({
          repoRoot, store, member, assertHeld, options, event }) };
      }
      const unchanged = validateConnectionTransition(member, event);
      if (unchanged !== null) return { cross_plan_repairs: store.cross_plan_repairs, ...unchanged };
      return { cross_plan_repairs: store.cross_plan_repairs, ...await appendPlanScopedEvent({
        repoRoot, member, assertHeld, options,
        input: { ...event, recorded_at: event.recorded_at ?? new Date().toISOString() },
      }) };
    }
    const input = resolveTargetedEvent({
      ...options.event,
      task_id: resolveCanonicalTaskId(member.plan, options.event.task_id),
      recorded_at: options.event.recorded_at ?? new Date().toISOString(),
    }, member);
    const event = nextEvent(input, member);
    if ((event.kind === 'start' && event.payload.start_mode === 'historical_import')
      || (event.kind === 'done' && event.payload.done_mode === 'historical_import')) {
      fail('STORE_WRITE_CONFLICT', 'historical_import_writer_required');
    }
    // Validate the prospective history, including hard evidence and transitions, before any write.
    const validation = options.validateProspectiveEvent({ store, member, event });
    if (validation?.ok === false) {
      const { reason, ...detail } = validation.detail;
      fail(validation.code, reason, detail);
    }
    if (validation?.ok !== true) throw new TypeError('prospective validator must return an ok result');
    // k4 (ADR 0204): the prospective replay validates the transition; no evidence or import source is read back (descriptor shape only).
    replay(member.plan, [...member.journal.events, event], {
      now: options.now ? new Date(options.now) : new Date(),
      verifyEvidence: structuralEvidenceVerifier(store.manifest),
      verifyImportSource: structuralImportSourceVerifier,
    });
    if (options.materializedEvidence !== null && options.materializedEvidence !== undefined) {
      const asset = options.materializedEvidence;
      const descriptor = event.kind === 'done' ? event.payload.evidence : null;
      if (!exactRecord(asset, ['ref', 'bytes']) || !Buffer.isBuffer(asset.bytes)
        || descriptor === null || asset.ref !== descriptor.path
        || !asset.ref.startsWith(`${STORE_ROOT_REF}/evidence/`)
        || sha256Bytes(asset.bytes) !== descriptor.content_digest) {
        throw new TypeError('materialized evidence input invalid');
      }
      // prospective replayが成立した後、journalより先に実体を同じstore lock内へ置く。
      // content-addressed pathなので再試行と同文面の並行要求も同じbytesへ収束する。
      await atomicWrite(path.resolve(repoRoot, asset.ref), asset.bytes);
    }
    const eventBytes = canonicalLine(event);
    const activeRef = member.descriptor.journal_ref;
    const activeAbsolute = path.resolve(repoRoot, activeRef);
    // A holder that lost its lock while suspended must not overwrite the new owner's journal.
    await assertHeld();
    if (member.journal.activeBytes.length + eventBytes.length > TODO_LIMITS.journalSegmentBytes) {
      const activeEvents = member.journal.segments.at(-1).events;
      const previousSegmentDigest = member.journal.segments.length > 1
        ? member.journal.segments.at(-2).events.at(-1).event_digest : '0'.repeat(64);
      const segmentDigest = sha256Bytes(member.journal.activeBytes);
      const name = `${String(activeEvents[0].sequence).padStart(12, '0')}-${String(activeEvents.at(-1).sequence).padStart(12, '0')}-${previousSegmentDigest}-${segmentDigest}.jsonl`;
      await atomicWrite(path.join(path.dirname(activeAbsolute), 'sealed', name), member.journal.activeBytes);
      await publishTodoOperation(options, activeAbsolute, eventBytes, 'event', [event]);
    } else {
      await publishTodoOperation(options, activeAbsolute, Buffer.concat([member.journal.activeBytes, eventBytes]), 'event', [event]);
    }
    await protocolStage(options, 'event_journal_published');
    const tasks = replay(member.plan, [...member.journal.events, event], {
      now: options.now ? new Date(options.now) : new Date(),
      verifyEvidence: structuralEvidenceVerifier(store.manifest),
      verifyImportSource: structuralImportSourceVerifier,
    });
    const snapshot = snapshotFor(member.plan, [...member.journal.events, event], tasks);
    await atomicWrite(path.resolve(repoRoot, member.descriptor.snapshot_ref), canonicalLine(snapshot));
    await protocolStage(options, 'event_snapshot_published');
    member.descriptor.journal_head_digest = event.event_digest;
    store.manifest.manifest_digest = todoSelfDigest(store.manifest, 'manifest_digest');
    await atomicWrite(path.resolve(repoRoot, MANIFEST_REF), canonicalLine(store.manifest));
    await protocolStage(options, 'event_manifest_published');
    // snapshot artifactの形式(v1/v2)はplanのschemaで決まったまま変えない。呼び出し側
    // (todo-cli.mjsのphaseMutation・done advisory)がPhase状態(暗黙のterminal-audit含む)を
    // 見るための導出ビューは、snapshotと分けてここで別途返す。
    const phases = projectPhaseStates(member.plan, [...member.journal.events, event],
      new Map(tasks.map((task) => [task.task_id, task])));
    return { event, snapshot, plan: member.plan, phases, cross_plan_repairs: store.cross_plan_repairs };
  });
  if (note === null) return { ...committed, note_event: null };
  // Reached only when the done committed. shortcut: appendTodoNote runs unscoped (not an effect of the caller's operation),
  // so a crash between the two leaves a done without its note; upgrade when the operation layer can carry two effects.
  const note_event = await appendTodoNote({ repoRoot, projectId: committed.plan.project_id,
    planKey: options.planKey, planVersion: committed.plan.plan_version, taskId: committed.event.task_id,
    actor: committed.event.actor, recordedAt: committed.event.recorded_at, body: note.body,
    supersedes: null, eligibleSupersedes: [] });
  return { ...committed, note_event };
}

/**
 * plan-scoped chainへ1件積む（ob03）。
 *
 * lifecycle journalとは独立したsequenceとhash chainを持つ。`member_heads`の
 * `through_sequence`／`journal_head_digest`は**task chainだけ**を指し続ける——
 * 「この planの lifecycleがどこまで進んだか」という意味を、方式の宣言で動かさない
 * （合成すると型も値域も同じまま意味だけずれ、消費者はexact検証を通してしまう）。
 */
export function buildPlanScopedEvent(member, input) {
  const previous = member.plan_scoped.events.at(-1) ?? null;
  const event = {
    schema: 'lattice.todo_event.v3',
    project_id: member.plan.project_id,
    plan_key: member.plan.plan_key, plan_version: member.plan.plan_version,
    // chainの先頭は sequence 0（`verifyLinearHashChain`は sequence 0 ⟺ previous_digest null を
    // genesis束縛として検証する）。lifecycle journalのsequenceとは独立に数える。
    sequence: previous === null ? 0 : previous.sequence + 1,
    previous_digest: previous?.event_digest ?? null,
    kind: input.kind, task_id: null, phase_id: null,
    actor: input.actor, recorded_at: input.recorded_at,
    provenance: input.provenance ?? null, payload: input.payload, event_digest: '',
  };
  event.event_digest = todoSelfDigest(event, 'event_digest');
  if (!validateTodoEvent(event)) throw new TypeError('todo event input violates its declared schema');
  return event;
}

/**
 * s1-seal: append one event to an in-memory chain, sealing the active bytes first when the event would push them past
 * a segment. Sealed segments stay pending in `chain.sealed` until `writePlanScopedChain` writes them.
 */
export function pushPlanScopedEvent(chain, event) {
  const bytes = canonicalLine(event);
  if (bytes.length > TODO_LIMITS.journalSegmentBytes) {
    // No segment can hold it, so no reader could read it back.
    fail('STORE_WRITE_REFUSED', 'plan_scoped_event_exceeds_segment', {
      ref: chain.ref, limit: TODO_LIMITS.journalSegmentBytes,
    });
  }
  if (chain.activeBytes.length > 0 && chain.activeBytes.length + bytes.length > TODO_LIMITS.journalSegmentBytes) {
    const count = chain.activeBytes.reduce((lines, byte) => lines + (byte === 0x0a ? 1 : 0), 0);
    const active = chain.events.slice(-count);
    const previous = chain.events.at(-count - 1)?.event_digest ?? '0'.repeat(64);
    const sequence = (value) => String(value).padStart(12, '0');
    chain.sealed = [...(chain.sealed ?? []), {
      name: `${sequence(active[0].sequence)}-${sequence(active.at(-1).sequence)}-${previous}-${sha256Bytes(chain.activeBytes)}.jsonl`,
      bytes: chain.activeBytes,
    }];
    chain.activeBytes = bytes;
  } else {
    chain.activeBytes = Buffer.concat([chain.activeBytes, bytes]);
  }
  chain.events = [...chain.events, event];
}

/** Copy a chain so a staged change never touches the read one. */
export function stagePlanScopedChain(chain) {
  return { ...chain, events: [...chain.events], sealed: [...(chain.sealed ?? [])] };
}

/**
 * Pending sealed segments first, then the active file. The first pending segment holds the bytes already active, so a
 * crash in between reads identically (redundant active). `fresh`: a not-yet-active version clears earlier attempts.
 */
export async function writePlanScopedChain(repoRoot, chain, { fresh = false } = {}) {
  const directory = path.resolve(repoRoot, path.dirname(chain.ref), PLAN_SCOPED_SEALED_DIRECTORY);
  if (fresh) await rm(directory, { recursive: true, force: true });
  for (const { name, bytes } of chain.sealed ?? []) await atomicWrite(path.join(directory, name), bytes);
  chain.sealed = [];
  const absolute = path.resolve(repoRoot, chain.ref);
  if (chain.events.length === 0) await rm(absolute, { force: true });
  else await atomicWrite(absolute, chain.activeBytes);
}

async function appendPlanScopedEvent({ repoRoot, member, input, assertHeld, options = {} }) {
  await ensurePlanScopedBuffers(repoRoot, member);
  const event = buildPlanScopedEvent(member, input);
  const chain = stagePlanScopedChain(member.plan_scoped);
  pushPlanScopedEvent(chain, event);
  await assertHeld();
  const edge = input.kind === 'cross_plan_dependency_removed'
    ? member.plan_scoped.events.find((e) => e.event_digest === input.payload.target_event_digest)?.payload : input.payload;
  await publishTodoOperation(options, path.resolve(repoRoot, chain.ref), chain.activeBytes, 'event', [event], {
    edge, publish: () => writePlanScopedChain(repoRoot, chain),
  });
  const { events } = chain;
  return {
    event, plan: member.plan, snapshot: member.snapshot,
    plan_scoped_head_digest: event.event_digest,
    coordination: projectTodoCoordination(events) ?? member.coordination ?? null,
  };
}

/**
 * edge-carry: a successor's plan-scoped chain starts with the predecessor's live incoming connections, so a revision
 * no longer drops them. `to` and a same-plan `from` follow the genesis task_migration onto the successor topology; a
 * removed endpoint, a self edge or a duplicate after mapping drops the edge; any other `from` stays as recorded (its
 * own plan's revision is the u03 repair's, another chart's is Plan's). Actor, time and provenance stay the
 * connection's, so the bytes depend only on the predecessor chain and the successor and a resumed transaction rebuilds
 * them. The latest diagram set and mark of each kept task travel the same way; `addedMarks`
 * (`{marks: [{task_id, reason}], actor, recorded_at, provenance}`) marks the tasks this revision adds. Coordination declarations are not copied (read-time inheritance, a35).
 */
export function carriedPlanScopedChain(store, previous, plan, journalRef, taskMigration, addedMarks = null) {
  // s1: an edge the Store ended (settled / removed) is not carried, as for a schedule 接続: it must not block again.
  const live = new Set(projectTodoCrossPlanDependencies(store.members).filter(({ resolution }) => resolution === null)
    .map(({ event_digest: digest }) => digest));
  const ids = new Map(taskMigration.map(({ from_task_id: from, to_task_id: to }) => [from, to]));
  const carry = (ref) => {
    if (ref.project_id !== plan.project_id || ref.plan_key !== plan.plan_key) return ref;
    const taskId = ids.get(ref.task_id);
    return taskId === undefined || taskId === 'removed' ? null
      : { ...ref, task_id: taskId, expected_topology_digest: plan.topology_digest };
  };
  const successor = { plan, plan_scoped: {
    ref: planScopedJournalRef(journalRef), events: [], activeBytes: Buffer.alloc(0), sealed: [] } };
  const seen = new Set();
  for (const event of previous.plan_scoped?.events ?? []) {
    if (event.kind !== 'cross_plan_dependency' || !live.has(event.event_digest)) continue;
    const from = carry(event.payload.from); const to = carry(event.payload.to);
    if (from === null || to === null || mergedTaskKey(from) === mergedTaskKey(to)) continue;
    const key = `${mergedTaskKey(from)}\0${mergedTaskKey(to)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const carried = buildPlanScopedEvent(successor, { kind: event.kind, actor: event.actor,
      recorded_at: event.recorded_at, provenance: event.provenance,
      payload: { from, to, reason: event.payload.reason } });
    pushPlanScopedEvent(successor.plan_scoped, carried);
  }
  // m1: the declaration travels with the plan, so a read of this version finds it in its own chain instead of walking every
  // retained predecessor (a plan declared 975 revisions ago opened all 1,649 compact records per read).
  if (previous.coordination) {
    const { mode, reason, declared_by: actor, declared_at: recordedAt } = previous.coordination;
    pushPlanScopedEvent(successor.plan_scoped, buildPlanScopedEvent(successor, { kind: 'coordination_mode', actor,
      recorded_at: recordedAt, provenance: null, payload: { mode, reason } }));
  }
  // 接続: only the schedule connections still open travel; a settled or removed one equals no connection.
  for (const entry of projectTodoScheduleConnections(previous.plan_scoped?.events ?? [])) {
    const taskId = ids.get(entry.task_id);
    if (entry.state !== 'open' || taskId === undefined || taskId === 'removed') continue;
    pushPlanScopedEvent(successor.plan_scoped, buildPlanScopedEvent(successor, { kind: 'connection_added',
      actor: entry.actor, recorded_at: entry.since, provenance: entry.provenance,
      payload: { task_id: taskId, to: { kind: 'schedule', id: entry.ref }, reason: entry.reason } }));
  }
  const push = (input) => pushPlanScopedEvent(successor.plan_scoped, buildPlanScopedEvent(successor, input));
  const { records, marks } = projectTodoTaskDiagrams(previous.plan_scoped?.events);
  for (const [kind, entries] of [['diagrams_needed', marks], ['diagrams_recorded', records]]) {
    for (const [oldId, { actor, recorded_at: recordedAt, provenance, event_digest: _digest, ...payload }] of entries) {
      const taskId = ids.get(oldId);
      if (taskId === undefined || taskId === 'removed') continue;
      push({ kind, actor, recorded_at: recordedAt, provenance, payload: { task_id: taskId, ...payload } });
    }
  }
  for (const { task_id: taskId, reason } of addedMarks?.marks ?? []) {
    push({ kind: 'diagrams_needed', actor: addedMarks.actor, recorded_at: addedMarks.recorded_at,
      provenance: addedMarks.provenance, payload: { task_id: taskId, reason } });
  }
  return successor.plan_scoped;
}

/** Written before the manifest switch; the version is not active yet, so a retry rewrites it from the current predecessor. */
export async function writeCarriedPlanScopedChain(repoRoot, chain) {
  await writePlanScopedChain(repoRoot, { ...chain, sealed: [...(chain.sealed ?? [])] }, { fresh: true });
}
