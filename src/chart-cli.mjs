// Host connection (a101, docs/architecture/dfd-charts-read.md): K8 addressing, K5 chart creation, K1/K2 chart list
// and change tokens, K4 naming, K7 code-chart repo. A host reads charts only through these commands.

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFile, lstat, mkdir, readdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { Writable } from 'node:stream';
import { promisify } from 'node:util';

import { resolveGitExecutable } from './git-process.mjs';
import { parseFlagMap } from './todo-authoring-input.mjs';
import { isTodoIdentifier } from './todo-contracts.mjs';
import { TODO_CHARTS_ROOT_ENV } from './todo-external.mjs';
import { hostWaitAlerts, linkNeighborhood } from './todo-wait-graph.mjs';
import {
  readTodoChartMeta, readTodoOutgoingConnections, readTodoStoreDisplaySource, TodoStoreError, writeTodoChartMeta,
} from './todo-store.mjs';

export const PROJECT_ID_ENV = 'LATTICE_PROJECT_ID';
const SEAT_ID_ENV = 'LATTICE_SEAT_ID';
const MANIFEST = path.join('.lattice', 'todo', 'manifest.json');
// Relative file arguments keep meaning the caller's cwd after K8 moves the process into the chart.
const FILE_FLAGS = new Set(['--input', '--draft', '--plan-input', '--review']);
const execGit = promisify(execFile);
// SEC-272: git is resolved from absolute PATH entries only (src/git-process.mjs); a bare 'git' would search the repo cwd on Windows.
const runGit = async (args, options = {}) => execGit(resolveGitExecutable({ env: options.env }), args, { windowsHide: true, ...options });
// A fetch killed by SIGKILL (the host's 120 s sync limit) leaves its partial `tmp_pack_*`, a full download wasted each time.
// Our own fetch stops first, by SIGTERM, which git cleans up after; anything older than the grace is a dead fetch's.
const FETCH_LIMIT_MS = 90_000;
const STALE_TMP_PACK_MS = 10 * 60_000;

/** Remove `tmp_pack_*` partial packs no live fetch can still be writing; returns how many. */
export async function sweepStaleTmpPacks(dir, { now = Date.now(), graceMs = STALE_TMP_PACK_MS } = {}) {
  const packDir = path.join(dir, '.git', 'objects', 'pack');
  let removed = 0;
  for (const name of await readdir(packDir).catch(() => [])) {
    if (!name.startsWith('tmp_pack_')) continue;
    const stat = await lstat(path.join(packDir, name)).catch(() => null);
    if (stat?.isFile() && now - stat.mtimeMs > graceMs) removed += await rm(path.join(packDir, name), { force: true }).then(() => 1, () => 0);
  }
  return removed;
}

/** A project id names one direct child of the charts root, never a path. */
function isChartId(id) {
  return typeof id === 'string' && id !== '' && id !== '.' && id !== '..' && !/[/\\\0]/u.test(id);
}

/** Commands that make the chart when it does not exist yet (K5). Reads never create one. */
function createsChart(argv) {
  return (argv[0] === 'plan' && argv[1] === 'create' && !['--schema', '--schema-version', '--template'].includes(argv[2]))
    || (argv[0] === 'chart' && argv[1] === 'set');
}

/**
 * `plan backchain --draft|--input <file>` whose file is a new-plan draft (it has a `final` goal task) makes the missing chart like
 * `plan create` does (same init, creator recorded). A revision draft needs an existing plan, so it keeps CHART_NOT_FOUND.
 */
async function startsNewPlanDraft(argv, cwd) {
  if (argv[0] !== 'plan' || argv[1] !== 'backchain') return false;
  const flag = argv.findIndex((word) => word === '--draft' || word === '--input');
  const file = flag < 0 ? undefined : argv[flag + 1];
  if (typeof file !== 'string' || file.startsWith('--')) return false;
  try {
    const draft = JSON.parse(await readFile(path.resolve(cwd, file), 'utf8'));
    return draft?.schema === 'lattice.plan_draft.v1' && draft.final !== null && typeof draft.final === 'object';
  } catch { return false; }
}

function refusal(code, reason, detail) {
  return new TodoStoreError(code, reason, undefined, detail);
}

