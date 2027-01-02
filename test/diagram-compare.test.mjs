import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { compareDiagrams } from '../src/diagram-compare.mjs';

const csproj = (items = '') => `<Project Sdk="Microsoft.NET.Sdk"><ItemGroup>${items}</ItemGroup></Project>\n`;
const FILES = {
  'a/main.mjs': "import { helper } from '../b/api.mjs';\nimport '../b/gone.mjs';\nimport '/abs.mjs';\nimport('./' + process.argv[2]);\nexport function main() { helper(); return import(process.argv[2]); }\n",
  'a/net.mjs': "import { spawn } from 'node:child_process';\nexport function start() { spawn('x'); }\n",
  'a/broken.mjs': 'export function (\n',
  'a/tool.py': 'import importlib\nfrom . import other\n',
  'a/other.py': 'x = 1\n',
  'a/lib.rs': 'pub fn f() {}\n',
  'a/idle.machine.json': '{"id":"idle","states":{"one":{}}}\n',
  'b/api.mjs': "export * from './impl.mjs';\n",
  'b/impl.mjs': 'export function helper() {}\n',
  'cs/App/App.csproj': csproj('<ProjectReference Include="..\\Core\\Core.csproj" />'),
  'cs/App/Ui/Window.cs': 'namespace App; public class Window { public void Open() { var t = new Timer2(); } }\n',
  'cs/App/Logic/Timer2.cs': 'namespace App; public class Timer2 { }\n',
  'cs/App/Ui/Mention.cs': 'namespace App; public class Mention { /* Lone */ }\n',
  'cs/App/Other/Lone.cs': 'namespace App; public class Lone { }\n',
  'cs/Core/Core.csproj': csproj(),
  'cs/Core/Thing.cs': 'namespace Core; public class Thing { }\n',
  'cs/Odd/Odd.csproj': csproj('<Compile Remove="x.cs" />'),
  'sw/Ui/Screen.swift': 'struct Screen { let model = Model(); func f<Box>(_ b: Box) { _ = Other() } }\n',
  'sw/Logic/Model.swift': 'struct Model { }\nstruct Box { }\nstruct Other { }\n',
  'free.mjs': 'export const free = 1;\n',
  'shared/both.mjs': 'export const both = 1;\n',
};
const model = () => ({
  schema: 'diagrams.model.v1', tests: ['test/**'],
  modules: [
    { id: 'a', source: ['a/', 'shared/'] },
    { id: 'b', source: ['b', 'shared/'], ports: [{ id: 'b.api', entry: ['b/api.mjs', 'b/impl.mjs#helper'] }, { id: 'b.later' }] },
    { id: 'app', source: ['cs/App', 'cs/Odd'], parts: [{ id: 'app.ui', source: ['cs/App/Ui'] }, { id: 'app.logic', source: ['cs/App/Logic'] }, { id: 'app.other', source: ['cs/App/Other'] }] },
    { id: 'sw', source: ['sw'], parts: [{ id: 'sw.ui', source: ['sw/Ui'] }, { id: 'sw.logic', source: ['sw/Logic'] }] },
    { id: 'core', source: ['cs/Core'], ports: [{ id: 'core.lib', entry: ['cs/Core/'] }] },
  ],
  connections: [
    { from: 'a', to: 'b.later', kind: 'calls' },
    { from: 'b', to: 'core.lib', kind: 'calls' },
    { from: 'app.ui', to: 'app.other', kind: 'calls' },
    { from: 'app.ui', to: 'app.logic', kind: 'calls' },
    { from: 'app.other', to: 'app.ui', kind: 'calls' },
    { from: 'a', to: 'b.api', kind: 'injected', caller: ['a/main.mjs#mian'], callee: ['a/main.mjs#main'] },
  ],
  machines: [{ id: 'idle', module: 'a', file: 'a/idle.machine.json' }],
});

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lattice-compare-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  for (const [name, text] of Object.entries(FILES)) {
    await mkdir(path.dirname(path.join(repo, name)), { recursive: true });
    await writeFile(path.join(repo, name), text);
  }
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args]);
  git('init', '-q'); git('add', '-A'); git('commit', '-qm', 'base');
  const run = async (value) => {
    const modelPath = path.join(root, 'model.json');
    await writeFile(modelPath, JSON.stringify(value));
    return compareDiagrams({ modelPath, checkout: repo });
  };
  return { repo, git, run };
}

