import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { gitSpawnSync, gitSync, resolveExecutableFromPath, resolveGitExecutable } from '../src/git-process.mjs';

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

test('win32: only absolute entries are probed (no empty, dot, relative or drive-relative); only .exe and .com are tried', () => {
  const probed = [];
  const present = new Set(['C:\\Git\\cmd\\git.exe', 'D:\\tools\\git.cmd', 'E:\\ps\\pwsh.exe']);
  const isFile = (file) => { probed.push(file); return present.has(file); };
  const env = { Path: ';.;..\\bin;C:foo;"C:\\Git\\cmd";D:\\tools', PATHEXT: '.COM;.EXE;.CMD' };
  assert.equal(resolveGitExecutable({ env, platform: 'win32', isFile }), 'C:\\Git\\cmd\\git.exe');
  assert.deepEqual(probed.filter((file) => !file.startsWith('C:\\Git')), [], 'nothing outside the absolute entry was probed');
  assert.throws(() => resolveGitExecutable({ env: { PATH: 'D:\\tools' }, platform: 'win32', isFile }), { code: 'ENOENT' },
    'a .cmd cannot be started without a shell, so it is never returned');
  assert.equal(resolveExecutableFromPath('pwsh.exe', { env: { PATH: 'E:\\ps' }, platform: 'win32', isFile }), 'E:\\ps\\pwsh.exe');
  assert.throws(() => resolveExecutableFromPath('pwsh.exe', { env: { PATH: ';.;sub;C:foo' }, platform: 'win32', isFile: () => true }), { code: 'ENOENT' });
});

// SEC-272: no product path may start a child by a bare name (Windows searches cwd first). Resolved paths only.
const BARE_START = /\b(?:execFileSync|execFileAsync|execFile|spawnSync|spawn|execSync|exec|fork|run|runGit|runCommand|runProcess|execute)\(\s*(['"`])([^'"`\\/]+)\1/gu;
const BARE_ARGV = /^\s*(['"])(?:git|pwsh|pwsh\.exe|powershell|powershell\.exe|node|npm|npx|ssh|tar|ps)\1,\s*\[/gmu;
const SCAN_EXEMPT = new Set(['src/git-process.mjs', 'sensor/src/git-process.ts', 'src/windows-owner-only.mjs']);

async function* sourceFiles(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* sourceFiles(file);
    else if (/\.(?:mjs|js|ts)$/u.test(entry.name) && !entry.name.endsWith('.d.ts')) yield file;
  }
}

test('no src, bin or sensor/src file starts a child process by a bare name (zero allowlist)', async () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const offenders = [];
  for (const top of ['src', 'bin', 'sensor/src']) {
    const dir = path.join(root, top);
    if (!existsSync(dir)) continue;
    for await (const file of sourceFiles(dir)) {
      const relative = path.relative(root, file).split(path.sep).join('/');
      if (SCAN_EXEMPT.has(relative)) continue;
      const text = await readFile(file, 'utf8');
      if (!/child_process/u.test(text)) continue; // only files that can start a process (exec() is also SQLite's)
      const code = text.split('\n').filter((line) => !/^\s*(?:\/\/|\*|\/\*)/u.test(line)).join('\n');
      for (const pattern of [BARE_START, BARE_ARGV]) {
        for (const match of code.matchAll(pattern)) offenders.push(`${relative}: ${match[0].trim()}`);
      }
    }
  }
  assert.deepEqual(offenders, []);
});
