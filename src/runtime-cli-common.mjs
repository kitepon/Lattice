// shared constants, error helpers, repo/run-store resolution (split from runtime-cli.mjs, Issue #350)
import { inspectRunMode as inspectPullRunMode, PullRunError } from './runtime-pull-intake.mjs';
import { rejectFutureRuntimeStoreSchema } from './runtime-multi-epoch-store.mjs';
import { createHash } from 'node:crypto';
import { gitSpawn } from './git-process.mjs';
import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';

export async function inspectRunMode(runDir) {
  try {
    return await inspectPullRunMode(runDir);
  } catch (error) {
    if (error instanceof PullRunError && error.code === 'UNSUPPORTED_RUN_STORE_SCHEMA') {
      rejectFutureRuntimeStoreSchema(error.detail?.schema, {
        artifact: 'run_meta', family: 'lattice.run_meta', expectedVersion: 2,
      });
    }
    throw error;
  }
}

export async function requireLegacyRunMode(runDir, operation) {
  if ((await inspectRunMode(runDir)).mode !== 'legacy') {
    throw new PullRunError('RUN_MODE_MISMATCH', `pull runはlegacy専用${operation}を受け付けない`);
  }
}

/**
 * RC3-D CLI surface（ADR 0044 Decision 8）。
 *
 *   lattice plan compile --request <run-request.json>
 *   lattice plan verify  --request <run-request.json> --plan <plan.json>
 *   lattice run start    --request <run-request.json> --executor <adapter>
 *   lattice run request synthesize --witness <witness-set.json> --base-sha <sha> --id <request-id>
 *   lattice run adapter register --input <descriptor.json>
 *   lattice run adapter list --json
 *   lattice run observe  --run .lattice/runs/<run-id>
 *   lattice run status   --run .lattice/runs/<run-id>
 *   lattice run resume   --run .lattice/runs/<run-id>
 *   lattice run landing  --run .lattice/runs/<run-id>
 *   lattice run close    --run .lattice/runs/<run-id>
 *   lattice run abandon  --run .lattice/runs/<run-id> --reason <reason>
 *   lattice event verify --run .lattice/runs/<run-id>
 *
 * - stdout: versioned JSON 1行のみ。診断はstderr。
 * - exit 0: 成功（artifact refとdigestを含むversioned JSON）。
 * - exit 1: typed契約失敗。stderrへ`lattice.cli_error.v2` JSON 1行。
 * - exit 2: usage違反（未知command、引数の欠落・重複・余剰・順序不正）。
 * - `--executor`等の暗黙fallbackを持たず、未実装surfaceはusage違反として拒否する。
 *
 * plan verifyは保存planを信用せず、requestとfresh LatticeSensor観測からplanを
 * producerで再コンパイルしてdigest完全一致を要求し、さらにschedule minimumを
 * producer非依存の`verifySchedulabilityPlanV2`で再計算する（成功条件5）。
 */

// Protects memory from an oversized external input file (real requests are KBs).
const MAX_INPUT_BYTES = 8_388_608;
export const COMPILE_RESULT_SCHEMA = 'lattice.plan_compile_result.v1';
export const VERIFY_RESULT_SCHEMA = 'lattice.plan_verify_result.v1';
const CLI_ERROR_SCHEMA = 'lattice.cli_error.v2';
// 現役run storeは対象Git repo内のLattice-owned・ignored rootへ限定する。
export const RUN_STORE_ROOT = ['.lattice', 'runs'];
export const RUN_REF = /^\.lattice\/runs\/([0-9A-Za-z](?:[0-9A-Za-z._-]{0,127}))$/u;
export const KNOWN_ADAPTERS = Object.freeze([
  'scripted', 'isolated-worktree', 'actual-agent', 'work-order',
]);
/**
 * 自動escalationがlifecycle lockを待つ上限（ADR 0143）。
 *
 * 待つのは、警報が飛んだ瞬間にactivateやrecompileが走っていることが普通にあるからである。
 * 待たずに諦めると、早期警報がいちばん効く場面——複数TODOが同時に動いている最中——で
 * 必ず取り逃す。上限を置くのは、待ち続けてdaemonの他の仕事を止めないため。
 * 超えたら`rejected`として理由ごとjournalへ残す（黙って見送らない）。
 */
export const IO_ESCALATION_LOCK_TIMEOUT_MS = 15_000;
/**
 * 係争pathから資源idを導出する（front-endと同じ形）。
 *
 * front-endは`owns`から`own-<kind>-<sha256(target)先頭16>`を作る。path競合の直列化資源は
 * その形でなければ、後継planの競合辺が実ownershipの資源と別物になってしまう。
 * **形を1箇所で決める。** 別の形で作ると、同じpathが別の資源に見える。
 */
export function ownedResourceId(kind, target) {
  return `own-${kind}-${createHash('sha256').update(target, 'utf8').digest('hex').slice(0, 16)}`;
}

export function ownedPathResourceId(pathValue) {
  return ownedResourceId('path', pathValue);
}
/**
 * 走行中workerの完了を観測する間隔。待てないと走行中の観測が成立しない。進みが無い間は
 * 初期値から上限まで倍々に伸ばし（長寿命workerへの毎秒50×N回のobserve往復を避ける）、
 * 進み・escalationがあれば初期値へ戻す。上限は早期警報のescalation処理の遅れの上限でもある。
 */
export const SCRIPTED_OBSERVE_POLL_MS = 20;
export const SCRIPTED_OBSERVE_POLL_MAX_MS = 100;

