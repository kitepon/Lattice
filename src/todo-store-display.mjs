// Store display read: cheap display source, checkpoint, display view and outgoing connections.
// Part of the Store split (Issue #350); src/todo-store.mjs re-exports the public surface.
import { sha256Bytes } from './hash-chain.mjs';
import { exactRecord, isStrictTodoTimestamp } from './todo-contracts.mjs';
import { projectTodoCrossPlanDependencies } from './todo-store-view.mjs';
import { memoByFileIdentity } from './todo-version-memo.mjs';
import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { MANIFEST_REF, TodoStoreError, atomicWrite, canonicalRepoRoot, ensureGeneratedDirectory, fail, failManifestMissing, nullableString } from './todo-store-base.mjs';
import { PLAN_SCOPED_SEALED_DIRECTORY, decodeUtf8, pathState, planScopedJournalRef, readManifest, readPlanScopedJournal } from './todo-store-journal.mjs';
import { readStoreStableWith, readTodoStoreView } from './todo-store-read.mjs';

// Store display read (dfd-store-display-read.md). Read-only toward canonical Store files:
// no lock, recovery or writer; the only write is the derived checkpoint below.
const DISPLAY_CHECKPOINT_REF = '.lattice/generated/store-display/last-verified.json';
// s5: a few hundred bytes beside the checkpoint: which source it holds and the file identity it was written with.
const DISPLAY_CHECKPOINT_HEAD_REF = '.lattice/generated/store-display/last-verified.head.json';
const DISPLAY_CHECKPOINT_HEAD_SCHEMA = 'lattice.todo_store_display_checkpoint_head.v1';
const DISPLAY_CHECKPOINT_SCHEMA = 'lattice.todo_store_display_checkpoint.v1';
const DISPLAY_SOURCE_SCHEMA = 'lattice.todo_store_display_source.v1';
// Protects memory: the display checkpoint is a derived cache read whole, and over this size it is rebuilt instead of read.
const DISPLAY_CHECKPOINT_MAX_BYTES = 64 * 1_048_576;

/** Any display-read error as public {code, detail}; an untyped fault is warned server-side only. */
function displayFault(error) {
  if (error instanceof TodoStoreError) return { code: error.code, detail: { ...error.detail } };
  process.emitWarning(`Store display read fault: ${error?.stack ?? error}`, { code: 'LATTICE_STORE_DISPLAY_READ_FAULT' });
  return { code: 'STORE_READ_FAULT', detail: { reason: 'unexpected_error' } };
}

function displayFailure(error) {
  const { code, detail } = displayFault(error);
  return { code, reason: detail.reason ?? null };
}

/** Raw bytes of a contained `.lattice/todo` file; no schema or digest checks. */
async function readRawStoreFile(repoRoot, ref, { missing = false } = {}) {
  if (typeof ref !== 'string') fail('STORE_INCONSISTENT', 'ref_invalid');
  const state = await pathState(repoRoot, ref, 'STORE_INCONSISTENT', { missing });
  if (state === null) return null;
  try { return await readFile(state.absolute); } catch { fail('STORE_INCONSISTENT', 'artifact_read_failed', { ref }); }
}

async function readRawStoreJson(repoRoot, ref) {
  const bytes = await readRawStoreFile(repoRoot, ref);
  const text = decodeUtf8(bytes, 'STORE_INCONSISTENT', 'invalid_utf8');
  try { return JSON.parse(text); } catch { fail('STORE_INCONSISTENT', 'json_invalid', { ref }); }
}

async function rawLastEventDigest(repoRoot, ref, { missing = false } = {}) {
  const bytes = await readRawStoreFile(repoRoot, ref, { missing });
  if (bytes === null) return null;
  const lines = decodeUtf8(bytes, 'STORE_INCONSISTENT', 'invalid_utf8').split('\n').filter(Boolean);
  let digest;
  try { digest = JSON.parse(lines.at(-1)).event_digest; } catch { fail('STORE_INCONSISTENT', 'json_invalid', { ref }); }
  if (typeof digest !== 'string') fail('STORE_INCONSISTENT', 'event_digest_missing', { ref });
  return digest;
}

async function readRawManifest(repoRoot) {
  if (await readRawStoreFile(repoRoot, MANIFEST_REF, { missing: true }) === null) {
    await failManifestMissing(repoRoot);
  }
  const manifest = await readRawStoreJson(repoRoot, MANIFEST_REF);
  if (manifest === null || typeof manifest !== 'object' || !Array.isArray(manifest.members)) {
    fail('STORE_INCONSISTENT', 'manifest_members_unenumerable', { ref: MANIFEST_REF });
  }
  return manifest;
}

function sortDisplayMembers(members) {
  return members.sort((left, right) => String(left.plan_key).localeCompare(String(right.plan_key)));
}

