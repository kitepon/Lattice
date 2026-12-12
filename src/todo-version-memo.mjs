/**
 * perf-store: per-process memo for values derived from retained plan-version files (Store internal).
 *
 * A retained version directory is immutable history, but every Store read used to re-read and strictly re-validate
 * all of them (206 versions on a production plan: one `todo add` spent ~40 s re-digesting the same bytes). The memo
 * keys by absolute file paths and serves a value only while each file's identity (dev, ino, size, mtime, ctime) is
 * unchanged, so a replaced or newly published file is read again. A failing computation is not memoized.
 * Callers keep their own readdir, so new versions appear. Values stay small (digests, migrations), never whole plans.
 */
import { lstat } from 'node:fs/promises';

// F11: a long-lived process (the gantt daemon) meets a new head version, so a new key, on every revision; the oldest
// entry goes first. Values are small (a lineage, digests: about 2 KB), so the cap bounds the memo near 40 MB, and it is
// far above the keys one read of a long plan touches (about 4 per retained version), so a read never evicts itself.
// shortcut: the cap counts entries, not bytes; upgrade if a value type with large payloads is memoized here.
// Protects memory: the memo is a derived cache, so the oldest entry is dropped past this count and recomputed on demand.
export const MEMO_MAX_ENTRIES = 20_000;
const memo = new Map();

async function fileIdentity(absolute) {
  try {
    const state = await lstat(absolute, { bigint: true });
    return `${state.dev}:${state.ino}:${state.size}:${state.mtimeNs}:${state.ctimeNs}`;
  } catch (error) {
    return error?.code === 'ENOENT' ? '-' : `!${error?.code}`;
  }
}

/** `mode` separates values computed from the same files under different checks (a read's and a writer's). */
export async function memoByFileIdentity(files, compute, mode = '') {
  const key = `${files.join('\0')}\0#${mode}`;
  const identity = (await Promise.all(files.map(fileIdentity))).join('|');
  const hit = memo.get(key);
  if (hit !== undefined && hit.identity === identity) {
    memo.delete(key); // least recently used goes first
    memo.set(key, hit);
    return hit.value;
  }
  const value = await compute();
  memo.delete(key);
  memo.set(key, { identity, value });
  if (memo.size > MEMO_MAX_ENTRIES) memo.delete(memo.keys().next().value);
  return value;
}
