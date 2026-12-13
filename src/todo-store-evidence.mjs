// Store evidence verification: reachable objects, evidence and import-source verifiers, narrative anchors.
// Part of the Store split (Issue #350); src/todo-store.mjs re-exports the public surface.
import { gitCatFileBatch, gitSync } from './git-process.mjs';
import { sha256Bytes } from './hash-chain.mjs';
import { TODO_LIMITS, canonicalizeTodoArtifact, exactRecord, isTodoDoneMessage, isTodoIdentifier, validateEvidenceDescriptor, validateTodoImportSource } from './todo-contracts.mjs';
import { matchesTodoSourceLineDigest } from './todo-source-line-eol.mjs';
import path from 'node:path';
import { fail } from './todo-store-base.mjs';

export function mergedTaskKey(refValue) {
  return `${refValue.project_id}\0${refValue.plan_key}\0${refValue.task_id}`;
}

// Temporary adapter until Store receives the Plan callback from its caller.

/**
 * refsから辿れるobject idの集合。repositoryごとに1度だけ数え、以後は使い回す。
 *
 * 到達可能性を見ないと、手元にだけ在るdangling blobを「検証済み」と読んでしまう。
 */
const reachableObjectCache = new Map();
function reachableObjects(absoluteRepo) {
  const cached = reachableObjectCache.get(absoluteRepo);
  if (cached !== undefined) return cached;
  let set;
  try {
    // evidence-ref: Lattice's evidence anchors (refs/lattice/evidence/*, not seam refs) keep evidence from gc; anchored is not committed.
    const stdout = gitSync(['rev-list', '--objects', '--exclude=refs/lattice/evidence/*', '--all'],
      { cwd: absoluteRepo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
        maxBuffer: Infinity });
    set = new Set();
    for (const line of stdout.split('\n')) {
      const oid = line.slice(0, 40);
      if (oid.length === 40) set.add(oid);
    }
  } catch {
    // 数えられない環境では到達可能性で落とさない。判定できないことを「到達不能」へ丸めると、
    // 既存recordが一斉に読めなくなる。ここは厳しさより「誤って否定しない」を採る。
    set = { has: () => true };
  }
  reachableObjectCache.set(absoluteRepo, set);
  return set;
}

// blob は内容アドレスなので oid が同じなら bytes は不変。gantt serve 等が store を再読する
// たびに同じ evidence blob を git 子起動で読み直すのを避ける（Windows のウィンドウ雪崩と
// 走査コストの主犯）。成功した読みだけを覚え、失敗は覚えない（repo 状態は変わりうる）。
// b11: 覚えるのは bytes ではなく sha256 だけ（検証が使うのはそれだけ）。件数上限は置かない:
// 以前の512件上限を超えた store（本番 bellteam-dev-added）は、超えた分と追い出しのたびに
// 1件ずつ git を起動し、1回の書込みの 16 s のうち 13 s を使っていた。
const evidenceBlobDigestCache = new Map();
const EVIDENCE_PREFETCH_BATCH = 128;

function readEvidenceBlobDigest(absoluteRepo, oid) {
  const key = `${absoluteRepo}\0${oid}`;
  const cached = evidenceBlobDigestCache.get(key);
  if (cached !== undefined) return cached;
  const [entry] = gitCatFileBatch([oid], {
    cwd: absoluteRepo, maxBodyBytes: TODO_LIMITS.narrativeSectionBytes + 1,
  });
  // child_processのmaxBufferはprocess出力の総量を制限するだけで、証拠1件の意味上限ではない。
  // 契約上限はbytesで明示判定し、process bufferの打切りを意味判定に使わない。
  if (entry.missing || entry.type !== 'blob'
    || entry.bytes.length > TODO_LIMITS.narrativeSectionBytes) throw new Error('not bounded blob');
  const digest = sha256Bytes(entry.bytes);
  evidenceBlobDigestCache.set(key, digest);
  return digest;
}

/**
 * b11: what a writer's replay needs from evidence. `replay` discards the verifier's answer (only a thrown refusal changes the
 * outcome), and the only refusals are a malformed descriptor and an unknown repository. A writer therefore checks those two
 * without reading the blob; reading every done task's blob through git on every write cost 13 s of a 16 s `todo add` on
 * bellteam-dev-added. The blob itself is read by readers (the `evidence_unverified` annotation) and, hard, for the new event.
 */
