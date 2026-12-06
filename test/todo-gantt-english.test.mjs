import assert from 'node:assert/strict';
import test from 'node:test';

import { degradedBannerHtml, emptyStateHtml } from '../src/todo-gantt-display.mjs';
import { englishGanttHtml, translateText } from '../src/todo-gantt-english.mjs';
import { dispatchBasis, renderDiagramLegend, renderIndependenceNote } from '../src/todo-gantt-html-independence.mjs';
import { noticesBannerHtml, renderConnectionArea, renderConnectionChips, renderPhaseProgress, renderSeamProposalOverview } from '../src/todo-gantt-html-shared.mjs';
import { SEAM_PROPOSAL_GUIDANCE_CODES, todoIndependenceGuidance } from '../src/todo-independence-guidance.mjs';

const JAPANESE = /[　-ヿ一-鿿＀-￯]/u;
const left = (html) => englishGanttHtml(html).replace(/<[^>]*>/gu, ' ').match(/\S*[　-ヿ一-鿿＀-￯]\S*/gu) ?? [];

test('F2: the viewer states beyond the default page come out in English', () => {
  const summary = { plans: [], byPlan: new Map([['main', { plan_key: 'main', coverage: 'stale', serialize_pairs: [
    { task_ids: ['t1', 't2'], severability: 'code_seam', detail: 'src/a.mjs' }],
  conflicts_with_active: [{ active_task_id: 't3', ready_task_id: 't1', severability: 'serial', detail: 'state' }] }]]),
  verifiedTaskCount: 2, serializePairCount: 1, unknownTaskCount: 3 };
  const ref = { plan_key: 'main', task_id: 't1' };
  const pages = [
    dispatchBasis(null), dispatchBasis(summary),
    ...['verified', 'unknown', 'conflict', null].map((independence) => renderIndependenceNote(ref, { visibility: { independence } }, summary, 'pending')),
    renderIndependenceNote({ plan_key: 'main', task_id: 't3' }, { visibility: { independence: null } }, summary, 'in-progress'),
    renderIndependenceNote({ plan_key: 'other', task_id: 't9' }, null, summary, 'pending'),
    renderConnectionArea([
      { kind: 'task', ref: 'alpha/a/t1', state: 'open' }, { kind: 'task', ref: 'alpha/a/t2', state: 'settled', evidence: 'merged' },
      { kind: 'schedule', ref: 'nightly', state: 'gone' }, { kind: 'task', ref: 'beta/b/t1', state: 'open', state_reason: 'chart_not_read' },
      { kind: 'priority', agent: 'reviewer', reason: 'urgent' }]),
    renderConnectionChips([{ kind: 'task', state: 'open' }, { kind: 'priority' }]),
    renderPhaseProgress({ members: ['gate_ready', 'reviewing', 'rejected', 'accepted'].map((status, index) => ({
      plan: { plan_key: `p${index}`, schema: 'lattice.todo_plan.v4', tasks: [], phases: [] },
      tasks: [], phases: [{ phase_id: 'terminal-audit', status }] })) }),
    // F12: every Phase state and the gate policies Lattice names come out in words in both languages.
    renderPhaseProgress({ members: [{
      plan: { plan_key: 'p', schema: 'lattice.todo_plan.v5', tasks: [], phases: ['heavy', 'standard', 'light', 'terminal-audit', 'heavy', 'heavy', 'heavy']
        .map((policy, index) => ({ phase_id: `ph${index}`, title: 'x', gate_policy: policy })) },
      tasks: [], phases: ['locked', 'active', 'gate_ready', 'reviewing', 'accepted', 'rejected', 'closed_unaudited']
        .map((status, index) => ({ phase_id: `ph${index}`, status })) }] }).replaceAll('<strong>x</strong>', ''),
    renderSeamProposalOverview({ seam_proposals: { plans: [
      ...SEAM_PROPOSAL_GUIDANCE_CODES.map((code, index) => ({ plan_key: `p${index}`, coverage: 'missing', component_count: 0,
        components: [], guidance: todoIndependenceGuidance(code) })),
      { plan_key: 'q', coverage: 'verified', component_count: 3, guidance: todoIndependenceGuidance('seam_proposal_verified'),
        components: ['seam_candidate', 'intentional_serial', 'unknown_requires_evidence'].map((verdict) => ({ verdict,
          conflicts: [], unknowns: [], reasons: [], proposed_surfaces: [], affected_tests: [], task_ids: [] })) }] } }),
    renderDiagramLegend(null, { independence: {}, scope: { folded_task_count: 2 } }, true),
    renderDiagramLegend(null, { independence: null, scope: { folded_task_count: 2 } }, false),
    noticesBannerHtml([
      { code: 'TODO_SCALE_EXCEEDED', message: '工程数が上限を超えたため、並び順の先頭400件だけを描いています（3件を除外）' },
      { code: 'X', message: '端点を図に描けない依存2件を除いて描いています' },
      { code: 'X', message: '依存数が上限を超えたため、並び順の先頭900本だけを描いています（5本を除外）' },
      { code: 'X', message: '依存が循環しているため、循環部分の工程3件の戻り方向の依存1本を除いて描いています' },
      { code: 'X', message: '独立性の記録が図に無い工程2件を指しているため、その工程には印を付けていません' }]),
    emptyStateHtml({ inconsistency: { code: 'STORE_UNINITIALIZED', detail: { reason: 'store_uninitialized' } } }),
    emptyStateHtml({ inconsistency: { code: 'STORE_READ_FAILED', detail: { reason: 'io' } }, dropped: [{ plan_key: 'main', code: 'X', reason: 'y' }] }),
    degradedBannerHtml({ state: 'last_verified', verifiedAt: '2026-12-05T00:00:00Z', inconsistency: { code: 'X', detail: { reason: 'y' } } }),
    degradedBannerHtml({ state: 'unverified', inconsistency: { code: 'X', detail: { reason: 'y' } } }),
  ];
  for (const page of pages) assert.deepEqual(left(page), [], page);
});

test('F2: text an author wrote is kept unless it is exactly one of the viewer phrases', () => {
  assert.equal(translateText('完了した作業のまとめ'), '完了した作業のまとめ');
  assert.equal(translateText(' 作業中 '), ' In progress ');
  assert.ok(!JAPANESE.test(translateText('工程t1。完了。dev。題名。正規ID main/t1。今すぐ着手できる工程。並列可否は要直列').replace('題名', '')));
  const data = '<script type="application/json" id="todo-gantt-data">{"title":"概要"}</script>';
  assert.equal(englishGanttHtml(data), data);
});

test('SEC-168: 16 KiBの空白だけの文字列でも翻訳は線形時間で終わる', () => {
  const run = `a${' '.repeat(65_536)}b`; // the old lazy trim regex took seconds on this shape
  const started = performance.now();
  assert.equal(translateText(run), run);
  assert.equal(translateText(' '.repeat(16_384) + '作業中' + ' '.repeat(16_384)), ` ${' '.repeat(16_383)}In progress${' '.repeat(16_384)}`.replace(/^ /u, ' '));
  assert.ok(performance.now() - started < 200, 'quadratic trim would take seconds here');
});
