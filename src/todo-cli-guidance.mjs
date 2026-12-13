import { validateProspectiveEvent } from './todo-readiness.mjs';
import { auditPendingNextCommands } from './todo-audit-pending.mjs';
import { isPhaselessTodoPlanSchema, TERMINAL_AUDIT_PHASE_ID } from './todo-store.mjs';

/**
 * gate_readyの次の一歩を1行で言う(ADR 0148裁定8・a22)。全taskが終わった席には、軽い出口
 * (監査せず閉じるclose-unaudited)を先に、監査する道(review→accept)を後に示す。経緯の説明は載せない。
 */
export function auditGateGuidance(planKey, phaseId, auditRequired = false) {
  const target = `--plan ${planKey} --phase ${phaseId}`;
  const audit = `lattice todo phase review ${target} --reason <text> → accept ${target} [--message <text>]`;
  // ADR 0200 gate 5: an enforced plan's heavy phase refuses close-unaudited, so only the audit is offered.
  if (auditRequired) return `全ToDoがdone。このplanはenforcedでheavyの段階なので監査する: ${audit}`;
  return `全ToDoがdone。監査せず閉じるなら: lattice todo phase close-unaudited ${target} --reason <text>`
    + `（監査するなら ${audit}）`;
}

/** a36: reviewing and rejected phases say their next command too (the same lines as audit_pending). */
export function auditDecisionGuidance(plan, phase) {
  const [first, second] = auditPendingNextCommands(plan.plan_key, phase.phase_id, phase.status);
  return phase.status === 'reviewing'
    ? `監査中（review済み）。受け入れるなら: ${first}（通らないなら: ${second}）`
    : `監査が通らなかった。やり直すなら: ${first}`;
}

/**
 * phase無しplanで、この変異の結果terminal-audit Phaseがgate_ready(全task done・未監査)に
 * なっていれば助言を返す(ADR 0147)。doneの結果だけを見て機械的に判定するので、既にreview
 * まで進んでいれば`gate_ready`ではなくなり、二重に案内しない。phase付きplanや、まだ
 * pending taskが残っているplanではterminal-audit Phase自体が無い/gate_readyでないので、
 * このヘルパはnullを返し既存の`advisory: null`の挙動を変えない。
 */
export function terminalAuditDoneAdvisory(plan, phases) {
  if (!isPhaselessTodoPlanSchema(plan.schema)) return null;
  const phase = phases.find(({ phase_id }) => phase_id === TERMINAL_AUDIT_PHASE_ID);
  if (phase?.status !== 'gate_ready') return null;
  return {
    terminal_audit_required: true, phase_id: TERMINAL_AUDIT_PHASE_ID, status: phase.status,
    guidance: auditGateGuidance(plan.plan_key, TERMINAL_AUDIT_PHASE_ID),
  };
}

/** Task ids of a phase; a phaseless plan's implicit terminal-audit phase holds every task. */
function phaseTaskIds(plan, phaseId) {
  return new Set(plan.tasks.filter((task) => isPhaselessTodoPlanSchema(plan.schema)
    || task.phase_id === phaseId).map(({ task_id: id }) => id));
}

export function staleAcceptanceGuidance(planKey, phaseId) {
  return '受入後にこのphaseの工程が再開された。記録された受入は古い。受入し直すなら: '
    + `todo phase reopen --plan ${planKey} --phase ${phaseId} --reason <text> → todo phase review → todo phase accept。`;
}

/**
 * u03 A15: an accepted/closed_unaudited phase whose task was reopened after the decision.
 * Derived from the journal, never persisted. A carried decision (not in this journal) precedes it all.
 */
// A15 + u03p review: an accepted phase is stale after a member reopen, or while a member is
// unfinished (a revision carried the acceptance onto tasks it never saw). Derived only.
export function phaseAcceptanceStale(plan, events, phase, tasks = []) {
  if (!['accepted', 'closed_unaudited'].includes(phase.status)) return false;
  const decided = events.findIndex(({ event_digest: digest }) => digest === phase.decision_event_digest);
  const taskIds = phaseTaskIds(plan, phase.phase_id);
  return events.slice(decided + 1).some((event) => event.kind === 'reopen' && taskIds.has(event.task_id))
    || tasks.some(({ task_id: id, status }) => taskIds.has(id) && !['done', 'retired'].includes(status));
}

export function reopenAdvisory(plan, phases, taskId) {
  const phase = phases.find((entry) => ['accepted', 'closed_unaudited'].includes(entry.status)
    && phaseTaskIds(plan, entry.phase_id).has(taskId));
  return phase === undefined ? null : {
    phase_acceptance_stale: true, phase_id: phase.phase_id, status: phase.status,
    guidance: staleAcceptanceGuidance(plan.plan_key, phase.phase_id),
  };
}

/** The prospective validator with `external` (xchart predecessor states) bound into the locked store. */
export function externalValidator(external) {
  return external.length === 0 ? validateProspectiveEvent
    : (input) => validateProspectiveEvent({ ...input, store: { ...input.store, external_tasks: external } });
}
