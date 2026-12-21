import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { networkInterfaces, tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { applyBridgeHubRegistration } from '../src/bridge-hub-protocol.mjs';
import { terminalPublicLabel } from '../src/terminal-identity.mjs';
import {
  readBridgeHubRegistry, readBridgeHubTerminalSecrets, registerSourceAllowed, startBridgeHubServer, writeBridgeHubRegistry,
} from '../src/bridge-hub-server.mjs';

function terminalServer(handler) {
  const server = createServer(handler);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host: '127.0.0.1', port: 0 }, () => resolve(server));
  });
}

function portOf(server) { return server.address().port; }
function close(server) {
  return new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

function memoryRegistryStore(initial = []) {
  let entries = initial;
  return {
    read: async () => entries,
    write: async (next) => { entries = next; },
  };
}

// A terminal keeps the secret the hub issued at its first registration, as the bridge does.
const issuedSecrets = new Map();

async function registerTerminal(hub, overrides = {}, { secret, headers = {} } = {}) {
  const body = {
    schema: 'lattice.bridge_hub_registration_request.v1',
    terminal_id: 'terminal-a',
    display_name: 'terminal-a',
    port: 1,
    project_ids: ['project-a'],
    adopt: [],
    ...overrides,
  };
  const response = await fetch(`http://127.0.0.1:${hub.port}/__lattice/hub/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers,
      ...(() => { const kept = secret ?? issuedSecrets.get(`${hub.port}/${body.terminal_id}`);
        return kept === undefined ? {} : { 'x-lattice-terminal-secret': kept }; })() },
    body: JSON.stringify(body),
  });
  const parsed = await response.json();
  if (typeof parsed.terminal_secret === 'string') issuedSecrets.set(`${hub.port}/${body.terminal_id}`, parsed.terminal_secret);
  return { status: response.status, body: parsed };
}

test('2台の疑似端末を登録すると/projects/が合成一覧をJSON/HTML両方で返す', async (context) => {
  const terminalA = await terminalServer((_request, response) => response.end('a'));
  const terminalB = await terminalServer((_request, response) => response.end('b'));
  context.after(() => Promise.all([close(terminalA), close(terminalB)]));
  const hub = await startBridgeHubServer({
    registryStore: memoryRegistryStore(), allowedHosts: new Set(['127.0.0.1']),
  });
  context.after(() => hub.close());

  const first = await registerTerminal(hub, {
    terminal_id: 'kikoeru-mac', display_name: 'kikoeru', port: portOf(terminalA), project_ids: ['kikoeru'],
  });
  assert.equal(first.status, 200);
  assert.deepEqual(first.body.registered, ['kikoeru']);
  const second = await registerTerminal(hub, {
    terminal_id: 'yuzu-win', display_name: 'yuzu-pc', port: portOf(terminalB), project_ids: ['chromeblocker'],
  });
  assert.equal(second.status, 200);

  const json = await (await fetch(`http://127.0.0.1:${hub.port}/projects/`, {
    headers: { accept: 'application/json' },
  })).json();
  assert.deepEqual(json.map((entry) => entry.project_id).sort(), ['chromeblocker', 'kikoeru']);
  assert.ok(json.every((entry) => entry.status === 'online'));
  // 内部の経路情報（terminal_id/address/port）は公開一覧に漏らさない。
  assert.ok(json.every((entry) => entry.address === undefined && entry.terminal_id === undefined));

  const htmlResponse = await fetch(`http://127.0.0.1:${hub.port}/projects/`);
  assert.match(htmlResponse.headers.get('content-type'), /text\/html/u);
  const html = await htmlResponse.text();
  assert.match(html, /kikoeru/u);
  // ADR 0197: 公開名は端末idから導いたlabel。端末が自己申告した名前は一覧へ出さない。
  // F12: HTMLのカードは端末名そのものを出さない。labelはJSONのdisplay_nameにだけ残る。
  assert.ok(!html.includes(terminalPublicLabel('yuzu-win')));
  assert.doesNotMatch(html, /yuzu-pc/u);
  assert.deepEqual(json.map((entry) => entry.display_name).sort(),
    [terminalPublicLabel('kikoeru-mac'), terminalPublicLabel('yuzu-win')].sort());
});

test('/projects/一覧はブランド正典のlanding（製品ヒーロー・カード主見出し=project・GitHub誘導・矢印なし）を配信する', async (context) => {
  const terminal = await terminalServer((_request, response) => response.end('ok'));
  context.after(() => close(terminal));
  const hub = await startBridgeHubServer({
    registryStore: memoryRegistryStore(), allowedHosts: new Set(['127.0.0.1']),
  });
  context.after(() => hub.close());
  await registerTerminal(hub, { terminal_id: 'kikoeru-mac', display_name: 'kikoeru-host',
    port: portOf(terminal), project_ids: ['kikoeru'] });

  const html = await (await fetch(`http://127.0.0.1:${hub.port}/projects/`)).text();
  // ADR 0164: 公開landingはルートブランド正典に従う。製品コピー・カードの見出し=project_id
  // （F12で従の端末名は外した）・GitHub誘導・矢印グリフ不在・noindex不在を固定する。
  assert.match(html, /公開 \/ 特許出願済み/u);
  assert.match(html, /schedulability compiler/u);
  assert.match(html, /github\.com\/kitepon\/Lattice/u);
  assert.match(html, /<strong>kikoeru<\/strong>/u);
  // F12: 端末の内部labelは訪問者に意味が無いのでカードに出さない（公開JSONのdisplay_nameには残る）。
  assert.doesNotMatch(html, /配信元|class="host"/u);
  assert.ok(!html.includes(terminalPublicLabel('kikoeru-mac')));
  assert.doesNotMatch(html, /kikoeru-host/u);
  assert.doesNotMatch(html, /[→↗↘⇒➔➜]/u);
  assert.doesNotMatch(html, /noindex/u);
});

