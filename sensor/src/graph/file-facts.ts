/**
 * Per-file facts for `lattice diagrams compare`: what a file imports, the names and edges written in it, what it declares.
 * JavaScript and Python imports are read from the source text, because a resolved edge names the file that DEFINES a symbol,
 * not the file that is imported. Everything else comes from the index. No rule lives here.
 */
import * as fs from 'fs';
import * as path from 'path';
import type { Node as SyntaxNode } from 'web-tree-sitter';
import { detectLanguage, getParser, loadGrammarsForLanguages } from '../extraction/grammars';
import type { Edge, FileRecord, Language, Node, UnresolvedReference } from '../types';

export interface FileFactsHost {
  getFiles(): FileRecord[];
  getNodesInFile(filePath: string): Node[];
  getOutgoingEdgesFrom(nodeIds: readonly string[]): Edge[];
  getUnresolvedReferencesInFile(filePath: string, limit?: number): UnresolvedReference[];
}

export interface ImportFact {
  /** Module text as written; null when it is computed at run time. */
  spec: string | null;
  line: number;
  /**
   * Python `from x import a, b`: the imported names (each may be a module file).
   * JS/TS: the library's value names referenced by this import/re-export when the file has no parse error and every
   * reference is statically known (named ESM, destructured/member-access 1-arg `require`, or single non-exported
   * whole-module binding used only via non-computed member accesses).
   */
  names?: string[];
  /** TypeScript `import type` / `export type`: erased, so nothing is loaded or opened. */
  type_only?: true;
  /** JS/TS local names the import or `require` binds, so an own `Worker` is not read as the global. */
  bound?: string[];
}

export interface FileFacts {
  path: string;
  language: Language;
  parse_error: boolean;
  imports: ImportFact[];
  refs: Array<{ name: string; kind: string; line: number }>;
  edges: Array<{ kind: string; path: string; name: string; target_kind: string; line: number }>;
  decls: Array<{ name: string; kind: string; qualified: string }>;
  /**
   * JS/TS calls and `new` of a bare name or of `globalThis.X` / `window.X` (`qualified`). References cannot say this:
   * they drop the receiver of `this.fetch()` and the `window.` of `new window.WebSocket()`.
   */
  calls: Array<{ name: string; line: number; qualified?: true }>;
}

const SCRIPT = new Set<Language>(['javascript', 'jsx', 'typescript', 'tsx']);
const NOT_A_DECL = new Set(['file', 'import', 'export', 'parameter']);

/** A quoted or substitution-free template literal's text; null = computed. */
function literal(node: SyntaxNode | null | undefined): string | null {
  if (!node || (node.type !== 'string' && node.type !== 'template_string')) return null;
  if (node.namedChildren.some((c) => c && c.type !== 'string_fragment')) return null;
  return node.text.slice(1, -1);
}

const isTyped = (node: SyntaxNode) => node.children.some((c) => c?.type === 'type');

/** `import type`, or a list whose every name is marked `type`. */
function typeOnly(node: SyntaxNode): boolean {
  if (isTyped(node)) return true;
  const clause = node.namedChildren.find((c) => c && (c.type === 'import_clause' || c.type === 'export_clause'));
  if (!clause) return false;
  if (clause.type === 'export_clause') return clause.namedChildCount > 0 && clause.namedChildren.every((c) => c !== null && isTyped(c));
  const parts = clause.namedChildren;
  const named = parts.length === 1 && parts[0]?.type === 'named_imports' ? parts[0].namedChildren : [];
  return named.length > 0 && named.every((c) => c !== null && isTyped(c));
}