const codes = (result) => result.findings.map((f) => [f.code, ...f.key].join(' ')).sort();

test('one finding of each code, each unjudged reason, and each finding gone after what write says', async (t) => {
  const { repo, git, run } = await fixture(t);
  const first = await run(model());
  assert.equal(first.schema, 'lattice.diagrams_compare_result.v1');
  assert.equal(first.index, 'built');
  // key holds no code: the caller reads key[0] and key[1] as the source and target unit.
  assert.deepEqual(first.findings.find((f) => f.code === 'connection_not_drawn' && f.module === 'a').key, ['a', 'b', 'b/api.mjs']);
  assert.deepEqual(codes(first), [
    'anchor_not_found a -> b.api a/main.mjs#mian',
    'anchor_wrong_owner a -> b.api a/main.mjs#main',
    'boundary_not_drawn a/net.mjs',
    'connection_not_drawn a b b/api.mjs',
    'connection_not_drawn app core cs/Core/Core.csproj',
    'connection_not_drawn sw.ui sw.logic sw/Logic/Model.swift',
    'connection_not_in_code app.other app.ui',
    'connection_not_in_code b core.lib',
    'machine_not_loaded idle',
  ]);
  assert.deepEqual([...new Set(first.unjudged.map((u) => u.reason))].sort(), ['absence_uncertain', 'absolute_path', 'computed_import',
    'no_owner', 'owner_ambiguous', 'parse_error', 'path_not_found', 'port_without_entry', 'project_not_evaluated',
    'python_dynamic_import', 'unsupported_language']);
  // The certain C# type use is drawn; the file that only writes a name makes the absence uncertain.
  assert.ok(!codes(first).some((c) => c.includes('app.ui app.logic')));

  const fixed = model();
  fixed.connections = fixed.connections.filter((c) => !(c.from === 'app.other' || (c.from === 'b' && c.to === 'core.lib')));
  const injected = fixed.connections.find((c) => c.kind === 'injected');
  injected.caller = ['a/main.mjs#main'];
  injected.callee = ['b/impl.mjs#helper'];
  for (const finding of first.findings.filter((f) => f.code === 'connection_not_drawn')) {
    const [, from, to] = finding.write.match(/add a calls connection from (\S+) to (\S+), or/u);
    assert.equal(finding.connection, `${from} -> ${to}`);
    fixed.connections.push({ from, to, kind: 'calls' });
  }
  fixed.connections.push({ from: 'a', to: 'b.api', kind: 'wire', caller: ['a/net.mjs'], callee: ['b/impl.mjs#helper'] });
  await writeFile(path.join(repo, 'a/load.mjs'), "import machine from './idle.machine.json' with { type: 'json' };\nexport default machine;\n");
  git('add', '-A'); git('commit', '-qm', 'load');
  const second = await run(fixed);
  assert.equal(second.index, 'synced');
  assert.deepEqual(codes(second), []);
});