async function observeDisplaySource(repoRoot, manifest) {
  const diagnostics = [];
  const members = [];
  for (const descriptor of manifest.members) {
    const entry = descriptor !== null && typeof descriptor === 'object' ? descriptor : {};
    const planKey = nullableString(entry.plan_key);
    const observe = async (field, read) => {
      try { return await read(); } catch (error) {
        diagnostics.push({ plan_key: planKey, field, ...displayFailure(error) });
        return null;
      }
    };
    const journalRef = nullableString(entry.journal_ref);
    members.push({
      plan_key: planKey,
      active_plan_version: nullableString(entry.active_plan_version),
      plan_digest: await observe('plan_digest', async () => {
        const digest = (await readRawStoreJson(repoRoot, entry.plan_ref))?.plan_digest;
        if (typeof digest !== 'string') fail('STORE_INCONSISTENT', 'plan_digest_missing');
        return digest;
      }),
      topology_digest: nullableString(entry.topology_digest),
      lifecycle_head: await observe('lifecycle_head', () => rawLastEventDigest(repoRoot, journalRef)),
      plan_scoped_head: journalRef === null ? null : await observe('plan_scoped_head', () => (
        rawLastEventDigest(repoRoot, planScopedJournalRef(journalRef), { missing: true }))),
    });
  }
  return {
    schema: DISPLAY_SOURCE_SCHEMA,
    repository_identity: sha256Bytes(Buffer.from(await canonicalRepoRoot(repoRoot), 'utf8')),
    project_id: nullableString(manifest.project_id),
    manifest_digest: nullableString(manifest.manifest_digest),
    members: sortDisplayMembers(members),
    diagnostics,
  };
}

async function verifiedDisplaySource(repoRoot, store) {
  return {
    schema: DISPLAY_SOURCE_SCHEMA,
    repository_identity: sha256Bytes(Buffer.from(await canonicalRepoRoot(repoRoot), 'utf8')),
    project_id: store.project_id,
    manifest_digest: store.manifest.manifest_digest,
    members: sortDisplayMembers(store.members.map(({ descriptor, plan, journal, plan_scoped: planScoped }) => ({
      plan_key: descriptor.plan_key,
      active_plan_version: descriptor.active_plan_version,
      plan_digest: plan.plan_digest,
      topology_digest: descriptor.topology_digest,
      lifecycle_head: journal.events.at(-1).event_digest,
      plan_scoped_head: planScoped.events.at(-1)?.event_digest ?? null,
    }))),
    diagnostics: [],
  };
}

/**
 * The existing read model without implementation bytes; JSON-serializable. s5: no deep copy (it cost ~0.2 s on the bellteam Store):
 * the strict read is private to this call, every field left is JSON data (strings, numbers, plain objects), and the members are
 * rebuilt here, so nothing outside the result holds them.
 */
function displayStoreView(store) {
  return {
    schema: store.schema, project_id: store.project_id, manifest: store.manifest,
    members: store.members.map(({ journal, plan_scoped: planScoped, ...member }) => ({
      ...member,
      journal: { events: journal.events },
      plan_scoped: { ref: planScoped.ref, events: planScoped.events },
    })),
  };
}

function checkpointDigest(checkpoint) {
  const { checkpoint_digest: _digest, ...body } = checkpoint;
  return sha256Bytes(Buffer.from(JSON.stringify(body), 'utf8'));
}

/**
 * Returns the checkpoint attributable to this repository, or null. Never writes.
 * A readable current projectId must match; without one (broken manifest) the realpath
 * repository identity attributes it, since the file lives in this repository's .lattice.
 */
async function readDisplayCheckpoint(repoRoot, projectId) {
  const root = await canonicalRepoRoot(repoRoot);
  const absolute = path.resolve(root, DISPLAY_CHECKPOINT_REF);
  let checkpoint;
  try {
    const stats = await lstat(absolute);
    if (stats.isSymbolicLink() || !stats.isFile() || stats.size > DISPLAY_CHECKPOINT_MAX_BYTES) return null;
    if (await realpath(absolute) !== absolute) return null;
    checkpoint = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await readFile(absolute)));
  } catch { return null; }
  const valid = exactRecord(checkpoint, ['schema', 'verified_at', 'source', 'store', 'checkpoint_digest'])
    && checkpoint.schema === DISPLAY_CHECKPOINT_SCHEMA
    && isStrictTodoTimestamp(checkpoint.verified_at)
    && checkpoint.checkpoint_digest === checkpointDigest(checkpoint)
    && checkpoint.source?.schema === DISPLAY_SOURCE_SCHEMA
    && checkpoint.source.repository_identity === sha256Bytes(Buffer.from(root, 'utf8'))
    && typeof checkpoint.source.project_id === 'string'
    && (typeof projectId !== 'string' || checkpoint.source.project_id === projectId)
    && checkpoint.store?.project_id === checkpoint.source.project_id && Array.isArray(checkpoint.store.members);
  return valid ? checkpoint : null;
}

