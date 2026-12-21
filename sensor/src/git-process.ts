/**
 * Absolute executable resolution (SEC-272).
 * On Windows a bare name ('git', 'cmd', 'npm') is searched in the child's cwd before PATH, so a planted
 * git.exe / cmd.exe in an opened repo would run. Same rule as src/git-process.mjs: absolute PATH entries only.
 */
import * as fs from 'fs';
import * as path from 'path';

const cache = new Map<string, string>();

function resolveOnPath(name: string, winExts: string[], env: NodeJS.ProcessEnv): string {
  const win = process.platform === 'win32';
  const pathValue = (win ? (env.Path ?? env.PATH ?? env.path) : env.PATH) ?? '';
  const key = `${name}\0${process.platform}\0${pathValue}\0${winExts.join(';')}`;
  const hit = cache.get(key);
  if (hit) return hit;

  const names = win ? winExts.map((e) => `${name}${e}`) : [name];
  for (const dir of pathValue.split(path.delimiter)) {
    // Skips '', '.', relative and Windows drive-relative ('C:foo') entries: they resolve against cwd.
    if (!dir || dir === '.' || !path.isAbsolute(dir) || (win && /^[A-Za-z]:(?![\\/])/.test(dir))) continue;
    for (const file of names) {
      const candidate = path.join(dir, file);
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
  throw Object.assign(new Error(`${name} executable not found in absolute PATH entries`), { code: 'ENOENT' });
}

/** Absolute path of any executable from absolute PATH entries only (throws ENOENT); win32 exts .exe/.com. */
export function resolveExecutableFromPath(name: string, env: NodeJS.ProcessEnv = process.env): string {
  return resolveOnPath(name, ['.exe', '.com'], env);
}

// Only .exe/.com: execFile/spawn cannot start .cmd/.bat without a shell (EINVAL since the CVE-2024-27980 fix).
export function resolveGitExecutable(env: NodeJS.ProcessEnv = process.env): string {
  return resolveOnPath('git', ['.exe', '.com'], env);
}

/** cmd.exe from ComSpec or %SystemRoot%\System32 (absolute only); never the bare name. Pure: no filesystem probe. */
export function resolveCmdExecutable(env: NodeJS.ProcessEnv = process.env): string {
  const comSpec = env.ComSpec ?? env.COMSPEC;
  if (comSpec && path.win32.isAbsolute(comSpec) && !/^[A-Za-z]:(?![\\/])/.test(comSpec)) return comSpec;
  const root = env.SystemRoot ?? env.SYSTEMROOT ?? env.windir;
  return path.win32.join(root && path.win32.isAbsolute(root) ? root : 'C:\\Windows', 'System32', 'cmd.exe');
}

/** Absolute npm: npm.cmd/npm.exe on win32 (run it through resolveCmdExecutable), plain 'npm' elsewhere. */
export function resolveNpmExecutable(env: NodeJS.ProcessEnv = process.env): string {
  return resolveOnPath('npm', ['.cmd', '.exe'], env);
}
