import { gitSpawn, gitSync } from './git-process.mjs';
import { TodoStoreError, readTodoStore } from './todo-store.mjs';
import { projectTodoBindings } from './todo-status.mjs';

export async function bindings({ repoRoot, requestedPlanKey }) {
  return projectTodoBindings(await readTodoStore({ repoRoot }), { requestedPlanKey });
}

export function currentHeadSha(repoRoot) {
  let head;
  try {
    head = gitSync(['rev-parse', 'HEAD'], {
      cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    throw new TodoStoreError('INDEPENDENCE_BASE_UNRESOLVED', 'git_head_unresolved');
  }
  return validHeadSha(head);
}

function validHeadSha(head) {
  if (!/^[0-9a-f]{40}$/u.test(head)) {
    throw new TodoStoreError('INDEPENDENCE_BASE_UNRESOLVED', 'git_head_invalid');
  }
  return head;
}

/** git stdout without blocking the event loop (the live gantt daemon serves every project from one loop). */
export function gitOutput(args, cwd) {
  return new Promise((resolve, reject) => {
    const child = gitSpawn(args, { cwd, stdio: ['ignore', 'pipe', 'ignore'] });
    let output = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => { output += chunk; });
    child.once('error', reject);
    child.once('close', (code) => (code === 0 ? resolve(output) : reject(new Error(`git exited ${code}`))));
  });
}

/** `currentHeadSha` for the gantt overlay: same result and errors, git run asynchronously. */
export async function currentHeadShaAsync(repoRoot) {
  let head;
  try { head = (await gitOutput(['rev-parse', 'HEAD'], repoRoot)).trim(); } catch {
    throw new TodoStoreError('INDEPENDENCE_BASE_UNRESOLVED', 'git_head_unresolved');
  }
  return validHeadSha(head);
}

/**
 * `base_sha..HEAD`で変わったrepo相対pathを返す。
 *
 * baseがgit historyから到達できない場合（rebase・shallow等）はnullを返す。
 * 「変更なし」の空配列と「差分を確定できない」を同じ顔にしない——前者は記録の有効性を
 * 支える事実だが、後者は支えない（ADR 0128 Decision 4）。
 */
export function changedPathsSince(repoRoot, baseSha) {
  try {
    gitSync(['cat-file', '-e', `${baseSha}^{commit}`], {
      cwd: repoRoot, stdio: ['ignore', 'ignore', 'ignore'],
    });
  } catch {
    return null;
  }
  let output;
  try {
    output = gitSync(['diff', '--name-only', '--no-renames', `${baseSha}..HEAD`], {
      cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return null;
  }
  return changedPathList(output);
}

function changedPathList(output) {
  return [...new Set(output.split('\n').map((line) => line.trim()).filter((line) => line.length > 0))]
    .sort();
}

/** `changedPathsSince` for the gantt overlay: same result, git run asynchronously. */
export async function changedPathsSinceAsync(repoRoot, baseSha) {
  try { await gitOutput(['cat-file', '-e', `${baseSha}^{commit}`], repoRoot); } catch { return null; }
  try {
    return changedPathList(await gitOutput(['diff', '--name-only', '--no-renames', `${baseSha}..HEAD`], repoRoot));
  } catch { return null; }
}
