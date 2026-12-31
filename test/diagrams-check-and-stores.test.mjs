// The check of a task's diagrams (V1-V7) and `lattice diagrams fetch`. docs/architecture/dfd-task-diagrams.md

import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { checkDiagramReferences } from '../src/diagram-check.mjs';
import { githubRepository } from '../src/diagram-store.mjs';

const CLI = path.resolve(import.meta.dirname, '../bin/lattice.mjs');
const FLOW = '```mermaid\nflowchart LR\n  a["A"] --> b\n```';
const SEQUENCE = '```mermaid\nsequenceDiagram\n  A->>B: go\n```';
const TABLE = '| Row ID | `State` | Event | Next State |\n|---|---|---|---|\n| 1 | a | go | b |';
const DOC = [
  '# Design', '## Function', FLOW, '## Data flow', SEQUENCE, '## State ##', TABLE,
  '## Empty', '```mermaid\nflowchart LR\n  a["x --> y"]\n```', '```\n## Fenced\n```',
  '## One', '### Twice', FLOW, '## Two', '### Twice', SEQUENCE,
  '## Machine', '```mermaid\nstateDiagram-v2\n  [*] --> idle\n```',
  '## None', 'Stateless: a pure function', '## Header only', '| State | Event | Next |\n|---|---|---|',
  '## Outer', FLOW, '### Inner', SEQUENCE, '## In / Out', FLOW, '',
].join('\n\n');

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8',
  env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid',
    GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' } }).trim();

/** An origin repository holding docs/d.md, and the environment that makes it https://github.com/o/r.git. */
async function workspace(context) {
  const base = await mkdtemp(path.join(tmpdir(), 'lattice-diagrams-'));
  context.after(() => rm(base, { recursive: true, force: true }));
  const origin = path.join(base, 'origin');
  await mkdir(path.join(origin, 'docs'), { recursive: true });
  git(origin, 'init', '--quiet', '-b', 'main');
  await writeFile(path.join(origin, 'docs/d.md'), DOC);
  await writeFile(path.join(origin, 'docs/big.md'), `# Big\n${'x'.repeat(1024 * 1024)}`);
  await writeFile(path.join(origin, 'docs/d.txt'), DOC);
  await symlink('d.md', path.join(origin, 'docs/link.md'));
  git(origin, 'add', '-A');
  git(origin, 'commit', '--quiet', '-m', 'design');
  const chart = path.join(base, 'chart');
  await mkdir(chart);
  git(chart, 'init', '--quiet');
  const stores = path.join(base, 'stores');
  // A chart address with no chart: fetch must read neither it nor the working directory.
  const through = (url) => ({ ...process.env, LATTICE_DIAGRAM_STORES: stores, LATTICE_DIAGRAM_REPOS: 'o/r,o/other',
    LATTICE_CHARTS_ROOT: path.join(base, 'charts'), LATTICE_PROJECT_ID: 'no-such-chart',
    LATTICE_RUNTIME_ERROR_REPORTING: '0', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `url.${url}.insteadOf`,
    GIT_CONFIG_VALUE_0: 'https://github.com/o/r.git' });
  const env = through(`file://${origin}`);
  const fetch = (environment = env, ...extra) => new Promise((resolve) => {
    execFile(process.execPath, [CLI, 'diagrams', 'fetch', '--repo', 'o/r', ...extra, '--json'],
      { cwd: base, env: environment }, (error, stdout, stderr) => resolve({ status: error ? error.code : 0, stdout, stderr,
        body: JSON.parse((error ? stderr : stdout).trim().split('\n').at(-1)) }));
  });
  return { base, origin, chart, stores, env, through, fetch };
}

const codes = ({ failures }) => failures.map(({ kind, code }) => [kind, code]);

