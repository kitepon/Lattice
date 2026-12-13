// scripted managed epoch driver (split from runtime-cli.mjs, Issue #350)
import { digestArtifact } from './artifact-contracts.mjs';
import { computeReadyFrontier, classifyObservedDiff } from './runtime-decision-verifier.mjs';
import { projectRuntimeState } from './runtime-projection.mjs';
import { ManagedRuntimeError } from './runtime-managed-supervisor.mjs';
import { ensureScriptedWorktree } from './runtime-scripted-worktree.mjs';
import { syncSentinelWatches } from './runtime-io-sentinel.mjs';
import { selfDigest } from './runtime-contracts.mjs';
import { commitReleaseEpochBarrier } from './runtime-multi-epoch-store.mjs';
import { captureWorktreeDiff } from './runtime-diff-observer.mjs';
import { dispatchReadyFrontier, observeExecutor, buildNextRunEvent, adjudicatePendingReceipts } from './runtime-engine.mjs';
import path from 'node:path';
import { acceptsHostDrivenEpoch } from './runtime-controller-protocol.mjs';
import { SCRIPTED_OBSERVE_POLL_MAX_MS, SCRIPTED_OBSERVE_POLL_MS, canonicalNow } from './runtime-cli-common.mjs';
import { readScriptedControllerReceipt, replaceEventsAtomically } from './runtime-cli-store.mjs';