export function structuralEvidenceVerifier(manifest) {
  const repositories = new Set(manifest.repositories.map((repo) => repo.repo_id));
  return (descriptor) => {
    if (isTodoDoneMessage(descriptor)) return true;
    if (!validateEvidenceDescriptor(descriptor)) fail('STORE_INCONSISTENT', 'evidence_descriptor_invalid');
    if (!repositories.has(descriptor.repo_id)) fail('STORE_INCONSISTENT', 'evidence_repo_missing');
    return true;
  };
}

export function structuralImportSourceVerifier(descriptor) {
  if (!validateTodoImportSource(descriptor)) fail('STORE_INCONSISTENT', 'import_source_descriptor_invalid');
  return true;
}

/** `todo verify` only (k4): can a recorded evidence blob be read back with its digest and reached from a ref? Reads and writes never ask. */
function evidenceVerifier(manifest, repoRoot) {
  const repositories = new Map(manifest.repositories.map((repo) => [repo.repo_id, repo.path]));
  return (descriptor) => {
    if (isTodoDoneMessage(descriptor)) return true; // plain text: nothing to read back
    if (!validateEvidenceDescriptor(descriptor)) fail('STORE_INCONSISTENT', 'evidence_descriptor_invalid');
    const repoRef = repositories.get(descriptor.repo_id);
    if (repoRef === undefined) fail('STORE_INCONSISTENT', 'evidence_repo_missing');
    const absoluteRepo = path.resolve(repoRoot, repoRef);
    try {
      // An object being present is not the same as a fresh clone being able to read it: a dangling blob passes `cat-file`.
      return readEvidenceBlobDigest(absoluteRepo, descriptor.git_blob_oid) === descriptor.content_digest
        && reachableObjects(absoluteRepo).has(descriptor.git_blob_oid);
    } catch {
      return false;
    }
  };
}

/**
 * b11: `todo verify`'s explicit, opt-in evidence check (read-only): the tasks of `member` whose recorded evidence blob
 * cannot be read back with its digest (or is not reachable from a ref). Reads in `cat-file --batch` chunks. Reads and writes
 * no longer do this; it was the `evidence_unverified` annotation.
 */
export function findUnverifiedTodoEvidence({ repoRoot, store, member }) {
  const cache = { commits: new Set(), blobs: new Map() };
  prefetchVerificationObjects(store.manifest, repoRoot, member.journal.events, cache);
  const verifyEvidence = evidenceVerifier(store.manifest, repoRoot);
  const verifyImportSource = importSourceVerifier(repoRoot, false, cache);
  return member.tasks.filter((task) => {
    if (task.evidence === null) return false;
    const context = { plan_key: member.plan.plan_key, task_id: task.task_id, event_digest: null };
    return !(validateTodoImportSource(task.evidence)
      ? verifyImportSource(task.evidence, context) : verifyEvidence(task.evidence, context));
  });
}

/**
 * Read-only (a12): the evidence blob is present with its recorded digest but no ref reaches it yet,
 * i.e. it is waiting for a commit (message evidence or an uncommitted file). Missing or changed
 * bytes are not "uncommitted" and stay evidence_unverified refusals.
 */
export function isTodoEvidenceUncommitted({ repoRoot, store, evidence }) {
  if (!validateEvidenceDescriptor(evidence)) return false;
  const repoRef = store.manifest.repositories.find(({ repo_id: id }) => id === evidence.repo_id)?.path;
  if (repoRef === undefined) return false;
  const absoluteRepo = path.resolve(repoRoot, repoRef);
  try {
    return readEvidenceBlobDigest(absoluteRepo, evidence.git_blob_oid) === evidence.content_digest
      && !reachableObjects(absoluteRepo).has(evidence.git_blob_oid);
  } catch {
    return false;
  }
}

