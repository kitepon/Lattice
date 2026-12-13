// Store replay: phase projection and the lifecycle replay that derives task state from the journal.
// Part of the Store split (Issue #350); src/todo-store.mjs re-exports the public surface.
import { TODO_PLAN_SCOPED_EVENT_KINDS, canonicalizeTodoArtifact, isStrictTodoTimestamp, validateTodoImportSource } from './todo-contracts.mjs';
import { isFinishedTodoTaskState, isPhaselessTodoPlanSchema, stepTodoReopenedPending } from './todo-store-view.mjs';
import { fail, resolveCanonicalTaskId } from './todo-store-base.mjs';

function taskState(taskId) {
  return { task_id: taskId, status: 'pending', started_at: null, done_at: null, blocked_reason: null,
    evidence: null, evidence_unverified: false, imported: false, test_result: null };
}

function emptyPhaseState(phaseId) {
  return { phase_id: phaseId, status: 'locked', review_event_digest: null,
    decision_event_digest: null, decision_evidence: null };
}

// phase無しplan(todo_plan.v1/v2/v3)の終端に暗黙で挿入する予約Phase(ADR 0147)。全taskが
// doneになっても、この暗黙Phaseのaccept(review→evidence束縛accept)が記録されるまでplanを
// 「閉じた」ことにさせない——既存のPhase gate機構(review/accept/evidence slot/journal event)を
// そのまま再利用し、新しい状態機械を増やさない(ADR 0147裁定2)。phase_idはtask/plan由来の識別子
// と衝突しない予約名として固定する。
export const TERMINAL_AUDIT_PHASE_ID = 'terminal-audit';

function terminalAuditPhase() {
  return { phase_id: TERMINAL_AUDIT_PHASE_ID, title: '終端重監査', gate_policy: 'terminal-audit',
    predecessor_phase_ids: [], required_evidence_slots: ['terminal-audit'] };
}

// v4/v5はplan.phasesをそのまま使う。phase無しplan(v1/v2/v3)は暗黙のterminal-audit Phase
// 1つだけを持つものとして扱う(所属taskは常にそのplanの全task)。derivedPhaseStatus・
// projectPhaseStates・replayのphase event検証が同じ一覧を見るよう、この関数だけに集約する。
function phasesOf(plan) {
  return isPhaselessTodoPlanSchema(plan.schema) ? [terminalAuditPhase()] : plan.phases;
}

// 終端監査Phaseの定義(required_evidence_slotsを含む)はterminalAuditPhase()の中だけに在り、
// store外からは読めなかった。todo-status側で再導出すると「終端監査が何を要求するか」の定義が
// 二重化するので、phasesOfをそのまま公開して定義の正本を1つに保つ。
// 返るのは呼び手が渡したplan自身のphases(またはその場で作る暗黙Phase)であり、新たな内部状態は
// 露出しない。
export function todoPhaseDefinitions(plan) {
  return phasesOf(plan);
}

/**
 * planの調整方式の宣言を投影する（ob03・オーナー裁定C①）。
 *
 * 最後の`coordination_mode` eventが現在の宣言で、1件も無ければ未宣言（null）である。
 * 未宣言は「witnessで行くと決めた」でも「会話で行くと決めた」でもなく、**まだ選んでいない**。
 * 「誰が選んだか」はeventのactorが持つ——witnessが全planの暗黙義務だった時に帰属が無く、
 * 正確な案内が素通りされたことへの是正なので、帰属を落とすとこの機構の意味が消える。
 *
 * 宣言はdispatchを変えない。未宣言でもready frontierは通常どおり出る（ADR 0160・ob04）。
 */
export function projectTodoCoordination(events) {
  const declaration = [...events].reverse()
    .find((event) => event.kind === 'coordination_mode');
  if (declaration === undefined) return null;
  return {
    mode: declaration.payload.mode,
    reason: declaration.payload.reason,
    declared_by: declaration.actor,
    declared_at: declaration.recorded_at,
    event_digest: declaration.event_digest,
  };
}

