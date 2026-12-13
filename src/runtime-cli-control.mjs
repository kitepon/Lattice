// managed control, hold results and activation subcommands (split from runtime-cli.mjs, Issue #350)
import path from 'node:path';
import { resolveActiveRuntimePaths, sendRuntimeControlRequest, prepareManagedSupervisorRestart, launchDurableSupervisor, sendRuntimeActivationRequestUntilSettled } from './runtime-managed-supervisor.mjs';
import { lstat, readFile } from 'node:fs/promises';
import { digestArtifact } from './artifact-contracts.mjs';
import { isManagedRunFrozen, readCommittedEpochStore } from './runtime-multi-epoch-store.mjs';
import { createRuntimeGateStore } from './runtime-gate-store.mjs';
import { selfDigest } from './runtime-contracts.mjs';
import { createRuntimeControlRequest } from './runtime-controller-protocol.mjs';
import { randomUUID } from 'node:crypto';
import { createRuntimeControlStore } from './runtime-control-store.mjs';
import { projectRuntimeState } from './runtime-projection.mjs';
import { CliContractError, canonicalNow, readBoundedJson } from './runtime-cli-common.mjs';
import { readRunStore, withLifecycleLock } from './runtime-cli-store.mjs';

async function readManagedSession(runDir) {
  const supervisorDir = path.join(runDir, 'supervisor');
  const activePaths = await resolveActiveRuntimePaths({ runDir });
  const descriptorPath = activePaths.descriptorPath;
  const sessionPath = activePaths.sessionPath;
  const descriptor = await readBoundedJson(descriptorPath, 'runtime supervisor descriptor');
  const sessionInfo = await lstat(sessionPath).catch(() => null);
  const descriptorKeys = ['schema', 'run_id', 'pid', 'process_start_identity', 'socket_ref',
    'session_nonce_digest', 'protocol_version', 'activated_at', 'descriptor_digest'];
  const identityKeys = ['schema', 'platform', 'pid', 'started_identity', 'identity_digest'];
  const descriptorBody = { ...descriptor };
  delete descriptorBody.descriptor_digest;
  const identity = descriptor?.process_start_identity;
  const identityBody = { ...identity };
  delete identityBody.identity_digest;
  if (descriptor?.schema !== 'lattice.runtime_supervisor_descriptor.v1'
    || Object.keys(descriptor).sort().join('\0') !== descriptorKeys.sort().join('\0')
    || typeof descriptor.run_id !== 'string'
    || !Number.isSafeInteger(descriptor.pid) || descriptor.pid < 1
    || identity?.schema !== 'lattice.process_start_identity.v1'
    || Object.keys(identity).sort().join('\0') !== identityKeys.sort().join('\0')
    || identity.pid !== descriptor.pid
    || identity.identity_digest !== digestArtifact(identityBody)
    || descriptor.descriptor_digest !== digestArtifact(descriptorBody)
    || descriptor.socket_ref !== 'supervisor/control.sock'
    || sessionInfo === null || !sessionInfo.isFile() || sessionInfo.isSymbolicLink()
    || (sessionInfo.mode & 0o077) !== 0) {
    throw new CliContractError('RUN_NOT_MANAGED', 'live supervisor bindingが不正');
  }
  const sessionNonce = (await readFile(sessionPath, 'utf8')).trim();
  const nonceDigest = digestArtifact(sessionNonce);
  if (sessionNonce.length < 32 || nonceDigest !== descriptor.session_nonce_digest) {
    throw new CliContractError('RUN_NOT_MANAGED', 'supervisor sessionがdescriptorと一致しない');
  }
  if (activePaths.pointer !== null
    && (activePaths.pointer.descriptor_digest !== descriptor.descriptor_digest
      || activePaths.pointer.session_nonce_digest !== nonceDigest)) {
    throw new CliContractError('RUN_NOT_MANAGED', 'active runtime pointer bindingが不正');
  }
  const socketPath = path.join(supervisorDir, 'control.sock');
  const socketInfo = await lstat(socketPath).catch(() => null);
  if (socketInfo === null || !socketInfo.isSocket() || socketInfo.isSymbolicLink()) {
    throw new CliContractError('RUN_NOT_MANAGED', 'supervisor control socketがliveではない');
  }
  return { descriptor, sessionNonce, socketPath };
}