const displaySourceDigest = (source) => sha256Bytes(Buffer.from(JSON.stringify(source), 'utf8'));

/**
 * s5: what the retained checkpoint holds, without reading it: the head names the source digest and the size and mtime of the
 * checkpoint file it was written with. 'same' = it holds `source`, 'other' = another one (the caller replaces it unread).
 * Any doubt (no head, another writer touched the file) is 'unknown' and the caller compares the checkpoint itself, as before.
 */
async function displayCheckpointHead(repoRoot, source) {
  try {
    const root = await canonicalRepoRoot(repoRoot);
    const head = JSON.parse(await readFile(path.resolve(root, DISPLAY_CHECKPOINT_HEAD_REF), 'utf8'));
    if (!exactRecord(head, ['schema', 'source_digest', 'size', 'mtime_ms'])
      || head.schema !== DISPLAY_CHECKPOINT_HEAD_SCHEMA) return 'unknown';
    const absolute = path.resolve(root, DISPLAY_CHECKPOINT_REF);
    const stats = await lstat(absolute);
    const described = !stats.isSymbolicLink() && stats.isFile() && stats.size === head.size && stats.mtimeMs === head.mtime_ms
      && await realpath(absolute) === absolute;
    if (!described) return 'unknown';
    return head.source_digest === displaySourceDigest(source) ? 'same' : 'other';
  } catch { return 'unknown'; }
}

async function publishDisplayCheckpointHead(repoRoot, source) {
  const root = await canonicalRepoRoot(repoRoot);
  const stats = await lstat(path.resolve(root, DISPLAY_CHECKPOINT_REF));
  await atomicWrite(path.resolve(root, DISPLAY_CHECKPOINT_HEAD_REF), Buffer.from(JSON.stringify({
    schema: DISPLAY_CHECKPOINT_HEAD_SCHEMA, source_digest: displaySourceDigest(source), size: stats.size, mtime_ms: stats.mtimeMs,
  }), 'utf8'));
}

async function publishDisplayCheckpoint(repoRoot, { verified_at: verifiedAt, source, store }) {
  const root = await canonicalRepoRoot(repoRoot);
  await ensureGeneratedDirectory(root, DISPLAY_CHECKPOINT_REF);
  // s5: the store is serialized once (37.8 MB on bellteam): the digest covers the object without checkpoint_digest, the file adds it last.
  const body = Buffer.from(JSON.stringify({ schema: DISPLAY_CHECKPOINT_SCHEMA, verified_at: verifiedAt, source, store }), 'utf8');
  const digest = sha256Bytes(body);
  await atomicWrite(path.resolve(root, DISPLAY_CHECKPOINT_REF),
    Buffer.concat([body.subarray(0, -1), Buffer.from(`,"checkpoint_digest":"${digest}"}`, 'utf8')]));
}

async function readRawDisplayMembers(repoRoot, manifest) {
  const members = [];
  const dropped = [];
  for (const descriptor of manifest.members) {
    const entry = descriptor !== null && typeof descriptor === 'object' ? descriptor : {};
    const planKey = nullableString(entry.plan_key);
    let snapshot;
    try { snapshot = await readRawStoreJson(repoRoot, entry.snapshot_ref); } catch (error) {
      dropped.push({ plan_key: planKey, snapshot_ref: nullableString(entry.snapshot_ref), ...displayFailure(error) });
      continue;
    }
    // Plans are immutable per version; an unreadable plan drops only the plan, not the member.
    let plan = null;
    try { plan = await readRawStoreJson(repoRoot, entry.plan_ref); } catch (error) {
      dropped.push({ plan_key: planKey, plan_ref: nullableString(entry.plan_ref), ...displayFailure(error) });
    }
    members.push({ descriptor, plan, snapshot });
  }
  return { members, dropped };
}

/** Cheap unverified change hint for display polling; never validation or recovery. */
export async function readTodoStoreDisplaySource({ repoRoot = process.cwd() } = {}) {
  const root = path.resolve(repoRoot);
  let manifest;
  try { manifest = await readRawManifest(root); } catch (error) {
    // No Store yet is an observation like display read's, not a probe failure.
    if (error?.code !== 'STORE_UNINITIALIZED') throw error;
    const source = await observeDisplaySource(root, { members: [] });
    source.diagnostics.push({ plan_key: null, field: 'manifest', code: error.code, reason: error.detail.reason });
    return source;
  }
  return observeDisplaySource(root, manifest);
}

