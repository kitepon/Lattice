// Diagram stores: one bare Git repository per listed repository, filled by `lattice diagrams fetch`.
// docs/architecture/dfd-task-diagrams.md "Diagram stores and the fetch"
// It reads no chart, takes no Store lock, never prompts and never prints git's output (a credential may be in it).

import { execFile } from 'node:child_process';
import { lstat, mkdir, readdir, rm } from 'node:fs/promises';
import path from 'node:path';

import { gitSpawn } from './git-process.mjs';

export const DIAGRAM_STORES_ENV = 'LATTICE_DIAGRAM_STORES';
export const DIAGRAM_REPOS_ENV = 'LATTICE_DIAGRAM_REPOS';
const FETCH_LIMIT_SECONDS = 25;
const STALE_PACK_MS = 60 * 60_000;
const STALE_LOCK_MS = 10 * 60_000;
const KILL_GRACE_MS = 5_000;

// Windows searches the cwd before PATH for a bare name (SEC-272).
const taskkill = (env = process.env) =>
  path.win32.join(env.SystemRoot || env.SYSTEMROOT || 'C:\\Windows', 'System32', 'taskkill.exe');

const NAME = /^[0-9A-Za-z_.][0-9A-Za-z_.-]*\/[0-9A-Za-z_.][0-9A-Za-z_.-]*$/u;
export const isRepositoryName = (value) => typeof value === 'string' && NAME.test(value)
  && !value.split('/').some((part) => part === '.' || part === '..');

