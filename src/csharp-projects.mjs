// What the C# project files of a checkout say: which project references which, and which files each one compiles.
// A small reader of the two item kinds the comparison needs, not an MSBuild: what it cannot evaluate is reported, never guessed.
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const attribute = (tag, name) => tag.match(new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'u'))?.slice(1).find((v) => v !== undefined);

export function globRegExp(glob) {
  const source = glob.split(/(\*\*\/|\*\*|\*|\?)/u).map((part) => (
    part === '**/' ? '(?:.*/)?' : part === '**' ? '.*' : part === '*' ? '[^/]*' : part === '?' ? '[^/]'
      : part.replace(/[.+^${}()|[\]\\]/gu, '\\$&'))).join('');
  return new RegExp(`^${source}$`, 'u');
}

const lineOf = (text, index) => text.slice(0, index).split('\n').length;

/** One project file's items. `unevaluated` = it holds something this reader does not evaluate. */
export function parseProject(file, xml) {
  const text = xml.replace(/<!--[\s\S]*?-->/gu, (comment) => comment.replace(/[^\n]/gu, ' '));
  const dir = path.posix.dirname(file);
  const at = (value) => path.posix.join(dir, value.replaceAll('\\', '/'));
  const project = {
    file, references: [], includes: [], unevaluated: false,
    defaultItems: !/<EnableDefaultCompileItems>\s*false\s*</iu.test(text),
    test: /Microsoft\.NET\.Test\.Sdk|<IsTestProject>\s*true\s*</iu.test(text),
  };
  for (const group of text.matchAll(/<ItemGroup\b[^>]*\bCondition\s*=[^>]*>[\s\S]*?<\/ItemGroup>/gu)) {
    if (/<(?:ProjectReference|Compile)\b/u.test(group[0])) project.unevaluated = true;
  }
  for (const match of text.matchAll(/<(ProjectReference|Compile)\b[^>]*>/gu)) {
    const [tag, kind] = match;
    const include = attribute(tag, 'Include');
    if (attribute(tag, 'Condition') !== undefined || attribute(tag, 'Remove') !== undefined) project.unevaluated = true;
    if (include === undefined) continue;
    const excluded = (attribute(tag, 'Exclude') ?? '').split(';').filter(Boolean);
    for (const item of include.split(';').filter(Boolean)) {
      if ([item, ...excluded].some((value) => /[$@%]\(/u.test(value))) { project.unevaluated = true; continue; }
      const entry = { path: at(item), exclude: excluded.map(at), line: lineOf(text, match.index) };
      (kind === 'Compile' ? project.includes : project.references).push(entry);
    }
  }
  return project;
}

/**
 * `tracked`: the repository's files. Test projects are left out. Each project gets `links` (files named by Compile Include),
 * `direct` (own and linked files) and `compiled` (those plus what its references compile).
 */
export async function readCsharpProjects({ root, tracked, isTest }) {
  const sources = tracked.filter((file) => file.endsWith('.cs') && !/(?:^|\/)(?:bin|obj)\//u.test(file));
  const shared = [];
  for (const file of tracked.filter((name) => /(?:^|\/)Directory\.Build\.(?:props|targets)$/u.test(name))) {
    if (/<(?:ProjectReference|Compile)\b/u.test(await readFile(path.join(root, file), 'utf8'))) shared.push(path.posix.dirname(file));
  }
  const projects = new Map();
  for (const file of tracked.filter((name) => name.endsWith('.csproj') && !isTest(name))) {
    const project = parseProject(file, await readFile(path.join(root, file), 'utf8'));
    if (project.test) continue;
    if (shared.some((dir) => dir === '.' || file.startsWith(`${dir}/`))) project.unevaluated = true;
    projects.set(file, project);
  }
  for (const project of projects.values()) {
    const dir = path.posix.dirname(project.file);
    project.own = project.defaultItems ? sources.filter((file) => dir === '.' || file.startsWith(`${dir}/`)) : [];
    project.links = [];
    for (const item of project.includes) {
      const matches = globRegExp(item.path);
      const excluded = item.exclude.map(globRegExp);
      for (const file of sources) {
        if (matches.test(file) && !excluded.some((re) => re.test(file))) project.links.push({ path: file, line: item.line });
      }
    }
    project.direct = new Set([...project.own, ...project.links.map((link) => link.path)]);
  }
  for (const project of projects.values()) {
    const seen = new Set();
    project.compiled = new Set();
    const add = (current) => {
      if (!current || seen.has(current.file)) return;
      seen.add(current.file);
      for (const file of current.direct) project.compiled.add(file);
      if (current.unevaluated) project.unevaluated = true;
      for (const reference of current.references) add(projects.get(reference.path));
    };
    add(project);
  }
  return [...projects.values()];
}
