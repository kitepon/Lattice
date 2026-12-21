#!/usr/bin/env node

import { TODO_STATUS_DISPATCH_ONLY, projectTodoStatus } from '../src/todo-status.mjs';
import { createTodoStoreCache, todoStoreReadFailurePhase } from '../src/todo-store-cache.mjs';
import { createTodoGanttDisplayServing } from '../src/todo-cli.mjs';
import {
  forgetTodoDashboardDaemonRecord,
  createTodoDashboardStaleProbe,
  readVisibleTodoDashboardProjects,
  todoDashboardMemberNeedsVisibility,
  writeTodoDashboardDaemonRecord,
  writeTodoDashboardShutdownSecret,
} from '../src/todo-dashboard-registry.mjs';
import {
  createTodoGanttProjectRegistry,
  startTodoGanttDashboardServer,
} from '../src/todo-gantt-live.mjs';
import { randomBytes } from 'node:crypto';
import { dashboardLifecyclePhase } from '../src/dashboard-lifecycle-ipc.mjs';

const args = process.argv.slice(2);
if (args.length === 2 && args[0] === '--supervised-runtime' && process.connected
  && args[1] === process.env.LATTICE_DASHBOARD_RUNTIME_DIR) args.splice(0, 2);
if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
  process.stdout.write('Usage: lattice-dashboard\n');
  process.exit(0);
}
if (args.length > 0) {
  process.stderr.write('Usage: lattice-dashboard\n');
  process.exit(2);
}

const env = process.env;
const configured = env.LATTICE_DASHBOARD_PORT;
const portValid = typeof configured === 'string' && /^(?:0|[1-9][0-9]{0,4})$/u.test(configured)
  && Number(configured) <= 65_535;
const port = portValid ? Number(configured) : 0;
if (configured !== undefined && configured !== '' && !portValid) {
  process.emitWarning(`LATTICE_DASHBOARD_PORT=${JSON.stringify(configured)} is not an integer 0..65535; using port ${0}`,
    { code: 'LATTICE_DASHBOARD_PORT_INVALID' });
}
const registry = createTodoGanttProjectRegistry();
const roots = new Map();
const reportedStoreReadFailures = new Map();
// room 2488's "gantt serve固着" symptom (a dashboard stuck on stale/broken state that
// only a process restart cleared, with the store and git both already fixed) traced to
// this cache — see src/todo-store-cache.mjs for why it is content-digest keyed rather
// than stat()-fingerprint keyed.
const storeCache = createTodoStoreCache({ persistReceipts: false });
const readCachedStore = (repoRoot) => storeCache.read(repoRoot);

// After ready, the 1 s sync reports only its outcome: the supervisor rewrites the record
// (fsync) on every phase change, so routine registry/store steps would write it twice a second.
let serving = false;

const staleProbe = createTodoDashboardStaleProbe({ env,
  readActive: async (entry) => {
    if (!serving) dashboardLifecyclePhase('store');
    const store = await readCachedStore(entry.repo_root);
    const active = projectTodoStatus(store, TODO_STATUS_DISPATCH_ONLY).active_set.length > 0
      || store.members.some(todoDashboardMemberNeedsVisibility);
    reportedStoreReadFailures.delete(entry.project_id);
    return active;
  },
  onReadError: (entry, error) => {
    const phase = todoStoreReadFailurePhase(error);
    if (reportedStoreReadFailures.get(entry.project_id) !== phase) {
      reportedStoreReadFailures.set(entry.project_id, phase);
      // This finite stage survives in the parent's receipt without project/error text.
      // A lost supervisor leaves no stderr reader; do not create an EPIPE failure
      // in an otherwise serving daemon by writing to its abandoned pipe.
      dashboardLifecyclePhase(phase);
    }
  },
});

async function synchronize() {
  if (!serving) dashboardLifecyclePhase('registry');
  staleProbe.beginTick();
  const active = await readVisibleTodoDashboardProjects({ env,
    projectHasActiveRun: staleProbe.projectHasActiveRun });
  staleProbe.endTick();
  const activeIds = new Set(active.map(({ project_id: projectId }) => projectId));
  for (const projectId of roots.keys()) {
    if (!activeIds.has(projectId)) {
      registry.unregister(projectId);
      roots.delete(projectId);
    }
  }
  for (const entry of active) {
    const binding = `${entry.repo_root}\0${entry.display_name}`;
    if (roots.get(entry.project_id) === binding) continue;
    registry.unregister(entry.project_id);
    registry.register({
      projectId: entry.project_id,
      displayName: entry.display_name,
      // 描画とheadは型付きの表示結果を読む（不整合でも500にせず、状態として出す）。
      ...createTodoGanttDisplayServing({ repoRoot: entry.repo_root, projectId: entry.project_id }),
    });
    roots.set(entry.project_id, binding);
  }
  return active.length;
}

let closing = null;

/**
 * 終了経路はsignalだけではない——配信するprojectが尽きた時と同期に失敗した時も
 * ここを通る。どの経路でも自分の登録簿記録を落とす。消し損ねても次のdaemon起動が
 * 掃除するので、後始末の失敗で終了を止めない。
 */
function close() {
  if (closing === null) {
    dashboardLifecyclePhase('close');
    clearInterval(timer);
    closing = (async () => {
      let cleanupFailure = false;
      try { await forgetTodoDashboardDaemonRecord({ env }); }
      catch { cleanupFailure = true; dashboardLifecyclePhase('cleanup_failed'); }
      try { await dashboard.close(); }
      catch (error) { dashboardLifecyclePhase('close_failed'); throw error; }
      if (cleanupFailure) throw new Error('dashboard record cleanup failed');
    })();
  }
  return closing;
}

function exit(code) {
  close().then(() => process.exit(code), () => process.exit(code === 0 ? 1 : code));
}

await synchronize();
dashboardLifecyclePhase('listen');
// SEC-164: only a caller that can read this 0600 file (the same user) may stop the daemon over HTTP.
const shutdownSecret = randomBytes(32).toString('hex');
const dashboard = await startTodoGanttDashboardServer({
  registry,
  port,
  shutdownSecret,
  onShutdown: process.platform === 'win32' ? () => {
    dashboardLifecyclePhase('shutdown_request'); exit(0);
  } : null,
});
await writeTodoDashboardShutdownSecret({ secret: shutdownSecret, env });
await writeTodoDashboardDaemonRecord({ port: dashboard.port, env });
dashboardLifecyclePhase('ready');
serving = true;
const timer = setInterval(() => synchronize().then((count) => {
  dashboardLifecyclePhase('periodic_sync');
  if (count === 0) { dashboardLifecyclePhase('empty_shutdown'); exit(0); }
}).catch(() => { dashboardLifecyclePhase('sync_failed'); exit(1); }), 1_000);
process.on('message', (message) => {
  if (message?.type === 'dashboard_shutdown') {
    dashboardLifecyclePhase('shutdown_request'); exit(0);
  }
});
process.once('SIGINT', () => { dashboardLifecyclePhase('shutdown_request'); exit(0); });
process.once('SIGTERM', () => { dashboardLifecyclePhase('shutdown_request'); exit(0); });