/** The local names an import clause or a `require` declarator binds. */
function boundNames(node: SyntaxNode): string[] {
  if (node.type === 'call_expression') {
    let holder = node.parent;
    while (holder && (holder.type === 'await_expression' || holder.type === 'parenthesized_expression')) holder = holder.parent;
    const name = holder?.type === 'variable_declarator' ? holder.childForFieldName('name') : null;
    if (!name) return [];
    if (name.type === 'identifier') return [name.text];
    return name.descendantsOfType(['shorthand_property_identifier_pattern', 'identifier']).flatMap((c) => (c ? [c.text] : []));
  }
  const clause = node.namedChildren.find((c) => c?.type === 'import_clause');
  if (!clause) return [];
  return clause.descendantsOfType(['import_specifier', 'identifier']).flatMap((c) => {
    if (!c) return [];
    if (c.type === 'import_specifier' && isTyped(c)) return [];
    if (c.type === 'import_specifier') return [(c.childForFieldName('alias') ?? c.childForFieldName('name'))?.text ?? ''];
    return c.parent?.type === 'import_specifier' ? [] : [c.text];
  });
}

const nonComments = (nodes: Array<SyntaxNode | null>) => nodes.filter((c): c is SyntaxNode => c !== null && c.type !== 'comment');

const isWriteTarget = (member: SyntaxNode): boolean => {
  const parent = member.parent;
  if (!parent) return false;
  return (parent.type === 'assignment_expression' && parent.childForFieldName('left')?.id === member.id)
    || parent.type === 'update_expression';
};

/** Property name if `node` is strictly the `object` of a read-only non-computed `member_expression`. */
function staticMember(node: SyntaxNode): string | null {
  const parent = node.parent;
  if (parent?.type !== 'member_expression' || parent.childForFieldName('object')?.id !== node.id) return null;
  const prop = parent.childForFieldName('property');
  if (prop?.type !== 'property_identifier' || isWriteTarget(parent)) return null;
  return prop.text;
}

/**
 * Rule (4): static member names read from a whole-module binding `bindingNode`. Returns undefined unless `bindingNode`
 * is referenced at least once and every other occurrence of its name in the file is strictly `m.<prop>` / `m?.<prop>`.
 */
function wholeModuleMembers(root: SyntaxNode, bindingNode: SyntaxNode): string[] | undefined {
  const name = bindingNode.text;
  const props: string[] = [];
  for (const id of root.descendantsOfType(['identifier', 'shorthand_property_identifier', 'shorthand_property_identifier_pattern'])) {
    if (!id || id.id === bindingNode.id || id.text !== name) continue;
    const prop = staticMember(id);
    if (prop === null) return undefined;
    props.push(prop);
  }
  return props.length > 0 ? props : undefined;
}

/** Rule (1): value names of a named ESM `import { ... }` or `export { ... } from` clause. */
function namedEsmNames(list: SyntaxNode): string[] | undefined {
  const names: string[] = [];
  const kind = list.type === 'export_clause' ? 'export_specifier' : 'import_specifier';
  for (const child of nonComments(list.namedChildren)) {
    if (child.type !== kind) return undefined;
    const nameNode = child.childForFieldName('name');
    if (nameNode?.type !== 'identifier') return undefined;
    if (!isTyped(child)) names.push(nameNode.text);
  }
  return names;
}

/** Rules (1) and (4) for an `import_statement` / `export_statement`. */
function esmImportNames(root: SyntaxNode, node: SyntaxNode): string[] | undefined {
  if (root.hasError) return undefined;
  const exportClause = node.namedChildren.find((c) => c?.type === 'export_clause');
  if (exportClause) return namedEsmNames(exportClause);
  const clause = node.namedChildren.find((c) => c?.type === 'import_clause');
  if (!clause) return undefined;
  const parts = nonComments(clause.namedChildren);
  const [first, second] = parts;
  if (parts.length === 1 && first?.type === 'named_imports') return namedEsmNames(first);
  if (parts.length === 1 && first?.type === 'identifier') return wholeModuleMembers(root, first);
  if (parts.length === 1 && first?.type === 'namespace_import') {
    const id = nonComments(first.namedChildren).find((c) => c.type === 'identifier');
    return id ? wholeModuleMembers(root, id) : undefined;
  }
  if (parts.length === 2 && first?.type === 'identifier' && second?.type === 'named_imports') {
    const whole = wholeModuleMembers(root, first);
    const named = namedEsmNames(second);
    return whole && named ? [...whole, ...named] : undefined;
  }
  return undefined;
}