export function controlOperationPayload({ operation, runRef, artifact = null, artifactDigest,
  checkpointDigest = null, expectedEpoch, expectedQueueDigest, shutdownReason = null }) {
  const value = {
    schema: 'lattice.runtime_control_operation.v1',
    operation,
    run_ref: runRef,
    artifact,
    artifact_digest: artifactDigest,
    checkpoint_digest: checkpointDigest,
    expected_epoch: expectedEpoch,
    expected_queue_digest: expectedQueueDigest,
    shutdown_reason: shutdownReason,
  };
  value.operation_digest = digestArtifact(value);
  return value;
}

export async function isActiveSupervisorGateCommitted(runDir, events, expectedEpoch) {
  if (await isManagedRunFrozen(runDir, events)) return false;
  const active = await resolveActiveRuntimePaths({ runDir });
  const sessionNonceDigest = active.pointer?.session_nonce_digest
    ?? digestArtifact((await readFile(active.sessionPath, 'utf8')).trim());
  const gateDocument = await readBoundedJson(path.join(runDir, 'supervisor', 'write-gate.json'),
    'supervisor write gate');
  const committedGate = await createRuntimeGateStore({ runDir, runId: gateDocument.run_id,
    sessionNonceDigest, controlEventsPath: active.controlEventsPath }).read();
  if (committedGate === null || committedGate.gate.plan_epoch !== expectedEpoch) return false;
  const gate = committedGate.gate;
  const controlEvents = await readBoundedJson(active.controlEventsPath,
    'runtime control events');
  const resumed = controlEvents.findLast((event) => event.kind === 'intake_resumed'
    && event.payload?.plan_epoch === expectedEpoch
    && event.payload?.gate_digest === gate.gate_digest);
  return resumed !== undefined && resumed.session_nonce_digest === sessionNonceDigest;
}

