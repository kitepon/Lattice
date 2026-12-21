import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';

import { TODO_DASHBOARD_CODE_VERSION } from './todo-dashboard-registry.mjs';
import { englishGanttHtml } from './todo-gantt-english.mjs';

const LOOPBACK = '127.0.0.1';
const POLL_MS = 500;
const SSE_HEARTBEAT_MS = 25_000;
const SSE_STALE_MS = 62_500;
const SSE_WATCHDOG_MS = 12_500;
const HTTP_ERROR_SCHEMA = 'lattice.todo_gantt_http_error.v1';
const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const gzipAsync = promisify(gzip);

/** True when the client takes gzip (an explicit `q=0` refuses it). */
function acceptsGzip(header) {
  return String(header ?? '').split(',').some((entry) => {
    const [name, ...parameters] = entry.trim().toLowerCase().split(';').map((part) => part.trim());
    return name === 'gzip' && !parameters.some((parameter) => /^q=0(?:\.0*)?$/u.test(parameter));
  });
}

/**
 * F1/F6 (performance audit 2026-12-05): callers that ask for the same project while a call is running
 * share that call. A live change reloads every open tab at once; they used to render (and re-read the head)
 * once each. A shared render can predate a tab's request by at most one render; the page carries the head it
 * was drawn from, so the SSE comparison reloads it again if the chart moved meanwhile.
 */
function shareInFlight() {
  const running = new Map();
  return (projectId, call) => {
    if (running.has(projectId)) return running.get(projectId);
    const pending = Promise.resolve().then(call).finally(() => running.delete(projectId));
    running.set(projectId, pending);
    return pending;
  };
}

function projectPath(projectId) {
  return `/projects/${encodeURIComponent(projectId)}/`;
}

/**
 * 注入点が消えていたら黙って注入をやめない。タブが出ない理由を後から追えるように、
 * 差せなかった事実をtyped errorとして立てる（差し込み位置は描画部品の実装に依る）。
 */
function injectOnce(html, marker, replacement) {
  const at = html.indexOf(marker);
  if (at === -1 || html.indexOf(marker, at + marker.length) !== -1) {
    const error = new Error(`external pane injection point not unique: ${marker}`);
    error.code = 'EXTERNAL_PANE_INJECTION_FAILED';
    error.detail = { marker };
    throw error;
  }
  return `${html.slice(0, at)}${replacement}${html.slice(at + marker.length)}`;
}

const EXTERNAL_PANE_STYLE = '<style>.narrative-pane{display:flex;flex-direction:column}[data-right-panel="external"]{display:flex;flex:1 1 auto;min-height:0}[data-right-panel="external"]>iframe{flex:1 1 auto;width:100%;min-height:0;border:0;background:var(--surface-1)}</style>';

/**
 * 生存判定は「非空の一覧を返すこと」だけを根拠にする。Latticeは差された先が何の
 * サービスかを知らないので、payloadの意味には触らない（非空配列、または配列値の
 * プロパティが1つ以上非空）。非200・fetch失敗・空一覧はすべて概要タブのままにする。
 */
function externalPaneController(pane) {
  return `<script>(()=>{const root=document.querySelector('[data-gantt-root]');const panel=root.querySelector('[data-right-panel="external"]');const frame=panel.querySelector('iframe');const content=root.querySelector('.right-content');const button=root.querySelector('[data-show-external-pane]');const show=()=>{if(frame.getAttribute('src')===null)frame.setAttribute('src',frame.dataset.src);content.hidden=true;panel.hidden=false;button.setAttribute('aria-pressed','true');root.dataset.viewState='external';};const leave=()=>{if(root.dataset.viewState==='external')return;panel.hidden=true;content.hidden=false;button.setAttribute('aria-pressed','false');};new MutationObserver(leave).observe(root,{attributeFilter:['data-view-state']});button.addEventListener('click',show);const nonEmpty=value=>Array.isArray(value)&&value.length>0;fetch(${JSON.stringify(pane.probeUrl)},{cache:'no-store'}).then(response=>response.ok?response.json():null).then(payload=>{if(nonEmpty(payload)||(payload!==null&&typeof payload==='object'&&Object.values(payload).some(nonEmpty)))show();}).catch(()=>{});})();</script>`;
}

/**
 * projectに外部ペインが差してある時だけ、右ペインへタブ1枚とiframeを足す。
 * Latticeは題名・埋め込み先・生存probeの3つしか知らない（差す側が明示的に書く口）。
 */