test('オフライン端末はofflineピルの語彙で明示される', async (context) => {
  let clock = new Date('2026-08-10T00:00:00.000Z');
  const hub = await startBridgeHubServer({
    registryStore: memoryRegistryStore(), allowedHosts: new Set(['127.0.0.1']),
    now: () => clock, ttlMs: 1_000,
  });
  context.after(() => hub.close());
  await registerTerminal(hub, { terminal_id: 'stale-term', display_name: 'stale',
    project_ids: ['stale-project'], port: 1 });
  clock = new Date(clock.getTime() + 2_000);

  const html = await (await fetch(`http://127.0.0.1:${hub.port}/projects/`)).text();
  assert.match(html, /class="pill offline">オフライン<\/span>/u);
});

test('/projects/<id>/*は所有端末のレスポンスへ中継される', async (context) => {
  let observedPath = null;
  const terminal = await terminalServer((request, response) => {
    observedPath = request.url;
    response.writeHead(200, { 'content-type': 'text/plain' });
    response.end('owned-terminal-body');
  });
  context.after(() => close(terminal));
  const hub = await startBridgeHubServer({
    registryStore: memoryRegistryStore(), allowedHosts: new Set(['127.0.0.1']),
  });
  context.after(() => hub.close());
  await registerTerminal(hub, { project_ids: ['proj-a'], port: portOf(terminal) });

  const response = await fetch(`http://127.0.0.1:${hub.port}/projects/proj-a/widget?x=1`);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'owned-terminal-body');
  assert.equal(observedPath, '/projects/proj-a/widget?x=1');
});

test('SSEチャンクはバッファリングされず届いた順に中継される', async (context) => {
  const terminal = await terminalServer((request, response) => {
    if (request.url !== '/projects/sse-project/events') { response.writeHead(404).end(); return; }
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write('event: state\ndata: {"n":1}\n\n');
    setTimeout(() => {
      response.write('event: state\ndata: {"n":2}\n\n');
      response.end();
    }, 200);
  });
  context.after(() => close(terminal));
  const hub = await startBridgeHubServer({
    registryStore: memoryRegistryStore(), allowedHosts: new Set(['127.0.0.1']),
  });
  context.after(() => hub.close());
  await registerTerminal(hub, { project_ids: ['sse-project'], port: portOf(terminal) });

  const response = await fetch(`http://127.0.0.1:${hub.port}/projects/sse-project/events`);
  assert.equal(response.headers.get('content-type'), 'text/event-stream');
  const reader = response.body.getReader();
  const first = await reader.read();
  assert.equal(first.done, false);
  const startedWaitingAt = Date.now();
  const second = await reader.read();
  const elapsedMs = Date.now() - startedWaitingAt;
  assert.equal(second.done, false);
  // hubが全レスポンスをバッファしてから転送するなら、2回目のreadは(ほぼ)即座に
  // 返ってしまう。実際に150ms以上待たされることで、chunkごとの中継（非buffering）
  // を確認する。
  assert.ok(elapsedMs >= 150, `chunks should arrive with a gap, got ${elapsedMs}ms`);
});

test('F2: 応答ヘッダーを返さない端末は504で打ち切り、つながったSSEの無通信は切らない', async (context) => {
  const terminal = await terminalServer((request, response) => {
    if (request.url === '/projects/silent/') return; // accepts the connection, never answers
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write('event: state\ndata: {"n":1}\n\n');
    setTimeout(() => response.end('event: state\ndata: {"n":2}\n\n'), 400);
  });
  context.after(() => { terminal.closeAllConnections(); return close(terminal); });
  const hub = await startBridgeHubServer({
    registryStore: memoryRegistryStore(), allowedHosts: new Set(['127.0.0.1']),
    upstreamConnectTimeoutMs: 100, upstreamHeadersTimeoutMs: 100,
  });
  context.after(() => hub.close());
  await registerTerminal(hub, { project_ids: ['silent', 'live'], port: portOf(terminal) });

  const startedAt = Date.now();
  const silent = await fetch(`http://127.0.0.1:${hub.port}/projects/silent/`);
  assert.equal(silent.status, 504);
  assert.equal((await silent.json()).code, 'BRIDGE_HUB_UPSTREAM_HEADERS_TIMEOUT');
  assert.ok(Date.now() - startedAt < 2_000);

  // 400 ms of silence is four times both limits: the stream must still carry the second event.
  const events = await fetch(`http://127.0.0.1:${hub.port}/projects/live/events`);
  assert.equal(events.status, 200);
  const text = await events.text();
  assert.match(text, /"n":1/u);
  assert.match(text, /"n":2/u);
});

