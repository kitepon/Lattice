/**
 * Display-side rendering states for the gantt serving paths
 * (docs/architecture/dfd-display-gantt-read.md). A read-only view writes nothing,
 * so a Store inconsistency is shown as a typed state instead of refused as a 500.
 * Store owns the read, the checkpoint and the typed result; this module owns the
 * tolerant projection, the banner/empty-state markup and the per-project memo.
 */
import path from 'node:path';
import { readTodoStoreDisplaySource, readTodoStoreForDisplay } from './todo-store.mjs';
import { digestTodoArtifact } from './todo-contracts.mjs';
import { BANNER_STYLE, escapeHtmlText } from './todo-gantt-html-shared.mjs';

export const GANTT_DISPLAY_REVALIDATE_MS = 30_000;
export const GANTT_DISPLAY_OMITTED_OVERLAYS = Object.freeze([
  'presentation', 'independence frontier', 'seam proposals', 'notes', 'structures', 'narratives',
]);

const TASK_STATUSES = ['pending', 'in-progress', 'blocked', 'retired', 'done'];
const PHASE_STATUSES = ['locked', 'active', 'gate_ready', 'reviewing', 'accepted', 'rejected',
  'closed_unaudited'];
const CODE = /^[A-Z][A-Z0-9_]{0,63}$/u;
const SLUG = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/u;

const plain = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value) => (typeof value === 'string' && value.length > 0 ? value : null);

/**
 * Raw `{project_id, manifest, members:[{descriptor, plan, snapshot}]}` -> the renderer's
 * read model. Task states and phase states come from the snapshot; titles, lanes, phases
 * and dependency edges from `plan` when the Store could read it (`plan:null` falls back to
 * ids in one lane without edges). Whatever cannot be projected is dropped and named; this
 * never throws, and no edge that would make the layout fail (unknown endpoint, self edge,
 * cycle) is kept.
 */