function pinnedSourceLine(repoRoot, source, cache = null) {
  // commit の型検査と blob 読みを 1 回の cat-file --batch へまとめる（object ごとの git
  // 子起動はWindowsで可視コンソールを開き、起動コストだけで走査を桁で遅くする）。
  const objectSpec = `${source.source_commit}:${source.origin_plan_ref}`;
  const needCommit = cache === null || !cache.commits.has(source.source_commit);
  let blob = cache?.blobs.get(objectSpec);
  if (needCommit || blob === undefined) {
    const names = [...(needCommit ? [source.source_commit] : []), ...(blob === undefined ? [objectSpec] : [])];
    const entries = gitCatFileBatch(names, {
      cwd: repoRoot, maxBodyBytes: TODO_LIMITS.narrativeSectionBytes + 1,
    });
    if (needCommit) {
      const commitEntry = entries.shift();
      if (commitEntry.missing || commitEntry.type !== 'commit') throw new Error('not commit');
      cache?.commits.add(source.source_commit);
    }
    if (blob === undefined) {
      const blobEntry = entries.shift();
      // commitとblobを同じbatchで読むと総buffer予算は2件分になる。source 1件の意味上限は
      // cacheへ入れる前に実bytesで判定する。
      if (blobEntry.missing || blobEntry.type !== 'blob'
        || blobEntry.bytes.length > TODO_LIMITS.narrativeSectionBytes) throw new Error('not bounded source blob');
      blob = blobEntry.bytes;
      cache?.blobs.set(objectSpec, blob);
    }
  }
  let start = 0;
  let line = 1;
  for (let index = 0; index < blob.length; index += 1) {
    if (blob[index] !== 0x0a) continue;
    if (line === source.origin_line) return blob.subarray(start, index);
    start = index + 1;
    line += 1;
  }
  if (start < blob.length && line === source.origin_line) return blob.subarray(start);
  throw new Error('line outside blob');
}

// 検証対象objectの一括prefetch。event payloadに現れるevidence記述子とimport sourceを
// 収集し、repoごとに1回の`cat-file --batch`でcacheへseedする。object 1個=spawn 1回の
// 雪崩はWindowsで起動単価66〜100msになり、evidenceが育ったstoreのstatusを桁で遅くする。
// 成功した読みだけをcacheへ入れ、missing・型不一致・batchごと失敗（repo不在等の境界）は
// 何もcacheしない——正誤の裁定は従来どおりper-objectの検証経路が同じ結果を出す。
function prefetchVerificationObjects(manifest, repoRoot, events, pinnedSourceCache) {
  const candidates = [];
  for (const event of events) {
    // 改版genesisはevent直下のstate_migrationでtask状態（evidence込み）を搬送する。
    // replayがcarry系だけを復元・検証するので、収集も同じpolicyへ揃える。
    if (Array.isArray(event.state_migration)) {
      for (const migration of event.state_migration) {
        if (['carry', 'carry_reconciled_metadata', 'acquire_phase'].includes(migration.state_policy)
          && migration.state !== null && typeof migration.state === 'object'
          && migration.state.evidence !== null && typeof migration.state.evidence === 'object') {
          candidates.push(migration.state.evidence);
        }
      }
    }
    const payload = event.payload;
    if (payload === null || typeof payload !== 'object') continue;
    if (payload.evidence !== null && typeof payload.evidence === 'object') candidates.push(payload.evidence);
    if (payload.decision_evidence !== null && typeof payload.decision_evidence === 'object') {
      candidates.push(payload.decision_evidence);
    }
    if (Array.isArray(payload.evidence_slots)) {
      for (const slot of payload.evidence_slots) {
        if (slot !== null && typeof slot === 'object'
          && slot.evidence !== null && typeof slot.evidence === 'object') candidates.push(slot.evidence);
      }
    }
  }
  const repositories = new Map(manifest.repositories.map((repo) => [repo.repo_id, repo.path]));
  const oidsByRepo = new Map();
  const pinnedCommits = new Set();
  const pinnedSpecs = new Set();
  for (const candidate of candidates) {
    if (validateEvidenceDescriptor(candidate)) {
      const repoRef = repositories.get(candidate.repo_id);
      if (repoRef === undefined) continue;
      const absoluteRepo = path.resolve(repoRoot, repoRef);
      if (evidenceBlobDigestCache.has(`${absoluteRepo}\0${candidate.git_blob_oid}`)) continue;
      let oids = oidsByRepo.get(absoluteRepo);
      if (oids === undefined) oidsByRepo.set(absoluteRepo, oids = new Set());
      oids.add(candidate.git_blob_oid);
    } else if (validateTodoImportSource(candidate) && pinnedSourceCache !== null) {
      if (!pinnedSourceCache.commits.has(candidate.source_commit)) pinnedCommits.add(candidate.source_commit);
      const spec = `${candidate.source_commit}:${candidate.origin_plan_ref}`;
      if (!pinnedSourceCache.blobs.has(spec)) pinnedSpecs.add(spec);
    }
  }
  for (const [absoluteRepo, oids] of oidsByRepo) {
    // One `cat-file --batch` per EVIDENCE_PREFETCH_BATCH oids keeps the output buffer bounded.
    const all = [...oids];
    for (let start = 0; start < all.length; start += EVIDENCE_PREFETCH_BATCH) {
      const chunk = all.slice(start, start + EVIDENCE_PREFETCH_BATCH);
      let entries;
      try {
        entries = gitCatFileBatch(chunk, {
          cwd: absoluteRepo, maxBodyBytes: TODO_LIMITS.narrativeSectionBytes + 1,
        });
      } catch { continue; }
      // seedしないだけで正誤は変えない: 上限超過bodyは単体読みのmaxBufferでは読めない
      // （＝従来は未検証）ので、batch同乗の予算合算で検証済みへ昇格させない。
      chunk.forEach((oid, index) => {
        const entry = entries[index];
        if (entry.missing || entry.type !== 'blob' || entry.bytes.length > TODO_LIMITS.narrativeSectionBytes) return;
        evidenceBlobDigestCache.set(`${absoluteRepo}\0${oid}`, sha256Bytes(entry.bytes));
      });
    }
  }
  const pinnedNames = [...pinnedCommits, ...pinnedSpecs];
  if (pinnedNames.length === 0) return;
  let entries;
  try {
    entries = gitCatFileBatch(pinnedNames, {
      cwd: repoRoot, maxBodyBytes: TODO_LIMITS.narrativeSectionBytes + 1,
    });
  } catch { return; }
  let index = 0;
  for (const commit of pinnedCommits) {
    const entry = entries[index];
    index += 1;
    if (!entry.missing && entry.type === 'commit') pinnedSourceCache.commits.add(commit);
  }
  for (const spec of pinnedSpecs) {
    const entry = entries[index];
    index += 1;
    if (!entry.missing && entry.type === 'blob'
      && entry.bytes.length <= TODO_LIMITS.narrativeSectionBytes) {
      pinnedSourceCache.blobs.set(spec, entry.bytes);
    }
  }
}

