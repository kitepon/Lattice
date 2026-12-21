/**
 * Bridge hub HTTP server (bh2) — the multi-terminal aggregator that fronts
 * several `lattice bridge` instances behind a single public origin.
 *
 * This module wires I/O (sockets, disk, the clock) around the pure contract
 * in `bridge-hub-protocol.mjs` (bh1). It does not reinvent registration,
 * heartbeat, staleness, or conflict semantics — it only supplies the parts
 * the contract deliberately does not own: an HTTP surface, a locked file
 * store, and a reverse proxy to the owning terminal's bridge.
 *
 * Endpoints:
 * - `POST /__lattice/hub/register` — a terminal's registration/heartbeat call.
 * - `GET /projects/` — the aggregate listing across all registered terminals.
 * - `* /projects/<project_id>/*` — reverse proxy to the owning terminal's
 *   bridge, or a typed 404/503 when the project is unknown or offline.
 *
 * Safety posture mirrors `bridge-server.mjs` (Host allow-list, hop-by-hop
 * header stripping, Forwarded header regeneration, origin-form request
 * target validation, streaming proxy via `.pipe()` so SSE is never
 * buffered) without importing from it — `bridge-server.mjs` is owned by a
 * concurrent task and this module must not couple to it mid-flight.
 */

import { createServer, request as httpRequest } from 'node:http';
import { isIP } from 'node:net';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { homedir } from 'node:os';
import {
  mkdir, open, readdir, readFile, rename, rm, stat, writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { domainToASCII } from 'node:url';

import {
  applyBridgeHubRegistration, BRIDGE_HUB_HEARTBEAT_INTERVAL_MS, BRIDGE_HUB_HEARTBEAT_TTL_MS, BridgeHubProtocolError,
  projectBridgeHubRegistry, validateBridgeHubRegistryEntry,
} from './bridge-hub-protocol.mjs';
import { renderBridgeHubLanding, renderBridgeHubNotice } from './bridge-hub-landing.mjs';
import { terminalPublicLabel } from './terminal-identity.mjs';

const LOOPBACK = '127.0.0.1';

/** Who may POST /__lattice/hub/register: 'loopback' (default), 'private' (+ private-network), 'any'. */
const REGISTER_SOURCES = new Set(['loopback', 'private', 'any']);

function sourceClass(address) {
  const a = address.toLowerCase().replace(/^::ffff:/, '');
  if (a === '::1' || /^127\./.test(a)) return 'loopback';
  if (/^(10\.|192\.168\.|169\.254\.)/.test(a) || /^172\.(1[6-9]|2\d|3[01])\./.test(a)
    || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(a) || /^(f[cd]|fe[89ab])/.test(a)) return 'private';
  return 'public';
}

// A same-host reverse proxy or tunnel makes outside callers look like loopback; its forwarding headers give it away.
const FORWARDING_HEADERS = ['forwarded', 'x-forwarded-for', 'x-real-ip', 'cf-connecting-ip'];
const isForwarded = (headers) => FORWARDING_HEADERS.some((name) => headers[name] !== undefined);
const own = (table, key) => (key !== null && Object.hasOwn(table, key) ? table[key] : undefined);

export function registerSourceAllowed(mode, address) {
  if (mode === 'any') return true;
  const cls = sourceClass(address);
  return cls === 'loopback' || (mode === 'private' && cls === 'private');
}
const HUB_HTTP_ERROR_SCHEMA = 'lattice.bridge_hub_http_error.v1';
const HUB_REGISTRY_DOCUMENT_SCHEMA = 'lattice.bridge_hub_registry_document.v1';
const HUB_PUBLIC_PROJECT_SCHEMA = 'lattice.bridge_hub_public_project.v1';
const HUB_PUBLIC_VISIBILITY_SCHEMA = 'lattice.bridge_hub_public_visibility.v1';
const MAX_REGISTRATION_BODY_BYTES = 65_536;
// SEC-163: the registry is read and parsed on every public GET, so its size is bounded. A terminal that is
// already registered may keep refreshing; a new one is refused (typed 429) until expiry frees room.
// Protects the registry file from being overwritten/evicted by unauthenticated registration floods; entries also expire by TTL, so the hub leaves the full state on its own.
export const MAX_HUB_REGISTRY_ENTRIES = 4_096;
export const MAX_HUB_TERMINALS = 256;
export const MAX_HUB_TERMINALS_PER_ADDRESS = 16;
const HUB_SECRETS_DOCUMENT_SCHEMA = 'lattice.bridge_hub_terminal_secrets.v1';
export const TERMINAL_SECRET_HEADER = 'x-lattice-terminal-secret';
// A JSON object {terminal_id: secret}: proof of the owners whose ids this call takes over (adopt, offline reclaim).
export const ADOPT_SECRETS_HEADER = 'x-lattice-adopt-secrets';
const LOCK_ATTEMPTS = 240;
const LOCK_WAIT_MS = 25;
const LOCK_STALE_MS = 30_000;
const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store',
  'x-content-type-options': 'nosniff' };
const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade',
]);
const UNTRUSTED_CLIENT_IP_HEADERS = new Set([
  'cf-connecting-ip', 'client-ip', 'fastly-client-ip', 'true-client-ip',
  'x-cluster-client-ip', 'x-proxyuser-ip',
]);
const PROJECT_ROUTE = /^\/projects\/([^/]+)(?:\/.*)?$/u;
// F2 (performance audit 2026-12-05): a terminal that sleeps or changes address inside the 90 s heartbeat window
// used to hold the visitor until the OS SYN timeout (~130 s). Both limits end before the upstream sends its
// headers; once it has, the body (the SSE `/events` stream included) is never timed out.
const UPSTREAM_CONNECT_TIMEOUT_MS = 3_000;
const UPSTREAM_HEADERS_TIMEOUT_MS = 30_000;

export class BridgeHubServerError extends Error {
  constructor(code, message, detail = undefined, cause = undefined) {
    super(message, { cause });
    this.name = 'BridgeHubServerError';
    this.code = code;
    if (detail !== undefined) this.detail = detail;
  }
}