/** Rules (2), (3), and (4) for a 1-argument `require(...)` call (never `import()`, never unwrapping `await`). */
function requireNames(root: SyntaxNode, node: SyntaxNode): string[] | undefined {
  if (root.hasError) return undefined;
  const args = node.childForFieldName('arguments');
  if (!args || nonComments(args.namedChildren).length !== 1) return undefined;
  const member = staticMember(node);
  if (member !== null) return [member];
  const parent = node.parent;
  if (parent?.type !== 'variable_declarator' || parent.childForFieldName('value')?.id !== node.id) return undefined;
  const decl = parent.parent;
  if (!decl || (decl.type !== 'lexical_declaration' && decl.type !== 'variable_declaration')) return undefined;
  const target = parent.childForFieldName('name');
  if (!target) return undefined;
  if (target.type === 'identifier') {
    if (decl.parent?.type === 'export_statement') return undefined;
    return wholeModuleMembers(root, target);
  }
  if (target.type === 'object_pattern') {
    const children = nonComments(target.namedChildren);
    if (children.length === 0) return undefined;
    const names: string[] = [];
    for (const child of children) {
      if (child.type === 'shorthand_property_identifier_pattern') names.push(child.text);
      else if (child.type === 'object_assignment_pattern') {
        const left = child.childForFieldName('left');
        if (left?.type !== 'shorthand_property_identifier_pattern') return undefined;
        names.push(left.text);
      } else if (child.type === 'pair_pattern') {
        const key = child.childForFieldName('key');
        if (key?.type !== 'property_identifier') return undefined;
        names.push(key.text);
      } else return undefined;
    }
    return names;
  }
  return undefined;
}

function scriptImports(root: SyntaxNode): ImportFact[] {
  const out: ImportFact[] = [];
  const types = ['import_statement', 'export_statement', 'import_require_clause', 'call_expression'];
  for (const node of root.descendantsOfType(types)) {
    if (!node) continue;
    const line = node.startPosition.row + 1;
    if (node.type === 'call_expression') {
      const fn = node.childForFieldName('function');
      if (!fn || !(fn.type === 'import' || (fn.type === 'identifier' && fn.text === 'require'))) continue;
      const names = fn.type === 'identifier' ? requireNames(root, node) : undefined;
      out.push({ spec: literal(node.childForFieldName('arguments')?.namedChild(0)), line, bound: boundNames(node), ...(names ? { names } : {}) });
    } else {
      const source = node.childForFieldName('source');
      if (source) {
        const names = esmImportNames(root, node);
        out.push({ spec: literal(source), line, bound: boundNames(node), ...(names ? { names } : {}), ...(typeOnly(node) ? { type_only: true as const } : {}) });
      }
    }
  }
  return out;
}

function scriptCalls(root: SyntaxNode): FileFacts['calls'] {
  const out: FileFacts['calls'] = [];
  const bare = (node: SyntaxNode | null): SyntaxNode | null => {
    while (node && ['parenthesized_expression', 'non_null_expression', 'as_expression', 'satisfies_expression'].includes(node.type)) {
      node = node.namedChild(0);
    }
    return node;
  };
  for (const node of root.descendantsOfType(['call_expression', 'new_expression'])) {
    if (!node) continue;
    const callee = bare(node.childForFieldName(node.type === 'new_expression' ? 'constructor' : 'function'));
    const line = node.startPosition.row + 1;
    if (callee?.type === 'identifier') out.push({ name: callee.text, line });
    else if (callee?.type === 'member_expression') {
      const object = bare(callee.childForFieldName('object'));
      const name = callee.childForFieldName('property')?.text;
      if (name && (object?.text === 'globalThis' || object?.text === 'window')) out.push({ name, line, qualified: true });
    }
  }
  return out;
}

