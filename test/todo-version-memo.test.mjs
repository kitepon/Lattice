// perf-store: retained-version reads are memoized per process while the files are unchanged.
import assert from 'node:assert/strict';
import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { MEMO_MAX_ENTRIES, memoByFileIdentity } from '../src/todo-version-memo.mjs';

test('a value is computed once per unchanged file set and again when a file appears, changes or fails', async (context) => {
  const root = await mkdtemp(path.join(tmpdir(), 'lattice-version-memo-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const files = [path.join(root, 'plan.json'), path.join(root, 'revision.json')];
  let calls = 0;
  const read = () => memoByFileIdentity(files, async () => { calls += 1; return calls; });
  await writeFile(files[0], 'a');
  assert.equal(await read(), 1);
  assert.equal(await read(), 1);
  await writeFile(files[1], 'r');
  assert.equal(await read(), 2);
  await writeFile(`${files[0]}.tmp`, 'a');
  await rename(`${files[0]}.tmp`, files[0]);
  assert.equal(await read(), 3);
  await assert.rejects(memoByFileIdentity([path.join(root, 'x')], async () => { throw new Error('boom'); }), /boom/u);
  assert.equal(await memoByFileIdentity([path.join(root, 'x')], async () => 'ok'), 'ok');
});

// F11 (perf phase 2): the per-process version memo is bounded, least recently used first.
test('the memo holds at most MEMO_MAX_ENTRIES keys, drops the least recently used, and a hit stays fresh', async () => {
  let computed = 0;
  const get = (name) => memoByFileIdentity([`/nonexistent/memo-test/${name}`], async () => { computed += 1; return name; }, 'bound');
  await get('first');
  await get('second');
  for (let index = 0; index < MEMO_MAX_ENTRIES - 2; index += 1) await get(`fill-${index}`);
  assert.equal(computed, MEMO_MAX_ENTRIES);
  await get('first'); // a hit: now the most recent
  assert.equal(computed, MEMO_MAX_ENTRIES);
  await get('overflow'); // evicts 'second', the oldest
  assert.equal(computed, MEMO_MAX_ENTRIES + 1);
  assert.equal(await get('first'), 'first');
  assert.equal(computed, MEMO_MAX_ENTRIES + 1);
  assert.equal(await get('second'), 'second');
  assert.equal(computed, MEMO_MAX_ENTRIES + 2);
});