// --- Host allow-list validation (equivalent to bridge-server.mjs's
// validatedRequestHost/normalizeBridgeAllowedHost, reimplemented locally so
// this module does not depend on a file a concurrent task is editing). ---

function normalizeHubAllowedHost(value) {
  if (typeof value !== 'string' || value.length === 0 || value !== value.trim()) {
    throw new BridgeHubServerError('BRIDGE_HOST_INVALID', 'allowed host is invalid');
  }
  if (isIP(value) !== 0) return value.toLowerCase();
  const withoutDot = value.endsWith('.') ? value.slice(0, -1) : value;
  const ascii = domainToASCII(withoutDot).toLowerCase();
  if (ascii.length === 0 || ascii.length > 253
    || !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/u.test(ascii)
    || ascii.split('.').some((label) => label.length === 0 || label.length > 63
      || label.startsWith('-') || label.endsWith('-'))) {
    throw new BridgeHubServerError('BRIDGE_HOST_INVALID', 'allowed host is invalid');
  }
  return ascii;
}

function validatedHubHost(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512
    || /[\s\\/@,]/u.test(value)) {
    throw new BridgeHubServerError('BRIDGE_HOST_INVALID', 'request Host is invalid');
  }
  let parsed;
  try { parsed = new URL(`http://${value}`); } catch {
    throw new BridgeHubServerError('BRIDGE_HOST_INVALID', 'request Host is invalid');
  }
  if (parsed.username !== '' || parsed.password !== '' || parsed.pathname !== '/'
    || parsed.search !== '' || parsed.hash !== '') {
    throw new BridgeHubServerError('BRIDGE_HOST_INVALID', 'request Host is invalid');
  }
  const rawHostname = parsed.hostname.startsWith('[') && parsed.hostname.endsWith(']')
    ? parsed.hostname.slice(1, -1) : parsed.hostname;
  const hostname = normalizeHubAllowedHost(rawHostname);
  const authorityHost = hostname.includes(':') ? `[${hostname}]` : hostname;
  return { hostname, authority: parsed.port === '' ? authorityHost : `${authorityHost}:${parsed.port}` };
}

// --- Origin-form request-target validation (equivalent to bridge-server.mjs's
// upstreamUrl guard against absolute-form targets, encoded path bytes, and
// dot-segment escapes). Applied to every route, not only the proxy path. ---

function validatedHubRequestTarget(requestUrl) {
  if (typeof requestUrl !== 'string' || requestUrl.includes('#') || !/^\/(?!\/)[^\s]*$/u.test(requestUrl)) {
    throw new BridgeHubServerError('BRIDGE_HUB_REQUEST_TARGET_INVALID', 'hub requires an origin-form request target');
  }
  const rawPath = requestUrl.split('?', 1)[0];
  if (rawPath.includes('\\') || rawPath.includes('%')) {
    throw new BridgeHubServerError('BRIDGE_HUB_REQUEST_TARGET_INVALID',
      'hub request target contains encoded path bytes or a backslash');
  }
  if (rawPath.split('/').some((segment) => segment === '.' || segment === '..')) {
    throw new BridgeHubServerError('BRIDGE_HUB_REQUEST_TARGET_INVALID', 'hub request target contains a dot segment');
  }
  return requestUrl;
}

// --- Proxy header handling (equivalent to bridge-server.mjs's
// forwardHeaders/forwardedHeaders: strip hop-by-hop and untrusted
// client-ip headers, then regenerate Forwarded/X-Forwarded-* from the
// connection hub itself observed). ---

function hubConnectionTokens(headers) {
  const value = headers.connection;
  return new Set((Array.isArray(value) ? value.join(',') : value ?? '')
    .split(',').map((entry) => entry.trim().toLowerCase()).filter(Boolean));
}

function hubForwardHeaders(headers) {
  const nominated = hubConnectionTokens(headers);
  return Object.fromEntries(Object.entries(headers)
    .filter(([name, value]) => value !== undefined && name !== 'host'
      && name.toLowerCase() !== 'forwarded' && name.toLowerCase() !== 'x-real-ip'
      && !name.toLowerCase().startsWith('x-forwarded-')
      && !UNTRUSTED_CLIENT_IP_HEADERS.has(name.toLowerCase())
      && !HOP_BY_HOP.has(name.toLowerCase()) && !nominated.has(name.toLowerCase())));
}

function hubForwardedHeaders(incoming, host) {
  const remote = incoming.socket.remoteAddress ?? 'unknown';
  const forwardedFor = remote.includes(':') ? `"[${remote}]"` : remote;
  return {
    forwarded: `for=${forwardedFor};host="${host.authority}";proto=http`,
    'x-forwarded-for': remote,
    'x-forwarded-host': host.authority,
    'x-forwarded-proto': 'http',
    'x-real-ip': remote,
  };
}

// --- Response rendering. /projects/ listing negotiates JSON on an explicit
// `Accept: application/json` and defaults to HTML (spec: humans browsing the
// index). The per-project 404/503 negotiate the other way — JSON unless
// `Accept` explicitly asks for text/html — matching todo-gantt-live.mjs's
// notFoundHtml convention, since a bridge/monitoring client is the more
// likely caller there. ---

function respondError(response, status, code, detail = null) {
  if (response.headersSent) { response.destroy(); return; }
  const body = detail === null ? { schema: HUB_HTTP_ERROR_SCHEMA, code } : { schema: HUB_HTTP_ERROR_SCHEMA, code, detail };
  response.writeHead(status, JSON_HEADERS);
  response.end(`${JSON.stringify(body)}\n`);
}

// The landing renderer lives in bridge-hub-landing.mjs (ADR 0164: the hub
// landing is the public product face; the room-2474 "stay identical to
// dashboardHtml" constraint is superseded by that ADR).

function respondHubHtml(response, status, html) {
  response.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store',
    'x-content-type-options': 'nosniff' });
  response.end(html);
}

