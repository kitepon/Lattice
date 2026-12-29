import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// The full gate runs every step even after one fails, so a red suite never hides later suites' evidence.
export const ciSteps = Object.freeze([
  'check:docs', 'build:sensor', 'test', 'test:sensor', 'check', 'check:cli-surface',
  'check:open-questions', 'check:reachability', 'verify:todo-store',
]);

// OS-split macOS CI contract (kitepon/testgate docs/ci-template.md): Linux runs the full suite;
// macos-native runs darwin-specific tests only unless PRODUCT_CI_MACOS_FULL=1.
export const MACOS_PRODUCT_TESTS = Object.freeze([
  'bridge-launch-agent.test.mjs',
  'bridge-daemon.test.mjs',
  'bridge-detached-supervisor.test.mjs',
  'bridge-listen-rebind.test.mjs',
  'git-process.test.mjs',
  'hooks-cli-platform.test.mjs',
  'runtime-conflict-cli.test.mjs',
  'runtime-direct-os-observer.test.mjs',
  'runtime-os-observation.test.mjs',
  'runtime-lifecycle-lock.test.mjs',
  'runtime-managed-supervisor.test.mjs',
  'runtime-socket-owner.test.mjs',
  'runtime-errors-platform.test.mjs',
  'store-lock.test.mjs',
  'lattice-sensor-runtime.test.mjs',
  'integration/aishell-runtime-conflict-dogfood.integration.mjs',
  'integration/controller-listen-race.integration.mjs',
  'integration/hold-resume.integration.mjs',
  'integration/hold-transform-resume.integration.mjs',
  'integration/io-sentinel-live-run.integration.mjs',
  'integration/prediction-excess-is-not-a-conflict.integration.mjs',
  'integration/runtime-adapter-cli.integration.mjs',
  'integration/runtime-driver-state.integration.mjs',
]);

export const MACOS_SENSOR_TESTS = Object.freeze([
  '__tests__/atomic-write-symlink.test.ts',
  '__tests__/concurrent-locking.test.ts',
  '__tests__/daemon-manager.test.ts',
  '__tests__/daemon-socket-fallback.test.ts',
  '__tests__/daemon-pid-reuse.test.ts',
  '__tests__/kernel-swift-parity.test.ts',
  '__tests__/readonly-project.test.ts',
  '__tests__/resolver-pool-sizing.test.ts',
  '__tests__/swift-objc-bridge.test.ts',
  '__tests__/watcher.test.ts',
]);

export function isMacosNarrow(platform = process.platform, env = process.env) {
  return platform === 'darwin' && env.PRODUCT_CI_MACOS_FULL !== '1';
}

export function applyMacosNarrow(scope, { platform = process.platform, env = process.env } = {}) {
  if (!isMacosNarrow(platform, env)) return { ...scope, sensorTests: null, macosNarrowed: false };
  const macSet = new Set(MACOS_PRODUCT_TESTS);
  const tests = scope.full
    ? [...MACOS_PRODUCT_TESTS]
    : scope.tests.filter((relative) => macSet.has(relative));
  const sensor = Boolean(scope.sensor);
  const buildSensor = sensor || tests.includes('lattice-sensor-runtime.test.mjs');
  return {
    ...scope,
    full: false,
    tests,
    sensor,
    buildSensor,
    sensorTests: sensor ? [...MACOS_SENSOR_TESTS] : null,
    macosNarrowed: true,
    reason: `${scope.reason}; macOS-narrow (${tests.length} product, ${sensor ? MACOS_SENSOR_TESTS.length : 0} sensor)`,
  };
}

export function runAll(steps, runStep) {
  const failed = [];
  for (const step of steps) {
    if (runStep(step) !== 0) failed.push(step);
  }
  return failed;
}

function npmRun(step, sensorTests = null) {
  // npm_execpath is npm's own CLI when started through `npm run ci`; it avoids the Windows npm.cmd shell.
  const cli = process.env.npm_execpath;
  const args = step === 'test:sensor' && sensorTests
    ? ['--prefix', 'sensor', 'test', '--', ...sensorTests]
    : ['run', step];
  const result = cli
    ? spawnSync(process.execPath, [cli, ...args], { stdio: 'inherit' })
    : spawnSync('npm', args, { stdio: 'inherit', shell: true });
  return result.status ?? 1;
}

/** PR scope: drop suites the change cannot reach (common rule verification.minimal). */
export function scopedSteps(steps, scope) {
  if (scope.full) return steps;
  const needSensorBuild = scope.buildSensor ?? scope.sensor;
  return steps.filter((step) => (step !== 'build:sensor' || needSensorBuild)
    && (step !== 'test' || scope.tests.length > 0)
    && (step !== 'test:sensor' || scope.sensor));
}

if (process.argv[1] !== undefined
  && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { collectTests, testRoot } = await import('./run-product-tests.mjs');
  const { computeCiScope, resolveDefaultCiBase } = await import('./ci-scope.mjs');
  const rawScope = await computeCiScope(resolveDefaultCiBase(process.env),
    { allTests: (await collectTests(testRoot)).sort() });
  const scope = applyMacosNarrow(rawScope);
  console.log(`CI scope: ${scope.full ? 'full gate' : scope.macosNarrowed ? 'macOS-narrow gate' : 'affected range'} (${scope.reason})`);
  if (!scope.full) process.env.LATTICE_CI_TESTS = JSON.stringify(scope.tests);
  const steps = scopedSteps(ciSteps, scope);
  const failed = runAll(steps, (step) => npmRun(step, scope.sensorTests));
  for (const step of ciSteps) {
    console.log(`${!steps.includes(step) ? 'skip' : failed.includes(step) ? 'FAIL' : 'pass'} ${step}`);
  }
  if (failed.length > 0) {
    console.error(`npm run ci: ${failed.length} of ${steps.length} steps failed: ${failed.join(', ')}`);
    process.exitCode = 1;
  }
}