/**
 * n2-store-outgoing: the live cross-project edges a chart waits on, `{project_id, edges}`, without a Store replay.
 * Edges live only in each member's plan-scoped chain (the consumer's); this reads the manifest and those chains
 * (`verify: false`, as every read) and skips the lifecycle replay, snapshots, phases and graph validation. An edge is
 * the same record as `projectTodoCrossPlanDependencies` (tombstones applied, same order) whose `from` is another
 * project. A chart with no Store is `{project_id: null, edges: []}`; a corrupt chain throws the typed Store error, so a
 * caller can tell "unread" from "no edges". Read-only, no on-disk change; the filtered events are memoized per process.
 */
export async function readTodoOutgoingConnections({ repoRoot = process.cwd() } = {}) {
  try {
    const { project_id: projectId, edges } = await readStoreStableWith({ repoRoot: path.resolve(repoRoot) }, readOutgoingConnections);
    return { project_id: projectId, edges };
  } catch (error) {
    if (error?.code === 'STORE_UNINITIALIZED') return { project_id: null, edges: [] };
    throw error;
  }
}

const OUTGOING_EVENT_KINDS = new Set(['cross_plan_dependency', 'cross_plan_dependency_removed', 'connection_resolved', 'connection_removed']);

async function readOutgoingConnections({ repoRoot }) {
  const manifest = await readManifest(repoRoot);
  const members = [];
  for (const { journal_ref: journalRef } of manifest.members) {
    const files = [path.resolve(repoRoot, planScopedJournalRef(journalRef)),
      path.resolve(repoRoot, path.dirname(journalRef), PLAN_SCOPED_SEALED_DIRECTORY)];
    const events = await memoByFileIdentity(files, async () => (
      await readPlanScopedJournal(repoRoot, journalRef, { verify: false, kinds: OUTGOING_EVENT_KINDS })
    ).events.filter(({ kind }) => OUTGOING_EVENT_KINDS.has(kind)), 'outgoing');
    members.push({ plan_scoped: { events } });
  }
  const edges = projectTodoCrossPlanDependencies(members)
    .filter(({ from }) => from.project_id !== manifest.project_id)
    .map(({ from, to, reason, event_digest: eventDigest, connected_at: connectedAt, resolution }) => (
      { from, to, reason, event_digest: eventDigest, connected_at: connectedAt, resolution }));
  return { project_id: manifest.project_id, manifest, edges };
}

/** Display-only envelope: verified > unverified current raw > last_verified > unavailable. */
export async function readTodoStoreForDisplay({ repoRoot = process.cwd(), now } = {}) {
  const root = path.resolve(repoRoot);
  const verifiedAt = new Date(now ?? Date.now()).toISOString();
  let inconsistency;
  try {
    const strict = await readStoreStableWith({ repoRoot: root, now, acceptTail: true }, readTodoStoreView);
    const store = displayStoreView(strict);
    const source = await verifiedDisplaySource(root, strict);
    try {
      const head = await displayCheckpointHead(root, source);
      if (head !== 'same') {
        const retained = head === 'other' ? null : await readDisplayCheckpoint(root, source.project_id);
        if (JSON.stringify(retained?.source) !== JSON.stringify(source)) {
          await publishDisplayCheckpoint(root, { verified_at: verifiedAt, source, store });
        }
        // The retained checkpoint (or the new one) holds this source: remember it so the next read need not open the file.
        await publishDisplayCheckpointHead(root, source);
      }
    } catch (error) {
      process.emitWarning(`Store display checkpoint was not published: ${error?.detail?.reason ?? error?.code ?? error}`, {
        code: 'LATTICE_STORE_DISPLAY_CHECKPOINT_PUBLICATION_FAILED',
      });
    }
    return { state: 'verified', store, verified_at: verifiedAt, source, inconsistency: null, dropped_members: [] };
  } catch (error) {
    inconsistency = displayFault(error);
  }
  let manifest = null;
  try { manifest = await readRawManifest(root); } catch (error) { displayFault(error); }
  let dropped = [];
  if (manifest !== null) {
    const raw = await readRawDisplayMembers(root, manifest);
    dropped = raw.dropped;
    if (raw.members.length > 0) {
      return {
        state: 'unverified',
        store: { project_id: nullableString(manifest.project_id), manifest, members: raw.members },
        verified_at: null,
        source: await observeDisplaySource(root, manifest),
        inconsistency,
        dropped_members: dropped,
      };
    }
  }
  const checkpoint = await readDisplayCheckpoint(root, nullableString(manifest?.project_id));
  if (checkpoint !== null) {
    return {
      state: 'last_verified', store: checkpoint.store, verified_at: checkpoint.verified_at,
      source: checkpoint.source, inconsistency, dropped_members: dropped,
    };
  }
  return { state: 'unavailable', store: null, verified_at: null, source: null, inconsistency, dropped_members: dropped };
}
