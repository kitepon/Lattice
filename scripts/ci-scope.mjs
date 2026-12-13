import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { affectedNodes, buildFunctionGraph, changedNodes, hunkRanges } from './ci-function-scope.mjs';

/*
 * PR CI scope (common rule verification.minimal: scope CI by the diagrams to the range the
 * change affects). The function map's "Callers / connections" column is realised in code as
 * references, so the affected range of a change is: the changed functions of src/ and bin/
 * modules plus every function and test that names them (ci-function-scope.mjs); a module-level
 * change, or any file the function graph cannot place, widens to the whole file and every module
 * and test that reaches it through imports (the callers); plus changed tests. The Sensor role
 * (`sensor/`) has its own gate (`test:sensor`) and runs only when that role is touched.
 * Anything the graph cannot place (gate/workflow/package files, a source file no one imports)
 * runs the full gate. main pushes, tags and manual runs run the full gate, except that a main push
 * whose tree a green PR run (scoped or full) already tested is covered (ci-main-coverage.mjs).
 */

const repoRoot = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

// Gate definition and shared inputs: a change here can affect every suite.
const FULL_GATE = [/^package(-lock)?\.json$/u, /^scripts\//u, /^\.github\//u, /^sensor\/package(-lock)?\.json$/u];
const SENSOR = [/^sensor\//u, /^src\/sensor-cli\.mjs$/u, /^bin\/lattice-mcp\.mjs$/u];
const DOCS_ONLY = /\.md$/u;
const MODULE_MANIFEST = /^docs\/architecture\/modules\/[^/]+\/module\.json$/u;
const SCHEMA_JSON = /^docs\/schemas\/[^/]+\.schema\.json$/u;
const SCHEMA_TESTS = [
  'packaged-schemas.test.mjs',
  'plan-refusals-a27.test.mjs',
  'runtime-adapter-registry-cli.test.mjs',
  'runtime-schema-distribution.test.mjs',
  'task-kind.test.mjs',
  'todo-structure-contracts.test.mjs',
];
const MODULE = /\.(mjs|cjs|js)$/u;
const CODE = /\.(mjs|cjs|js|json)$/u; // files scanned for references

/** Relative module references in one source text: static/dynamic imports, require, URLs and repo paths. */
export function referencesIn(text, fromFile, modules = []) {
  const found = new Set();
  const relative = /(?:from\s+|import\(\s*|require\(\s*|new URL\(\s*)['"`](\.{1,2}\/[^'"`]+)['"`]/gu;
  for (const [, ref] of text.matchAll(relative)) {
    found.add(path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), ref)));
  }
  // Tests also reach product code and test/support helpers by repo path strings.
  for (const [, ref] of text.matchAll(/['"`/](?:\.\.\/)*((?:src|bin|test\/support)\/[\w./-]+\.(?:mjs|cjs|js|json))/gu)) found.add(ref);
  // Path segments (path.join(ROOT, 'bin', 'lattice.mjs')): a literal equal to a module's basename
  // reaches every module of that name; a basename collision only over-selects, which is safe.
  for (const [, name] of text.matchAll(/['"`]([\w.-]+\.(?:mjs|cjs|js|json))['"`]/gu)) {
    for (const module of modules) if (path.posix.basename(module) === name) found.add(module);
  }
  if (/sensor\/dist\b|@quolu\/lattice-sensor/u.test(text)) found.add('sensor/');
  return [...found];
}

/** Pure selection over a reverse import graph; `importers(file)` lists files that reference it. */
export function selectScope({ changed, tests, importers, isImported, functions = null }) {
  const reasons = [];
  const full = changed.filter((file) => FULL_GATE.some((pattern) => pattern.test(file)));
  if (full.length > 0) return { full: true, reason: `gate inputs changed: ${full.join(', ')}`, tests, sensor: true };
  let sensor = false;
  const affected = new Set();
  const seeds = new Set();
  for (const file of changed) {
    if (DOCS_ONLY.test(file) || MODULE_MANIFEST.test(file)) continue;
    if (SCHEMA_JSON.test(file)) {
      for (const name of SCHEMA_TESTS) {
        if (tests.includes(name)) affected.add(`test/${name}`);
      }
      continue;
    }
    if (SENSOR.some((pattern) => pattern.test(file))) { sensor = true; affected.add('sensor/'); }
    if (file.startsWith('sensor/')) continue;
    // A file no import reaches (fixture read by path, data, research) cannot be placed: run everything.
    const suite = file.startsWith('test/') && tests.includes(file.slice('test/'.length));
    // Data (json, txt, fixtures) can also be read by a built path that no import shows.
    // shortcut: a JS module both imported and read by path elsewhere picks only its importers; widen if that appears.
    if (!suite && (!MODULE.test(file) || !isImported(file))) {
      return { full: true, reason: `no import path places ${file}`, tests, sensor: true };
    }
    const placed = suite ? null : functions?.seedsFor(file);
    if (placed) for (const node of placed) seeds.add(node);
    else affected.add(file);
  }
  const reached = seeds.size > 0 ? functions.affected(seeds) : new Set();
  // Reverse closure: every module/test that reaches a changed file is in the affected range.
  const queue = [...affected];
  while (queue.length > 0) {
    for (const importer of importers(queue.pop())) {
      if (!affected.has(importer)) { affected.add(importer); queue.push(importer); }
    }
  }
  const selected = tests.filter((relative) => affected.has(`test/${relative}`) || reached.has(`test/${relative}#*`));
  const sensorImporters = new Set(importers('sensor/'));
  const buildSensor = sensor || selected.some((relative) => sensorImporters.has(`test/${relative}`));
  reasons.push(`${selected.length} of ${tests.length} product suites reach the change`);
  if (seeds.size > 0) reasons.push(`${seeds.size} changed function nodes placed by the function graph`);
  reasons.push(sensor ? 'Sensor role touched: test:sensor runs' : 'Sensor role untouched: test:sensor skipped');
  return { full: false, reason: reasons.join('; '), tests: selected, sensor, buildSensor };
}

/** Package file text without its release version (and optionally `files`), to tell metadata-only edits from dependency/script changes. */
export function withoutVersion(text, { ignoreFiles = false } = {}) {
  const json = JSON.parse(text);
  delete json.version;
  if (ignoreFiles) delete json.files;
  if (json.packages?.['']) delete json.packages[''].version;
  return JSON.stringify(json);
}

function versionOrFilesOnly(base, file) {
  const before = spawnSync('git', ['show', `${base}:${file}`], { cwd: repoRoot, encoding: 'utf8' });
  if (before.status !== 0) return false;
  try {
    const after = readFileSync(path.join(repoRoot, file), 'utf8');
    if (withoutVersion(before.stdout) === withoutVersion(after)) return 'version';
    if (file === 'package.json' && withoutVersion(before.stdout, { ignoreFiles: true }) === withoutVersion(after, { ignoreFiles: true })) {
      return 'files';
    }
    return false;
  } catch {
    return false;
  }
}

async function listFiles(directory, prefix) {
  const files = [];
  for (const entry of await readdir(path.join(repoRoot, directory), { withFileTypes: true })) {
    const relative = path.posix.join(prefix, entry.name);
    if (entry.isDirectory()) files.push(...await listFiles(path.join(directory, entry.name), relative));
    else if (CODE.test(entry.name)) files.push(relative);
  }
  return files;
}

function defaultRunGit(args) {
  return spawnSync('git', args, { cwd: repoRoot, encoding: 'utf8' });
}

/**
 * Resolve the comparison base for CI and local test runs:
 * - `LATTICE_CI_FULL=1` -> null (explicit full gate)
 * - `LATTICE_CI_BASE` set -> use it verbatim
 * - `CI` set without `LATTICE_CI_BASE` -> null (main push / tag / manual dispatch)
 * - Local run (`!CI`) -> `merge-base origin/main HEAD`, falling back to `HEAD~1`, else null
 */
export function resolveDefaultCiBase(env = process.env, runGit = defaultRunGit) {
  if (env.LATTICE_CI_FULL === '1') return null;
  if (env.LATTICE_CI_BASE) return env.LATTICE_CI_BASE;
  if (env.CI) return null;
  const mb = runGit(['merge-base', 'origin/main', 'HEAD']);
  if (mb.status === 0 && mb.stdout.trim()) return mb.stdout.trim();
  const prev = runGit(['rev-parse', '--verify', 'HEAD~1']);
  if (prev.status === 0 && prev.stdout.trim()) return prev.stdout.trim();
  return null;
}

/** Scope for the current checkout against `base`; null base or an unreadable diff runs the full gate. */
export async function computeCiScope(base, { allTests, includeWorkingTree = !process.env.CI }) {
  if (!base) return { full: true, reason: 'not a pull request', tests: allTests, sensor: true };
  const diff = spawnSync('git', ['diff', '--name-only', `${base}...HEAD`], { cwd: repoRoot, encoding: 'utf8' });
  if (diff.status !== 0) return { full: true, reason: 'comparison base unavailable', tests: allTests, sensor: true };
  const changedSet = new Set(diff.stdout.split('\n').filter(Boolean));
  if (includeWorkingTree) {
    const wt = spawnSync('git', ['diff', '--name-only', base], { cwd: repoRoot, encoding: 'utf8' });
    if (wt.status === 0) for (const file of wt.stdout.split('\n').filter(Boolean)) changedSet.add(file);
    const untracked = spawnSync('git', ['ls-files', '--others', '--exclude-standard'], { cwd: repoRoot, encoding: 'utf8' });
    if (untracked.status === 0) for (const file of untracked.stdout.split('\n').filter(Boolean)) changedSet.add(file);
  }
  let changed = [...changedSet];
  // A release bump (`version`) or `package.json` `files`-only edit does not touch dependencies or scripts:
  // run packaging/package-reading suites instead of falling back to the full gate.
  const packageKinds = new Map();
  for (const file of changed) {
    if (/^package(-lock)?\.json$/u.test(file)) {
      const kind = versionOrFilesOnly(base, file);
      if (kind) packageKinds.set(file, kind);
    }
  }
  const bumped = [...packageKinds.keys()];
  const filesChanged = [...packageKinds.values()].includes('files');
  const texts = new Map();
  const graph = await referenceGraph((file, text) => {
    texts.set(file, text);
    if (bumped.length > 0 && allTests.includes(file.slice('test/'.length)) && /package(-lock)?\.json/u.test(text)) changed.push(file);
  });
  if (filesChanged) {
    for (const name of SCHEMA_TESTS) {
      if (allTests.includes(name)) changed.push(`test/${name}`);
    }
  }
  changed = changed.filter((file) => !bumped.includes(file));
  return selectScope({ changed, tests: allTests, ...graph, functions: functionScope(base, texts) });
}

/** Function-level seeds of a changed src/ or bin/ module from its `git diff -U0`; null runs the file-level scope for it. */
function functionScope(base, texts) {
  const modules = [...texts.keys()].filter((file) => /^(src|bin)\//u.test(file));
  const git = (...args) => spawnSync('git', args, { cwd: repoRoot, encoding: 'utf8' });
  const mergeBase = git('merge-base', base, 'HEAD').stdout.trim();
  let graph = null;
  return {
    seedsFor(file) {
      if (!modules.includes(file) || SENSOR.some((pattern) => pattern.test(file)) || !mergeBase) return null;
      const diff = git('diff', '-U0', '--no-renames', `${mergeBase}`, 'HEAD', '--', file);
      const before = git('show', `${mergeBase}:${file}`);
      if (diff.status !== 0 || (before.status !== 0 && !/^new file mode/mu.test(diff.stdout))) return null;
      graph ??= buildFunctionGraph(texts, modules, referencesIn);
      return changedNodes(file, { oldText: before.status === 0 ? before.stdout : '', newText: texts.get(file), ...hunkRanges(diff.stdout) });
    },
    affected: (seeds) => affectedNodes(graph, seeds),
  };
}

/** Reverse reference graph over src/, bin/ and test/ of this checkout; `visit(file, text)` sees each file. */
export async function referenceGraph(visit = () => {}) {
  const testFiles = await listFiles('test', 'test');
  const supportModules = testFiles.filter((file) => file.startsWith('test/support/') && MODULE.test(file));
  const modules = [...await listFiles('src', 'src'), ...await listFiles('bin', 'bin'), ...supportModules];
  const reverse = new Map();
  for (const file of [...modules.filter((f) => !f.startsWith('test/')), ...testFiles]) {
    const text = await readFile(path.join(repoRoot, file), 'utf8');
    visit(file, text);
    for (const ref of referencesIn(text, file, modules)) {
      if (!reverse.has(ref)) reverse.set(ref, new Set());
      reverse.get(ref).add(file);
    }
  }
  return { importers: (file) => [...(reverse.get(file) ?? [])], isImported: (file) => reverse.has(file) };
}