async function lstatOrNull(target) {
  try { return await lstat(target); } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

/**
 * K8 + K5: with `LATTICE_CHARTS_ROOT` and `LATTICE_PROJECT_ID` both set, the command runs in `<root>/<id>`.
 * Returns `null` when not addressed, else `{dir, created, argv}` (`created` = the dir this run made, for removal on
 * failure). Throws `CHART_PATH_INVALID` (named protection: writes outside the root or through a link) or
 * `CHART_NOT_FOUND` (protection: a read would otherwise run on the caller's cwd, the wrong chart; self-exit: create it).
 */
export async function enterAddressedChart({ env, argv, cwd, draftInput = null }) {
  const rootValue = env[TODO_CHARTS_ROOT_ENV];
  const id = env[PROJECT_ID_ENV];
  if (typeof rootValue !== 'string' || rootValue === '' || typeof id !== 'string' || id === '') return null;
  const root = path.resolve(rootValue);
  const dir = path.join(root, id);
  if (!isChartId(id)) {
    throw refusal('CHART_PATH_INVALID', 'chart_id_not_a_name', { project_id: id,
      next_action: `Set ${PROJECT_ID_ENV} to a chart directory name (no path separators).` });
  }
  let stat = await lstatOrNull(dir);
  let created = null;
  if (stat === null && (createsChart(argv) || (draftInput ? Boolean(draftInput.final) : await startsNewPlanDraft(argv, cwd)))) {
    await mkdir(root, { recursive: true });
    try {
      await mkdir(dir, { mode: 0o700 });
      created = dir;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
    }
    stat = await lstat(dir);
    if (created !== null) {
      try { await runGit(['init', '--quiet'], { cwd: dir }); } catch (error) {
        await rm(dir, { recursive: true, force: true });
        throw error;
      }
    }
  }
  if (stat === null) {
    throw refusal('CHART_NOT_FOUND', 'chart_missing', { project_id: id, path: dir,
      next_action: 'lattice chart set --name <text>, plan create --input <file>, or plan backchain --draft <file> with a goal (final) creates the chart' });
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw refusal('CHART_PATH_INVALID', 'chart_path_not_a_directory', { project_id: id, path: dir,
      next_action: `Remove or rename ${dir}; a chart is a plain directory under ${TODO_CHARTS_ROOT_ENV}.` });
  }
  const absolute = argv.map((word, index) => (FILE_FLAGS.has(argv[index - 1]) && !word.startsWith('--')
    && !path.isAbsolute(word) ? path.resolve(cwd, word) : word));
  return { dir, created, argv: absolute };
}

const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const reasonOf = (error) => error?.detail?.reason ?? error?.code ?? 'chart_unreadable';

/** One chart's identity and change token; never throws (K1/K2). */
async function readChart(root, id) {
  const dir = path.join(root, id);
  const findings = [];
  let meta = null;
  let display = null;
  try { meta = await readTodoChartMeta({ repoRoot: dir }); } catch (error) {
    findings.push({ project_id: id, reason: reasonOf(error) });
  }
  try { display = await readTodoStoreDisplaySource({ repoRoot: dir }); } catch (error) {
    findings.push({ project_id: id, reason: reasonOf(error) });
  }
  return { meta, findings, display };
}

/** The change token of one chart: its display source, its meta, and (n2) the 接続 links that cross its border. */
const chartToken = ({ meta, display }, links = []) => (meta === null || display === null ? null
  : digest(links.length === 0 ? [display, meta] : [display, meta, links]));

/**
 * n2: the cross-chart 接続 each chart's token also digests, so a host that pulls tokens sees at that moment what it
 * must re-read: `out` = a live 接続 of this chart to a task elsewhere, with that task's plan as its chart shows it
 * (moves when the target is done, retired, reopened, revised or gone); `in` = a 接続 of another chart onto this
 * chart (moves when a waiter appears or goes). Charts with no plan-scoped chain cost no read; the others one cheap
 * Store read. shortcut: the target is digested per plan, not per task (one extra re-read on a sibling's change);
 * upgrade to the task's own last event if a sweep measures it.
 */
async function chartLinks(root, observed) {
  const links = new Map([...observed.keys()].map((id) => [id, []]));
  const planOf = (project, planKey) => {
    const member = observed.get(project)?.display?.members?.find((entry) => entry.plan_key === planKey);
    return member === undefined ? null : [member.active_plan_version, member.plan_digest, member.lifecycle_head, member.topology_digest];
  };
  for (const [id, chart] of observed) {
    if (!(chart.display?.members ?? []).some((member) => member.plan_scoped_head !== null)) continue;
    let outgoing;
    try { outgoing = await readTodoOutgoingConnections({ repoRoot: path.join(root, id) }); } catch (error) {
      chart.findings.push({ project_id: id, reason: reasonOf(error) });
      continue;
    }
    for (const edge of outgoing.edges) {
      links.get(id).push(['out', edge.event_digest, edge.from.project_id, edge.from.plan_key, edge.from.task_id,
        planOf(edge.from.project_id, edge.from.plan_key)]);
      links.get(edge.from.project_id)?.push(['in', edge.event_digest, id, edge.to.plan_key, edge.to.task_id]);
    }
  }
  for (const list of links.values()) list.sort((left, right) => (JSON.stringify(left) < JSON.stringify(right) ? -1 : 1));
  return links;
}

async function observeCharts(root, ids) {
  const observed = new Map();
  for (const id of ids) observed.set(id, await readChart(root, id));
  return { observed, links: await chartLinks(root, observed) };
}

/** Direct children of the root that hold a Store manifest, sorted; a missing root has none. */
export async function chartIds(root) {
  let entries;
  try { entries = await readdir(root, { withFileTypes: true }); } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return [];
    throw error;
  }
  const ids = [];
  for (const entry of entries) {
    if (entry.isDirectory() && await lstatOrNull(path.join(root, entry.name, MANIFEST)) !== null) ids.push(entry.name);
  }
  return ids.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
}