function derivedPhaseStatus(plan, taskStates, phaseStates, phaseId) {
  const state = phaseStates.get(phaseId);
  // ADR 0148: closed_unauditedも他の終端状態と同じく確定済みとして扱う。ここへ足さないと、
  // 全taskがdone(＝構造的にgate_ready)のままなので、以後の呼び出しで毎回gate_readyへ
  // 再導出されてしまい、記録した「監査なしで閉じた」がgantt折り畳み・phase_accept_dependencies
  // 判定の上で一瞬で消える。
  if (['reviewing', 'accepted', 'rejected', 'closed_unaudited'].includes(state.status)) return state.status;
  const phase = phasesOf(plan).find((entry) => entry.phase_id === phaseId);
  if (!phase.predecessor_phase_ids.every((id) => phaseStates.get(id)?.status === 'accepted')) return 'locked';
  // 暗黙のterminal-audit Phaseはtask側にphase_idフィールドが無い(v1/v2/v3にはそもそも
  // 存在しない)ため、所属taskをフィルタで絞らずplan全taskとして扱う。
  const tasks = phaseId === TERMINAL_AUDIT_PHASE_ID && isPhaselessTodoPlanSchema(plan.schema)
    ? plan.tasks : plan.tasks.filter((entry) => entry.phase_id === phaseId);
  // retiredは「実行されないまま閉じた」工程であり、Phase完了の妨げにしない（全taskがretiredのPhaseも閉じられる）
  return tasks.every((entry) => ['done', 'retired'].includes(taskStates.get(entry.task_id)?.status)) ? 'gate_ready' : 'active';
}

export function projectPhaseStates(plan, events, taskStates) {
  const phases = phasesOf(plan);
  const states = new Map(phases.map(({ phase_id }) => [phase_id, emptyPhaseState(phase_id)]));
  for (const event of events) {
    if (event.schema === 'lattice.todo_event.v4') {
      for (const migration of event.phase_state_migration) {
        if (migration.state_policy === 'carry') {
          Object.assign(states.get(migration.phase_id), structuredClone(migration.state));
        }
      }
    } else if (event.kind === 'phase_review') {
      const state = states.get(event.phase_id);
      state.status = 'reviewing'; state.review_event_digest = event.event_digest;
      state.decision_event_digest = null; state.decision_evidence = null;
    } else if (event.kind === 'phase_accept') {
      const state = states.get(event.phase_id);
      state.status = 'accepted'; state.decision_event_digest = event.event_digest;
      state.decision_evidence = event.payload.decision_evidence ?? null;
    } else if (event.kind === 'phase_reject') {
      const state = states.get(event.phase_id);
      state.status = 'rejected'; state.decision_event_digest = event.event_digest;
      state.decision_evidence = event.payload.decision_evidence ?? null;
    } else if (event.kind === 'phase_close_unaudited') {
      // ADR 0148: 監査していないので証拠(decision_evidence)は残さない。理由はevent payload
      // 自身(decision_event_digestで指せるこの event)に記録済みで、accept/rejectと違い
      // ここに複製しない。
      const state = states.get(event.phase_id);
      state.status = 'closed_unaudited'; state.decision_event_digest = event.event_digest;
      state.decision_evidence = null;
    } else if (event.kind === 'phase_reopen') {
      Object.assign(states.get(event.phase_id), emptyPhaseState(event.phase_id));
    }
  }
  for (const phase of phases) {
    const state = states.get(phase.phase_id);
    state.status = derivedPhaseStatus(plan, taskStates, states, phase.phase_id);
  }
  return [...states.values()].sort((left, right) => left.phase_id.localeCompare(right.phase_id));
}