export function markdownCheckboxState(lineBytes) {
  if (lineBytes.length >= 3 && lineBytes[0] === 0xef && lineBytes[1] === 0xbb && lineBytes[2] === 0xbf) return null;
  let line;
  try { line = new TextDecoder('utf-8', { fatal: true }).decode(lineBytes); } catch { return null; }
  const match = /^[\t ]*(?:[-+*]|\d+[A-Za-z]?\.|\d+\))[\t ]+\[([ xX])\](?:[\t ]+.*?)?\r?$/u.exec(line);
  if (match === null) return null;
  return match[1] === ' ' ? 'unchecked' : 'checked';
}

export function liveReplacementPreservesListStructure(lineBytes, replacement) {
  let line;
  try { line = new TextDecoder('utf-8', { fatal: true }).decode(lineBytes); } catch { return false; }
  const source = /^([\t ]*)([-+*]|\d+[A-Za-z]?\.|\d+\))[\t ]+\[[ xX]\](?:[\t ]+.*)?\r?$/u.exec(line);
  const target = /^([\t ]*)([-+*]|\d+[A-Za-z]?\.|\d+\))[\t ]+.+$/u.exec(replacement);
  return source !== null && target !== null && source[1] === target[1] && source[2] === target[2];
}

export function importSourceVerifier(repoRoot, hard, cache = null, newEventDigest = null) {
  return (descriptor, context = {}) => {
    if (!validateTodoImportSource(descriptor)) fail('STORE_INCONSISTENT', 'import_source_descriptor_invalid');
    if (newEventDigest !== null && context.event_digest !== newEventDigest) return true; // b11, as evidenceVerifier
    try {
      pinnedSourceLine(repoRoot, descriptor, cache);
      return true;
    } catch {
      if (newEventDigest !== null && context.event_digest !== newEventDigest) return false;
      if (hard) fail('STORE_INCONSISTENT', 'import_source_unverified', {
        ...context,
        next_action: 'verify_source_commit_origin_path_and_line_then_retry',
      });
      return false;
    }
  };
}