// What the branded page says, per language. The JSON `message` keeps the Japanese text.
const HUB_NOTICE_TEXT = Object.freeze({
  ja: Object.freeze({
    routeNotFound: ['ページが見つかりません', '指定されたページは、この公開工程表にはありません。'],
    projectNotFound: ['プロジェクトが見つかりません', '指定されたプロジェクトはhubに登録されていません。'],
    projectOffline: ['プロジェクトは現在オフラインです',
      '配信元の端末が現在オフラインです。heartbeatの再送または端末の起動状態を確認してください。'],
    upstream: ['このプロジェクトの端末に、いまはつながりません',
      '配信元の端末から応答がありません。しばらくしてから、もう一度開いてください。'],
    projectId: (id) => `（プロジェクトID: ${id}）`,
  }),
  en: Object.freeze({
    routeNotFound: ['Page not found', 'This public plan has no page at that address.'],
    projectNotFound: ['Project not found', 'No project with this ID is registered on the hub.'],
    projectOffline: ['This project is offline',
      'The terminal that serves this project is offline right now. Check that it is running and sending its heartbeat.'],
    upstream: ["This project's terminal cannot be reached right now",
      'The terminal that serves this project is not answering. Please try again later.'],
    projectId: (id) => ` (project ID: ${id})`,
  }),
});

function wantsHtml(incoming) {
  return String(incoming.headers.accept ?? '').toLowerCase().includes('text/html');
}

// English under /en/ or with ?lang=en, the same switch the viewer and the landing use (F2).
function requestLang(requestUrl) {
  const url = new URL(requestUrl, 'http://hub.invalid');
  return url.pathname.startsWith('/en/') || url.searchParams.get('lang') === 'en' ? 'en' : 'ja';
}

function respondNotice(response, status, code, requestUrl, [title, message]) {
  respondHubHtml(response, status, renderBridgeHubNotice({ status, code, title, message,
    requestPath: requestUrl.split('?', 1)[0], lang: requestLang(requestUrl) }));
}

// A browser gets the branded page with a way back (docs/00_product-contract.md); every other
// client keeps the JSON error.
function respondRouteNotFound(incoming, response, requestUrl) {
  if (!wantsHtml(incoming)) {
    respondError(response, 404, 'BRIDGE_HUB_ROUTE_NOT_FOUND');
    return;
  }
  respondNotice(response, 404, 'BRIDGE_HUB_ROUTE_NOT_FOUND', requestUrl,
    HUB_NOTICE_TEXT[requestLang(requestUrl)].routeNotFound);
}

function respondProjectStatus(incoming, response, status, code, projectId, requestUrl) {
  const key = status === 404 ? 'projectNotFound' : 'projectOffline';
  if (!wantsHtml(incoming)) {
    response.writeHead(status, JSON_HEADERS);
    response.end(`${JSON.stringify({ schema: HUB_HTTP_ERROR_SCHEMA, code, project_id: projectId,
      message: HUB_NOTICE_TEXT.ja[key][1] })}\n`);
    return;
  }
  const text = HUB_NOTICE_TEXT[requestLang(requestUrl)];
  respondNotice(response, status, code, requestUrl, [text[key][0], `${text[key][1]}${text.projectId(projectId)}`]);
}

// F1 (UX re-check 2026-12-06): the terminal went away before answering. Once the upstream has sent
// headers (an SSE stream included) respondError only drops the connection; no page is written.
function respondUpstreamError(incoming, response, status, code, requestUrl) {
  if (response.headersSent || !wantsHtml(incoming)) {
    respondError(response, status, code);
    return;
  }
  respondNotice(response, status, code, requestUrl, HUB_NOTICE_TEXT[requestLang(requestUrl)].upstream);
}

// Registration and expiry share the read -> apply -> write critical section
// so a sweep cannot erase a heartbeat it has not seen. File durability is
// owned by writeBridgeHubRegistry below.

function createMutex() {
  let queue = Promise.resolve();
  return (task) => {
    const run = queue.then(task, task);
    queue = run.then(() => {}, () => {});
    return run;
  };
}

function readRequestBody(incoming, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const onData = (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        incoming.off('data', onData);
        incoming.resume();
        reject(new BridgeHubServerError('BRIDGE_HUB_REQUEST_BODY_TOO_LARGE', 'registration request body exceeds limit'));
        return;
      }
      chunks.push(chunk);
    };
    incoming.on('data', onData);
    incoming.once('end', () => { if (!settled) { settled = true; resolve(Buffer.concat(chunks)); } });
    incoming.once('error', (error) => { if (!settled) { settled = true; reject(error); } });
  });
}

// === File-based registry persistence ===
// Mirrors todo-dashboard-registry.mjs's withLock/atomicJson pattern
// (temp-file write + rename, 0600 mode, PID-liveness lock with stale
// takeover) without importing it — that module's `withLock` is private, and
// this hub registry lives in its own runtime directory keyed by
// LATTICE_HUB_RUNTIME_DIR rather than LATTICE_DASHBOARD_RUNTIME_DIR.

function hubRuntimeDir(env) {
  const configured = env.LATTICE_HUB_RUNTIME_DIR;
  if (configured === undefined || configured === '') return path.join(homedir(), '.lattice', 'hub');
  // A relative path would read the wrong directory and miss public-visibility.json (hidden projects exposed).
  if (typeof configured !== 'string' || !path.isAbsolute(configured)) {
    throw new BridgeHubServerError('LATTICE_HUB_RUNTIME_DIR_INVALID', 'LATTICE_HUB_RUNTIME_DIR must be an absolute path');
  }
  return configured;
}

function hubRuntimePaths(env) {
  const root = hubRuntimeDir(env);
  return {
    root,
    registry: path.join(root, 'terminals.json'),
    lock: path.join(root, 'registry.lock'),
    secrets: path.join(root, 'terminal-secrets.json'),
    visibility: path.join(root, 'public-visibility.json'),
  };
}

async function readJsonDocument(ref, missing) {
  let bytes;
  try { bytes = await readFile(ref, 'utf8'); } catch (error) {
    if (error?.code === 'ENOENT') return missing;
    throw error;
  }
  try { return JSON.parse(bytes); } catch {
    throw new BridgeHubServerError('BRIDGE_HUB_REGISTRY_FILE_INVALID', `hub registry JSON is invalid: ${ref}`);
  }
}

