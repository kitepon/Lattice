// run-store read/write, event batch publish, lifecycle lock, worker reaping (split from runtime-cli.mjs, Issue #350)
import path from 'node:path';
import { lstat, writeFile, rename, open, rm, readFile } from 'node:fs/promises';
import { rejectFutureRuntimeStoreSchema, readCommittedEpochStore } from './runtime-multi-epoch-store.mjs';
import { validateRunRequest, validateRuntimePlan, verifyRuntimePlanBinding, selfDigest, validateExecutorReceipt } from './runtime-contracts.mjs';
import { digestArtifact, canonicalizeArtifact } from './artifact-contracts.mjs';
import { verifyRunEventChain } from './runtime-event-store.mjs';
import { ManagedRuntimeError, observeManagedProcessStartIdentity } from './runtime-managed-supervisor.mjs';
import { randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { fsyncDirectory } from './fs-dir-sync.mjs';
import { acquireRuntimeLifecycleLock } from './runtime-lifecycle-lock.mjs';
import { COMPILE_RESULT_SCHEMA, CliContractError, KNOWN_ADAPTERS, RUN_STORE_ROOT, readBoundedJson } from './runtime-cli-common.mjs';

export function runStorePath(cwd, runId) {
  return path.join(cwd, ...RUN_STORE_ROOT, runId);
}

export async function readRunStore(runDir) {
  let runState;
  try {
    runState = await lstat(runDir);
  } catch {
    throw new CliContractError('INVALID_RUN_STORE', 'run store directoryを読めない');
  }
  if (runState.isSymbolicLink() || !runState.isDirectory()) {
    throw new CliContractError('INVALID_RUN_STORE', 'run storeが安全なdirectoryではない');
  }
  const events = await readBoundedJson(path.join(runDir, 'events.json'), 'run events');
  if (!Array.isArray(events)) {
    throw new CliContractError('INVALID_RUN_STORE', 'events.jsonがarrayではない');
  }
  const meta = await readBoundedJson(path.join(runDir, 'run-meta.json'), 'run meta');
  rejectFutureRuntimeStoreSchema(meta?.schema, {
    artifact: 'run_meta', family: 'lattice.run_meta', expectedVersion: 2,
  });
  const compileArtifact = await readBoundedJson(
    path.join(runDir, 'plan-compile-result.json'), 'plan compile result',
  );
  const request = await readBoundedJson(path.join(runDir, 'request.json'), 'run request');
  const compileKeys = ['schema', 'request_digest', 'plan', 'manifests', 'schedule', 'graph_digest', 'result_digest'];
  const metaKeys = ['schema', 'run_id', 'executor_adapter', 'plan_digest'];
  const { result_digest: claimedCompileDigest, ...compileBody } = compileArtifact ?? {};
  const legacyMetaValid = meta !== null && typeof meta === 'object' && !Array.isArray(meta)
    && Object.keys(meta).sort().join('\0') === metaKeys.sort().join('\0')
    && meta.schema === 'lattice.run_meta.v1'
    && meta.run_id === request.request_id
    && KNOWN_ADAPTERS.includes(meta.executor_adapter)
    && compileArtifact?.plan?.plan_digest === meta.plan_digest;
  // v1だけがlegacy alias。その他はmulti-epoch readerへ渡し、既知familyの
  // 将来世代を破損storeへ潰さずtyped診断する。
  const managed = meta?.schema === 'lattice.run_meta.v1'
    ? null
    : await readCommittedEpochStore(runDir);
  const managedMetaValid = managed !== null
    && managed.meta.run_id === request.request_id
    && KNOWN_ADAPTERS.includes(managed.meta.executor_adapter)
    && managed.meta.created_plan_digest === compileArtifact.plan.plan_digest;
  if (!validateRunRequest(request)
    || (!legacyMetaValid && !managedMetaValid)
    || compileArtifact === null || typeof compileArtifact !== 'object' || Array.isArray(compileArtifact)
    || Object.keys(compileArtifact).sort().join('\0') !== compileKeys.sort().join('\0')
    || compileArtifact.schema !== COMPILE_RESULT_SCHEMA
    || claimedCompileDigest !== digestArtifact(compileBody)
    || compileArtifact.request_digest !== request.request_digest
    || !validateRuntimePlan(compileArtifact?.plan)
    || !verifyRuntimePlanBinding({ plan: compileArtifact.plan, request })
    ) {
    throw new CliContractError('INVALID_RUN_STORE', 'run storeのartifact bindingが不正');
  }
  if (managed === null) return { events, meta, compileArtifact, request, managed: null };
  return {
    events,
    meta: {
      schema: 'lattice.run_meta.v1',
      run_id: managed.meta.run_id,
      executor_adapter: managed.meta.executor_adapter,
      plan_digest: managed.bundle.plan.plan_digest,
    },
    compileArtifact: {
      ...compileArtifact,
      request_digest: managed.bundle.request.request_digest,
      plan: managed.bundle.plan,
      manifests: managed.bundle.manifests,
    },
    request: managed.bundle.request,
    managed,
  };
}

export async function writeJsonFile(filePath, value) {
  await writeFile(filePath, `${JSON.stringify(value, null, 1)}\n`, { mode: 0o600, flag: 'wx' });
}

export async function writeCanonicalJsonFile(filePath, value) {
  await writeFile(filePath, `${canonicalizeArtifact(value)}\n`, { mode: 0o600, flag: 'wx' });
}

export async function replaceEventsAtomically(runDir, events) {
  const temporaryPath = path.join(runDir, `.events-${process.pid}-${Date.now()}.tmp`);
  await writeJsonFile(temporaryPath, events);
  await rename(temporaryPath, path.join(runDir, 'events.json'));
}

export async function replaceNamedJsonAtomically(runDir, name, value) {
  await durableReplaceBytes(runDir, name, Buffer.from(`${JSON.stringify(value, null, 1)}\n`));
}

export async function replaceCanonicalJsonAtomically(directory, name, value) {
  await durableReplaceBytes(directory, name, Buffer.from(`${canonicalizeArtifact(value)}\n`));
}

function runtimeEventBatchReceiptName(transactionId, phase) {
  return `run-event-batch-${digestArtifact({ transaction_id: transactionId, phase })}.json`;
}

function sameDigestPrefix(left, right) {
  return left.length <= right.length && left.every((digest, index) => digest === right[index]);
}

/**
 * Recompileのrun event副作用をtransaction単位でexact-once publishする。
 * receiptをevents.jsonより先にdurable化するため、receipt直後のcrashは同じ
 * event object（recorded_atを含む）をroll-forwardできる。events.jsonはatomic
 * replaceだが、検証はpartial prefixも受け、別branchや別batchは拒否する。
 */
export async function publishRuntimeEventBatch({ runDir, transactionId, phase, planEpoch,
  bindingDigest, currentEvents, proposedBatch, crashInjector }) {
  if (!verifyRunEventChain({ events: currentEvents }).valid) {
    throw new ManagedRuntimeError('EVENT_CHAIN_INVALID', 'event batch publish前のrun event chainが不正');
  }
  const receiptName = runtimeEventBatchReceiptName(transactionId, phase);
  const receiptPath = path.join(runDir, receiptName);
  let receipt = await readBoundedJson(receiptPath, 'runtime event batch receipt').catch((error) => {
    if (error?.code === 'INPUT_UNREADABLE') return null;
    throw error;
  });
  if (receipt === null) {
    const combined = [...currentEvents, ...proposedBatch];
    const chain = verifyRunEventChain({ events: combined });
    if (!chain.valid) {
      throw new ManagedRuntimeError('EVENT_CHAIN_INVALID', 'recompile event batchのchainが不正');
    }
    receipt = {
      schema: 'lattice.runtime_run_event_batch_receipt.v1',
      transaction_id: transactionId,
      phase,
      plan_epoch: planEpoch,
      binding_digest: bindingDigest,
      base_event_digests: currentEvents.map((event) => event.event_digest),
      batch_events: structuredClone(proposedBatch),
      ordered_event_digests: proposedBatch.map((event) => event.event_digest),
      batch_digest: digestArtifact(proposedBatch.map((event) => event.event_digest)),
      receipt_digest: '',
    };
    receipt.receipt_digest = selfDigest(receipt, 'receipt_digest');
    await replaceCanonicalJsonAtomically(runDir, receiptName, receipt);
    if (typeof crashInjector === 'function') await crashInjector('after_run_event_batch_receipt', {
      transaction_id: transactionId, phase, receipt_digest: receipt.receipt_digest,
    });
  }
  const receiptValid = receipt?.schema === 'lattice.runtime_run_event_batch_receipt.v1'
    && receipt.transaction_id === transactionId
    && receipt.phase === phase
    && receipt.plan_epoch === planEpoch
    && receipt.binding_digest === bindingDigest
    && receipt.receipt_digest === selfDigest(receipt, 'receipt_digest')
    && Array.isArray(receipt.base_event_digests)
    && Array.isArray(receipt.batch_events)
    && Array.isArray(receipt.ordered_event_digests)
    && canonicalizeArtifact(receipt.batch_events.map((event) => event.event_digest))
      === canonicalizeArtifact(receipt.ordered_event_digests)
    && receipt.batch_digest === digestArtifact(receipt.ordered_event_digests);
  if (!receiptValid) {
    throw new ManagedRuntimeError('RECOMPILE_EVENT_BATCH_CONFLICT', 'event batch receiptのbindingが不正');
  }
  const currentDigests = currentEvents.map((event) => event.event_digest);
  const fullDigests = [...receipt.base_event_digests, ...receipt.ordered_event_digests];
  if (!sameDigestPrefix(currentDigests, fullDigests) && !sameDigestPrefix(fullDigests, currentDigests)) {
    throw new ManagedRuntimeError('RECOMPILE_EVENT_BATCH_CONFLICT', 'events.jsonがreceiptと異なるbranchにある');
  }
  if (currentDigests.length >= fullDigests.length) return currentEvents;
  if (currentDigests.length < receipt.base_event_digests.length) {
    throw new ManagedRuntimeError('RECOMPILE_EVENT_BATCH_CONFLICT', 'receiptのbase event chainが欠落している');
  }
  const baseEvents = currentEvents.slice(0, receipt.base_event_digests.length);
  const completed = [...baseEvents, ...receipt.batch_events];
  const chain = verifyRunEventChain({ events: completed });
  if (!chain.valid) {
    throw new ManagedRuntimeError('EVENT_CHAIN_INVALID', 'receiptから復元したevent batchのchainが不正');
  }
  await replaceEventsAtomically(runDir, completed);
  return completed;
}

export async function durableReplaceBytes(directory, name, bytes) {
  const temporaryPath = path.join(directory, `.${name}-${process.pid}-${randomUUID()}.tmp`);
  let handle;
  try {
    handle = await open(temporaryPath, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY, 0o600);
    await handle.writeFile(bytes);
    await handle.sync();
    await handle.close();
    handle = null;
    await rename(temporaryPath, path.join(directory, name));
    await fsyncDirectory(directory);
  } finally {
    if (handle) await handle.close().catch(() => {});
    await rm(temporaryPath, { force: true }).catch(() => {});
  }
}

export async function withLifecycleLock(runDir, action) {
  // managed mutationの正本lockはdurable supervisorが所有する。これはunmanaged/launch CLI競合だけを塞ぐ。
  const lockPath = path.join(runDir, '.cli-lifecycle.lock');
  const lock = await acquireRuntimeLifecycleLock({
    lockPath,
    sessionNonceDigest: digestArtifact({ run_dir: runDir, lock: '.cli-lifecycle.lock' }),
    operation: 'cli-lifecycle',
    requestId: randomUUID(),
  });
  try {
    return await action();
  } finally {
    await lock.release();
  }
}

export async function readScriptedControllerReceipt({
  runDir,
  controllerId,
  payloadDigest,
}) {
  const receiptPath = path.join(
    runDir,
    'controllers',
    controllerId,
    'receipts',
    `${payloadDigest}.json`,
  );
  const info = await lstat(receiptPath);
  if (!info.isFile() || info.isSymbolicLink()) {
    throw new ManagedRuntimeError(
      'ADAPTER_CONTROLLER_UNAVAILABLE',
      'scripted controller receipt sidecarがregular fileではない',
    );
  }
  const bytes = await readFile(receiptPath);
  let receipt;
  try {
    receipt = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new ManagedRuntimeError(
      'ADAPTER_CONTROLLER_UNAVAILABLE',
      'scripted controller receipt sidecarのJSONが不正',
    );
  }
  if (bytes.toString('utf8') !== `${canonicalizeArtifact(receipt)}\n`
    || !validateExecutorReceipt(receipt)
    || digestArtifact(receipt) !== payloadDigest) {
    throw new ManagedRuntimeError(
      'ADAPTER_CONTROLLER_UNAVAILABLE',
      'scripted controller receipt sidecarのdigest bindingが不正',
    );
  }
  return receipt;
}

/**
 * runが起こしたworker processを、耐久記録から回収する。
 *
 * **記録が正本である。** 誰を起こしたかは`executor_dispatched`の
 * `direct_os_observation_binding`が持っており、controllerが落ちていても残る。
 *
 * pidだけで殺さない。pidは再利用されるので、start identityを取り直して記録と一致した
 * ものだけを止める——一致しなければ、それは別のprocessである。
 *
 * SIGKILLで送る。holdで止めたworkerはSIGSTOP状態にあり、SIGTERMは継続されるまで
 * 配送されない。停止したまま放置されたprocessは自分では終われない。
 */
export async function reapRunWorkerProcesses({ events }) {
  const reaped = [];
  const skipped = [];
  const unavailable = [];
  const seen = new Set();
  for (const event of events) {
    if (event.kind !== 'executor_dispatched') continue;
    const binding = event.payload?.direct_os_observation_binding;
    const pid = binding?.process_pid;
    const recorded = binding?.process_start_identity?.identity_digest;
    if (!Number.isSafeInteger(pid) || typeof recorded !== 'string' || seen.has(pid)) continue;
    seen.add(pid);
    const observed = await observeManagedProcessStartIdentity(pid).catch(() => null);
    if (observed === null) {
      // 居ないか、居るのに再認証できない。後者には送らず記録する（u03 C25）。
      try { process.kill(pid, 0); unavailable.push(pid); } catch { /* 既に居ない */ }
      continue;
    }
    if (observed.identity_digest !== recorded) {
      skipped.push({ pid, reason: 'start identity不一致（pid再利用）' });
      continue;
    }
    try { process.kill(pid, 'SIGKILL'); reaped.push(pid); } catch { /* 競合で既に消えた */ }
  }
  return { reaped, skipped, unavailable };
}

