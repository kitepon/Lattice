import { validateProspectiveEvent } from './todo-readiness.mjs';
import { phaseAuditRequired } from './todo-audit-pending.mjs';
import { resolveTodoActor } from './todo-authoring-input.mjs';
import { isTodoIdentifier, todoSelfDigest } from './todo-contracts.mjs';
import { appendTodoEvent, createTodoStoreWriter, TodoStoreError, isPhaselessTodoPlanSchema, todoPhaseDefinitions, readTodoStore } from './todo-store.mjs';
import { readTodoStructureFinalizationState } from './todo-structure-store.mjs';
import { auditDecisionGuidance, auditGateGuidance, phaseAcceptanceStale, staleAcceptanceGuidance } from './todo-cli-guidance.mjs';
import { selectMembers } from './todo-cli-input.mjs';

/**
 * `phase accept|reject`: the decision binds to the current review and records an optional --message.
 * No evidence is asked for; the phase closes on the decision alone.
 */
export async function phaseDecision({ repoRoot, env, planKey, phaseId, outcome, message = null, reason = null }) {
  const store = await readTodoStore({ repoRoot });
  const member = store.members.find(({ plan }) => plan.plan_key === planKey);
  if (member === undefined) {
    throw new TodoStoreError('PHASE_DECISION_INVALID', 'plan_not_active', undefined, { plan_key: planKey });
  }
  const state = member.phases.find(({ phase_id: current }) => current === phaseId);
  if (state === undefined) {
    throw new TodoStoreError('PHASE_DECISION_INVALID', 'phase_not_found', undefined, {
      plan_key: planKey, phase_id: phaseId,
      phases: todoPhaseDefinitions(member.plan).map(({ phase_id: id }) => id),
    });
  }
  if (state.status !== 'reviewing' || state.review_event_digest === null) {
    throw new TodoStoreError('PHASE_DECISION_INVALID', 'phase_not_reviewing', undefined, {
      plan_key: planKey, phase_id: phaseId, status: state.status,
      next_action: `lattice todo phase review --plan ${planKey} --phase ${phaseId} --reason <text>`,
    });
  }
  const payload = {
    review_event_digest: state.review_event_digest,
    ...(outcome === 'reject' ? { reason } : {}),
    ...(message === null ? {} : { message }),
  };
  return phaseMutation({ repoRoot, env, planKey, phaseId, kind: `phase_${outcome}`, payload });
}

