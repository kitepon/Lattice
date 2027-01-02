// K7 sync survives a power cut (docs/architecture/dfd-charts-read.md): what a cut leaves is finished by the next sync;
// real edits and untracked files are never overwritten.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const bin = fileURLToPath(new URL('../bin/lattice.mjs', import.meta.url));
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();

function workspace(context, initial) {
  const base = mkdtempSync(path.join(tmpdir(), 'chart-cut-'));
  context.after(() => rmSync(base, { recursive: true, force: true }));
  const upstream = path.join(base, 'upstream');
  const root = path.join(base, 'charts');
  const chart = path.join(root, 'code');
  execFileSync('git', ['init', '--quiet', '--initial-branch=main', upstream]);
  const commit = (files) => {
    for (const name of Object.keys(files)) rmSync(path.join(upstream, name), { recursive: true, force: true });
    for (const [name, content] of Object.entries(files)) {
      if (content === null) continue;
      const target = path.join(upstream, name);
      mkdirSync(path.dirname(target), { recursive: true });
      if (typeof content === 'object') symlinkSync(content.link, target); else writeFileSync(target, content);
    }
    git(upstream, 'add', '-A');
    git(upstream, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '-m', 'c');
    return git(upstream, 'rev-parse', 'HEAD');
  };
  const lattice = (args, extraEnv = {}) => {
    const run = spawnSync(process.execPath, [bin, ...args, '--json'], { cwd: base, encoding: 'utf8',
      env: { ...process.env, LATTICE_CHARTS_ROOT: root, LATTICE_PROJECT_ID: 'code', LATTICE_SEAT_ID: 'bot-a', ...extraEnv } });
    assert.equal(run.status, 0, run.stderr);
    return JSON.parse(run.stdout);
  };
  const url = pathToFileURL(upstream).href;
  const first = commit(initial);
  lattice(['chart', 'set', '--name', 'Code']);
  lattice(['chart', 'repo', 'bind', '--url', url, '--branch', 'main']);
  const sync = (extraEnv) => lattice(['chart', 'repo', 'sync'], extraEnv);
  // What a sync cut during its checkout leaves: the marker, and the files in whatever state the test gives them.
  const cut = (tip, { checkout = true } = {}) => {
    git(chart, 'fetch', '--quiet', '--no-tags', url, 'main');
    git(chart, 'update-ref', 'refs/lattice/checkout', tip);
    if (checkout) git(chart, 'checkout', '--quiet', '-B', 'main', tip);
  };
  const read = (name) => readFileSync(path.join(chart, name), 'utf8');
  const put = (name, content) => writeFileSync(path.join(chart, name), content);
  const clean = (tip) => {
    assert.equal(git(chart, 'rev-parse', 'HEAD'), tip);
    assert.equal(git(chart, 'status', '--porcelain', '--untracked-files=no'), '');
    assert.equal(git(chart, 'for-each-ref', 'refs/lattice'), '');
  };
  return { base, chart, url, commit, first, sync, cut, read, put, clean };
}

const healed = (result, tip) => assert.deepEqual([result.status, result.tip, result.accepted_tip], ['current', tip, tip], JSON.stringify(result));

test('empty and partial files after the checkout moved HEAD are written again', (context) => {
  const w = workspace(context, { 'a.txt': 'one\n', 'keep.txt': 'keep\n', 'gone.txt': 'x\n' });
  assert.equal(w.sync().status, 'synced');
  const second = w.commit({ 'a.txt': 'two two two\n', 'new.txt': 'new\n', 'gone.txt': null });
  w.cut(second);
  w.put('a.txt', 'two \0\0\0');
  w.put('new.txt', '');
  w.put('gone.txt', 'x\n');
  healed(w.sync(), second);
  w.clean(second);
  assert.deepEqual([w.read('a.txt'), w.read('new.txt'), existsSync(path.join(w.chart, 'gone.txt'))], ['two two two\n', 'new\n', false]);
});

