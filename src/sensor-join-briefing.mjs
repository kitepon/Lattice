// Sensor join briefing helper: which functions did the predecessor commits change, and does production code call them?
// Strictly fail-open: never throws, never blocks; anything missing answers `available: false` with a reason.
import { existsSync } from 'node:fs';
import path from 'node:path';

import { resolveAnchors } from './sensor-resolve.mjs';
import { touchedFunctions } from './sensor-touched.mjs';
import { withObservedTree } from './todo-independence-authoritative-observation.mjs';

const TEST_PATH = /(^|\/)tests?\/|__tests__|\.test\.|\.spec\./u;
const DEFAULT_MAX_FUNCTIONS = 50;
const reasonOf = (error) => `${error?.code ?? error?.name ?? 'error'}: ${error?.message ?? String(error)}`;
const unavailable = (reason) => ({ available: false, reason, functions: [] });

/**
 * Changed functions of the predecessor work with their direct callers split into production and test callers.
 * Input: `repoRoot` plus either `commits` (each commit `<sha>^..<sha>`) or `baseRef..headRef` (headRef defaults to HEAD).
 * -> `{available: true, functions: [{range, path, symbol, kind, start_line, end_line, production_callers[], test_callers[],
 *     callers_known, callers_truncated, test_only_or_unwired}], ranges: [{from, to, available, reason?}], truncated}`
 *    or `{available: false, reason, functions: []}`. `test_only_or_unwired` is true only when the index resolved the function
 *    and found no production caller; a function the index cannot resolve has `callers_known: false` and is never called unwired.
 *    Callers come from `resolveAnchors --related` (at most 20 direct callers; `callers_truncated` says so).
 */
export async function inspectPredecessorWiring({ repoRoot, baseRef, headRef = 'HEAD', commits, maxFunctions = DEFAULT_MAX_FUNCTIONS } = {}) {
  try {
    if (typeof repoRoot !== 'string' || repoRoot === '') return unavailable('repoRoot is required');
    if (!existsSync(path.join(repoRoot, '.git'))) return unavailable(`not a git repository: ${repoRoot}`);
    if (!existsSync(path.join(repoRoot, '.lattice/sensor/sensor.db'))) return unavailable('sensor index is missing: run lattice sensor init');
    const cap = Number.isInteger(maxFunctions) && maxFunctions >= 0 ? maxFunctions : DEFAULT_MAX_FUNCTIONS;
    const wanted = Array.isArray(commits) && commits.length > 0
      ? commits.map((sha) => ({ from: `${sha}^`, to: sha }))
      : typeof baseRef === 'string' && baseRef !== '' ? [{ from: baseRef, to: headRef }] : [];
    if (wanted.length === 0) return unavailable('no commits or baseRef given');

    const ranges = [];
    const functions = [];
    let truncated = false;
    for (const range of wanted) {
      try {
        const answer = await touchedFunctions({ repoRoot, from: range.from, to: range.to });
        ranges.push({ from: answer.from_sha, to: answer.to_sha, available: true });
        for (const fn of await withCallers(repoRoot, answer)) {
          if (functions.length >= cap) { truncated = true; break; }
          functions.push(fn);
        }
      } catch (error) {
        ranges.push({ from: range.from, to: range.to, available: false, reason: reasonOf(error) });
      }
    }
    if (!ranges.some((r) => r.available)) return unavailable(`no range could be resolved: ${ranges.map((r) => r.reason).join('; ')}`);
    return { available: true, functions, ranges, truncated };
  } catch (error) {
    return unavailable(reasonOf(error));
  }
}

async function withCallers(repoRoot, { from_sha: fromSha, to_sha: toSha, touched }) {
  if (touched.length === 0) return [];
  const anchors = touched.map(({ path: file, symbol }) => ({ path: file, symbol }));
  const answer = await withObservedTree({ repoRoot, sha: toSha }, (root) => resolveAnchors({ root, anchors, related: true }));
  return touched.map((fn) => {
    // Overloads return several spans under one name; their callers are merged.
    const spans = answer.resolved.filter((r) => r.path === fn.path && r.symbol === fn.symbol);
    const seen = new Set();
    const callers = spans.flatMap((r) => r.related?.callers ?? [])
      .filter((c) => { const key = `${c.path}#${c.qualified}:${c.start_line}`; return !seen.has(key) && seen.add(key); });
    const production = callers.filter((c) => !TEST_PATH.test(c.path));
    return {
      range: `${fromSha}..${toSha}`, path: fn.path, symbol: fn.symbol, kind: fn.kind, start_line: fn.start_line, end_line: fn.end_line,
      production_callers: production, test_callers: callers.filter((c) => TEST_PATH.test(c.path)),
      callers_known: spans.length > 0, callers_truncated: spans.some((r) => r.related?.truncated === true),
      test_only_or_unwired: spans.length > 0 && production.length === 0,
    };
  });
}
