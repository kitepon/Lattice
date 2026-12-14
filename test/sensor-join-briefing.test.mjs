import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { inspectPredecessorWiring } from '../src/sensor-join-briefing.mjs';
import { runSensorCli } from '../src/sensor-cli.mjs';

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const sink = { write() {} };
const LIB = (n) => [
  `export function wired() { return ${n}; }`, '', `export function unwired() { return ${n}; }`, '',
].join('\n');

async function fixture(t, { index = true } = {}) {
  const repo = await mkdtemp(path.join(tmpdir(), 'lattice-join-briefing-'));
  t.after(() => rm(repo, { recursive: true, force: true }));
  git(repo, 'init', '--quiet');
  git(repo, 'config', 'user.email', 'test@example.com');
  git(repo, 'config', 'user.name', 'test');
  await mkdir(path.join(repo, 'src'));
  await mkdir(path.join(repo, 'test'));
  await writeFile(path.join(repo, 'src/lib.mjs'), LIB(1));
  await writeFile(path.join(repo, 'src/app.mjs'), "import { wired } from './lib.mjs';\nexport function run() { return wired(); }\n");
  await writeFile(path.join(repo, 'test/lib.test.mjs'),
    "import { wired, unwired } from '../src/lib.mjs';\nexport function check() { return [wired(), unwired()]; }\n");
  git(repo, 'add', '.');
  git(repo, 'commit', '--quiet', '-m', 'c1');
  const c1 = git(repo, 'rev-parse', 'HEAD');
  await writeFile(path.join(repo, 'src/lib.mjs'), LIB(2));
  git(repo, 'commit', '--quiet', '-am', 'c2');
  const c2 = git(repo, 'rev-parse', 'HEAD');
  if (index) assert.equal(await runSensorCli({ argv: ['init', repo, '--json'], stdout: sink, stderr: sink }), 0);
  return { repo, c1, c2 };
}

test('join briefing: splits callers into production and test, flags test-only functions', async (t) => {
  const { repo, c1, c2 } = await fixture(t);
  for (const input of [{ baseRef: c1 }, { commits: [c2] }]) {
    const out = await inspectPredecessorWiring({ repoRoot: repo, ...input });
    assert.equal(out.available, true);
    const by = Object.fromEntries(out.functions.map((f) => [f.symbol, f]));
    assert.deepEqual(Object.keys(by).sort(), ['unwired', 'wired']);
    assert.ok(by.wired.production_callers.some((c) => c.symbol === 'run' && c.path === 'src/app.mjs'));
    assert.ok(by.wired.production_callers.every((c) => c.path === 'src/app.mjs'));
    assert.ok(by.wired.test_callers.length > 0 && by.wired.test_callers.every((c) => c.path === 'test/lib.test.mjs'));
    assert.equal(by.wired.test_only_or_unwired, false);
    assert.deepEqual(by.unwired.production_callers, []);
    assert.ok(by.unwired.test_callers.length > 0 && by.unwired.test_callers.every((c) => c.path === 'test/lib.test.mjs'));
    assert.equal(by.unwired.test_only_or_unwired, true);
    assert.equal(out.truncated, false);
  }
  const capped = await inspectPredecessorWiring({ repoRoot: repo, baseRef: c1, maxFunctions: 1 });
  assert.equal(capped.functions.length, 1);
  assert.equal(capped.truncated, true);
});

test('join briefing: answers from the existing index without creating any worktree', async (t) => {
  const { repo, c1, c2 } = await fixture(t);
  const before = git(repo, 'worktree', 'list');
  const started = Date.now();
  const out = await inspectPredecessorWiring({ repoRoot: repo, commits: [c1, c2] });
  assert.ok(Date.now() - started < 5000, 'a cold init per commit would take far longer');
  assert.equal(out.available, true);
  assert.equal(git(repo, 'worktree', 'list'), before);
});

test('join briefing: fail-open when repo, index, sha or input is missing', async (t) => {
  const { repo, c1 } = await fixture(t);
  const bare = await fixture(t, { index: false });
  const cases = [
    [{}, /repoRoot/u],
    [{ repoRoot: path.join(repo, 'nope'), baseRef: c1 }, /not a git repository/u],
    [{ repoRoot: tmpdir(), baseRef: c1 }, /not a git repository/u],
    [{ repoRoot: bare.repo, baseRef: bare.c1 }, /sensor index is missing/u],
    [{ repoRoot: repo }, /no commits or baseRef/u],
    [{ repoRoot: repo, baseRef: '0'.repeat(40) }, /no range could be resolved/u],
    [{ repoRoot: repo, commits: ['deadbeef'] }, /no range could be resolved/u],
  ];
  for (const [input, reason] of cases) {
    const out = await inspectPredecessorWiring(input);
    assert.equal(out.available, false, JSON.stringify(input));
    assert.match(out.reason, reason);
    assert.deepEqual(out.functions, []);
  }
  assert.deepEqual((await inspectPredecessorWiring(undefined)).functions, []);
});

test('join briefing: one bad commit does not hide the others', async (t) => {
  const { repo, c2 } = await fixture(t);
  const out = await inspectPredecessorWiring({ repoRoot: repo, commits: ['deadbeef', c2] });
  assert.equal(out.available, true);
  assert.deepEqual(out.ranges.map((r) => r.available), [false, true]);
  assert.equal(out.functions.length, 2);
});