function chartsRoot(env) {
  const value = env[TODO_CHARTS_ROOT_ENV];
  return typeof value === 'string' && value !== '' ? path.resolve(value) : null;
}

/** K1 `lattice.charts_list_result.v1`. */
export async function listCharts(env) {
  const root = chartsRoot(env);
  if (root === null) {
    return { schema: 'lattice.charts_list_result.v1', charts_root: null, charts: [],
      findings: [{ project_id: null, reason: 'charts_root_unset' }] };
  }
  const charts = [];
  const findings = [];
  const { observed, links } = await observeCharts(root, await chartIds(root));
  for (const [id, chart] of observed) {
    findings.push(...chart.findings);
    charts.push({ project_id: id, name: chart.meta?.name ?? null, created_by: chart.meta?.created_by ?? null,
      created_at: chart.meta?.created_at ?? null, source: chartToken(chart, links.get(id)) });
  }
  return { schema: 'lattice.charts_list_result.v1', charts_root: root, charts, findings, ...await waitAlertsField(env) };
}

/** K2 `lattice.charts_source_result.v1`; no ids = every chart; an id with no chart (or unreadable) is null. */
export async function chartSources(env, ids) {
  const root = chartsRoot(env);
  const all = root === null ? [] : await chartIds(root);
  const chosen = ids.length > 0 ? ids : all;
  const charts = {};
  // A chart's token also digests links from other charts. Asked about named charts, read those and the charts linked to them
  // (the wait-graph index names them); asked about every chart, or without a usable index, read every chart once.
  const present = chosen.filter((id) => all.includes(id));
  const near = ids.length > 0 && root !== null ? await linkNeighborhood({ env, projectIds: present, chartIds: all }) : null;
  const scope = near === null ? null : all.filter((id) => near.has(id));
  const { observed, links } = root === null ? { observed: new Map(), links: new Map() } : await observeCharts(root, scope ?? all);
  for (const id of chosen) {
    const present = root !== null && isChartId(id) && await lstatOrNull(path.join(root, id, MANIFEST)) !== null;
    charts[id] = present && observed.has(id) ? chartToken(observed.get(id), links.get(id)) : null;
  }
  return { schema: 'lattice.charts_source_result.v1', charts, ...await waitAlertsField(env, scope === null ? null : new Set(scope)) };
}

/** Host pull port (dfd-wait-graph.md F7b): top-level wait_alerts only when a deadlock or broken wait exists. */
async function waitAlertsField(env, only = null) {
  const { wait_alerts: alerts, wait_alerts_unavailable: unavailable } = await hostWaitAlerts({ env, only });
  if (alerts === null) return unavailable === undefined ? {} : { wait_alerts_unavailable: unavailable };
  return alerts.deadlocks.length + alerts.broken_waits.length === 0 ? {} : { wait_alerts: alerts };
}

/** BellTeam's rule: 1-40 characters, already trimmed, no control characters. */
function validChartName(value) {
  return typeof value === 'string' && value === value.trim() && [...value].length >= 1 && [...value].length <= 40
    && !/\p{Cc}/u.test(value);
}