export async function runManagedControl({ runDir, runRef, operation, artifact = null, artifactDigest, stdout,
  checkpointDigest = null, shutdownReason = null, emit = true, requestId = null }) {
  const committed = await readCommittedEpochStore(runDir);
  if (committed === null) throw new CliContractError('RUN_NOT_MANAGED', 'runがmanaged storeへactivateされていない');
  const { descriptor, sessionNonce, socketPath } = await readManagedSession(runDir);
  if (descriptor.run_id !== committed.meta.run_id) {
    throw new CliContractError('RUN_NOT_MANAGED', 'supervisor descriptorが別runに属する');
  }
  let expectedQueueDigest = null;
  try {
    const queue = await readBoundedJson(path.join(runDir, 'queued-events.json'), 'runtime queue');
    expectedQueueDigest = queue.queue_digest;
  } catch (error) {
    if (!(error instanceof CliContractError) || error.code !== 'INPUT_UNREADABLE') throw error;
  }
  let expectedEpoch = operation === 'activate' ? 1 : operation === 'recompile'
    && Number.isSafeInteger(artifact?.predecessor_epoch)
    ? artifact.predecessor_epoch : committed.pointer.plan_epoch;
  if (operation === 'recompile' && requestId !== null) {
    const transaction = await readBoundedJson(path.join(runDir,
      'epoch-activation-transaction.json'), 'epoch activation transaction').catch(() => null);
    if (transaction?.request_id === requestId
      && transaction.recompile_request_digest === artifact?.request_digest) {
      expectedEpoch = transaction.successor_epoch - 1;
      expectedQueueDigest = transaction.queue_head_digest;
    }
  }
  if (operation === 'reprocess' && requestId !== null) {
    const pending = await readBoundedJson(path.join(runDir, 'pending-recompile.json'),
      'pending recompile').catch(() => null);
    if (pending?.reprocess_request_id === requestId
      && pending.pending_digest === selfDigest(pending, 'pending_digest')) {
      expectedEpoch = pending.predecessor_epoch;
      expectedQueueDigest = pending.reprocess_queue_digest;
    } else {
      const transaction = await readBoundedJson(path.join(runDir,
        'epoch-activation-transaction.json'), 'epoch activation transaction').catch(() => null);
      if (transaction?.schema === 'lattice.runtime_epoch_activation_transaction.v1'
        && transaction.transaction_digest === selfDigest(transaction, 'transaction_digest')) {
        expectedEpoch = transaction.successor_epoch - 1;
        expectedQueueDigest = transaction.queue_head_digest;
      }
    }
  }
  if (operation === 'activate') expectedQueueDigest = null;
  const payload = controlOperationPayload({
    operation, runRef, artifact, artifactDigest, checkpointDigest,
    expectedEpoch,
    expectedQueueDigest, shutdownReason,
  });
  const request = createRuntimeControlRequest({
    requestId: requestId ?? randomUUID(), runId: committed.meta.run_id, operation,
    payload, sessionNonce,
  });
  if (operation === 'reprocess' && requestId !== null
    && committed.pointer.plan_epoch === expectedEpoch + 1) {
    const events = await readBoundedJson(path.join(runDir, 'events.json'), 'run events');
    if (await isActiveSupervisorGateCommitted(runDir, events, committed.pointer.plan_epoch)) {
      const activeRuntime = await resolveActiveRuntimePaths({ runDir });
      const journal = await readBoundedJson(activeRuntime.controlEventsPath,
        'runtime control events');
      const result = buildControlResult({ operation: 'reprocess', outcome: 'reprocessed',
        eventHeadDigest: events.at(-1)?.event_digest ?? null,
        controlHeadDigest: journal.at(-1)?.event_digest ?? null,
        activeEpoch: committed.pointer.plan_epoch, stagedEpoch: null });
      let response = buildControlResponse(request, 'completed', result,
        journal.at(-1)?.event_digest ?? null);
      const store = createRuntimeControlStore({ runDir, runId: committed.meta.run_id,
        clock: canonicalNow });
      const known = await store.readRequest(request);
      if (known?.state === 'completed' && known.response.outcome === 'completed') {
        response = known.response;
      } else if (known?.state === 'completed' && known.response.outcome === 'rejected') {
        response = await store.recoverCompletedRequest(request, response);
      } else {
        response = await store.completeRequest(request, response);
      }
      if (emit) stdout.write(`${JSON.stringify(response.result)}\n`);
      return emit ? 0 : response.result;
    }
  }
  let response;
  let ambiguous = false;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      response = await sendRuntimeControlRequest({ socketPath, request,
        timeoutMs: ['recompile', 'reprocess'].includes(operation) ? 60_000 : 5_000 });
    } catch (error) {
      if (error?.code === 'RUN_OUTCOME_UNKNOWN') ambiguous = true;
      else if (!(ambiguous && error?.code === 'RUN_NOT_MANAGED')) throw error;
      if (operation === 'reprocess' && requestId !== null) {
        const latest = await readCommittedEpochStore(runDir);
        const latestEvents = await readBoundedJson(path.join(runDir, 'events.json'), 'run events');
        if (latest?.pointer.plan_epoch === expectedEpoch + 1
          && await isActiveSupervisorGateCommitted(runDir, latestEvents,
            latest.pointer.plan_epoch)) {
          return runManagedControl({ runDir, runRef, operation, artifact, artifactDigest,
            stdout, checkpointDigest, shutdownReason, emit, requestId });
        }
      }
      if (attempt === 99) throw new CliContractError('RUN_OUTCOME_UNKNOWN',
        `managed ${operation}の結果が確定しない。同一request_id=${request.request_id}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
      continue;
    }
    if (response.outcome !== 'unknown') break;
    if (operation === 'reprocess' && requestId !== null) {
      const latest = await readCommittedEpochStore(runDir);
      const latestEvents = await readBoundedJson(path.join(runDir, 'events.json'), 'run events');
      if (latest?.pointer.plan_epoch === expectedEpoch + 1
        && await isActiveSupervisorGateCommitted(runDir, latestEvents,
          latest.pointer.plan_epoch)) {
        return runManagedControl({ runDir, runRef, operation, artifact, artifactDigest,
          stdout, checkpointDigest, shutdownReason, emit, requestId });
      }
    }
    if (attempt === 99) throw new CliContractError('RUN_OUTCOME_UNKNOWN',
      `managed ${operation}の結果が確定しない。同一request_id=${request.request_id}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (response.outcome !== 'completed') {
    const code = response.result?.unmet?.[0] ?? 'RUN_FROZEN';
    throw new CliContractError(code, `managed ${operation}が${response.outcome}で終了した: ${response.result?.unmet?.[1] ?? code}`);
  }
  const resultKeys = ['schema', 'operation', 'outcome', 'event_head_digest', 'control_head_digest',
    'active_epoch', 'staged_epoch', 'unmet', 'result_digest'];
  if (operation === 'finding_record') resultKeys.push('finding_digest');
  const resultBody = { ...response.result };
  delete resultBody.result_digest;
  if (response.result?.schema !== 'lattice.runtime_control_result.v1'
    || Object.keys(response.result).sort().join('\0') !== resultKeys.sort().join('\0')
    || response.result.operation !== operation
    || response.result.result_digest !== digestArtifact(resultBody)) {
    throw new CliContractError('RUN_NOT_MANAGED', 'managed control result bindingが不正');
  }
  if (emit) stdout.write(`${JSON.stringify(response.result)}\n`);
  return emit ? 0 : response.result;
}

export function buildControlResult({ operation, outcome, eventHeadDigest, controlHeadDigest, activeEpoch, stagedEpoch = null, unmet = [] }) {
  const result = {
    schema: 'lattice.runtime_control_result.v1', operation, outcome,
    event_head_digest: eventHeadDigest, control_head_digest: controlHeadDigest,
    active_epoch: activeEpoch, staged_epoch: stagedEpoch, unmet,
  };
  result.result_digest = digestArtifact(result);
  return result;
}

export function buildControlResponse(request, outcome, result, controlHeadDigest) {
  const response = {
    schema: 'lattice.runtime_control_response.v1', request_id: request.request_id,
    run_id: request.run_id, outcome, result, control_head_digest: controlHeadDigest,
  };
  response.response_digest = digestArtifact(response);
  return response;
}

export function validateRuntimeQueue(queue, runId, frozenEpoch) {
  return queue !== null && typeof queue === 'object' && !Array.isArray(queue)
    && Object.keys(queue).sort().join('\0') === ['schema', 'run_id', 'frozen_epoch', 'entries', 'queue_digest'].sort().join('\0')
    && queue.schema === 'lattice.runtime_queue.v1' && queue.run_id === runId
    && queue.frozen_epoch === frozenEpoch && Array.isArray(queue.entries)
    && queue.entries.every((entry, index) => entry !== null && typeof entry === 'object'
      && !Array.isArray(entry)
      && Object.keys(entry).sort().join('\0') === ['sequence', 'kind', 'subject_digest', 'artifact_digest'].sort().join('\0')
      && Number.isSafeInteger(entry.sequence) && entry.sequence === index + 1
      && typeof entry.kind === 'string' && entry.kind.length > 0
      && /^[0-9a-f]{64}$/u.test(entry.subject_digest)
      && /^[0-9a-f]{64}$/u.test(entry.artifact_digest))
    && queue.queue_digest === selfDigest(queue, 'queue_digest');
}

export function controlIntentDigest(request) {
  return selfDigest({ request_id: request.request_id, run_id: request.run_id,
    operation: request.operation, payload: request.payload, intent_digest: '' }, 'intent_digest');
}

export function reconstructHoldResultFromJournal({ journal, runId, requestId, intentDigest }) {
  if (!Array.isArray(journal)) return null;
  const preparedIndex = journal.findIndex((event) => event.kind === 'hold_prepared'
    && event.payload?.request_id === requestId
    && event.payload?.logical_intent_digest === intentDigest);
  const prepared = journal[preparedIndex];
  const barrierIndex = prepared === undefined ? -1 : journal.findIndex((event, index) => (
    index > preparedIndex && event.kind === 'barrier_requested'
    && event.payload?.barrier_id === prepared.payload.barrier_id));
  const barrier = journal[barrierIndex];
  if (prepared === undefined || barrier === undefined) return null;
  const acknowledgements = journal.slice(barrierIndex + 1)
    .filter((event) => event.kind === 'executor_quiesced'
      && event.payload?.barrier_id === prepared.payload.barrier_id
      && event.payload?.barrier_control_digest === barrier.event_digest);
  const acknowledgedTodos = acknowledgements.map((event) => event.payload.todo_id).sort();
  if (acknowledgements.length !== barrier.payload.running_count
    || acknowledgements.some((event) => typeof event.payload?.ack?.ack_digest !== 'string')
    || new Set(acknowledgedTodos).size !== acknowledgedTodos.length
    || JSON.stringify(acknowledgedTodos) !== JSON.stringify(barrier.payload.running_todo_ids)) return null;
  const result = {
    schema: 'lattice.runtime_hold_result.v1', run_id: runId,
    finding_digest: prepared.payload.finding_digest, barrier_id: prepared.payload.barrier_id,
    quiescence_ack_digests: acknowledgements.map((event) => event.payload.ack.ack_digest).sort(),
    outcome: 'held', recorded_at: prepared.payload.recorded_at, result_digest: '',
  };
  result.result_digest = selfDigest(result, 'result_digest');
  return result;
}

/** 現在registryが持つadapter kindを返す。registryが無ければ空配列（推測で埋めない）。 */
async function registeredAdapterKinds(repoRoot) {
  try {
    const registry = JSON.parse(await readFile(
      path.join(repoRoot, '.lattice/runtime/adapter-registry/registry.json'), 'utf8',
    ));
    if (!Array.isArray(registry?.entries)) return [];
    return registry.entries
      .map((entry) => entry?.adapter_kind)
      .filter((kind) => typeof kind === 'string')
      .sort();
  } catch { return []; }
}

export async function runActivate({ runDir, runRef, repoRoot, stdout, requestId = null }) {
  return withLifecycleLock(runDir, async () => {
  const { events, meta, managed } = await readRunStore(runDir);
  if (!['lattice.run_meta.v1', 'lattice.run_meta.v2'].includes(meta.schema)) throw new CliContractError('RUN_NOT_MANAGED', 'run metaがactivate対象でない');
  if (projectRuntimeState({ events }).closed) throw new CliContractError('RUN_CLOSED', 'closed runは再activateできない');
  if (managed !== null && requestId !== null) {
    try {
      return await runManagedControl({ runDir, runRef, operation: 'activate', artifactDigest: null,
        stdout, requestId });
    } catch (error) {
      if (error?.code !== 'RUN_NOT_MANAGED') throw error;
    }
  }
  if (managed !== null) await prepareManagedSupervisorRestart({ runDir });
  const launched = await launchDurableSupervisor({ runDir });
  const payload = controlOperationPayload({
    operation: 'activate', runRef, artifactDigest: null, expectedEpoch: 1, expectedQueueDigest: null,
  });
  const request = createRuntimeControlRequest({ requestId: requestId ?? randomUUID(), runId: meta.run_id,
    operation: 'activate', payload, sessionNonce: launched.sessionNonce });
  let response;
  let ambiguous = false;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      response = await sendRuntimeActivationRequestUntilSettled({
        socketPath: launched.socketPath, request, expectedPid: launched.pid,
        expectedProcessStartIdentity: launched.processStartIdentity,
      });
    } catch (error) {
      if (error?.code === 'RUN_OUTCOME_UNKNOWN') ambiguous = true;
      else if (!(ambiguous && error?.code === 'RUN_NOT_MANAGED')) throw error;
      if (attempt === 99) throw new CliContractError('RUN_OUTCOME_UNKNOWN',
        `managed activateの結果が確定しない。同一request_id=${request.request_id}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
      continue;
    }
    if (response.outcome !== 'unknown') break;
    if (attempt === 99) throw new CliContractError('RUN_OUTCOME_UNKNOWN',
      `managed activateの結果が確定しない。同一request_id=${request.request_id}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (response.outcome !== 'completed') {
    const code = response.result?.unmet?.[0] ?? 'ADAPTER_CONTROLLER_UNAVAILABLE';
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline) {
      try { await lstat(path.join(runDir, 'supervisor')); } catch (error) {
        if (error?.code === 'ENOENT') break;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    // ADAPTER_NOT_REGISTEREDは「registryが無い／そのadapterのentryが無い」だけを意味し、
    // 何をどこへ置けば解決するかをそれ自体は伝えない。行き止まりにしないため、
    // 必要な成果物と現在registryが持つadapterを返す（ADR 0123と同じdiagnosability規律）。
    if (code === 'ADAPTER_NOT_REGISTERED') {
      throw new CliContractError(code, `managed activateが${response.outcome}で終了した: ${response.result?.unmet?.[1] ?? code}`, {
        adapter_kind: meta?.executor_adapter ?? null,
        required_artifact: '.lattice/runtime/adapter-registry/registry.json',
        registered_adapters: await registeredAdapterKinds(repoRoot),
        reason: 'run activateは登録済みexecutor adapterを要求する。run adapter registerで登録する',
      });
    }
    throw new CliContractError(code, `managed activateが${response.outcome}で終了した: ${response.result?.unmet?.[1] ?? code}`);
  }
  // daemonがpointerまでcommitしたことを再読してから成功を返す。
  const committed = await readCommittedEpochStore(runDir);
  if (committed === null
    || !events.some((event) => event.event_digest === committed.pointer.activation_run_event_digest)) {
    throw new CliContractError('RUN_NOT_MANAGED', 'activate commitを再検証できない');
  }
  stdout.write(`${JSON.stringify(response.result)}\n`);
  return 0;
  });
}

