/**
 * Resolves `git` to an absolute executable path (SEC-272).
 * On Windows a bare 'git' is searched in the child's cwd before PATH, so a git.exe planted in an
 * opened repo would run. Same rule as src/git-process.mjs: absolute PATH entries only, never bare 'git'.
 */
import * as fs from 'fs';
import * as path from 'path';

const cache = new Map<string, string>();

export function resolveGitExecutable(env: NodeJS.ProcessEnv = process.env): string {
  const win = process.platform === 'win32';
  const pathValue = (win ? (env.Path ?? env.PATH ?? env.path) : env.PATH) ?? '';
  const pathExt = win ? (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD') : '';
  const key = `${process.platform}\0${pathValue}\0${pathExt}`;
  const hit = cache.get(key);
  if (hit) return hit;

  const names = win
    ? [...new Set(['.exe', '.cmd', '.bat', '.com', ...pathExt.split(';').map((e) => e.toLowerCase())])]
        .filter(Boolean)
        .map((e) => `git${e}`)
    : ['git'];
  for (const dir of pathValue.split(path.delimiter)) {
    // Skips '', '.', relative and Windows drive-relative ('C:foo') entries: they resolve against cwd.
    if (!dir || dir === '.' || !path.isAbsolute(dir) || (win && /^[A-Za-z]:(?![\\/])/.test(dir))) continue;
    for (const name of names) {
      const candidate = path.join(dir, name);
      try {
        if (!fs.statSync(candidate).isFile()) continue;
        if (!win) fs.accessSync(candidate, fs.constants.X_OK);
      } catch {
        continue;
      }
      cache.set(key, candidate);
      return candidate;
    }
  }
  throw Object.assign(new Error('git executable not found in absolute PATH entries'), { code: 'ENOENT' });
}