async function repoRoot(cwd) {
  try {
    return path.resolve((await runGit(['rev-parse', '--show-toplevel'], { cwd })).stdout.trim());
  } catch {
    throw refusal('REPO_UNRESOLVED', 'git_toplevel_unresolved');
  }
}

function projectIdOf(env, dir) {
  return env[PROJECT_ID_ENV] || path.basename(dir);
}

/**
 * K4 `chart set [--name <text>] [--created-by <id>] [--no-code-lane <lanes>]`, at least one; `created` = K5 made the chart in this run.
 * Without --name the patch has no `name` key, so the name stays as is (null stays null): the a102 sidecar migration.
 */
async function chartSet({ cwd, env, flags, created }) {
  if (!('name' in flags) && !('created-by' in flags) && !('no-code-lane' in flags)) {
    throw refusal('CHART_NAME_INVALID', 'chart_set_flag_missing', { field: '--name',
      rule: '--name, --created-by, --no-code-lane or any of them',
      next_action: 'lattice chart set --name <text> [--created-by <id>] [--no-code-lane <lane>[,<lane>...]]' });
  }
  // g3: the host marks the lanes whose tasks touch no code, once per chart; '' clears the list. Lattice names no lane itself.
  const lanes = 'no-code-lane' in flags
    ? (typeof flags['no-code-lane'] === 'string' ? flags['no-code-lane'].split(',').map((lane) => lane.trim()).filter(Boolean) : null)
    : undefined;
  if (lanes === null || (lanes ?? []).some((lane) => !isTodoIdentifier(lane))) {
    throw refusal('CHART_NAME_INVALID', 'chart_no_code_lane_invalid', { field: '--no-code-lane',
      rule: 'comma-separated lane ids (letters, digits, . _ -); empty clears the list',
      next_action: 'lattice chart set --no-code-lane <lane>[,<lane>...]' });
  }
  const name = 'name' in flags ? (typeof flags.name === 'string' ? flags.name.trim() : null) : undefined;
  if (name !== undefined && !validChartName(name)) {
    throw refusal('CHART_NAME_INVALID', 'chart_name_invalid', { field: '--name',
      rule: '1-40 characters after trimming, no control characters',
      next_action: 'lattice chart set --name <text>' });
  }
  const explicit = 'created-by' in flags ? (typeof flags['created-by'] === 'string' ? flags['created-by'].trim() : null)
    : undefined;
  if (explicit !== undefined && !validChartName(explicit)) {
    throw refusal('CHART_NAME_INVALID', 'chart_created_by_invalid', { field: '--created-by',
      rule: '1-40 characters after trimming, no control characters',
      next_action: 'lattice chart set --created-by <id>' });
  }
  const dir = await repoRoot(cwd);
  const createdBy = explicit ?? (created ? env[SEAT_ID_ENV] || null : undefined);
  const { meta, unchanged } = await writeTodoChartMeta({ repoRoot: dir,
    patch: { ...(name === undefined ? {} : { name }), ...(createdBy === undefined ? {} : { created_by: createdBy }),
      ...(lanes === undefined ? {} : { no_code_lanes: [...new Set(lanes)].sort() }) } });
  return { schema: 'lattice.chart_set_result.v1', project_id: projectIdOf(env, dir), name: meta.name,
    created_by: meta.created_by, created_at: meta.created_at, no_code_lanes: meta.no_code_lanes, unchanged };
}

const URL_PATTERN = /^(?:https:\/\/|ssh:\/\/|file:\/\/|git@)[^\s\p{Cc}]+$/u;

/** K7 bind: record `{url, branch, accepted_tip}`; a new url or branch drops the old baseline. */
async function chartRepoBind({ cwd, env, flags }) {
  const { url, branch } = flags;
  if (typeof url !== 'string' || !URL_PATTERN.test(url)) {
    throw refusal('CHART_REPO_INVALID', 'repo_url_invalid', { field: '--url',
      rule: 'https://, ssh://, file:// or git@ URL without spaces', next_action: 'lattice chart repo bind --url <url> --branch <branch>' });
  }
  const branchOk = typeof branch === 'string' && await runGit(['check-ref-format', '--branch', branch], { cwd })
    .then(() => true, () => false);
  if (!branchOk) {
    throw refusal('CHART_REPO_INVALID', 'repo_branch_invalid', { field: '--branch',
      rule: 'a valid git branch name', next_action: 'lattice chart repo bind --url <url> --branch <branch>' });
  }
  const dir = await repoRoot(cwd);
  const current = (await readTodoChartMeta({ repoRoot: dir })).repo;
  const same = current?.url === url && current?.branch === branch;
  const { meta, unchanged } = await writeTodoChartMeta({ repoRoot: dir,
    patch: { repo: { url, branch, accepted_tip: same ? current.accepted_tip ?? null : null } } });
  return { schema: 'lattice.chart_repo_result.v1', project_id: projectIdOf(env, dir), status: 'bound',
    repo: meta.repo, unchanged };
}