export class CliContractError extends Error {
  constructor(code, message, detail) {
    super(message);
    this.name = 'CliContractError';
    this.code = code;
    this.detail = detail;
  }
}

export function usageFailure(stderr, args) {
  const received = args.length === 0 ? '(none)' : args.join(' ');
  // Typed like every other refusal, with a next step (a29); the message keeps the old wording.
  stderr.write(`${JSON.stringify({ schema: CLI_ERROR_SCHEMA, code: 'USAGE',
    message: `unsupported command or arguments: ${received}`,
    detail: { arguments: args, next_action: 'lattice --help' } })}\n`);
  return 2;
}

export function typedFailure(stderr, code, message, detail) {
  const payload = { schema: CLI_ERROR_SCHEMA, code, message };
  // ADR 0052 Decision 1: detailは非空plain objectの場合だけ出す（null・非object・空objectは省略）。
  if (detail !== null && typeof detail === 'object' && !Array.isArray(detail) && Object.keys(detail).length > 0) {
    payload.detail = detail;
  }
  stderr.write(`${JSON.stringify(payload)}\n`);
  return 1;
}

export function runGit(args, cwd) {
  return new Promise((resolve) => {
    const child = gitSpawn(args, { cwd, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    const stdout = [];
    const stderr = [];
    child.stdout.on('data', (chunk) => stdout.push(chunk));
    child.stderr.on('data', (chunk) => stderr.push(chunk));
    child.once('error', (error) => resolve({ code: -1, stdout: '', stderr: String(error) }));
    child.once('close', (code) => resolve({
      code,
      stdout: Buffer.concat(stdout).toString('utf8'),
      stderr: Buffer.concat(stderr).toString('utf8'),
    }));
  });
}

export async function readBoundedJson(filePath, label) {
  let info;
  try {
    info = await lstat(filePath);
  } catch {
    throw new CliContractError('INPUT_UNREADABLE', `${label}を読めない: ${filePath}`);
  }
  // FIFO・symlink・deviceを拒否し、regular fileのbytesだけを受ける。
  if (!info.isFile()) {
    throw new CliContractError('INPUT_UNREADABLE', `${label}がregular fileではない: ${filePath}`);
  }
  if (info.size > MAX_INPUT_BYTES) {
    throw new CliContractError('INPUT_TOO_LARGE', `${label}が${MAX_INPUT_BYTES} bytesを超える`);
  }
  let bytes;
  try {
    bytes = await readFile(filePath);
  } catch {
    throw new CliContractError('INPUT_UNREADABLE', `${label}を読めない: ${filePath}`);
  }
  // stat→read間の増大（TOCTOU）を実bytesで再検査する。
  if (bytes.length > MAX_INPUT_BYTES) {
    throw new CliContractError('INPUT_TOO_LARGE', `${label}が${MAX_INPUT_BYTES} bytesを超える`);
  }
  try {
    return JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new CliContractError('INVALID_JSON', `${label}がJSONとしてparseできない`);
  }
}

export async function resolveRepoBinding(cwd, request) {
  const head = await runGit(['rev-parse', 'HEAD'], cwd);
  if (head.code !== 0) {
    throw new CliContractError('REPO_UNRESOLVED', `cwdのgit HEADを解決できない: ${head.stderr.trim()}`);
  }
  const headSha = head.stdout.trim();
  if (headSha !== request.repo.base_sha) {
    throw new CliContractError(
      'STALE_BASE',
      `repo HEAD(${headSha})がrequest base_sha(${request.repo.base_sha})と一致しない`,
    );
  }
}

export async function resolveRepoRoot(cwd) {
  const root = await runGit(['rev-parse', '--show-toplevel'], cwd);
  if (root.code !== 0 || root.stdout.trim().length === 0) {
    throw new CliContractError('REPO_UNRESOLVED', `cwdのgit rootを解決できない: ${root.stderr.trim()}`);
  }
  return path.resolve(root.stdout.trim());
}

export async function requireIgnoredRunStore(repoRoot) {
  const probe = '.lattice/runs/.lattice-ignore-probe';
  const ignored = await runGit(['check-ignore', '-q', '--', probe], repoRoot);
  if (ignored.code !== 0) {
    throw new CliContractError(
      'RUN_STORE_NOT_IGNORED',
      '.lattice/runs/ がgit ignore対象ではない',
      { guidance: '.gitignoreへ `.lattice/runs/` を追加してから再実行する' },
    );
  }
}

export async function requireSafeRunAncestors(repoRoot) {
  for (const relative of ['.lattice', '.lattice/runs']) {
    try {
      const state = await lstat(path.join(repoRoot, relative));
      if (state.isSymbolicLink() || !state.isDirectory()) {
        throw new CliContractError('INVALID_RUN_STORE', `${relative}が安全なdirectoryではない`);
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
  }
}

export async function resolveRunStore(cwd, runRef) {
  const normalized = runRef.replaceAll('\\', '/');
  const match = RUN_REF.exec(normalized);
  if (match === null || path.isAbsolute(runRef)) {
    throw new CliContractError(
      'INVALID_RUN_REF',
      'run refは `.lattice/runs/<run-id>` のrepo相対形式でなければならない',
    );
  }
  const repoRoot = await resolveRepoRoot(cwd);
  await requireSafeRunAncestors(repoRoot);
  return { repoRoot, runDir: path.join(repoRoot, ...RUN_STORE_ROOT, match[1]), runRef: normalized };
}

export function canonicalNow() {
  return new Date().toISOString();
}