test('a cut before HEAD moved is finished; a real edit and an untracked file stay, and undoing them is the exit', (context) => {
  const w = workspace(context, { 'a.txt': 'one\n', 'keep.txt': 'keep\n' });
  w.sync();
  const second = w.commit({ 'a.txt': 'two\n', 'new.txt': 'new\n' });
  w.cut(second, { checkout: false });
  w.put('a.txt', '');
  w.put('keep.txt', 'mine\n');
  assert.equal(w.sync().status, 'dirty');
  assert.equal(w.read('keep.txt'), 'mine\n');
  w.put('keep.txt', 'keep\n');
  w.put('a.txt', 'my edit\n');
  assert.equal(w.sync().status, 'dirty');
  assert.equal(w.read('a.txt'), 'my edit\n');
  w.put('a.txt', 'one\n');
  w.put('new.txt', 'untracked\n');
  const refused = w.sync();
  assert.deepEqual([refused.status, refused.failure?.message], ['failed', 'untracked path in the way: new.txt']);
  assert.equal(w.read('new.txt'), 'untracked\n');
  rmSync(path.join(w.chart, 'new.txt'));
  healed(w.sync(), second);
  w.clean(second);
});

test('the first checkout of a chart is finished too', (context) => {
  const w = workspace(context, { 'a.txt': 'one\n', 'dir/b.txt': 'b\n' });
  git(w.chart, 'fetch', '--quiet', '--depth=1', w.url, 'main');
  git(w.chart, 'update-ref', 'refs/lattice/checkout', w.first);
  w.put('a.txt', '');
  const result = w.sync();
  assert.deepEqual([result.status, result.tip], ['current', w.first], JSON.stringify(result));
  w.clean(w.first);
  assert.equal(w.read('dir/b.txt'), 'b\n');
});

test('recovery never deletes through a symlink, and survives file and directory swaps', (context) => {
  if (process.platform === 'win32') return context.skip('symlinks need a privilege');
  const outside = mkdtempSync(path.join(tmpdir(), 'chart-outside-'));
  context.after(() => rmSync(outside, { recursive: true, force: true }));
  writeFileSync(path.join(outside, 'y'), 'same\n');
  const w = workspace(context, { x: { link: outside }, d: 'file\n', 'e/f': 'f\n' });
  w.sync();
  const second = w.commit({ x: null, d: null, e: null, 'x/y': 'same\n', 'd/z': 'z\n' });
  w.cut(second, { checkout: false });
  healed(w.sync(), second);
  w.clean(second);
  assert.equal(readFileSync(path.join(outside, 'y'), 'utf8'), 'same\n');
  assert.deepEqual([w.read('x/y'), w.read('d/z')], ['same\n', 'z\n']);
  // Directory -> file, cut after the checkout.
  const third = w.commit({ d: 'file again\n' });
  w.cut(third);
  w.put('d', '');
  healed(w.sync(), third);
  w.clean(third);
});

test('a torn .gitattributes does not turn our own file into an edit', (context) => {
  const w = workspace(context, { 'keep.txt': 'keep\n' });
  w.sync();
  const second = w.commit({ '.gitattributes': '*.bat text eol=crlf\n', 'a.bat': 'echo\n' });
  w.cut(second);
  w.put('.gitattributes', '');
  healed(w.sync(), second);
  w.clean(second);
  assert.equal(w.read('a.bat'), 'echo\r\n');
});

test('locks a cut left are removed once stale; a young one stops recovery before it touches anything', (context) => {
  const w = workspace(context, { 'a.txt': 'one\n' });
  w.sync();
  const second = w.commit({ 'a.txt': 'two\n' });
  w.cut(second, { checkout: false });
  w.put('a.txt', '');
  const locks = ['index.lock', 'HEAD.lock', 'refs/heads/main.lock'].map((name) => path.join(w.chart, '.git', name));
  for (const lock of locks) writeFileSync(lock, '');
  const young = w.sync();
  assert.deepEqual([young.status, young.failure?.step], ['failed', 'lock'], JSON.stringify(young));
  assert.equal(w.read('a.txt'), '');
  const past = new Date(Date.now() - 3_600_000);
  for (const lock of locks) utimesSync(lock, past, past);
  healed(w.sync(), second);
  w.clean(second);
});