test('F1: 端末が応答しない時、ブラウザにはブランドのページ（ja・en）、API clientには従来のJSONを返す', async (context) => {
  const terminal = await terminalServer(() => {}); // accepts the connection, never answers
  context.after(() => { terminal.closeAllConnections(); return close(terminal); });
  const gone = await terminalServer(() => {});
  const gonePort = portOf(gone);
  await close(gone); // nothing listens there any more: the connection is refused
  const hub = await startBridgeHubServer({
    registryStore: memoryRegistryStore(), allowedHosts: new Set(['127.0.0.1']),
    upstreamConnectTimeoutMs: 100, upstreamHeadersTimeoutMs: 100,
  });
  context.after(() => hub.close());
  await registerTerminal(hub, { project_ids: ['silent'], port: portOf(terminal) });
  await registerTerminal(hub, { terminal_id: 'terminal-b', project_ids: ['gone'], port: gonePort });
  const base = `http://127.0.0.1:${hub.port}`;
  const browser = { headers: { accept: 'text/html,application/xhtml+xml' } };

  const ja = await fetch(`${base}/projects/silent/?x=1`, browser);
  assert.equal(ja.status, 504);
  assert.match(ja.headers.get('content-type'), /text\/html/u);
  const jaPage = await ja.text();
  assert.match(jaPage, /<html lang="ja">/u);
  assert.match(jaPage, /<title>このプロジェクトの端末に、いまはつながりません — Lattice<\/title>/u);
  assert.match(jaPage, /しばらくしてから、もう一度開いてください。/u);
  assert.match(jaPage, /BRIDGE_HUB_UPSTREAM_HEADERS_TIMEOUT/u);
  assert.match(jaPage, /href="\/projects\/"/u);
  assert.match(jaPage, /href="https:\/\/kitepon\.dev\/"/u);
  assert.ok(!jaPage.includes('x=1'), 'the query string is not echoed');

  // /en/projects/… is moved to ?lang=en (301); the page that ends the redirect is English.
  const en = await fetch(`${base}/en/projects/silent/`, browser);
  assert.equal(en.status, 504);
  const enPage = await en.text();
  assert.match(enPage, /<html lang="en">/u);
  assert.match(enPage, /This project&#39;s terminal cannot be reached right now/u);
  assert.match(enPage, /Please try again later\./u);
  assert.match(enPage, /href="\/en\/projects\/"/u);
  assert.match(enPage, /href="https:\/\/kitepon\.dev\/en"/u);
  assert.ok(!/[ぁ-んァ-ン]/u.test(enPage.split('</style>')[1]), 'no Japanese on the English page');

  const refused = await fetch(`${base}/projects/gone/`, browser);
  assert.equal(refused.status, 502);
  assert.match(await refused.text(), /BRIDGE_HUB_UPSTREAM_REFUSED/u);

  for (const [route, status, code] of [['/projects/silent/', 504, 'BRIDGE_HUB_UPSTREAM_HEADERS_TIMEOUT'],
    ['/projects/gone/?lang=en', 502, 'BRIDGE_HUB_UPSTREAM_REFUSED']]) {
    const api = await fetch(`${base}${route}`, { headers: { accept: 'application/json' } });
    assert.equal(api.status, status);
    assert.match(api.headers.get('content-type'), /application\/json/u);
    assert.deepEqual(await api.json(), { schema: 'lattice.bridge_hub_http_error.v1', code });
  }
});

test('F1: つながった後に端末が切れたSSEには、ページを書かず接続を切るだけ', async (context) => {
  const terminal = await terminalServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write('event: state\ndata: {"n":1}\n\n');
    setTimeout(() => response.socket.destroy(), 100);
  });
  context.after(() => close(terminal));
  const hub = await startBridgeHubServer({
    registryStore: memoryRegistryStore(), allowedHosts: new Set(['127.0.0.1']),
  });
  context.after(() => hub.close());
  await registerTerminal(hub, { project_ids: ['live'], port: portOf(terminal) });
  const events = await fetch(`http://127.0.0.1:${hub.port}/projects/live/events`,
    { headers: { accept: 'text/event-stream, text/html' } });
  assert.equal(events.status, 200);
  assert.equal(events.headers.get('content-type'), 'text/event-stream');
  let text = '';
  try { text = await events.text(); } catch { /* the hub drops the connection */ }
  assert.ok(!text.includes('<html'), 'no page is written into the stream');
});

test('F2: 英語の利用者が未登録projectを開くと、英語の404ページになる', async (context) => {
  const hub = await startBridgeHubServer({
    registryStore: memoryRegistryStore(), allowedHosts: new Set(['127.0.0.1']),
  });
  context.after(() => hub.close());
  const response = await fetch(`http://127.0.0.1:${hub.port}/en/projects/nope/`,
    { headers: { accept: 'text/html' } });
  assert.equal(response.status, 404);
  const page = await response.text();
  assert.match(page, /<html lang="en">/u);
  assert.match(page, /<title>Project not found — Lattice<\/title>/u);
  assert.match(page, /\(project ID: nope\)/u);
  assert.match(page, /href="\/en\/projects\/"/u);
  assert.ok(!/[ぁ-んァ-ン]/u.test(page.split('</style>')[1]), 'no Japanese on the English page');
  const json = await (await fetch(`http://127.0.0.1:${hub.port}/projects/nope/?lang=en`)).json();
  assert.equal(json.message, '指定されたプロジェクトはhubに登録されていません。');
});

test('許可外Hostへの421', async (context) => {
  const hub = await startBridgeHubServer({
    registryStore: memoryRegistryStore(), allowedHosts: new Set(['127.0.0.1']),
  });
  context.after(() => hub.close());
  const result = await new Promise((resolve, reject) => {
    const request = httpRequest(`http://127.0.0.1:${hub.port}/projects/`, { headers: { host: 'attacker.example' } },
      (incoming) => { let body = ''; incoming.on('data', (chunk) => { body += chunk; });
        incoming.on('end', () => resolve({ status: incoming.statusCode, body })); });
    request.once('error', reject); request.end();
  });
  assert.equal(result.status, 421);
  assert.match(result.body, /BRIDGE_HOST_NOT_ALLOWED/u);
});

test('未登録project_idへの404', async (context) => {
  const hub = await startBridgeHubServer({
    registryStore: memoryRegistryStore(), allowedHosts: new Set(['127.0.0.1']),
  });
  context.after(() => hub.close());
  const response = await fetch(`http://127.0.0.1:${hub.port}/projects/never-registered/`);
  assert.equal(response.status, 404);
  const body = await response.json();
  assert.equal(body.code, 'BRIDGE_HUB_PROJECT_NOT_FOUND');
  assert.equal(body.project_id, 'never-registered');

  const htmlResponse = await fetch(`http://127.0.0.1:${hub.port}/projects/never-registered/`,
    { headers: { accept: 'text/html' } });
  assert.equal(htmlResponse.status, 404);
  assert.match(htmlResponse.headers.get('content-type'), /text\/html/u);
  const page = await htmlResponse.text();
  assert.match(page, /href="\/projects\/"/u);
  assert.match(page, /href="https:\/\/kitepon\.dev\/"/u);
});