function localPredecessors(plan, taskId) {
  const result = [];
  for (const edge of plan.hard_dependencies) {
    if (edge.to.project_id === plan.project_id && edge.to.plan_key === plan.plan_key && edge.to.task_id === taskId
      && edge.from.project_id === plan.project_id && edge.from.plan_key === plan.plan_key) result.push(edge.from.task_id);
  }
  for (const join of plan.joins) {
    if (join.before.project_id === plan.project_id && join.before.plan_key === plan.plan_key && join.before.task_id === taskId) {
      for (const after of join.after) if (after.project_id === plan.project_id && after.plan_key === plan.plan_key) result.push(after.task_id);
    }
  }
  return [...new Set(result)];
}

function localSuccessors(plan, taskId) {
  return plan.tasks.map(({ task_id }) => task_id).filter((candidate) => localPredecessors(plan, candidate).includes(taskId));
}

export const CARRY_STATE_POLICIES = ['carry', 'carry_reconciled_metadata', 'acquire_phase'];

/** s5: the tasks a genesis carries open, once per event (replay asks for every task of the plan; a scan each was quadratic). */
const carriedOpenByGenesis = new WeakMap();
function genesisCarriedOpen(event) {
  let tasks = carriedOpenByGenesis.get(event);
  if (tasks === undefined) {
    tasks = new Set((event.state_migration ?? []).filter((migration) => CARRY_STATE_POLICIES.includes(migration.state_policy)
      && ['in-progress', 'blocked'].includes(migration.state?.status)).map((migration) => migration.to_task_id));
    carriedOpenByGenesis.set(event, tasks);
  }
  return tasks;
}

/**
 * retract-anyone (A3, Ludmila 2026-11-12): the digest of the event that last made the task in-progress, or null.
 * One rule for replay and resolveTodoStartRetractionBinding. A revision genesis carrying the task open binds it.
 */
function stepStartBinding(binding, event, taskId) {
  if (event.kind === 'plan_genesis') return genesisCarriedOpen(event).has(taskId) ? event.event_digest : binding;
  if (event.task_id !== taskId) return binding;
  if (event.kind === 'start' || (event.kind === 'reopen' && event.payload.to_status === undefined)) return event.event_digest;
  if (['done', 'retire', 'start_retracted', 'reopen'].includes(event.kind)) return null;
  return binding;
}