function withExternalPane(html, pane) {
  const tab = `<button type="button" data-show-external-pane aria-pressed="false">${escapeHtml(pane.title)}</button>`;
  const iframe = `<section data-right-panel="external" hidden><iframe data-src="${escapeHtml(pane.url)}" title="${escapeHtml(pane.title)}"></iframe></section>`;
  return injectOnce(
    injectOnce(
      injectOnce(
        injectOnce(html, "default-src 'none'; connect-src 'self';",
          `default-src 'none'; connect-src 'self' ${pane.probeOrigin}; frame-src ${pane.frameOrigin};`),
        '</head>', `${EXTERNAL_PANE_STYLE}</head>`,
      ),
      '<button type="button" data-show-overview>概要</button>', `${tab}<button type="button" data-show-overview>概要</button>`,
    ),
    '<div class="right-content">', `${iframe}<div class="right-content">`,
  ).replace('</body>', `${externalPaneController(pane)}</body>`);
}

/**
 * F7 (Owner 2026-12-05): this page is the user's own chart on loopback, so it is just 工程表 and carries no
 * kitepon.dev text. Only a request relayed by the public hub (lattice.kitepon.dev) gets the hub's wording.
 * F2: `?lang=en` serves the page in English (the hub's /en/ links carry it); the back link keeps it.
 */
function brandHeader({ english, hub }) {
  const note = hub ? (english ? 'Public chart' : '公開工程表') : (english ? 'Chart' : '工程表');
  const root = hub ? `<a href="${english ? 'https://kitepon.dev/en' : 'https://kitepon.dev/'}">kitepon.dev</a><span aria-hidden="true">/</span>` : '';
  const back = english ? (hub ? '/en/' : '/projects/?lang=en') : '/projects/';
  return `<header class="lattice-live-brand">${root}<strong>Lattice</strong><span class="lattice-live-brand-note">${note}</span><a class="lattice-live-back" href="${back}">${english ? 'Back to list' : '一覧へ戻る'}</a></header>`;
}

function liveHtml(html, headDigest, eventsPath, externalPane = null, bannerHtml = null, surface = { english: false, hub: false }) {
  const controller = `<script>(()=>{const badge=document.createElement('div');badge.setAttribute('role','status');badge.style.cssText='position:fixed;right:12px;bottom:12px;z-index:99;padding:6px 10px;border:1px solid #d9d8d4;border-radius:4px;background:#fcfcfb;font:600 12px system-ui';badge.textContent='進捗: 接続中';document.body.append(badge);const head=${JSON.stringify(headDigest)};let lastReceipt=Date.now();let stream=null;const receive=event=>{const next=JSON.parse(event.data);if(typeof next.head_digest!=='string')return;lastReceipt=Date.now();badge.textContent='進捗: 最新';if(next.head_digest!==head){badge.textContent='進捗: 更新を反映中';location.reload();}};const connect=()=>{if(stream)stream.close();lastReceipt=Date.now();badge.textContent='進捗: 接続中';stream=new EventSource(${JSON.stringify(eventsPath)});stream.onopen=()=>{lastReceipt=Date.now();};stream.addEventListener('state',receive);stream.addEventListener('ping',receive);stream.addEventListener('lattice-error',event=>{lastReceipt=Date.now();const detail=JSON.parse(event.data);badge.textContent='進捗: エラー '+detail.code;badge.style.borderColor='#d03b3b';});stream.onerror=()=>{badge.textContent='進捗: 再接続中';};};const pause=()=>{if(stream)stream.close();stream=null;badge.textContent='進捗: 一時停止';};document.addEventListener('visibilitychange',()=>{if(document.hidden)pause();else connect();});if(document.hidden)pause();else connect();setInterval(()=>{if(!document.hidden&&Date.now()-lastReceipt>${SSE_STALE_MS})connect();},${SSE_WATCHDOG_MS});})();</script>`;
  const publicMetadata = '<meta name="description" content="Latticeで管理しているプロジェクトの依存工程と進捗を確認できます。"><meta name="theme-color" content="#f7f3ea">';
  const publicStyle = '<style>body[data-gantt-root]{grid-template-rows:auto minmax(0,1fr)}.lattice-live-brand{z-index:10;display:flex;flex-wrap:wrap;align-items:center;gap:8px;min-width:0;padding:10px 16px;border-bottom:1px solid #d8d0c5;background:#f7f3ea;color:#6c655d;font:600 12px/1.5 system-ui,-apple-system,"Hiragino Sans","Yu Gothic UI",sans-serif}.lattice-live-brand a{color:#201d19;text-decoration:none}.lattice-live-brand a:hover{color:#315cbe}.lattice-live-brand strong{color:#201d19}.lattice-live-brand-note{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.lattice-live-back{margin-left:auto!important;color:#315cbe!important;font-weight:750}@media(max-width:560px){.lattice-live-brand{padding:9px 12px}.lattice-live-brand-note{display:none}}@media(max-width:900px),(pointer:coarse){.lattice-live-brand{padding-top:0;padding-bottom:0}.lattice-live-brand a{display:inline-flex;align-items:center;min-width:44px;min-height:44px}}</style>';
  const publicHeader = brandHeader(surface);
  const live = html
    .replace("default-src 'none';", "default-src 'none'; connect-src 'self';")
    .replace('</head>', `${publicMetadata}${publicStyle}</head>`)
    .replace(/<body([^>]*)>/u, `<body$1>${bannerHtml === null ? publicHeader
      // The banner shares the header's grid row so the page's row layout is unchanged.
      : `<div>${publicHeader}${bannerHtml}</div>`}`)
    .replace('</body>', `${controller}</body>`);
  const page = externalPane === null ? live : withExternalPane(live, externalPane);
  return surface.english ? englishGanttHtml(page) : page;
}