test('an empty end of a wire is anchor_not_found, and a bad model names the place', async (t) => {
  const { run } = await fixture(t);
  // write names the module that owns a missing port, so nobody edits another module's file.
  const portless = model();
  portless.modules[1].ports = [{ id: 'b.later' }];
  portless.connections = portless.connections.filter((c) => c.to !== 'b.api');
  assert.match((await run(portless)).findings.find((f) => f.code === 'connection_not_drawn' && f.module === 'a').write, /^The owner of module b adds an entry for b\/api\.mjs to a port \(its ports are b\.later\)/u);
  const value = model();
  value.connections.push({ from: 'a', to: 'b.api', kind: 'wire' });
  const result = await run(value);
  assert.equal(result.findings.filter((f) => f.code === 'anchor_not_found' && f.key[1] === '').length, 1);
  const directory = model();
  directory.connections.push({ from: 'a', to: 'b.api', kind: 'wire', caller: ['a/'], callee: ['b/impl.mjs'] });
  assert.deepEqual((await run(directory)).findings.filter((f) => f.code === 'anchor_not_found' && f.key[1] !== 'a/main.mjs#mian').map((f) => f.key[1]), ['a/']);
  const files = model();
  files.connections.push({ from: 'a', to: 'b.api', kind: 'wire', caller: ['a/none.mjs'], callee: ['b/impl.mjs/'] },
    { from: 'a', to: 'b.api', kind: 'wire', caller: ['b/impl.mjs'], callee: ['a/net.mjs#'] },
    { from: 'a', to: 'b.api', kind: 'wire', caller: ['a/net.mjs#'], callee: ['b/impl.mjs'] });
  const judged = (await run(files)).findings.filter((f) => f.code.startsWith('anchor_') && f.connection === 'a -> b.api' && !f.key[1].includes('#m'));
  assert.deepEqual(judged.map((f) => `${f.code} ${f.key[1]}`).sort(), ['anchor_not_found a/net.mjs#', 'anchor_not_found a/none.mjs',
    'anchor_not_found b/impl.mjs/', 'anchor_wrong_owner b/impl.mjs']);
  // A connection stands in its source's diagram, so write names that one for the callee too.
  const callee = model();
  callee.tests = ['b/impl.mjs'];
  callee.connections.push({ from: 'a', to: 'b.api', kind: 'wire', caller: ['a/net.mjs'], callee: ['b/none.mjs', 'b/impl.mjs'] },
    { from: 'a', to: 'b.api', kind: 'wire', caller: ['a/net.mjs'] });
  const writes = (await run(callee)).findings.filter((f) => f.code === 'anchor_not_found' && f.module === 'b' && f.connection !== '');
  assert.deepEqual(writes.map((f) => f.key[1]).sort(), ['', 'b/impl.mjs', 'b/none.mjs']);
  for (const f of writes) assert.match(f.write, /^In the diagram of module a, .* file of b\b/u);
  // A malformed "path#" names no caller.
  const malformed = model();
  malformed.connections.push({ from: 'a', to: 'b.api', kind: 'wire', caller: ['a/net.mjs#'], callee: ['b/impl.mjs'] });
  assert.ok((await run(malformed)).findings.some((f) => f.code === 'boundary_not_drawn' && f.path === 'a/net.mjs'));
  const short = model();
  short.modules[1].ports[0].id = 'api';
  await assert.rejects(run(short), (error) => error.code === 'DIAGRAM_MODEL_INVALID' && error.detail.pointer === '/modules/1/ports/0/id');
  const bad = model();
  bad.connections[0].to = 'b.nothing';
  await assert.rejects(run(bad), (error) => error.code === 'DIAGRAM_MODEL_INVALID' && error.detail.pointer === '/connections/0/to');
});

test('each machine is named on its own: a longer name loads only itself, and never by itself', async (t) => {
  const { repo, git, run } = await fixture(t);
  await writeFile(path.join(repo, 'a/load.mjs'), "export const file = new URL('./x-idle.machine.json', import.meta.url);\n");
  await writeFile(path.join(repo, 'a/lone.machine.json'), '{ "id": "lone.machine.json" }\n');
  git('add', '-A');
  const value = model();
  value.machines = ['idle', 'x-idle', 'lone'].map((id) => ({ id, module: 'a', file: `a/${id}.machine.json` }));
  const result = await run(value);
  assert.deepEqual(codes(result).filter((c) => c.startsWith('machine_not_loaded')), ['machine_not_loaded idle', 'machine_not_loaded lone']);
});

