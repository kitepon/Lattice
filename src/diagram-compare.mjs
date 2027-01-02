// `diagrams compare`: drawn connections against one checkout (docs/architecture/dfd-diagrams-compare.md). Code graph role.
// Only a fact that is certain in its direction becomes a finding; everything else is counted under `unjudged`.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

import packageJson from '../package.json' with { type: 'json' };
import { globRegExp, readCsharpProjects } from './csharp-projects.mjs';
import { resolveGitExecutable } from './git-process.mjs';
import { excludeSensorIndex, executeSensorCommand } from './sensor-cli.mjs';
import { resolveAnchors, parseAnchor, runSensorJson } from './sensor-resolve.mjs';

export class DiagramCompareError extends Error {
  constructor(code, message, detail = {}) {
    super(message);
    this.name = 'DiagramCompareError';
    this.code = code;
    this.detail = detail;
  }
}

const KINDS = new Set(['calls', 'injected', 'wire', 'reads', 'writes', 'unclassified']);
const SCRIPT = new Set(['javascript', 'jsx', 'typescript', 'tsx']);
const NOT_CODE = new Set(['yaml', 'xml', 'properties', 'unknown']);
const TYPE_KINDS = new Set(['class', 'struct', 'interface', 'enum', 'record', 'protocol']);
// Swift generic parameter lists: a name used as a type parameter anywhere is never a certain use of a type.
const SWIFT_GENERICS = /\b(?:func|struct|class|enum|actor|typealias|init|subscript)\b[^({=\n]*<([^>]*)>|\bassociatedtype\s+(\w+)/gu;
const MEMBER_KINDS = new Set(['method', 'property', 'field', 'function']);
const SCRIPT_LIBRARIES = /^(?:(?:node:)?(?:child_process|cluster|worker_threads|net|http|https|http2|tls|dgram)|ws|undici|ssh2|@modelcontextprotocol\/.*)$/u;
// Imports of a listed library that can open nothing (dfd-diagrams-compare.md).
const INERT_MODULES = /^@modelcontextprotocol\/sdk\/(?:types(?:\.js)?|validation(?:\.js|\/.*)?)$/u;
const INERT_NAMES = new Map([
  ['net', new Set(['isIP', 'isIPv4', 'isIPv6'])],
  ['tls', new Set(['rootCertificates', 'getCACertificates'])],
]);
const inertImport = ({ spec, names }) => {
  if (INERT_MODULES.test(spec)) return true;
  const allowed = INERT_NAMES.get(spec.replace(/^node:/u, ''));
  return allowed !== undefined && names?.length > 0 && names.every((name) => allowed.has(name));
};
const SCRIPT_GLOBALS = new Set(['fetch', 'WebSocket', 'EventSource', 'Worker']);
const VALUE_KINDS = new Set(['function', 'class', 'variable', 'constant', 'enum']);
const PYTHON_LIBRARIES = ['subprocess', 'socket', 'multiprocessing', 'http.client', 'http.server', 'urllib.request', 'requests', 'aiohttp', 'websockets'];
const CONNECTION_TYPES = {
  csharp: /^(?:Process|HttpClient|ClientWebSocket|Socket|TcpClient|TcpListener|UdpClient|NamedPipe\w*Stream|HttpListener|WebView2)$/u,
  swift: /^(?:URLSession|Process|NWConnection|NWListener|WKWebView)$/u,
};

function validateModel(model) {
  const fail = (pointer, message) => {
    throw new DiagramCompareError('DIAGRAM_MODEL_INVALID', `${message} at ${pointer || '/'}`, { pointer });
  };
  const object = (value, pointer) => { if (value === null || typeof value !== 'object' || Array.isArray(value)) fail(pointer, 'expected an object'); };
  const list = (value, pointer) => { if (value === undefined) return []; if (!Array.isArray(value)) fail(pointer, 'expected a list'); return value; };
  const texts = (value, pointer) => list(value, pointer).map((item, i) => {
    if (typeof item !== 'string') fail(`${pointer}/${i}`, 'expected a text');
    return item;
  });
  object(model, '');
  if (model.schema !== 'diagrams.model.v1') fail('/schema', 'unknown schema');
  const ids = new Map();
  const declare = (value, pointer) => {
    if (ids.has(value.id)) fail(pointer, `id "${value.id}" used twice`);
    ids.set(value.id, value);
  };
  if (!Array.isArray(model.modules)) fail('/modules', 'expected a list');
  const modules = model.modules.map((module, m) => {
    const at = `/modules/${m}`;
    object(module, at);
    if (typeof module.id !== 'string' || module.id === '') fail(`${at}/id`, 'expected an id');
    declare({ id: module.id, type: 'module' }, `${at}/id`);
    const out = { id: module.id, external: module.external === true, source: texts(module.source, `${at}/source`), parts: [], ports: [] };
    for (const [field, type] of [['parts', 'part'], ['ports', 'port'], ['stores', 'store']]) {
      list(module[field], `${at}/${field}`).forEach((item, i) => {
        const where = `${at}/${field}/${i}`;
        object(item, where);
        // Ids of parts, ports and stores are the full ones, as `from` and `to` use them.
        if (typeof item.id !== 'string' || !item.id.startsWith(`${module.id}.`)) fail(`${where}/id`, `expected an id beginning with "${module.id}."`);
        const entry = { id: item.id, type, module: module.id,
          source: texts(item.source, `${where}/source`), entry: texts(item.entry, `${where}/entry`) };
        declare(entry, `${where}/id`);
        if (type === 'part') out.parts.push(entry);
        if (type === 'port') out.ports.push(entry);
      });
    }
    return out;
  });
  const connections = list(model.connections, '/connections').map((c, i) => {
    const at = `/connections/${i}`;
    object(c, at);
    if (!KINDS.has(c.kind)) fail(`${at}/kind`, 'unknown kind');
    for (const end of ['from', 'to']) if (!ids.has(c[end])) fail(`${at}/${end}`, `unknown ${end}`);
    return { from: c.from, to: c.to, kind: c.kind, caller: texts(c.caller, `${at}/caller`), callee: texts(c.callee, `${at}/callee`) };
  });
  const machines = list(model.machines, '/machines').map((machine, i) => {
    object(machine, `/machines/${i}`);
    if (typeof machine.id !== 'string' || typeof machine.file !== 'string') fail(`/machines/${i}`, 'expected id and file');
    return machine;
  });
  return { tests: texts(model.tests, '/tests'), modules, connections, machines, ids };
}

async function git(root, args) {
  try {
    const { stdout } = await promisify(execFile)(resolveGitExecutable(), args, { cwd: root, windowsHide: true, maxBuffer: 256 * 1024 * 1024 });
    return stdout.split('\0').filter(Boolean);
  } catch (error) {
    // git grep exits 1 when nothing matches.
    if (args[0] === 'grep' && error?.code === 1) return [];
    throw new DiagramCompareError('DIAGRAM_COMPARE_INDEX_FAILED', `git ${args[0]} failed in ${root}`, { cause: error.message });
  }
}

/** Builds the sensor index of the checkout or brings it forward, then reads the facts of every file. */
async function indexFacts(root, scripts) {
  const had = existsSync(path.join(root, '.lattice/sensor', 'sensor.db'));
  try {
    await excludeSensorIndex(root);
    const result = await executeSensorCommand(had ? 'sync' : 'init', root);
    if (result.code !== 0 || result.signal) throw new Error(result.stderr || `sensor exited ${result.code ?? result.signal}`);
    const { files } = await runSensorJson({ command: 'file-facts', root, request: { unindexed: scripts } });
    return { index: had ? 'synced' : 'built', files };
  } catch (error) {
    const cause = error?.detail?.stderr || error.message;
    throw new DiagramCompareError('DIAGRAM_COMPARE_INDEX_FAILED', `sensor could not build or read the index: ${cause}`, { cause });
  }
}

/** Does one `entry` of a port (`path#symbol`, a file, or `directory/`) cover this file? */
function entryCovers(entry, file) {
  const at = entry.indexOf('#');
  if (at >= 0) return file === entry.slice(0, at);
  const base = entry.replace(/\/+$/u, '');
  return file === base || file.startsWith(`${base}/`);
}

function scriptTarget(from, spec, tracked) {
  const base = path.posix.join(path.posix.dirname(from), spec.replace(/[?#].*$/u, ''));
  if (tracked.has(base)) return base;
  // Extensionless and `.js`-written-for-`.ts` imports: certain only when exactly one file answers.
  const found = scriptCandidates(base).filter((name) => tracked.has(name));
  return found.length === 1 ? found[0] : null;
}

/** The files an import text without its extension may stand for. */
function scriptCandidates(base) {
  const stem = base.replace(/\.[cm]?jsx?$/u, '');
  const candidates = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.json', '/index.ts', '/index.tsx', '/index.js', '/index.mjs']
    .map((suffix) => base + suffix);
  if (stem !== base) candidates.push(`${stem}.ts`, `${stem}.tsx`);
  return candidates;
}

/** The files one Python import names: relative to its package (`dots > 0`), or outside contiguous enclosing `__init__.py` dirs (nearest first, up to `.`). */
function pythonTargets(from, { spec, names = [] }, tracked) {
  if (spec === null) return { targets: [], enclosed: false };
  const dots = spec.match(/^\.*/u)[0].length;
  const words = spec.slice(dots).split('.').filter(Boolean);
  const bases = [];
  if (dots > 0) {
    bases.push(path.posix.join(path.posix.dirname(from), ...Array(dots - 1).fill('..')));
  } else {
    let dir = path.posix.dirname(from);
    while (tracked.has(path.posix.join(dir, '__init__.py'))) {
      if (dir === '.') break;
      dir = path.posix.dirname(dir);
    }
    if (!tracked.has(path.posix.join(dir, '__init__.py'))) {
      for (; ; dir = path.posix.dirname(dir)) {
        bases.push(dir);
        if (dir === '.') break;
      }
    }
  }
  for (const base of bases) {
    const module = path.posix.join(base, ...words);
    const file = (stem) => [`${stem}.py`, path.posix.join(stem, '__init__.py')].find((name) => tracked.has(name));
    const submodules = names.map((name) => file(path.posix.join(module, name)));
    const found = submodules.filter(Boolean);
    // A name that is not a submodule comes from the module itself.
    if (names.length === 0 || submodules.some((name) => !name)) {
      const own = words.length > 0 || dots > 0 ? file(module) : undefined;
      if (own) found.push(own);
    }
    if (found.length > 0) return { targets: [...new Set(found)], enclosed: false };
  }
  return { targets: [], enclosed: dots === 0 && bases.length === 0 };
}

// Comments and trailing commas out, strings untouched: enough to read a tsconfig.
const parseJsonc = (text) => JSON.parse(text.replace(/^\uFEFF/u, '')
  .replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//gu, (_, string) => string ?? '')
  .replace(/("(?:\\.|[^"\\])*")|,(?=\s*[\]}])/gu, (_, string) => string ?? ''));

/**
 * Whether a JavaScript module name may lead into the repository by another name: `#imports`, a `paths` pattern of a tracked
 * tsconfig*.json or jsconfig*.json, a tracked file named from the `baseUrl` of one, or the name of a tracked package.json.
 */
async function aliasMatcher(root, tracked) {
  const names = [];
  const patterns = [];
  const bases = [];
  const files = new Set(tracked);
  for (const file of tracked.filter((name) => /(?:^|\/)(?:package\.json|(?:tsconfig|jsconfig)[^/]*\.json)$/u.test(name))) {
    let value;
    try { value = parseJsonc(await readFile(path.join(root, file), 'utf8')); } catch { continue; }
    if (file.endsWith('package.json')) { if (typeof value?.name === 'string') names.push(value.name); continue; }
    patterns.push(...Object.keys(value?.compilerOptions?.paths ?? {}).map((key) => globRegExp(key.replaceAll('*', '**'))));
    const baseUrl = value?.compilerOptions?.baseUrl;
    if (typeof baseUrl === 'string') bases.push(path.posix.join(path.posix.dirname(file), baseUrl));
  }
  const fromBase = (spec) => bases.some((base) => {
    const target = path.posix.join(base, spec);
    return files.has(target) || scriptCandidates(target).some((name) => files.has(name));
  });
  // In a `paths` pattern `*` also crosses `/`.
  return (spec) => spec.startsWith('#') || names.some((name) => spec === name || spec.startsWith(`${name}/`))
    || patterns.some((pattern) => pattern.test(spec)) || fromBase(spec);
}

// --- which program files load a state machine (dfd-diagrams-compare.md, "Loading a machine") -------------------------
const PROGRAM = /\.(?:[cm]?[jt]s|[jt]sx|py|sh|bash|ps1|cs|swift|c|h|cc|cpp|cxx|hh|hpp|hxx|m|mm|java|kt|kts|go|rs|rb|php|dart|scala|sc|lua)$/u;
const HASH_COMMENT = /^\s*#/u;
const LUA_COMMENT = /^\s*--/u;
const SLASH_COMMENT = /^\s*(?:\/\/|\*(?:\s|\/|$)|\/\*(?!.*\*\/\s*\S))/u;
const QUOTED_LANG = /\.(?:c|h|cc|cpp|cxx|hh|hpp|hxx|m|mm|java|kt|kts|go|rs|rb|php|dart|scala|sc|lua)$/u;
const MACHINE_TEXT = /(['"`])((?:(?!\1)[^\\\n])*\.machine\.json)\1/gu;
// A name with a variable or a joined piece in front of `.machine.json`, in Python, shell and PowerShell.
const BUILT_NAME = /(?:\{[^{}\n]*\}|\$\{?\w+\}?|%s|\+\s*['"])([\w.-]*\.machine\.json)/gu;
const escaped = (text) => text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
const commentFor = (file) => {
  if (/\.(?:py|sh|bash|ps1|rb)$/u.test(file)) return (line) => HASH_COMMENT.test(line);
  if (file.endsWith('.lua')) return (line) => LUA_COMMENT.test(line);
  if (file.endsWith('.php')) return (line) => SLASH_COMMENT.test(line) || HASH_COMMENT.test(line);
  return (line) => SLASH_COMMENT.test(line);
};

/** Takes out of `pending` each machine that this file loads; marks those it may load by a path the text does not show. */
function readMachineLoads(file, source, pending, module, isAlias) {
  const hash = /\.(?:py|sh|bash|ps1)$/u.test(file);
  const isComment = commentFor(file);
  const text = source.split('\n').filter((line) => !isComment(line)).join('\n');
  const own = [...pending].filter(([, entry]) => module !== undefined && entry.unit?.module === module);
  const doubt = (entry, reason) => { entry.doubt ??= { reason, file }; };

  if (hash) {
    for (const [machine, entry] of own) {
      // The full repository path alone is a packing list, not a load.
      if (text.replaceAll(machine.file, '').split(/[^\w.-]+/u).includes(entry.name)) pending.delete(machine);
    }
    // A search by pattern lists files to pack; it does not load one.
    for (const [, tail] of text.replace(/\br?glob\([^\n]*/gu, '').matchAll(BUILT_NAME)) {
      for (const [machine, entry] of own) if (pending.has(machine) && entry.name.endsWith(tail)) doubt(entry, 'computed_import');
    }
    return;
  }
  if (/\.(?:cs|swift)$/u.test(file)) {
    for (const [machine, entry] of own) {
      if (new RegExp(`["/]${escaped(entry.name)}"|\\bLoad\\(\\s*"${escaped(entry.stem)}"`, 'u').test(text)) pending.delete(machine);
    }
    return;
  }
  if (QUOTED_LANG.test(file)) {
    for (const [machine, entry] of own) {
      if (new RegExp(`["'\`/\\\\]${escaped(entry.name)}["'\`]`, 'u').test(text)) pending.delete(machine);
    }
    return;
  }
  for (const match of text.matchAll(MACHINE_TEXT)) {
    const [, quote, spec] = match;
    const before = text.slice(Math.max(0, match.index - 160), match.index);
    const built = quote === '`' && spec.includes('${');
    const added = /\+\s*$/u.test(before);
    const relative = /^\.\.?\//u.test(spec);
    if (relative && !built && !added) {
      const target = path.posix.join(path.posix.dirname(file), spec);
      for (const machine of pending.keys()) if (machine.file === target) pending.delete(machine);
      continue;
    }
    const joined = /\b(?:join|resolve|URL)\([^;\n]*$/u.test(before);
    const reason = built || added || joined ? 'computed_import' : isAlias(spec) ? 'aliased_import' : null;
    if (reason === null) continue;
    // What follows the last variable is all the text says of the name.
    const tail = built ? spec.slice(spec.lastIndexOf('}') + 1) : spec;
    const name = tail.slice(tail.lastIndexOf('/') + 1);
    const whole = tail.includes('/') || (!built && !added);
    // A written directory in front of the variable reaches the machines under it, whoever owns them.
    const under = built && relative ? path.posix.join(path.posix.dirname(file), spec.slice(0, spec.lastIndexOf('/', spec.indexOf('${')) + 1)) : null;
    const reached = under === null ? own : [...pending].filter(([machine]) => machine.file.startsWith(under));
    for (const [machine, entry] of reached) if (whole ? entry.name === name : entry.name.endsWith(name)) doubt(entry, reason);
  }
}

/**
 * `compareDiagrams({modelPath, checkout})` → `lattice.diagrams_compare_result.v1`. Throws DiagramCompareError with
 * `DIAGRAM_MODEL_INVALID` or `DIAGRAM_COMPARE_INDEX_FAILED`.
 */
export async function compareDiagrams({ modelPath, checkout }) {
  let raw;
  try { raw = JSON.parse(await readFile(modelPath, 'utf8')); } catch (error) {
    throw new DiagramCompareError('DIAGRAM_MODEL_INVALID', `cannot read the model: ${error.message}`, { pointer: '' });
  }
  const model = validateModel(raw);
  const root = path.resolve(checkout);
  const testPatterns = model.tests.map(globRegExp);
  const isTest = (file) => testPatterns.some((re) => re.test(file));
  const everyTracked = (await git(root, ['ls-files', '-z'])).filter((file) => existsSync(path.join(root, file)));
  const trackedList = everyTracked.filter((file) => !isTest(file));
  const tracked = new Set(trackedList);
  const { index, files: indexed } = await indexFacts(root, trackedList.filter((file) => /\.(?:[cm]?[jt]s|[jt]sx|py)$/u.test(file)));
  const facts = new Map(indexed.filter((f) => tracked.has(f.path)).map((f) => [f.path, f]));
  const projects = await readCsharpProjects({ root, tracked: trackedList, isTest });

  const findings = new Map();
  const unjudged = new Map();
  const found = (code, key, fields) => {
    const id = JSON.stringify([code, ...key]);
    if (!findings.has(id)) {
      findings.set(id, { code, key, module: '', connection: '', path: '', symbol: '', line: 0, detail: '', write: '', ...fields });
    }
  };
  const skip = (reason, module, example) => {
    const id = `${reason}\0${module}`;
    const entry = unjudged.get(id) ?? { reason, module, examples: new Set() };
    entry.examples.add(example);
    unjudged.set(id, entry);
  };

  // --- ownership -----------------------------------------------------------------------------------------------------
  const owned = (sources, file) => sources.reduce((best, source) => {
    const base = source.replace(/\/+$/u, '');
    return (file === base || file.startsWith(`${base}/`)) && base.length > best ? base.length : best;
  }, -1);
  const unitCache = new Map();
  const unitOf = (file) => {
    if (unitCache.has(file)) return unitCache.get(file);
    const scored = model.modules.map((module) => [owned(module.source, file), module]).filter(([length]) => length >= 0);
    const longest = Math.max(...scored.map(([length]) => length));
    const best = scored.filter(([length]) => length === longest);
    let unit = null;
    if (best.length > 1) unit = { tie: true };
    else if (best.length === 1) {
      const module = best[0][1];
      const part = module.parts.map((p) => [owned(p.source, file), p]).filter(([length]) => length >= 0).sort((a, b) => b[0] - a[0])[0]?.[1];
      unit = { module: module.id, id: part?.id ?? module.id };
    }
    unitCache.set(file, unit);
    return unit;
  };
  const known = (file) => { const unit = unitOf(file); return unit && !unit.tie ? unit : null; };
  const inside = (file, id) => { const unit = known(file); return unit !== null && (unit.id === id || unit.module === id); };

  // --- anchors -------------------------------------------------------------------------------------------------------
  const anchors = [];
  const portEntries = model.modules.flatMap((module) => module.ports.map((port) => ({ module, port })));
  for (const { module, port } of portEntries) {
    for (const text of port.entry) anchors.push({ text, owner: module.id, subject: port.id, connection: '', what: `entry of port ${port.id}` });
  }
  const moduleOf = (id) => model.ids.get(id).module ?? id;
  const externalModules = new Set(model.modules.filter((m) => m.external).map((m) => m.id));
  for (const c of model.connections) {
    const connection = `${c.from} -> ${c.to}`;
    for (const [end, target] of [['caller', c.from], ['callee', c.to]]) {
      const owner = moduleOf(target);
      // A caller or callee is a function, or a file for code outside any function; never a directory.
      // The connection stands in the diagram of its source; the file it names belongs to the end.
      const base = { fileOnly: true, owner, drawnIn: moduleOf(c.from), subject: connection, connection, what: `${end} of ${c.kind} ${connection}` };
      for (const text of c[end]) anchors.push({ ...base, text });
      const needed = (c.kind === 'injected' || c.kind === 'wire') && c[end].length === 0
        && !externalModules.has(owner) && model.ids.get(target).type !== 'store';
      if (needed) anchors.push({ ...base, text: '' });
    }
  }
  const symbols = anchors.map((a) => ({ a, anchor: parseAnchor(a.text) })).filter((x) => x.anchor !== null);
  const resolution = symbols.length === 0 ? { resolved: [], unresolved: [] }
    : await resolveAnchors({ root, anchors: symbols.map((x) => x.anchor) });
  const key = (a) => `${a.path}#${a.symbol}`;
  const misses = new Map(resolution.unresolved.map((u) => [key(u), u]));
  for (const a of anchors) {
    const anchor = parseAnchor(a.text);
    const file = anchor?.path ?? a.text.replace(/\/+$/u, '');
    const isDirectory = anchor === null && file !== '' && trackedList.some((name) => name.startsWith(`${file}/`));
    const miss = anchor ? misses.get(key(anchor)) : null;
    const absent = a.text === '' || (a.text.includes('#') && anchor === null) || Boolean(miss) || (!tracked.has(file) && !isDirectory)
      || Boolean(a.fileOnly && anchor === null && (isDirectory || a.text.endsWith('/')));
    const fields = { module: a.owner, connection: a.connection, path: anchor?.path ?? file, symbol: anchor?.symbol ?? '' };
    // A file `tests` leaves out is there, so the text must not say it is missing.
    if (absent && !tracked.has(file) && !isDirectory && everyTracked.some((name) => isTest(name) && (name === file || name.startsWith(`${file}/`)))) {
      found('anchor_not_found', [a.subject, a.text], { ...fields,
        detail: `the ${a.what} names "${a.text}", a test file, which is not compared`,
        write: `In the diagram of module ${a.drawnIn ?? a.owner}, replace the ${a.what} with a path#symbol or file of ${a.owner} that is not a test file.` });
      continue;
    }
    if (absent) {
      const near = [...(miss?.nearest ?? []), ...(miss?.elsewhere ?? [])].slice(0, 5).map((n) => `${n.path ?? anchor.path}#${n.qualified ?? n.symbol}`);
      found('anchor_not_found', [a.subject, a.text], { ...fields,
        detail: a.text === '' ? `the ${a.what} is empty` : `the ${a.what} names "${a.text}", which does not exist${near.length ? `; nearest: ${near.join(', ')}` : ''}`,
        write: `In the diagram of module ${a.drawnIn ?? a.owner}, ${a.text === '' ? 'write' : 'replace'} the ${a.what} with an existing path#symbol or file of ${a.owner}${near.length ? `, for example "${near[0]}"` : ''}.` });
      continue;
    }
    if (externalModules.has(a.owner)) continue;
    const inFiles = isDirectory ? trackedList.filter((name) => name.startsWith(`${file}/`)) : [file];
    if (inFiles.some((name) => unitOf(name)?.tie)) { skip('owner_ambiguous', a.owner, a.text); continue; }
    const wrong = inFiles.find((name) => known(name)?.module !== a.owner);
    if (wrong !== undefined) {
      const actual = known(wrong)?.module;
      found('anchor_wrong_owner', [a.subject, a.text], { ...fields,
        detail: `the ${a.what} names "${a.text}", but ${wrong} belongs to ${actual ?? 'no module'}`,
        write: `Remove "${a.text}" from the ${a.what} and name a path#symbol in a file of module ${a.owner}, or move ${wrong} into the source of ${a.owner}.` });
    }
  }

  // --- uses ----------------------------------------------------------------------------------------------------------
  const uses = [];
  const use = (from, to, line, covers = [to], project = null) => uses.push({ from, to, line, covers, project });
  // Files holding an import that cannot be followed: nothing they might use is certainly unused.
  const blind = new Map();
  const unfollowed = (file, reason, module, where) => { blind.set(file, reason); skip(reason, module, where); };
  const isAlias = await aliasMatcher(root, everyTracked);
  for (const [file, fact] of facts) {
    const unit = unitOf(file);
    if (unit === null) { if (!NOT_CODE.has(fact.language)) skip('no_owner', '', file); continue; }
    if (unit.tie) { skip('owner_ambiguous', '', file); continue; }
    if (fact.parse_error) skip('parse_error', unit.module, file);
    if (SCRIPT.has(fact.language)) {
      for (const item of fact.imports) {
        const where = `${file}:${item.line}`;
        if (item.spec === null) skip('computed_import', unit.module, where);
        else if (item.spec.startsWith('/') || /^file:/u.test(item.spec)) unfollowed(file, 'absolute_path', unit.module, where);
        else if (/^\.\.?(?:\/|$)/u.test(item.spec)) {
          const to = scriptTarget(file, item.spec, tracked);
          if (to) use(file, to, item.line); else if (!everyTracked.includes(path.posix.join(path.posix.dirname(file), item.spec))) unfollowed(file, 'path_not_found', unit.module, where);
        } else if (isAlias(item.spec)) unfollowed(file, 'aliased_import', unit.module, where);
      }
    } else if (fact.language === 'python') {
      for (const item of fact.imports) {
        const { targets, enclosed } = pythonTargets(file, item, tracked);
        for (const to of targets) if (to !== file) use(file, to, item.line);
        if (enclosed) unfollowed(file, 'absence_uncertain', unit.module, `${file}:${item.line}`);
        else if (targets.length === 0 && item.spec?.startsWith('.')) unfollowed(file, 'path_not_found', unit.module, `${file}:${item.line}`);
      }
      if (/\bimportlib\b|\bsys\.path\b|\b__import__\b/u.test(await readFile(path.join(root, file), 'utf8'))) {
        unfollowed(file, 'python_dynamic_import', unit.module, file);
      }
    } else if (fact.language !== 'csharp' && fact.language !== 'swift' && !NOT_CODE.has(fact.language)) skip('unsupported_language', unit.module, file);
  }

  for (const project of projects) {
    const unit = known(project.file);
    if (project.unevaluated) { skip('project_not_evaluated', unit?.module ?? '', project.file); continue; }
    for (const reference of project.references) {
      const target = projects.find((p) => p.file === reference.path);
      if (target) use(project.file, target.file, reference.line, [target.file, ...target.direct], project);
      else if (!tracked.has(reference.path)) skip('path_not_found', unit?.module ?? '', `${project.file}:${reference.line}`);
    }
    for (const link of project.links) use(project.file, link.path, link.line, [link.path], project);
  }

  const isNested = (file, decl) => {
    const parent = decl.qualified.split(/::|\./u).at(-2);
    return facts.get(file).decls.some((d) => d !== decl && TYPE_KINDS.has(d.kind) && d.name === parent);
  };
  // Swift has no project files to read: every Swift file of the repository counts as one app, which only makes a name less unique.
  const swift = new Set([...facts].filter(([, fact]) => fact.language === 'swift').map(([file]) => file));
  const generics = new Set();
  for (const file of swift) {
    for (const match of (await readFile(path.join(root, file), 'utf8')).matchAll(SWIFT_GENERICS)) {
      for (const parameter of (match[1] ?? match[2]).split(',')) generics.add(parameter.split(':')[0].trim().split(/\s+/u).at(-1));
    }
  }
  const compilations = [...projects, ...(swift.size > 0 ? [{ direct: swift, compiled: swift, swift: true }] : [])];
  for (const project of compilations) {
    if (project.unevaluated) continue;
    const types = new Map();
    const members = new Set();
    for (const file of project.compiled) {
      for (const decl of facts.get(file)?.decls ?? []) {
        if (TYPE_KINDS.has(decl.kind)) types.set(decl.name, (types.get(decl.name) ?? new Set()).add(decl.qualified));
        else if (MEMBER_KINDS.has(decl.kind)) members.add(decl.name);
      }
    }
    for (const file of project.direct) {
      for (const edge of facts.get(file)?.edges ?? []) {
        if (edge.kind === 'imports' || !TYPE_KINDS.has(edge.target_kind) || !project.direct.has(edge.path)) continue;
        if (types.get(edge.name)?.size !== 1 || members.has(edge.name) || (project.swift && generics.has(edge.name))) continue;
        const decl = facts.get(edge.path)?.decls.find((d) => TYPE_KINDS.has(d.kind) && d.name === edge.name);
        if (decl && !isNested(edge.path, decl)) use(file, edge.path, edge.line);
      }
    }
  }

  // --- connection_not_drawn ------------------------------------------------------------------------------------------
  const calls = model.connections.filter((c) => c.kind === 'calls');
  for (const u of uses) {
    const source = known(u.from);
    const target = known(u.to);
    if (!source || !target || source.id === target.id) continue;
    if (source.module === target.module && (source.id === source.module || target.id === target.module)) continue;
    // A project file in no part says that its module uses the target, not which part: any part's calls draws it.
    const anyPart = u.project !== null && u.project !== undefined && source.id === source.module;
    const drawn = calls.some((c) => {
      if (c.from !== source.id && c.from !== source.module && !(anyPart && moduleOf(c.from) === source.module)) return false;
      if (source.module === target.module) return c.to === target.id;
      const to = model.ids.get(c.to);
      if (to.type !== 'port' || to.module !== target.module) return false;
      // A port without an entry draws no use: the pair stays reported until its owner writes the entry.
      return to.entry.some((entry) => u.covers.some((file) => entryCovers(entry, file)));
    });
    if (drawn) continue;
    const ports = model.modules.find((m) => m.id === target.module).ports;
    const covering = ports.find((port) => port.entry.some((entry) => u.covers.some((file) => entryCovers(entry, file))));
    const to = source.module === target.module ? target.id : covering?.id;
    const has = ports.length > 0 ? `its ports are ${ports.map((port) => port.id).join(', ')}` : 'it has no port';
    found('connection_not_drawn', [source.id, target.id, u.to], {
      module: source.module, path: u.from, line: u.line, connection: `${source.id} -> ${to ?? target.id}`,
      detail: `${u.from} uses ${u.to} of ${target.id}, and no calls connection from ${source.id} covers it`,
      write: to ? `In the diagram of module ${source.module} add a calls connection from ${source.id} to ${to}, or stop using ${u.to}.`
        : `The owner of module ${target.module} adds an entry for ${u.to} to a port (${has}); then the owner of module ${source.module} adds a calls connection from ${source.id} to that port. Or stop using ${u.to}.`,
    });
  }

  // --- connection_not_in_code ----------------------------------------------------------------------------------------
  const words = new Map();
  const wordsOf = async (file) => {
    if (!words.has(file)) words.set(file, new Set((await readFile(path.join(root, file), 'utf8')).match(/\w+/gu) ?? []));
    return words.get(file);
  };
  const codeFiles = [...facts.keys()];
  const doubt = async (from, targets) => {
    for (const file of from) {
      const fact = facts.get(file);
      if (fact.parse_error) return ['parse_error', file];
      if (blind.has(file)) return [blind.get(file), file];
      if (fact.language !== 'csharp' && fact.language !== 'swift') {
        if (!SCRIPT.has(fact.language) && fact.language !== 'python' && !NOT_CODE.has(fact.language)) return ['unsupported_language', file];
        continue;
      }
      const compiling = compilations.filter((p) => p.direct.has(file));
      if (compiling.length === 0) return ['no_project', file];
      const broken = compiling.find((p) => p.unevaluated);
      if (broken) return ['project_not_evaluated', broken.file];
      const written = await wordsOf(file);
      for (const target of targets) {
        // Also a file of a referenced project.
        if (!compiling.some((p) => p.compiled.has(target))) continue;
        if (fact.edges.some((edge) => edge.path === target) || facts.get(target)?.decls.some((d) => d.kind !== 'namespace' && written.has(d.name))) {
          return ['absence_uncertain', `${file} -> ${target}`];
        }
      }
    }
    return null;
  };
  for (const c of calls) {
    const to = model.ids.get(c.to);
    const module = moduleOf(c.from);
    const connection = `${c.from} -> ${c.to}`;
    if (externalModules.has(module)) continue;
    if (to.type === 'port' && to.entry.length === 0) { skip('port_without_entry', module, connection); continue; }
    const targets = trackedList.filter((file) => (to.type === 'port' ? to.entry.some((entry) => entryCovers(entry, file)) : inside(file, c.to)));
    // Nothing to look for: the broken entry is already a finding.
    if (targets.length === 0) continue;
    const covered = new Set(targets);
    if (uses.some((u) => inside(u.from, c.from) && u.covers.some((file) => covered.has(file)))) continue;
    const from = codeFiles.filter((file) => inside(file, c.from));
    // From a part: a project compiling its files references or links the target, without saying which part uses it.
    const project = model.ids.get(c.from).type === 'part' ? uses.find((u) => u.project !== null
      && from.some((file) => u.project.direct.has(file)) && u.covers.some((file) => covered.has(file))) : undefined;
    const reason = project ? ['absence_uncertain', project.from] : await doubt(from, targets);
    if (reason) { skip(reason[0], module, `${connection} (${reason[1]})`); continue; }
    found('connection_not_in_code', [c.from, c.to], { module, connection,
      detail: `${connection} is drawn as calls, and no file of ${c.from} uses it`,
      write: `In the diagram of module ${module} remove the calls connection from ${c.from} to ${c.to}, or write the code that uses it.` });
  }

  // --- boundary_not_drawn --------------------------------------------------------------------------------------------
  const wired = new Set(model.connections.filter((c) => c.kind === 'wire').flatMap((c) => c.caller.map((text) => parseAnchor(text)?.path ?? text)));
  for (const [file, fact] of facts) {
    const unit = known(file);
    if (!unit || wired.has(file)) continue;
    let opening = null;
    if (SCRIPT.has(fact.language)) {
      opening = fact.imports.find((i) => i.spec !== null && !i.type_only && SCRIPT_LIBRARIES.test(i.spec) && !inertImport(i));
      const bound = new Set(fact.imports.filter((i) => !i.type_only).flatMap((i) => i.bound ?? []));
      // `globalThis.X` and `window.X` always name the global; a bare name is hidden only by a value of the file.
      const call = () => fact.calls.find((c) => SCRIPT_GLOBALS.has(c.name)
        && (c.qualified || (!bound.has(c.name) && !fact.decls.some((d) => VALUE_KINDS.has(d.kind) && d.name === c.name))));
      opening = opening ? { name: opening.spec, line: opening.line } : call();
    } else if (fact.language === 'python') {
      for (const item of fact.imports) {
        const specs = [item.spec, ...(item.names ?? []).map((name) => `${item.spec}.${name}`)];
        const name = specs.find((spec) => PYTHON_LIBRARIES.some((library) => spec === library || spec?.startsWith(`${library}.`)));
        if (name) { opening = { name, line: item.line }; break; }
      }
    } else if (CONNECTION_TYPES[fact.language]) {
      for (const r of fact.refs) {
        const segments = r.name.split(/[.<>]/u).filter(Boolean);
        // The last segment of a call is the method's name, not a type.
        if (r.kind === 'calls' && segments.length > 0) segments.pop();
        const name = segments.find((segment) => CONNECTION_TYPES[fact.language].test(segment));
        if (name) { opening = { name, line: r.line }; break; }
      }
    }
    if (!opening) continue;
    found('boundary_not_drawn', [file], { module: unit.module, path: file, line: opening.line,
      detail: `${file} opens a connection (${opening.name}) and no wire connection has a caller in it`,
      write: `In the diagram of module ${unit.module} add a wire connection from ${unit.id} whose caller is ${file}#<the function that opens it>, or ${file} when no function does.` });
  }

  // --- machine_not_loaded --------------------------------------------------------------------------------------------
  const pending = new Map(model.machines.map((machine) => {
    const name = path.posix.basename(machine.file);
    return [machine, { name, stem: name.replace(/\.machine\.json$/u, ''), unit: unitOf(machine.file), doubt: null }];
  }));
  // One grep finds the files that can load any machine; reading them says which.
  const patterns = ['.machine.json', ...[...pending.values()].map(({ stem }) => `"${stem}"`)];
  const loading = pending.size === 0 ? [] : (await git(root, ['grep', '-l', '-z', '-F', ...patterns.flatMap((text) => ['-e', text])]))
    .filter((file) => PROGRAM.test(file) && !isTest(file));
  for (const file of loading) {
    if (pending.size === 0) break;
    readMachineLoads(file, await readFile(path.join(root, file), 'utf8'), pending, unitOf(file)?.module, isAlias);
  }
  for (const [machine, { name, unit, doubt }] of pending) {
    // Whose files may load it by name is not known, or a path put together at run time may reach it: absence is not certain.
    if (!unit || unit.tie) skip(unit ? 'owner_ambiguous' : 'no_owner', '', machine.file);
    else if (doubt) skip(doubt.reason, unit.module, `${machine.file} (${doubt.file})`);
    else {
      found('machine_not_loaded', [machine.id], { module: machine.module ?? '', path: machine.file,
        detail: `no program file loads ${name}`,
        write: `In module ${unit.module}, load "${name}" from the code that runs it (JavaScript and TypeScript: a relative path to the file; Python, shell and PowerShell: its name; C# and Swift: "${name}" or Load("${name.replace(/\.machine\.json$/u, '')}"); C, C++, Objective-C, Java, Kotlin, Go, Rust, Ruby, PHP, Dart, Scala and Lua: quoted "${name}"), or remove the machine file.` });
    }
  }

  return {
    schema: 'lattice.diagrams_compare_result.v1',
    lattice_version: packageJson.version,
    index,
    findings: [...findings.values()].sort((a, b) => JSON.stringify([a.code, a.key]).localeCompare(JSON.stringify([b.code, b.key]))),
    unjudged: [...unjudged.values()].map((u) => ({ reason: u.reason, module: u.module, count: u.examples.size, examples: [...u.examples].slice(0, 5) })),
  };
}