test('V1-V7: a fetched set passes and every failure code is listed', async (context) => {
  const { origin, chart, env, fetch } = await workspace(context);
  const check = (references) => checkDiagramReferences({ repoRoot: chart, references, env });
  const at = (heading, file = 'docs/d.md') => `o/r@${file}#${heading}`;
  const good = { function: at('Function'), data_flow: at('Design / Data flow'), state: at('State') };

  assert.deepEqual(codes(await check(good)), [['function', 'commit_not_found'], ['data_flow', 'commit_not_found'],
    ['state', 'commit_not_found']], 'nothing fetched yet');
  const fetched = await fetch();
  assert.equal(fetched.status, 0, fetched.stderr);
  assert.deepEqual([fetched.body.fetched, fetched.body.default_branch], [true, 'main']);

  const passed = await check(good);
  assert.deepEqual(passed.failures, []);
  const commit = git(origin, 'rev-parse', 'HEAD');
  assert.deepEqual(passed.diagrams.state, { repository: 'o/r', commit, path: 'docs/d.md', heading: 'State',
    blob: git(origin, 'rev-parse', 'HEAD:docs/d.md') });
  for (const state of ['Machine', 'None']) assert.deepEqual((await check({ ...good, state: at(state) })).failures, []);
  assert.deepEqual((await check({ ...good, function: at('In / Out') })).failures, []);
  assert.deepEqual((await check({ ...good, function: at('One / Twice') })).failures, []);
  assert.deepEqual((await check({ ...good, function: `o/r@${commit}:docs/d.md#Function` })).failures, []);

  const one = async (kind, ref) => (await check({ ...good, [kind]: ref })).failures.map(({ code }) => code);
  assert.deepEqual(codes(await check({ function: good.function })), [['data_flow', 'diagram_missing'], ['state', 'diagram_missing']]);
  assert.deepEqual(await one('function', 'x/y@docs/d.md#Function'), ['repository_not_listed']);
  assert.deepEqual(await one('function', 'docs/d.md#Function'), ['repository_not_listed'], 'the chart has no repository bound');
  assert.deepEqual(await one('function', `o/r@${'0'.repeat(40)}:docs/d.md#Function`), ['commit_not_found']);
  for (const file of ['docs/none.md', 'docs/link.md', 'docs/big.md', 'docs/d.txt', 'docs']) {
    assert.deepEqual(await one('function', at('Function', file)), ['file_not_found'], file);
  }
  for (const heading of ['Fenced', 'func', '']) assert.deepEqual(await one('function', at(heading)), ['heading_not_found'], heading);
  assert.deepEqual(await one('function', at('Twice')), ['heading_ambiguous']);
  for (const [kind, heading] of [['function', 'Empty'], ['data_flow', 'State'], ['state', 'Function'], ['state', 'Header only']]) {
    assert.deepEqual(await one(kind, at(heading)), ['no_diagram_in_section'], `${kind} ${heading}`);
  }
  assert.deepEqual(codes(await check({ ...good, data_flow: good.function })), [['data_flow', 'same_section']]);
  assert.deepEqual(codes(await check({ ...good, function: at('Outer'), data_flow: at('Inner') })), [['data_flow', 'same_section']]);
});

test('standalone reads the chart\'s own origin refs and nothing else', async (context) => {
  const { base, origin, env } = await workspace(context);
  git(base, 'clone', '--quiet', origin, 'own');
  const references = { function: 'docs/d.md#Function', data_flow: 'docs/d.md#Data flow', state: 'docs/d.md#State' };
  const passed = await checkDiagramReferences({ repoRoot: path.join(base, 'own'), references,
    env: { ...env, LATTICE_DIAGRAM_STORES: '' } });
  assert.deepEqual(passed.failures, []);
  assert.match(passed.diagrams.function.repository, /^[^/]+\/origin$/u);
});

// Bounded: a limit that leaves a transport helper running never returns.
test('a failed or interrupted fetch moves no ref and never prints the credential', { timeout: 60_000 }, async (context) => {
  const { stores, through, fetch } = await workspace(context);
  const server = createServer((request, response) => {
    if (request.url.startsWith('/hang')) return;
    response.writeHead(401, { 'www-authenticate': 'Basic realm="r"' }).end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  context.after(() => { server.closeAllConnections(); server.close(); });
  const remote = (route) => through(`http://bot:SECRET@127.0.0.1:${server.address().port}/${route}`);
  const refs = () => git(path.join(stores, 'o/r.git'), 'for-each-ref', '--format=%(refname) %(objectname)');

  const early = await fetch(remote('denied'));
  assert.equal(early.body.code, 'DIAGRAM_REPO_AUTH_FAILED', early.stderr);
  assert.deepEqual(await readdir(path.join(stores, 'o')), [], 'a failed first fetch leaves no store');
  assert.equal((await fetch()).status, 0);
  const before = refs();
  const denied = await fetch(remote('denied'));
  const interrupted = await fetch(remote('hang'), '--limit-seconds', '1');
  assert.deepEqual([interrupted.body.code, interrupted.body.detail.reason], ['DIAGRAM_UNREADABLE', 'time_limit']);
  const unreachable = await fetch(through('file:///nonexistent'));
  assert.equal(unreachable.body.code, 'DIAGRAM_UNREADABLE', unreachable.stderr);
  for (const result of [early, denied, interrupted]) assert.doesNotMatch(result.stdout + result.stderr, /SECRET/u);
  assert.equal(refs(), before);
  assert.equal((await fetch(through('file:///nonexistent'), '--limit-seconds', 'soon')).body.code, 'USAGE');
});

test('only a GitHub address without a credential names a repository', () => {
  for (const url of ['https://github.com/o/r', 'https://github.com/o/r.git', 'git@github.com:o/r.git', 'ssh://git@github.com/o/r']) {
    assert.equal(githubRepository(url), 'o/r', url);
  }
  for (const url of ['https://token@github.com/o/r', 'https://example.com/o/r', 'file:///o/r', 'https://github.com/o/r/x', null]) {
    assert.equal(githubRepository(url), null, String(url));
  }
});