test('a machine is loaded only by program code, each language in its own way', async (t) => {
  const { repo, git, run } = await fixture(t);
  const name = (id) => `${id}.machine.json`;
  const files = {
    // Loads.
    'b/load.ts': "import m from '../a/js.machine.json';\n",
    'a/load.py': 'OPEN = here / "py.machine.json"\n',
    'a/load.sh': 'next "$here/sh.machine.json"\n',
    'a/Load.cs': 'var x = Machines.Load("cs");\n',
    'a/Load.swift': 'let x = Runner("swift.machine.json")\n',
    // Not loads.
    'a/module.json': JSON.stringify({ machines: [name('listed')] }),
    'a/comment.mjs': "// import m from './comment.machine.json';\n/* './comment.machine.json' */\n",
    'a/pack.py': 'FILES = ["a/packed.machine.json"]\n',
    'a/bare.mjs': "export const label = 'bare.machine.json';\n",
    'a/Bare.cs': 'var label = "cs-bare";\n',
    'b/load.py': 'OPEN = "other.machine.json"\n',
    'a/list.py': 'FILES = root.rglob(f"{name}.machine.json")\n',
    'b/Load.cs': 'var x = Machines.Load("other");\n',
    // Not certain.
    'a/joined.mjs': "export const file = join(root, 'joined.machine.json');\n",
    'b/built.mjs': 'export const file = (id) => `../a/built/${id}.machine.json`;\n',
  };
  const ids = ['js', 'py', 'sh', 'cs', 'swift', 'listed', 'comment', 'packed', 'bare', 'cs-bare', 'other', 'joined'];
  const machines = [...ids.map((id) => `a/${name(id)}`), 'a/built/run.machine.json', 'free/lost.machine.json'];
  for (const file of [...machines, ...Object.keys(files)]) {
    await mkdir(path.dirname(path.join(repo, file)), { recursive: true });
    await writeFile(path.join(repo, file), files[file] ?? '{}\n');
  }
  git('add', '-A');
  const value = model();
  value.machines = machines.map((file) => ({ id: path.posix.basename(file, '.machine.json'), module: 'a', file }));
  const result = await run(value);
  assert.deepEqual(codes(result).filter((c) => c.startsWith('machine_not_loaded')),
    ['bare', 'comment', 'cs-bare', 'listed', 'other', 'packed'].map((id) => `machine_not_loaded ${id}`));
  const doubted = result.unjudged.flatMap((u) => u.examples.filter((e) => e.includes('.machine.json')).map((e) => `${u.reason} ${e}`)).sort();
  assert.deepEqual(doubted, ['computed_import a/built/run.machine.json (b/built.mjs)',
    'computed_import a/joined.machine.json (a/joined.mjs)', 'no_owner free/lost.machine.json']);
});

test('Python src/ layout resolves absolute imports nearest-first while keeping relative imports strict', async (t) => {
  const { repo, git, run } = await fixture(t);
  const pyFiles = {
    'src/pkg/a/m.py': 'from pkg.b.m import f\nfrom pkg.c.m import g\n',
    'src/pkg/r/rel.py': 'from ..d import missing\n',
    'src/pkg/b/m.py': 'def f():\n    return 1\n',
    'src/pkg/c/m.py': 'def g():\n    return 2\n',
    'pkg/b/m.py': 'def f():\n    return 99\n',
    'pkg/d.py': 'def missing():\n    return 3\n',
  };
  for (const [file, text] of Object.entries(pyFiles)) {
    await mkdir(path.dirname(path.join(repo, file)), { recursive: true });
    await writeFile(path.join(repo, file), text);
  }
  git('add', '-A');
  const result = await run({
    schema: 'diagrams.model.v1',
    tests: ['test/**'],
    modules: [
      { id: 'pa', source: ['src/pkg/a'] },
      { id: 'pr', source: ['src/pkg/r'] },
      { id: 'pb', source: ['src/pkg/b'], ports: [{ id: 'pb.api', entry: ['src/pkg/b/m.py#f'] }] },
      { id: 'pc', source: ['src/pkg/c'], ports: [{ id: 'pc.api', entry: ['src/pkg/c/m.py#g'] }] },
      { id: 'rootb', source: ['pkg/b'], ports: [{ id: 'rootb.api', entry: ['pkg/b/m.py#f'] }] },
      { id: 'rootd', source: ['pkg/d.py'] },
    ],
    connections: [
      { from: 'pa', to: 'pb.api', kind: 'calls' },
      { from: 'pa', to: 'rootb.api', kind: 'calls' },
    ],
  });
  // Nearest-first: `from pkg.b.m import f` resolves to src/pkg/b/m.py (drawn, passes), not root pkg/b/m.py (not in code).
  // Undrawn cross-module import under src/ (src/pkg/c/m.py) is caught.
  assert.deepEqual(codes(result), [
    'connection_not_drawn pa pc src/pkg/c/m.py',
    'connection_not_in_code pa rootb.api',
  ]);
  // Relative import `from ..d import missing` must stay strictly relative and not walk up to root pkg/d.py.
  assert.ok(result.unjudged.some((u) => u.reason === 'path_not_found' && u.examples.includes('src/pkg/r/rel.py:1')));
});