function pythonImports(root: SyntaxNode): ImportFact[] {
  const out: ImportFact[] = [];
  const nameOf = (n: SyntaxNode) => (n.type === 'aliased_import' ? n.childForFieldName('name')?.text : n.text);
  for (const node of root.descendantsOfType(['import_statement', 'import_from_statement'])) {
    if (!node) continue;
    const line = node.startPosition.row + 1;
    const names = node.childrenForFieldName('name').flatMap((n) => (n ? nameOf(n) ?? [] : []));
    if (node.type === 'import_statement') for (const spec of names) out.push({ spec, line });
    else out.push({ spec: node.childForFieldName('module_name')?.text ?? null, line, names });
  }
  return out;
}

/**
 * `unindexed`: script files the caller tracks that the index leaves out (vendored or built directories); their imports are
 * still written in them, so they are read too.
 */
export async function fileFacts(host: FileFactsHost, projectRoot: string, unindexed: string[] = []): Promise<FileFacts[]> {
  const indexed = host.getFiles();
  const have = new Set(indexed.map((f) => f.path));
  const files: Array<Pick<FileRecord, 'path' | 'language' | 'errors'>> = [...indexed,
    ...unindexed.filter((p) => !have.has(p)).map((p) => ({ path: p, language: detectLanguage(p) }))];
  await loadGrammarsForLanguages([...new Set(files.map((f) => f.language))].filter((l) => SCRIPT.has(l) || l === 'python'));
  const byId = new Map<string, Node>();
  const nodes = new Map<string, Node[]>();
  for (const file of files) {
    const own = host.getNodesInFile(file.path);
    nodes.set(file.path, own);
    for (const node of own) byId.set(node.id, node);
  }
  return files.map((file) => {
    const own = nodes.get(file.path)!;
    const facts: FileFacts = {
      path: file.path, language: file.language, parse_error: (file.errors?.length ?? 0) > 0,
      imports: [], refs: [], edges: [], decls: [], calls: [],
    };
    if (SCRIPT.has(file.language) || file.language === 'python') {
      const tree = getParser(file.language)?.parse(fs.readFileSync(path.join(projectRoot, file.path), 'utf8'));
      if (!tree) facts.parse_error = true;
      else {
        if (tree.rootNode.hasError) facts.parse_error = true;
        facts.imports = file.language === 'python' ? pythonImports(tree.rootNode) : scriptImports(tree.rootNode);
        // A file the index leaves out is read for its imports only.
        if (SCRIPT.has(file.language) && have.has(file.path)) facts.calls = scriptCalls(tree.rootNode);
        tree.delete();
      }
    }
    const seen = new Set<string>();
    const ref = (name: string, kind: string, line: number) => {
      const key = `${kind} ${name}`;
      if (!seen.has(key)) { seen.add(key); facts.refs.push({ name, kind, line }); }
    };
    for (const r of host.getUnresolvedReferencesInFile(file.path, Number.MAX_SAFE_INTEGER)) ref(r.referenceName, r.referenceKind, r.line);
    for (const edge of host.getOutgoingEdgesFrom(own.map((n) => n.id))) {
      const written = edge.metadata?.refName;
      if (typeof written === 'string') ref(written, String(edge.metadata?.refKind ?? edge.kind), edge.line ?? 0);
      const target = byId.get(edge.target);
      if (target && target.filePath !== file.path) {
        facts.edges.push({ kind: edge.kind, path: target.filePath, name: target.name, target_kind: target.kind, line: edge.line ?? 0 });
      }
    }
    for (const n of own) if (!NOT_A_DECL.has(n.kind)) facts.decls.push({ name: n.name, kind: n.kind, qualified: n.qualifiedName });
    return facts;
  });
}