export async function phaseMutation({ repoRoot, env, planKey, phaseId, kind, payload }) {
  if (kind === 'phase_close_unaudited') {
    // ADR 0200 gate 5: an enforced plan keeps the audit its author required for a heavy phase.
    const member = (await readTodoStore({ repoRoot })).members.find(({ descriptor }) => descriptor.plan_key === planKey);
    const phase = member === undefined ? undefined
      : todoPhaseDefinitions(member.plan).find(({ phase_id: id }) => id === phaseId);
    if (phaseAuditRequired(member, phase?.gate_policy)) {
      throw new TodoStoreError('TODO_TRANSITION_REFUSED', 'enforced_heavy_phase_unaudited', undefined, {
        plan_key: planKey, phase_id: phaseId,
        next_action: `Audit it: \`lattice todo phase review --plan ${planKey} --phase ${phaseId} --reason <text>\` then \`lattice todo phase accept --plan ${planKey} --phase ${phaseId}\``
          + ' (a --message <text> is optional); or revise the phase to a non-heavy gate_policy with `lattice plan revise` (recorded).',
      });
    }
  }
  const { event, snapshot, phases } = await appendTodoEvent({
    validateProspectiveEvent,
    repoRoot, writer: createTodoStoreWriter({ caller: 'g5-authoring' }), planKey,
    event: { kind, phase_id: phaseId, actor: resolveTodoActor(env), payload },
  });
  // snapshot.phasesはv1(phase無しplan)には存在しない。導出ビュー`phases`を見る
  // (これは暗黙のterminal-audit Phaseにも常に埋まっている)。
  const phase = phases.find(({ phase_id: current }) => current === phaseId);
  if (phase === undefined) throw new TodoStoreError('STORE_INCONSISTENT', 'phase_not_active');
  const result = {
    schema: 'lattice.phase_mutation_result.v1', project_id: event.project_id,
    plan_key: event.plan_key, plan_version: event.plan_version, phase_id: event.phase_id,
    kind: event.kind, sequence: event.sequence, event_digest: event.event_digest,
    journal_head_digest: event.event_digest, snapshot_digest: snapshot.snapshot_digest,
    status: phase.status,
    result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

export async function phaseStatus({ repoRoot, planKey }) {
  const store = await readTodoStore({ repoRoot });
  const [member] = selectMembers(store, planKey);
  const structureFinalization = await readTodoStructureFinalizationState({
    repoRoot, store, planKey: member.plan.plan_key,
  });
  // ADR 0147以降、phase無しplan(v1/v2/v3)もreadTodoStoreが導出済みの暗黙terminal-audit
  // Phaseをmember.phasesへ積んでいる(snapshot artifactの形式は変えない・v1にはphasesキーが
  // 無いのでsnapshot.phasesは直接読まない)。ここでPHASE_UNAVAILABLEへ拒否せず、その暗黙Phase
  // をそのまま返す——`implicit`で機械可読に「宣言されたPhaseではない」ことを示す。
  const implicit = isPhaselessTodoPlanSchema(member.plan.schema);
  // ADR 0148裁定8: gate_readyのPhaseには、なぜ監査前になったかと次の一歩をここでも言う
  // (todo doneのadvisoryと同じ文言)。implicit(暗黙のterminal-audit Phase)に限らず、
  // v4/v5の実Phaseがgate_readyになった場合も同じ理由で同じ案内が要る。
  const phases = member.phases.map((phase) => ({
    ...phase,
    acceptance_stale: phaseAcceptanceStale(member.plan, member.journal.events, phase, member.tasks),
    guidance: phaseAcceptanceStale(member.plan, member.journal.events, phase, member.tasks)
      ? staleAcceptanceGuidance(member.plan.plan_key, phase.phase_id)
      : phase.status === 'gate_ready'
      ? [
        auditGateGuidance(member.plan.plan_key, phase.phase_id, phaseAuditRequired(member,
          todoPhaseDefinitions(member.plan).find(({ phase_id: id }) => id === phase.phase_id)?.gate_policy)),
        ...(structureFinalization.required && structureFinalization.status !== 'fresh'
          ? [`構造finalizationが${structureFinalization.status}です。先に lattice todo structure finalize --plan ${member.plan.plan_key} --json を実行してください。`]
          : []),
      ].join('\n')
      : ['reviewing', 'rejected'].includes(phase.status) ? auditDecisionGuidance(member.plan, phase) : null,
  }));
  const result = {
    schema: 'lattice.phase_status_result.v2', project_id: store.project_id,
    plan_key: member.plan.plan_key, plan_version: member.plan.plan_version,
    journal_head_digest: member.journal.events.at(-1).event_digest,
    implicit, phases,
    structure_finalization: {
      enabled: structureFinalization.enabled, required: structureFinalization.required,
      status: structureFinalization.status, reason: structureFinalization.reason,
      stale_reasons: structureFinalization.stale_reasons,
      next_command: structureFinalization.required && structureFinalization.status !== 'fresh'
        ? `lattice todo structure finalize --plan ${member.plan.plan_key} --json` : null,
    },
    result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

/**
 * `phase baseline --reason <text> [--except <plan_key>]...`の可変長`--except`を解析する。
 * 他のargvはすべて固定位置(argv.length + 位置一致)で判定しているが、0回以上繰り返せる
 * flagだけは固定位置で表現できないため、並び全体を見る専用ヘルパへ切り出す
 * (bridge-cliの`parseOptions`と同じ発想)。不正な並びはnullを返し、呼び出し側の
 * 分岐条件がそのままusageFailureへ落ちる。
 */
export function parseBaselineExceptFlags(rest) {
  if (rest.length % 2 !== 0) return null;
  const planKeys = [];
  for (let index = 0; index < rest.length; index += 2) {
    if (rest[index] !== '--except' || !isTodoIdentifier(rest[index + 1])) return null;
    planKeys.push(rest[index + 1]);
  }
  return planKeys;
}

/**
 * `phase baseline`——現在gate_readyかつphase eventを1つも持たないPhaseを一括で
 * closed_unauditedへ宣言する(ADR 0148裁定6)。「phase eventを1つも持たない」は
 * derivedStatusだけでは判定できない——一度reviewしてからreopenしたPhaseは、構造的には
 * また`gate_ready`に戻り得るが、既に監査に触れている以上は対象外である。journalの実event
 * 履歴(phase_id別に`phase_`で始まるkindがあるか)を直接見て区別する。
 *
 * `--except`はplan単位の除外(ADR 0148裁定7)。ServerManagerの26 ToDoのような
 * 「最近の作業でコードも生きている」campaignを基準線で流さないための口であり、
 * Phase単位では絞れない(そのplanのPhaseは丸ごと対象外になる)。
 */
export async function phaseBaseline({ repoRoot, env, reason, exceptPlanKeys }) {
  const store = await readTodoStore({ repoRoot });
  const knownPlanKeys = new Set(store.members.map(({ descriptor }) => descriptor.plan_key));
  const unknownExcept = exceptPlanKeys.filter((planKey) => !knownPlanKeys.has(planKey));
  if (unknownExcept.length > 0) {
    throw new TodoStoreError('PHASE_BASELINE_INVALID', 'except_plan_key_unknown', undefined, {
      unknown_plan_keys: unknownExcept,
    });
  }
  const exceptSet = new Set(exceptPlanKeys);
  const applied = [];
  const excluded = [];
  const notApplicable = [];
  const failed = [];
  for (const member of store.members) {
    const planKey = member.descriptor.plan_key;
    const touchedPhaseIds = new Set(member.journal.events
      .filter((event) => event.kind.startsWith('phase_'))
      .map((event) => event.phase_id));
    for (const phase of member.phases) {
      const entry = { plan_key: planKey, phase_id: phase.phase_id, status: phase.status };
      // 「対象外だったもの(既にaccepted等)も区別して返す」——まだgate_readyに到達していない
      // (locked/active)のと、既に監査の決着が付いている(accepted/rejected/closed_unaudited)のは
      // 原因が違うので、causeを分けて機械可読にする。
      if (['accepted', 'rejected', 'closed_unaudited'].includes(phase.status)) {
        notApplicable.push({ ...entry, cause: `already_${phase.status}` });
      } else if (phase.status !== 'gate_ready') {
        notApplicable.push({ ...entry, cause: 'not_gate_ready' });
      } else if (touchedPhaseIds.has(phase.phase_id)) {
        notApplicable.push({ ...entry, cause: 'already_has_phase_event' });
      } else if (exceptSet.has(planKey)) {
        excluded.push({ ...entry, cause: 'excepted' });
      } else {
        // ADR 0148裁定6の非目標: journalはappend-onlyで、一度書いた宣言を後から取り消す
        // 手段が無い。1件失敗しても既に書けた他件を無かったことにはできない以上、
        // 全件一括のtransactionは新設せず、appendTodoEvent単位(1 event = 1排他書込み)の
        // 独立実行を続ける。各書込みは呼ぶたびにstoreを読み直してgate_ready前提を
        // 再検証するため、他項目の成否とは無関係に安全である——1件の失敗で残りを
        // 止めず、続行して全件の結果をtypedで返す。
        try {
          const result = await phaseMutation({
            repoRoot, env, planKey, phaseId: phase.phase_id,
            kind: 'phase_close_unaudited', payload: { reason },
          });
          applied.push({ ...entry, event_digest: result.event_digest,
            journal_head_digest: result.journal_head_digest });
        } catch (error) {
          failed.push({ ...entry, code: error?.code ?? 'INTERNAL_FAILURE',
            message: typeof error?.message === 'string' ? error.message : null });
        }
      }
    }
  }
  const result = {
    schema: 'lattice.phase_baseline_result.v1',
    reason, except_plan_keys: [...exceptSet].sort(),
    applied, excluded, not_applicable: notApplicable, failed,
    result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}
