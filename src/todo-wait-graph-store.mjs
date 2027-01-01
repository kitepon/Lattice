// Wait graph store (docs/architecture/dfd-wait-graph.md §1, §3): persistence of the derived `lattice.wait_graph.v1` index.
// A leaf: it imports only the shared lock and the Store's cheap display-source reader, never Plan (the global recompute
// is passed in as a pure function), and never takes a chart Store lock while holding the index lock.

import { createHash, randomBytes } from 'node:crypto';
import { lstat, mkdir, open, readdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';

import { renamePublishedFile, syncPublishedFile } from './fs-publish.mjs';
import { StoreLockError, withStoreLock } from './store-lock.mjs';
import { readTodoStoreDisplaySource } from './todo-store-display.mjs';

export const WAIT_GRAPH_SCHEMA = 'lattice.wait_graph.v1';
export const WAIT_GRAPH_CHARTS_ROOT_ENV = 'LATTICE_CHARTS_ROOT';
export const WAIT_GRAPH_LOCK_WAIT_MS = 500;
const MANIFEST = path.join('.lattice', 'todo', 'manifest.json');

/** `{indexPath, lockPath, chartsRoot}`: one file next to the charts, or the chart's own `.lattice/generated` when standalone. */
export function resolveWaitGraphPaths({ repoRoot, env = process.env } = {}) {
  const value = env?.[WAIT_GRAPH_CHARTS_ROOT_ENV];
  if (typeof value === 'string' && value !== '') {
    const chartsRoot = path.resolve(value);
    return { indexPath: path.join(chartsRoot, '.lattice-wait-graph.json'),
      lockPath: path.join(chartsRoot, '.lattice-wait-graph.lock'), chartsRoot };
  }
  const directory = path.join(path.resolve(repoRoot), '.lattice', 'generated');
  return { indexPath: path.join(directory, 'wait-graph.json'), lockPath: path.join(directory, '.lattice-wait-graph.lock'),
    chartsRoot: null };
}

const emptyIndex = () => ({ schema: WAIT_GRAPH_SCHEMA, updated_at: null, charts: {}, deadlocks: [], broken_waits: [], unread_charts: [] });
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Lock-free read (writers publish by rename, so a read sees a whole file). Never throws for a missing or damaged file. */
export async function readWaitGraphIndex({ repoRoot, env = process.env } = {}) {
  const { indexPath } = resolveWaitGraphPaths({ repoRoot, env });
  let text;
  try { text = await readFile(indexPath, 'utf8'); } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return { status: 'absent', index: null };
    return { status: 'corrupt', index: null, error: error?.code ?? 'read_failed' };
  }
  let index;
  try { index = JSON.parse(text); } catch { return { status: 'corrupt', index: null, error: 'json_invalid' }; }
  if (!isObject(index) || index.schema !== WAIT_GRAPH_SCHEMA || !isObject(index.charts)) {
    return { status: 'corrupt', index: null, error: 'schema_invalid' };
  }
  return { status: 'ok', index };
}

/** The wait token of an already-read display source (`readTodoStoreDisplaySource`), so its holder reads the chart once. */
export function chartWaitTokenOf(source) {
  return createHash('sha256').update(JSON.stringify(source)).digest('hex');
}

/** Cheap freshness token of one chart: a digest of its display source (file reads only, no Store lock, no replay). */
export async function observeChartWaitToken({ repoRoot }) {
  return chartWaitTokenOf(await readTodoStoreDisplaySource({ repoRoot }));
}

/** `{charts: [{project_id, repoRoot}], findings}`: the same discovery as `charts list` (direct children holding a Store manifest). */
export async function listChartsUnderRoot({ chartsRoot }) {
  if (typeof chartsRoot !== 'string' || chartsRoot === '') return { charts: [], findings: [{ project_id: null, reason: 'charts_root_unset' }] };
  let entries;
  try { entries = await readdir(chartsRoot, { withFileTypes: true }); } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return { charts: [], findings: [] };
    return { charts: [], findings: [{ project_id: null, reason: error?.code ?? 'chart_unreadable' }] };
  }
  const charts = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const info = await lstat(path.join(chartsRoot, entry.name, MANIFEST)).catch(() => null);
    if (info !== null) charts.push({ project_id: entry.name, repoRoot: path.join(chartsRoot, entry.name) });
  }
  charts.sort((left, right) => (left.project_id < right.project_id ? -1 : left.project_id > right.project_id ? 1 : 0));
  return { charts, findings: [] };
}

