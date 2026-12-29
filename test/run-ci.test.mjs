import assert from 'node:assert/strict';
import test from 'node:test';
import { ciSteps, runAll } from '../scripts/run-ci.mjs';

test('full gateは途中の失敗後も全stepを走らせ、失敗したstepを全部返す', () => {
  const ran = [];
  const failed = runAll(ciSteps, (step) => { ran.push(step); return step === 'test' || step === 'check' ? 1 : 0; });
  assert.deepEqual(ran, ciSteps);
  assert.deepEqual(failed, ['test', 'check']);
});

test('PR scope runs only the suites that reach the change and skips untouched Sensor', async () => {
  const { scopedSteps } = await import('../scripts/run-ci.mjs');
  const { selectScope } = await import('../scripts/ci-scope.mjs');
  const graph = new Map([
    ['src/a.mjs', ['src/b.mjs']], ['src/b.mjs', ['test/b.test.mjs']],
    ['src/c.mjs', ['test/c.test.mjs']],
  ]);
  const importers = (file) => graph.get(file) ?? [];
  const isImported = (file) => graph.has(file);
  const tests = ['b.test.mjs', 'c.test.mjs'];
  const scope = selectScope({ changed: ['src/a.mjs', 'docs/x.md'], tests, importers, isImported });
  assert.equal(scope.full, false);
  assert.deepEqual(scope.tests, ['b.test.mjs']);
  assert.equal(scope.sensor, false);
  assert.deepEqual(scopedSteps(ciSteps, scope), ciSteps.filter((step) => step !== 'build:sensor' && step !== 'test:sensor'));
  // Module ownership manifests and schema JSON stay scoped instead of forcing full+sensor CI.
  const manifestScope = selectScope({ changed: ['src/a.mjs', 'docs/architecture/modules/store/module.json'], tests, importers, isImported });
  assert.equal(manifestScope.full, false);
  assert.equal(manifestScope.sensor, false);
  assert.equal(manifestScope.buildSensor, false);
  assert.deepEqual(manifestScope.tests, ['b.test.mjs']);
  const schemaTests = [...tests, 'packaged-schemas.test.mjs'];
  const schemaScope = selectScope({ changed: ['docs/schemas/lattice.plan_create_input.v7.schema.json'], tests: schemaTests, importers, isImported });
  assert.equal(schemaScope.full, false);
  assert.equal(schemaScope.sensor, false);
  assert.deepEqual(schemaScope.tests, ['packaged-schemas.test.mjs']);
  assert.equal(selectScope({ changed: ['sensor/src/x.ts'], tests, importers, isImported }).sensor, true);
  assert.equal(selectScope({ changed: ['scripts/run-ci.mjs'], tests, importers, isImported }).full, true);
  assert.equal(selectScope({ changed: ['src/orphan.mjs'], tests, importers, isImported }).full, true);
  assert.deepEqual(selectScope({ changed: ['test/c.test.mjs'], tests, importers, isImported }).tests, ['c.test.mjs']);
  // A fixture read by path (no import edge) must not drop every suite (Shiratsuru's review).
  for (const file of ['test/fixtures/todo-migration/valid.json', 'test/fixtures/x.txt', 'research/a.js', '.lattice/x.json']) {
    assert.equal(selectScope({ changed: [file], tests, importers, isImported }).full, true, file);
  }
});

test('a CLI reached by path segments is in scope (PR #100 missed cli-stdout-epipe)', async () => {
  const { referencesIn, referenceGraph, selectScope } = await import('../scripts/ci-scope.mjs');
  const text = "const CLI = path.join(REPO_ROOT, 'bin', 'lattice.mjs');";
  const refs = referencesIn(text, 'test/x.test.mjs', ['bin/lattice.mjs', 'src/lattice.mjs', 'src/other.mjs']);
  assert.deepEqual(refs.sort(), ['bin/lattice.mjs', 'src/lattice.mjs']);
  const changed = ['CHANGELOG.md', 'docs/architecture/function-map.md', 'src/todo-cli.mjs',
    'test/todo-cli.test.mjs', 'test/todo-status.test.mjs'];
  const tests = ['cli-stdout-epipe.test.mjs', 'todo-cli.test.mjs', 'todo-status.test.mjs'];
  const scope = selectScope({ changed, tests, ...await referenceGraph() });
  assert.equal(scope.full, false);
  assert.ok(scope.tests.includes('cli-stdout-epipe.test.mjs'), scope.reason);
});

