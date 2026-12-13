// Store source cutover: staged cutover, recovery and phase V3 source inventory.
// Part of the Store split (Issue #350); src/todo-store.mjs re-exports the public surface.
import { fsyncDirectory } from './fs-dir-sync.mjs';
import { sha256Bytes } from './hash-chain.mjs';
import { canonicalizeTodoArtifact, exactRecord, isTodoDigest, isTodoIdentifier, todoSelfDigest } from './todo-contracts.mjs';
import { parseTodoSourceRef, todoCutoverArchiveSourceRef, validatePhaseTodoRevision, validateTodoRevisionSet } from './todo-revision.mjs';
import { matchesTodoSourceLineDigest } from './todo-source-line-eol.mjs';
import { lstat, mkdir, readFile, readdir, realpath, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { SOURCE_CUTOVER_BARRIER_REF, STORE_LOCK_HELD, STORE_ROOT_REF, TodoStoreError, atomicWrite, atomicWriteMode, createTodoStoreWriter, exactFileOrNull, fail } from './todo-store-base.mjs';
import { liveReplacementPreservesListStructure, markdownCheckboxState } from './todo-store-evidence.mjs';
import { canonicalLine, decodeUtf8, parseCanonicalJsonLine, pathState } from './todo-store-journal.mjs';
import { applyPhaseTodoRevision } from './todo-store-phase-revision.mjs';
import { readRetainedVersion } from './todo-store-retained.mjs';
import { applyTodoRevision, applyTodoRevisionSet } from './todo-store-revision.mjs';
import { parsePhaseRevisionMarker, parseRevisionMarker, parseRevisionSetMarker, phaseV3PublishedSourceBytes, verifyRevisionSources } from './todo-store-sources.mjs';

export async function recoverSourceCutover(repoRoot, now) {
  const barrierBytes = await exactFileOrNull(path.resolve(repoRoot, SOURCE_CUTOVER_BARRIER_REF));
  if (barrierBytes === null) return;
  const barrier = parseCanonicalJsonLine(barrierBytes, {
    code: 'SOURCE_CUTOVER_RECOVERY_REQUIRED', reason: 'barrier_invalid',
    validate: (value) => (exactRecord(value, ['schema', 'revision_digest'])
      && value.schema === 'lattice.todo_source_cutover_barrier.v1' && isTodoDigest(value.revision_digest))
      || (exactRecord(value, ['schema', 'revision_set_digest', 'revision_digests'])
        && value.schema === 'lattice.todo_source_cutover_set_barrier.v1'
        && isTodoDigest(value.revision_set_digest) && Array.isArray(value.revision_digests)
        && value.revision_digests.every(isTodoDigest)),
  });
  const isSet = barrier.schema === 'lattice.todo_source_cutover_set_barrier.v1';
  const matches = [];
  async function visit(ref, depth, parse) {
    const directory = path.resolve(repoRoot, ref);
    let entries;
    try {
      const state = await lstat(directory);
      if (!state.isDirectory() || state.isSymbolicLink()) fail('REVISION_CONFLICT', 'revision_directory_unsafe');
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) { if (error?.code === 'ENOENT') return; throw error; }
    for (const entry of entries) {
      if (!isTodoIdentifier(entry.name) || !entry.isDirectory() || entry.isSymbolicLink()) {
        fail('REVISION_CONFLICT', 'revision_directory_unsafe');
      }
      const childRef = path.posix.join(ref, entry.name);
      if (depth > 1) { await visit(childRef, depth - 1, parse); continue; }
      const markerState = await pathState(repoRoot, `${childRef}/marker.json`, 'REVISION_CONFLICT', { missing: true });
      if (markerState === null) continue;
      const bytes = await exactFileOrNull(markerState.absolute);
      if (bytes === null) continue;
      const marker = parse(bytes);
      if ((isSet ? marker.revision_set_digest : marker.revision.revision_digest)
        === (isSet ? barrier.revision_set_digest : barrier.revision_digest)) matches.push(marker);
    }
  }
  if (isSet) {
    await visit(`${STORE_ROOT_REF}/transactions/revision-sets`, 1, parseRevisionSetMarker);
  } else {
    await visit(`${STORE_ROOT_REF}/transactions/revisions`, 2, parseRevisionMarker);
    await visit(`${STORE_ROOT_REF}/transactions/phase-v3`, 2, parsePhaseRevisionMarker);
  }
  if (matches.length !== 1) fail('SOURCE_CUTOVER_RECOVERY_REQUIRED', 'source_cutover_recovery_required');
  const marker = matches[0];
  const genesis = isSet ? marker.entries[0].genesis : marker.genesis;
  const options = { repoRoot, now, writer: createTodoStoreWriter({ caller: 'g5-authoring' }),
    actor: genesis.actor, recordedAt: genesis.recorded_at, provenance: genesis.provenance,
    [STORE_LOCK_HELD]: STORE_LOCK_HELD };
  if (!isSet) {
    const apply = marker.revision.schema.startsWith('lattice.phase_')
      ? applyPhaseTodoRevision : applyTodoRevision;
    await apply({ ...options, revision: marker.revision });
    return;
  }
  const revisions = marker.entries.map(({ revision }) => revision);
  if (canonicalizeTodoArtifact(barrier.revision_digests) !== canonicalizeTodoArtifact(revisions
    .filter(({ schema }) => schema === 'lattice.todo_revision.v2').map(({ revision_digest: digest }) => digest))) {
    fail('SOURCE_CUTOVER_RECOVERY_REQUIRED', 'barrier_invalid');
  }
  for (const schema of ['lattice.todo_revision_set.v1', 'lattice.todo_revision_set.v2', 'lattice.todo_revision_set.v3']) {
    const revisionSet = { schema, project_id: marker.project_id, revisions, revision_set_digest: '' };
    revisionSet.revision_set_digest = todoSelfDigest(revisionSet, 'revision_set_digest');
    if (revisionSet.revision_set_digest === marker.revision_set_digest && validateTodoRevisionSet(revisionSet)) {
      await applyTodoRevisionSet({ ...options, revisionSet });
      return;
    }
  }
  fail('SOURCE_CUTOVER_RECOVERY_REQUIRED', 'source_cutover_recovery_required');
}

export async function rejectCompetingRevisionTransaction(repoRoot, revision) {
  const root = path.join(repoRoot, STORE_ROOT_REF, 'transactions', 'revisions', revision.plan_key);
  let names;
  try {
    const state = await lstat(root);
    if (state.isSymbolicLink() || !state.isDirectory()) {
      fail('REVISION_CONFLICT', 'revision_transaction_root_unsafe');
    }
    names = await readdir(root);
  } catch (error) {
    if (error instanceof TodoStoreError) throw error;
    if (error?.code === 'ENOENT') return;
    throw error;
  }
  for (const name of names) {
    if (!isTodoIdentifier(name)) fail('REVISION_CONFLICT', 'revision_transaction_entry_invalid');
    const markerBytes = await exactFileOrNull(path.join(root, name, 'marker.json'));
    if (markerBytes === null) fail('REVISION_CONFLICT', 'revision_marker_missing');
    const marker = parseRevisionMarker(markerBytes);
    if (canonicalizeTodoArtifact(marker.revision.predecessor)
        === canonicalizeTodoArtifact(revision.predecessor)
      && marker.revision.revision_digest !== revision.revision_digest) {
      fail('REVISION_CONFLICT', 'revision_bytes_conflict');
    }
  }
}

export async function rejectCompetingPhaseV3Transaction(repoRoot, revision) {
  const root = path.join(repoRoot, STORE_ROOT_REF, 'transactions', 'phase-v3', revision.plan_key);
  let names;
  try {
    const state = await lstat(root);
    const canonicalRepoRoot = await realpath(repoRoot);
    const canonicalRoot = path.resolve(canonicalRepoRoot, path.relative(repoRoot, root));
    if (state.isSymbolicLink() || !state.isDirectory() || await realpath(root) !== canonicalRoot) {
      fail('REVISION_CONFLICT', 'revision_transaction_root_unsafe');
    }
    names = await readdir(root);
  } catch (error) {
    if (error instanceof TodoStoreError) throw error;
    if (error?.code === 'ENOENT') return;
    throw error;
  }
  for (const name of names) {
    if (!isTodoIdentifier(name)) fail('REVISION_CONFLICT', 'revision_transaction_entry_invalid');
    const directory = path.join(root, name);
    const state = await lstat(directory);
    const canonicalDirectory = path.join(await realpath(root), name);
    if (state.isSymbolicLink() || !state.isDirectory()
      || await realpath(directory) !== canonicalDirectory) {
      fail('REVISION_CONFLICT', 'revision_transaction_entry_invalid');
    }
    const markerBytes = await exactFileOrNull(path.join(directory, 'marker.json'));
    if (markerBytes === null) {
      if (name !== revision.desired_plan.plan_version) {
        fail('REVISION_CONFLICT', 'revision_marker_missing');
      }
      for (const artifact of await readdir(directory, { withFileTypes: true })) {
        if (!artifact.isFile() || artifact.isSymbolicLink()
          || !/^\.marker\.json\.\d+\.[0-9a-f]{12}\.tmp$/u.test(artifact.name)) {
          fail('REVISION_CONFLICT', 'revision_marker_missing');
        }
      }
      continue;
    }
    const marker = parsePhaseRevisionMarker(markerBytes);
    if (canonicalizeTodoArtifact(marker.revision.predecessor)
        === canonicalizeTodoArtifact(revision.predecessor)
      && marker.revision.revision_digest !== revision.revision_digest) {
      fail('REVISION_CONFLICT', 'revision_bytes_conflict');
    }
  }
}

export async function publishRevisionArtifact(staged, finalAbsolute, expected) {
  const finalBytes = await exactFileOrNull(finalAbsolute);
  if (finalBytes !== null) {
    if (!finalBytes.equals(expected)) fail('REVISION_CONFLICT', 'revision_bytes_conflict');
    return;
  }
  let stagedBytes = await exactFileOrNull(staged);
  if (stagedBytes === null) {
    await atomicWrite(staged, expected);
    stagedBytes = expected;
  }
  if (!stagedBytes.equals(expected)) fail('REVISION_CONFLICT', 'revision_bytes_conflict');
  await mkdir(path.dirname(finalAbsolute), { recursive: true });
  await rename(staged, finalAbsolute);
  await fsyncDirectory(path.dirname(finalAbsolute));
}

function splitSourceLines(bytes) {
  const lines = [];
  let start = 0;
  for (let index = 0; index <= bytes.length; index += 1) {
    if (index === bytes.length || bytes[index] === 0x0a) {
      lines.push({ start, end: index, bytes: bytes.subarray(start, index) });
      start = index + 1;
    }
  }
  return lines;
}

export async function safeRepoFile(repoRoot, ref, { missing = false } = {}) {
  const canonicalRoot = await realpath(repoRoot);
  const absolute = path.resolve(canonicalRoot, ref);
  if (!absolute.startsWith(`${canonicalRoot}${path.sep}`)) {
    fail('RECONCILIATION_INCOMPLETE', 'source_path_outside_repo', { ref });
  }
  let current = canonicalRoot;
  const parts = path.relative(canonicalRoot, absolute).split(path.sep).filter(Boolean);
  for (const part of parts.slice(0, -1)) {
    current = path.join(current, part);
    let state;
    try { state = await lstat(current); }
    catch (error) {
      if (missing && error?.code === 'ENOENT') return { absolute, missingParent: current };
      fail('RECONCILIATION_INCOMPLETE', 'source_path_missing', { ref });
    }
    if (state.isSymbolicLink() || !state.isDirectory() || await realpath(current) !== current) {
      fail('RECONCILIATION_INCOMPLETE', 'source_path_symlink', { ref });
    }
  }
  let state;
  try { state = await lstat(absolute); }
  catch (error) {
    if (missing && error?.code === 'ENOENT') return { absolute, missing: true };
    fail('RECONCILIATION_INCOMPLETE', 'source_path_missing', { ref });
  }
  if (state.isSymbolicLink() || !state.isFile() || state.nlink !== 1
    || await realpath(absolute) !== absolute) {
    fail('RECONCILIATION_INCOMPLETE', 'source_path_not_regular', { ref });
  }
  return { absolute, state, missing: false };
}

async function ensureSafeRepoParent(repoRoot, absolute) {
  const canonicalRoot = await realpath(repoRoot);
  if (!absolute.startsWith(`${canonicalRoot}${path.sep}`)) {
    fail('REVISION_CONFLICT', 'source_path_outside_repo');
  }
  let current = canonicalRoot;
  for (const part of path.relative(canonicalRoot, path.dirname(absolute)).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    try {
      const state = await lstat(current);
      if (state.isSymbolicLink() || !state.isDirectory() || await realpath(current) !== current) {
        fail('REVISION_CONFLICT', 'source_directory_unsafe');
      }
    } catch (error) {
      if (error instanceof TodoStoreError) throw error;
      if (error?.code !== 'ENOENT') throw error;
      await mkdir(current, { mode: 0o700 });
      await fsyncDirectory(path.dirname(current));
    }
  }
}

function sourceCutoverArchiveBytes(revision, originals) {
  const header = [
    '# Lattice ToDo archive',
    `Plan: ${revision.plan_key}`,
    `Batch: ${revision.source_cutover_batch.batch_id}`,
    `Revision: ${revision.revision_digest}`,
    '',
  ].join('\n');
  return Buffer.concat([Buffer.from(`${header}\n`, 'utf8'),
    ...originals.flatMap((line) => [line, Buffer.from('\n')])]);
}

export async function buildSourceCutoverImages(repoRoot, revision) {
  const batch = revision.source_cutover_batch;
  const archiveState = await safeRepoFile(repoRoot, batch.archive_ref, { missing: true });
  if (!archiveState.missing && !archiveState.missingParent) {
    fail('REVISION_CONFLICT', 'source_cutover_archive_exists', { archive_ref: batch.archive_ref });
  }
  const groups = new Map();
  const originals = [];
  for (const operation of batch.operations) {
    const parsed = parseTodoSourceRef(operation.source_ref);
    const state = await safeRepoFile(repoRoot, parsed.path);
    let group = groups.get(parsed.path);
    if (!group) {
      const before = await readFile(state.absolute);
      decodeUtf8(before, 'RECONCILIATION_INCOMPLETE', 'source_invalid_utf8');
      group = { ref: parsed.path, absolute: state.absolute, before,
        mode: state.state.mode & 0o7777, replacements: [] };
      groups.set(parsed.path, group);
    }
    const line = splitSourceLines(group.before)[parsed.line - 1]?.bytes;
    if (line === undefined) fail('RECONCILIATION_INCOMPLETE', 'source_line_missing', {
      source_ref: operation.source_ref,
    });
    if (!matchesTodoSourceLineDigest(line, operation.source_digest)) {
      fail('RECONCILIATION_INCOMPLETE', 'source_digest_mismatch', { source_ref: operation.source_ref });
    }
    if (markdownCheckboxState(line) === null) {
      fail('RECONCILIATION_INCOMPLETE', 'source_item_not_todo', { source_ref: operation.source_ref });
    }
    if (!liveReplacementPreservesListStructure(line, operation.live_replacement)) {
      fail('RECONCILIATION_INCOMPLETE', 'live_replacement_breaks_list_structure', {
        source_ref: operation.source_ref,
      });
    }
    originals.push(line);
    const replacement = Buffer.from(`${operation.live_replacement}${line.at(-1) === 0x0d ? '\r' : ''}`, 'utf8');
    group.replacements.push({ line: parsed.line, replacement });
  }
  const files = [...groups.values()].sort((left, right) => left.ref.localeCompare(right.ref));
  for (const file of files) {
    const lines = splitSourceLines(file.before);
    let after = file.before;
    for (const replacement of file.replacements.sort((left, right) => right.line - left.line)) {
      const target = lines[replacement.line - 1];
      after = Buffer.concat([after.subarray(0, target.start), replacement.replacement,
        after.subarray(target.end)]);
    }
    file.after = after;
  }
  return { files, archive: { ref: batch.archive_ref, absolute: archiveState.absolute,
    bytes: sourceCutoverArchiveBytes(revision, originals) } };
}

export async function stageSourceCutover(transaction, revision, images) {
  const files = [];
  for (const [index, file] of images.files.entries()) {
    const beforeName = `source-${index}-before.bin`;
    const afterName = `source-${index}-after.bin`;
    await atomicWrite(path.join(transaction, beforeName), file.before);
    await atomicWrite(path.join(transaction, afterName), file.after);
    files.push({ ref: file.ref, before: beforeName, after: afterName, mode: file.mode,
      before_digest: sha256Bytes(file.before), after_digest: sha256Bytes(file.after) });
  }
  await atomicWrite(path.join(transaction, 'source-archive.bin'), images.archive.bytes);
  const descriptor = {
    schema: 'lattice.todo_source_cutover_stage.v1', revision_digest: revision.revision_digest,
    archive_ref: images.archive.ref, archive_digest: sha256Bytes(images.archive.bytes), files,
  };
  await atomicWrite(path.join(transaction, 'source-cutover.json'), canonicalLine(descriptor));
  return descriptor;
}

export async function loadSourceCutoverStage(repoRoot, transaction, revision) {
  const bytes = await exactFileOrNull(path.join(transaction, 'source-cutover.json'));
  if (bytes === null) fail('SOURCE_CUTOVER_RECOVERY_REQUIRED', 'source_cutover_stage_missing');
  let descriptor;
  try { descriptor = JSON.parse(decodeUtf8(bytes, 'SOURCE_CUTOVER_RECOVERY_REQUIRED', 'stage_invalid')); }
  catch (error) {
    if (error instanceof TodoStoreError) throw error;
    fail('SOURCE_CUTOVER_RECOVERY_REQUIRED', 'stage_invalid');
  }
  if (!bytes.equals(canonicalLine(descriptor))) {
    fail('SOURCE_CUTOVER_RECOVERY_REQUIRED', 'stage_invalid');
  }
  const expectedRefs = [...new Set(revision.source_cutover_batch.operations.map((operation) => (
    parseTodoSourceRef(operation.source_ref).path)))].sort();
  if (!exactRecord(descriptor, [
    'schema', 'revision_digest', 'archive_ref', 'archive_digest', 'files',
  ]) || descriptor.schema !== 'lattice.todo_source_cutover_stage.v1'
    || descriptor.revision_digest !== revision.revision_digest
    || descriptor.archive_ref !== revision.source_cutover_batch.archive_ref
    || !isTodoDigest(descriptor.archive_digest) || !Array.isArray(descriptor.files)
    || descriptor.files.length !== expectedRefs.length) {
    fail('SOURCE_CUTOVER_RECOVERY_REQUIRED', 'stage_invalid');
  }
  const files = [];
  for (const [index, file] of descriptor.files.entries()) {
    const expectedBefore = `source-${index}-before.bin`;
    const expectedAfter = `source-${index}-after.bin`;
    if (!exactRecord(file, [
      'ref', 'before', 'after', 'mode', 'before_digest', 'after_digest',
    ]) || file.ref !== expectedRefs[index] || file.before !== expectedBefore
      || file.after !== expectedAfter || !isTodoDigest(file.before_digest)
      || !isTodoDigest(file.after_digest)) {
      fail('SOURCE_CUTOVER_RECOVERY_REQUIRED', 'source_cutover_stage_invalid');
    }
    const beforeAbsolute = path.resolve(transaction, file.before);
    const afterAbsolute = path.resolve(transaction, file.after);
    if (path.dirname(beforeAbsolute) !== transaction || path.dirname(afterAbsolute) !== transaction) {
      fail('SOURCE_CUTOVER_RECOVERY_REQUIRED', 'source_cutover_stage_invalid');
    }
    const before = await exactFileOrNull(beforeAbsolute);
    const after = await exactFileOrNull(afterAbsolute);
    if (before === null || after === null || sha256Bytes(before) !== file.before_digest
      || sha256Bytes(after) !== file.after_digest) {
      fail('SOURCE_CUTOVER_RECOVERY_REQUIRED', 'source_cutover_stage_invalid');
    }
    if (!Number.isSafeInteger(file.mode) || file.mode < 0 || file.mode > 0o7777) {
      fail('SOURCE_CUTOVER_RECOVERY_REQUIRED', 'source_cutover_stage_invalid');
    }
    const state = await safeRepoFile(repoRoot, file.ref);
    if ((state.state.mode & 0o7777) !== file.mode) {
      fail('SOURCE_CUTOVER_RECOVERY_REQUIRED', 'source_cutover_stage_invalid');
    }
    const lines = splitSourceLines(before);
    let expectedAfterBytes = before;
    const replacements = [];
    for (const operation of revision.source_cutover_batch.operations) {
      const source = parseTodoSourceRef(operation.source_ref);
      if (source.path !== file.ref) continue;
      const line = lines[source.line - 1];
      if (line === undefined || !matchesTodoSourceLineDigest(line.bytes, operation.source_digest)
        || markdownCheckboxState(line.bytes) === null
        || !liveReplacementPreservesListStructure(line.bytes, operation.live_replacement)) {
        fail('SOURCE_CUTOVER_RECOVERY_REQUIRED', 'source_cutover_stage_invalid');
      }
      replacements.push({ line: source.line, start: line.start, end: line.end,
        bytes: phaseV3PublishedSourceBytes(operation, line.bytes) });
    }
    for (const replacement of replacements.sort((left, right) => right.line - left.line)) {
      expectedAfterBytes = Buffer.concat([expectedAfterBytes.subarray(0, replacement.start),
        replacement.bytes, expectedAfterBytes.subarray(replacement.end)]);
    }
    if (!after.equals(expectedAfterBytes)) {
      fail('SOURCE_CUTOVER_RECOVERY_REQUIRED', 'source_cutover_stage_invalid');
    }
    files.push({ ...file, absolute: state.absolute, beforeAbsolute, afterAbsolute, before, after });
  }
  const archiveBytes = await exactFileOrNull(path.join(transaction, 'source-archive.bin'));
  const originalByRef = new Map(files.map((file) => [file.ref, splitSourceLines(file.before)]));
  const originals = revision.source_cutover_batch.operations.map((operation) => {
    const source = parseTodoSourceRef(operation.source_ref);
    return originalByRef.get(source.path)?.[source.line - 1]?.bytes;
  });
  if (archiveBytes === null || sha256Bytes(archiveBytes) !== descriptor.archive_digest
    || originals.some((line) => line === undefined)
    || !archiveBytes.equals(sourceCutoverArchiveBytes(revision, originals))) {
    fail('SOURCE_CUTOVER_RECOVERY_REQUIRED', 'source_cutover_stage_invalid');
  }
  const archiveAbsolute = path.resolve(await realpath(repoRoot), descriptor.archive_ref);
  return { descriptor, files, archive: { absolute: archiveAbsolute, bytes: archiveBytes } };
}

export async function publishSourceCutover(repoRoot, staged) {
  await ensureSafeRepoParent(repoRoot, staged.archive.absolute);
  const existingArchive = await exactFileOrNull(staged.archive.absolute);
  if (existingArchive === null) await atomicWriteMode(staged.archive.absolute, staged.archive.bytes, 0o644);
  else if (!existingArchive.equals(staged.archive.bytes)) {
    fail('SOURCE_CUTOVER_RECOVERY_REQUIRED', 'archive_bytes_conflict');
  }
  for (const file of staged.files) {
    const current = await readFile(file.absolute);
    if (current.equals(file.after)) continue;
    if (!current.equals(file.before)) {
      fail('SOURCE_CUTOVER_RECOVERY_REQUIRED', 'source_bytes_conflict', { source_ref: file.ref });
    }
    await atomicWriteMode(file.absolute, file.after, file.mode);
  }
}

export async function rollbackSourceCutover(staged, barrierAbsolute, { removeBarrier = true } = {}) {
  for (const file of staged.files) {
    const current = await readFile(file.absolute);
    if (current.equals(file.after)) await atomicWriteMode(file.absolute, file.before, file.mode);
    else if (!current.equals(file.before)) return false;
  }
  const archive = await exactFileOrNull(staged.archive.absolute);
  if (archive !== null) {
    if (!archive.equals(staged.archive.bytes)) return false;
    await rm(staged.archive.absolute);
    await fsyncDirectory(path.dirname(staged.archive.absolute));
  }
  if (removeBarrier) {
    await rm(barrierAbsolute, { force: true });
    await fsyncDirectory(path.dirname(barrierAbsolute));
  }
  return true;
}

export async function cleanupPhaseV3Staging(transaction, staged) {
  const known = new Set(['source-archive.bin', 'source-cutover.json', 'source-originals.md']);
  await rm(path.join(transaction, 'source-cutover.json'), { force: true });
  await fsyncDirectory(transaction);
  for (const file of staged.files ?? []) {
    if (path.dirname(file.beforeAbsolute) !== transaction || path.dirname(file.afterAbsolute) !== transaction) {
      fail('SOURCE_CUTOVER_RECOVERY_REQUIRED', 'source_cutover_stage_invalid');
    }
    await rm(file.beforeAbsolute, { force: true });
    await rm(file.afterAbsolute, { force: true });
  }
  for (const name of await readdir(transaction)) {
    if (known.has(name) || /^source-\d+-(?:before|after)\.bin$/u.test(name)) {
      await rm(path.join(transaction, name), { force: true });
    }
  }
  await fsyncDirectory(transaction);
}

export async function predecessorSourceInventory(repoRoot, previous) {
  if (previous.revision?.source_inventory !== undefined) return previous.revision.source_inventory;
  // b10: walk the revision bindings (no scan of every retained version); a compacted version is rebuilt exactly.
  const base = `${STORE_ROOT_REF}/plans/${previous.plan.plan_key}`;
  const cache = new Map(); const visited = new Set();
  for (let version = previous.revision?.predecessor?.plan_version ?? null; version !== null && !visited.has(version);) {
    visited.add(version);
    const candidate = await readRetainedVersion(repoRoot, base, version, previous.plan, cache).catch(() => null);
    const { plan, revision } = candidate ?? {};
    if (!plan || plan.plan_key !== previous.plan.plan_key) break;
    if (revision && revision.project_id === plan.project_id && revision.plan_key === plan.plan_key
      && canonicalizeTodoArtifact(revision.desired_plan) === canonicalizeTodoArtifact(plan)
      && revision.source_inventory !== undefined) return revision.source_inventory;
    version = revision?.predecessor?.plan_version ?? null;
  }
  return { active: [], excluded_tombstones: [] };
}

export async function verifyEffectivePhaseTodoRevisionSources(options = {}) {
  const repoRoot = path.resolve(options.repoRoot ?? process.cwd());
  const member = options.member;
  const revision = member?.revision;
  if (!validatePhaseTodoRevision(revision)
    || canonicalizeTodoArtifact(revision.desired_plan)
      !== canonicalizeTodoArtifact(member?.plan)) {
    fail('REVISION_INVALID', 'phase_revision_schema_or_digest_invalid');
  }
  const inventory = revision.schema === 'lattice.phase_todo_revision.v3'
    ? revision.source_inventory : await predecessorSourceInventory(repoRoot, member);
  await verifyRevisionSources(repoRoot, inventory);
  return inventory;
}

export function validatePhaseV3SourceInventoryDiff(previousInventory, revision) {
  const desired = revision.source_inventory;
  const previousActive = new Map(previousInventory.active.map((entry) => [entry.task_id, entry]));
  const desiredTombstoneKeys = new Set(desired.excluded_tombstones.map((entry) => (
    `${entry.source_ref}\0${entry.source_digest}`)));
  for (const entry of previousInventory.active) {
    const active = desired.active.find(({ task_id }) => task_id === entry.task_id);
    const continued = active?.source_ref === entry.source_ref && active.source_digest === entry.source_digest;
    const relocated = revision.source_cutover_batch.operations.some((operation, index) => {
      if (operation.source_ref !== entry.source_ref || operation.source_digest !== entry.source_digest) {
        return false;
      }
      const archiveRef = todoCutoverArchiveSourceRef(revision.source_cutover_batch, index);
      return operation.disposition === 'active'
        ? desired.active.some((candidate) => candidate.task_id === operation.task_id
          && candidate.source_ref === archiveRef && candidate.source_digest === operation.source_digest)
        : desired.excluded_tombstones.some((candidate) => candidate.source_ref === archiveRef
          && candidate.source_digest === operation.source_digest);
    });
    if (!continued && !relocated
      && !desiredTombstoneKeys.has(`${entry.source_ref}\0${entry.source_digest}`)) {
      fail('REVISION_INVALID', 'predecessor_source_silently_dropped', { task_id: entry.task_id });
    }
  }
  const previousTombstoneKeys = new Set(previousInventory.excluded_tombstones.map((entry) => (
    `${entry.source_ref}\0${entry.source_digest}`)));
  const previousSourceKeys = new Set([...previousTombstoneKeys,
    ...previousInventory.active.map((entry) => `${entry.source_ref}\0${entry.source_digest}`)]);
  if ([...previousTombstoneKeys].some((key) => !desiredTombstoneKeys.has(key))) {
    fail('REVISION_INVALID', 'predecessor_source_silently_dropped');
  }
  const expected = [
    ...desired.active.filter((entry) => {
      const old = previousActive.get(entry.task_id);
      return old?.source_ref !== entry.source_ref || old.source_digest !== entry.source_digest;
    }).map((entry) => `active\0${entry.task_id}\0${entry.source_ref}\0${entry.source_digest}`),
    ...desired.excluded_tombstones.filter((entry) => (
      !previousSourceKeys.has(`${entry.source_ref}\0${entry.source_digest}`)
    )).map((entry) => `excluded\0null\0${entry.source_ref}\0${entry.source_digest}`),
  ].sort();
  const actual = revision.source_cutover_batch.operations.map((operation, index) => (
    `${operation.disposition}\0${operation.task_id}\0${todoCutoverArchiveSourceRef(
      revision.source_cutover_batch, index)}\0${operation.source_digest}`)).sort();
  if (canonicalizeTodoArtifact(actual) !== canonicalizeTodoArtifact(expected)) {
    fail('REVISION_INVALID', 'source_cutover_inventory_diff_mismatch');
  }
}