test('Python absolute imports skip contiguous enclosing __init__.py directories', async (t) => {
  const { repo, git, run } = await fixture(t);
  const pyFiles = {
    // Repro (kitepon-dev-business 4fbb297e): books/ has __init__.py and sibling collections.py.
    'apps/books/books/__init__.py': '',
    'apps/books/books/collections.py': 'class Box:\n    pass\n',
    'apps/books/books/mf_sync.py': 'from collections import Counter, deque\n',
    // Nested regular package also skipped.
    'apps/books/books/sub/__init__.py': '',
    'apps/books/books/sub/nested.py': 'from collections import Counter\n',
    // Relative import inside the package still resolves to the sibling.
    'apps/books/books/rel_use.py': 'from .collections import Box\n',
    // Package-qualified absolute import still resolves from enclosing non-package root (apps/books).
    'apps/books/books/qual_use.py': 'from books import collections\n',
    // Directly-started script in a non-package directory (no __init__.py) still resolves its sibling.
    'apps/cli/run.py': 'import helper\n',
    'apps/cli/helper.py': 'x = 1\n',
    // src/ layout with __init__.py inside pkg/ still resolves pkg.b from src/.
    'src/pkg/__init__.py': '',
    'src/pkg/a/__init__.py': '',
    'src/pkg/a/m.py': 'from pkg.b.m import f\n',
    'src/pkg/b/__init__.py': '',
    'src/pkg/b/m.py': 'def f():\n    return 1\n',
  };
  for (const [file, text] of Object.entries(pyFiles)) {
    await mkdir(path.dirname(path.join(repo, file)), { recursive: true });
    await writeFile(path.join(repo, file), text);
  }
  git('add', '-A');
  const result = await run({
    schema: 'diagrams.model.v1',
    tests: ['test/**'],
    modules: [
      { id: 'sync', source: ['apps/books/books/mf_sync.py'] },
      { id: 'nested', source: ['apps/books/books/sub'] },
      { id: 'rel', source: ['apps/books/books/rel_use.py'] },
      { id: 'qual', source: ['apps/books/books/qual_use.py'] },
      { id: 'col', source: ['apps/books/books/collections.py'], ports: [{ id: 'col.box', entry: ['apps/books/books/collections.py#Box'] }] },
      { id: 'cli', source: ['apps/cli/run.py'] },
      { id: 'helper', source: ['apps/cli/helper.py'] },
      { id: 'pa', source: ['src/pkg/a'] },
      { id: 'pb', source: ['src/pkg/b'], ports: [{ id: 'pb.api', entry: ['src/pkg/b/m.py#f'] }] },
    ],
    connections: [
      { from: 'pa', to: 'pb.api', kind: 'calls' },
    ],
  });
  assert.deepEqual(codes(result), [
    'connection_not_drawn cli helper apps/cli/helper.py',
    'connection_not_drawn qual col apps/books/books/collections.py',
    'connection_not_drawn rel col apps/books/books/collections.py',
  ]);
});

test('Python absolute import when every enclosing directory through root has __init__.py is absence_uncertain', async (t) => {
  const { repo, git, run } = await fixture(t);
  const pyFiles = {
    '__init__.py': '',
    'pkg/__init__.py': '',
    'pkg/a.py': 'from collections import Counter\n',
    'pkg/collections.py': 'x = 1\n',
    'pkg/b.py': 'y = 2\n',
  };
  for (const [file, text] of Object.entries(pyFiles)) {
    await mkdir(path.dirname(path.join(repo, file)), { recursive: true });
    await writeFile(path.join(repo, file), text);
  }
  git('add', '-A');
  const result = await run({
    schema: 'diagrams.model.v1',
    tests: ['test/**'],
    modules: [
      { id: 'pa', source: ['pkg/a.py'] },
      { id: 'pc', source: ['pkg/collections.py'] },
      { id: 'pb', source: ['pkg/b.py'], ports: [{ id: 'pb.api', entry: ['pkg/b.py'] }] },
    ],
    connections: [
      { from: 'pa', to: 'pb.api', kind: 'calls' },
    ],
  });
  assert.deepEqual(codes(result), []);
  assert.ok(result.unjudged.some((u) => u.reason === 'absence_uncertain' && u.examples.includes('pkg/a.py:1')));
});