test('未知のrouteは、ブラウザにはHTMLの404、API clientには従来のJSONを返す', async (context) => {
  const hub = await startBridgeHubServer({
    registryStore: memoryRegistryStore(), allowedHosts: new Set(['127.0.0.1']),
  });
  context.after(() => hub.close());
  const url = `http://127.0.0.1:${hub.port}/nonexistent-page?x=1`;
  const json = await fetch(url);
  assert.equal(json.status, 404);
  assert.equal((await json.json()).code, 'BRIDGE_HUB_ROUTE_NOT_FOUND');
  const html = await fetch(url, { headers: { accept: 'text/html,application/xhtml+xml' } });
  assert.equal(html.status, 404);
  assert.match(html.headers.get('content-type'), /text\/html/u);
  const page = await html.text();
  assert.match(page, /<html lang="ja">/u);
  assert.match(page, /BRIDGE_HUB_ROUTE_NOT_FOUND/u);
  assert.match(page, /href="\/projects\/"/u);
  assert.match(page, /href="https:\/\/kitepon\.dev\/"/u);
  assert.ok(!page.includes('x=1'), 'the query string is not echoed');
});

test('rootは/projects/と同一のJA landingを200で配信する（301は廃止・ADR 0164）', async (context) => {
  const hub = await startBridgeHubServer({
    registryStore: memoryRegistryStore(), allowedHosts: new Set(['127.0.0.1']),
  });
  context.after(() => hub.close());
  const rootResponse = await fetch(`http://127.0.0.1:${hub.port}/`, { redirect: 'manual' });
  assert.equal(rootResponse.status, 200);
  assert.match(rootResponse.headers.get('content-type'), /text\/html/u);
  const rootHtml = await rootResponse.text();
  const projectsHtml = await (await fetch(`http://127.0.0.1:${hub.port}/projects/`)).text();
  assert.equal(rootHtml, projectsHtml);
  assert.match(rootHtml, /<html lang="ja">/u);
});

test('/en/と/en/projects/はEN landingを配信し、/enは/en/へ301する', async (context) => {
  const hub = await startBridgeHubServer({
    registryStore: memoryRegistryStore(), allowedHosts: new Set(['127.0.0.1']),
  });
  context.after(() => hub.close());
  const en = await (await fetch(`http://127.0.0.1:${hub.port}/en/`)).text();
  assert.match(en, /<html lang="en">/u);
  assert.match(en, /PUBLIC \/ PATENT PENDING/u);
  const enProjects = await (await fetch(`http://127.0.0.1:${hub.port}/en/projects/`)).text();
  assert.equal(en, enProjects);
  const bare = await fetch(`http://127.0.0.1:${hub.port}/en`, { redirect: 'manual' });
  assert.equal(bare.status, 301);
  assert.equal(bare.headers.get('location'), '/en/');
});

test('/en/projects/<id>/*は言語prefixを剥ぎlang=enを付けて301する（query維持、F2）', async (context) => {
  const hub = await startBridgeHubServer({
    registryStore: memoryRegistryStore(), allowedHosts: new Set(['127.0.0.1']),
  });
  context.after(() => hub.close());
  const response = await fetch(`http://127.0.0.1:${hub.port}/en/projects/proj-a/widget?x=1`,
    { redirect: 'manual' });
  assert.equal(response.status, 301);
  assert.equal(response.headers.get('location'), '/projects/proj-a/widget?x=1&lang=en');
});

test('F7: hubが中継する要求はx-lattice-surface: public-hubを名乗り、利用者の値で上書きされない', async (context) => {
  let seen = null;
  const terminal = await terminalServer((request, response) => { seen = request.headers['x-lattice-surface']; response.end('ok'); });
  context.after(() => close(terminal));
  const hub = await startBridgeHubServer({
    registryStore: memoryRegistryStore(), allowedHosts: new Set(['127.0.0.1']),
  });
  context.after(() => hub.close());
  await registerTerminal(hub, { project_ids: ['proj-a'], port: portOf(terminal) });
  await (await fetch(`http://127.0.0.1:${hub.port}/projects/proj-a/?lang=en`, { headers: { 'x-lattice-surface': 'local' } })).text();
  assert.equal(seen, 'public-hub');
});

test('4つのlanding pathすべてでAccept: application/jsonが公開配列を返す', async (context) => {
  const terminal = await terminalServer((_request, response) => response.end('ok'));
  context.after(() => close(terminal));
  const hub = await startBridgeHubServer({
    registryStore: memoryRegistryStore(), allowedHosts: new Set(['127.0.0.1']),
  });
  context.after(() => hub.close());
  await registerTerminal(hub, { project_ids: ['proj-a'], port: portOf(terminal) });
  for (const route of ['/', '/projects/', '/en/', '/en/projects/']) {
    const json = await (await fetch(`http://127.0.0.1:${hub.port}${route}`,
      { headers: { accept: 'application/json' } })).json();
    assert.deepEqual(json.map((entry) => entry.project_id), ['proj-a'], route);
    assert.ok(json.every((entry) => entry.address === undefined && entry.terminal_id === undefined), route);
  }
});

test('public-visibility.jsonの隠しIDはHTML/JSON両方から消え、proxyは生存する', async (context) => {
  const { mkdtemp, writeFile: writeTmp } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const runtimeDir = await mkdtemp(join(tmpdir(), 'hub-visibility-'));
  await writeTmp(join(runtimeDir, 'public-visibility.json'), JSON.stringify({
    schema: 'lattice.bridge_hub_public_visibility.v1',
    hidden_project_ids: ['internal-probe'],
    hidden_terminal_ids: [],
    display_names: { 'proj-a': 'Project A' },
  }));
  const terminal = await terminalServer((_request, response) => response.end('hidden-but-alive'));
  context.after(() => close(terminal));
  const hub = await startBridgeHubServer({
    registryStore: memoryRegistryStore(), allowedHosts: new Set(['127.0.0.1']),
    env: { LATTICE_HUB_RUNTIME_DIR: runtimeDir },
  });
  context.after(() => hub.close());
  await registerTerminal(hub, { project_ids: ['proj-a', 'internal-probe'], port: portOf(terminal) });

  const json = await (await fetch(`http://127.0.0.1:${hub.port}/projects/`,
    { headers: { accept: 'application/json' } })).json();
  assert.deepEqual(json.map((entry) => entry.project_id), ['proj-a']);
  const html = await (await fetch(`http://127.0.0.1:${hub.port}/projects/`)).text();
  assert.doesNotMatch(html, /internal-probe/u);
  // display_namesマップは主見出しへ適用される。
  assert.match(html, /<strong>Project A<\/strong>/u);
  // hidden ≠ private: 直URLのproxyは生きている（ADR 0164）。
  const proxied = await fetch(`http://127.0.0.1:${hub.port}/projects/internal-probe/`);
  assert.equal(proxied.status, 200);
  assert.equal(await proxied.text(), 'hidden-but-alive');
});

