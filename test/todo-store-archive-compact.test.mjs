// archived-plan-compact-20261230: todo compact covers archived plans and packs the sealed journal segments of superseded versions.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { gunzipSync } from 'node:zlib';

import { canonicalizeTodoArtifact } from '../src/todo-contracts.mjs';
import { compactTodoVersions, createTodoStoreWriter, readRetainedVersion, readTodoArchivedPlan } from '../src/todo-store.mjs';
import { readJournal } from '../src/todo-store-journal.mjs';
import { fixtureArgv } from './support/todo-add-fixture.mjs';

const CLI = path.resolve(import.meta.dirname, '../bin/lattice.mjs');
const ENV = { NO_COLOR: '1', LATTICE_DASHBOARD_AUTOSTART: '0', LATTICE_RUNTIME_ERROR_REPORTING: '0',
  LATTICE_TODO_ACTOR_HOST: 'fixture', LATTICE_TODO_ACTOR_SESSION: 'fixture', LATTICE_TODO_ACTOR_AGENT: 'bot-a' };

const run = (root, args) => {
  const result = spawnSync(process.execPath, fixtureArgv(CLI, args), { cwd: root, encoding: 'utf8', maxBuffer: 1 << 26,
    env: { ...process.env, ...ENV } });
  assert.equal(result.status, 0, `${args.join(' ')}\n${result.stderr.slice(0, 600)}\n${result.stdout.slice(0, 600)}`);
  return JSON.parse(result.stdout);
};
const compact = (root, options = {}) => compactTodoVersions({ repoRoot: root,
  writer: createTodoStoreWriter({ caller: 'g5-authoring' }), limit: 40, ...options });
const files = async (directory) => {
  const found = {};
  for (const name of (await readdir(directory, { recursive: true })).sort()) {
    found[name.replaceAll('\\', '/')] = await readFile(path.join(directory, name)).catch(() => null);
  }
  return found;
};

async function createPlan(root, planKey) {
  await writeFile(path.join(root, `${planKey}.input.json`), JSON.stringify({
    schema: 'lattice.plan_create_input.v5', plan_key: planKey, phases: [{ phase_id: 'ph', title: 'phase' }],
    tasks: [{ task_id: 't0', title: 't0', phase_id: 'ph', lane: 'bot-c', kind: 'task', design_memo: 'NO_PLAN' }],
    hard_dependencies: [], joins: [],
  }));
  run(root, ['plan', 'create', '--input', `${planKey}.input.json`]);
}

/**
 * Chart with an unfinished plan `open` and each of `keys` revised twice (two superseded versions) with the original files of
 * every superseded version captured; `finish` then completes them so the chart archives them.
 */
