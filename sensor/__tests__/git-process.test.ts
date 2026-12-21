/** SEC-272: git resolves from absolute PATH entries only; a git planted in cwd never runs. */
import { describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { resolveCmdExecutable, resolveExecutableFromPath, resolveGitExecutable, resolveNpmExecutable } from '../src/git-process';

const win = process.platform === 'win32';
const gitName = win ? 'git.exe' : 'git';

function fakeGit(dir: string): string {
  const p = path.join(dir, gitName);
  fs.writeFileSync(p, win ? '' : '#!/bin/sh\nexit 0\n');
  fs.chmodSync(p, 0o755);
  return p;
}

describe('resolveGitExecutable (SEC-272)', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'git-resolve-'));
  const bin = path.join(base, 'bin');
  const planted = path.join(base, 'cwd');
  fs.mkdirSync(bin);
  fs.mkdirSync(planted);
  const good = fakeGit(bin);
  fakeGit(planted);

  it('returns the absolute git from an absolute PATH entry', () => {
    expect(resolveGitExecutable({ PATH: bin, Path: bin })).toBe(good);
  });

  it('skips empty, ".", and relative PATH entries so a planted cwd git is never chosen', () => {
    const cwd = process.cwd();
    process.chdir(planted);
    try {
      const sep = path.delimiter;
      expect(resolveGitExecutable({ PATH: ['', '.', './', 'cwd', '../cwd', bin].join(sep), Path: ['', '.', './', 'cwd', '../cwd', bin].join(sep) })).toBe(good);
      expect(() => resolveGitExecutable({ PATH: ['', '.', 'cwd'].join(sep), Path: ['', '.', 'cwd'].join(sep) })).toThrow(
        expect.objectContaining({ code: 'ENOENT' }),
      );
    } finally {
      process.chdir(cwd);
    }
  });

  it('throws ENOENT when no absolute PATH entry has git (never bare "git")', () => {
    expect(() => resolveGitExecutable({ PATH: path.join(base, 'nope'), Path: path.join(base, 'nope') })).toThrow(
      expect.objectContaining({ code: 'ENOENT' }),
    );
  });

  it.runIf(!win)('resolveExecutableFromPath finds an absolute PATH entry only', () => {
    fs.writeFileSync(path.join(bin, 'tool'), '#!/bin/sh\n');
    fs.chmodSync(path.join(bin, 'tool'), 0o755);
    expect(resolveExecutableFromPath('tool', { PATH: ['', '.', bin].join(path.delimiter) })).toBe(path.join(bin, 'tool'));
    expect(() => resolveExecutableFromPath('tool', { PATH: '' })).toThrow(expect.objectContaining({ code: 'ENOENT' }));
  });

  it.runIf(!win)('resolves npm from absolute PATH entries only and throws ENOENT otherwise', () => {
    fs.writeFileSync(path.join(bin, 'npm'), '#!/bin/sh\n');
    fs.chmodSync(path.join(bin, 'npm'), 0o755);
    expect(resolveNpmExecutable({ PATH: ['', '.', bin].join(path.delimiter) })).toBe(path.join(bin, 'npm'));
    expect(() => resolveNpmExecutable({ PATH: ['', '.'].join(path.delimiter) })).toThrow(expect.objectContaining({ code: 'ENOENT' }));
  });

  it('resolveCmdExecutable is absolute (ComSpec, else SystemRoot, else C:\\Windows) and never bare "cmd"', () => {
    expect(resolveCmdExecutable({ ComSpec: 'C:\\Windows\\System32\\cmd.exe' })).toBe('C:\\Windows\\System32\\cmd.exe');
    expect(resolveCmdExecutable({ ComSpec: 'cmd' })).toBe('C:\\Windows\\System32\\cmd.exe');
    expect(resolveCmdExecutable({ SystemRoot: 'D:\\Win' })).toBe('D:\\Win\\System32\\cmd.exe');
    expect(resolveCmdExecutable({})).toBe('C:\\Windows\\System32\\cmd.exe');
  });

  it.runIf(!win)('ignores a non-executable git file', () => {
    const d = path.join(base, 'noexec');
    fs.mkdirSync(d);
    fs.writeFileSync(path.join(d, 'git'), '');
    fs.chmodSync(path.join(d, 'git'), 0o644);
    expect(() => resolveGitExecutable({ PATH: d })).toThrow(expect.objectContaining({ code: 'ENOENT' }));
  });
});
