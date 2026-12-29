// Store journal reader: canonical artifact and segment parsing, sealed segments, plan-scoped chains.
// Part of the Store split (Issue #350); src/todo-store.mjs re-exports the public surface.
import { sha256Bytes, verifyLinearHashChain } from './hash-chain.mjs';
import { TODO_LIMITS, TODO_PLAN_SCOPED_EVENT_KINDS, canonicalizeTodoArtifact, validateTodoEvent, validateTodoManifest, validateTodoSnapshot } from './todo-contracts.mjs';
import { normalizeCheckoutEol } from './todo-store-view.mjs';
import { AcceptedKeys } from './todo-verified-receipts.mjs';
import { lstat, readFile, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { MANIFEST_REF, NEWER_SCHEMA_FAMILY, STORE_ROOT_REF, TodoStoreError, fail, failManifestMissing, failNewer, newerEventValue, newerSchema } from './todo-store-base.mjs';

export async function readManifest(repoRoot) {
  const manifest = await readArtifact(repoRoot, MANIFEST_REF, {
    code: 'STORE_INCONSISTENT', validate: validateTodoManifest, missing: true,
  });
  return manifest ?? failManifestMissing(repoRoot);
}

export function canonicalLine(value) {
  return Buffer.from(`${canonicalizeTodoArtifact(value)}\n`, 'utf8');
}

export async function pathState(repoRoot, ref, classification, { missing = false, rootIsCanonical = false } = {}) {
  // A Store read resolves its root once and says so, instead of one realpath per artifact.
  let canonicalRepoRoot = repoRoot;
  if (!rootIsCanonical) {
    try { canonicalRepoRoot = await realpath(repoRoot); } catch { canonicalRepoRoot = path.resolve(repoRoot); }
  }
  const absolute = path.resolve(canonicalRepoRoot, ref);
  const root = path.resolve(canonicalRepoRoot, STORE_ROOT_REF);
  if (absolute !== root && !absolute.startsWith(`${root}${path.sep}`)) {
    fail(classification, 'path_outside_store', { ref });
  }
  let stats;
  try { stats = await lstat(absolute); } catch (error) {
    if (missing && error?.code === 'ENOENT') return null;
    fail(classification, 'artifact_missing', { ref });
  }
  if (stats.isSymbolicLink() || !stats.isFile()) fail(classification, 'unsafe_artifact_path', { ref });
  const resolved = await realpath(absolute);
  if (resolved !== absolute) fail(classification, 'path_alias_or_escape', { ref });
  return { absolute, stats };
}

export function decodeUtf8(bytes, code, reason) {
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { fail(code, reason); }
}

/** w4: artifact bytes this process already accepted at one ref and mode (see `acceptedSegments`); a repeat read only parses. */
export const acceptedKeys = new AcceptedKeys();
const acceptedArtifacts = { has: (key) => acceptedKeys.has(`artifact:${key}`), add: (key) => acceptedKeys.add(`artifact:${key}`) };

export function parseCanonicalJsonLine(bytes, { code, reason, validate, ref = null, canonical = true }) {
  const detail = ref === null ? undefined : { ref };
  // `validate` is fixed by what lives at `ref`; without a ref there is nothing to key it by, so nothing is remembered.
  const identity = ref === null ? null : `${ref}:${sha256Bytes(bytes)}`;
  const key = identity === null ? null : `${canonical ? 'strict' : 'read'}:${identity}`;
  const known = key !== null && (acceptedArtifacts.has(key) || (!canonical && acceptedArtifacts.has(`strict:${identity}`)));
  if (bytes.length === 0) fail(code, reason, detail);
  const text = decodeUtf8(bytes, code, 'invalid_utf8');
  if (text.startsWith('\uFEFF')) fail(code, reason, detail);
  const body = text.endsWith('\n') ? text.slice(0, -1) : text;
  let value;
  try { value = JSON.parse(body); } catch { fail(code, reason, detail); }
  if (!text.endsWith('\n')) fail(code, reason, detail);
  if (known) return value;
  if (canonical) {
    let expected;
    try { expected = `${canonicalizeTodoArtifact(value)}\n`; } catch { fail(code, reason, detail); }
    if (text !== expected) fail(code, 'non_canonical_or_duplicate_key', detail);
  }
  if (!validate(value)) {
    const newer = NEWER_SCHEMA_FAMILY.has(validate) ? newerSchema(value, NEWER_SCHEMA_FAMILY.get(validate)) : null;
    if (newer !== null) failNewer(newer, ref);
    fail(code, 'schema_invalid', detail);
  }
  if (key !== null) acceptedArtifacts.add(key);
  return value;
}

export async function readArtifact(repoRoot, ref, { code, validate, missing = false, canonical = true, rootIsCanonical = false }) {
  const state = await pathState(repoRoot, ref, code, { missing, rootIsCanonical });
  if (state === null) return null;
  const bytes = normalizeCheckoutEol(await readFile(state.absolute));
  return parseCanonicalJsonLine(bytes, {
    code, reason: 'artifact_truncated_or_trailing_bytes', validate, ref, canonical,
  });
}

export async function readSnapshotArtifact(repoRoot, ref, { canonical = true, rootIsCanonical = false } = {}) {
  const state = await pathState(repoRoot, ref, 'STORE_INCONSISTENT', { missing: true, rootIsCanonical });
  if (state === null) return null;
  const bytes = normalizeCheckoutEol(await readFile(state.absolute));
  return parseCanonicalJsonLine(bytes, {
    code: 'SNAPSHOT_INVALID', reason: 'snapshot_truncated_or_trailing_bytes',
    validate: validateTodoSnapshot, ref, canonical,
  });
}

/**
 * w4: segments this process has already accepted, by sha256 of their bytes and the mode. The canonical check and `validateTodoEvent`
 * are pure functions of the bytes, so a repeat read of the same bytes (one command reads the Store about a dozen times) only parses.
 */
const acceptedSegments = { has: (key) => acceptedKeys.has(`segment:${key}`), add: (key) => acceptedKeys.add(`segment:${key}`) };

/**
 * A revision genesis carries every task's migrated state in one line, so it grows with the plan and no sealing can split
 * it. A segment that is exactly one sequence-0 plan_genesis may therefore exceed `journalSegmentBytes`; every other
 * segment stays within it.
 */
function isOversizeGenesisSegment(bytes) {
  if (bytes.indexOf(0x0a) !== bytes.length - 1) return false;
  try {
    const event = JSON.parse(bytes.toString('utf8'));
    return event?.kind === 'plan_genesis' && event.sequence === 0;
  } catch { return false; }
}

function parseJournalSegment(bytes, ref = null, { canonical: checkCanonical = true, kinds = null } = {}) {
  const detail = ref === null ? undefined : { ref };
  if (bytes.length === 0 || (bytes.length > TODO_LIMITS.journalSegmentBytes && !isOversizeGenesisSegment(bytes))) {
    fail('STORE_CORRUPT', bytes.length > 0 ? 'journal_segment_limit_exceeded' : 'journal_empty', detail);
  }
  const text = decodeUtf8(bytes, 'STORE_CORRUPT', 'journal_invalid_utf8');
  if (!text.endsWith('\n') || text.startsWith('\uFEFF')) fail('STORE_CORRUPT', 'journal_byte_contract', detail);
  const lines = text.slice(0, -1).split('\n');
  if (lines.some((line) => line.length === 0)) fail('STORE_CORRUPT', 'journal_truncated_or_empty_line');
  const digest = sha256Bytes(bytes);
  const strictKey = `strict:${digest}`;
  const known = acceptedSegments.has(strictKey) || (!checkCanonical && acceptedSegments.has(`read:${digest}`));
  const events = lines.map((line) => {
    let event;
    try { event = JSON.parse(line); } catch { fail('STORE_CORRUPT', 'journal_json_invalid'); }
    if (known) return event;
    // l-chain-parse: a reader that wants only some kinds (the cheap outgoing-edge reader) still parses every line as JSON
    // and still checks the kind, but does not shape-validate an event of a known kind it will not use (about 16 us each).
    if (kinds !== null && !checkCanonical && !kinds.has(event?.kind) && TODO_PLAN_SCOPED_EVENT_KINDS.includes(event?.kind)) return event;
    let canonical;
    if (checkCanonical) try { canonical = canonicalizeTodoArtifact(event); } catch { fail('STORE_CORRUPT', 'journal_schema_invalid'); }
    if (checkCanonical && line !== canonical) fail('STORE_CORRUPT', 'journal_non_canonical_or_duplicate_key');
    if (!validateTodoEvent(event)) {
      const newer = newerEventValue(event);
      if (newer !== null) failNewer(newer, ref);
      fail('STORE_CORRUPT', 'journal_schema_invalid');
    }
    return event;
  });
  // A segment read for some kinds only is not fully validated: it must not make a later full read skip its checks.
  if (kinds === null) acceptedSegments.add(checkCanonical ? strictKey : `read:${digest}`);
  return events;
}

const SEGMENT_NAME = /^(\d{12})-(\d{12})-([0-9a-f]{64})-([0-9a-f]{64})\.jsonl$/u;
/** A leftover of `atomicWrite` cut short: never a segment (it also sorts before every segment name). */
export const isStoreTemporaryName = (name) => name.startsWith('.') && name.endsWith('.tmp');

/**
 * One journal segment's plain bytes, from `ref` or, when that is not there, from `ref.gz` (a superseded version). The packed file
 * is durable before the plain one is removed, so a reader without the lock finds one of the two at every point.
 */
export async function readSegmentBytes(repoRoot, ref, { rootIsCanonical = false } = {}) {
  try {
    const plain = await pathState(repoRoot, ref, 'STORE_CORRUPT', { missing: true, rootIsCanonical });
    if (plain !== null) return normalizeCheckoutEol(await readFile(plain.absolute));
  } catch (error) { if (error?.code !== 'ENOENT') throw error; }
  const packed = await pathState(repoRoot, `${ref}.gz`, 'STORE_CORRUPT', { rootIsCanonical });
  try { return gunzipSync(await readFile(packed.absolute)); } catch { fail('STORE_CORRUPT', 'journal_gzip_invalid', { ref: `${ref}.gz` }); }
}

/** Sealed segments of one chain, in order, each checked for name, digest, range and link. */
async function readSealedSegments(repoRoot, journalRef, directoryName, { canonical = true, kinds = null, rootIsCanonical = false } = {}) {
  const sealedDirectory = path.resolve(repoRoot, path.dirname(journalRef), directoryName);
  const segments = [];
  try {
    const sealedStats = await lstat(sealedDirectory);
    if (sealedStats.isSymbolicLink() || !sealedStats.isDirectory()) fail('STORE_CORRUPT', 'unsafe_sealed_directory');
    // Only the lifecycle segments are ever packed; a packed and a plain file of one segment are one segment.
    const names = [...new Set((await readdir(sealedDirectory)).filter((name) => !isStoreTemporaryName(name))
      .map((name) => (directoryName === 'sealed' ? name.replace(/\.jsonl\.gz$/u, '.jsonl') : name)))].sort();
    for (const name of names) {
      if (!SEGMENT_NAME.test(name)) fail('STORE_CORRUPT', 'sealed_segment_name_invalid', { name });
      const ref = path.posix.join(path.posix.dirname(journalRef), directoryName, name);
      const bytes = await readSegmentBytes(repoRoot, ref, { rootIsCanonical });
      const [, startText, endText, previousDigest, segmentDigest] = name.match(SEGMENT_NAME);
      const events = parseJournalSegment(bytes, ref, { canonical, kinds });
      if (sha256Bytes(bytes) !== segmentDigest) fail('STORE_CORRUPT', 'sealed_segment_digest_mismatch');
      if (events[0].sequence !== Number(startText) || events.at(-1).sequence !== Number(endText)) {
        fail('STORE_CORRUPT', 'sealed_segment_range_mismatch');
      }
      if (previousDigest !== (segments.at(-1)?.events.at(-1).event_digest ?? '0'.repeat(64))) {
        fail('STORE_CORRUPT', 'sealed_segment_link_mismatch');
      }
      segments.push({ ref, bytes, events });
    }
  } catch (error) {
    if (error instanceof TodoStoreError) throw error;
    if (error?.code !== 'ENOENT') fail('STORE_CORRUPT', 'sealed_segment_read_failed');
  }
  return segments;
}

/**
 * k4 (ADR 0204): `verify: false` skips the per-event canonical re-check and the whole hash-chain re-verification (a read
 * recomputed every event's digest on every operation and protected nothing named). `verify` stays true for `todo verify`.
 */
export async function readJournal(repoRoot, journalRef, { verify = true, rootIsCanonical = false } = {}) {
  const segments = await readSealedSegments(repoRoot, journalRef, 'sealed', { canonical: verify, rootIsCanonical });
  // b10: a retained version's active segment may be kept gzip-packed as `active.jsonl.gz` (same bytes once unpacked).
  const activeBytes = await readSegmentBytes(repoRoot, journalRef, { rootIsCanonical });
  const duplicateActive = segments.at(-1)?.bytes.equals(activeBytes) === true;
  if (!duplicateActive) {
    segments.push({ ref: journalRef, bytes: activeBytes, events: parseJournalSegment(activeBytes, journalRef, { canonical: verify }) });
  }
  const events = segments.flatMap(({ events: entries }) => entries);
  const failures = !verify ? new Set() : verifyLinearHashChain({
    entries: events,
    canonicalize: canonicalizeTodoArtifact,
    digestField: 'event_digest',
    genesisPrevious: events[0]?.previous_digest ?? null,
  });
  if (failures.size > 0) fail('STORE_CORRUPT', [...failures].sort()[0], { failed_conditions: [...failures].sort() });
  if (events[0]?.kind !== 'plan_genesis' || events.slice(1).some(({ kind }) => kind === 'plan_genesis')) {
    fail('STORE_CORRUPT', 'genesis_missing_or_repeated');
  }
  const successorSchema = events[0].schema === 'lattice.todo_event.v2';
  const phaseSchema = ['lattice.todo_event.v3', 'lattice.todo_event.v4'].includes(events[0].schema);
  const phaseRevisionSchema = events[0].schema === 'lattice.todo_event.v4';
  const phaseTail = (event) => event.schema === 'lattice.todo_event.v3';
  const legacyTail = (event) => event.schema === 'lattice.todo_event.v1';
  // ADR 0147: genesisがv1/v2(phase無しplan)でも、暗黙のterminal-audit Phaseへの
  // phase_review/phase_accept/phase_reject/phase_reopen/phase_close_unaudited(ADR 0148)だけは
  // v3 tail eventとして混在を許す。task側のevent(start/done/block/unblock/reopen)は従来どおりv1のまま
  // ——既存planの既存event bytesは1つも変わらない。新しく増えるのは、これまで
  // phase無しplanには存在し得なかったphase_*event kindの受け皿だけである。
  const implicitTerminalAuditTail = (event) => phaseTail(event)
    && ['phase_review', 'phase_accept', 'phase_reject', 'phase_reopen', 'phase_close_unaudited']
      .includes(event.kind);
  const legacyOrImplicitPhaseTail = (event) => legacyTail(event) || implicitTerminalAuditTail(event);
  if ((phaseSchema && events.some(({ schema }, index) => index === 0
    ? !['lattice.todo_event.v3', 'lattice.todo_event.v4'].includes(schema) : !phaseTail(events[index])))
    || (!phaseSchema && events.slice(1).some((event) => !legacyOrImplicitPhaseTail(event)))
    || (!phaseSchema && !successorSchema && events.some((event, index) => index === 0
      ? event.schema !== 'lattice.todo_event.v1' : !legacyOrImplicitPhaseTail(event)))) {
    fail('STORE_CORRUPT', 'journal_schema_sequence_invalid');
  }
  return { segments, events, activeBytes: duplicateActive ? Buffer.alloc(0) : activeBytes };
}

/**
 * planへ帰属するeventを積む、lifecycle journalとは別のchain（ob03）。
 *
 * 同じ`journal/active.jsonl`へ混ぜない。旧CLIの`validateTodoEvent`は`TODO_EVENT_KINDS`を
 * exactで見るので、未知kindが1件混ざるとその**plan全体**が`STORE_CORRUPT`になる。journalは
 * `todo status`の正本なので、混ぜると旧CLIから工程が読めなくなり、版を戻してもstoreは戻らない。
 *
 * 旧CLIの`readJournal`は`journal/active.jsonl`と`journal/sealed/*`を名指しで開くだけで、
 * `journal/`自体をreaddirしない。version dir配下のfile一覧を厳密検査する経路も無い
 * （`independence.json`が同じ性質で既に出荷されている・ADR 0127 Decision 1）。したがって
 * 兄弟fileを置いても旧CLIは存在に気づかず、互換もrollbackも保たれる。
 */
export const PLAN_SCOPED_SEALED_DIRECTORY = 'plan-scoped-sealed';

export function planScopedJournalRef(journalRef) {
  return path.posix.join(path.posix.dirname(journalRef), 'plan-scoped.jsonl');
}

/**
 * plan-scoped chainを読む。記録が無ければ空（「まだ何も宣言していない」）。
 *
 * lifecycle journalと違いgenesisを持たない——planの存在はjournalが証明しており、この
 * chainはそこへ後から積まれる宣言だけを持つ。壊れている記録はnullや空へ丸めずtyped failにする。
 * `verify: false`（通常の読み・k4）はlifecycle journalと同じく、eventごとのcanonical再確認とhash chain全検証を省く。
 * `todo verify`（`verifyHistory`）だけが`verify: true`で全部を確かめる。
 */
export async function readPlanScopedJournal(repoRoot, journalRef, { verify = true, kinds = null, rootIsCanonical = false } = {}) {
  const ref = planScopedJournalRef(journalRef);
  const absolute = path.resolve(repoRoot, ref);
  // s1-seal: sealed segments first, then the active file (same rules as the lifecycle journal).
  const segments = await readSealedSegments(repoRoot, journalRef, PLAN_SCOPED_SEALED_DIRECTORY, { canonical: verify, kinds, rootIsCanonical });
  let bytes = null;
  try {
    const state = await lstat(absolute);
    if (state.isSymbolicLink() || !state.isFile()) fail('STORE_CORRUPT', 'plan_scoped_journal_unsafe');
    bytes = normalizeCheckoutEol(await readFile(absolute));
  } catch (error) {
    if (error instanceof TodoStoreError) throw error;
    if (error?.code !== 'ENOENT') fail('STORE_CORRUPT', 'plan_scoped_journal_read_failed');
  }
  if (bytes === null && segments.length === 0) return { ref, events: [], activeBytes: Buffer.alloc(0), sealed: [] };
  // A crash between sealing and the active replacement leaves an active equal to the newest sealed segment.
  const redundant = bytes === null || segments.at(-1)?.bytes.equals(bytes) === true;
  const events = [...segments.flatMap(({ events: entries }) => entries),
    ...(redundant ? [] : parseJournalSegment(bytes, ref, { canonical: verify, kinds }))];
  if (!events.every(({ kind }) => TODO_PLAN_SCOPED_EVENT_KINDS.includes(kind))) {
    fail('STORE_CORRUPT', 'plan_scoped_journal_kind_invalid');
  }
  const failures = !verify ? new Set() : verifyLinearHashChain({
    entries: events,
    canonicalize: canonicalizeTodoArtifact,
    digestField: 'event_digest',
    genesisPrevious: null,
  });
  if (failures.size > 0) {
    fail('STORE_CORRUPT', [...failures].sort()[0], { failed_conditions: [...failures].sort() });
  }
  return { ref, events, activeBytes: redundant ? Buffer.alloc(0) : bytes, sealed: [] };
}

/**
 * SW-1: a member hydrated from the closed-member cache carries no active buffer. Every writer of a plan-scoped chain
 * calls this before it stages, so existing bytes are never replaced by an empty buffer.
 */
export async function ensurePlanScopedBuffers(repoRoot, member) {
  if (member.plan_scoped.activeBytes !== undefined) return;
  member.plan_scoped = await readPlanScopedJournal(repoRoot, member.descriptor.journal_ref, { verify: false });
}
