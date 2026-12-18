import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  createTodoDashboardStaleProbe,
  pruneStaleTodoDashboardProject,
  readVisibleTodoDashboardProjects,
  registerTodoDashboardActivity,
  TODO_DASHBOARD_STALE_MS,
} from '../src/todo-dashboard-registry.mjs';

const OLD = new Date(Date.now() - TODO_DASHBOARD_STALE_MS - 60_000);

async function fixture(t, names) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'stale-prune-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = { LATTICE_DASHBOARD_RUNTIME_DIR: path.join(root, 'runtime') };
  for (const name of names) {
    await mkdir(path.join(root, name), { recursive: true });
    await registerTodoDashboardActivity({ repoRoot: path.join(root, name), projectId: name,
      sessionId: 's', env, now: OLD });
  }
  const ids = async () => JSON.parse(await readFile(path.join(env.LATTICE_DASHBOARD_RUNTIME_DIR, 'projects.json'), 'utf8'))
    .projects.map((p) => p.project_id);
  return { env, root, ids };
}

test('pruneStale removes only when last_seen_at still matches', async (t) => {
  const { env, root, ids } = await fixture(t, ['a']);
  assert.deepEqual(await pruneStaleTodoDashboardProject({ projectId: 'a',
    expectedLastSeenAt: new Date(OLD.getTime() - 1).toISOString(), env }), { removed: false });
  // A concurrent registration refreshed it after the daemon read the old value.
  await registerTodoDashboardActivity({ repoRoot: path.join(root, 'a'), projectId: 'a', sessionId: 's', env });
  assert.deepEqual(await pruneStaleTodoDashboardProject({ projectId: 'a',
    expectedLastSeenAt: OLD.toISOString(), env }), { removed: false });
  assert.deepEqual(await ids(), ['a']);
  const [{ last_seen_at: fresh }] = await readVisibleTodoDashboardProjects({ env, projectHasActiveRun: () => false });
  assert.deepEqual(await pruneStaleTodoDashboardProject({ projectId: 'a', expectedLastSeenAt: fresh, env }), { removed: true });
  assert.deepEqual(await ids(), []);
});

test('stale probe reads each stale repo once: prunes inactive, keeps active, never loops a failing read', async (t) => {
  const { env, ids } = await fixture(t, ['dormant', 'live', 'broken']);
  const reads = { dormant: 0, live: 0, broken: 0 };
  const errors = [];
  const probe = createTodoDashboardStaleProbe({ env,
    readActive: async ({ project_id: id }) => {
      reads[id] += 1;
      if (id === 'broken') throw new Error('offline stub');
      return id === 'live';
    },
    onReadError: (entry) => errors.push(entry.project_id) });
  const tick = async () => {
    probe.beginTick();
    const visible = await readVisibleTodoDashboardProjects({ env, projectHasActiveRun: probe.projectHasActiveRun });
    probe.endTick();
    return visible.map((p) => p.project_id).sort();
  };
  for (let i = 0; i < 4; i += 1) assert.deepEqual(await tick(), ['live']);
  assert.equal(reads.dormant, 1);
  assert.equal(reads.broken, 1);
  assert.equal(reads.live, 4);
  assert.deepEqual(errors, ['broken']);
  // dormant is pruned; the unreadable one is not (no evidence it is gone).
  assert.deepEqual((await ids()).sort(), ['broken', 'live']);
});
