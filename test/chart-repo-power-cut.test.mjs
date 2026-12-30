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
  const lattice = (...args) => {
    const run = spawnSync(process.execPath, [bin, ...args, '--json'], { cwd: base, encoding: 'utf8',
      env: { ...process.env, LATTICE_CHARTS_ROOT: root, LATTICE_PROJECT_ID: 'code', LATTICE_SEAT_ID: 'bot-a' } });
    assert.equal(run.status, 0, run.stderr);
    return JSON.parse(run.stdout);
  };
  const url = pathToFileURL(upstream).href;
  const first = commit(initial);
  lattice('chart', 'set', '--name', 'Code');
  lattice('chart', 'repo', 'bind', '--url', url, '--branch', 'main');
  const sync = () => lattice('chart', 'repo', 'sync');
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