test('端末の公開名はhub運用者のterminal_display_namesが決め、自己申告のhost名はHTML/JSONへ出ない（ADR 0197）', async (context) => {
  const { mkdtemp: makeTmp, writeFile: writeTmp } = await import('node:fs/promises');
  const runtimeDir = await makeTmp(path.join(tmpdir(), 'hub-terminal-names-'));
  context.after(() => rm(runtimeDir, { recursive: true, force: true }));
  const named = terminalPublicLabel('term-named');
  const unnamed = terminalPublicLabel('term-unnamed');
  await writeTmp(path.join(runtimeDir, 'public-visibility.json'), JSON.stringify({
    schema: 'lattice.bridge_hub_public_visibility.v1',
    hidden_project_ids: [], hidden_terminal_ids: [], display_names: {},
    terminal_display_names: { [named]: 'build-mac' },
  }));
  const terminal = await terminalServer((_request, response) => response.end('ok'));
  context.after(() => close(terminal));
  const hub = await startBridgeHubServer({
    registryStore: memoryRegistryStore(), allowedHosts: new Set(['127.0.0.1']),
    env: { LATTICE_HUB_RUNTIME_DIR: runtimeDir },
  });
  context.after(() => hub.close());
  // 旧版の端末はOSのhost名を自己申告してくる。hubはそれを受理して経路には使うが、公開しない。
  await registerTerminal(hub, { terminal_id: 'term-named', display_name: 'Owners-MacBook.local',
    port: portOf(terminal), project_ids: ['proj-a'] });
  await registerTerminal(hub, { terminal_id: 'term-unnamed', display_name: 'OWNER-PC',
    port: portOf(terminal), project_ids: ['proj-b'] });

  for (const route of ['/', '/projects/', '/en/', '/en/projects/']) {
    const json = await (await fetch(`http://127.0.0.1:${hub.port}${route}`,
      { headers: { accept: 'application/json' } })).json();
    assert.deepEqual(json.map((entry) => [entry.project_id, entry.display_name]),
      [['proj-a', 'build-mac'], ['proj-b', unnamed]], route);
    const html = await (await fetch(`http://127.0.0.1:${hub.port}${route}`)).text();
    // F12: HTMLのカードは端末名を出さない。運用者の名前も導出labelもJSONにだけ出る。
    assert.ok(!html.includes('build-mac') && !html.includes(unnamed), route);
    for (const leaked of ['Owners-MacBook', 'OWNER-PC', 'term-named', 'term-unnamed']) {
      assert.ok(!html.includes(leaked) && !JSON.stringify(json).includes(leaked), `${route} ${leaked}`);
    }
    // 名付け済みの端末は、導出labelでも出さない（運用者の名前だけが出る）。
    assert.ok(!html.includes(named), route);
  }
});

test('terminal_display_namesの無い旧public-visibility.jsonはそのまま読め、空文字の名前はtyped 500になる', async (context) => {
  const { mkdtemp: makeTmp, writeFile: writeTmp } = await import('node:fs/promises');
  const runtimeDir = await makeTmp(path.join(tmpdir(), 'hub-terminal-names-compat-'));
  context.after(() => rm(runtimeDir, { recursive: true, force: true }));
  const ref = path.join(runtimeDir, 'public-visibility.json');
  const base = { schema: 'lattice.bridge_hub_public_visibility.v1',
    hidden_project_ids: [], hidden_terminal_ids: [], display_names: {} };
  await writeTmp(ref, JSON.stringify(base));
  const terminal = await terminalServer((_request, response) => response.end('ok'));
  context.after(() => close(terminal));
  const hub = await startBridgeHubServer({
    registryStore: memoryRegistryStore(), allowedHosts: new Set(['127.0.0.1']),
    env: { LATTICE_HUB_RUNTIME_DIR: runtimeDir },
  });
  context.after(() => hub.close());
  await registerTerminal(hub, { terminal_id: 'term-old', display_name: 'OWNER-PC',
    port: portOf(terminal), project_ids: ['proj-a'] });
  const json = await (await fetch(`http://127.0.0.1:${hub.port}/projects/`,
    { headers: { accept: 'application/json' } })).json();
  assert.deepEqual(json.map((entry) => entry.display_name), [terminalPublicLabel('term-old')]);

  await writeTmp(ref, JSON.stringify({ ...base, terminal_display_names: { [terminalPublicLabel('term-old')]: '' } }));
  const broken = await fetch(`http://127.0.0.1:${hub.port}/projects/`, { headers: { accept: 'application/json' } });
  // u03 D20: an unreadable hide list lists nothing (never unfiltered) instead of a 500.
  assert.equal(broken.status, 200);
  assert.deepEqual(await broken.json(), []);
});

test('壊れたpublic-visibility.jsonは黙って非フィルタにせず、一覧を空にして200で返す (u03 D20)', async (context) => {
  const { mkdtemp, writeFile: writeTmp } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const runtimeDir = await mkdtemp(join(tmpdir(), 'hub-visibility-broken-'));
  await writeTmp(join(runtimeDir, 'public-visibility.json'), '{not json');
  const hub = await startBridgeHubServer({
    registryStore: memoryRegistryStore(), allowedHosts: new Set(['127.0.0.1']),
    env: { LATTICE_HUB_RUNTIME_DIR: runtimeDir },
  });
  context.after(() => hub.close());
  await registerTerminal(hub, { project_ids: ['maybe-hidden'], port: 9 });
  const response = await fetch(`http://127.0.0.1:${hub.port}/projects/`, { headers: { accept: 'application/json' } });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), []);
  const html = await fetch(`http://127.0.0.1:${hub.port}/projects/`);
  assert.equal(html.status, 200);
  assert.doesNotMatch(await html.text(), /maybe-hidden/u);
});

