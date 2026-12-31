// The check of a task's three diagram references (V1-V7), on local objects only.
// docs/architecture/dfd-task-diagrams.md "The check", dfd-diagrams-compare.md "References to the new diagrams"
// The machine does not judge whether a diagram is right, current or about the goal.

import path from 'node:path';

import { diagramStoreConfig, diagramStoreDir, githubRepository, isRepositoryName, listedRepository } from './diagram-store.mjs';
import { DIAGRAM_SNAPSHOT_ENV, readDiagramSnapshot } from './diagram-snapshot.mjs';
import { gitSpawnSync } from './git-process.mjs';
import { readTodoChartMeta } from './todo-store.mjs';

export const DIAGRAM_KINDS = Object.freeze(['function', 'data_flow', 'state']);
const MAX_FILE_BYTES = 1024 * 1024;

/** `[<owner/repo>@][<40-hex>:]<path>#<heading>`; null when a part is missing. */
export function parseDiagramRef(ref) {
  const match = /^(?:([^@:#\s/]+\/[^@:#\s/]+)@)?(?:([0-9a-f]{40}):)?([^#]+)#(.*)$/u.exec(typeof ref === 'string' ? ref : '');
  if (match === null || match[4].trim() === '') return null;
  return { repository: match[1] ?? null, commit: match[2] ?? null, path: match[3], heading: match[4].trim() };
}

/** Fenced blocks, the lines outside them, and the ATX headings. */
function scan(text) {
  const lines = text.split(/\r?\n/u);
  const headings = [];
  const fences = [];
  const prose = [];
  const stack = [];
  let fence = null;
  lines.forEach((line, index) => {
    if (fence !== null) {
      const close = /^ {0,3}(`{3,}|~{3,})\s*$/u.exec(line);
      if (close !== null && close[1][0] === fence.mark[0] && close[1].length >= fence.mark.length) fence = null;
      else fence.body.push(line);
      return;
    }
    const open = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})\s*(\S*)/u.exec(line);
    if (open !== null) {
      fence = { mark: open[1], language: open[2].toLowerCase(), start: index, body: [] };
      fences.push(fence);
      return;
    }
    prose.push({ index, line });
    const heading = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/u.exec(line);
    if (heading === null) return;
    const level = heading[1].length;
    const title = (heading[2] ?? '').replace(/(?:^|[ \t]+)#+$/u, '').trim();
    while (stack.length > 0 && stack.at(-1).level >= level) stack.pop();
    stack.push({ level, title });
    headings.push({ level, title, start: index, chain: stack.map((entry) => entry.title) });
  });
  return { lines, headings, fences, prose };
}

/** The sections a heading names: its whole text first, else `Parent / Child` as the end of its path. */
function matchHeadings(headings, wanted) {
  const whole = headings.filter((heading) => heading.title === wanted);
  if (whole.length > 0) return whole;
  const parts = wanted.split(' / ').map((part) => part.trim());
  return headings.filter(({ chain }) => chain.length >= parts.length
    && parts.every((part, index) => chain[chain.length - parts.length + index] === part));
}

function mermaidHasEdge(body, state) {
  const lines = body.map((line) => line.trim()).filter((line) => line !== '' && !line.startsWith('%%'));
  if (lines[0] === '---') lines.splice(0, lines.indexOf('---', 1) + 1); // frontmatter
  const [kind = '', ...rest] = lines;
  // A one-line `graph LR; a-->b` counts too.
  const statements = [...kind.split(';').slice(1), ...rest].map((line) => line.trim());
  if (state) return /^stateDiagram(?:-v2)?\b/u.test(kind) && statements.some((line) => /\S\s*-->\s*\S/u.test(line));
  if (/^sequenceDiagram\b/u.test(kind)) {
    return statements.some((line) => !/^note\b/iu.test(line)
      && /^[^:]+?(?:<<)?--?(?:>>|>|x|\))\s*[+-]?\s*[^:\s][^:]*:/u.test(line));
  }
  if (!/^(?:flowchart|graph)\b/u.test(kind)) return false;
  return statements.some((line) => !/^(?:classDef|class|style|linkStyle|click|subgraph|direction)\b/u.test(line)
    && /\S\s*(?:-{2,}[->ox]|={2,}[=>ox]|-\.+-|~{3})/u.test(line.replace(/"[^"]*"/gu, '""')));
}

const cells = (line) => line.trim().replace(/^\||(?<!\\)\|$/gu, '').split(/(?<!\\)\|/u)
  .map((cell) => cell.replace(/[*_`]/gu, '').trim().toLowerCase());

function hasTransitionTable(prose) {
  return prose.some(({ index, line }, at) => {
    const separator = prose[at + 1];
    const row = prose[at + 2];
    if (!line.includes('|') || separator?.index !== index + 1 || row?.index !== index + 2 || !row.line.includes('|')) return false;
    if (!cells(separator.line).every((cell) => /^:?-+:?$/u.test(cell))) return false;
    const header = cells(line);
    return header.includes('state') && header.includes('event') && (header.includes('next') || header.includes('next state'));
  });
}

function sectionHasDiagram({ fences, prose }, from, to, kind) {
  const inside = (index) => index > from && index < to;
  const mermaid = (state) => fences.some((fence) => fence.language === 'mermaid' && inside(fence.start)
    && mermaidHasEdge(fence.body, state));
  if (kind !== 'state') return mermaid(false);
  const own = prose.filter(({ index }) => inside(index));
  return mermaid(true) || hasTransitionTable(own) || own.some(({ line }) => /^\s{0,3}Stateless:\s*\S/u.test(line));
}

/**
 * Words, strings and braces of a .c4 file, comments dropped. Not a LikeC4 parser: `diagrams check` validates the model.
 * `//` after `:` is an unquoted address, not a comment.
 */
function c4Tokens(text) {
  const pattern = /(?<!:)\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|("""|'''|"|')((?:\\[\s\S]|(?!\1)[\s\S])*)(?:\1|$)|(->|<-|\]->|-\[|[{}])|([\p{L}\p{N}_.]+(?:-(?![>[])[\p{L}\p{N}_.]+)*)/gu;
  const tokens = [];
  for (const [, quote, string, mark, word] of text.matchAll(pattern)) {
    if (quote !== undefined) tokens.push({ string });
    else if (mark !== undefined) tokens.push({ mark });
    else if (word !== undefined) tokens.push({ word });
  }
  return tokens;
}

/** The tokens of the block that opens at or after `from`. */
function c4Block(tokens, from) {
  const start = tokens.findIndex((token, index) => index >= from && token.mark === '{');
  if (start < 0) return [];
  let depth = 0;
  for (let index = start; index < tokens.length; index += 1) {
    if (tokens[index].mark === '{') depth += 1;
    else if (tokens[index].mark === '}' && (depth -= 1) === 0) return tokens.slice(start + 1, index);
  }
  return tokens.slice(start + 1);
}

/** V5 and V6 of a .c4 reference: null, or the failure code. */
function checkC4(kind, id, text) {
  const tokens = c4Tokens(text);
  if (kind === 'state') {
    if (id !== 'stateless') return 'no_diagram_in_section';
    const found = tokens.flatMap((token, index) => (token.word === 'metadata'
      ? c4Block(tokens, index).flatMap((entry, at, block) => (entry.word === 'stateless' ? [block[at + 1]] : [])) : []));
    if (found.length === 0) return 'heading_not_found';
    if (found.length > 1) return 'heading_ambiguous';
    return found[0]?.string?.trim() ? null : 'no_diagram_in_section';
  }
  const dynamic = kind === 'data_flow';
  const found = tokens.flatMap((token, index) => {
    const before = tokens[index - 1]?.word;
    const next = tokens[index + 2];
    return token.word === 'view' && (dynamic ? before === 'dynamic' : before !== 'dynamic' && before !== 'deployment')
      && tokens[index + 1]?.word === id && (next?.mark === '{' || next?.word === 'of' || next?.word === 'extends') ? [index] : [];
  });
  if (found.length === 0) return 'heading_not_found';
  if (found.length > 1) return 'heading_ambiguous';
  const block = c4Block(tokens, found[0]);
  const drawn = dynamic ? block.some(({ mark }) => mark === '->' || mark === '<-' || mark === ']->')
    : block.some(({ word }) => word === 'include');
  return drawn ? null : 'no_diagram_in_section';
}

/** V5 and V6 of a .machine.json reference: null, or the failure code. */
function checkMachine(kind, id, text) {
  if (kind !== 'state') return 'no_diagram_in_section';
  let machine;
  try { machine = JSON.parse(text); } catch { return 'no_diagram_in_section'; }
  if (machine?.id !== id) return 'heading_not_found';
  return Object.keys(machine.states ?? {}).length > 0 ? null : 'no_diagram_in_section';
}

/** `<path>/module.c4#module`: all three kinds of a module that has moved. */
const namesModule = (parsed) => parsed !== null && parsed.heading === 'module' && path.posix.basename(parsed.path) === 'module.c4';

/** All three references name a module's shared model: nothing can diverge, so the branched rule does not apply. */
export const isModuleSet = (references) => DIAGRAM_KINDS.every((kind) => namesModule(parseDiagramRef(references[kind])));

/** `moved` is known for the snapshot commit only: `{commit}` to read, or `{code}`. */
function movedModule(parsed, repository, { snapshot }) {
  if (snapshot === undefined || snapshot.repository.toLowerCase() !== repository.toLowerCase()) {
    return { code: 'snapshot_unavailable' };
  }
  if (parsed.commit !== null && parsed.commit !== snapshot.commit) {
    return { code: 'snapshot_commit_differs',
      next_action: 'For a branch name the views and the machine: <path>.c4#<view id>, <path>.machine.json#<machine id>.' };
  }
  return snapshot.modules.some((module) => module.file === parsed.path && module.moved === true)
    ? { commit: snapshot.commit } : { code: 'module_not_moved' };
}

function reader(cwd, env, prefix = []) {
  const gitEnv = { ...env, GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1' };
  return (args) => {
    const result = gitSpawnSync([...prefix, ...args], { cwd, env: gitEnv, maxBuffer: MAX_FILE_BYTES * 2,
      stdio: ['ignore', 'pipe', 'ignore'] });
    return result.status === 0 ? result.stdout.toString('utf8') : null;
  };
}

/** The repository of the chart at `repoRoot`: its bound one, else (standalone) named after its own address; or null. */
export async function chartRepository({ repoRoot, env }) {
  const bound = (await readTodoChartMeta({ repoRoot })).repo?.url ?? null;
  if (diagramStoreConfig(env).root !== null) return githubRepository(bound);
  const url = bound ?? reader(repoRoot, env)(['config', '--get', 'remote.origin.url'])?.trim() ?? '';
  const tail = url.replace(/\.git\/?$|\/$/u, '').split(/[/:\\]/u).slice(-2).join('/');
  return githubRepository(url) ?? (isRepositoryName(tail) ? tail
    : `local/${path.basename(repoRoot).replace(/[^0-9A-Za-z_.-]/gu, '-')}`);
}

/** Where a named repository (null = the default) is read from: `{repository, git}`, or null when it is not listed. */
async function sources({ repoRoot, env }) {
  const { root, repositories } = diagramStoreConfig(env);
  const own = await chartRepository({ repoRoot, env });
  if (root === null) {
    // Standalone: the one repository is the chart's own.
    const git = reader(repoRoot, env);
    return (named) => (named === null || named.toLowerCase() === own.toLowerCase() ? { repository: own, git } : null);
  }
  return (named) => {
    const listed = listedRepository(repositories, named ?? own);
    if (listed === null) return null;
    return { repository: listed, git: reader(repoRoot, env, [`--git-dir=${diagramStoreDir(root, listed)}`]) };
  };
}

/** One reference through V2-V6: `{record, section}` or `{code}`. `snapshot` = the read one, for `#module` only. */
function checkOne(kind, parsed, source, snapshot) {
  if (source === null) return { code: 'repository_not_listed' };
  const { repository, git } = source;
  const module = namesModule(parsed) ? movedModule(parsed, repository, snapshot) : null;
  if (module?.code) return module;
  const wanted = module?.commit ?? parsed.commit ?? 'refs/remotes/origin/HEAD';
  const commit = git(['rev-parse', '--verify', '--quiet', `${wanted}^{commit}`])?.trim();
  if (!commit || !git(['for-each-ref', '--count=1', `--contains=${commit}`, 'refs/remotes/origin/'])) return { code: 'commit_not_found' };
  const listing = /\.(?:md|markdown|c4|machine\.json)$/iu.test(parsed.path)
    ? git(['--literal-pathspecs', 'ls-tree', '-l', '-z', '--full-tree', commit, '--', parsed.path]) : null;
  const entry = /^100(?:644|755) blob ([0-9a-f]+) +([0-9]+)\t([^\0]*)\0$/u.exec(listing ?? '');
  if (entry === null || entry[3] !== parsed.path || Number(entry[2]) > MAX_FILE_BYTES) return { code: 'file_not_found' };
  const content = git(['cat-file', 'blob', entry[1]]);
  if (content === null) return { code: 'file_not_found' };
  const record = { repository, commit, path: parsed.path, heading: parsed.heading, blob: entry[1] };
  if (module !== null) return { record, section: null };
  const file = JSON.stringify([repository, commit, parsed.path]);
  const other = /\.c4$/iu.test(parsed.path) ? checkC4 : /\.machine\.json$/iu.test(parsed.path) ? checkMachine : null;
  if (other !== null) {
    const code = other(kind, parsed.heading, content.replace(/^\uFEFF/u, ''));
    return code === null ? { record, section: { file, chain: [parsed.heading] } } : { code };
  }
  const document = scan(content.replace(/^\uFEFF/u, ''));
  const found = matchHeadings(document.headings, parsed.heading);
  if (found.length === 0) return { code: 'heading_not_found' };
  if (found.length > 1) return { code: 'heading_ambiguous' };
  const [{ level, start, chain }] = found;
  const end = document.headings.find((heading) => heading.start > start && heading.level <= level)?.start ?? document.lines.length;
  if (!sectionHasDiagram(document, start, end, kind)) return { code: 'no_diagram_in_section' };
  return { record, section: { file, chain } };
}

const contains = (outer, inner) => outer.file === inner.file && outer.chain.length <= inner.chain.length
  && outer.chain.every((title, index) => inner.chain[index] === title);

/**
 * V1-V7 for the `{function, data_flow, state}` references of the chart at `repoRoot`.
 * `{diagrams, failures: []}`, or `{diagrams: null, failures: [{kind, ref, code}]}` listing every failure.
 */
export async function checkDiagramReferences({ repoRoot, references, env = process.env }) {
  const source = await sources({ repoRoot, env });
  const snapshot = env[DIAGRAM_SNAPSHOT_ENV] && DIAGRAM_KINDS.some((kind) => namesModule(parseDiagramRef(references[kind])))
    ? await readDiagramSnapshot(env) : {};
  const failures = [];
  const passed = [];
  for (const kind of DIAGRAM_KINDS) {
    const ref = references[kind] ?? null;
    const parsed = parseDiagramRef(ref);
    if (parsed === null) {
      // A reference without `#<heading>` names no section.
      failures.push({ kind, ref, code: ref === null || ref === '' ? 'diagram_missing' : 'heading_not_found' });
      continue;
    }
    const checked = checkOne(kind, parsed, source(parsed.repository), snapshot);
    if (checked.code) failures.push({ kind, ref, ...checked });
    else passed.push({ kind, ref, ...checked });
  }
  for (const [index, { kind, ref, section }] of passed.entries()) {
    if (section !== null && passed.slice(0, index).some((earlier) => earlier.section !== null
      && (contains(earlier.section, section) || contains(section, earlier.section)))) {
      failures.push({ kind, ref, code: 'same_section' });
    }
  }
  return failures.length > 0 ? { diagrams: null, failures }
    : { diagrams: Object.fromEntries(passed.map(({ kind, record }) => [kind, record])), failures };
}