async function chart(context, keys = ['done']) {
  const root = await mkdtemp(path.join(tmpdir(), 'lattice-archive-compact-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '--quiet'], { cwd: root });
  await createPlan(root, 'open');
  const originals = {};
  for (const planKey of keys) {
    await createPlan(root, planKey);
    originals[planKey] = new Map();
    const base = path.join(root, '.lattice/todo/plans', planKey);
    for (const task of ['t1', 't2']) {
      const version = (await readdir(base, { withFileTypes: true }))
        .find((item) => item.isDirectory() && !originals[planKey].has(item.name)).name;
      originals[planKey].set(version, await files(path.join(base, version)));
      run(root, ['todo', 'add', '--plan', planKey, '--task', task, '--title', task, '--phase', 'ph', '--lane', 'bot-c',
        '--after', 't0', '--design-memo', 'NO_PLAN']);
    }
  }
  const finish = () => {
    for (const planKey of keys) {
      for (const task of ['t0', 't1', 't2']) {
        run(root, ['todo', 'start', '--plan', planKey, '--task', task, '--override-reason', 'test']);
        run(root, ['todo', 'done', '--plan', planKey, '--task', task, '--message', 'finished']);
      }
      run(root, ['todo', 'phase', 'close-unaudited', '--plan', planKey, '--phase', 'ph', '--reason', 'test']);
    }
  };
  return { root, originals, finish };
}

const archivedBase = (root, planKey) => path.join(root, '.lattice/todo/archive/plans', planKey);
/** Put a superseded version back to how it was before compaction. */
async function uncompact(base, version, original) {
  await rm(path.join(base, version), { recursive: true, force: true });
  for (const [name, bytes] of Object.entries(original)) {
    const file = path.join(base, version, name);
    if (bytes === null) await mkdir(file, { recursive: true });
    else { await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, bytes); }
  }
}
/** What a large revision genesis leaves behind: the journal as a plain sealed segment (the packed active one is then redundant). */
async function seal(base, version) {
  const journal = path.join(base, version, 'journal');
  const bytes = gunzipSync(await readFile(path.join(journal, 'active.jsonl.gz')));
  const events = bytes.toString('utf8').trimEnd().split('\n').map((line) => JSON.parse(line));
  const name = [events[0].sequence, events.at(-1).sequence].map((value) => String(value).padStart(12, '0'))
    .concat('0'.repeat(64), createHash('sha256').update(bytes).digest('hex')).join('-') + '.jsonl';
  await mkdir(path.join(journal, 'sealed'), { recursive: true });
  await writeFile(path.join(journal, 'sealed', name), bytes);
  return { file: path.join(journal, 'sealed', name), bytes };
}
const journalRef = (planKey, version) => `.lattice/todo/archive/plans/${planKey}/${version}/journal/active.jsonl`;
const entry = (result, key) => result.plans.find(({ plan_key: planKey }) => planKey === key);

test('todo compact compacts an archived plan, rebuilds it exactly and leaves the active version alone', { timeout: 240000 }, async (context) => {
  const { root, originals, finish } = await chart(context);
  finish();
  const base = archivedBase(root, 'done');
  const before = (await readTodoArchivedPlan({ repoRoot: root, planKey: 'done' })).members[0];
  const activeBefore = await files(path.join(base, before.plan.plan_version));
  const shown = run(root, ['todo', 'show', '--plan', 'done', '--task', 't0', '--json']);
  for (const [version, original] of originals.done) await uncompact(base, version, original);

  const result = await compact(root);
  assert.deepEqual(entry(result, 'done'), { plan_key: 'done', compacted: 2, packed: 0, stopped: null, next_version: null, archived: true });
  assert.equal(result.more, false);
  for (const [version, original] of originals.done) {
    assert.equal((await readdir(path.join(base, version))).includes('plan.json'), false, version);
    const rebuilt = await readRetainedVersion(root, '.lattice/todo/archive/plans/done', version, before.plan);
    assert.equal(canonicalizeTodoArtifact(rebuilt.plan), canonicalizeTodoArtifact(JSON.parse(original['plan.json'])));
    if (original['revision.json'] !== undefined) {
      assert.equal(canonicalizeTodoArtifact(rebuilt.revision), canonicalizeTodoArtifact(JSON.parse(original['revision.json'])));
    }
    assert.deepEqual(gunzipSync(await readFile(path.join(base, version, 'journal/active.jsonl.gz'))), original['journal/active.jsonl']);
  }
  assert.deepEqual(await files(path.join(base, before.plan.plan_version)), activeBefore);
  assert.deepEqual(run(root, ['todo', 'show', '--plan', 'done', '--task', 't0', '--json']), shown);
  run(root, ['todo', 'verify', '--archive', '--json']);
  assert.equal(entry(await compact(root), 'done'), undefined);
});

test('sealed segments are packed and read the same; a killed pack is finished', { timeout: 240000 }, async (context) => {
  const { root, originals, finish } = await chart(context);
  finish();
  const base = archivedBase(root, 'done');
  const versions = [...originals.done.keys()];
  const sealed = [];
  for (const version of versions) sealed.push(await seal(base, version));
  const events = () => Promise.all(versions.map(async (version) => (await readJournal(root, journalRef('done', version))).events));
  const before = await events();
  const shown = run(root, ['todo', 'show', '--plan', 'done', '--task', 't0', '--json']);

  // Killed after the durable .gz, before the plain file is removed.
  const url = new URL('../src/todo-store.mjs', import.meta.url);
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    const { compactTodoVersions, createTodoStoreWriter } = await import(${JSON.stringify(url.href)});
    await compactTodoVersions({ repoRoot: ${JSON.stringify(root)}, writer: createTodoStoreWriter({ caller: 'g5-authoring' }),
      onProtocolStage: () => process.kill(process.pid, 'SIGKILL') });
  `], { encoding: 'utf8' });
  assert.notEqual(child.status, 0, child.stderr);
  // A write cut short leaves a temporary file that sorts before every segment.
  await writeFile(path.join(path.dirname(sealed[1].file), '.000.jsonl.gz.1.aaaaaaaaaaaa.tmp'), 'half');
  assert.deepEqual(await events(), before);

  const result = await compact(root);
  assert.deepEqual(entry(result, 'done'), { plan_key: 'done', compacted: 0, packed: 2, stopped: null, next_version: null, archived: true });
  for (const { file, bytes } of sealed) {
    assert.deepEqual(await readdir(path.dirname(file)), [`${path.basename(file)}.gz`]);
    assert.deepEqual(gunzipSync(await readFile(`${file}.gz`)), bytes);
  }
  assert.deepEqual(await events(), before);
  assert.deepEqual(run(root, ['todo', 'show', '--plan', 'done', '--task', 't0', '--json']), shown);
});

test('a bad version is reported on its own plan and marked without stopping the others; the limit counts over all plans', { timeout: 240000 }, async (context) => {
  const { root, originals, finish } = await chart(context, ['a', 'b']);
  finish();
  const [oldestA, middleA] = originals.a.keys();
  const [oldestB] = originals.b.keys();
  // a: a corrupt record with an older version still waiting behind it (stopped the whole command before).
  await uncompact(archivedBase(root, 'a'), oldestA, originals.a.get(oldestA));
  await writeFile(path.join(archivedBase(root, 'a'), middleA, 'compact.json.gz'), 'corrupt');
  // b: a version no chain points to, and a segment whose bytes do not match its name.
  await uncompact(archivedBase(root, 'b'), 'rev-outside', originals.b.get(oldestB));
  const broken = await seal(archivedBase(root, 'b'), oldestB);
  await writeFile(broken.file, `${broken.bytes.toString('utf8')}\n`);

  const first = await compact(root);
  assert.equal(entry(first, 'a').stopped, 'compact_record_invalid');
  assert.deepEqual([entry(first, 'b').stopped, entry(first, 'b').next_version, first.more], ['outside_chain', 'rev-outside', false]);
  const mark = async (key) => JSON.parse(await readFile(path.join(root, '.lattice/generated/store-compact-skip', `${key}.json`))).versions;
  assert.deepEqual(await mark('a'), { [oldestA]: 'compact_record_invalid' });
  assert.deepEqual(await mark('b'), { 'rev-outside': 'outside_chain' });
  assert.equal((await readdir(path.join(archivedBase(root, 'b'), 'rev-outside'))).includes('plan.json'), true);
  assert.equal(entry(await compact(root), 'b').stopped, 'outside_chain');

  await rm(path.join(archivedBase(root, 'b'), 'rev-outside'), { recursive: true });
  assert.equal(entry(await compact(root), 'b').stopped, 'segment_digest_mismatch');
  assert.equal((await readdir(path.dirname(broken.file))).includes(path.basename(broken.file)), true);

  for (const [version, original] of originals.a) await uncompact(archivedBase(root, 'a'), version, original);
  // The mark stays until --plan asks for a retry.
  assert.equal(entry(await compact(root), 'a').stopped, 'compact_record_invalid');
  for (const [version, original] of originals.a) await uncompact(archivedBase(root, 'a'), version, original);
  const retried = await compact(root, { limit: 1, planKey: 'a' });
  assert.deepEqual([retried.more, entry(retried, 'a').stopped, entry(retried, 'a').compacted], [true, 'limit', 1]);
  assert.equal(entry(await compact(root, { planKey: 'a' }), 'a').compacted, 1);
});

test('one lock hold does not grow with the number of versions', { timeout: 240000 }, async (context) => {
  const { root, originals, finish } = await chart(context);
  finish();
  const base = archivedBase(root, 'done');
  const [first] = originals.done.keys();
  await seal(base, first);
  for (let index = 0; index < 1000; index += 1) await cp(path.join(base, first), path.join(base, `rev-copy${index}`), { recursive: true });
  const holds = [];
  const result = await compact(root, { limit: 100, onLockHold: (ms) => holds.push(ms) });
  assert.equal(result.more, true);
  assert.equal(holds.length, 102); // the listing, the read of the working plan `open`, then one per segment
  assert.ok(Math.max(...holds) < 1000, `longest hold ${Math.max(...holds)} ms`);
});

const marks = (root, key) => readFile(path.join(root, '.lattice/generated/store-compact-skip', `${key}.json`), 'utf8').catch(() => null);

test('a plan archived during the chain walk is not skip-marked', { timeout: 240000 }, async (context) => {
  const { root, originals, finish } = await chart(context);
  const working = path.join(root, '.lattice/todo/plans/done');
  for (const [version, original] of originals.done) await uncompact(working, version, original);
  const newest = [...originals.done.keys()].at(-1);
  let archived = false;
  // Archive the plan right after the first version's record is written, before the walk reads the next one.
  const first = await compact(root, { onLockHold: () => {
    if (archived || !existsSync(path.join(working, newest, 'compact.json.gz'))) return;
    archived = true;
    finish();
  } });
  assert.equal(existsSync(working), false);
  assert.equal(entry(first, 'done').stopped, null);
  assert.equal(await marks(root, 'done'), null);
  const second = entry(await compact(root), 'done');
  assert.deepEqual([second.compacted, second.stopped], [1, null]);
});

test('a revision landing during the sweep is not a failure', { timeout: 240000 }, async (context) => {
  const { root } = await chart(context);
  let added = false;
  const result = await compact(root, { onLockHold: () => {
    if (added) return;
    added = true; // after the plans are listed, before `done` is read
    run(root, ['todo', 'add', '--plan', 'done', '--task', 't3', '--title', 't3', '--phase', 'ph', '--lane', 'bot-c',
      '--after', 't0', '--design-memo', 'NO_PLAN']);
  } });
  assert.equal(added, true);
  assert.deepEqual(result.plans.filter(({ stopped }) => stopped !== null), []);
  assert.equal(await marks(root, 'done'), null);
});