export function replay(plan, events, { verifyEvidence, verifyImportSource } = {}) {
  const states = new Map(plan.tasks.map(({ task_id }) => [task_id, taskState(task_id)]));
  const phaseStates = new Map(phasesOf(plan).map(({ phase_id }) => [phase_id, emptyPhaseState(phase_id)]));
  const doneDigest = new Map();
  const completion = new Map();
  const authoredStartBindings = new Map();
  // retract-anyone (B2): tasks reopened to unstarted; their start skips only the v4 own-phase check.
  const reopenedPending = new Set();
  const bind = (event, taskId = event.task_id) => {
    const next = stepStartBinding(authoredStartBindings.get(taskId) ?? null, event, taskId);
    if (next === null) authoredStartBindings.delete(taskId); else authoredStartBindings.set(taskId, next);
  };
  // hard証拠検証は即時でなくreplay完了後、まだ現在状態を支えている記述子だけへ行う。
  // reopen・再doneで差し替えられた古いdoneが指すblobは一度もcommitされないままGCで消え得るし、
  // 履歴の完全性はevent_digest鎖が既に持つ。即時検証だと消えたblobを指す過去eventが
  // storeを恒久的に書き込み不能へ落とす（2026-08-22実被弾: reopen済み旧doneのdangling blob）。
  const pendingVerifications = new Map();
  const importedGenesis = events[0]?.payload.historical_import === true;
  for (const event of events) {
    if (event.project_id !== plan.project_id || event.plan_key !== plan.plan_key || event.plan_version !== plan.plan_version) {
      fail('STORE_CORRUPT', 'journal_identity_mismatch');
    }
    if (!isStrictTodoTimestamp(event.recorded_at)) fail('STORE_CORRUPT', 'timestamp_invalid');
    // u03 A4/A5: order is the sequence + hash chain; recorded_at is a shown fact, never an integrity key.
    if (event.kind === 'plan_genesis') {
      if (event.payload.plan_digest !== plan.plan_digest || event.payload.topology_digest !== plan.topology_digest
        || event.payload.predecessor_plan_digest !== plan.predecessor_plan_digest) {
        fail('STORE_INCONSISTENT', 'genesis_plan_binding_mismatch');
      }
      if (['lattice.todo_event.v2', 'lattice.todo_event.v4'].includes(event.schema)) {
        const projected = event.state_migration.map(({ from_task_id, to_task_id }) => ({
          from_task_id, to_task_id,
        }));
        if (canonicalizeTodoArtifact(projected) !== canonicalizeTodoArtifact(event.payload.task_migration)) {
          fail('STORE_INCONSISTENT', 'genesis_migration_projection_mismatch');
        }
        const activeTargets = event.state_migration
          .filter(({ to_task_id }) => to_task_id !== 'removed').map(({ to_task_id }) => to_task_id);
        if (new Set(activeTargets).size !== activeTargets.length
          || activeTargets.some((taskId) => !states.has(taskId))) {
          fail('STORE_INCONSISTENT', 'genesis_migration_target_invalid');
        }
        for (const migration of event.state_migration) {
          // acquire_phaseもcarry系(状態を完全に持ち越す)。ADR 0147裁定4のPhase獲得はdoneを
          // 保つことが目的であり、ここで除外するとreplayが状態を復元しない。
          if (!CARRY_STATE_POLICIES.includes(migration.state_policy)) continue;
          const state = states.get(migration.to_task_id);
          Object.assign(state, structuredClone(migration.state), { evidence_unverified: false });
          if (state.evidence !== null) {
            const evidence = state.evidence;
            const context = { plan_key: plan.plan_key, task_id: migration.to_task_id,
              event_digest: event.event_digest };
            // importedは完了の来歴であって現在のdescriptor型ではない。promotion後の
            // imported doneは通常evidenceを持つため、descriptor自身から検証器を選ぶ。
            if (validateTodoImportSource(evidence)) {
              if (verifyImportSource) {
                pendingVerifications.set(`task:${migration.to_task_id}`, () => verifyImportSource(evidence, context));
              }
            } else if (verifyEvidence) {
              pendingVerifications.set(`task:${migration.to_task_id}`, () => verifyEvidence(evidence, context));
            }
          }
          if (state.status === 'done') {
            doneDigest.set(migration.to_task_id, event.event_digest);
            completion.set(migration.to_task_id, state.imported
              ? { mode: 'historical_import', completed_at: state.done_at ?? 'unknown_requires_evidence' }
              : { mode: 'authored', completed_at: state.done_at });
          }
        }
        if (event.schema === 'lattice.todo_event.v4') {
          for (const migration of event.phase_state_migration) {
            if (migration.state_policy === 'carry') {
              Object.assign(phaseStates.get(migration.phase_id), structuredClone(migration.state));
            }
          }
        }
        for (const taskId of states.keys()) bind(event, taskId);
      }
      continue;
    }
    // planへ帰属するkindは別chain(plan-scoped.jsonl)へ積むので、通常はここへ来ない。
    // 来た場合(旧形式のstoreや将来の移行)でもtask状態へ触れさせない——下の
    // states.get(event.task_id)がnullを引いてevent_task_missingで落ちるのを防ぐ。
    if (TODO_PLAN_SCOPED_EVENT_KINDS.includes(event.kind)) continue;
    if (event.kind.startsWith('phase_')) {
      // phaseStatesはphasesOf(plan)から作られる(v4/v5なら実Phase、それ以外なら暗黙の
      // terminal-audit Phaseだけ)。`has`判定だけで両方の場合を賄えるので、schemaでの
      // 事前分岐は不要——phase無しplanは予約phase_id以外を宣言していないため、任意の
      // phase_idを名乗るevent_phase_missingでの拒否は従来どおり効く。
      if (!phaseStates.has(event.phase_id)) {
        fail('STORE_INCONSISTENT', 'event_phase_missing');
      }
      const state = phaseStates.get(event.phase_id);
      const currentStatus = derivedPhaseStatus(plan, states, phaseStates, event.phase_id);
      if (event.kind === 'phase_review') {
        if (currentStatus !== 'gate_ready') fail('STORE_INCONSISTENT', 'phase_gate_not_ready');
        state.status = 'reviewing'; state.review_event_digest = event.event_digest;
        state.decision_event_digest = null; state.decision_evidence = null;
        pendingVerifications.delete(`phase:${event.phase_id}`);
      } else if (event.kind === 'phase_accept') {
        const phase = phasesOf(plan).find(({ phase_id }) => phase_id === event.phase_id);
        // k4: a new accept names no slots; only a legacy accept (evidence_slots) is matched against the phase definition.
        const slots = event.payload.evidence_slots?.map(({ slot_id }) => slot_id);
        if (currentStatus !== 'reviewing' || state.review_event_digest !== event.payload.review_event_digest
          || (slots !== undefined
            && canonicalizeTodoArtifact(slots) !== canonicalizeTodoArtifact(phase.required_evidence_slots))) {
          fail('STORE_INCONSISTENT', 'phase_accept_binding_invalid');
        }
        if (verifyEvidence && event.payload.decision_evidence !== undefined) {
          const decisionEvidence = event.payload.decision_evidence;
          const slotEvidence = event.payload.evidence_slots.map((slot) => slot.evidence);
          pendingVerifications.set(`phase:${event.phase_id}`, () => {
            const context = { plan_key: plan.plan_key, phase_id: event.phase_id,
              event_digest: event.event_digest };
            verifyEvidence(decisionEvidence, context);
            for (const evidence of slotEvidence) verifyEvidence(evidence, context);
          });
        }
        state.status = 'accepted'; state.decision_event_digest = event.event_digest;
        state.decision_evidence = event.payload.decision_evidence ?? null;
      } else if (event.kind === 'phase_reject') {
        if (currentStatus !== 'reviewing' || state.review_event_digest !== event.payload.review_event_digest) {
          fail('STORE_INCONSISTENT', 'phase_reject_binding_invalid');
        }
        if (verifyEvidence && event.payload.decision_evidence !== undefined) {
          const decisionEvidence = event.payload.decision_evidence;
          pendingVerifications.set(`phase:${event.phase_id}`, () => verifyEvidence(decisionEvidence, {
            plan_key: plan.plan_key, phase_id: event.phase_id, event_digest: event.event_digest,
          }));
        }
        state.status = 'rejected'; state.decision_event_digest = event.event_digest;
        state.decision_evidence = event.payload.decision_evidence ?? null;
      } else if (event.kind === 'phase_close_unaudited') {
        // ADR 0148裁定3: reviewと同じ前提(gate_ready)を課す——所属ToDoが全てdoneでない段階では
        // まだ監査の地点に到達していないので、監査なしで閉じることもできない。
        if (currentStatus !== 'gate_ready') fail('STORE_INCONSISTENT', 'phase_gate_not_ready');
        state.status = 'closed_unaudited'; state.decision_event_digest = event.event_digest;
        state.decision_evidence = null;
        pendingVerifications.delete(`phase:${event.phase_id}`);
      } else {
        // phase_reopen。ADR 0148裁定5: closed_unauditedもaccepted/rejectedと同じく
        // reopenで初期状態へ戻せる——監査せずに閉じた工程を、後から本当に監査したくなった時に
        // 永久に締め出さない。
        if (!['accepted', 'rejected', 'closed_unaudited'].includes(currentStatus)
          || state.decision_event_digest !== event.payload.target_decision_digest) {
          fail('STORE_INCONSISTENT', 'phase_reopen_binding_invalid');
        }
        // phase無しplanの暗黙Phaseは唯一のPhaseであり、他Phaseの前提にも
        // phase_accept_dependenciesにもなり得ない(v1/v2/v3にはそのフィールド自体が無い)ため、
        // successorStartedは常にfalseでよい。v4/v5の既存判定には一切手を入れない。
        const successorStarted = currentStatus === 'accepted' && !isPhaselessTodoPlanSchema(plan.schema)
          && (plan.schema === 'lattice.todo_plan.v4'
            ? plan.phases.some((phase) => phase.predecessor_phase_ids.includes(event.phase_id)
              && (phaseStates.get(phase.phase_id).status !== 'locked'
                || plan.tasks.some((task) => task.phase_id === phase.phase_id
                  && states.get(task.task_id).status !== 'pending')))
            : plan.phases.some((phase) => phase.predecessor_phase_ids.includes(event.phase_id)
                && phaseStates.get(phase.phase_id).status !== 'locked')
              || plan.phase_accept_dependencies.some((edge) => edge.from.project_id === plan.project_id
                && edge.from.plan_key === plan.plan_key && edge.from.phase_id === event.phase_id
                && edge.to.project_id === plan.project_id && edge.to.plan_key === plan.plan_key
                && states.get(edge.to.task_id)?.status !== 'pending'));
        if (successorStarted && event.payload.override_reason === null) {
          fail('STORE_INCONSISTENT', 'phase_reopen_has_started_successor');
        }
        Object.assign(state, emptyPhaseState(event.phase_id));
        pendingVerifications.delete(`phase:${event.phase_id}`);
      }
      continue;
    }
    const state = states.get(event.task_id);
    if (state === undefined) fail('STORE_INCONSISTENT', 'event_task_missing');
    const dependenciesDone = localPredecessors(plan, event.task_id)
      .every((id) => isFinishedTodoTaskState(states.get(id)));
    if (event.kind === 'start') {
      if (event.payload.start_mode === 'rebind') {
        // 改訂でcarryされたin-progressの再束縛。状態・開始時刻は動かさず、start束縛だけを
        // 現actor・現plan_versionのeventへ更新する（ADR 0191）
        if (state.status !== 'in-progress') {
          fail('STORE_INCONSISTENT', 'invalid_rebind_start_transition');
        }
        bind(event);
        continue;
      }
      if (event.payload.start_mode === 'historical_import') {
        if (!importedGenesis || state.status !== 'pending') {
          fail('STORE_INCONSISTENT', 'invalid_historical_import_start_transition');
        }
        if (verifyImportSource) {
          const evidence = event.payload.evidence;
          pendingVerifications.set(`task:${event.task_id}`, () => verifyImportSource(evidence, {
            plan_key: plan.plan_key, task_id: event.task_id, event_digest: event.event_digest,
          }));
        }
        state.status = 'in-progress';
        state.started_at = event.payload.started_at === 'unknown_requires_evidence'
          ? null : event.payload.started_at;
        state.evidence = event.payload.evidence;
        state.imported = true;
      } else {
        // B2: a task reopened to unstarted is redone inside its (possibly decided) phase, as the old reopen allowed.
        const phaseStatus = plan.schema === 'lattice.todo_plan.v4' && !reopenedPending.has(event.task_id)
          ? derivedPhaseStatus(plan, states, phaseStates,
            plan.tasks.find(({ task_id }) => task_id === event.task_id).phase_id) : 'active';
        if (state.status !== 'pending' || phaseStatus !== 'active'
          || (!dependenciesDone && event.payload.override_reason === null)) {
          fail('STORE_INCONSISTENT', 'invalid_start_transition');
        }
        state.status = 'in-progress'; state.started_at = event.recorded_at;
      }
      bind(event);
      stepTodoReopenedPending(reopenedPending, event);
    } else if (event.kind === 'start_retracted') {
      // A1-A3: any seat retracts; the target must be the event that last made the task in-progress.
      const binding = authoredStartBindings.get(event.task_id);
      if (state.status !== 'in-progress') {
        fail('START_RETRACTION_INVALID', 'start_retraction_requires_in_progress', {
          task_id: event.task_id, status: state.status,
        });
      }
      if (binding === undefined || binding !== event.payload.target_start_digest) {
        fail('START_RETRACTION_INVALID', 'authored_start_binding_missing', {
          task_id: event.task_id,
        });
      }
      Object.assign(state, taskState(event.task_id));
      // A2: a retracted historical_import start no longer holds its import source.
      pendingVerifications.delete(`task:${event.task_id}`);
      bind(event);
    } else if (event.kind === 'block') {
      if (state.status !== 'in-progress') fail('STORE_INCONSISTENT', 'invalid_block_transition');
      state.status = 'blocked'; state.blocked_reason = event.payload.reason;
    } else if (event.kind === 'unblock') {
      if (state.status !== 'blocked') fail('STORE_INCONSISTENT', 'invalid_unblock_transition');
      state.status = 'in-progress'; state.blocked_reason = null;
    } else if (event.kind === 'retire') {
      const priorStatus = event.payload.prior_status;
      if (priorStatus === undefined) {
        // legacy payload: pending/blocked only.
        if (!['pending', 'blocked'].includes(state.status)) fail('STORE_INCONSISTENT', 'invalid_retire_transition');
      } else {
        if (state.status === 'retired') fail('STORE_INCONSISTENT', 'invalid_retire_transition');
        if (priorStatus !== state.status) fail('STORE_INCONSISTENT', 'retire_prior_status_mismatch');
      }
      const wasDone = state.status === 'done';
      state.status = 'retired'; state.blocked_reason = event.payload.reason;
      state.done_at = wasDone ? state.done_at : null;
      // done_at and imported survive a retire from done so the finished mark stays (isFinishedTodoTaskState).
      state.evidence = null; state.test_result = null; state.imported = wasDone ? state.imported : false;
      state.evidence_unverified = false;
      bind(event);
      stepTodoReopenedPending(reopenedPending, event);
      if (wasDone) {
        completion.delete(event.task_id);
        pendingVerifications.delete(`task:${event.task_id}`);
      }
      // a retired task is unreachable by promotion/reopen (both require status done), so doneDigest is left as is.
    } else if (event.kind === 'done') {
      if (event.payload.done_mode === 'authored') {
        if (state.status !== 'in-progress' || !dependenciesDone) fail('STORE_INCONSISTENT', 'invalid_done_transition');
        if (verifyEvidence && event.payload.evidence !== undefined) {
          const evidence = event.payload.evidence;
          pendingVerifications.set(`task:${event.task_id}`, () => verifyEvidence(evidence, {
            plan_key: plan.plan_key, task_id: event.task_id, event_digest: event.event_digest,
          }));
        }
        state.status = 'done'; state.done_at = event.recorded_at; state.evidence = event.payload.evidence ?? { message: event.payload.message };
        state.test_result = event.payload.test_result ?? null;
        state.imported = false;
        completion.set(event.task_id, { mode: 'authored', completed_at: event.recorded_at });
      } else if (event.payload.done_mode === 'historical_import') {
        if (!importedGenesis || state.status !== 'pending') fail('STORE_INCONSISTENT', 'invalid_historical_import_transition');
        if (verifyImportSource) {
          const evidence = event.payload.evidence;
          pendingVerifications.set(`task:${event.task_id}`, () => verifyImportSource(evidence, {
            plan_key: plan.plan_key, task_id: event.task_id, event_digest: event.event_digest,
          }));
        }
        state.status = 'done'; state.done_at = event.payload.completed_at === 'unknown_requires_evidence'
          ? null : event.payload.completed_at;
        state.evidence = event.payload.evidence; state.imported = true;
        completion.set(event.task_id, { mode: 'historical_import', completed_at: event.payload.completed_at });
      } else {
        const current = completion.get(event.task_id);
        const expectedTarget = doneDigest.get(event.task_id) ?? null;
        if (state.status !== 'done' || current === undefined
          || state.imported !== event.payload.imported
          || expectedTarget !== event.payload.target_done_digest) {
          fail('STORE_INCONSISTENT', 'invalid_evidence_promotion', {
            task_id: event.task_id,
            status: state.status,
            current_completion_mode: current?.mode ?? null,
            current_imported: state.imported,
            requested_imported: event.payload.imported,
            expected_target_done_digest: expectedTarget,
            actual_target_done_digest: event.payload.target_done_digest,
            eligible_status: 'done',
            next_action: state.status === 'done'
              ? 'retry_against_latest_done_state' : 'complete_the_task_before_promoting_evidence',
          });
        }
        if (verifyEvidence) {
          const evidence = event.payload.evidence;
          pendingVerifications.set(`task:${event.task_id}`, () => verifyEvidence(evidence, {
            plan_key: plan.plan_key, task_id: event.task_id, event_digest: event.event_digest,
          }));
        }
        state.evidence = event.payload.evidence;
        completion.set(event.task_id, { mode: 'evidence_promotion', completed_at: current.completed_at });
      }
      doneDigest.set(event.task_id, event.event_digest);
      bind(event);
    } else if (event.kind === 'reopen') {
      if (state.status !== 'done' || doneDigest.get(event.task_id) !== event.payload.target_done_digest) {
        fail('STORE_INCONSISTENT', 'invalid_reopen_binding');
      }
      // u03 A15: reopening a task in an accepted/closed_unaudited phase is the user's change. The
      // phase decision stays as recorded; Plan shows it as acceptance_stale (derived from the journal).
      const startedSuccessor = localSuccessors(plan, event.task_id).some((id) => states.get(id).status !== 'pending');
      if (startedSuccessor && event.payload.override_reason === null) fail('STORE_INCONSISTENT', 'reopen_has_started_successor');
      if (event.payload.to_status === 'pending') {
        // B3: back to unstarted; doneDigest stays stale until the next done (unreachable while not done).
        Object.assign(state, taskState(event.task_id));
      } else {
        state.status = 'in-progress'; state.done_at = null; state.evidence = null; state.test_result = null;
      }
      completion.delete(event.task_id);
      pendingVerifications.delete(`task:${event.task_id}`);
      bind(event);
      stepTodoReopenedPending(reopenedPending, event);
    }
  }
  for (const verify of pendingVerifications.values()) verify();
  return [...states.values()].sort((left, right) => left.task_id < right.task_id ? -1 : left.task_id > right.task_id ? 1 : 0);
}

/** retract-anyone (A3): the binding a retract targets, by the same rule replay uses; any seat may retract. */
export function resolveTodoStartRetractionBinding(store, { planKey, taskId }) {
  const member = store.members.find(({ descriptor }) => descriptor.plan_key === planKey);
  if (member === undefined) fail('STORE_INCONSISTENT', 'plan_not_active');
  const canonicalTaskId = resolveCanonicalTaskId(member.plan, taskId);
  const task = member.tasks.find(({ task_id: candidate }) => candidate === canonicalTaskId);
  if (task === undefined) fail('STORE_INCONSISTENT', 'event_task_missing');
  if (task.status !== 'in-progress') {
    fail('START_RETRACTION_INVALID', 'start_retraction_requires_in_progress', {
      task_id: canonicalTaskId, status: task.status,
    });
  }
  const binding = member.journal.events.reduce((current, event) => stepStartBinding(current, event, canonicalTaskId), null);
  if (binding === null) fail('START_RETRACTION_INVALID', 'authored_start_binding_missing', { plan_key: planKey, task_id: canonicalTaskId });
  return { task_id: canonicalTaskId, activation_event_digest: binding };
}
