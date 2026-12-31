// Code that justifies no finding: what the comparison cannot see is unjudged, and what opens nothing needs no wire.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { compareDiagrams } from '../src/diagram-compare.mjs';

const csproj = (items = '') => `<Project Sdk="Microsoft.NET.Sdk"><ItemGroup>${items}</ItemGroup></Project>\n`;
const calls = (from, to) => ({ from, to, kind: 'calls' });

async function compare(t, files, modules, connections = []) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lattice-certainty-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  for (const [name, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(repo, name)), { recursive: true });
    await writeFile(path.join(repo, name), text);
  }
  execFileSync('git', ['-C', repo, 'init', '-q']);
  execFileSync('git', ['-C', repo, 'add', '-A']);
  const modelPath = path.join(root, 'model.json');
  await writeFile(modelPath, JSON.stringify({ schema: 'diagrams.model.v1', modules, connections }));
  const result = await compareDiagrams({ modelPath, checkout: repo });
  return { codes: result.findings.map((f) => [f.code, ...f.key].join(' ')), reasons: result.unjudged.map((u) => u.reason) };
}

const two = (entry) => [{ id: 'a', source: ['a'] }, { id: 'b', source: ['b'], ports: [{ id: 'b.p', entry: [entry] }] }];

test('C# without a project file: absence is not certain', async (t) => {
  const result = await compare(t, { 'a/A.cs': 'class A { void F() { new B(); } }\n', 'b/B.cs': 'class B { }\n' },
    two('b/B.cs'), [calls('a', 'b.p')]);
  assert.deepEqual(result.codes, []);
  assert.ok(result.reasons.includes('no_project'));
});

test('C# part to a port of a referenced project: absence is not certain', async (t) => {
  const result = await compare(t, {
    'a/A.csproj': csproj('<ProjectReference Include="..\\b\\B.csproj" />'),
    'a/ui/A.cs': 'class A { void F() { new B(); } }\n', 'b/B.csproj': csproj(), 'b/B.cs': 'public class B { }\n',
  }, [{ id: 'a', source: ['a'], parts: [{ id: 'a.ui', source: ['a/ui'] }] },
    { id: 'b', source: ['b'], ports: [{ id: 'b.p', entry: ['b/'] }] }], [calls('a.ui', 'b.p'), calls('a', 'b.p')]);
  assert.deepEqual(result.codes, []);
  assert.ok(result.reasons.includes('absence_uncertain'));
});

test('a project file in no part: any part draws it, and the part itself is not proven unused', async (t) => {
  const result = await compare(t, {
    'a/A.csproj': csproj('<ProjectReference Include="..\\b\\B.csproj" />'),
    'a/ui/A.cs': 'class A { object F() { return null; } }\n', 'b/B.csproj': csproj(), 'b/B.cs': 'public class B { }\n',
  }, [{ id: 'a', source: ['a'], parts: [{ id: 'a.ui', source: ['a/ui'] }] },
    { id: 'b', source: ['b'], ports: [{ id: 'b.p', entry: ['b/'] }] }], [calls('a.ui', 'b.p')]);
  assert.deepEqual(result.codes, []);
  assert.ok(result.reasons.includes('absence_uncertain'));
});

test('imports the comparison cannot follow leave absence uncertain', async (t) => {
  for (const [line, reason] of [
    ["import '@b/b';", 'aliased_import'], ["import '#b';", 'aliased_import'], ["import 'pkg-b/x';", 'aliased_import'],
    ["import '/app/b/b.mjs';", 'absolute_path'], ["import '../b/gone.mjs';", 'path_not_found'],
  ]) {
    const result = await compare(t, {
      'a/a.mjs': `${line}\n`, 'b/b.mjs': 'export const b = 1;\n', 'b/package.json': '{"name":"pkg-b"}\n',
      'tsconfig.json': '{ // aliases\n "compilerOptions": { "paths": { "@b/*": ["./b/*"], }, }, }\n',
    }, two('b/b.mjs'), [calls('a', 'b.p')]);
    assert.deepEqual(result.codes, [], line);
    assert.ok(result.reasons.includes(reason), line);
  }
  // A package and a built-in hide nothing: a drawn call nobody makes is still found.
  const result = await compare(t, { 'a/a.mjs': "import 'left-pad';\nimport 'node:path';\nimport 'fs';\n", 'b/b.mjs': '\n' }, two('b/b.mjs'), [calls('a', 'b.p')]);
  assert.deepEqual(result.codes, ['connection_not_in_code a b.p']);
});

test('a type-only import, a type name and an imported class named like a global open nothing', async (t) => {
  const result = await compare(t, {
    'a/types.ts': "import type { IncomingMessage } from 'node:http';\nimport { type Socket } from 'node:net';\nexport type { Server } from 'node:http';\nexport const f = (m: IncomingMessage, w: WebSocket) => m;\n",
    'a/own.mjs': "import { Worker } from './w.mjs';\nconst { EventSource } = require('./w.mjs');\nnew Worker();\nnew EventSource();\n",
    'a/w.mjs': 'export class Worker {}\nexport class EventSource {}\n',
    'a/real.ts': "import { request } from 'node:http';\nrequest('x');\n",
  }, [{ id: 'a', source: ['a'] }]);
  assert.deepEqual(result.codes, ['boundary_not_drawn a/real.ts']);
});