export function projectUnverifiedStore(raw) {
  const dropped = [];
  const members = [];
  const projectId = text(raw?.project_id) ?? text(raw?.manifest?.project_id) ?? 'unknown';
  const taskKey = (planKey, taskId) => JSON.stringify([planKey, taskId]);
  const known = new Set();
  const edgesOf = []; // {planKey, from, to, kind}
  const refKeyOf = (ref) => (plain(ref) && ref.project_id === projectId && text(ref.plan_key) !== null
    && text(ref.task_id) !== null ? taskKey(ref.plan_key, ref.task_id) : null);
  for (const entry of Array.isArray(raw?.members) ? raw.members : []) {
    const planKey = text(entry?.descriptor?.plan_key);
    const drop = (reason, extra = {}) => dropped.push({ plan_key: planKey,
      code: 'DISPLAY_PROJECTION_DROPPED', reason, ...extra });
    try {
      if (planKey === null) { drop('descriptor_plan_key_invalid'); continue; }
      const snapshot = entry.snapshot;
      if (!plain(snapshot) || !Array.isArray(snapshot.tasks)) { drop('snapshot_tasks_invalid'); continue; }
      const states = new Map();
      for (const task of snapshot.tasks) {
        const taskId = text(task?.task_id);
        if (taskId === null || !TASK_STATUSES.includes(task.status)) {
          drop('task_invalid', { task_id: taskId }); continue;
        }
        if (states.has(taskId)) { drop('task_duplicate', { task_id: taskId }); continue; }
        states.set(taskId, { task_id: taskId, status: task.status, started_at: text(task.started_at),
          done_at: text(task.done_at), blocked_reason: text(task.blocked_reason), evidence: null,
          evidence_unverified: false, imported: false, test_result: null });
      }
      const plan = plain(entry.plan) && Array.isArray(entry.plan.tasks) ? entry.plan : null;
      const planTasks = new Map();
      for (const task of plan?.tasks ?? []) {
        const taskId = text(task?.task_id);
        if (taskId === null || planTasks.has(taskId)) { drop('plan_task_invalid', { task_id: taskId }); continue; }
        if (!states.has(taskId)) { drop('task_state_missing', { task_id: taskId }); continue; }
        planTasks.set(taskId, { task_id: taskId, title: text(task.title) ?? taskId,
          lane: text(task.lane) ?? 'unverified', narrative_ref: null,
          ...(text(task.phase_id) === null ? {} : { phase_id: task.phase_id }) });
      }
      // snapshot states the plan does not name still show, by id
      for (const taskId of states.keys()) {
        if (!planTasks.has(taskId)) planTasks.set(taskId, { task_id: taskId, title: taskId,
          lane: 'unverified', narrative_ref: null });
      }
      if (planTasks.size === 0) { drop('no_projectable_task'); continue; }
      const phases = [];
      for (const phase of Array.isArray(snapshot.phases) ? snapshot.phases : []) {
        const phaseId = text(phase?.phase_id);
        if (phaseId === null || !PHASE_STATUSES.includes(phase.status)) {
          drop('phase_invalid', { phase_id: phaseId }); continue;
        }
        phases.push({ phase_id: phaseId, status: phase.status, review_event_digest: null,
          decision_event_digest: null, decision_evidence: null });
      }
      const phaseMeta = [];
      for (const phase of Array.isArray(plan?.phases) ? plan.phases : []) {
        const phaseId = text(phase?.phase_id);
        if (phaseId === null) { drop('plan_phase_invalid'); continue; }
        phaseMeta.push({ phase_id: phaseId, title: text(phase.title) ?? phaseId,
          gate_policy: text(phase.gate_policy) ?? 'heavy' });
      }
      for (const taskId of planTasks.keys()) known.add(taskKey(planKey, taskId));
      for (const edge of Array.isArray(plan?.hard_dependencies) ? plan.hard_dependencies : []) {
        edgesOf.push({ planKey, kind: 'hard', from: edge?.from, to: edge?.to });
      }
      for (const join of Array.isArray(plan?.joins) ? plan.joins : []) {
        edgesOf.push({ planKey, kind: 'join', join, from: join?.after, to: join?.before });
      }
      const descriptor = entry.descriptor;
      members.push({
        descriptor: { plan_key: planKey, active_plan_version: text(descriptor.active_plan_version),
          topology_digest: text(descriptor.topology_digest) },
        plan: { schema: 'lattice.todo_plan.v1', project_id: projectId, plan_key: planKey,
          plan_version: text(snapshot.plan_version) ?? text(descriptor.active_plan_version) ?? 'unknown',
          topology_digest: text(descriptor.topology_digest), hard_dependencies: [], joins: [],
          phases: phaseMeta, tasks: [...planTasks.values()] },
        tasks: [...planTasks.keys()].map((taskId) => states.get(taskId)), phases,
        journal: { events: [] }, plan_scoped: { events: [] }, revision: null,
        coordination: null, snapshot_stale: false,
      });
    } catch {
      drop('projection_failed');
    }
  }
  // Edges last: an endpoint must be a projected task, and no edge may close a cycle.
  const successors = new Map();
  const reaches = (from, to, seen = new Set()) => {
    if (from === to) return true;
    if (seen.has(from)) return false;
    seen.add(from);
    return (successors.get(from) ?? []).some((next) => reaches(next, to, seen));
  };
  const byPlan = new Map(members.map((member) => [member.plan.plan_key, member.plan]));
  for (const { planKey, kind, join, from, to } of edgesOf) {
    const targetKey = refKeyOf(to);
    const sources = (kind === 'join' ? (Array.isArray(from) ? from : [null]) : [from]).map(refKeyOf);
    const refOf = (ref) => ({ project_id: ref.project_id, plan_key: ref.plan_key, task_id: ref.task_id });
    const valid = targetKey !== null && known.has(targetKey)
      && sources.every((key) => key !== null && known.has(key) && key !== targetKey)
      && (kind !== 'join' || text(join?.id) !== null);
    // a join with any bad endpoint is dropped whole; a cycle drops only the closing edge
    if (!valid || sources.some((key) => reaches(targetKey, key))) {
      dropped.push({ plan_key: planKey, code: 'DISPLAY_PROJECTION_DROPPED',
        reason: kind === 'join' ? 'join_invalid' : 'dependency_invalid', task_id: text(to?.task_id) });
      continue;
    }
    for (const key of sources) successors.set(key, [...(successors.get(key) ?? []), targetKey]);
    const plan = byPlan.get(planKey);
    if (kind === 'hard') plan.hard_dependencies.push({ from: refOf(from), to: refOf(to) });
    else plan.joins.push({ id: join.id, after: from.map(refOf), before: refOf(to) });
  }
  return {
    store: { schema: 'lattice.todo_store_read.v1', project_id: projectId,
      manifest: { manifest_digest: text(raw?.manifest?.manifest_digest) }, members,
      snapshot_stale: false },
    dropped,
  };
}