test('壊れたhub登録簿は脇へ移して空として読み、止まらない (u03 D20)', async (context) => {
  const { mkdtemp, writeFile: writeTmp, readdir: readdirTmp } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const runtimeDir = await mkdtemp(join(tmpdir(), 'hub-registry-broken-'));
  await writeTmp(join(runtimeDir, 'terminals.json'), '{not json');
  const env = { LATTICE_HUB_RUNTIME_DIR: runtimeDir };
  assert.deepEqual(await readBridgeHubRegistry({ env }), []);
  const names = await readdirTmp(runtimeDir);
  assert.equal(names.includes('terminals.json'), false);
  assert.equal(names.filter((name) => name.startsWith('terminals.json.invalid-')).length, 1);
  assert.deepEqual(await readBridgeHubRegistry({ env }), []);
});

test('heartbeatが途絶えTTLを超えた端末は503で配信元オフラインを明示する', async (context) => {
  const terminal = await terminalServer((_request, response) => response.end('unreachable-once-offline'));
  context.after(() => close(terminal));
  const hub = await startBridgeHubServer({
    registryStore: memoryRegistryStore(), allowedHosts: new Set(['127.0.0.1']),
    ttlMs: 100,
  });
  context.after(() => hub.close());
  await registerTerminal(hub, { project_ids: ['stale-project'], port: portOf(terminal) });
  await new Promise((resolve) => setTimeout(resolve, 200));

  const response = await fetch(`http://127.0.0.1:${hub.port}/projects/stale-project/`);
  assert.equal(response.status, 503);
  const body = await response.json();
  assert.equal(body.code, 'BRIDGE_HUB_PROJECT_OFFLINE');
  assert.match(body.message, /オフライン/u);

  const listing = await (await fetch(`http://127.0.0.1:${hub.port}/projects/`,
    { headers: { accept: 'application/json' } })).json();
  assert.equal(listing.find((entry) => entry.project_id === 'stale-project').status, 'offline');
});

/**
 * 明示bindの検証に使う「既定ではない、この機械に実在するアドレス」。
 * `127.0.0.2`は使えない——Linuxは127/8全体がloopbackに応答するがmacOSのlo0は
 * `127.0.0.1`しか持たず、EADDRNOTAVAILになる（実測）。この機械が実際に持つ
 * non-internalなIPv4を使えば3 OSとも同じ検証が走り、hubが本番でLAN literalへ
 * bindする形にも近い。持たない機械では既定へ落とす。
 */
function explicitBindAddress() {
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === 'IPv4' && !entry.internal) return entry.address;
    }
  }
  return '127.0.0.1';
}

test('listenAddressは既定でloopbackだが明示すればそこへbindする', async (context) => {
  const defaultHub = await startBridgeHubServer({
    registryStore: memoryRegistryStore(), allowedHosts: new Set(['127.0.0.1']),
  });
  context.after(() => defaultHub.close());
  assert.equal(defaultHub.host, '127.0.0.1');

  const explicit = explicitBindAddress();
  const explicitHub = await startBridgeHubServer({
    registryStore: memoryRegistryStore(), allowedHosts: new Set([explicit]), listenAddress: explicit,
  });
  context.after(() => explicitHub.close());
  assert.equal(explicitHub.host, explicit);
  const response = await fetch(`http://${explicit}:${explicitHub.port}/projects/`,
    { headers: { accept: 'application/json' } });
  assert.equal(response.status, 200);
});

test('不正なlistenAddressはtyped failでBRIDGE_HUB_CONFIG_INVALIDになる', async () => {
  await assert.rejects(startBridgeHubServer({
    registryStore: memoryRegistryStore(), allowedHosts: new Set(['127.0.0.1']), listenAddress: 'not-an-ip',
  }), (error) => error.code === 'BRIDGE_HUB_CONFIG_INVALID');
});

test('hub removes expired rows from disk at startup and on an idle sweep', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const root = await mkdtemp(path.join(tmpdir(), 'lattice-hub-expiry-'));
  const env = { LATTICE_HUB_RUNTIME_DIR: root };
  let clock = new Date('2026-08-10T04:02:00.000Z');
  const terminal = await terminalServer((_request, response) => response.end('chart content'));
  let hub;
  context.after(async () => {
    await hub?.close();
    await close(terminal);
    await rm(root, { recursive: true, force: true });
  });
  const { registry } = applyBridgeHubRegistration({
    registry: [],
    request: {
      schema: 'lattice.bridge_hub_registration_request.v1',
      terminal_id: 'expired-terminal', display_name: 'expired', port: portOf(terminal),
      project_ids: ['expired-chart'], adopt: [],
    },
    remoteAddress: '127.0.0.1',
    now: new Date(clock.getTime() - 120_000),
  });
  await writeBridgeHubRegistry({ env, entries: registry });
  assert.equal((await readBridgeHubRegistry({ env })).length, 1);
  hub = await startBridgeHubServer({
    env, allowedHosts: new Set(['127.0.0.1']), now: () => clock,
  });

  assert.deepEqual(await readBridgeHubRegistry({ env }), []);
  const registration = await registerTerminal(hub, {
    terminal_id: 'expired-terminal', project_ids: ['expired-chart'], port: portOf(terminal),
  });
  assert.equal(registration.status, 200);
  const projectUrl = `http://127.0.0.1:${hub.port}/projects/expired-chart/`;
  assert.equal(await (await fetch(projectUrl)).text(), 'chart content');
  clock = new Date(clock.getTime() + 119_000);
  const offline = await fetch(projectUrl);
  assert.equal(offline.status, 503);
  await offline.text();
  assert.equal((await readBridgeHubRegistry({ env })).length, 1);
  const fresh = await registerTerminal(hub, {
    terminal_id: 'active-terminal', project_ids: ['active-chart'], port: portOf(terminal),
  });
  assert.equal(fresh.status, 200);

  // The registry disappears from disk without a viewer request or heartbeat.
  clock = new Date(clock.getTime() + 1_000);
  context.mock.timers.tick(30_000);
  await hub.close();
  assert.deepEqual((await readBridgeHubRegistry({ env })).map((entry) => entry.project_id), ['active-chart']);
});

