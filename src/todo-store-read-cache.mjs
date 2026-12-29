// Derived read caches of the Store (dfd-store-read-perf.md): an in-process member memo and a cross-process cache of closed
// members. Never canonical: any mismatch, oversize or I/O problem is a miss and the member is read in full.
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync } from 'node:fs';
import { lstat, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { atomicWrite, ensureGeneratedDirectory } from './todo-store-base.mjs';
import { PLAN_SCOPED_SEALED_DIRECTORY, planScopedJournalRef } from './todo-store-journal.mjs';
import { isPhaselessTodoPlanSchema } from './todo-store-view.mjs';
import { validatorFingerprint } from './todo-verified-receipts.mjs';

export const CLOSED_CACHE_REF = '.lattice/generated/store-read-cache/closed.json.gz';
export const CLOSED_CACHE_SCHEMA = 'lattice.todo_store_read_cache.v1';
// These four protect memory and disk only: past a cap the member is a cache miss, never a refusal.
export const MEMO_MAX_MEMBERS = 2048;
export const CLOSED_MEMBER_MAX_BYTES = 256 * 1024;
export const CLOSED_CACHE_MAX_BYTES = 16 * 1024 * 1024;
export const CLOSED_CACHE_MAX_FILE_BYTES = 4 * 1024 * 1024;

const memo = new Map(); // "root\0planKey" -> { identity, writeVerified, member }, least recently used first
const closed = new Map(); // root -> { entries: Map(planKey -> { identity, json, size }), bytes, dirty }

// Synchronous on purpose: a read asks thousands of these, and the promise form costs several times more per call.
const fileState = (absolute) => lstatSync(absolute, { bigint: true, throwIfNoEntry: false }) ?? null;

const stamp = (state) => (state === null ? '-' : `${state.dev}:${state.ino}:${state.size}:${state.mtimeNs}:${state.ctimeNs}`);

/** The sealed directory and, when present, every segment in it: an in-place edit changes a segment, not the directory. */
function sealedStamps(directory) {
  const state = fileState(directory);
  if (state === null || !state.isDirectory()) return [stamp(state)];
  const stamps = [stamp(state)];
  for (const name of readdirSync(directory).sort()) stamps.push(name, stamp(fileState(path.join(directory, name))));
  return stamps;
}

/**
 * Everything a member is computed from: validator code, the manifest facts it is checked against, and the identity of
 * every file read. `null` when a file cannot be observed, which means "do not cache".
 */
export function todoMemberIdentity(root, manifest, descriptor) {
  const code = validatorFingerprint();
  if (code === null) return null;
  try {
    const at = (ref) => path.resolve(root, ref);
    const version = path.dirname(at(descriptor.journal_ref));
    const journal = fileState(at(descriptor.journal_ref));
    const scoped = fileState(at(planScopedJournalRef(descriptor.journal_ref)));
    const scopedSealed = sealedStamps(path.join(version, PLAN_SCOPED_SEALED_DIRECTORY));
    const parts = [code, manifest.schema, manifest.project_id, manifest.repositories.map((repo) => repo.repo_id),
      descriptor.plan_key, descriptor.active_plan_version, descriptor.plan_ref, descriptor.journal_ref,
      descriptor.snapshot_ref, descriptor.topology_digest, descriptor.journal_head_digest,
      descriptor.active_revision_digest ?? null,
      stamp(fileState(at(descriptor.plan_ref))),
      stamp(fileState(at(path.posix.join(path.posix.dirname(descriptor.plan_ref), 'revision.json')))),
      stamp(journal), journal === null ? stamp(fileState(at(`${descriptor.journal_ref}.gz`))) : '-',
      sealedStamps(path.join(version, 'sealed')),
      stamp(fileState(at(descriptor.snapshot_ref))), stamp(scoped), scopedSealed];
    return {
      key: createHash('sha256').update(JSON.stringify(parts)).digest('hex'),
      // SW-1: only a chain with no bytes at all may be hydrated with an empty active buffer.
      planScopedAbsent: scoped === null && scopedSealed.length === 1 && scopedSealed[0] === '-',
    };
  } catch { return null; }
}

/** A fresh envelope bound to the caller's live manifest descriptor, its plan-scoped events isolated (SW-2). */
function bind(member, descriptor) {
  return { ...member, descriptor, plan_scoped: { ...member.plan_scoped, events: [...member.plan_scoped.events] } };
}

export function memoizedTodoMember(root, descriptor, identity, { forWrite }) {
  const key = `${root}\0${descriptor.plan_key}`;
  const entry = memo.get(key);
  if (entry === undefined || entry.identity !== identity.key || (forWrite && !entry.writeVerified)) return null;
  memo.delete(key); memo.set(key, entry);
  return bind(entry.member, descriptor);
}

export function memoizeTodoMember(root, member, identity, { writeVerified }) {
  const key = `${root}\0${member.descriptor.plan_key}`;
  memo.delete(key);
  memo.set(key, { identity: identity.key, writeVerified, member: bind(member, member.descriptor) });
  if (memo.size > MEMO_MAX_MEMBERS) memo.delete(memo.keys().next().value);
}

/** Every Store write in this process drops the repository's memo. */
export function invalidateTodoStoreMemo(root) {
  for (const key of memo.keys()) if (key.startsWith(`${root}\0`)) memo.delete(key);
}

/** For tests: forget what this process holds, as a new process would. */
export function resetTodoStoreReadCache() {
  memo.clear();
  closed.clear();
}

/** Done or retired tasks and no open Phase. A phaseless plan's implicit terminal audit is not a Phase of its own. */
export function isClosedTodoMember(member) {
  return !member.snapshot_stale
    && member.tasks.every(({ status }) => status === 'done' || status === 'retired')
    && (isPhaselessTodoPlanSchema(member.plan.schema)
      || member.phases.every(({ status }) => status === 'accepted' || status === 'closed_unaudited'));
}

/** Load the closed-member file once per process. Format: a header line, then a `[planKey, identity]` and a member line each. */
export async function attachClosedMemberCache(root) {
  if (closed.has(root)) return;
  const store = { entries: new Map(), bytes: 0, dirty: false };
  closed.set(root, store);
  const code = validatorFingerprint();
  if (code === null) return;
  try {
    const absolute = path.join(root, CLOSED_CACHE_REF);
    const stats = await lstat(absolute);
    if (!stats.isFile() || stats.size > CLOSED_CACHE_MAX_FILE_BYTES || await realpath(absolute) !== absolute) return;
    const lines = gunzipSync(await readFile(absolute), { maxOutputLength: CLOSED_CACHE_MAX_BYTES + 1024 * 1024 })
      .toString('utf8').split('\n');
    const header = JSON.parse(lines[0]);
    if (header?.schema !== CLOSED_CACHE_SCHEMA || header.fingerprint !== code) return;
    for (let index = 1; index + 1 < lines.length; index += 2) {
      const [planKey, identity] = JSON.parse(lines[index]);
      const size = Buffer.byteLength(lines[index + 1]);
      store.entries.set(planKey, { identity, json: lines[index + 1], size });
      store.bytes += size;
    }
  } catch { /* a cache miss */ }
}

export function cachedClosedMember(root, descriptor, identity) {
  const entry = closed.get(root)?.entries.get(descriptor.plan_key);
  if (entry === undefined || entry.identity !== identity.key) return null;
  try {
    const value = JSON.parse(entry.json);
    return {
      descriptor, plan: value.plan, revision: value.revision,
      // No journal buffers: a writer names its target in `bypassCachePlanKeys`.
      journal: { events: value.events },
      plan_scoped: { ref: value.plan_scoped.ref, events: value.plan_scoped.events,
        activeBytes: identity.planScopedAbsent ? Buffer.alloc(0) : undefined, sealed: [] },
      snapshot: value.snapshot, tasks: value.tasks, phases: value.phases, coordination: value.coordination,
      plan_created_at: value.plan_created_at, snapshot_stale: false,
    };
  } catch { return null; }
}

function drop(store, planKey) {
  const entry = store.entries.get(planKey);
  if (entry === undefined) return;
  store.entries.delete(planKey);
  store.bytes -= entry.size;
}

function largest(store) {
  let found = null;
  for (const [planKey, { size }] of store.entries) if (found === null || size > found.size) found = { planKey, size };
  return found;
}

/** The caller passes only closed members whose replay passed the writer's structural verifiers. */
export function stageClosedMember(root, member, identity) {
  const store = closed.get(root);
  const planKey = member.descriptor.plan_key;
  if (store === undefined || store.entries.get(planKey)?.identity === identity.key) return;
  const json = JSON.stringify({ plan: member.plan, revision: member.revision, events: member.journal.events,
    plan_scoped: { ref: member.plan_scoped.ref, events: member.plan_scoped.events }, snapshot: member.snapshot,
    tasks: member.tasks, phases: member.phases, coordination: member.coordination,
    plan_created_at: member.plan_created_at });
  const size = Buffer.byteLength(json);
  drop(store, planKey);
  if (size > CLOSED_MEMBER_MAX_BYTES) return;
  // Full: only a larger entry gives way. Evicting by age would rewrite the file on every read of a chart over the cap.
  while (store.bytes + size > CLOSED_CACHE_MAX_BYTES) {
    const victim = largest(store);
    if (victim === null || victim.size <= size) return;
    drop(store, victim.planKey);
  }
  store.entries.set(planKey, { identity: identity.key, json, size });
  store.bytes += size;
  store.dirty = true;
}

/** Best-effort publication of what was staged since the last one; a failure leaves the cache as it was. */
export async function persistClosedMemberCache(root) {
  const store = closed.get(root);
  const code = validatorFingerprint();
  if (store === undefined || !store.dirty || code === null) return;
  store.dirty = false;
  try {
    let body;
    for (;;) {
      const lines = [JSON.stringify({ schema: CLOSED_CACHE_SCHEMA, fingerprint: code })];
      for (const [planKey, { identity, json }] of store.entries) lines.push(JSON.stringify([planKey, identity]), json);
      body = gzipSync(`${lines.join('\n')}\n`, { level: 1 });
      if (body.length <= CLOSED_CACHE_MAX_FILE_BYTES || store.entries.size === 0) break;
      drop(store, largest(store).planKey);
    }
    await ensureGeneratedDirectory(root, CLOSED_CACHE_REF);
    const absolute = path.join(root, CLOSED_CACHE_REF);
    await writeFile(path.join(path.dirname(absolute), '.gitignore'), '*\n', { flag: 'wx' })
      .catch((error) => { if (error?.code !== 'EEXIST') throw error; });
    await atomicWrite(absolute, body);
  } catch { /* derived data: the next read computes and tries again */ }
}
