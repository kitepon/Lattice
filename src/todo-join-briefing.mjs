// Join-point briefing (j3): what a worker is told when `todo start` / `todo show` reaches a task that several predecessors feed
// (and a goal task nothing waits on), so mock-tested parts are wired to the real path and run once end to end.
// Strictly fail-open: advice only. It never throws, never blocks `todo start` / `todo done`, and omits the wiring part when the
// repo, a commit or the sensor index cannot be resolved.
import { execFileSync } from 'node:child_process';

import { inspectPredecessorWiring } from './sensor-join-briefing.mjs';
import { createTodoReadiness } from './todo-readiness.mjs';

export const JOIN_GUIDANCE = '複数の前工程が合流する工程です。前工程はそれぞれモック相手で単体テストを通している可能性があるため、(1)前工程の変更箇所がテストだけでなく本番経路へ実際に配線されているかを確かめ、(2)モック抜きの実物同士を繋いだ通電確認（結合テストまたは実動作）を行って受け渡しデータ形式・キー名の食い違いが無いことを確かめてから完了してください。';
export const GOAL_GUIDANCE = '最終ゴール工程のため、モックの単体テストのみで終わらせず、必ず実環境（本番相当・実画面・実CIログ等）での1回通電（スモーク確認）を行ってから完了してください。';
const MAX_COMMITS = 20;
const SHA = /\b[0-9a-f]{7,40}\b/gu;

const refText = (ref, planKey) => (ref.plan_key === planKey ? ref.task_id : `${ref.plan_key}/${ref.task_id}`);

function predecessorsOf(store, member, taskId) {
  const readiness = createTodoReadiness(store);
  const refs = readiness.prerequisiteRefs(readiness.key({ ...member.plan, task_id: taskId })).tasks ?? [];
  return refs.filter((ref) => !(ref.plan_key === member.plan.plan_key && ref.task_id === taskId));
}

/** True when no task of any plan waits on this one (no in-plan edge, join or cross-plan connection leaves it). */
function hasNoSuccessor(store, member, taskId) {
  const readiness = createTodoReadiness(store);
  for (const other of store.members) {
    for (const task of other.plan.tasks) {
      const refs = readiness.prerequisiteRefs(readiness.key({ ...other.plan, task_id: task.task_id })).tasks ?? [];
      if (refs.some((ref) => ref.plan_key === member.plan.plan_key && ref.task_id === taskId)) return false;
    }
  }
  return true;
}

/** Commit SHAs written in the completion evidence/notes of the predecessors, kept only when the repo knows them as commits. */
function evidenceCommits(repoRoot, store, refs) {
  const found = new Set();
  for (const ref of refs) {
    const state = store.members.find(({ plan }) => plan.plan_key === ref.plan_key)?.tasks.find(({ task_id: id }) => id === ref.task_id);
    const text = JSON.stringify(state?.evidence ?? '') ?? '';
    for (const sha of text.match(SHA) ?? []) {
      if (found.size >= MAX_COMMITS) break;
      try { execFileSync('git', ['cat-file', '-e', `${sha}^{commit}`], { cwd: repoRoot, stdio: 'ignore' }); found.add(sha); } catch { /* not a commit */ }
    }
  }
  return [...found];
}

async function wiringOf(repoRoot, store, refs) {
  const commits = evidenceCommits(repoRoot, store, refs);
  if (commits.length === 0) return null;
  const answer = await inspectPredecessorWiring({ repoRoot, commits });
  if (answer.available !== true) return null;
  const unwired = answer.functions.filter((fn) => fn.test_only_or_unwired)
    .map(({ path, symbol, range }) => ({ path, symbol, range }));
  return { available: true, commits, unwired,
    functions: answer.functions.map(({ path, symbol, production_callers: prod, test_callers: tests, test_only_or_unwired: flag }) =>
      ({ path, symbol, production_callers: prod.length, test_callers: tests.length, test_only_or_unwired: flag })),
    truncated: answer.truncated === true };
}

/**
 * -> { join_briefing?, goal_briefing? } for one task; {} when neither applies or anything fails.
 * join_briefing: >= 2 predecessors (in-plan edges, joins, cross-plan connections). goal_briefing (`goal: true`, start only): no successor.
 */
export async function taskBriefings({ repoRoot, store, planKey, taskId, goal = false }) {
  try {
    const member = store.members.find(({ plan }) => plan.plan_key === planKey);
    if (member === undefined) return {};
    // A finished task needs no briefing; computing one for it ran the git/sensor scan on every `todo show` of a done join task.
    const status = member.tasks.find(({ task_id: id }) => id === taskId)?.status;
    if (status === 'done' || status === 'retired') return {};
    const refs = predecessorsOf(store, member, taskId);
    const out = {};
    if (refs.length >= 2) {
      const wiring = await wiringOf(repoRoot, store, refs).catch(() => null);
      out.join_briefing = { guidance: JOIN_GUIDANCE, predecessor_ids: refs.map((ref) => refText(ref, planKey)),
        ...(wiring === null ? {} : { wiring }) };
    }
    if (goal && hasNoSuccessor(store, member, taskId)) out.goal_briefing = { guidance: GOAL_GUIDANCE };
    return out;
  } catch {
    return {};
  }
}