function escapeHtml(value) {
  return String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

const LIST_COPY = Object.freeze({
  ja: Object.freeze({ title: '工程表', lead: 'この端末のLatticeが管理しているプロジェクトの工程と、いまどこまで進んでいるかを確認できます。',
    empty: 'アクティブなプロジェクトはまだありません。Latticeでプロジェクトを作ると、ここに工程表が並びます。', note: '表示内容はLatticeの記録から自動生成されます。製品の紹介や使い方はGitHubをご覧ください。',
    footer: 'Latticeで管理している工程表です。', nav: '関連リンク', query: '' }),
  en: Object.freeze({ title: 'Charts', lead: 'The projects Lattice manages on this machine, with their tasks and how far each has come.',
    empty: 'No active projects yet. Create a project with Lattice and its chart will appear here.', note: 'Generated from the Lattice records. See GitHub for what Lattice is and how to use it.',
    footer: 'Charts managed with Lattice.', nav: 'Related links', query: '?lang=en' }),
});

function dashboardHtml(projects, english = false) {
  const copy = LIST_COPY[english ? 'en' : 'ja'];
  const rows = projects.map(({ projectId, displayName }) => {
    const href = `${projectPath(projectId)}${copy.query}`;
    const projectIdentity = displayName === projectId
      ? '' : `<code>${escapeHtml(projectId)}</code>`;
    return `<li><a href="${escapeHtml(href)}"><strong>${escapeHtml(displayName)}</strong>${projectIdentity}<span aria-hidden="true">→</span></a></li>`;
  }).join('');
  const content = rows.length === 0 ? `<p>${copy.empty}</p>`
    : `<ul>${rows}</ul>`;
  return `<!doctype html><html lang="${english ? 'en' : 'ja'}"><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="description" content="${copy.lead}"><meta property="og:title" content="${copy.title} — Lattice"><meta property="og:description" content="${copy.lead}"><meta name="theme-color" content="#f7f3ea"><title>${copy.title} — Lattice</title><style>:root{color-scheme:light;--paper:#f7f3ea;--panel:#fffdf8;--ink:#201d19;--soft:#6c655d;--line:#d8d0c5;--cobalt:#315cbe;--orange:#b54012}*{box-sizing:border-box}body{min-height:100vh;margin:0;color:var(--ink);background:var(--paper);font:16px/1.7 system-ui,-apple-system,sans-serif}.shell{max-width:880px;margin:0 auto;padding:28px 22px 40px}.brand{display:flex;align-items:center;gap:9px;padding-bottom:24px;border-bottom:1px solid var(--line);font-size:.88rem}.brand a,.footer a{display:inline-flex;align-items:center;min-height:36px;color:var(--ink);font-weight:800;text-decoration:none}.brand a:hover,.footer a:hover{color:var(--cobalt)}.brand span{color:var(--soft)}main{padding:64px 0 72px}.eyebrow{margin:0 0 8px;color:var(--orange);font-size:.76rem;font-weight:800;letter-spacing:.14em}.lead{max-width:620px;margin:0 0 34px;color:var(--soft)}h1{margin:0 0 14px;font-size:clamp(2rem,6vw,3.4rem);line-height:1.12;letter-spacing:-.04em}ul{display:grid;gap:12px;margin:0;padding:0;list-style:none}li a{display:grid;grid-template-columns:minmax(0,1fr) auto auto;align-items:center;gap:20px;padding:18px 20px;border:1px solid var(--line);border-radius:12px;color:inherit;background:var(--panel);text-decoration:none;box-shadow:0 8px 28px rgba(48,39,27,.04)}li a:hover{border-color:var(--cobalt);transform:translateY(-1px)}li strong{font-size:1.04rem}li code{color:var(--soft);font-size:.78rem}li span{color:var(--cobalt);font-weight:800}.note{margin:28px 0 0;padding:16px 18px;border-left:3px solid var(--orange);color:var(--soft);background:rgba(255,253,248,.72);font-size:.88rem}.footer{display:flex;flex-wrap:wrap;justify-content:space-between;gap:16px;padding-top:20px;border-top:1px solid var(--line);color:var(--soft);font-size:.82rem}.footer nav{display:flex;gap:18px}.brand{flex-wrap:wrap}li strong,li code{overflow-wrap:anywhere}@media(max-width:560px){.shell{padding:20px 16px 32px}main{padding:44px 0 56px}li a{grid-template-columns:minmax(0,1fr) auto;padding:16px}li code{grid-column:1/-1;grid-row:2}.footer{display:block}.footer nav{margin-top:10px}}@media(max-width:900px),(pointer:coarse){.brand a,.footer a{display:inline-flex;align-items:center;min-width:44px;min-height:44px}}</style></head><body><div class="shell"><header class="brand"><strong>Lattice</strong></header><main><p class="eyebrow">LIVE DEVELOPMENT</p><h1>${copy.title}</h1><p class="lead">${copy.lead}</p>${content}<p class="note">${copy.note}</p></main><footer class="footer"><span>${copy.footer}</span><nav aria-label="${copy.nav}"><a href="https://github.com/kitepon/Lattice">GitHub</a></nav></footer></div></body></html>`;
}

// F7: the public wording and the kitepon.dev links only for a request the public hub relayed.
const NOT_FOUND_COPY = Object.freeze({
  local: Object.freeze({
    ja: Object.freeze({ project: '指定された工程表は、この端末のLatticeに登録されていないか、URLが変わった可能性があります。',
      route: '指定されたページは、この工程表にはありません。', title: 'ページが見つかりません', nav: '戻り先',
      links: [['/projects/', '工程表の一覧へ']] }),
    en: Object.freeze({ project: 'This chart is not registered with Lattice on this machine, or its URL has changed.',
      route: 'There is no such page in this chart viewer.', title: 'Page not found', nav: 'Ways back',
      links: [['/projects/?lang=en', 'Back to the chart list']] }),
  }),
  hub: Object.freeze({
    ja: Object.freeze({ project: '指定された工程表は、公開を終了したかURLが変わった可能性があります。',
      route: '指定されたページは、この公開工程表にはありません。', title: 'ページが見つかりません', nav: '戻り先',
      links: [['/projects/', '公開工程表の一覧へ'], ['https://kitepon.dev/', 'kitepon.devへ']] }),
    en: Object.freeze({ project: 'This chart is no longer published, or its URL has changed.',
      route: 'There is no such page on this public chart.', title: 'Page not found', nav: 'Ways back',
      links: [['/en/', 'Public chart list'], ['https://kitepon.dev/en', 'Back to kitepon.dev']] }),
  }),
});

function notFoundHtml(code, path, { english = false, hub = false } = {}) {
  const copy = NOT_FOUND_COPY[hub ? 'hub' : 'local'][english ? 'en' : 'ja'];
  const reason = code === 'PROJECT_NOT_FOUND' ? copy.project : copy.route;
  const root = hub ? `<a href="${english ? 'https://kitepon.dev/en' : 'https://kitepon.dev/'}">kitepon.dev</a><span aria-hidden="true">/</span>` : '';
  const links = copy.links.map(([href, label]) => `<a href="${href}">${label}</a>`).join('');
  return `<!doctype html><html lang="${english ? 'en' : 'ja'}"><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="theme-color" content="#f7f3ea"><title>${copy.title} — Lattice</title><style>:root{color-scheme:light;--paper:#f7f3ea;--panel:#fffdf8;--ink:#201d19;--soft:#6c655d;--line:#d8d0c5;--cobalt:#315cbe;--orange:#b54012}*{box-sizing:border-box}body{min-height:100vh;margin:0;color:var(--ink);background:var(--paper);font:16px/1.7 system-ui,-apple-system,"Hiragino Sans","Yu Gothic UI",sans-serif}.shell{width:min(720px,calc(100% - 32px));margin:0 auto;padding:28px 0 40px}.brand{display:flex;align-items:center;gap:9px;padding-bottom:24px;border-bottom:1px solid var(--line);font-size:.88rem}.brand a{display:inline-flex;align-items:center;min-height:36px;color:var(--ink);font-weight:800;text-decoration:none}.brand a:hover{color:var(--cobalt)}.brand span{color:var(--soft)}main{padding:clamp(64px,12vw,112px) 0}.eyebrow{margin:0 0 10px;color:var(--orange);font-size:.76rem;font-weight:800;letter-spacing:.14em}h1{margin:0 0 16px;font-size:clamp(2.1rem,7vw,4rem);line-height:1.1;letter-spacing:-.045em}p{max-width:620px;margin:0;color:var(--soft)}code{display:block;margin-top:22px;padding:12px 14px;overflow-wrap:anywhere;border:1px solid var(--line);border-radius:8px;background:var(--panel);color:var(--soft);font-size:.78rem}.actions{display:flex;flex-wrap:wrap;gap:10px;margin-top:28px}.actions a{display:inline-flex;align-items:center;min-height:44px;padding:0 16px;border:1px solid var(--line);border-radius:8px;color:var(--ink);background:var(--panel);font-weight:750;text-decoration:none}.actions a:first-child{border-color:var(--cobalt);color:#fff;background:var(--cobalt)}.actions a:hover{transform:translateY(-1px)}@media(max-width:900px),(pointer:coarse){.brand a{display:inline-flex;align-items:center;min-width:44px;min-height:44px}}</style></head><body><div class="shell"><header class="brand">${root}<strong>Lattice</strong></header><main><p class="eyebrow">404 · ${escapeHtml(code)}</p><h1>${copy.title}</h1><p>${reason}</p><code>${escapeHtml(path)}</code><nav class="actions" aria-label="${copy.nav}">${links}</nav></main></div></body></html>`;
}

function validateProject(project) {
  if (project === null || typeof project !== 'object' || Array.isArray(project)
    || typeof project.projectId !== 'string' || !PROJECT_ID.test(project.projectId)
    || typeof project.displayName !== 'string' || project.displayName.length === 0
    || project.displayName !== project.displayName.trim()
    || typeof project.render !== 'function' || typeof project.readHead !== 'function') {
    throw new TypeError('project descriptor is invalid');
  }
  return Object.freeze({
    projectId: project.projectId,
    displayName: project.displayName,
    render: project.render,
    readHead: project.readHead,
  });
}

export function createTodoGanttProjectRegistry(initialProjects = []) {
  if (!Array.isArray(initialProjects)) throw new TypeError('initialProjects must be an array');
  const entries = new Map();
  const listeners = new Set();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  const register = (project) => {
    const validated = validateProject(project);
    if (entries.has(validated.projectId)) {
      const error = new Error(`project already registered: ${validated.projectId}`);
      error.code = 'PROJECT_ALREADY_REGISTERED';
      throw error;
    }
    entries.set(validated.projectId, validated);
    notify();
    return validated;
  };
  for (const project of initialProjects) register(project);
  return Object.freeze({
    register,
    unregister(projectId) {
      const deleted = entries.delete(projectId);
      if (deleted) notify();
      return deleted;
    },
    get(projectId) { return entries.get(projectId) ?? null; },
    list() {
      return [...entries.values()].sort((left, right) => left.displayName.localeCompare(right.displayName, 'ja')
        || left.projectId.localeCompare(right.projectId, 'en'));
    },
    subscribe(listener) {
      if (typeof listener !== 'function') throw new TypeError('registry listener required');
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  });
}

const LOOPBACK_NAMES = new Set(['127.0.0.1', 'localhost', '[::1]']);

/** Host must be a loopback name with this server's own port (the sensor viewer's rule, sensor/src/ui-server/security.ts). */
function allowedLoopbackHost(host, ownPort) {
  if (typeof host !== 'string') return false;
  const match = /^(127\.0\.0\.1|localhost|\[::1\]):(\d{1,5})$/iu.exec(host);
  return match !== null && LOOPBACK_NAMES.has(match[1].toLowerCase()) && Number(match[2]) === ownPort;
}

/** No Origin is a non-browser or same-origin GET; a present Origin must itself be loopback. */
function loopbackOrigin(origin) {
  if (origin === undefined) return true;
  try {
    const { protocol, hostname } = new URL(origin);
    return protocol === 'http:' && LOOPBACK_NAMES.has(hostname.toLowerCase());
  } catch { return false; }
}

function constantTimeEqual(presented, expected) {
  if (typeof presented !== 'string') return false;
  const left = createHash('sha256').update(presented).digest();
  const right = createHash('sha256').update(expected).digest();
  return timingSafeEqual(left, right);
}

function sendEvent(response, name, id, value) {
  response.write(`id: ${id}\nevent: ${name}\ndata: ${JSON.stringify(value)}\n\n`);
}

function sendHttpError(response, status, code, path) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  response.end(`${JSON.stringify({ schema: HTTP_ERROR_SCHEMA, code, path })}\n`);
}

function sendNotFound(request, response, code, path, surface) {
  if (!String(request.headers.accept ?? '').toLowerCase().includes('text/html')) {
    sendHttpError(response, 404, code, path);
    return;
  }
  const html = notFoundHtml(code, path, surface);
  response.writeHead(404, { 'content-type': 'text/html; charset=utf-8',
    'content-length': Buffer.byteLength(html), 'cache-control': 'no-store',
    'x-content-type-options': 'nosniff' });
  response.end(html);
}

function finishRequestFailure(response, code, path) {
  try {
    if (!response.headersSent) sendHttpError(response, 500, code, path);
    else if (!response.writableEnded) response.end();
  } catch { response.destroy(); }
}

export async function startTodoGanttDashboardServer({
  registry, port = 0, redirectSingleProject = false, onShutdown = null, shutdownSecret = null,
}) {
  if (shutdownSecret !== null && (typeof shutdownSecret !== 'string' || shutdownSecret.length < 16)) {
    throw new TypeError('shutdownSecret must be a string of at least 16 characters');
  }
  if (!Number.isSafeInteger(port) || port < 0 || port > 65_535) throw new TypeError('port must be 0..65535');
  if (registry === null || typeof registry !== 'object' || typeof registry.get !== 'function'
    || typeof registry.list !== 'function') throw new TypeError('registry required');
  if (onShutdown !== null && typeof onShutdown !== 'function') throw new TypeError('onShutdown must be a function');
  if (onShutdown !== null && shutdownSecret === null) throw new TypeError('shutdownSecret required when onShutdown is set');
  const clientsByProject = new Map();
  const lastHeads = new Map();
  const lastHeartbeats = new Map();
  let eventId = 0;
  let checking = false;
  const sharedRender = shareInFlight();
  const sharedHead = shareInFlight();
  let closed = false;
  // Live page cache (Security flag: cache). One entry per (project, language, surface), valid only for the head it was
  // rendered at: a page for the public hub or another language is never served to a different asker, and a head change,
  // a removed project or close() drops every entry of the project at once.
  const pageCache = new Map();
  const pageKey = (projectId, surface) => JSON.stringify([projectId, surface.english ? 'en' : 'ja', surface.hub ? 'public-hub' : 'local']);
  const evictPages = (projectId) => {
    for (const [key, entry] of pageCache) if (entry.projectId === projectId) pageCache.delete(key);
  };
  const noteHead = (projectId, head) => {
    if (lastHeads.get(projectId) !== head) evictPages(projectId);
    lastHeads.set(projectId, head);
  };
  const reconcileClients = () => {
    const active = new Set(registry.list().map(({ projectId }) => projectId));
    for (const { projectId } of [...pageCache.values()]) if (!active.has(projectId)) evictPages(projectId);
    for (const [projectId, clients] of clientsByProject) {
      if (active.has(projectId)) continue;
      for (const client of clients) client.end();
      clientsByProject.delete(projectId);
      evictPages(projectId);
      lastHeads.delete(projectId);
      lastHeartbeats.delete(projectId);
    }
  };
  const unsubscribe = typeof registry.subscribe === 'function'
    ? registry.subscribe(reconcileClients) : () => {};
  const handleRequest = async (request, response) => {
    let requestPath = request.url ?? '/';
    try {
      const url = new URL(requestPath, `http://${LOOPBACK}`);
      requestPath = url.pathname;
      // The hub marks what it relays (bridge-hub-server.mjs); anything else is this machine's own viewer.
      const surface = { english: url.searchParams.get('lang') === 'en',
        hub: request.headers['x-lattice-surface'] === 'public-hub' };
      // SEC-164: a rebinding page reaches this port under its own Host, and a page in the user's browser
      // carries its own Origin. Neither is this machine's viewer, so neither reads charts or stops the daemon.
      if (!allowedLoopbackHost(request.headers.host, actualPort)
        || (!surface.hub && !loopbackOrigin(request.headers.origin))) {
        sendHttpError(response, 403, 'DASHBOARD_REQUEST_FORBIDDEN', requestPath);
        return;
      }
      if (url.pathname === '/__lattice/shutdown' && request.method === 'POST' && onShutdown !== null) {
        if (!constantTimeEqual(request.headers['x-lattice-shutdown-secret'], shutdownSecret)) {
          sendHttpError(response, 403, 'DASHBOARD_SHUTDOWN_FORBIDDEN', requestPath);
          return;
        }
        response.writeHead(202, { 'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
        response.end(`${JSON.stringify({ schema: 'lattice.todo_dashboard_shutdown.v1', accepted: true })}\n`);
        setImmediate(() => Promise.resolve().then(onShutdown).catch(() => {}));
        return;
      }
      if (request.method !== 'GET') {
        response.setHeader('allow', 'GET');
        sendHttpError(response, 405, 'METHOD_NOT_ALLOWED', requestPath);
        return;
      }
      if (url.pathname === '/__lattice/health') {
        response.writeHead(200, { 'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
        // `version` is the package this process loaded at startup, not the one
        // installed on disk. That difference is the whole point: it is how a
        // caller learns the daemon is serving code that has been superseded.
        response.end(`${JSON.stringify({ schema: 'lattice.todo_dashboard_health.v1', pid: process.pid,
          port: actualPort, project_ids: registry.list().map(({ projectId }) => projectId),
          version: TODO_DASHBOARD_CODE_VERSION })}\n`);
        return;
      }
      if (url.pathname === '/' || url.pathname === '/projects/') {
        const projects = registry.list();
        if (url.pathname === '/' && redirectSingleProject && projects.length === 1) {
          response.writeHead(302, { location: `${projectPath(projects[0].projectId)}${surface.english ? '?lang=en' : ''}`, 'cache-control': 'no-store' });
          response.end();
          return;
        }
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
        response.end(dashboardHtml(projects, surface.english));
        return;
      }
      const match = /^\/projects\/([^/]+)\/(events)?$/u.exec(url.pathname);
      if (match === null) {
        sendNotFound(request, response, 'ROUTE_NOT_FOUND', url.pathname, surface);
        return;
      }
      let requestedId;
      try { requestedId = decodeURIComponent(match[1]); } catch {
        sendHttpError(response, 400, 'PROJECT_ID_INVALID', url.pathname);
        return;
      }
      const project = registry.get(requestedId);
      if (project === null) {
        sendNotFound(request, response, 'PROJECT_NOT_FOUND', url.pathname, surface);
        return;
      }
      if (match[2] === 'events') {
        response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-store', connection: 'keep-alive', 'x-content-type-options': 'nosniff' });
        if (!clientsByProject.has(project.projectId)) clientsByProject.set(project.projectId, new Set());
        clientsByProject.get(project.projectId).add(response);
        request.on('close', () => clientsByProject.get(project.projectId)?.delete(response));
        try {
          const head = await sharedHead(project.projectId, project.readHead);
          noteHead(project.projectId, head);
          if (!lastHeartbeats.has(project.projectId)) lastHeartbeats.set(project.projectId, Date.now());
          sendEvent(response, 'state', ++eventId, { head_digest: head });
        } catch (error) {
          sendEvent(response, 'lattice-error', ++eventId, { code: error?.code ?? 'STORE_READ_FAILED' });
          clientsByProject.get(project.projectId)?.delete(response);
          response.end();
        }
        return;
      }
      const key = pageKey(project.projectId, surface);
      let entry = null;
      try {
        // The cached page is served only while the project's head is still the one it was drawn at (and the name is unchanged).
        const head = await sharedHead(project.projectId, project.readHead);
        const cached = pageCache.get(key);
        if (cached !== undefined && cached.head === head && cached.displayName === project.displayName) entry = cached;
      } catch { /* no current head to compare: draw the page below, which reports its own failure */ }
      if (entry === null) {
        const rendered = await sharedRender(project.projectId, () => project.render({
          projectId: project.projectId,
          displayName: project.displayName,
        }));
        noteHead(project.projectId, rendered.head_digest);
        // 外部ペイン設定は描画のたびにrender側が読み直す。差した／外した側は再起動を要さない。
        const html = liveHtml(rendered.html, rendered.head_digest,
          `${projectPath(project.projectId)}events`, rendered.external_pane ?? null,
          rendered.banner_html ?? null, surface);
        entry = { projectId: project.projectId, head: rendered.head_digest, displayName: project.displayName,
          externalPaneKey: JSON.stringify(rendered.external_pane ?? null), html, gzip: null };
      }
      // F1: the page is several MB on a large chart and about 1/20 gzipped; the hub hop is a real network.
      const compressed = acceptsGzip(request.headers['accept-encoding']);
      if (compressed) entry.gzip ??= await gzipAsync(entry.html);
      const body = compressed ? entry.gzip : entry.html;
      // Keep it only if nothing moved while it was compressed.
      if (!closed && registry.get(project.projectId) !== null && lastHeads.get(project.projectId) === entry.head) {
        pageCache.set(key, entry);
      }
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store', 'x-content-type-options': 'nosniff', vary: 'accept-encoding',
        ...(compressed ? { 'content-encoding': 'gzip' } : {}) });
      response.end(body);
    } catch (error) {
      finishRequestFailure(response, error?.code ?? 'GANTT_RENDER_FAILED', requestPath);
    }
  };
  const server = createServer((request, response) => {
    handleRequest(request, response).catch((error) => {
      finishRequestFailure(response, error?.code ?? 'GANTT_REQUEST_FAILED', request.url ?? '/');
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host: LOOPBACK, port }, resolve);
  });
  const timer = setInterval(async () => {
    if (checking) return;
    checking = true;
    try {
      reconcileClients();
      for (const project of registry.list()) {
        const clients = clientsByProject.get(project.projectId);
        if (clients === undefined || clients.size === 0) continue;
        try {
          const head = await sharedHead(project.projectId, project.readHead);
          if (lastHeads.get(project.projectId) !== head) {
            noteHead(project.projectId, head);
            for (const client of clients) sendEvent(client, 'state', ++eventId, { head_digest: head });
          }
          const now = Date.now();
          if (now - (lastHeartbeats.get(project.projectId) ?? now) >= SSE_HEARTBEAT_MS) {
            lastHeartbeats.set(project.projectId, now);
            for (const client of clients) sendEvent(client, 'ping', ++eventId, { head_digest: head });
          }
        } catch (error) {
          for (const client of clients) sendEvent(client, 'lattice-error', ++eventId,
            { code: error?.code ?? 'STORE_READ_FAILED' });
        }
      }
    } finally { checking = false; }
  }, POLL_MS);
  timer.unref();
  const address = server.address();
  const actualPort = typeof address === 'object' && address !== null ? address.port : port;
  const close = async () => {
    if (closed) return;
    closed = true;
    clearInterval(timer);
    unsubscribe();
    for (const clients of clientsByProject.values()) for (const client of clients) client.end();
    clientsByProject.clear();
    pageCache.clear();
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  };
  return Object.freeze({
    host: LOOPBACK,
    port: actualPort,
    url: `http://${LOOPBACK}:${actualPort}/`,
    projectsUrl: `http://${LOOPBACK}:${actualPort}/projects/`,
    registry,
    close,
  });
}

export async function startTodoGanttLiveServer({
  projectId, displayName = projectId, port = 0, render, readHead, onShutdown = null,
}) {
  const registry = createTodoGanttProjectRegistry([{ projectId, displayName, render, readHead }]);
  const dashboard = await startTodoGanttDashboardServer({
    registry, port, redirectSingleProject: true, onShutdown,
  });
  const path = projectPath(projectId);
  return Object.freeze({
    projectId,
    displayName,
    host: dashboard.host,
    port: dashboard.port,
    projectPath: path,
    eventsPath: `${path}events`,
    url: `http://${dashboard.host}:${dashboard.port}${path}`,
    eventsUrl: `http://${dashboard.host}:${dashboard.port}${path}events`,
    projectsUrl: dashboard.projectsUrl,
    registry,
    close: dashboard.close,
  });
}