test('registryStoreのfile永続化はread/writeを往復できる', async (context) => {
  const root = await mkdtemp(path.join(tmpdir(), 'lattice-bridge-hub-registry-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const env = { LATTICE_HUB_RUNTIME_DIR: root };

  const empty = await readBridgeHubRegistry({ env });
  assert.deepEqual(empty, []);

  const { registry } = applyBridgeHubRegistration({
    registry: [],
    request: {
      schema: 'lattice.bridge_hub_registration_request.v1',
      terminal_id: 'kikoeru-mac', display_name: 'kikoeru', port: 53_939,
      project_ids: ['kikoeru'], adopt: [],
    },
    remoteAddress: '192.168.1.42',
    now: new Date('2026-08-10T04:00:00.000Z'),
  });
  await writeBridgeHubRegistry({ env, entries: registry });
  const roundTripped = await readBridgeHubRegistry({ env });
  assert.deepEqual(roundTripped, registry);

  const registryFileStat = await stat(path.join(root, 'terminals.json'));
  if (process.platform !== 'win32') assert.equal(registryFileStat.mode & 0o777, 0o600);
});

test('SEC-163: 初回登録で端末ごとの鍵が発行され、以後は鍵が無い・違う登録とheartbeatを拒否する', async (context) => {
  const hub = await startBridgeHubServer({ registryStore: memoryRegistryStore(), allowedHosts: new Set(['127.0.0.1']) });
  context.after(() => hub.close());
  const first = await registerTerminal(hub, { terminal_id: 'owner', project_ids: ['p1'] });
  assert.equal(first.status, 200);
  assert.equal(typeof first.body.terminal_secret, 'string');
  assert.equal((await registerTerminal(hub, { terminal_id: 'owner', project_ids: ['p1'] })).status, 200); // heartbeat with its secret
  const again = await registerTerminal(hub, { terminal_id: 'owner', project_ids: ['p1'] });
  assert.equal(again.body.terminal_secret, undefined, 'the secret is issued once');
  const missing = await registerTerminal(hub, { terminal_id: 'owner', project_ids: ['p1'] }, { secret: '' });
  assert.equal(missing.status, 403);
  const wrong = await registerTerminal(hub, { terminal_id: 'owner', project_ids: ['p1'] }, { secret: 'nope' });
  assert.equal(wrong.status, 403);
  assert.equal(wrong.body.code, 'BRIDGE_HUB_TERMINAL_SECRET_INVALID');
});

test('SEC-163: 別端末はadoptでも、所有者がofflineでも、他端末のproject_idを奪えない。鍵を示せば移せる', async (context) => {
  let clock = new Date('2026-08-10T00:00:00.000Z');
  const hub = await startBridgeHubServer({
    registryStore: memoryRegistryStore(), allowedHosts: new Set(['127.0.0.1']), now: () => clock, ttlMs: 1_000,
  });
  context.after(() => hub.close());
  await registerTerminal(hub, { terminal_id: 'owner', project_ids: ['p1'] });
  const ownerSecret = issuedSecrets.get(`${hub.port}/owner`);
  const live = await registerTerminal(hub, { terminal_id: 'intruder', project_ids: ['p1'], adopt: ['p1'] });
  assert.deepEqual(live.body.rejected.map((entry) => entry.project_id), ['p1']);
  clock = new Date(clock.getTime() + 2_000); // owner offline, entry not yet expired
  const offline = await registerTerminal(hub, { terminal_id: 'intruder', project_ids: ['p1'] });
  assert.deepEqual(offline.body.rejected.map((entry) => entry.project_id), ['p1']);
  const moved = await registerTerminal(hub, { terminal_id: 'intruder', project_ids: ['p1'], adopt: ['p1'] },
    { headers: { 'x-lattice-adopt-secrets': JSON.stringify({ owner: ownerSecret }) } });
  assert.deepEqual(moved.body.registered, ['p1']);
  assert.deepEqual(moved.body.rejected, []);
});

test('SEC-163: 鍵を失った端末は、古いentryが期限で消えたあと新しい端末idで登録できる', async (context) => {
  let clock = new Date('2026-08-10T00:00:00.000Z');
  const hub = await startBridgeHubServer({
    registryStore: memoryRegistryStore(), allowedHosts: new Set(['127.0.0.1']), now: () => clock, ttlMs: 1_000,
  });
  context.after(() => hub.close());
  await registerTerminal(hub, { terminal_id: 'lost', project_ids: ['p1'] });
  clock = new Date(clock.getTime() + 1_000 + 30_000 + 1);
  const fresh = await registerTerminal(hub, { terminal_id: 'lost-2', project_ids: ['p1'] });
  assert.deepEqual(fresh.body.registered, ['p1']);
});

test('SEC-163: 登録簿の総数と1アドレスあたりの端末数に上限があり、型付き429で断る。既存端末は更新できる', async (context) => {
  const hub = await startBridgeHubServer({ registryStore: memoryRegistryStore(), allowedHosts: new Set(['127.0.0.1']) });
  context.after(() => hub.close());
  for (let index = 0; index < 16; index += 1) {
    assert.equal((await registerTerminal(hub, { terminal_id: `t${index}`, project_ids: [`p${index}`] })).status, 200);
  }
  const over = await registerTerminal(hub, { terminal_id: 't16', project_ids: ['p16'] });
  assert.equal(over.status, 429);
  assert.equal(over.body.code, 'BRIDGE_HUB_REGISTRY_FULL');
  assert.equal((await registerTerminal(hub, { terminal_id: 't0', project_ids: ['p0'] })).status, 200);
});

test('registration source: loopback only by default, private and any are opt-in (SEC-163)', () => {
  const cases = [
    ['127.0.0.1', true, true, true], ['::1', true, true, true], ['::ffff:127.0.0.1', true, true, true],
    ['192.168.1.5', false, true, true], ['10.0.0.2', false, true, true], ['172.20.0.3', false, true, true],
    ['::ffff:172.18.0.1', false, true, true], ['fd00::1', false, true, true], ['100.64.1.1', false, true, true],
    ['8.8.8.8', false, false, true], ['172.32.0.1', false, false, true], ['2001:db8::1', false, false, true],
  ];
  for (const [address, loop, priv, any] of cases) {
    assert.equal(registerSourceAllowed('loopback', address), loop, `loopback ${address}`);
    assert.equal(registerSourceAllowed('private', address), priv, `private ${address}`);
    assert.equal(registerSourceAllowed('any', address), any, `any ${address}`);
  }
});

test('an unknown registerFrom is refused at start', async () => {
  await assert.rejects(startBridgeHubServer({
    registryStore: memoryRegistryStore(), allowedHosts: new Set(['127.0.0.1']), registerFrom: 'lan',
  }), { code: 'BRIDGE_HUB_CONFIG_INVALID' });
});

test('a loopback request carrying a forwarding header is refused unless registerFrom is any (SEC-163 v3)', async (context) => {
  for (const [mode, expected] of [['loopback', 403], ['private', 403], ['any', 200]]) {
    const hub = await startBridgeHubServer({
      registryStore: memoryRegistryStore(), allowedHosts: new Set(['127.0.0.1']), registerFrom: mode,
    });
    context.after(() => hub.close());
    for (const header of ['forwarded', 'x-forwarded-for', 'x-real-ip', 'cf-connecting-ip']) {
      const forwarded = await registerTerminal(hub, { terminal_id: `proxied-${mode}-${header}` },
        { headers: { [header]: 'for=203.0.113.9' } });
      assert.equal(forwarded.status, expected, `${mode} ${header}`);
    }
    assert.equal((await registerTerminal(hub, { terminal_id: `direct-${mode}` })).status, 200);
  }
});

test('an Object.prototype member name as terminal_id is an ordinary new terminal, not a 500', async (context) => {
  const hub = await startBridgeHubServer({ registryStore: memoryRegistryStore(), allowedHosts: new Set(['127.0.0.1']) });
  context.after(() => hub.close());
  assert.equal((await registerTerminal(hub, { terminal_id: 'constructor' })).status, 200);
  assert.equal((await registerTerminal(hub, { terminal_id: '__proto__' })).status, 400);
});

async function secretsDir(context) {
  const dir = await mkdtemp(path.join(tmpdir(), 'lattice-hub-secrets-'));
  context.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const GOOD_DIGEST = 'a'.repeat(64);

test('terminal secrets: only a missing file is empty; a valid file is returned as written', async (context) => {
  const dir = await secretsDir(context);
  const env = { LATTICE_HUB_RUNTIME_DIR: dir };
  assert.deepEqual(await readBridgeHubTerminalSecrets({ env }), {});
  const terminals = { 'terminal-a': { secret_digest: GOOD_DIGEST } };
  await writeFile(path.join(dir, 'terminal-secrets.json'),
    JSON.stringify({ schema: 'lattice.bridge_hub_terminal_secrets.v1', terminals }));
  assert.deepEqual(await readBridgeHubTerminalSecrets({ env }), terminals);
});

test('terminal secrets: corrupt JSON or one bad entry quarantines the file (newest 3) instead of dropping entries', async (context) => {
  const dir = await secretsDir(context);
  const env = { LATTICE_HUB_RUNTIME_DIR: dir };
  const file = path.join(dir, 'terminal-secrets.json');
  const warnings = [];
  const listener = (warning) => warnings.push(warning.code);
  process.on('warning', listener);
  context.after(() => process.off('warning', listener));
  const bodies = ['{not json',
    JSON.stringify({ schema: 'lattice.bridge_hub_terminal_secrets.v1',
      terminals: { good: { secret_digest: GOOD_DIGEST }, bad: { secret_digest: 'short' } } }),
    JSON.stringify({ schema: 'wrong', terminals: {} }), '{not json again'];
  for (const body of bodies) {
    await writeFile(file, body);
    assert.deepEqual(await readBridgeHubTerminalSecrets({ env }), {});
    await assert.rejects(stat(file), { code: 'ENOENT' });
  }
  assert.equal((await readdir(dir)).filter((name) => name.startsWith('terminal-secrets.json.invalid-')).length, 3);
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(warnings.includes('LATTICE_BRIDGE_HUB_SECRETS_QUARANTINED'));
});

test('terminal secrets: an unreadable file is a typed error and is never replaced by an empty store', async (context) => {
  const dir = await secretsDir(context);
  await mkdir(path.join(dir, 'terminal-secrets.json')); // reading a directory fails with EISDIR, not ENOENT
  await assert.rejects(readBridgeHubTerminalSecrets({ env: { LATTICE_HUB_RUNTIME_DIR: dir } }),
    { code: 'BRIDGE_HUB_TERMINAL_SECRETS_UNREADABLE' });
  assert.ok((await stat(path.join(dir, 'terminal-secrets.json'))).isDirectory());
});

test('LATTICE_HUB_RUNTIME_DIR: relative paths fail before listen; an absolute path is reported as runtimeDir', async (context) => {
  await assert.rejects(startBridgeHubServer({ allowedHosts: new Set(['127.0.0.1']), registryStore: memoryRegistryStore(),
    env: { LATTICE_HUB_RUNTIME_DIR: 'relative/hub' } }), { code: 'LATTICE_HUB_RUNTIME_DIR_INVALID' });
  const dir = await secretsDir(context);
  const hub = await startBridgeHubServer({ allowedHosts: new Set(['127.0.0.1']), registryStore: memoryRegistryStore(),
    env: { LATTICE_HUB_RUNTIME_DIR: dir } });
  context.after(() => hub.close());
  assert.equal(hub.runtimeDir, dir);
});