test('a version-only or files-only package edit is told apart from a dependency change', async () => {
  const { withoutVersion } = await import('../scripts/ci-scope.mjs');
  const lock = (version, dep) => JSON.stringify({ name: 'x', version, packages: { '': { version }, 'node_modules/a': { version: dep } } });
  assert.equal(withoutVersion(lock('0.82.0', '1.0.0')), withoutVersion(lock('0.83.0', '1.0.0')));
  assert.notEqual(withoutVersion(lock('0.82.0', '1.0.0')), withoutVersion(lock('0.83.0', '1.0.1')));
  const pkg = (version, files, scripts = { test: 'a' }) => JSON.stringify({ name: 'x', version, files, scripts });
  assert.equal(
    withoutVersion(pkg('0.128.0', ['bin/', 'src/']), { ignoreFiles: true }),
    withoutVersion(pkg('0.129.0', ['bin/', 'src/', 'docs/schemas/v7.schema.json']), { ignoreFiles: true }),
  );
  assert.notEqual(
    withoutVersion(pkg('0.128.0', ['bin/'], { test: 'a' }), { ignoreFiles: true }),
    withoutVersion(pkg('0.128.0', ['bin/'], { test: 'b' }), { ignoreFiles: true }),
  );
});

test('test/support helper changes stay scoped to referencing suites without triggering sensor', async () => {
  const { referenceGraph, selectScope } = await import('../scripts/ci-scope.mjs');
  const tests = ['plan-edit-advice.test.mjs', 'todo-join-briefing.test.mjs'];
  const scope = selectScope({
    changed: ['test/support/todo-add-fixture-run.cjs'],
    tests,
    ...await referenceGraph(),
  });
  assert.equal(scope.full, false, scope.reason);
  assert.equal(scope.sensor, false, scope.reason);
  assert.deepEqual(scope.tests, ['plan-edit-advice.test.mjs']);
});

test('resolveDefaultCiBase defaults local runs to origin/main (or HEAD~1) and honors LATTICE_CI_FULL=1', async () => {
  const { resolveDefaultCiBase } = await import('../scripts/ci-scope.mjs');
  const stub = (map) => (args) => {
    const key = args.join(' ');
    return map[key] ? { status: 0, stdout: `${map[key]}\n` } : { status: 1, stdout: '' };
  };
  const both = stub({ 'merge-base origin/main HEAD': 'aaa111', 'rev-parse --verify HEAD~1': 'bbb222' });
  const prevOnly = stub({ 'rev-parse --verify HEAD~1': 'bbb222' });
  assert.equal(resolveDefaultCiBase({ LATTICE_CI_FULL: '1', LATTICE_CI_BASE: 'origin/main' }, both), null);
  assert.equal(resolveDefaultCiBase({ LATTICE_CI_BASE: 'origin/main' }, both), 'origin/main');
  assert.equal(resolveDefaultCiBase({ CI: 'true' }, both), null);
  assert.equal(resolveDefaultCiBase({}, both), 'aaa111');
  assert.equal(resolveDefaultCiBase({}, prevOnly), 'bbb222');
  assert.equal(resolveDefaultCiBase({}, stub({})), null);
});