async function atomicJson(ref, value) {
  const temporary = `${ref}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  await rename(temporary, ref);
}

async function withFileLock(lockRef, action) {
  for (let attempt = 0; attempt < LOCK_ATTEMPTS; attempt += 1) {
    let handle;
    try {
      handle = await open(lockRef, 'wx', 0o600);
      await handle.writeFile(`${JSON.stringify({ pid: process.pid, created_at: new Date().toISOString() })}\n`);
      try { return await action(); } finally {
        await handle.close();
        await rm(lockRef, { force: true });
      }
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      try {
        const lock = JSON.parse(await readFile(lockRef, 'utf8'));
        let alive = Number.isSafeInteger(lock.pid) && lock.pid > 0;
        if (alive) { try { process.kill(lock.pid, 0); } catch { alive = false; } }
        if (!alive || Date.now() - Date.parse(lock.created_at) > LOCK_STALE_MS) {
          await rm(lockRef, { force: true });
          continue;
        }
      } catch (lockError) {
        if (lockError?.code === 'ENOENT') continue;
      }
      await new Promise((resolve) => setTimeout(resolve, LOCK_WAIT_MS));
    }
  }
  throw new BridgeHubServerError('BRIDGE_HUB_REGISTRY_BUSY', 'hub registry lock timed out');
}

function secretMatches(expectedDigest, presented) {
  if (typeof presented !== 'string' || presented.length === 0 || presented.length > 256) return false;
  return timingSafeEqual(Buffer.from(expectedDigest, 'hex'), Buffer.from(secretDigest(presented), 'hex'));
}

function parseAdoptSecrets(header) {
  if (typeof header !== 'string' || header.length > 8_192) return {};
  try {
    const value = JSON.parse(header);
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      && Object.keys(value).length <= MAX_HUB_TERMINALS_PER_ADDRESS ? value : {};
  } catch { return {}; }
}

function validRegistryDocument(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && value.schema === HUB_REGISTRY_DOCUMENT_SCHEMA && Array.isArray(value.entries)
    && value.entries.every(validateBridgeHubRegistryEntry);
}

/** What a terminal is called on the public listing (ADR 0197). Never its self-reported name. */
function publicTerminalName(terminalId, terminalDisplayNames) {
  const label = terminalPublicLabel(terminalId);
  return Object.hasOwn(terminalDisplayNames, label) ? terminalDisplayNames[label] : label;
}

const EMPTY_VISIBILITY = Object.freeze({
  hidden_project_ids: Object.freeze([]), hidden_terminal_ids: Object.freeze([]), display_names: Object.freeze({}),
  terminal_display_names: Object.freeze({}),
});

function validVisibilityDocument(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && value.schema === HUB_PUBLIC_VISIBILITY_SCHEMA
    && Object.keys(value).every((key) =>
      ['schema', 'hidden_project_ids', 'hidden_terminal_ids', 'display_names', 'terminal_display_names']
        .includes(key))
    && Array.isArray(value.hidden_project_ids)
    && value.hidden_project_ids.every((entry) => typeof entry === 'string')
    && Array.isArray(value.hidden_terminal_ids)
    && value.hidden_terminal_ids.every((entry) => typeof entry === 'string')
    && value.display_names !== null && typeof value.display_names === 'object'
    && !Array.isArray(value.display_names)
    && Object.values(value.display_names).every((entry) => typeof entry === 'string')
    // 任意（ADR 0197）。無い旧fileはそのまま読め、端末は導出labelで出る。
    && (value.terminal_display_names === undefined
      || (value.terminal_display_names !== null && typeof value.terminal_display_names === 'object'
        && !Array.isArray(value.terminal_display_names)
        && Object.values(value.terminal_display_names)
          .every((entry) => typeof entry === 'string' && entry.length > 0 && entry === entry.trim())));
}

/**
 * Read the operator's public-visibility file (ADR 0164 Decision 3): which
 * projects/terminals stay off the public listing, how project ids render, and
 * what each terminal is called in public (`terminal_display_names`, keyed by
 * the terminal's public label — ADR 0197).
 * Hot-read per request so edits apply without a hub restart. A missing file
 * hides nothing; a malformed file is a typed error, never a silent republish
 * of an internal terminal.
 */
export async function readBridgeHubPublicVisibility({ env = process.env } = {}) {
  const refs = hubRuntimePaths(env);
  let document;
  try {
    document = await readJsonDocument(refs.visibility, EMPTY_VISIBILITY);
  } catch (error) {
    throw new BridgeHubServerError('BRIDGE_HUB_VISIBILITY_FILE_INVALID',
      `hub public-visibility JSON is invalid: ${refs.visibility}`, undefined, error);
  }
  if (document === EMPTY_VISIBILITY) return document;
  if (!validVisibilityDocument(document)) {
    throw new BridgeHubServerError('BRIDGE_HUB_VISIBILITY_FILE_INVALID', 'hub public-visibility file is invalid');
  }
  return {
    hidden_project_ids: document.hidden_project_ids,
    hidden_terminal_ids: document.hidden_terminal_ids,
    display_names: document.display_names,
    terminal_display_names: document.terminal_display_names ?? EMPTY_VISIBILITY.terminal_display_names,
  };
}

const QUARANTINE_KEEP = 3;

/**
 * u03 D20: an unreadable registry is moved aside (`terminals.json.invalid-<UTC>`, newest 3
 * kept) and read as empty, so the hub keeps serving and terminals register again. A failed
 * move leaves the file; the next read retries.
 */
async function quarantineRegistry(ref, { warningCode = 'LATTICE_BRIDGE_HUB_REGISTRY_QUARANTINED', label = 'registry', strict = false } = {}) {
  // The random tail keeps two moves in the same millisecond from overwriting each other.
  const stamp = `${new Date().toISOString().replace(/[:.]/gu, '-')}-${randomBytes(4).toString('hex')}`;
  try { await rename(ref, `${ref}.invalid-${stamp}`); } catch (error) {
    if (!strict || error?.code === 'ENOENT') return;
    throw new BridgeHubServerError('BRIDGE_HUB_TERMINAL_SECRETS_UNREADABLE', `hub ${label} could not be moved aside: ${ref}`, undefined, error);
  }
  process.emitWarning(`hub ${label} was invalid and moved aside: ${ref}.invalid-${stamp}`,
    { code: warningCode });
  const prefix = `${path.basename(ref)}.invalid-`;
  const names = (await readdir(path.dirname(ref)).catch(() => []))
    .filter((name) => name.startsWith(prefix)).sort().reverse();
  for (const name of names.slice(QUARANTINE_KEEP)) {
    await rm(path.join(path.dirname(ref), name), { force: true }).catch(() => {});
  }
}

/** Read the persisted registry. A missing file is an empty registry, not an error. */
export async function readBridgeHubRegistry({ env = process.env } = {}) {
  const refs = hubRuntimePaths(env);
  let document;
  try {
    document = await readJsonDocument(refs.registry, { schema: HUB_REGISTRY_DOCUMENT_SCHEMA, entries: [] });
  } catch (error) {
    if (error?.code !== 'BRIDGE_HUB_REGISTRY_FILE_INVALID') throw error;
    document = null;
  }
  if (document === null || !validRegistryDocument(document)) {
    await quarantineRegistry(refs.registry);
    return [];
  }
  return document.entries;
}

const secretDigest = (secret) => createHash('sha256').update(String(secret)).digest('hex');
const DIGEST = /^[0-9a-f]{64}$/u;

const validSecretsDocument = (document) => document?.schema === HUB_SECRETS_DOCUMENT_SCHEMA
  && document.terminals !== null && typeof document.terminals === 'object' && !Array.isArray(document.terminals)
  && Object.entries(document.terminals).every(([id, value]) => IDENTIFIER_RE.test(id)
    && value !== null && typeof value === 'object' && !Array.isArray(value) && DIGEST.test(value.secret_digest));

/**
 * Per-terminal secret digests (never the secrets). Only a missing file is none. A corrupt or invalid
 * file is quarantined (newest 3 kept) and read as none; any other I/O error throws
 * BRIDGE_HUB_TERMINAL_SECRETS_UNREADABLE (HTTP 500, not 401/403, so bridges do not reset their identity).
 */
export async function readBridgeHubTerminalSecrets({ env = process.env } = {}) {
  const refs = hubRuntimePaths(env);
  let document;
  try { document = await readJsonDocument(refs.secrets, { schema: HUB_SECRETS_DOCUMENT_SCHEMA, terminals: {} }); } catch (error) {
    if (error?.code !== 'BRIDGE_HUB_REGISTRY_FILE_INVALID') {
      throw new BridgeHubServerError('BRIDGE_HUB_TERMINAL_SECRETS_UNREADABLE', `hub terminal secrets are unreadable: ${refs.secrets}`, undefined, error);
    }
    document = null;
  }
  if (document === null || !validSecretsDocument(document)) {
    await quarantineRegistry(refs.secrets, { warningCode: 'LATTICE_BRIDGE_HUB_SECRETS_QUARANTINED', label: 'terminal secrets', strict: true });
    return {};
  }
  return document.terminals;
}

export async function writeBridgeHubTerminalSecrets({ env = process.env, terminals }) {
  const refs = hubRuntimePaths(env);
  await mkdir(refs.root, { recursive: true, mode: 0o700 });
  await withFileLock(refs.lock, async () => {
    await atomicJson(refs.secrets, { schema: HUB_SECRETS_DOCUMENT_SCHEMA, terminals });
  });
}

const IDENTIFIER_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

/** Persist a registry snapshot atomically (temp file + rename, 0600, locked). */
export async function writeBridgeHubRegistry({ env = process.env, entries }) {
  if (!Array.isArray(entries) || !entries.every(validateBridgeHubRegistryEntry)) {
    throw new BridgeHubServerError('BRIDGE_HUB_REGISTRY_FILE_INVALID', 'hub registry entries are invalid');
  }
  const refs = hubRuntimePaths(env);
  await mkdir(refs.root, { recursive: true, mode: 0o700 });
  await withFileLock(refs.lock, async () => {
    await atomicJson(refs.registry, { schema: HUB_REGISTRY_DOCUMENT_SCHEMA, entries });
  });
}

// === HTTP server ===

export async function startBridgeHubServer({
  registryStore, port = 0, allowedHosts, readOnlyHosts = new Set(), registerFrom = 'loopback', env = process.env, fetchImpl = fetch,
  now = () => new Date(), ttlMs = BRIDGE_HUB_HEARTBEAT_TTL_MS, listenAddress = LOOPBACK,
  upstreamConnectTimeoutMs = UPSTREAM_CONNECT_TIMEOUT_MS, upstreamHeadersTimeoutMs = UPSTREAM_HEADERS_TIMEOUT_MS,
  secretStore: injectedSecretStore = null,
} = {}) {
  const options = { secretStore: injectedSecretStore };
  const runtimeDir = hubRuntimePaths(env).root; // throws LATTICE_HUB_RUNTIME_DIR_INVALID before listen
  // fetchImpl is accepted for DI parity with the rest of this codebase's bridge
  // modules (see bridge-server.mjs's resolveUpstream) but this server's proxy
  // path streams via node:http (see handleProjectProxy) so SSE is never
  // buffered; fetchImpl has no current call site here.
  void fetchImpl;
  if (!(allowedHosts instanceof Set) || allowedHosts.size === 0) {
    throw new BridgeHubServerError('BRIDGE_HUB_CONFIG_INVALID', 'allowedHosts must be a non-empty Set');
  }
  // Defaults to loopback, matching every other bridge/dashboard server in this
  // codebase. bh5 needs this configurable: on the deployment host, Caddy runs
  // in a Docker bridge network and can only reach the host's docker-bridge
  // gateway address (e.g. 172.18.0.1), never a literal 127.0.0.1 bind — the
  // same reason bridge-server.mjs's own listen address is configurable rather
  // than hardcoded. The safety boundary stays `allowedHosts`, not the bind
  // address; unlike bridge-config.mjs's DHCP-following `resolveBridgeListenAddress`,
  // the hub's own host does not move, so that reconciliation machinery is not
  // ported here.
  if (typeof listenAddress !== 'string' || isIP(listenAddress) === 0) {
    throw new BridgeHubServerError('BRIDGE_HUB_CONFIG_INVALID', 'listenAddress must be an IP literal');
  }
  if (!REGISTER_SOURCES.has(registerFrom)) {
    throw new BridgeHubServerError('BRIDGE_HUB_CONFIG_INVALID', 'registerFrom must be loopback, private or any');
  }
  const normalizedAllowedHosts = new Set([...allowedHosts].map(normalizeHubAllowedHost));
  const normalizedReadOnlyHosts = new Set([...readOnlyHosts].map(normalizeHubAllowedHost));
  // Public GETs read the registry on every request; the file is replaced by rename on every write, so an
  // unchanged (ino, size, mtime) means the parsed entries are still current.
  let cached = null;
  const cachedRead = async () => {
    const { registry: ref } = hubRuntimePaths(env);
    const info = await stat(ref).catch(() => null);
    const key = info === null ? null : `${info.ino}:${info.size}:${info.mtimeMs}`;
    if (key !== null && cached?.key === key) return cached.entries;
    const entries = await readBridgeHubRegistry({ env });
    cached = key === null ? null : { key, entries };
    return entries;
  };
  const store = registryStore ?? {
    read: cachedRead,
    write: (entries) => writeBridgeHubRegistry({ env, entries }),
  };
  const registryLock = createMutex();
  const memorySecrets = { current: {} };
  const secretStore = options.secretStore ?? (registryStore !== undefined && registryStore !== null ? {
    read: async () => memorySecrets.current,
    write: async (terminals) => { memorySecrets.current = terminals; },
  } : {
    read: () => readBridgeHubTerminalSecrets({ env }),
    write: (terminals) => writeBridgeHubTerminalSecrets({ env, terminals }),
  });

  function expireRegistrations() {
    return registryLock(async () => {
      const entries = await store.read();
      const cutoff = now().getTime() - ttlMs - BRIDGE_HUB_HEARTBEAT_INTERVAL_MS;
      const retained = entries.filter((entry) => !(Date.parse(entry.last_seen_at) <= cutoff));
      if (retained.length < entries.length) {
        // Read first: an unreadable secrets file must stop the sweep before the registry is rewritten.
        const secrets = await secretStore.read();
        await store.write(retained);
        const live = new Set(retained.map((entry) => entry.terminal_id));
        await secretStore.write(Object.fromEntries(Object.entries(secrets).filter(([id]) => live.has(id))));
      }
    }).catch(() => {
      process.emitWarning('hub could not remove expired terminal registrations',
        { code: 'LATTICE_BRIDGE_HUB_EXPIRY_FAILED' });
    });
  }

  async function handleRegister(incoming, response) {
    if (incoming.method !== 'POST') {
      response.setHeader('allow', 'POST');
      respondError(response, 405, 'BRIDGE_HUB_METHOD_NOT_ALLOWED');
      return;
    }
    if (!registerSourceAllowed(registerFrom, incoming.socket.remoteAddress ?? '')
      || (registerFrom !== 'any' && isForwarded(incoming.headers))) {
      respondError(response, 403, 'BRIDGE_HUB_REGISTER_SOURCE_NOT_ALLOWED');
      return;
    }
    let body;
    try { body = await readRequestBody(incoming, MAX_REGISTRATION_BODY_BYTES); } catch (error) {
      respondError(response, error?.code === 'BRIDGE_HUB_REQUEST_BODY_TOO_LARGE' ? 413 : 400,
        error?.code ?? 'BRIDGE_HUB_REQUEST_BODY_INVALID');
      return;
    }
    let request;
    try { request = JSON.parse(body.toString('utf8')); } catch {
      respondError(response, 400, 'BRIDGE_HUB_REQUEST_BODY_INVALID');
      return;
    }
    const remoteAddress = incoming.socket.remoteAddress;
    if (typeof remoteAddress !== 'string' || remoteAddress.length === 0) {
      respondError(response, 500, 'BRIDGE_HUB_REMOTE_ADDRESS_UNAVAILABLE');
      return;
    }
    let result;
    try {
      result = await registryLock(async () => {
        const cutoff = now().getTime() - ttlMs - BRIDGE_HUB_HEARTBEAT_INTERVAL_MS;
        // Expired entries are gone before the call is judged: that is how an id whose owner is lost frees up.
        const entries = (await store.read()).filter((entry) => !(Date.parse(entry.last_seen_at) <= cutoff));
        const secrets = await secretStore.read();
        const terminalId = typeof request?.terminal_id === 'string' ? request.terminal_id : null;
        const presented = incoming.headers[TERMINAL_SECRET_HEADER];
        const known = own(secrets, terminalId);
        if (known !== undefined && !secretMatches(known.secret_digest, presented)) {
          throw new BridgeHubServerError(presented === undefined ? 'BRIDGE_HUB_TERMINAL_SECRET_REQUIRED'
            : 'BRIDGE_HUB_TERMINAL_SECRET_INVALID', 'terminal secret is missing or wrong');
        }
        const proven = new Set();
        for (const [ownerId, secret] of Object.entries(parseAdoptSecrets(incoming.headers[ADOPT_SECRETS_HEADER]))) {
          if (own(secrets, ownerId) !== undefined && ownerId !== terminalId && secretMatches(secrets[ownerId].secret_digest, secret)) {
            proven.add(ownerId);
          }
        }
        const applied = applyBridgeHubRegistration({
          registry: entries, request, remoteAddress, now: now(), ttlMs, provenTerminalIds: proven,
        });
        const present = new Set(entries.map((entry) => entry.terminal_id));
        const brand = !present.has(terminalId);
        const terminals = new Set(applied.registry.map((entry) => entry.terminal_id));
        const atAddress = new Set(applied.registry.filter((entry) => entry.address === remoteAddress)
          .map((entry) => entry.terminal_id));
        if (applied.registry.length > MAX_HUB_REGISTRY_ENTRIES || (brand && terminals.size > MAX_HUB_TERMINALS)
          || (brand && atAddress.size > MAX_HUB_TERMINALS_PER_ADDRESS)) {
          throw new BridgeHubServerError('BRIDGE_HUB_REGISTRY_FULL', 'hub registry limit reached');
        }
        // First registration, or an entry from before secrets existed (trust on first use): issue one.
        let issued = null;
        const nextSecrets = Object.fromEntries(Object.entries(secrets).filter(([id]) => terminals.has(id)));
        if (known === undefined) {
          issued = randomBytes(32).toString('base64url');
          nextSecrets[terminalId] = { secret_digest: secretDigest(issued), issued_at: now().toISOString() };
        }
        await store.write(applied.registry);
        await secretStore.write(nextSecrets);
        return issued === null ? applied.result : { ...applied.result, terminal_secret: issued };
      });
    } catch (error) {
      if (error instanceof BridgeHubProtocolError) {
        // A contested project_id no longer throws — it comes back in the 200
        // body's `rejected`. Only a malformed request or registry lands here.
        const status = error.code === 'BRIDGE_HUB_REGISTRATION_INVALID' ? 400 : 500;
        respondError(response, status, error.code, error.detail ?? null);
        return;
      }
      if (error instanceof BridgeHubServerError && error.code.startsWith('BRIDGE_HUB_TERMINAL_SECRET_')) {
        respondError(response, error.code.endsWith('REQUIRED') ? 401 : 403, error.code);
        return;
      }
      if (error?.code === 'BRIDGE_HUB_REGISTRY_FULL') { respondError(response, 429, error.code); return; }
      respondError(response, 500, error?.code ?? 'BRIDGE_HUB_REGISTRATION_FAILED');
      return;
    }
    response.writeHead(200, JSON_HEADERS);
    response.end(`${JSON.stringify(result)}\n`);
  }

  async function handleLanding(incoming, response, lang) {
    if (incoming.method !== 'GET') {
      response.setHeader('allow', 'GET');
      respondError(response, 405, 'BRIDGE_HUB_METHOD_NOT_ALLOWED');
      return;
    }
    const entries = await store.read();
    let visibility;
    try { visibility = await readBridgeHubPublicVisibility({ env }); } catch (error) {
      if (error?.code !== 'BRIDGE_HUB_VISIBILITY_FILE_INVALID') throw error;
      // u03 D20: the operator's hide list is unreadable. Never publish what it may hide, never
      // stop the hub: list nothing until the file is fixed (hot-read, no restart needed).
      process.emitWarning(`hub public-visibility file is invalid; the listing is empty until it is fixed`,
        { code: 'LATTICE_BRIDGE_HUB_VISIBILITY_INVALID' });
      visibility = null;
    }
    const hiddenProjects = new Set(visibility?.hidden_project_ids ?? []);
    const hiddenTerminals = new Set(visibility?.hidden_terminal_ids ?? []);
    // The visibility filter applies to the listing only (both HTML and JSON);
    // `/projects/<hidden>/` keeps proxying — hidden is not private (ADR 0164
    // Decision 3, deliberately: smoke tests fetch their own page, operators
    // keep the direct URL).
    const projected = visibility === null ? [] : projectBridgeHubRegistry({ registry: entries, now: now(), ttlMs })
      .filter((entry) => !hiddenProjects.has(entry.project_id) && !hiddenTerminals.has(entry.terminal_id));
    // Only the fields humans need for the public index are exposed; internal
    // routing fields (terminal_id, address, port) stay server-side, matching
    // the codebase's existing posture of not leaking topology to public
    // responses (bridge-server.mjs's public bridge-health strips pid/address
    // the same way).
    //
    // `display_name` is the exception that proved the rule: it used to be the
    // terminal's self-reported name, which was its OS hostname, published to
    // anyone (ADR 0197). The public name is now the hub's to give — the
    // operator's entry in `terminal_display_names`, else the label derived
    // from the terminal id. What a terminal reports about itself stays in the
    // registry, so a terminal still running an older Lattice cannot put its
    // hostname back on the page, and neither can a stale offline entry.
    const view = projected.map((entry) => ({
      schema: HUB_PUBLIC_PROJECT_SCHEMA,
      project_id: entry.project_id,
      display_name: publicTerminalName(entry.terminal_id, visibility.terminal_display_names),
      status: entry.status,
      last_seen_at: entry.last_seen_at,
    }));
    const accept = String(incoming.headers.accept ?? '').toLowerCase();
    if (accept.includes('application/json')) {
      response.writeHead(200, JSON_HEADERS);
      response.end(`${JSON.stringify(view)}\n`);
      return;
    }
    const html = renderBridgeHubLanding({ projects: view, lang,
      displayNames: visibility?.display_names ?? EMPTY_VISIBILITY.display_names });
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store',
      'x-content-type-options': 'nosniff' });
    response.end(html);
  }

  async function handleProjectProxy(incoming, response, requestUrl, encodedProjectId, host) {
    let projectId;
    try { projectId = decodeURIComponent(encodedProjectId); } catch {
      respondError(response, 400, 'BRIDGE_HUB_PROJECT_ID_INVALID');
      return;
    }
    const entries = await store.read();
    const projected = projectBridgeHubRegistry({ registry: entries, now: now(), ttlMs });
    const entry = projected.find((candidate) => candidate.project_id === projectId);
    if (entry === undefined) {
      respondProjectStatus(incoming, response, 404, 'BRIDGE_HUB_PROJECT_NOT_FOUND', projectId, requestUrl);
      return;
    }
    if (entry.status === 'offline') {
      respondProjectStatus(incoming, response, 503, 'BRIDGE_HUB_PROJECT_OFFLINE', projectId, requestUrl);
      return;
    }
    const targetHost = entry.address.includes(':') ? `[${entry.address}]` : entry.address;
    const target = new URL(requestUrl, `http://${targetHost}:${entry.port}/`);
    let upstreamResponse = null;
    let timer = null;
    const giveUp = (code) => () => proxyRequest.destroy(Object.assign(new Error(code), { code }));
    const proxyRequest = httpRequest(target, {
      method: incoming.method,
      // F7: the terminal's viewer shows the public wording only for what the hub relays.
      headers: { ...hubForwardHeaders(incoming.headers), ...hubForwardedHeaders(incoming, host), host: target.host,
        'x-lattice-surface': 'public-hub' },
    }, (incomingResponse) => {
      clearTimeout(timer);
      upstreamResponse = incomingResponse;
      response.writeHead(incomingResponse.statusCode ?? 502, hubForwardHeaders(incomingResponse.headers));
      incomingResponse.once('error', () => response.destroy());
      // Stream, do not buffer: this is the SSE-safety requirement (plan's
      // "known trap" section). incomingResponse.pipe forwards each chunk as
      // it arrives rather than waiting for the upstream response to end.
      incomingResponse.pipe(response);
    });
    timer = setTimeout(giveUp('BRIDGE_HUB_UPSTREAM_CONNECT_TIMEOUT'), upstreamConnectTimeoutMs);
    proxyRequest.once('socket', (socket) => {
      const connected = () => {
        clearTimeout(timer);
        if (upstreamResponse === null) timer = setTimeout(giveUp('BRIDGE_HUB_UPSTREAM_HEADERS_TIMEOUT'), upstreamHeadersTimeoutMs);
      };
      if (socket.connecting) socket.once('connect', connected); else connected();
    });
    proxyRequest.once('error', (error) => {
      clearTimeout(timer);
      if (error?.code === 'BRIDGE_HUB_UPSTREAM_CONNECT_TIMEOUT' || error?.code === 'BRIDGE_HUB_UPSTREAM_HEADERS_TIMEOUT') {
        respondUpstreamError(incoming, response, 504, error.code, requestUrl);
        return;
      }
      respondUpstreamError(incoming, response, 502,
        error?.code === 'ECONNREFUSED' ? 'BRIDGE_HUB_UPSTREAM_REFUSED' : 'BRIDGE_HUB_PROXY_FAILED', requestUrl);
    });
    incoming.once('aborted', () => proxyRequest.destroy());
    response.once('close', () => {
      clearTimeout(timer);
      if (!response.writableFinished) {
        proxyRequest.destroy();
        upstreamResponse?.destroy();
      }
    });
    incoming.pipe(proxyRequest);
  }

  const handleRequest = async (incoming, response) => {
    let host;
    try { host = validatedHubHost(incoming.headers.host); } catch (error) {
      respondError(response, 400, error?.code ?? 'BRIDGE_HOST_INVALID');
      return;
    }
    if (!normalizedAllowedHosts.has(host.hostname)) {
      respondError(response, 421, 'BRIDGE_HOST_NOT_ALLOWED');
      return;
    }
    const readOnly = normalizedReadOnlyHosts.has(host.hostname);
    if (readOnly && incoming.method !== 'GET') {
      response.setHeader('allow', 'GET');
      respondError(response, 405, 'BRIDGE_HUB_METHOD_NOT_ALLOWED');
      return;
    }
    let requestUrl;
    try { requestUrl = validatedHubRequestTarget(incoming.url); } catch (error) {
      respondError(response, 400, error?.code ?? 'BRIDGE_HUB_REQUEST_TARGET_INVALID');
      return;
    }
    const rawPath = requestUrl.split('?', 1)[0];
    if (!readOnly && rawPath === '/__lattice/hub/register') { await handleRegister(incoming, response); return; }
    // The landing (ADR 0164) serves the same page at `/` and `/projects/`
    // (the old `/` -> `/projects/` 301 is retired: both public inbound links
    // land on the product face), with the EN variant path-separated under
    // `/en/` mirroring the root site's convention. These literal matches must
    // stay ahead of PROJECT_ROUTE so `/projects/` never parses as a project id.
    if (rawPath === '/' || rawPath === '/projects/') { await handleLanding(incoming, response, 'ja'); return; }
    if (rawPath === '/en/' || rawPath === '/en/projects/') { await handleLanding(incoming, response, 'en'); return; }
    if (rawPath === '/en') {
      response.writeHead(301, { location: '/en/', 'cache-control': 'no-store' });
      response.end();
      return;
    }
    if (rawPath.startsWith('/en/projects/')) {
      // Per-project pages take their language from `?lang=en` (F2); strip the prefix and carry the language
      // instead of 404ing a hand-edited EN URL. Other query parameters survive.
      const target = new URL(requestUrl.slice('/en'.length), 'http://hub.invalid');
      target.searchParams.set('lang', 'en');
      response.writeHead(301, { location: `${target.pathname}${target.search}`, 'cache-control': 'no-store' });
      response.end();
      return;
    }
    const match = PROJECT_ROUTE.exec(rawPath);
    if (match !== null) { await handleProjectProxy(incoming, response, requestUrl, match[1], host); return; }
    respondRouteNotFound(incoming, response, requestUrl);
  };

  const server = createServer((incoming, response) => {
    handleRequest(incoming, response).catch((error) => respondError(response, 500,
      error?.code ?? 'BRIDGE_HUB_REQUEST_FAILED'));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host: listenAddress, port }, resolve);
  });
  const boundAddress = server.address();
  const actualPort = typeof boundAddress === 'object' && boundAddress !== null ? boundAddress.port : port;
  let closed = false;
  let expiryTimer;
  let expiry;
  function scheduleExpiry() {
    expiryTimer = setTimeout(() => {
      expiry = expireRegistrations().then(() => {
        if (!closed) scheduleExpiry();
      });
    }, BRIDGE_HUB_HEARTBEAT_INTERVAL_MS);
    expiryTimer.unref();
  }
  await expireRegistrations();
  scheduleExpiry();
  return Object.freeze({
    host: listenAddress,
    port: actualPort,
    runtimeDir,
    close: async () => {
      if (closed) return;
      closed = true;
      clearTimeout(expiryTimer);
      const completion = new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      server.closeAllConnections?.();
      await completion;
      await expiry;
    },
  });
}