// Only these two slugs of an inconsistency leave the server; everything else in `detail` stays.
export function publicDiagnostic(inconsistency) {
  const code = CODE.test(inconsistency?.code) ? inconsistency.code : '-';
  const reason = SLUG.test(inconsistency?.detail?.reason) ? inconsistency.detail.reason : '-';
  return { code, reason };
}


function droppedMarkup(dropped) {
  if (dropped.length === 0) return '';
  const items = dropped.map((entry) => `<li><code>${escapeHtmlText(entry.plan_key ?? '-')}</code>${entry.task_id ? ` / <code>${escapeHtmlText(entry.task_id)}</code>` : ''}${entry.phase_id ? ` / <code>${escapeHtmlText(entry.phase_id)}</code>` : ''}: <code>${escapeHtmlText(CODE.test(entry.code) ? entry.code : 'DISPLAY_DROPPED')}</code> / <code>${escapeHtmlText(SLUG.test(entry.reason) ? entry.reason : '-')}</code></li>`).join('');
  return `<p>表示から除いた対象:</p><ul>${items}</ul>`;
}

function omittedMarkup() {
  return `<p>表示していない情報: ${GANTT_DISPLAY_OMITTED_OVERLAYS.map((name) => `<code>${escapeHtmlText(name)}</code>`).join(' · ')}</p>`;
}

// A task's narrative_ref names a file or line that is gone: the Store read is fine, the page body cannot be drawn.
const NARRATIVE_REASONS = new Set(['narrative_missing', 'narrative_line_missing', 'narrative_path_outside_repo',
  'unsafe_narrative_path', 'narrative_path_alias_or_escape', 'narrative_invalid_utf8']);

function fixHintMarkup(reason) {
  return NARRATIVE_REASONS.has(reason)
    ? '<p>古い参照: タスクの本文が指すファイルまたは行が見つかりません。<code>lattice todo verify</code> で対象を確かめ、参照を直してください。</p>' : '';
}

/** `dropped` = Store dropped_members plus projection drops. Never claims validation. */
export function degradedBannerHtml({ state, verifiedAt = null, inconsistency, dropped = [] }) {
  const { code, reason } = publicDiagnostic(inconsistency);
  const lead = state === 'last_verified'
    ? `最後に確認できた状態（${escapeHtmlText(verifiedAt ?? '-')}）を表示中。現在の計画は整合していない`
    : '未検証の現在の状態を表示中。計画は整合していない';
  return `<aside role="status" data-display-state="${escapeHtmlText(state)}" style="${BANNER_STYLE}"><strong>${lead}: <code>${escapeHtmlText(code)}</code> / <code>${escapeHtmlText(reason)}</code></strong>${fixHintMarkup(reason)}${omittedMarkup()}${droppedMarkup(dropped)}</aside>`;
}

/** HTTP 200 page for `unavailable` (and an unverified view with nothing projectable). */
export function emptyStateHtml({ inconsistency, dropped = [] }) {
  const { code, reason } = publicDiagnostic(inconsistency);
  // No Store yet is not a fault: say what is missing and the first command, not an error code.
  if (code === 'STORE_UNINITIALIZED') {
    const firstStep = String(inconsistency?.detail?.next_action ?? 'lattice plan create --template --json');
    return `<!doctype html><html lang="ja"><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Lattice — まだ工程表がありません</title></head><body><main data-display-state="unavailable" style="max-width:720px;margin:48px auto;padding:0 16px;font:16px/1.7 system-ui,-apple-system,'Hiragino Sans','Yu Gothic UI',sans-serif;color:#201d19"><h1>まだ工程表がありません</h1><p>このリポジトリには、まだ工程表（plan）が作られていません。最初の一歩は、雛形を出して、目的と最初の工程を書くことです。</p><p><code style="display:block;overflow-wrap:anywhere;padding:12px 14px;border:1px solid #d8d0c5;border-radius:8px;background:#fffdf8">${escapeHtmlText(firstStep)}</code></p><p>工程表を作ると、このページは自動で更新されます。</p><p style="color:#6c655d;font-size:.85rem">状態: <code>${escapeHtmlText(code)}</code> / <code>${escapeHtmlText(reason)}</code></p></main></body></html>`;
  }
  return `<!doctype html><html lang="ja"><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Lattice — 表示できる工程がありません</title></head><body><main data-display-state="unavailable" style="max-width:720px;margin:48px auto;padding:0 16px;font:16px/1.7 system-ui,-apple-system,'Hiragino Sans','Yu Gothic UI',sans-serif;color:#201d19"><h1>表示できる工程データがありません</h1><p>計画の状態を読み取れませんでした: <code>${escapeHtmlText(code)}</code> / <code>${escapeHtmlText(reason)}</code></p><p>読み取れるようになると、このページは自動で更新されます。</p>${droppedMarkup(dropped)}</main></body></html>`;
}