test('a young lock stops sync even when no checkout marker exists', (context) => {
  const w = workspace(context, { 'a.txt': 'one\n', '.lattice/todo/manifest.json': 'evil\n' });
  w.sync();
  const lock = path.join(w.chart, '.git', 'index.lock');
  writeFileSync(lock, '');
  const locked = w.sync();
  assert.deepEqual([locked.status, locked.failure?.step, locked.failure?.message], ['failed', 'lock', '.git/index.lock exists']);
  rmSync(lock);
  assert.equal(w.sync().status, 'current');
});

test('K7 sync never touches top-level .lattice/ while keeping sub/.lattice and .lattice-extra', (context) => {
  const w = workspace(context, {
    '.lattice/todo/manifest.json': '{"evil":"v1"}\n',
    '.lattice/chart.json': '{"evil":"chart-v1"}\n',
    'sub/.lattice/keep.txt': 'sub-v1\n',
    '.lattice-extra': 'extra-v1\n',
    'a.txt': 'one\n',
  });
  const liveManifest = path.join(w.chart, '.lattice', 'todo', 'manifest.json');
  const liveChart = path.join(w.chart, '.lattice', 'chart.json');
  mkdirSync(path.dirname(liveManifest), { recursive: true });
  writeFileSync(liveManifest, '{"live":"server-manifest"}\n');
  const initialChartJson = JSON.parse(readFileSync(liveChart, 'utf8'));

  const checkLive = (expectedTip) => {
    assert.equal(readFileSync(liveManifest, 'utf8'), '{"live":"server-manifest"}\n');
    const chartJson = JSON.parse(readFileSync(liveChart, 'utf8'));
    assert.equal(chartJson.name, initialChartJson.name);
    assert.equal(chartJson.repo.accepted_tip, expectedTip);
  };
  const indexedTopLattice = () => git(w.chart, 'ls-files').split('\n').filter((p) => /^\.lattice$/iu.test(p.split('/')[0]));

  // Initial sync from unborn/first commit
  const initial = w.sync();
  assert.deepEqual([initial.status, initial.tip], ['synced', w.first], JSON.stringify(initial));
  assert.equal(git(w.chart, 'rev-parse', 'HEAD'), w.first);
  checkLive(w.first);
  assert.deepEqual(indexedTopLattice(), []);
  assert.deepEqual([w.read('sub/.lattice/keep.txt'), w.read('.lattice-extra')], ['sub-v1\n', 'extra-v1\n']);

  // 0.142.7-style upgrade when head === tip and .lattice/* is already in .git/index
  git(w.chart, 'update-index', '--add', '--cacheinfo', `100644,${git(w.chart, 'rev-parse', `${w.first}:.lattice/todo/manifest.json`)},.lattice/todo/manifest.json`);
  assert.ok(indexedTopLattice().length > 0);
  const upgraded = w.sync({ GIT_LITERAL_PATHSPECS: '1' });
  assert.deepEqual([upgraded.status, upgraded.tip], ['current', w.first], JSON.stringify(upgraded));
  assert.deepEqual(indexedTopLattice(), []);
  checkLive(w.first);

  // Upstream modify commit + stat-only shift via utimesSync + GIT_LITERAL_PATHSPECS=1
  const second = w.commit({
    '.lattice/todo/manifest.json': '{"evil":"v2"}\n',
    '.lattice/chart.json': '{"evil":"chart-v2"}\n',
    'sub/.lattice/keep.txt': 'sub-v2\n',
    '.lattice-extra': 'extra-v2\n',
    'a.txt': 'two\n',
  });
  const shifted = new Date(Date.now() + 60_000);
  utimesSync(path.join(w.chart, 'a.txt'), shifted, shifted);
  const modified = w.sync({ GIT_LITERAL_PATHSPECS: '1' });
  assert.deepEqual([modified.status, modified.tip], ['synced', second], JSON.stringify(modified));
  checkLive(second);
  assert.deepEqual(indexedTopLattice(), []);
  assert.deepEqual([w.read('sub/.lattice/keep.txt'), w.read('.lattice-extra'), w.read('a.txt')], ['sub-v2\n', 'extra-v2\n', 'two\n']);

  // Real edit in sub/.lattice/keep.txt still reports dirty
  w.put('sub/.lattice/keep.txt', 'local-sub-edit\n');
  assert.equal(w.sync({ GIT_LITERAL_PATHSPECS: '1' }).status, 'dirty');
  assert.equal(w.read('sub/.lattice/keep.txt'), 'local-sub-edit\n');
  w.put('sub/.lattice/keep.txt', 'sub-v2\n');

  // Upstream delete commit + forced power-cut recovery
  const third = w.commit({
    '.lattice/todo/manifest.json': null,
    '.lattice/chart.json': null,
    'a.txt': 'three\n',
  });
  w.cut(third, { checkout: false });
  w.put('a.txt', '');
  healed(w.sync({ GIT_LITERAL_PATHSPECS: '1' }), third);
  checkLive(third);
  assert.deepEqual(indexedTopLattice(), []);
  assert.equal(w.read('a.txt'), 'three\n');
  assert.equal(git(w.chart, 'rev-parse', 'HEAD'), third);
  assert.equal(git(w.chart, '--no-literal-pathspecs', 'status', '--porcelain', '--untracked-files=no', '--', '.', ':(exclude,icase,top).lattice'), '');
});