/** Run the bundled sensor in process; `{command, exit_code, code}` (`code` = its typed error code or null). */
async function runSensor(command, dir) {
  const { runSensorCli } = await import('./sensor-cli.mjs');
  let errorText = '';
  const sink = () => new Writable({ write(chunk, _encoding, done) { errorText += chunk; done(); } });
  const exitCode = await runSensorCli({ argv: [command, dir, '--json'], stdout: sink(), stderr: sink() });
  const code = errorText.split('\n').map((line) => { try { return JSON.parse(line).code; } catch { return null; } })
    .find((value) => typeof value === 'string') ?? null;
  return { command, exit_code: exitCode, code };
}

/**
 * K7 sync. Named protection: never reset, clean, force or repoint; tracked edits make it `dirty` and a HEAD that is
 * not the accepted baseline makes it `diverged` (nothing moves). Self-exits: a failed step is reported and the next
 * sync tries again; the one state that is not an edit, our own checkout interrupted after it wrote index and work tree
 * but before it moved HEAD (HEAD = baseline, index and work tree = FETCH_HEAD, a descendant), is finished.
 * HEAD moves only from the baseline. Only the first fetch is depth-1; later fetches keep the previous tip
 * an ancestor of the new one (gate 4's merged-sha check and the structure adapter's `rev-list baseline..HEAD` need that).
 */