/** `owner/repo` of a GitHub https or ssh address without a credential, else null. */
export function githubRepository(url) {
  const match = /^(?:https:\/\/github\.com\/|ssh:\/\/(?:git@)?github\.com(?::22)?\/|git@github\.com:)([^?#]+?)(?:\.git)?\/?$/iu
    .exec(typeof url === 'string' ? url : '');
  return match !== null && isRepositoryName(match[1]) ? match[1] : null;
}

/** The host's listing; a seat passes neither. `root` null = standalone. */
export function diagramStoreConfig(env) {
  const root = env[DIAGRAM_STORES_ENV];
  return {
    root: typeof root === 'string' && root !== '' ? path.resolve(root) : null,
    repositories: String(env[DIAGRAM_REPOS_ENV] ?? '').split(',').map((name) => name.trim()).filter(isRepositoryName),
  };
}

/** The listed spelling of `repository` (GitHub names ignore case), or null. */
export const listedRepository = (repositories, repository) => repositories
  .find((name) => name.toLowerCase() === String(repository).toLowerCase()) ?? null;

export const diagramStoreDir = (root, repository) => path.join(root, ...`${repository.toLowerCase()}.git`.split('/'));

function refusal(code, message, detail) {
  return Object.assign(new Error(message), { code, detail });
}

const AUTH_FAILED = /authentication failed|could not read (?:username|password)|terminal prompts disabled|permission denied \(publickey|returned error: 40[13]|repository not found|repository '.*' not found/iu;

/** The limit stops git and its transport helpers: they hold its pipes, so a survivor keeps the call open. */
function run(args, { env, deadline = null }) {
  return new Promise((resolve) => {
    const grouped = process.platform !== 'win32';
    const child = gitSpawn(args, { env, detached: grouped, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const kill = (signal) => {
      // Windows has no process group: stop the tree while git is alive, or its helpers are no longer found.
      if (!grouped) {
        execFile(taskkill(), ['/T', '/F', '/PID', String(child.pid)], { windowsHide: true },
          (error) => { if (error) child.kill(); });
        return;
      }
      try { process.kill(-child.pid, signal); } catch { /* already gone */ }
    };
    const timers = [];
    if (deadline !== null) {
      timers.push(setTimeout(() => {
        timedOut = true;
        kill('SIGTERM'); // git removes its locks and partial packs on SIGTERM
        timers.push(setTimeout(() => kill('SIGKILL'), KILL_GRACE_MS));
      }, Math.max(0, deadline - Date.now())));
    }
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-8192); });
    const done = (status) => {
      for (const timer of timers) clearTimeout(timer);
      resolve({ ok: status === 0 && !timedOut, stdout, stderr, timedOut });
    };
    child.on('error', () => done(null));
    child.on('close', done);
  });
}

/** Partial packs and locks a killed fetch left; the host runs one fetch per repository at a time. */
async function sweepStale(dir) {
  for (const entry of await readdir(dir, { recursive: true }).catch(() => [])) {
    const name = path.basename(entry);
    const limit = name.startsWith('tmp_pack_') ? STALE_PACK_MS : name.endsWith('.lock') ? STALE_LOCK_MS : null;
    if (limit === null) continue;
    const file = path.join(dir, entry);
    const stat = await lstat(file).catch(() => null);
    if (stat?.isFile() && Date.now() - stat.mtimeMs > limit) await rm(file, { force: true });
  }
}

/** `lattice diagrams fetch --repo <owner/repo> [--limit-seconds <n>]`. */
export async function fetchDiagramStore({ repository, limitSeconds = null, env }) {
  const { root, repositories } = diagramStoreConfig(env);
  const result = (fields) => ({ schema: 'lattice.diagrams_fetch_result.v1', repository, ...fields });
  if (root === null) return result({ fetched: false, default_branch: null });
  const listed = listedRepository(repositories, repository);
  if (listed === null) {
    throw refusal('DIAGRAM_REPO_NOT_LISTED', 'repository is not listed for diagrams', {
      repository, next_action: `The host adds it to ${DIAGRAM_REPOS_ENV}.`,
    });
  }
  const dir = diagramStoreDir(root, listed);
  const gitEnv = { ...env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', LC_ALL: 'C',
    ...(env.GIT_SSH_COMMAND || env.GIT_SSH ? {} : { GIT_SSH_COMMAND: 'ssh -oBatchMode=yes' }) };
  const git = (args, deadline) => run([`--git-dir=${dir}`, ...args], { env: gitEnv, deadline });
  const unreadable = (reason) => refusal('DIAGRAM_UNREADABLE', 'the repository could not be fetched', {
    repository: listed, reason, next_action: 'Call lattice diagrams fetch again.',
  });
  const created = await lstat(path.join(dir, 'HEAD')).then(() => false, () => true);
  if (created) await mkdir(dir, { recursive: true });
  // Repeating init is safe and finishes a store a killed run left half made.
  if (!(await run(['init', '--bare', '--quiet', dir], { env: gitEnv })).ok) throw unreadable('store_not_made');
  await sweepStale(dir);
  // A first fetch takes the whole history: it runs under the host's own limit, not ours.
  const first = !(await git(['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'])).ok;
  const limit = limitSeconds ?? (first ? null : FETCH_LIMIT_SECONDS);
  const deadline = limit === null ? null : Date.now() + limit * 1000;
  const url = `https://github.com/${listed}.git`;
  const failed = async ({ stderr, timedOut }) => {
    if (created) await rm(dir, { recursive: true, force: true });
    if (!timedOut && AUTH_FAILED.test(stderr)) {
      return refusal('DIAGRAM_REPO_AUTH_FAILED', 'the repository refused the credential', {
        repository: listed, next_action: "The host fixes the credential in Git's environment.",
      });
    }
    return unreadable(timedOut ? 'time_limit' : 'fetch_failed');
  };
  const head = await git(['ls-remote', '--symref', url, 'HEAD'], deadline);
  if (!head.ok) throw await failed(head);
  // --atomic: a failed or interrupted fetch moves no ref.
  const fetched = await git(['fetch', '--quiet', '--atomic', '--prune', '--no-tags', url,
    '+refs/heads/*:refs/remotes/origin/*'], deadline);
  if (!fetched.ok) throw await failed(fetched);
  const branch = /^ref: refs\/heads\/(\S+)\tHEAD$/mu.exec(head.stdout)?.[1] ?? null;
  if (branch !== null) {
    const kept = await git(['symbolic-ref', 'refs/remotes/origin/HEAD', `refs/remotes/origin/${branch}`]);
    if (!kept.ok) throw await failed(kept);
  }
  return result({ repository: listed, fetched: true, default_branch: branch });
}

const USAGE = {
  fetch: 'diagrams fetch --repo <owner/repo> [--limit-seconds <n>] [--json]',
  compare: 'diagrams compare --model <file> --path <checkout> [--json]',
};
const FLAGS = { fetch: ['--repo', '--limit-seconds'], compare: ['--model', '--path'] };

/** `compare` = a stand-in for tests; the comparison itself is the code graph's and is loaded when the command runs. */
export async function runDiagramsCli({ argv, env, stdout, stderr, compare = null }) {
  const words = argv.filter((word) => word !== '--json');
  const flags = {};
  const command = words[1];
  let valid = Object.hasOwn(FLAGS, command ?? '');
  for (let index = 2; valid && index < words.length; index += 2) {
    const name = words[index];
    valid = FLAGS[command].includes(name) && words[index + 1] !== undefined && !(name in flags);
    flags[name] = words[index + 1];
  }
  const limit = flags['--limit-seconds'];
  if (command === 'fetch') {
    valid &&= isRepositoryName(flags['--repo']) && (limit === undefined || /^[1-9][0-9]{0,5}$/u.test(limit));
  } else valid &&= Boolean(flags['--model'] && flags['--path']);
  const fail = (code, message, detail) => stderr.write(`${JSON.stringify({ schema: 'lattice.cli_error.v2', code, message, detail })}\n`);
  if (!valid) {
    fail('USAGE', `unsupported command or arguments: ${argv.join(' ')}`,
      { next_action: `lattice ${USAGE[command] ?? Object.values(USAGE).join(' | lattice ')}` });
    return 2;
  }
  if (command === 'compare') {
    try {
      const run = compare ?? (await import('./diagram-compare.mjs')).compareDiagrams;
      stdout.write(`${JSON.stringify(await run({ modelPath: path.resolve(flags['--model']),
        checkout: path.resolve(flags['--path']) }))}\n`);
      return 0;
    } catch (error) {
      if (!['DIAGRAM_MODEL_INVALID', 'DIAGRAM_COMPARE_INDEX_FAILED'].includes(error?.code)) throw error;
      fail(error.code, error.message, error.detail);
      return 2;
    }
  }
  try {
    stdout.write(`${JSON.stringify(await fetchDiagramStore({ repository: flags['--repo'],
      limitSeconds: limit === undefined ? null : Number(limit), env }))}\n`);
    return 0;
  } catch (error) {
    if (!/^DIAGRAM_/u.test(error?.code ?? '')) throw error;
    fail(error.code, error.message, error.detail);
    return 1;
  }
}