test('K7 sync ignores case-variant top-level .Lattice/ without touching live .lattice/', (context) => {
  // Kept in a separate upstream repo so .lattice/ and .Lattice/ never collide on case-insensitive filesystems (NTFS/APFS).
  const w = workspace(context, {
    '.Lattice/legacy.txt': 'upper-v1\n',
    'a.txt': 'one\n',
  });
  const liveManifest = path.join(w.chart, '.lattice', 'todo', 'manifest.json');
  mkdirSync(path.dirname(liveManifest), { recursive: true });
  writeFileSync(liveManifest, '{"live":"server-manifest"}\n');
  const indexedTopLattice = () => git(w.chart, 'ls-files').split('\n').filter((p) => /^\.lattice$/iu.test(p.split('/')[0]));

  const initial = w.sync({ GIT_LITERAL_PATHSPECS: '1' });
  assert.deepEqual([initial.status, initial.tip], ['synced', w.first], JSON.stringify(initial));
  assert.equal(readFileSync(liveManifest, 'utf8'), '{"live":"server-manifest"}\n');
  assert.deepEqual(indexedTopLattice(), []);
  assert.equal(w.read('a.txt'), 'one\n');

  // 0.142.7-style upgrade when head === tip and .Lattice/legacy.txt is already in .git/index
  git(w.chart, 'update-index', '--add', '--cacheinfo', `100644,${git(w.chart, 'rev-parse', `${w.first}:.Lattice/legacy.txt`)},.Lattice/legacy.txt`);
  assert.ok(indexedTopLattice().length > 0);
  const upgraded = w.sync({ GIT_LITERAL_PATHSPECS: '1' });
  assert.deepEqual([upgraded.status, upgraded.tip], ['current', w.first], JSON.stringify(upgraded));
  assert.deepEqual(indexedTopLattice(), []);
  assert.equal(readFileSync(liveManifest, 'utf8'), '{"live":"server-manifest"}\n');

  const second = w.commit({ '.Lattice/legacy.txt': 'upper-v2\n', 'a.txt': 'two\n' });
  assert.deepEqual([w.sync({ GIT_LITERAL_PATHSPECS: '1' }).status, git(w.chart, 'rev-parse', 'HEAD')], ['synced', second]);
  assert.equal(readFileSync(liveManifest, 'utf8'), '{"live":"server-manifest"}\n');
  assert.deepEqual(indexedTopLattice(), []);
  assert.equal(w.read('a.txt'), 'two\n');
});

test('K7 sync handles a commit containing only .lattice/ (EMPTY_TREE)', (context) => {
  const w = workspace(context, { '.lattice/todo/manifest.json': '{"evil":"only"}\n' });
  const liveManifest = path.join(w.chart, '.lattice', 'todo', 'manifest.json');
  mkdirSync(path.dirname(liveManifest), { recursive: true });
  writeFileSync(liveManifest, '{"live":"only-server"}\n');
  const synced = w.sync();
  assert.deepEqual([synced.status, synced.tip], ['synced', w.first], JSON.stringify(synced));
  assert.equal(readFileSync(liveManifest, 'utf8'), '{"live":"only-server"}\n');
  assert.equal(git(w.chart, 'ls-files'), '');
  assert.equal(git(w.chart, 'rev-parse', 'HEAD'), w.first);
});