function narrativeAnchorSource(value) {
  return exactRecord(value, [
    'task_id', 'origin_plan_ref', 'origin_line', 'source_commit', 'checkbox_state',
  ]) && isTodoIdentifier(value.task_id)
    && ['checked', 'unchecked', 'absent', 'ambiguous'].includes(value.checkbox_state)
    && validateTodoImportSource({
      schema: 'lattice.todo_import_source.v1', origin_plan_ref: value.origin_plan_ref,
      origin_line: value.origin_line, source_commit: value.source_commit,
    });
}

export function materializeImportedNarrativeAnchors(repoRoot, planInput, sources, cache = null) {
  if (sources === undefined) return planInput;
  if (!['lattice.todo_plan.v2', 'lattice.todo_plan.v6'].includes(planInput?.schema)
    || !Array.isArray(sources)
    || !sources.every(narrativeAnchorSource)) {
    throw new TypeError('imported narrative anchor sources are invalid');
  }
  const byTask = new Map(sources.map((source) => [source.task_id, source]));
  if (byTask.size !== sources.length
    || sources.some(({ task_id: taskId }) => !planInput.tasks.some((task) => task.task_id === taskId))) {
    throw new TypeError('imported narrative anchor sources do not match plan tasks');
  }
  return {
    ...planInput,
    tasks: planInput.tasks.map((task) => {
      const source = byTask.get(task.task_id);
      let narrativeAnchor = null;
      if (source !== undefined && task.narrative_ref === source.origin_plan_ref
        && ['checked', 'unchecked'].includes(source.checkbox_state)) {
        try {
          const line = pinnedSourceLine(repoRoot, source, cache);
          if (markdownCheckboxState(line) === source.checkbox_state) {
            narrativeAnchor = {
              origin_plan_ref: source.origin_plan_ref,
              origin_line: source.origin_line,
              source_commit: source.source_commit,
              source_line_digest: sha256Bytes(line),
            };
          }
        } catch {
          narrativeAnchor = null;
        }
      }
      return { ...task, narrative_anchor: narrativeAnchor };
    }),
  };
}

export function verifyPlanNarrativeAnchors(repoRoot, plan, trustedPlan = null, cache = null) {
  if (!['lattice.todo_plan.v2', 'lattice.todo_plan.v3', 'lattice.todo_plan.v4',
    'lattice.todo_plan.v5', 'lattice.todo_plan.v6', 'lattice.todo_plan.v7', 'lattice.todo_plan.v8',
    'lattice.todo_plan.v9', 'lattice.todo_plan.v10'].includes(plan.schema)) return;
  const trusted = new Map((['lattice.todo_plan.v2', 'lattice.todo_plan.v3', 'lattice.todo_plan.v4',
    'lattice.todo_plan.v5', 'lattice.todo_plan.v6', 'lattice.todo_plan.v7', 'lattice.todo_plan.v8',
    'lattice.todo_plan.v9', 'lattice.todo_plan.v10'].includes(trustedPlan?.schema)
    ? trustedPlan.tasks : [])
    .map((task) => [task.task_id, task.narrative_anchor]));
  for (const task of plan.tasks) {
    const anchor = task.narrative_anchor;
    if (anchor === null) continue;
    const previous = trusted.get(task.task_id);
    if (previous !== undefined
      && canonicalizeTodoArtifact(previous) === canonicalizeTodoArtifact(anchor)) continue;
    try {
      const line = pinnedSourceLine(repoRoot, anchor, cache);
      if (!matchesTodoSourceLineDigest(line, anchor.source_line_digest)
        || markdownCheckboxState(line) === null) {
        throw new Error('anchor mismatch');
      }
    } catch {
      fail('STORE_INCONSISTENT', 'narrative_anchor_unverified', {
        plan_key: plan.plan_key, task_id: task.task_id,
      });
    }
  }
}