test('a main push skips its full gate only when a three-OS green PR run (scoped or full) tested the same tree', async () => {
  const { decideCoverage } = await import('../scripts/ci-main-coverage.mjs');
  const tree = 'a'.repeat(40);
  const jobsFor = ({ scope = 'full', testedTree = tree, macos = 'success', legacy = false } = {}) => [
    { name: 'full / classify', conclusion: 'success', steps: [{ name: `tested merge ${'b'.repeat(40)} tree ${testedTree} scope ${scope}` }] },
    { name: legacy ? 'full / full (macos-native)' : 'full / macos', conclusion: macos },
    { name: legacy ? 'full / full (linux-workstation)' : 'full / linux', conclusion: 'success' },
    { name: legacy ? 'full / full (windows-native)' : 'full / windows', conclusion: 'success' },
  ];
  const decide = (jobs, extra = {}) => decideCoverage({ pushedTree: tree, pr: 77, run: { id: 1 }, jobs, ...extra });
  assert.equal(decide(jobsFor()).covered, true);
  assert.equal(decide(jobsFor({ legacy: true })).covered, true);
  assert.match(decide(jobsFor()).reason, /^covered by PR #77 run 1 \(merge b{40}, tree a{40}, full gate\)$/u);
  assert.equal(decide(jobsFor({ scope: 'scoped' })).covered, true);
  assert.match(decide(jobsFor({ scope: 'scoped' })).reason, /scoped gate\)$/u);
  assert.equal(decide(jobsFor({ testedTree: 'c'.repeat(40) })).covered, false);
  assert.equal(decide(jobsFor({ scope: 'scoped', testedTree: 'c'.repeat(40) })).covered, false);
  assert.equal(decide(jobsFor({ scope: 'scoped', macos: 'failure' })).covered, false);
  assert.equal(decide(jobsFor({ macos: 'failure' })).covered, false);
  assert.equal(decide(jobsFor({ macos: null })).covered, false);
  assert.equal(decide(jobsFor().filter((job) => !job.name.includes('windows'))).covered, false);
  assert.equal(decide(jobsFor().slice(1)).covered, false);
  assert.equal(decideCoverage({ pushedTree: tree }).covered, false);
});

