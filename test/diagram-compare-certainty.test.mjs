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

async function compare(t, files, modules, connections = [], tests = []) {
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
  await writeFile(modelPath, JSON.stringify({ schema: 'diagrams.model.v1', modules, connections, tests }));
  const result = await compareDiagrams({ modelPath, checkout: repo });
  return { findings: result.findings, codes: result.findings.map((f) => [f.code, ...f.key].join(' ')), reasons: result.unjudged.map((u) => u.reason) };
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

test('an import of a connection library that can open nothing needs no wire', async (t) => {
  const sdk = '@modelcontextprotocol/sdk';
  const inert = {
    'types.mjs': `import { X } from '${sdk}/types.js';\nexport * from '${sdk}/types';\n`,
    'ajv.mjs': `import { A } from '${sdk}/validation/ajv';\nimport '${sdk}/validation/index.js';\n`,
    'isip.mjs': "import { isIP } from 'node:net';\n",
    'alias.mjs': "import { isIPv4 as connect, isIPv6 } from 'net';\n",
    'typed.ts': "import { isIP, type Socket } from 'node:net';\n",
    'export.mjs': "export { isIP } from 'node:net';\n",
    'require.cjs': "const { isIP } = require('net');\n",
  };
  const open = {
    'with.mjs': "import { connect, isIP } from 'net';\n",
    'as.mjs': "import { connect as isIP } from 'net';\n",
    'default.mjs': "import net, { isIP } from 'net';\n",
    'namespace.mjs': "import * as net from 'net';\n",
    'side.mjs': "import 'net';\n",
    'star.mjs': "export * from 'net';\n",
    'dynamic.mjs': "await import('net');\n",
    'client.mjs': `import { Client } from '${sdk}/client/index.js';\n`,
    'server.mjs': `import { Server } from '${sdk}/server/index.js';\n`,
    'mixed.mjs': `import { X } from '${sdk}/types.js';\nimport { Client } from '${sdk}/client/index.js';\n`,
    'mixed-net.mjs': "import { isIP } from 'net';\nimport { connect } from 'net';\n",
  };
  const files = Object.fromEntries(Object.entries({ ...inert, ...open }).map(([name, text]) => [`a/${name}`, text]));
  const result = await compare(t, files, [{ id: 'a', source: ['a'] }]);
  assert.deepEqual(result.codes.sort(), Object.keys(open).map((file) => `boundary_not_drawn a/${file}`).sort());
});

test('inert net/tls forms (rules 1-4) pass while escapes, errors and non-inert members stay reported', async (t) => {
  const inert = {
    // Repro shapes: LiveTR, License-DB net, License-DB tls.
    'livetr-net.js': "import net from 'net';\nexport const ok = (x) => net.isIPv6(x) || net.isIPv4(x) || net.isIP(x);\n",
    'licensedb-net.js': "import net from 'node:net';\nexport const ok = (x) => net.isIP(x);\n",
    'licensedb-tls.mjs': "import tls from 'node:tls';\nexport const list = () => [tls.rootCertificates, tls.getCACertificates('default')];\n",
    'net-ns.mjs': "import * as net from 'node:net';\nexport const ok = (x) => net?.isIP(x);\n",
    'tls-named.mjs': "import { rootCertificates, getCACertificates } from 'node:tls';\nexport const list = () => [rootCertificates, getCACertificates('default')];\n",
    'tls-ns.mjs': "import * as tls from 'tls';\nexport const list = () => tls.rootCertificates;\n",
    'combined-type.ts': "import net, { type Socket } from 'node:net';\nexport const ok = (x: string) => net.isIP(x);\n",
    'combined-val.mjs': "import net, { isIP } from 'node:net';\nexport const ok = (x) => isIP(x) || net.isIPv4(x);\n",
    'req-destruct.cjs': "const { isIP, isIPv4: v4 } = require('node:net');\nexport const ok = (x) => isIP(x) || v4(x);\n",
    'req-default-val.cjs': "const { isIP = () => 0 } = require('net');\nexport const ok = (x) => isIP(x);\n",
    'req-export-destruct.mjs': "export const { isIP } = require('node:net');\n",
    'req-member.cjs': "export const ok = (x) => require('node:net').isIP(x);\n",
    'req-whole.cjs': "const net = require('net');\nexport const ok = (x) => net.isIP(x);\n",
    'net-comment.mjs': "import net from 'net';\n// net.connect(80)\nconst s = 'net.createServer()';\nexport const ok = (x) => net.isIP(x) && s.length > 0;\n",
  };
  const open = {
    'net-unused.mjs': "import net from 'net';\nexport const x = 1;\n",
    'tls-unused.mjs': "import * as tls from 'node:tls';\nexport const x = 1;\n",
    'combined-unused-m.mjs': "import net, { isIP } from 'node:net';\nexport const ok = (x) => isIP(x);\n",
    'req-whole-export.mjs': "export const net = require('net');\nexport const ok = (x) => net.isIP(x);\n",
    'req-whole-unused.cjs': "const net = require('net');\nexport const x = 1;\n",
    'req-empty.cjs': "const {} = require('net');\n",
    'esm-empty.mjs': "import {} from 'net';\n",
    'req-rest.cjs': "const { isIP, ...rest } = require('net');\n",
    'req-string-key.cjs': "const { 'connect': isIP } = require('node:net');\n",
    'esm-string-key.mjs': "import { 'connect' as isIP } from 'node:net';\n",
    'req-computed-key.cjs': "const k = 'isIP';\nconst { [k]: fn } = require('net');\n",
    'req-two-args.cjs': "const { isIP } = require('net', 1);\n",
    'req-await.mjs': "const { isIP } = await require('net');\n",
    'req-member-await.mjs': "const x = (await require('net')).isIP;\n",
    'dynamic-destruct.mjs': "const { isIP } = await import('net');\n",
    'net-connect.mjs': "import net from 'net';\nexport const ok = (x) => net.isIP(x) || net.connect(80);\n",
    'tls-connect.mjs': "import tls from 'node:tls';\nexport const ok = () => [tls.rootCertificates, tls.connect(443)];\n",
    'tls-create-server.mjs': "import tls from 'node:tls';\nexport const ok = () => tls.createServer();\n",
    'tls-set-ca.mjs': "import { setDefaultCACertificates } from 'node:tls';\nexport const ok = (x) => setDefaultCACertificates(x);\n",
    'net-computed.mjs': "import net from 'net';\nexport const ok = (k) => net[k]();\n",
    'net-escape-arg.mjs': "import net from 'net';\nexport const ok = (f) => f(net);\n",
    'net-escape-return.mjs': "import net from 'net';\nexport const ok = () => net;\n",
    'net-escape-export.mjs': "import net from 'net';\nexport default net;\n",
    'net-escape-export-named.mjs': "import net from 'net';\nexport { net };\n",
    'net-escape-shorthand.mjs': "import net from 'net';\nexport const obj = { net };\n",
    'net-destructure.mjs': "import net from 'net';\nconst { isIP } = net;\nexport const ok = (x) => isIP(x);\n",
    'net-assign-prop.mjs': "import net from 'net';\nnet.isIP = () => 0;\n",
    'net-shadow-param.mjs': "import net from 'net';\nexport const f = ({ net }) => net;\nexport const ok = (x) => net.isIP(x);\n",
    'net-parse-error.mjs': "import net from 'net';\nexport const ok = (x) => net.isIP(x);\nfunction (\n",
    'tls-named-mixed.mjs': "import { getCACertificates, connect } from 'node:tls';\nexport const ok = () => [getCACertificates('default'), connect(443)];\n",
  };
  const files = Object.fromEntries(Object.entries({ ...inert, ...open }).map(([name, text]) => [`a/${name}`, text]));
  const result = await compare(t, files, [{ id: 'a', source: ['a'] }]);
  assert.deepEqual(result.codes.sort(), Object.keys(open).map((file) => `boundary_not_drawn a/${file}`).sort());
});

test('only a value the file imports or declares hides a global, never a member or a type', async (t) => {
  const result = await compare(t, {
    'a/method.mjs': 'export class Client { async fetch(url) { return fetch(url); } }\n',
    'a/object.mjs': 'export default { async fetch(request) { return fetch(request); } };\n',
    'a/qualified.mjs': 'export function fetch(url) { return globalThis.fetch(url); }\n',
    'a/window.mjs': 'export const WebSocket = (url) => new window.WebSocket(url);\n',
    'a/interface.ts': 'interface Worker { id: string }\nnew Worker("w.js");\n',
    'a/types.ts': "import type { EventSource } from './t';\nnew EventSource('/e');\n",
    'a/mixed.ts': "import { type Worker, x } from './t';\nnew Worker(x);\n",
    'a/t.ts': 'export type EventSource = string;\nexport type Worker = string;\nexport const x = "";\n',
    'a/own.mjs': 'function fetch(u) { return u; }\nfetch(1);\n',
    'a/member.mjs': 'export class C { go(o) { this.fetch(); o.fetch(); new o.Worker(); } }\n',
  }, [{ id: 'a', source: ['a'] }]);
  assert.deepEqual(result.codes.sort(), ['interface.ts', 'method.mjs', 'mixed.ts', 'object.mjs', 'qualified.mjs', 'types.ts', 'window.mjs']
    .map((file) => 'boundary_not_drawn a/' + file));
});

test('tsconfig variants and baseUrl names are aliases', async (t) => {
  for (const [line, config] of [
    ["import '@b/b';", { 'tsconfig.base.json': '{"compilerOptions":{"paths":{"@b/*":["./b/*"]}}}' }],
    ["import 'b/b';", { 'jsconfig.app.json': '{"compilerOptions":{"baseUrl":"."}}' }],
    ["import 'lib';", { 'a/tsconfig.json': '{"compilerOptions":{"baseUrl":"../b"}}', 'b/lib/index.ts': '\n' }],
  ]) {
    const result = await compare(t, { 'a/a.mjs': line + '\n', 'b/b.mjs': '\n', ...config }, two('b/b.mjs'), [calls('a', 'b.p')]);
    assert.deepEqual(result.codes, [], line);
    assert.ok(result.reasons.includes('aliased_import'), line);
  }
});

test('an anchor in a file that tests leaves out says so', async (t) => {
  const result = await compare(t, { 'b/b.mjs': '\n', 'b/b.test.mjs': 'export function f() {}\n' },
    [{ id: 'b', source: ['b'], ports: [{ id: 'b.p', entry: ['b/b.test.mjs#f', 'b/b.test.mjs', 'b/gone.mjs'] }] }], [], ['**/*.test.mjs']);
  const text = Object.fromEntries(result.findings.map((f) => [f.key[1], f.detail + ' | ' + f.write]));
  for (const entry of ['b/b.test.mjs#f', 'b/b.test.mjs']) {
    assert.match(text[entry], /test file, which is not compared/u);
    assert.doesNotMatch(text[entry], /does not exist/u);
  }
  assert.match(text['b/gone.mjs'], /does not exist/u);
});