export async function driveScriptedManagedEpoch({
  runDir,
  repoRoot,
  request,
  committed,
  activation,
  managedSupervisor,
  initialEvents,
  controlEvents,
  sentinel = null,
  preDispatchBindings = null,
  drainEscalations = null,
  escalateTerminalConflict = null,
  preactivated = null,
  reportDriverState = null,
}) {
  let events = [...initialEvents];
  const { plan, manifests, executor_packets: packets } = committed.bundle;
  const controllerId = activation.controllerDescriptor.controller_id;
  const registrationDigest = activation.registration.registration_digest;
  const sessionNonceDigest = digestArtifact(activation.sessionNonce);
  const preactivatedByPacket = new Map((preactivated?.armedLeases ?? []).map((lease) => [
    lease.packet_digest,
    lease,
  ]));
  for (;;) {
    const frontier = computeReadyFrontier({ plan, events }).dispatchable;
    if (frontier.length === 0) break;
    await reportDriverState?.({ kind: 'frontier_dispatch', todo_ids: [...frontier].sort() });
    const alreadyRunning = projectRuntimeState({ events }).running;
    const issuedControlDigest = controlEvents().at(-1)?.event_digest;
    if (typeof issuedControlDigest !== 'string') {
      throw new ManagedRuntimeError(
        'EPOCH_ACTIVATION_INCOMPLETE',
        'initial dispatch leaseのcontrol bindingが無い',
      );
    }
    // workerの木を先に用意し、**dispatchの前から**監視を張る。dispatch応答を待つと、
    // 応答の中で書き込みが終わっている構成では観測対象のイベントが一度も起きない。
    // 木がTODOごとに分かれて初めて、書き込みの帰属をrootから決められる。
    const worktreeByTodo = new Map();
    for (const todoId of frontier) {
      const worktreePath = await ensureScriptedWorktree({
        repoRoot, runDir, packet: packets[todoId],
      });
      worktreeByTodo.set(todoId, worktreePath);
      preDispatchBindings?.set(todoId, {
        worktree_path: worktreePath, base_sha: packets[todoId].base_sha,
      });
    }
    syncSentinelWatches({ sentinel, runningTodoIds: [...frontier],
      rootOf: (todoId) => worktreeByTodo.get(todoId) });
    let activated = frontier.every((todoId) => preactivatedByPacket.has(packets[todoId].packet_digest))
      ? { armedLeases: frontier.map((todoId) => {
        const packetDigest = packets[todoId].packet_digest;
        const lease = preactivatedByPacket.get(packetDigest);
        preactivatedByPacket.delete(packetDigest);
        return lease;
      }) }
      : null;
    if (activated === null) {
      await managedSupervisor.barrierAll({
        barrierId: `dispatch-${plan.plan_epoch}-${events.length}`,
        reason: 'scripted_dispatch',
        frozenEventDigest: events.at(-1).event_digest,
      });
      const stagedLeases = [];
      for (const todoId of frontier) {
        const packet = packets[todoId];
        const staged = {
          schema: 'lattice.runtime_write_lease.v1',
          lease_id: `lease-${packet.packet_digest.slice(0, 24)}`,
          run_id: request.request_id,
          todo_id: todoId,
          plan_epoch: plan.plan_epoch,
          packet_digest: packet.packet_digest,
          controller_registration_digest: registrationDigest,
          supervisor_session_nonce_digest: sessionNonceDigest,
          state: 'staged',
          ttl_ms: 60_000,
          issued_control_digest: issuedControlDigest,
          lease_digest: '',
        };
        staged.lease_digest = selfDigest(staged, 'lease_digest');
        await managedSupervisor.prepareController({
          controllerId,
          executorPacket: packet,
          stagedLease: staged,
        });
        stagedLeases.push(staged);
      }
      const activationDigest = digestArtifact({
        schema: 'lattice.scripted_activation.v1',
        committed_epoch_pointer_digest: committed.pointer.pointer_digest,
        staged_lease_digests: stagedLeases.map((lease) => lease.lease_digest).sort(),
      });
      activated = await managedSupervisor.commitWriteGate({
        planEpoch: plan.plan_epoch,
        committedEpochDigest: committed.pointer.pointer_digest,
        activationDigest,
        commitReleaseBarrier: (barrier) => commitReleaseEpochBarrier({ runDir, barrier }),
        committedAt: canonicalNow(),
      });
    }
    const armedByPacket = new Map(activated.armedLeases.map((lease) => [
      lease.packet_digest,
      lease,
    ]));
    const terminalCheckpointByHandle = new Map();
    const managedAdapter = {
      async dispatch({ packet }) {
        const lease = armedByPacket.get(packet.packet_digest);
        if (lease === undefined) {
          throw new ManagedRuntimeError(
            'EPOCH_ACTIVATION_INCOMPLETE',
            `armed leaseが無い: ${packet.todo_id}`,
          );
        }
        await managedSupervisor.authorizeWrite({ leaseDigest: lease.lease_digest });
        const response = await managedSupervisor.route('dispatch', controllerId, {
          packet,
          write_lease: lease,
        });
        if (response.packet_digest !== packet.packet_digest
          || response.lease_digest !== lease.lease_digest) {
          throw new ManagedRuntimeError(
            'ADAPTER_CONTROLLER_UNAVAILABLE',
            `dispatch response binding不一致: ${packet.todo_id}`,
          );
        }
        return {
          executor_handle: response.executor_handle,
          worktree_id: response.worktree_id,
          write_lease_id: lease.lease_id,
          write_lease_digest: lease.lease_digest,
          controller_registration_digest: registrationDigest,
          controller_session_nonce_digest:
            activation.controllerDescriptor.controller_session_nonce_digest,
          direct_os_observation_binding: {
            // **controllerではなくworker processを指す。** holdは静止の証明を要求し、
            // 直接OS観測はここで名指しされたprocessが実際に停止していることを確かめる。
            // controllerを指していた頃は、止めれば応答できず止めなければ証明できなかった。
            process_pid: response.worker_process.pid,
            process_group_id: response.worker_process.process_group_id,
            process_start_identity:
              structuredClone(response.worker_process.process_start_identity),
            // 省略は従来adapterのstatic child集合。外部長寿命workerはroot identityと
            // PGIDだけを不変にし、barrier時点の全group member静止を検証する。
            process_children: [],
            process_membership_policy:
              response.worker_process.process_membership ?? 'static',
            // TODOごとの木を指す。ここがrepo rootだった頃、帰属はrootから決まらなかった。
            worktree_path: worktreeByTodo.get(packet.todo_id),
            worktree_realpath: worktreeByTodo.get(packet.todo_id),
            base_sha: packet.base_sha,
          },
        };
      },
      async observe({ executor_handle: executorHandle }) {
        const dispatch = events.findLast((event) => (
          event.kind === 'executor_dispatched'
          && event.payload?.executor_handle === executorHandle
        ));
        // **ここでpollしない。** 待つのは駆動側の仕事である——workerが走っている間が
        // 実行時競合を掴める唯一の窓であり、その窓は駆動側がeventsを手元に持っている時
        // にしか安全に触れない。ここで待つと、窓の間ずっと駆動側が止まる。
        const response = await managedSupervisor.route('observe', controllerId, {
          executor_handle: executorHandle,
          expected_epoch: dispatch.plan_epoch,
          expected_lease_digest: dispatch.payload.write_lease_digest,
        });
        if (response.observation.state === 'running') return { state: 'running' };
        if (response.observation.state !== 'terminal') {
          throw new ManagedRuntimeError(
            'ADAPTER_CONTROLLER_UNAVAILABLE',
            `scripted controllerが未知のstateを返した: ${response.observation.state}`,
          );
        }
        const receipt = await readScriptedControllerReceipt({
          runDir,
          controllerId,
          payloadDigest: response.observation.payload_digest,
        });
        const binding = dispatch.payload?.direct_os_observation_binding;
        if (typeof binding?.worktree_path !== 'string' || typeof binding?.base_sha !== 'string') {
          throw new ManagedRuntimeError('ADAPTER_CONTROLLER_UNAVAILABLE',
            `terminal diffのorigin bindingが無い: ${dispatch.subject.ref}`);
        }
        const checkpoint = await captureWorktreeDiff({
          worktreePath: binding.worktree_path, baseSha: binding.base_sha,
        });
        // receiptのcheckpointはexecutor申告、これはsupervisorの独立観測でdigest schemaも異なる。
        // 同じeventへ混ぜず、receipt記録後に別checkpointとして追記する。
        terminalCheckpointByHandle.set(executorHandle, checkpoint);
        return { state: 'terminal', receipt };
      },
    };
    const dispatched = await dispatchReadyFrontier({
      runId: request.request_id,
      plan,
      events,
      packets,
      manifests,
      adapter: managedAdapter,
      recordedAt: canonicalNow(),
    });
    if (dispatched.failure !== null) {
      throw new ManagedRuntimeError(
        'ADAPTER_CONTROLLER_UNAVAILABLE',
        `scripted dispatch失敗: ${dispatched.failure.todo_id}: ${dispatched.failure.message}`,
      );
    }
    events = dispatched.events;
    await replaceEventsAtomically(runDir, events);
    // 走り出した瞬間から見る。checkpointは完了時まで撮られないので、ここを逃すと
    // 早期警報の意味が無くなる。
    syncSentinelWatches({ sentinel, runningTodoIds: projectRuntimeState({ events }).running,
      rootOf: (todoId) => events.findLast((event) => event.kind === 'executor_dispatched'
        && event.subject?.kind === 'todo' && event.subject.ref === todoId)
        ?.payload?.direct_os_observation_binding?.worktree_path });
    // **workerが走っている間だけが、実行時競合を掴める窓である。** 観測を1件ずつ待たずに
    // 回し、その合間に早期警報のescalationを捌く。捌くのは`replaceEventsAtomically`の
    // 直後だけ——そこでしかdiskとメモリのeventsが一致していない。
    const awaiting = new Set([...dispatched.dispatched, ...alreadyRunning]);
    if (awaiting.size > 0) {
      await reportDriverState?.({ kind: 'executor_completion', todo_ids: [...awaiting].sort() });
    }
    const completedReceiptIds = new Set();
    let frozen = false;
    let pollMs = SCRIPTED_OBSERVE_POLL_MS;
    while (awaiting.size > 0) {
      const drained = await drainEscalations?.(events) ?? null;
      if (drained !== null) {
        pollMs = SCRIPTED_OBSERVE_POLL_MS;
        events = drained;
        if (projectRuntimeState({ events }).freeze !== null) { frozen = true; break; }
      }
      let progressed = false;
      for (const todoId of [...awaiting]) {
        const observed = await observeExecutor({
          runId: request.request_id,
          todoId,
          plan,
          events,
          adapter: managedAdapter,
          recordedAt: canonicalNow(),
        });
        if (observed.observation.state === 'running') continue;
        events = observed.events;
        if (observed.observation.state === 'terminal') {
          const dispatchForTerminal = events.findLast((event) => (
            event.kind === 'executor_dispatched'
            && event.subject?.kind === 'todo' && event.subject.ref === todoId
          ));
          const terminalCheckpoint = terminalCheckpointByHandle
            .get(dispatchForTerminal.payload.executor_handle);
          if (terminalCheckpoint === undefined) {
            throw new ManagedRuntimeError('ADAPTER_CONTROLLER_UNAVAILABLE',
              `terminal diffが保存されていない: ${todoId}`);
          }
          terminalCheckpointByHandle.delete(dispatchForTerminal.payload.executor_handle);
          events.push(buildNextRunEvent({
            events,
            runId: request.request_id,
            kind: 'checkpoint_observed',
            planEpoch: plan.plan_epoch,
            subject: { kind: 'todo', ref: todoId },
            payload: { ...terminalCheckpoint, observed_by: 'supervisor_terminal' },
            recordedAt: canonicalNow(),
          }));
          const recordedReceipt = events.findLast((event) => event.kind === 'receipt_recorded'
            && event.subject?.kind === 'todo' && event.subject.ref === todoId);
          completedReceiptIds.add(recordedReceipt.payload.receipt_id);
          const terminalEvent = events.findLast((event) => event.kind === 'executor_terminal'
            && event.subject?.kind === 'todo' && event.subject.ref === todoId);
          const currentDispatch = events.findLast((event) => event.kind === 'executor_dispatched'
            && event.subject?.kind === 'todo' && event.subject.ref === todoId
            && event.sequence < terminalEvent.sequence);
          const overlappingTodoIds = plan.nodes.map((node) => node.todo_id)
            .filter((otherId) => {
              if (otherId === todoId) return false;
              const otherDispatch = events.findLast((event) => event.kind === 'executor_dispatched'
                && event.subject?.kind === 'todo' && event.subject.ref === otherId
                && event.sequence < terminalEvent.sequence);
              if (otherDispatch === undefined) return false;
              const otherTerminal = events.find((event) => event.kind === 'executor_terminal'
                && event.subject?.kind === 'todo' && event.subject.ref === otherId
                && event.sequence > otherDispatch.sequence);
              return otherTerminal === undefined || otherTerminal.sequence > currentDispatch.sequence;
            });
          const relevantTodoIds = [todoId, ...overlappingTodoIds];
          const terminalCheckpointEvent = events.findLast((event) => event.kind === 'checkpoint_observed'
            && event.subject?.kind === 'todo' && event.subject.ref === todoId
            && event.payload?.observed_by === 'supervisor_terminal');
          const observations = [{ todo_id: todoId,
            paths: terminalCheckpointEvent.payload.diff.entries.map((entry) => entry.path) }];
          for (const peerId of overlappingTodoIds) {
            const peerCheckpoint = events.findLast((event) => event.kind === 'checkpoint_observed'
              && event.subject?.kind === 'todo' && event.subject.ref === peerId
              && event.payload?.observed_by === 'supervisor_terminal');
            if (peerCheckpoint !== undefined) observations.push({ todo_id: peerId,
              paths: peerCheckpoint.payload.diff.entries.map((entry) => entry.path) });
          }
          const actionable = classifyObservedDiff({ plan, manifests, observations,
            relevantTodoIds }).findings.filter((finding) => [
            'observed_write_conflict', 'observed_line_change',
          ].includes(finding.kind)
              && finding.todo_ids.includes(todoId));
          if (actionable.length > 0) {
            if (typeof escalateTerminalConflict !== 'function') {
              throw new ManagedRuntimeError('FINDING_UNRESOLVED',
                'terminal conflictのmanaged escalation経路が無い');
            }
            await replaceEventsAtomically(runDir, events);
            events = await escalateTerminalConflict({ finding: actionable[0],
              checkpointDigest: terminalCheckpointEvent.payload.checkpoint_digest });
            frozen = true;
          }
        }
        await replaceEventsAtomically(runDir, events);
        syncSentinelWatches({ sentinel, runningTodoIds: projectRuntimeState({ events }).running,
          rootOf: (id) => events.findLast((event) => event.kind === 'executor_dispatched'
            && event.subject?.kind === 'todo' && event.subject.ref === id)
            ?.payload?.direct_os_observation_binding?.worktree_path });
        awaiting.delete(todoId);
        if (awaiting.size > 0) {
          await reportDriverState?.({ kind: 'executor_completion', todo_ids: [...awaiting].sort() });
        }
        progressed = true;
        if (frozen) break;
      }
      if (frozen) break;
      if (awaiting.size === 0) break;
      // 長寿命workerの正常な作業時間を固定期限でcontroller障害へ変換しない。
      // controllerとのroute自体が失敗した時だけtyped errorになり、running応答中は
      // durable supervisorが観測を継続する。CLIはoutcome unknownで先に戻り得るが、
      // run resumeは同じstoreをread-only投影し、leaseを再認可しない。
      if (progressed) pollMs = SCRIPTED_OBSERVE_POLL_MS;
      else {
        await new Promise((resolve) => { setTimeout(resolve, pollMs); });
        pollMs = Math.min(pollMs * 2, SCRIPTED_OBSERVE_POLL_MAX_MS);
      }
    }
    // holdが掛かったらdispatchを進めない。記録済みreceiptは失わず、対象群の再compile後に
    // origin bindingとcarry witnessを満たすものだけを後続epochで裁定する。
    if (frozen) return events;
    const adjudicated = adjudicatePendingReceipts({
      runId: request.request_id,
      plan,
      events,
      recordedAt: canonicalNow(),
    });
    const rejectedCompleted = adjudicated.decisions.filter((decision) => (
      completedReceiptIds.has(decision.receipt_id) && decision.decision !== 'accepted'
    ));
    if (rejectedCompleted.length > 0) {
      throw new ManagedRuntimeError(
        'ADAPTER_CONTROLLER_UNAVAILABLE',
        `scripted controller receiptが受理されなかった: ${rejectedCompleted
          .map((decision) => `${decision.receipt_id}:${decision.detail}`).join(',')}`,
      );
    }
    events = adjudicated.events;
    await replaceEventsAtomically(runDir, events);
  }
  return events;
}

export function isHostDrivenEpochActivation(activation) {
  const controllerCapabilities = activation?.controllerDescriptor?.capabilities;
  if (acceptsHostDrivenEpoch(controllerCapabilities)) {
    return activation?.launchDescriptor?.capabilities_digest
      === controllerCapabilities.capabilities_digest;
  }
  return controllerCapabilities?.schema === 'lattice.runtime_adapter_capabilities.v1'
    && activation?.controllerDescriptor?.adapter_kind === 'scripted'
    && activation?.launchDescriptor?.launch_kind === 'host_binary'
    && activation.launchDescriptor.argv.some((argument) => (
      path.basename(argument) === 'lattice-scripted-adapter.mjs'
    ));
}

