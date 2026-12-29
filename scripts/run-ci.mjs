import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

// The full gate runs every step even after one fails, so a red suite never hides later suites' evidence.
export const ciSteps = Object.freeze([
  'check:docs', 'build:sensor', 'test', 'test:sensor', 'check', 'check:cli-surface',
  'check:open-questions', 'check:reachability', 'verify:todo-store',
]);

function partitionMacosTests(entries) {
  const productTests = [];
  const sensorTests = [];
  for (const entry of entries) {
    if (entry.startsWith('test/')) productTests.push(entry.slice('test/'.length));
    else if (entry.startsWith('sensor/')) sensorTests.push(entry.slice('sensor/'.length));
    else throw new Error(`Unsupported .testgate-mac.json test path: ${entry}`);
  }
  return {
    productTests: Object.freeze(productTests),
    sensorTests: Object.freeze(sensorTests),
  };
}

// OS-split macOS CI contract (kitepon/testgate docs/mac-ci-intake-gate.md):
// .testgate-mac.json (or PRODUCT_CI_MAC_SCOPE_JSON from classify) is the single source of truth.
export function loadMacosScope(env = process.env, manifestPath = path.join(repoRoot, '.testgate-mac.json')) {
  const raw = env.PRODUCT_CI_MAC_SCOPE_JSON?.trim()
    ? JSON.parse(env.PRODUCT_CI_MAC_SCOPE_JSON)
    : JSON.parse(readFileSync(manifestPath, 'utf8'));
  if (raw?.mode === 'override-full') {
    return { mode: 'override-full', productTests: Object.freeze([]), sensorTests: Object.freeze([]) };
  }
  if (!Array.isArray(raw?.tests)) {
    throw new Error('Invalid macOS scope manifest: tests must be an array');
  }
  return { mode: raw.mode ?? 'narrowed', ...partitionMacosTests(raw.tests) };
}

const DEFAULT_MACOS_SCOPE = loadMacosScope({});
export const MACOS_PRODUCT_TESTS = DEFAULT_MACOS_SCOPE.productTests;
export const MACOS_SENSOR_TESTS = DEFAULT_MACOS_SCOPE.sensorTests;

export function isMacosNarrow(platform = process.platform, env = process.env) {
  if (platform !== 'darwin' || env.PRODUCT_CI_MACOS_FULL === '1') return false;
  if (env.PRODUCT_CI_MAC_SCOPE_JSON?.trim()) {
    const parsed = JSON.parse(env.PRODUCT_CI_MAC_SCOPE_JSON);
    if (parsed?.mode === 'override-full') return false;
  }
  return true;
}

export function applyMacosNarrow(scope, { platform = process.platform, env = process.env } = {}) {
  if (!isMacosNarrow(platform, env)) return { ...scope, sensorTests: null, macosNarrowed: false };
  const macScope = loadMacosScope(env);
  const macSet = new Set(macScope.productTests);
  const tests = scope.full
    ? [...macScope.productTests]
    : scope.tests.filter((relative) => macSet.has(relative));
  const sensor = Boolean(scope.sensor);
  // Product suites reach the bundled sensor through the CLI, which no import shows: any selected suite needs the build.
  const buildSensor = sensor || tests.length > 0;
  return {
    ...scope,
    full: false,
    tests,
    sensor,
    buildSensor,
    sensorTests: sensor ? [...macScope.sensorTests] : null,
    macosNarrowed: true,
    reason: `${scope.reason}; macOS-narrow (${tests.length} product, ${sensor ? macScope.sensorTests.length : 0} sensor)`,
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