async function publish(indexPath, index) {
  await mkdir(path.dirname(indexPath), { recursive: true });
  const temporary = `${indexPath}.${process.pid}-${randomBytes(6).toString('hex')}.tmp`;
  const handle = await open(temporary, 'wx', 0o644);
  try {
    await handle.writeFile(`${JSON.stringify(index)}\n`);
    await syncPublishedFile(handle, indexPath);
  } finally { await handle.close(); }
  try { await renamePublishedFile(temporary, indexPath); } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

/**
 * Under the leaf lock: apply `edit(charts)` (returns whether it changed anything), recompute the global part with the
 * caller's pure `recomputeGlobal(charts) -> {deadlocks, broken_waits, unread_charts}`, and publish. A busy lock is a
 * non-fatal `{skipped: 'lock_busy'}`: the committed mutation never fails for the index (the next write or checked read retries).
 */
async function withIndex({ repoRoot, env, waitMs, recomputeGlobal }, edit) {
  const { indexPath, lockPath } = resolveWaitGraphPaths({ repoRoot, env });
  try {
    return await withStoreLock({ lockPath, waitMs }, async () => {
      const read = await readWaitGraphIndex({ repoRoot, env });
      const index = read.status === 'ok' ? read.index : emptyIndex();
      const outcome = await edit(index.charts);
      if (!outcome.changed) return { written: false, ...outcome.report };
      const global = recomputeGlobal(index.charts) ?? {};
      const charts = Object.fromEntries(Object.keys(index.charts).sort().map((id) => [id, index.charts[id]]));
      await publish(indexPath, { schema: WAIT_GRAPH_SCHEMA, updated_at: new Date().toISOString(), charts,
        deadlocks: global.deadlocks ?? [], broken_waits: global.broken_waits ?? [], unread_charts: global.unread_charts ?? [] });
      return { written: true, ...outcome.report };
    });
  } catch (error) {
    if (error instanceof StoreLockError) return { skipped: 'lock_busy' };
    throw error;
  }
}

const chartRootOf = (repoRoot, chartsRoot, projectId) => (chartsRoot === null ? path.resolve(repoRoot) : path.join(chartsRoot, projectId));

/** R3: a slice is installed only if the chart's token is still the one it was built from; a live token that cannot be read drops it. */
async function slicesMatching({ repoRoot, chartsRoot }, slices) {
  const installed = [];
  const dropped = [];
  for (const [projectId, slice] of slices) {
    let live = null;
    try { live = await observeChartWaitToken({ repoRoot: chartRootOf(repoRoot, chartsRoot, projectId) }); } catch { /* unreadable chart: drop */ }
    (isObject(slice) && typeof slice.token === 'string' && slice.token === live ? installed : dropped).push([projectId, slice]);
  }
  return { installed, dropped };
}

/** One chart's post-commit swap. */
export function swapWaitGraphChartSlice({ repoRoot, env = process.env, projectId, slice, recomputeGlobal, waitMs = WAIT_GRAPH_LOCK_WAIT_MS }) {
  return replaceWaitGraphSlices({ repoRoot, env, updates: { [projectId]: slice }, removedProjectIds: [], recomputeGlobal, waitMs });
}

/** Batch swap (`todo waits`, host pull): `updates` is `{projectId: slice}` (or a Map); `removedProjectIds` prunes deleted charts. */
export async function replaceWaitGraphSlices({ repoRoot, env = process.env, updates = {}, removedProjectIds = [], recomputeGlobal,
  waitMs = WAIT_GRAPH_LOCK_WAIT_MS }) {
  const { chartsRoot } = resolveWaitGraphPaths({ repoRoot, env });
  const entries = updates instanceof Map ? [...updates] : Object.entries(updates);
  return withIndex({ repoRoot, env, waitMs, recomputeGlobal }, async (charts) => {
    // The live tokens are read inside the lock so no newer install can slip between the check and the write (file reads only).
    const { installed, dropped } = await slicesMatching({ repoRoot, chartsRoot }, entries);
    const removed = removedProjectIds.filter((id) => Object.hasOwn(charts, id));
    for (const [id, slice] of installed) charts[id] = slice;
    for (const id of removed) delete charts[id];
    return { changed: installed.length + removed.length > 0, report: { installed: installed.map(([id]) => id),
      dropped: dropped.map(([id]) => id), removed } };
  });
}
