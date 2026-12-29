import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { availableParallelism, tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// URL.pathnameはWindowsで"/C:/..."となりpath.resolveが"C:\C:\..."を作るため、fileURLToPathで変換する。
const repoRoot = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
export const testRoot = path.join(repoRoot, 'test');

// CI runs core on every supported OS. Profiles remain for short local reproductions.
export const nativeTestProfiles = Object.freeze({
  linux: Object.freeze([
    'bridge-daemon.test.mjs',
    'hooks-cli.test.mjs',
    'project-cli.test.mjs',
    'todo-store.test.mjs',
  ]),
  macos: Object.freeze([
    'bridge-executable.test.mjs',
    'bridge-launch-agent.test.mjs',
    'project-cli.test.mjs',
    'runtime-conflict-cli.test.mjs',
  ]),
  windows: Object.freeze([
    'bridge-config.test.mjs',
    'bridge-executable.test.mjs',
    'bridge-startup-folder.test.mjs',
    'project-cli.test.mjs',
    'todo-store.test.mjs',
  ]),
  wsl2: Object.freeze([
    'hooks-cli.test.mjs',
    'project-cli.test.mjs',
    'todo-store.test.mjs',
  ]),
});

export async function collectTests(directory, prefix = '') {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const relative = path.posix.join(prefix, entry.name);
    if (entry.isDirectory()) {
      files.push(...await collectTests(path.join(directory, entry.name), relative));
    } else if (entry.isFile() && entry.name.endsWith('.mjs')) {
      files.push(relative);
    }
  }
  return files;
}

// 端末の本物のhost設定の置き場を指す変数（`src/setup-hosts.mjs`が読む）。試験は一時のHOMEを渡すが、
// これらが残っていると、CLIはHOMEでなくそちらを使い、利用者の本物の設定を書き換える。
export const HOST_CONFIG_ENV = Object.freeze(['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'GROK_HOME']);

export function productTestEnvironment(parentEnv = process.env, { configDir = null } = {}) {
  // product gateはsuite単位ですでに全CPU並列である。各integration fixtureが
  // sensor init用WASM poolまで最大8本prewarmするとnested oversubscriptionになり、
  // Windowsで複数の子processが0xC0000005になった。sensor自身の並列契約は
  // 独立したtest:sensor gateが検証するため、このharness内だけsingle-workerにする。
  // runnerは利用者の本物のHOMEで走る。送信を有効にした端末でも、試験がその設定を拾ってBugHubへ送らない。
  const env = { ...parentEnv, LATTICE_DASHBOARD_AUTOSTART: '0',
    LATTICE_SENSOR_PARSE_WORKERS: '1', LATTICE_RUNTIME_ERROR_REPORTING: '0' };
  delete env.FORCE_COLOR;
  for (const name of HOST_CONFIG_ENV) delete env[name];
  // 名乗りの無いTodo操作は、端末の識別子を設定の置き場へ作る（ADR 0197）。試験がそれを利用者の本物の
  // `~/.lattice`へ作らないよう、runごとの一時の置き場を渡す。親の値は本物を指すので引き継がない。
  if (configDir === null) delete env.LATTICE_CONFIG_DIR;
  else env.LATTICE_CONFIG_DIR = configDir;
  return env;
}

export function productTestConcurrency(parallelism = availableParallelism()) {
  // 各suiteはCLI・sensor・managed workerを子processとしてさらに起動する。
  // 10 suite同時のMac CIではworker停止窓を越えるほどprocessが競合し、
  // hold・io-sentinel・報告送信の3試験が失敗した。対象3 suiteは4並列で通過。
  return Math.min(parallelism, 4);
}

/**
 * Partition product suites for execution: on darwin, heavy live-daemon/sensor integration
 * suites (`integration/*.integration.mjs`) contend for worker hold/listen windows when
 * clustered together at 4-way concurrency (e.g. under macOS-narrow CI), so run them serially.
 */
export function partitionProductTestRuns(productTests, { platform = process.platform, concurrency = productTestConcurrency() } = {}) {
  if (platform !== 'darwin') return [{ suites: productTests, concurrency }];
  const isSerialDarwin = (relative) => relative === 'runtime-conflict-cli.test.mjs' || relative.startsWith('integration/');
  const regular = productTests.filter((relative) => !isSerialDarwin(relative));
  const serial = productTests.filter(isSerialDarwin);
  const runs = [];
  if (regular.length > 0) runs.push({ suites: regular, concurrency });
  if (serial.length > 0) runs.push({ suites: serial, concurrency: 1 });
  return runs;
}

export function selectProductTests(allTests, profile = 'core') {
  if (profile === 'core') return allTests;
  const selected = nativeTestProfiles[profile];
  if (selected === undefined) throw new Error(`unknown product test profile: ${profile}`);
  const missing = selected.filter((relative) => !allTests.includes(relative));
  if (missing.length > 0) {
    throw new Error(`product test profile ${profile} references missing suites: ${missing.join(', ')}`);
  }
  return [...selected];
}

function requestedProfile(argv = process.argv.slice(2)) {
  const profileArguments = argv.filter((value) => value.startsWith('--profile='));
  if (profileArguments.length > 1 || argv.some((value) => !value.startsWith('--profile='))) {
    throw new Error('usage: run-product-tests.mjs [--profile=core|linux|macos|windows|wsl2]');
  }
  return profileArguments[0]?.slice('--profile='.length) || 'core';
}

async function runProductTests() {
  const allTests = (await collectTests(testRoot)).sort();
  const profile = requestedProfile();
  // PR CI passes LATTICE_CI_TESTS from scripts/ci-scope.mjs. Local `npm test` defaults to the
  // diff-scoped suites against origin/main (or HEAD~1); pass LATTICE_CI_FULL=1 for the full core set.
  let productTests;
  if (process.env.LATTICE_CI_TESTS) {
    productTests = JSON.parse(process.env.LATTICE_CI_TESTS);
  } else if (profile === 'core' && !process.env.CI && process.env.LATTICE_CI_FULL !== '1') {
    const { computeCiScope, resolveDefaultCiBase } = await import('./ci-scope.mjs');
    const base = resolveDefaultCiBase(process.env);
    const scope = await computeCiScope(base, { allTests });
    if (!scope.full) {
      productTests = scope.tests;
      process.stdout.write(`Local diff scope (${scope.reason}): ${productTests.length} suites (set LATTICE_CI_FULL=1 for all ${allTests.length})\n\n`);
      if (productTests.length === 0) return;
    } else {
      productTests = selectProductTests(allTests, profile);
    }
  } else {
    productTests = selectProductTests(allTests, profile);
  }
  process.stdout.write(`Current product gate (${profile}): ${productTests.length} suites\n\n`);
  const configDir = await mkdtemp(path.join(tmpdir(), 'lattice-product-tests-config-'));
  let exitCode = 0;
  try {
    for (const run of partitionProductTestRuns(productTests)) {
      const result = spawnSync(
        process.execPath,
        ['--test', `--test-concurrency=${run.concurrency}`,
          ...run.suites.map((relative) => path.join('test', relative))],
        { cwd: repoRoot, encoding: 'utf8', stdio: 'inherit',
          env: productTestEnvironment(process.env, { configDir }) },
      );
      if (result.error) throw result.error;
      if ((result.status ?? 1) !== 0) exitCode = result.status ?? 1;
    }
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
  process.exitCode = exitCode;
}

if (process.argv[1] !== undefined
  && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await runProductTests();