async function chartRepoSync({ cwd, env }) {
  const dir = await repoRoot(cwd);
  const meta = await readTodoChartMeta({ repoRoot: dir });
  const result = (status, fields = {}) => ({ schema: 'lattice.chart_repo_result.v1', project_id: projectIdOf(env, dir),
    status, tip: null, accepted_tip: meta.repo?.accepted_tip ?? null, sensor: null, failure: null, ...fields });
  if (meta.repo === null || meta.repo === undefined) {
    return result('failed', { failure: { step: 'bind', message: 'no repository bound to this chart',
      next_action: 'lattice chart repo bind --url <url> --branch <branch>' } });
  }
  const { url, branch } = meta.repo;
  const git = async (step, args, options = {}) => {
    try { return (await runGit(args, { cwd: dir, ...options })).stdout.trim(); } catch (error) {
      throw Object.assign(new Error(String(error?.stderr || error?.message).trim().split('\n')[0]), { step });
    }
  };
  const optional = (args) => runGit(args, { cwd: dir }).then(({ stdout }) => stdout.trim() || null, () => null);
  try {
    const exclude = path.join(dir, '.git', 'info', 'exclude');
    const excluded = await readFile(exclude, 'utf8').catch(() => '');
    if (!excluded.split(/\r?\n/u).includes('.lattice/')) {
      await mkdir(path.dirname(exclude), { recursive: true });
      await appendFile(exclude, `${excluded === '' || excluded.endsWith('\n') ? '' : '\n'}.lattice/\n`);
    }
    // Charts moved before 0.101.0 kept the baseline in refs/remotes/origin/<branch>.
    let accepted = meta.repo.accepted_tip ?? await optional(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`]);
    if (await git('status', ['status', '--porcelain', '--untracked-files=no'])) {
      const interrupted = await optional(['rev-parse', '--verify', '--quiet', 'FETCH_HEAD^{commit}']);
      const holds = (args) => runGit(args, { cwd: dir }).then(() => true, () => false);
      if (interrupted === null || accepted === null || accepted !== await optional(['rev-parse', '--verify', '--quiet', 'HEAD'])
        || !await holds(['merge-base', '--is-ancestor', 'HEAD', interrupted])
        || !await holds(['diff', '--cached', '--quiet', interrupted]) || !await holds(['diff', '--quiet'])) return result('dirty');
      await git('checkout', ['checkout', '--quiet', '-B', branch, interrupted]);
      accepted = interrupted;
      await writeTodoChartMeta({ repoRoot: dir, patch: { repo: { url, branch, accepted_tip: interrupted } } });
    }
    // A lazily fetching (promisor) clone fetches each missing blob on every full object walk; never fetch lazily.
    for (const key of ['remote.origin.promisor', 'remote.origin.partialclonefilter', 'extensions.partialclone']) {
      await optional(['config', '--unset-all', key]);
    }
    const head = await optional(['rev-parse', '--verify', '--quiet', 'HEAD']);
    await sweepStaleTmpPacks(dir);
    await git('fetch', ['fetch', '--quiet', ...(head === null ? ['--depth=1'] : []), '--no-tags', url, branch],
      { timeout: FETCH_LIMIT_MS, killSignal: 'SIGTERM' });
    const tip = await git('fetch', ['rev-parse', 'FETCH_HEAD']);
    if (head !== null && head !== tip && head !== accepted) return result('diverged', { tip, accepted_tip: accepted });
    if (head !== tip) await git('checkout', ['checkout', '--quiet', '-B', branch, tip]);
    if (meta.repo.accepted_tip !== tip) {
      await writeTodoChartMeta({ repoRoot: dir, patch: { repo: { url, branch, accepted_tip: tip } } });
    }
    let sensor = await runSensor('sync', dir);
    if (sensor.code === 'LATTICE_SENSOR_NOT_INITIALIZED') sensor = await runSensor('init', dir);
    if (sensor.exit_code !== 0) {
      return result('failed', { tip, accepted_tip: tip, sensor,
        failure: { step: 'sensor', message: sensor.code ?? 'sensor failed' } });
    }
    return result(head === tip ? 'current' : 'synced', { tip, accepted_tip: tip, sensor });
  } catch (error) {
    return result('failed', { failure: { step: error?.step ?? 'sync', message: String(error?.message ?? error) } });
  }
}

function usage(stderr, args) {
  stderr.write(`${JSON.stringify({ schema: 'lattice.cli_error.v2', code: 'USAGE', message: `usage: lattice ${args}`,
    detail: { next_action: 'lattice chart --help' } })}\n`);
  return 2;
}

function failure(stderr, error) {
  stderr.write(`${JSON.stringify({ schema: 'lattice.cli_error.v2', code: error?.code ?? 'INTERNAL_FAILURE',
    message: error?.message ?? String(error), detail: error?.detail ?? null })}\n`);
  return 1;
}

/** `lattice charts list|source` (root-level, never addressed) and `lattice chart set|repo bind|repo sync`. */
export async function runChartCli({ argv, cwd, env, stdout, stderr, created = false }) {
  const words = argv.filter((word) => word !== '--json');
  const [group, command, sub] = words;
  try {
    let result;
    if (group === 'charts' && command === 'list' && words.length === 2) {
      result = await listCharts(env);
    } else if (group === 'charts' && command === 'source') {
      const ids = [];
      for (let index = 2; index < words.length; index += 2) {
        if (words[index] !== '--project' || words[index + 1] === undefined) return usage(stderr, 'charts source [--project <id>]... [--json]');
        ids.push(words[index + 1]);
      }
      result = await chartSources(env, ids);
    } else if (group === 'chart' && command === 'set') {
      const { flags, rest } = parseFlagMap(words.slice(2));
      if (rest.length > 0 || Object.keys(flags).some((key) => !['name', 'created-by', 'no-code-lane'].includes(key))) {
        return usage(stderr, 'chart set [--name <text>] [--created-by <id>] [--no-code-lane <lane>[,<lane>...]] [--json]');
      }
      result = await chartSet({ cwd, env, flags, created });
    } else if (group === 'chart' && command === 'repo' && sub === 'bind') {
      const { flags, rest } = parseFlagMap(words.slice(3));
      if (rest.length > 0 || Object.keys(flags).some((key) => !['url', 'branch'].includes(key))) {
        return usage(stderr, 'chart repo bind --url <url> --branch <branch> [--json]');
      }
      result = await chartRepoBind({ cwd, env, flags });
    } else if (group === 'chart' && command === 'repo' && sub === 'sync' && words.length === 3) {
      result = await chartRepoSync({ cwd, env });
    } else {
      return usage(stderr, `${group} --help`);
    }
    stdout.write(`${JSON.stringify(result)}\n`);
    return 0;
  } catch (error) {
    return failure(stderr, error);
  }
}