/** Live head: source + state + inconsistency code; overlay digests only when verified. */
export function displayHeadDigest(result, overlayHead = null) {
  return digestTodoArtifact({
    schema: 'lattice.todo_gantt_display_head.v1',
    state: result.state,
    source: result.source ?? null,
    inconsistency_code: result.inconsistency?.code ?? null,
    overlay_head: result.state === 'verified' ? overlayHead : null,
  });
}

const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

/** The route id for a repository that registered none: its directory name, made a valid id. */
export function unregisteredProjectId(repoRoot) {
  const name = path.basename(String(repoRoot)).replaceAll(/[^A-Za-z0-9._-]+/gu, '-')
    .replace(/^[^A-Za-z0-9]+/u, '').slice(0, 128);
  return PROJECT_ID.test(name) ? name : 'unregistered-project';
}

/** Project id and plan keys a display result carries; unavailable carries neither. */
export function displayResultBinding(result) {
  let projectId = null;
  let planKeys = [];
  if (result.state === 'unverified') {
    const { store } = projectUnverifiedStore(result.store);
    projectId = text(result.store?.project_id) ?? text(result.store?.manifest?.project_id);
    planKeys = store.members.map(({ plan }) => plan.plan_key);
  } else if (result.state === 'verified' || result.state === 'last_verified') {
    projectId = text(result.store?.project_id);
    planKeys = (Array.isArray(result.store?.members) ? result.store.members : [])
      .map((member) => member?.descriptor?.plan_key).filter((key) => typeof key === 'string');
  }
  return { projectId: PROJECT_ID.test(projectId) ? projectId : null, planKeys: planKeys.sort() };
}

/**
 * One per project, shared by every client. The memo is keyed by the source token
 * observed at the last full-read attempt (not result.source, which is the
 * checkpoint's in last_verified and null in unavailable), so a degraded but
 * unchanged store is not fully re-read every poll. A probe failure is its own key:
 * one full read, then reuse until the revalidation ceiling.
 */
export function createTodoGanttDisplayReader({
  repoRoot, readForDisplay = readTodoStoreForDisplay, readDisplaySource = readTodoStoreDisplaySource,
  revalidateMs = GANTT_DISPLAY_REVALIDATE_MS, now = Date.now,
}) {
  let memo = null;
  let inflight = null;
  const observe = async () => {
    try { return `ok:${digestTodoArtifact(await readDisplaySource({ repoRoot }))}`; }
    catch (error) { return `fail:${error?.code ?? 'PROBE_FAILED'}`; }
  };
  const load = async () => {
    const key = await observe();
    if (memo !== null && memo.valid && memo.key === key && now() - memo.at < revalidateMs) {
      if (memo.fault !== undefined) throw memo.fault;
      return memo.result;
    }
    const at = now();
    memo = null;
    // A token change during the attempt leaves the memo invalid for the next poll.
    const settle = async (outcome) => {
      memo = { key, at, valid: (await observe()) === key, ...outcome };
    };
    let result;
    try { result = await readForDisplay({ repoRoot }); } catch (fault) {
      // A real fault (not a typed result) is bounded like a probe failure: an unchanged token
      // with a persisting fault is not re-read every poll; the revalidation ceiling still applies.
      await settle({ fault });
      throw fault;
    }
    await settle({ result });
    return result;
  };
  return {
    read() {
      inflight ??= load().finally(() => { inflight = null; });
      return inflight;
    },
  };
}
