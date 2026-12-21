import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { gitSpawnSync, gitSync, resolveGitExecutable } from '../src/git-process.mjs';

// SEC-272: git comes from absolute PATH entries only; a git planted in cwd is never run.
const posix = process.platform === 'win32' ? { skip: 'POSIX stub executables' } : {};

async function stubGit(context, name) {
  const dir = await mkdtemp(path.join(tmpdir(), 'lattice-git-process-'));
  context.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'git');
  await writeFile(file, `#!/bin/sh\necho ${name}\n`);
  await chmod(file, 0o755);
  return { dir, file };
}

test('an absolute PATH entry resolves git and the shared entries run it (POSIX)', posix, async (context) => {
  const real = await stubGit(context, 'real');
  const env = { PATH: real.dir };
  assert.equal(resolveGitExecutable({ env }), real.file);
  assert.equal(gitSync(['x'], { env, encoding: 'utf8' }).trim(), 'real');
  assert.equal(gitSpawnSync(['x'], { env, encoding: 'utf8' }).stdout.trim(), 'real');
});

test('a git planted in cwd is never executed, whatever empty/dot/relative entries PATH holds (POSIX)', posix, async (context) => {
  const real = await stubGit(context, 'real');
  const planted = await stubGit(context, 'planted');
  const marker = path.join(planted.dir, 'ran');
  await writeFile(planted.file, `#!/bin/sh\ntouch ${marker}\necho planted\n`);
  const relativeToPlanted = path.relative(process.cwd(), planted.dir);
  for (const entries of [['', '.', 'bin', relativeToPlanted, real.dir], [real.dir, '', '.']]) {
    const env = { PATH: entries.join(path.delimiter) };
    assert.equal(gitSync(['x'], { env, cwd: planted.dir, encoding: 'utf8' }).trim(), 'real');
  }
  const onlyUnsafe = { PATH: ['', '.', relativeToPlanted].join(path.delimiter) };
  assert.throws(() => gitSync(['x'], { env: onlyUnsafe, cwd: planted.dir }), { code: 'ENOENT' });
  await assert.rejects(stat(marker), { code: 'ENOENT' });
});

test('a missing git is ENOENT, never the bare name; the result is cached by PATH (POSIX)', posix, async (context) => {
  assert.throws(() => resolveGitExecutable({ env: { PATH: '/nonexistent-lattice-dir' } }), { code: 'ENOENT' });
  assert.throws(() => resolveGitExecutable({ env: {} }), { code: 'ENOENT' });
  const real = await stubGit(context, 'real');
  const env = { PATH: real.dir };
  assert.equal(resolveGitExecutable({ env }), real.file);
  await rm(real.file);
  assert.equal(resolveGitExecutable({ env }), real.file, 'cached for the same (platform, PATH, PATHEXT)');
  await mkdir(path.join(real.dir, 'git')); // a directory is not an executable
  assert.throws(() => resolveGitExecutable({ env: { PATH: real.dir + path.delimiter } }), { code: 'ENOENT' });
});

test('win32: only absolute entries are probed (no empty, dot, relative or drive-relative), PATHEXT is honoured', () => {
  const probed = [];
  const present = new Set(['C:\\Git\\cmd\\git.exe', 'D:\\tools\\git.cmd']);
  const isFile = (file) => { probed.push(file); return present.has(file); };
  const env = { Path: ';.;..\\bin;C:foo;"C:\\Git\\cmd";D:\\tools', PATHEXT: '.COM;.EXE;.CMD' };
  assert.equal(resolveGitExecutable({ env, platform: 'win32', isFile }), 'C:\\Git\\cmd\\git.exe');
  assert.deepEqual(probed.filter((file) => !file.startsWith('C:\\Git')), [], 'nothing outside the absolute entry was probed');
  assert.equal(resolveGitExecutable({ env: { PATH: 'D:\\tools' }, platform: 'win32', isFile }), 'D:\\tools\\git.cmd');
  assert.throws(() => resolveGitExecutable({ env: { PATH: ';.;sub;C:foo' }, platform: 'win32', isFile: () => true }), { code: 'ENOENT' });
});