test('macOS CI narrows to existing darwin-specific tests only unless PRODUCT_CI_MACOS_FULL=1, without reducing Linux/Windows', async () => {
  const { access, readdir, readFile } = await import('node:fs/promises');
  const path = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const { applyMacosNarrow, MACOS_PRODUCT_TESTS, MACOS_SENSOR_TESTS, scopedSteps } = await import('../scripts/run-ci.mjs');
  const { collectTests, testRoot } = await import('../scripts/run-product-tests.mjs');
  const repoRoot = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

  for (const rel of MACOS_PRODUCT_TESTS) {
    await access(path.join(repoRoot, 'test', rel));
  }
  for (const rel of MACOS_SENSOR_TESTS) {
    await access(path.join(repoRoot, 'sensor', rel));
  }

  // Every product/sensor test file carrying a darwin-only execution gate must stay listed so it never runs on 0 OSes.
  const darwinProductGate = /process\.platform\s*===\s*['"]darwin['"]\s*\?\s*false/u;
  for (const rel of await collectTests(testRoot)) {
    const text = await readFile(path.join(testRoot, rel), 'utf8');
    if (darwinProductGate.test(text)) {
      assert.ok(MACOS_PRODUCT_TESTS.includes(rel), `darwin-only product suite missing from MACOS_PRODUCT_TESTS: ${rel}`);
    }
  }
  const darwinSensorGate = /(?:skipIf\([^)]*platform\s*!==\s*['"]darwin['"]|runIf\([^)]*platform\s*===\s*['"]darwin['"])/u;
  const sensorTestsDir = path.join(repoRoot, 'sensor', '__tests__');
  for (const entry of await readdir(sensorTestsDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.test.ts')) continue;
    const text = await readFile(path.join(sensorTestsDir, entry.name), 'utf8');
    if (darwinSensorGate.test(text)) {
      const rel = `__tests__/${entry.name}`;
      assert.ok(MACOS_SENSOR_TESTS.includes(rel), `darwin-only sensor test missing from MACOS_SENSOR_TESTS: ${rel}`);
    }
  }

  const fullScope = { full: true, reason: 'gate inputs changed', tests: ['todo-cli.test.mjs', ...MACOS_PRODUCT_TESTS], sensor: true };
  // Linux & Windows keep full coverage untouched.
  for (const platform of ['linux', 'win32']) {
    const out = applyMacosNarrow(fullScope, { platform, env: {} });
    assert.equal(out.full, true);
    assert.equal(out.macosNarrowed, false);
    assert.equal(out.sensorTests, null);
    assert.deepEqual(out.tests, fullScope.tests);
  }
  // darwin narrows even when scope.full is true.
  const macFull = applyMacosNarrow(fullScope, { platform: 'darwin', env: {} });
  assert.equal(macFull.full, false);
  assert.equal(macFull.macosNarrowed, true);
  assert.deepEqual(macFull.tests, [...MACOS_PRODUCT_TESTS]);
  assert.deepEqual(macFull.sensorTests, [...MACOS_SENSOR_TESTS]);
  assert.equal(macFull.buildSensor, true);
  assert.ok(scopedSteps(ciSteps, macFull).includes('test:sensor'));

  // darwin scoped PR with no macOS tests skips test & sensor steps cleanly.
  const macScopedEmpty = applyMacosNarrow(
    { full: false, reason: 'scoped', tests: ['todo-cli.test.mjs'], sensor: false, buildSensor: false },
    { platform: 'darwin', env: {} },
  );
  assert.deepEqual(macScopedEmpty.tests, []);
  assert.equal(macScopedEmpty.sensorTests, null);
  assert.equal(scopedSteps(ciSteps, macScopedEmpty).includes('test'), false);
  assert.equal(scopedSteps(ciSteps, macScopedEmpty).includes('test:sensor'), false);

  // A scoped PR that selects macOS suites builds the bundled sensor even when the Sensor role is untouched.
  const macScoped = applyMacosNarrow(
    { full: false, reason: 'scoped', tests: ['integration/hold-resume.integration.mjs', 'todo-cli.test.mjs'], sensor: false, buildSensor: true },
    { platform: 'darwin', env: {} },
  );
  assert.deepEqual(macScoped.tests, ['integration/hold-resume.integration.mjs']);
  assert.ok(scopedSteps(ciSteps, macScoped).includes('build:sensor'));
  assert.equal(scopedSteps(ciSteps, macScoped).includes('test:sensor'), false);
  assert.equal(scopedSteps(ciSteps, macScopedEmpty).includes('build:sensor'), false);

  // Explicit opt-in override restores full suite on darwin (both env flag and classify override-full JSON).
  const macOverride = applyMacosNarrow(fullScope, { platform: 'darwin', env: { PRODUCT_CI_MACOS_FULL: '1' } });
  assert.equal(macOverride.full, true);
  assert.equal(macOverride.macosNarrowed, false);
  assert.equal(macOverride.sensorTests, null);
  const macOverrideJson = applyMacosNarrow(fullScope, {
    platform: 'darwin',
    env: { PRODUCT_CI_MAC_SCOPE_JSON: JSON.stringify({ mode: 'override-full', tests: [] }) },
  });
  assert.equal(macOverrideJson.full, true);
  assert.equal(macOverrideJson.macosNarrowed, false);
  // PRODUCT_CI_MAC_SCOPE_JSON from classify overrides the file manifest cleanly.
  const macFromEnv = applyMacosNarrow(fullScope, {
    platform: 'darwin',
    env: {
      PRODUCT_CI_MAC_SCOPE_JSON: JSON.stringify({
        mode: 'narrowed',
        tests: ['test/bridge-launch-agent.test.mjs', 'sensor/__tests__/watcher.test.ts'],
      }),
    },
  });
  assert.deepEqual(macFromEnv.tests, ['bridge-launch-agent.test.mjs']);
  assert.deepEqual(macFromEnv.sensorTests, ['__tests__/watcher.test.ts']);

  // On darwin, live-daemon suites (runtime-conflict-cli + integration/*.integration.mjs) split into a serial pass so daemons do not starve each other.
  const { partitionProductTestRuns } = await import('../scripts/run-product-tests.mjs');
  const mixed = ['bridge-daemon.test.mjs', 'runtime-conflict-cli.test.mjs', 'integration/hold-resume.integration.mjs', 'store-lock.test.mjs'];
  assert.deepEqual(partitionProductTestRuns(mixed, { platform: 'linux', concurrency: 4 }), [
    { suites: mixed, concurrency: 4 },
  ]);
  assert.deepEqual(partitionProductTestRuns(mixed, { platform: 'darwin', concurrency: 4 }), [
    { suites: ['bridge-daemon.test.mjs', 'store-lock.test.mjs'], concurrency: 4 },
    { suites: ['runtime-conflict-cli.test.mjs', 'integration/hold-resume.integration.mjs'], concurrency: 1 },
  ]);
});
