// A read opens no more retained versions than it needs, and a caller may name the plans it reads.
// docs/architecture/dfd-store-read-perf.md "Part 3: Retained versions and named plans".
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fixtureArgv } from './support/todo-add-fixture.mjs';

import { readTodoStore, readTodoStoreReadOnly } from '../src/todo-store.mjs';
import { inheritedTodoCoordination } from '../src/todo-store-retained.mjs';

const CLI = path.resolve(import.meta.dirname, '../bin/lattice.mjs');

async function chartWith(context, planKeys) {
  const root = await mkdtemp(path.join(tmpdir(), 'lattice-old-versions-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const chart = path.join(root, 'delta');
  await mkdir(chart);
  execFileSync('git', ['init', '--quiet'], { cwd: chart, stdio: 'pipe' });
  const ok = (args) => {
    const result = spawnSync(process.execPath, fixtureArgv(CLI, args), { cwd: chart, encoding: 'utf8',
      env: { ...process.env, NO_COLOR: '1', LATTICE_DASHBOARD_AUTOSTART: '0', LATTICE_RUNTIME_ERROR_REPORTING: '0',
        LATTICE_CHARTS_ROOT: root,
        LATTICE_TODO_ACTOR_HOST: 'fixture', LATTICE_TODO_ACTOR_SESSION: 'fixture', LATTICE_TODO_ACTOR_AGENT: 'bot-a' } });
    assert.equal(result.status, 0, `${args.slice(0, 3).join(' ')}\n${result.stderr}\n${result.stdout}`);
  };
  for (const key of planKeys) {
    await writeFile(path.join(chart, `${key}.json`), JSON.stringify({
      schema: 'lattice.plan_create_input.v5', plan_key: key, phases: [{ phase_id: 'p', title: 'phase' }],
      tasks: [{ task_id: 'A', title: 'A', phase_id: 'p', lane: 'bot-c', kind: 'task', design_memo: 'NO_PLAN' }], hard_dependencies: [],
    }));
    ok(['plan', 'create', '--input', `${key}.json`]);
  }
  const add = (task) => ok(['todo', 'add', '--plan', planKeys[0], '--task', task, '--title', task, '--phase', 'p',
    '--design-memo', 'NO_PLAN', '--reason', 'later']);
  return { chart, ok, add };
}

test('inherited coordination is the same with a cold, warm and one-revision-old cache and after an unreadable version', async (t) => {
  const { chart, ok, add } = await chartWith(t, ['d']);
  ok(['todo', 'independence', 'mode', '--plan', 'd', '--set', 'conversation', '--reason', 'talk first']);
  const base = path.join(chart, '.lattice/todo/plans/d');
  const saved = path.join(chart, 'saved');
  const cacheFile = path.join(chart, '.lattice/generated/store-inherited-coordination/d.json');
  const member = async () => (await readTodoStore({ repoRoot: chart })).members[0];
  const others = async (keep) => (await readdir(base)).filter((name) => name !== keep);
  // The shape of a plan from before a revision carried the declaration: only the first version holds it.
  const addUncarried = async (task) => {
    add(task);
    const journal = path.join(base, (await member()).plan.plan_version, 'journal');
    for (const name of await readdir(journal)) if (name.startsWith('plan-scoped')) await rm(path.join(journal, name), { recursive: true });
  };
  await addUncarried('B');
  await addUncarried('C');
  const { plan, revision } = await member();
  const previousVersion = revision.predecessor.plan_version;
  const read = (options) => inheritedTodoCoordination(chart, plan, { previousVersion, ...options });
  await rm(cacheFile, { force: true });
  await cp(base, saved, { recursive: true });
  const restore = () => cp(saved, base, { recursive: true });

  const cold = await read({ persist: false });
  assert.equal(cold?.mode, 'conversation');
  assert.equal(existsSync(cacheFile), false, 'persist: false writes nothing');

  // An unreadable version ends the walk as undeclared and is not remembered.
  for (const version of await others(plan.plan_version)) {
    if (version !== previousVersion) await rm(path.join(base, version), { recursive: true });
  }
  assert.equal(await read(), null);
  assert.equal(existsSync(cacheFile), false);
  await restore();
  assert.deepEqual(await read(), cold);

  // Warm: no retained version is opened.
  for (const version of await others(plan.plan_version)) await rm(path.join(base, version), { recursive: true });
  assert.deepEqual(await read(), cold);
  await restore();

  // One revision later: the walk stops at the cached predecessor, so the older versions are not needed.
  await addUncarried('D');
  const next = await member();
  for (const version of await others(next.plan.plan_version)) {
    if (version !== next.revision.predecessor.plan_version) await rm(path.join(base, version), { recursive: true });
  }
  assert.deepEqual(await inheritedTodoCoordination(chart, next.plan,
    { previousVersion: next.revision.predecessor.plan_version }), cold);
  assert.equal(JSON.parse(await readFile(cacheFile, 'utf8')).head_plan_digest, next.plan.predecessor_plan_digest);
});

test('planKeys loads only the named plans and reports no missing endpoint for the others', async (t) => {
  const { chart, ok } = await chartWith(t, ['alpha', 'beta']);
  ok(['todo', 'predecessor', 'add', '--plan', 'alpha', '--task', 'A', '--after', 'beta/A', '--reason', 'order']);
  const whole = await readTodoStoreReadOnly({ repoRoot: chart });
  const named = await readTodoStoreReadOnly({ repoRoot: chart, planKeys: new Set(['alpha', 'unknown']) });
  assert.deepEqual(named.members.map(({ plan }) => plan.plan_key), ['alpha']);
  assert.deepEqual(named.members[0].tasks, whole.members.find(({ plan }) => plan.plan_key === 'alpha').tasks);
  assert.deepEqual(named.manifest, whole.manifest);
  assert.deepEqual(named.cross_plan_findings, []);
});