test('C++, multi-language and PowerShell machine loading', async (t) => {
  const { repo, git, run } = await fixture(t);
  const files = {
    // Loads in C-family, JVM, Go, Rust, Ruby, PHP, Dart, Scala, Lua, and PowerShell.
    'a/load.c': 'load("dir/c.machine.json");\n',
    'a/load.cpp': 'load("cpp.machine.json");\n',
    'a/sep.hpp': 'const char* p = "dir\\\\cpp-sep.machine.json";\n',
    'a/load.mm': 'NSString *p = @"objc.machine.json";\n',
    'a/Load.java': 'read("java.machine.json");\n',
    'a/Load.kt': 'read("kt.machine.json");\n',
    'a/load.go': 'p := `go.machine.json`\n',
    'a/load.rs': 'let p = "rs.machine.json";\n',
    'a/load.rb': "p = 'rb.machine.json'\n",
    'a/load.php': "<?php $p = 'php.machine.json';\n",
    'a/load.dart': "final p = 'dart.machine.json';\n",
    'a/Load.scala': 'val p = "scala.machine.json"\n',
    'a/load.lua': "local p = 'lua.machine.json'\n",
    'a/load.ps1': '$p = Join-Path $PSScriptRoot "ps1.machine.json"\n',
    // Not loads: comment-only lines, other module, bare stem, full path alone in ps1, unquoted mention.
    'a/cmt.cpp': '// load("cmt-cpp.machine.json");\n/* "cmt-block.machine.json" */\n',
    'a/cmt.rb': "# 'cmt-rb.machine.json'\n",
    'a/cmt.lua': "-- 'cmt-lua.machine.json'\n",
    'a/cmt.php': "<?php\n// 'cmt-php-slash.machine.json'\n# 'cmt-php-hash.machine.json'\n",
    'a/cmt.ps1': '# "cmt-ps1.machine.json"\n',
    'b/other.cpp': 'load("other-cpp.machine.json");\n',
    'a/bare.cpp': 'Load("cpp-bare");\n',
    'a/pack.ps1': '$files = @("a/ps1-pack.machine.json")\n',
    'a/unquoted.cpp': 'int x = unquoted.machine.json;\n',
    // Runtime-built name in PowerShell.
    'a/built.ps1': '$p = "$dir/$name-built.machine.json"\n',
  };
  const loaded = ['c', 'cpp', 'cpp-sep', 'objc', 'java', 'kt', 'go', 'rs', 'rb', 'php', 'dart', 'scala', 'lua', 'ps1'];
  const notLoaded = ['cmt-cpp', 'cmt-block', 'cmt-rb', 'cmt-lua', 'cmt-php-slash', 'cmt-php-hash', 'cmt-ps1',
    'other-cpp', 'cpp-bare', 'ps1-pack', 'unquoted'];
  const machines = [...loaded, ...notLoaded, 'ps1-built'].map((id) => `a/${id}.machine.json`);
  for (const file of [...machines, ...Object.keys(files)]) {
    await mkdir(path.dirname(path.join(repo, file)), { recursive: true });
    await writeFile(path.join(repo, file), files[file] ?? '{}\n');
  }
  git('add', '-A');
  const value = model();
  value.machines = machines.map((file) => ({ id: path.posix.basename(file, '.machine.json'), module: 'a', file }));
  const result = await run(value);
  assert.deepEqual(codes(result).filter((c) => c.startsWith('machine_not_loaded')),
    notLoaded.sort().map((id) => `machine_not_loaded ${id}`));
  const doubted = result.unjudged.flatMap((u) => u.examples.filter((e) => e.includes('.machine.json')).map((e) => `${u.reason} ${e}`)).sort();
  assert.deepEqual(doubted, ['computed_import a/ps1-built.machine.json (a/built.ps1)']);
});
