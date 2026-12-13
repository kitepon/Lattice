// managed supervisor daemon (split from runtime-cli.mjs, Issue #350)
import { realpath, mkdir, readFile, rm, readdir } from 'node:fs/promises';
import path from 'node:path';
import { createRuntimeControlStore } from './runtime-control-store.mjs';
import { captureWorktreeDiff, detectCheckpointFindings } from './runtime-diff-observer.mjs';
import { probeIoWarning, buildIoEscalation, createRunSentinel } from './runtime-io-sentinel.mjs';
import { digestArtifact, canonicalizeArtifact } from './artifact-contracts.mjs';
import { readCommittedEpochStore, activateEpochOneStore, validateRuntimeFindingCandidate, recordRuntimeFinding, validateRuntimeFindingRecord, validateRuntimeEpochBundle, stageSuccessorEpoch, commitStagedSuccessorEpoch, commitReleaseEpochBarrier, isManagedRunFrozen } from './runtime-multi-epoch-store.mjs';
import { projectRuntimeState } from './runtime-projection.mjs';
import { buildNextRunEvent, buildExecutorPackets, closeRunAbandoningRemaining } from './runtime-engine.mjs';
import { acquireRuntimeLifecycleLock } from './runtime-lifecycle-lock.mjs';
import { randomUUID } from 'node:crypto';
import { createRuntimeControlRequest, validateRuntimeControlResponse } from './runtime-controller-protocol.mjs';
import { selfDigest, validRuntimeAbandonReason } from './runtime-contracts.mjs';
import { ManagedRuntimeError, resolveActiveRuntimePaths } from './runtime-managed-supervisor.mjs';
import { createRuntimeGateStore } from './runtime-gate-store.mjs';
import { replaceRuntimeDriverState } from './runtime-driver-state.mjs';
import { classifyObservedDiff } from './runtime-decision-verifier.mjs';
import { affectedTodoIds, decideHoldAndCarryOver, validateRuntimeRecompileRequest, recompileNextEpochPlan } from './runtime-hold-recompile.mjs';
import { verifySeamSplitSuccessor } from './runtime-seam-resolve.mjs';
import { recoverKeptWorktrees } from './runtime-kept-worktree.mjs';
import { removeScriptedWorktrees } from './runtime-scripted-worktree.mjs';
import { CliContractError, IO_ESCALATION_LOCK_TIMEOUT_MS, canonicalNow, ownedPathResourceId, ownedResourceId, readBoundedJson, runGit } from './runtime-cli-common.mjs';
import { durableReplaceBytes, publishRuntimeEventBatch, reapRunWorkerProcesses, replaceCanonicalJsonAtomically, replaceEventsAtomically, replaceNamedJsonAtomically, writeCanonicalJsonFile } from './runtime-cli-store.mjs';
import { buildControlResponse, buildControlResult, controlIntentDigest, controlOperationPayload, isActiveSupervisorGateCommitted, reconstructHoldResultFromJournal, validateRuntimeQueue } from './runtime-cli-control.mjs';
import { driveScriptedManagedEpoch, isHostDrivenEpochActivation } from './runtime-cli-scripted.mjs';
import { compileFromRepo } from './runtime-cli-plan.mjs';

export async function runManagedSupervisorDaemon({
  runDir, sessionNonce, serveRuntimeControlSocket, activateController, onReady,
  registerDaemonCleanup = () => {}, crashInjector = null,
  validatePhaseRevision = null, commitPhaseRevision = null,
}) {
  const repoRoot = await realpath(path.resolve(runDir, '..', '..', '..'));
  const request = await readBoundedJson(path.join(runDir, 'request.json'), 'run request');
  const compileArtifact = await readBoundedJson(path.join(runDir, 'plan-compile-result.json'), 'plan compile result');
  const legacyMeta = await readBoundedJson(path.join(runDir, 'run-meta.json'), 'run meta');
  const supervisorDir = path.join(runDir, 'supervisor');
  await mkdir(supervisorDir, { recursive: true, mode: 0o700 });
  const socketPath = path.join(supervisorDir, 'control.sock');
  let managedSupervisor = null;
  let activation = null;
  let additionalActivations = [];
  let activationCommitted = false;
  let controlEvents = [];
  const restarting = legacyMeta.schema === 'lattice.run_meta.v2';
  let candidateDir = null;
  let candidateControllerDir = null;
  let recoveryRegistrationDigest = null;
  const requestStore = createRuntimeControlStore({ runDir, runId: request.request_id,
    clock: canonicalNow });
  let eventStore = requestStore;
  let server;
  let sentinel = null;

  const appendControl = async ({ run_id: runId, kind, session_nonce_digest: sessionDigest, payload }) => {
    const eventDigest = await eventStore.append({ run_id: runId, kind,
      session_nonce_digest: sessionDigest, payload });
    controlEvents = await eventStore.readEvents();
    return eventDigest;
  };
  let gateWriter = null;

  /**
   * 警報を無停止のcheckpointで確かめる（ADR 0143の二段目）。
   *
   * probeが撮るのはgitから読んだ本物のdiffなので、そのままfindingの証拠になる。
   * fs eventをfindingへ昇格させる必要が無く、契約を1つも緩めずに済む。
   */
  /**
   * dispatch event耐久化より前のobservation binding。
   *
   * frontierのworktreeを用意した時点でsupervisorが知っている値を置く。警報はdispatchの
   * 最中に飛ぶので、eventの耐久化を待つと最も早い観測を取り逃す。
   */
  const preDispatchBindings = new Map();

  const probeWarning = async (warning) => {
    const events = await readBoundedJson(path.join(runDir, 'events.json'), 'run events')
      .catch(() => null);
    if (!Array.isArray(events)) {
      return { outcome: 'unprobed', writers: [], checkpoints: {}, roots: {} };
    }
    const checkpoints = {};
    const roots = {};
    for (const todoId of warning.todo_ids) {
      const dispatch = events.findLast((event) => event.kind === 'executor_dispatched'
        && event.subject?.kind === 'todo' && event.subject.ref === todoId);
      // dispatch eventは、frontier全体のdispatchが終わってから一括で耐久化される。
      // 警報はその最中に飛ぶので、eventだけを頼りにすると**いちばん早い観測を必ず取り逃す**。
      // supervisorはdispatchの前にworktreeを用意した時点で同じbindingを知っているので、
      // そちらを先に見る。値はどちらも同一で、早いか遅いかの違いしかない。
      const binding = dispatch?.payload?.direct_os_observation_binding
        ?? preDispatchBindings.get(todoId);
      if (typeof binding?.worktree_path !== 'string' || typeof binding?.base_sha !== 'string') continue;
      roots[todoId] = binding.worktree_path;
      // 観測できないTODOは「書いていない」へ丸めない。probeIoWarningが未観測として扱う。
      const captured = await captureWorktreeDiff({
        worktreePath: binding.worktree_path, baseSha: binding.base_sha,
      }).catch(() => null);
      if (captured !== null) checkpoints[todoId] = captured;
    }
    if (Object.keys(checkpoints).length === 0) {
      return { outcome: 'unprobed', writers: [], checkpoints, roots };
    }
    return { ...probeIoWarning({ warning, checkpointsByTodo: checkpoints }), checkpoints, roots };
  };

  /**
   * 書き手を特定できる構成かを確かめる。
   *
   * sentinelの帰属はworktree rootだけで決まる（プロセス帰属を持たない）。だから
   * **複数TODOが同じrootを共有している構成では、誰が書いたかを観測から言えない**。
   * 実際、管理daemonのscripted構成は全TODOのbindingが同じrepo rootを指す。
   *
   * そこでは警報も、probeが撮るcheckpointも、TODO間で区別が付かない——同じ木を2回読んで
   * 「両方が書いた」と読めてしまう。これをholdへ繋ぐと、無実のTODOを止める。
   * 帰属が立たないならescalationへ進めない。警報と実在の記録はそのまま残す。
   */
  /**
   * holdが要求する静止を、この構成で証明できるか。
   *
   * 直接OS観測はexecutorのprocessが停止していることを実測する。scripted controllerは
   * 自分のprocessで作業するので、そのprocessを止めると制御そのものが止まる——止めない限り
   * 証明できず、止めれば応答できない。**別processのexecutorを持つまでこの穴は埋まらない。**
   */
  const attributionIsDistinct = (warning, roots) => {
    const paths = warning.todo_ids.map((todoId) => roots[todoId]);
    if (paths.some((value) => typeof value !== 'string')) return false;
    return new Set(paths).size === paths.length;
  };

  /**
   * I/O sentinelの早期警報を耐久化する（ADR 0143）。
   *
   * **findingにはしない。** findingの契約はcheckpoint digestを必須にしており、それはfindingが
   * 事後に再読して再導出できる主張であることの担保である。fs eventは取りこぼすし再読もできない。
   * ここで残すのは「機械が気づいた」という事実だけで、判定の正本はcheckpointのままである。
   *
   * 記録しない選択肢は無い。気づいたのに黙っている状態を残さない。
   */
  const warningDigestOf = (warning) => digestArtifact({
    warning_kind: warning.kind, todo_ids: [...warning.todo_ids].sort(), path: warning.path,
  });

  const recordIoWarning = async (warning, probeOutcome) => {
    const payload = {
      warning_kind: warning.kind,
      todo_ids: [...warning.todo_ids].sort(),
      path: warning.path,
      probe_outcome: probeOutcome,
      warning_digest: warningDigestOf(warning),
    };
    await appendControl({ run_id: request.request_id, kind: 'io_warning_observed',
      session_nonce_digest: digestArtifact(sessionNonce), payload });
  };

  /**
   * probeが撮ったcheckpointをrun eventへ耐久化する（ADR 0143の三段目・前段）。
   *
   * `finding_record`はcheckpointがactive epochのevent prefixから解決できることを要求する。
   * probeのcheckpointは他のcheckpointと同じくgitから読んだ実diffなので、findingの証拠に
   * そのまま使える。ただし**由来は印として残す**——これはexecutorの申告境界ではなく
   * supervisorが選んだ走行中の一点であり、receipt裁定のbinding基準に混ぜると、
   * probe後も書き続けた正当なreceiptがcheckpoint_mismatchで落ちる。
   * events.jsonは全体置換なので、lifecycle lockの内側でだけ触る。
   *
   * @returns {{ok: true, expected_epoch: number}|{ok: false, outcome: string, detail: string}}
   */
  const recordProbeCheckpointsUnlocked = async (escalation, checkpointsByTodo) => {
    try {
      const active = await readCommittedEpochStore(runDir);
      if (active === null) return { ok: false, outcome: 'skipped', detail: 'managed epochが未commit' };
      const events = await readBoundedJson(path.join(runDir, 'events.json'), 'run events');
      const state = projectRuntimeState({ events });
      // 既にfreeze済みなら、この警報が指す競合はもう止まっている。二重にholdを掛けない。
      if (state.freeze !== null) {
        return { ok: false, outcome: 'skipped', detail: 'runは既にfreeze済み' };
      }
      // 走り終わったTODOはcheckpoint findingが従来どおり捕まえる。早期警報の出番ではない。
      const running = new Set(state.running);
      if (!escalation.writers.every((todoId) => running.has(todoId))) {
        return { ok: false, outcome: 'skipped', detail: '観測したTODOが既にrunningでない' };
      }
      let next = events;
      for (const todoId of escalation.writers) {
        const checkpoint = checkpointsByTodo[todoId];
        if (next.some((event) => event.kind === 'checkpoint_observed'
          && event.payload?.checkpoint_digest === checkpoint.checkpoint_digest)) continue;
        next = [...next, buildNextRunEvent({ events: next, runId: request.request_id,
          kind: 'checkpoint_observed', planEpoch: active.pointer.plan_epoch,
          subject: { kind: 'todo', ref: todoId },
          payload: { ...structuredClone(checkpoint), observed_by: 'supervisor_probe' },
          recordedAt: canonicalNow() })];
      }
      if (next !== events) await replaceEventsAtomically(runDir, next);
      return { ok: true, expected_epoch: active.pointer.plan_epoch };
    } catch (error) {
      return { ok: false, outcome: 'rejected',
        detail: `probe checkpointを耐久化できない: ${error?.code ?? String(error?.message ?? error)}` };
    }
  };

  /** lifecycle lockを自分で取ってから耐久化する版（epoch駆動の外から呼ぶ時）。 */
  const durablyRecordProbeCheckpoints = async (escalation, checkpointsByTodo) => {
    let lock;
    try {
      lock = await acquireRuntimeLifecycleLock({ runDir,
        sessionNonceDigest: digestArtifact(sessionNonce), operation: 'finding_record',
        requestId: `${escalation.escalation_id}.checkpoint`,
        timeoutMs: IO_ESCALATION_LOCK_TIMEOUT_MS, retryIntervalMs: 25 });
    } catch (error) {
      return { ok: false, outcome: 'rejected',
        detail: `lifecycle lockを取れない: ${error?.code ?? 'RUN_BUSY'}` };
    }
    try {
      return await recordProbeCheckpointsUnlocked(escalation, checkpointsByTodo);
    } finally {
      await lock.release();
    }
  };

  /**
   * probeが実在と判定した警報を、既存のhold経路へ入れる（ADR 0143の三段目）。
   *
   * **新しい停止経路を作らない。** daemon自身が、hostが叩くのとまったく同じ
   * `finding_record`→`conflict`→`hold`をcontrol requestとして発行する。findingの再導出も、
   * epoch束縛も、durable evidenceの照合も、既存handlerがそのまま行う——早期警報が短くするのは
   * **気づくまでの時間**だけで、通す関門は1つも減らない。
   *
   * 途中で断られたらそこで止め、理由をjournalへ残す。静かに別経路へ逃げない。
   */
  const escalateIoWarning = async (warning, probed, packets, options = {}) => {
    // 耐久化と送信の経路だけを差し替える。判断そのものはどちらの文脈でも同一にする——
    // 分けると「epoch駆動の中と外で違う止め方をする」ことになり、記録が読めなくなる。
    const { recordCheckpoints = durablyRecordProbeCheckpoints, dispatchControl = null } = options;
    const built = buildIoEscalation({ warning, probe: probed,
      checkpointsByTodo: probed.checkpoints, packets });
    if (built === null) return null;
    const escalation = { ...built, escalation_id: `io-esc-${randomUUID()}` };
    const decide = async (outcome, detail, findingDigest = null) => {
      await appendControl({ run_id: request.request_id, kind: 'io_escalation_decided',
        session_nonce_digest: digestArtifact(sessionNonce), payload: {
          warning_digest: warningDigestOf(warning),
          anchor_todo_id: escalation.anchor_todo_id,
          checkpoint_digest: escalation.checkpoint_digest,
          finding_digest: findingDigest, outcome, detail,
        } });
      return { outcome, detail, finding_digest: findingDigest };
    };
    if (!attributionIsDistinct(warning, probed.roots)) {
      return decide('skipped',
        'worktree rootを共有する構成では書き手を特定できない（帰属はrootだけで決まる）');
    }
    const recorded = await recordCheckpoints(escalation, probed.checkpoints);
    if (!recorded.ok) return decide(recorded.outcome, recorded.detail);

    const submit = async (operation, { artifact = null, artifactDigest = null,
      checkpointDigest = null } = {}) => {
      const controlRequest = createRuntimeControlRequest({
        requestId: `${escalation.escalation_id}.${operation.replace(/_/gu, '-')}`,
        runId: request.request_id, operation, sessionNonce,
        payload: controlOperationPayload({ operation, runRef: request.request_id,
          artifact, artifactDigest, checkpointDigest,
          expectedEpoch: recorded.expected_epoch, expectedQueueDigest: null }),
      });
      return dispatchControl === null ? handler(controlRequest) : dispatchControl(controlRequest);
    };
    const unmetOf = (response) => (response?.result?.unmet ?? []).join('/')
      || String(response?.outcome ?? 'unknown');

    const findingResponse = await submit('finding_record', {
      // control operationが要求するのはartifact全体のdigestである。`candidate_digest`は
      // 自分の欄を除いた自己digestなので、そのまま渡すとbindingが合わず必ず弾かれる。
      artifact: escalation.candidate, artifactDigest: digestArtifact(escalation.candidate),
      checkpointDigest: escalation.checkpoint_digest,
    }).catch((error) => ({ outcome: 'rejected',
      result: { unmet: [String(error?.code ?? error?.message ?? error)] } }));
    const findingDigest = findingResponse?.result?.finding_digest ?? null;
    if (findingResponse?.outcome !== 'completed' || !/^[0-9a-f]{64}$/u.test(findingDigest ?? '')) {
      return decide('rejected', `finding_recordが通らない: ${unmetOf(findingResponse)}`);
    }

    const conflictResponse = await submit('conflict', { artifactDigest: findingDigest })
      .catch((error) => ({ outcome: 'rejected',
        result: { unmet: [String(error?.code ?? error?.message ?? error)] } }));
    if (conflictResponse?.outcome !== 'completed') {
      return decide('rejected', `conflictが通らない: ${unmetOf(conflictResponse)}`, findingDigest);
    }

    const holdResponse = await submit('hold').catch((error) => ({ outcome: 'rejected',
      result: { unmet: [String(error?.code ?? error?.message ?? error)] } }));
    if (holdResponse?.outcome !== 'completed') {
      return decide('rejected', `holdが通らない: ${unmetOf(holdResponse)}`, findingDigest);
    }
    return decide('held', `早期警報からhold: ${warning.kind}/${warning.path}`, findingDigest);
  };

  /**
   * epoch駆動中に届いた、実在確認済みの警報。
   *
   * **駆動中はここへ積むだけにする。** epoch駆動はrun eventsをメモリに抱えたままawaitを
   * またぎ、節目ごとに全体を置換する。その最中に横から追記すると、次の置換で消える——
   * 静かに記録を失う方向に壊れる。捌くのは駆動側の安全点（disk とメモリが一致している点）
   * であり、そこはworkerがまだ走っている最中なのでholdが成立する。
   */
  const pendingEscalations = [];
  let epochDriveActive = false;

  /**
   * 警報1件の全行程（probe → 記録 → escalation）。
   *
   * probeが`observed`でも、escalationは走らないことがある（既にfreeze済み、当該TODOが
   * 走り終わっている）。その差を`probe_outcome`で区別する——`escalated`はhold経路へ
   * 渡したことまでを言い、渡さなかったなら`observed`のまま残す。
   */
  const handleIoWarning = async (warning, packets) => {
    const probed = await probeWarning(warning).catch(() => (
      { outcome: 'unprobed', writers: [], checkpoints: {} }));
    if (probed.outcome === 'observed' && epochDriveActive) {
      pendingEscalations.push({ warning, probed, packets });
      await recordIoWarning(warning, 'observed');
      return;
    }
    const decided = probed.outcome === 'observed'
      ? await escalateIoWarning(warning, probed, packets).catch(() => null)
      : null;
    await recordIoWarning(warning,
      decided === null || decided.outcome === 'skipped' ? probed.outcome : 'escalated');
  };

  /**
   * epoch駆動の安全点でescalationを捌く（ADR 0143）。
   *
   * 呼ぶのは`replaceEventsAtomically`の直後だけとする。そこではdiskとメモリのeventsが
   * 一致しているので、control operationがdiskを読み書きしても駆動側の像とずれない。
   * 捌いた後はdiskを読み直して返す——`conflict`と`hold`はevents.jsonを書き換えるため。
   *
   * lifecycle lockは取らない。既に駆動側（activate）が握っている内側であり、ここで
   * 取り直すと自分自身を待つ。同じ理由で`handler`ではなく`executeControl`を直接使う。
   *
   * @returns {Promise<Array|null>} 捌いた結果のevents。何も捌かなければnull。
   */
  const drainPendingEscalations = async (events) => {
    if (pendingEscalations.length === 0) return null;
    let current = events;
    while (pendingEscalations.length > 0) {
      const { warning, probed, packets } = pendingEscalations.shift();
      const decided = await escalateIoWarning(warning, probed, packets, {
        recordCheckpoints: recordProbeCheckpointsUnlocked,
        dispatchControl: (controlRequest) => executeControl(controlRequest),
      }).catch((error) => ({ outcome: 'rejected',
        detail: String(error?.message ?? error), finding_digest: null }));
      if (decided === null) continue;
      current = await readBoundedJson(path.join(runDir, 'events.json'), 'run events');
      // holdが掛かったら、残りの警報は同じfreezeの下にある。二重にholdを試みない。
      if (projectRuntimeState({ events: current }).freeze !== null) break;
    }
    return current;
  };

  const escalateTerminalConflict = async ({ finding, checkpointDigest }) => {
    const activeEpoch = await readCommittedEpochStore(runDir);
    const resourceFinding = finding.kind === 'observed_line_change';
    const candidate = {
      schema: 'lattice.runtime_finding_candidate.v1',
      proposed_kind: finding.kind,
      todo_ids: [...finding.todo_ids].sort(),
      path: resourceFinding ? null : finding.path,
      resource_id: resourceFinding ? finding.resource_id : null,
      evidence_digests: [checkpointDigest],
      candidate_digest: '',
    };
    candidate.candidate_digest = selfDigest(candidate, 'candidate_digest');
    const submit = (operation, { artifact = null, artifactDigest = null,
      checkpoint = null } = {}) => executeControl(createRuntimeControlRequest({
      requestId: `terminal-${randomUUID()}-${operation.replace(/_/gu, '-')}`,
      runId: request.request_id, operation, sessionNonce,
      payload: controlOperationPayload({ operation, runRef: request.request_id,
        artifact, artifactDigest, checkpointDigest: checkpoint,
        expectedEpoch: activeEpoch.pointer.plan_epoch,
        expectedQueueDigest: null }),
    }));
    const recorded = await submit('finding_record', {
      artifact: candidate, artifactDigest: digestArtifact(candidate),
      checkpoint: checkpointDigest,
    });
    if (recorded.outcome !== 'completed') {
      throw new ManagedRuntimeError('FINDING_UNRESOLVED',
        'terminal findingを耐久化できない');
    }
    const findingDigest = recorded.result.finding_digest;
    const conflicted = await submit('conflict', { artifactDigest: findingDigest });
    if (conflicted.outcome !== 'completed') {
      throw new ManagedRuntimeError('FINDING_UNRESOLVED',
        'terminal findingをfreezeへ運べない');
    }
    const held = await submit('hold');
    if (held.outcome !== 'completed') {
      throw new ManagedRuntimeError('HOLD_ACKS_INCOMPLETE',
        'terminal conflictの対象barrierが完了しない');
    }
    return readBoundedJson(path.join(runDir, 'events.json'), 'run events');
  };

  /** 警報の処理を直列化する鎖。`onWarning`はここへ繋ぐだけにする。 */
  let escalationChain = Promise.resolve();

  const resolveObservationBinding = async ({ binding, ack }) => {
    // rebind経路はrunning bindingを持たず、ackだけで来る（`kind: 'rebind'`）。どちらから来ても
    // 同じdispatch記録へ辿り着けなければ、繋ぎ直す相手を特定できない。
    const todoId = binding?.todo_id ?? ack?.todo_id;
    const executorHandle = binding?.executor_handle ?? ack?.executor_handle;
    const events = await readBoundedJson(path.join(runDir, 'events.json'), 'run events');
    const dispatch = events.findLast((event) => event.kind === 'executor_dispatched'
      && event.subject?.kind === 'todo' && event.subject.ref === todoId
      && event.payload?.executor_handle === executorHandle);
    const observation = dispatch?.payload?.direct_os_observation_binding;
    if (observation === null || typeof observation !== 'object' || Array.isArray(observation)) {
      throw new ManagedRuntimeError('HOLD_ACKS_INCOMPLETE', `durable Direct OS binding不足: ${todoId ?? 'unknown'}`);
    }
    return structuredClone(observation);
  };
  const resolveRunningBindings = async ({ runId }) => {
    const events = await readBoundedJson(path.join(runDir, 'events.json'), 'run events');
    const state = projectRuntimeState({ events });
    return state.running.map((todoId) => {
      const dispatch = events.findLast((event) => event.kind === 'executor_dispatched'
        && event.subject?.kind === 'todo' && event.subject.ref === todoId);
      const payload = dispatch?.payload ?? {};
      const binding = {
        todo_id: todoId, executor_handle: payload.executor_handle,
        worktree_id: payload.worktree_id, plan_epoch: dispatch?.plan_epoch,
        packet_digest: payload.packet_digest, write_lease_id: payload.write_lease_id,
        controller_registration_digest: recoveryRegistrationDigest
          ?? payload.controller_registration_digest,
      };
      if (Object.values(binding).some((value) => value === undefined)) {
        throw new ManagedRuntimeError('HOLD_ACKS_INCOMPLETE', `durable running binding不足: ${todoId}`);
      }
      return binding;
    });
  };

  const executeControl = async (controlRequest) => {
    if (controlRequest.run_id !== request.request_id || controlRequest.session_nonce !== sessionNonce) {
      throw new ManagedRuntimeError('RUN_NOT_MANAGED', 'daemon session binding不一致');
    }
    try {
      if (controlRequest.operation === 'activate') {
        if (activation !== null) throw new ManagedRuntimeError('RUN_BUSY', '既にactivate済み');
        if (restarting) {
          candidateDir = path.join(supervisorDir, 'restart-candidates', digestArtifact(sessionNonce));
          await mkdir(candidateDir, { recursive: true, mode: 0o700 });
          const priorActive = await resolveActiveRuntimePaths({ runDir });
          const priorControl = await readFile(priorActive.controlEventsPath).catch((error) => {
            if (error?.code === 'ENOENT') return Buffer.from('[]\n');
            throw error;
          });
          await durableReplaceBytes(candidateDir, 'control-events.json', priorControl);
          eventStore = createRuntimeControlStore({ runDir: candidateDir,
            runId: request.request_id, clock: canonicalNow });
        }
        activation = await activateController({ repoRoot, runId: request.request_id,
          adapterKind: legacyMeta.executor_adapter });
        const activationDelayMs = process.env.NODE_ENV === 'test'
          ? Number(process.env.LATTICE_INTERNAL_TEST_ACTIVATION_DELAY_MS ?? 0) : 0;
        if (Number.isSafeInteger(activationDelayMs) && activationDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, activationDelayMs));
        }
        if (process.env.NODE_ENV === 'test'
          && process.env.LATTICE_INTERNAL_TEST_CONTROLLER_COUNT === '2') {
          additionalActivations = [await activateController({ repoRoot, runId: request.request_id,
            adapterKind: legacyMeta.executor_adapter })];
        }
        if (restarting) recoveryRegistrationDigest = activation.registration.registration_digest;
        const activationControlDigest = await appendControl({ run_id: request.request_id,
          kind: 'supervisor_activated', session_nonce_digest: digestArtifact(sessionNonce),
          payload: activation.activationControlEvent.payload });
        if (restarting) {
          const recoveryEvents = await readBoundedJson(path.join(runDir, 'events.json'), 'run events');
          const runningTodos = projectRuntimeState({ events: recoveryEvents }).running;
          const oldRegistrations = [...new Set(runningTodos.map((todoId) => recoveryEvents.findLast((event) => (
            event.kind === 'executor_dispatched' && event.subject?.ref === todoId
          ))?.payload?.controller_registration_digest).filter(Boolean))].sort();
          await appendControl({ run_id: request.request_id, kind: 'controller_recovery_rebound',
            session_nonce_digest: digestArtifact(sessionNonce), payload: {
              old_registration_digests: oldRegistrations,
              new_registration_digest: activation.registration.registration_digest,
              running_todo_ids: [...runningTodos].sort(),
            } });
        }
        const controllerDir = path.join(runDir, 'controllers', activation.controllerDescriptor.controller_id);
        candidateControllerDir = controllerDir;
        await mkdir(controllerDir, { recursive: true, mode: 0o700 });
        await writeCanonicalJsonFile(path.join(controllerDir, 'descriptor.json'), activation.controllerDescriptor);
        await writeCanonicalJsonFile(path.join(controllerDir, 'registration.json'), activation.registration);
        for (const extra of additionalActivations) {
          const extraDir = path.join(runDir, 'controllers', extra.controllerDescriptor.controller_id);
          await mkdir(extraDir, { recursive: true, mode: 0o700 });
          await writeCanonicalJsonFile(path.join(extraDir, 'descriptor.json'), extra.controllerDescriptor);
          await writeCanonicalJsonFile(path.join(extraDir, 'registration.json'), extra.registration);
        }
        if (restarting) {
          await replaceCanonicalJsonAtomically(candidateDir, 'descriptor.json', activation.supervisorDescriptor);
          await durableReplaceBytes(candidateDir, 'session', Buffer.from(`${sessionNonce}\n`));
        } else {
          await writeCanonicalJsonFile(path.join(supervisorDir, 'descriptor.json'), activation.supervisorDescriptor);
          await durableReplaceBytes(supervisorDir, 'session', Buffer.from(`${sessionNonce}\n`));
        }
        gateWriter = createRuntimeGateStore({ runDir, runId: request.request_id,
          sessionNonceDigest: digestArtifact(sessionNonce),
          controlEventsPath: restarting ? path.join(candidateDir, 'control-events.json')
            : path.join(runDir, 'control-events.json') });
        const events = await readBoundedJson(path.join(runDir, 'events.json'), 'run events');
        const committed = restarting
          ? await readCommittedEpochStore(runDir)
          : await activateEpochOneStore({ runDir, request, compileArtifact, legacyMeta,
            activationRunEventDigest: events.at(-1).event_digest,
            activationControlEventDigest: activationControlDigest });
        managedSupervisor = await activation.createManagedSupervisor({
          resolveObservationBinding, resolveRunningBindings,
          journal: { append: appendControl }, gateWriter,
        });
        for (const extra of additionalActivations) {
          await extra.registerWithManagedSupervisor(managedSupervisor);
        }
        if (!restarting && isHostDrivenEpochActivation(activation)) {
          sentinel = createRunSentinel({
            packets: committed.bundle.executor_packets,
            onWarning: (warning) => {
              // escalationはrun全体の状態（events.json・lifecycle lock・freeze）を触るので、
              // 警報が同時に何本飛んでも1本ずつ処理する。並べると、同じcheckpointを二重に
              // 積んだり、holdが掛かった後の警報でもう一度holdを試したりする。
              const settled = escalationChain.then(() => handleIoWarning(warning,
                committed.bundle.executor_packets));
              // 鎖自体は必ずresolvedへ戻す（1件の失敗で以後の警報を止めない）。
              // 失敗そのものは呼び出し側へ返す方を残し、握り潰さない。
              escalationChain = settled.catch(() => {});
              return settled;
            },
          });
          const reportDriverState = (waitingOn) => replaceRuntimeDriverState({
            runDir,
            runId: request.request_id,
            supervisorDescriptorRef: restarting
              ? `supervisor/restart-candidates/${path.basename(candidateDir)}/descriptor.json`
              : 'supervisor/descriptor.json',
            supervisorDescriptorDigest: activation.supervisorDescriptor.descriptor_digest,
            supervisorProcessStartIdentityDigest:
              activation.supervisorDescriptor.process_start_identity.identity_digest,
            driverState: 'driving',
            waitingOn,
            updatedAt: canonicalNow(),
          });
          epochDriveActive = true;
          try {
            await driveScriptedManagedEpoch({
              runDir,
              repoRoot,
              request,
              committed,
              activation,
              managedSupervisor,
              sentinel,
              initialEvents: events,
              controlEvents: () => controlEvents,
              preDispatchBindings,
              drainEscalations: drainPendingEscalations,
              escalateTerminalConflict,
              reportDriverState,
            });
          } finally {
            epochDriveActive = false;
            await replaceRuntimeDriverState({
              runDir,
              runId: request.request_id,
              supervisorDescriptorRef: restarting
                ? `supervisor/restart-candidates/${path.basename(candidateDir)}/descriptor.json`
                : 'supervisor/descriptor.json',
              supervisorDescriptorDigest: activation.supervisorDescriptor.descriptor_digest,
              supervisorProcessStartIdentityDigest:
                activation.supervisorDescriptor.process_start_identity.identity_digest,
              driverState: 'stopped',
              waitingOn: null,
              updatedAt: canonicalNow(),
            });
          }
        }
        if (restarting) {
          await managedSupervisor.recoveryBarrier({ barrierId: `recovery-${randomUUID()}`,
            frozenEventDigest: events.at(-1).event_digest });
          // recovery barrierのdurable receipt後、単一pointer renameをcommit pointにする。
          const candidateEvents = await eventStore.readEvents();
          const restartResult = buildControlResult({ operation: 'activate', outcome: 'activated',
            eventHeadDigest: events.at(-1).event_digest,
            controlHeadDigest: candidateEvents.at(-1).event_digest,
            activeEpoch: committed.pointer.plan_epoch });
          const restartResponse = buildControlResponse(controlRequest, 'completed', restartResult,
            candidateEvents.at(-1).event_digest);
          await replaceCanonicalJsonAtomically(candidateDir, 'activation-response.json', restartResponse);
          const activePointer = {
            schema: 'lattice.runtime_active_pointer.v1', run_id: request.request_id,
            candidate_ref: path.relative(runDir, candidateDir),
            activation_request_id: controlRequest.request_id,
            activation_request_digest: controlRequest.request_digest,
            activation_intent_digest: controlIntentDigest(controlRequest),
            activation_response_digest: restartResponse.response_digest,
            descriptor_digest: activation.supervisorDescriptor.descriptor_digest,
            session_nonce_digest: digestArtifact(sessionNonce),
            control_head_digest: candidateEvents.at(-1).event_digest,
            control_head_sequence: candidateEvents.at(-1).sequence,
            committed_at: canonicalNow(), pointer_digest: '',
          };
          activePointer.pointer_digest = selfDigest(activePointer, 'pointer_digest');
          await replaceCanonicalJsonAtomically(supervisorDir, 'active-runtime.json', activePointer);
          activationCommitted = true;
          if (typeof crashInjector === 'function') await crashInjector(
            'after_active_runtime_pointer_commit', { request_id: controlRequest.request_id,
              pointer_digest: activePointer.pointer_digest });
          return restartResponse;
        }
        if (!restarting) activationCommitted = true;
        const result = buildControlResult({ operation: 'activate', outcome: 'activated',
          eventHeadDigest: events.at(-1).event_digest, controlHeadDigest: controlEvents.at(-1).event_digest,
          activeEpoch: committed.pointer.plan_epoch });
        return buildControlResponse(controlRequest, 'completed', result, controlEvents.at(-1).event_digest);
      }
      if (managedSupervisor === null) throw new ManagedRuntimeError('RUN_NOT_MANAGED', 'activate未完了');
      if (controlRequest.operation === 'finding_record') {
        const candidate = controlRequest.payload.artifact;
        if (!validateRuntimeFindingCandidate(candidate)
          || digestArtifact(candidate) !== controlRequest.payload.artifact_digest) {
          throw new ManagedRuntimeError('FINDING_UNRESOLVED', 'finding candidate/digest binding不正');
        }
        const events = await readBoundedJson(path.join(runDir, 'events.json'), 'run events');
        const active = await readCommittedEpochStore(runDir);
        const checkpointDigest = controlRequest.payload.checkpoint_digest;
        const observed = events.findLast((event) => event.plan_epoch === controlRequest.payload.expected_epoch
          && event.payload?.checkpoint_digest === checkpointDigest);
        if (observed === undefined) {
          if (events.some((event) => event.payload?.checkpoint_digest === checkpointDigest)) {
            throw new ManagedRuntimeError('STALE_FINDING', 'checkpointは旧epochに属する');
          }
          throw new ManagedRuntimeError('FINDING_UNRESOLVED', '保存checkpointをactive event prefixから解決できない');
        }
        const activeRequestV1 = active.bundle.request.schema === 'lattice.run_request.v1'
          ? structuredClone(active.bundle.request) : {
            schema: 'lattice.run_request.v1', request_id: active.bundle.request.request_id,
            repo: active.bundle.request.repo, capacity: active.bundle.request.capacity,
            todos: active.bundle.request.todos, manual_witness: active.bundle.request.manual_witness,
            sensor_query_set: active.bundle.request.sensor_query_set,
            executor_capability: active.bundle.request.executor_capability,
            claim_mode: active.bundle.request.claim_mode, request_digest: '',
          };
        activeRequestV1.request_digest = selfDigest(activeRequestV1, 'request_digest');
        const fresh = await compileFromRepo({ request: activeRequestV1, cwd: repoRoot,
          planRef: active.bundle.plan.plan_ref, planEpoch: active.pointer.plan_epoch,
          predecessorRefs: active.bundle.plan.predecessor_refs });
        if (fresh.outcome !== 'dispatchable'
          || canonicalizeArtifact(fresh.manifests) !== canonicalizeArtifact(active.bundle.manifests)
          || canonicalizeArtifact(fresh.plan.nodes.map(({ todo_id: id }) => id))
            !== canonicalizeArtifact(active.bundle.plan.nodes.map(({ todo_id: id }) => id))) {
          throw new ManagedRuntimeError('STALE_FINDING', 'current compile/sensorがactive epochから変化した');
        }
        const checkpointEntries = Array.isArray(observed.payload?.diff?.entries)
          ? observed.payload.diff.entries : [];
        const durableEvidence = new Set([checkpointDigest, observed.event_digest]);
        for (const entry of checkpointEntries) {
          if (/^[0-9a-f]{64}$/u.test(entry?.content_digest ?? '')) durableEvidence.add(entry.content_digest);
        }
        for (const manifest of Object.values(fresh.manifests)) {
          for (const graph of manifest.graph_evidence) {
            if (/^[0-9a-f]{64}$/u.test(graph?.result_digest ?? '')) durableEvidence.add(graph.result_digest);
          }
        }
        let derivedTodoIds;
        let derivedKind;
        const observationSet = events.filter((event) => event.plan_epoch === active.pointer.plan_epoch
          && event.kind === 'checkpoint_observed' && Array.isArray(event.payload?.diff?.entries)
          && event.subject?.kind === 'todo').map((event) => ({ todo_id: event.subject.ref,
          paths: event.payload.diff.entries.map((entry) => entry.path) }));
        const independentlyClassified = classifyObservedDiff({ plan: active.bundle.plan,
          manifests: fresh.manifests, observations: observationSet }).findings;
        if (candidate.path !== null) {
          const producer = detectCheckpointFindings({ todoId: observed.subject.ref,
            checkpoint: observed.payload, packets: active.bundle.executor_packets,
            manifests: fresh.manifests,
            runningTodoIds: projectRuntimeState({ events }).running }).findings;
          const match = producer.find((findingValue) => findingValue.kind === candidate.proposed_kind
            && findingValue.path === candidate.path
            && canonicalizeArtifact(findingValue.todo_ids) === canonicalizeArtifact(candidate.todo_ids));
          const verified = independentlyClassified.find((findingValue) => findingValue.kind === candidate.proposed_kind
            && findingValue.path === candidate.path
            && canonicalizeArtifact(findingValue.todo_ids) === canonicalizeArtifact(candidate.todo_ids));
          const terminalSupervisorObservation = observed.payload?.observed_by === 'supervisor_terminal';
          if ((!terminalSupervisorObservation && match === undefined) || verified === undefined) throw new ManagedRuntimeError(
            'FINDING_UNRESOLVED', 'path findingのproducer/verifier再導出が一致しない');
          derivedTodoIds = [...(match ?? verified).todo_ids];
          derivedKind = (match ?? verified).kind;
        } else {
          const match = independentlyClassified.find((findingValue) => findingValue.kind === candidate.proposed_kind
            && findingValue.resource_id === candidate.resource_id
            && canonicalizeArtifact(findingValue.todo_ids) === canonicalizeArtifact(candidate.todo_ids));
          if (match === undefined) throw new ManagedRuntimeError('FINDING_UNRESOLVED',
            'resource findingをindependent checkpoint classifierから再導出できない');
          derivedTodoIds = [...match.todo_ids];
          derivedKind = match.kind;
        }
        if (derivedTodoIds.length === 0
          || derivedKind !== candidate.proposed_kind
          || canonicalizeArtifact(derivedTodoIds) !== canonicalizeArtifact(candidate.todo_ids)) {
          throw new ManagedRuntimeError('FINDING_UNRESOLVED', 'candidate todo集合をcheckpoint/current manifestsから再導出できない');
        }
        if (!candidate.evidence_digests.every((digest) => durableEvidence.has(digest))) {
          throw new ManagedRuntimeError('FINDING_UNRESOLVED', 'candidate evidenceをdurable checkpoint/sensor artifactへ解決できない');
        }
        const observer = { schema: 'lattice.runtime_observer_identity.v1', kind: 'supervisor',
          controller_registration_digest: activation.registration.registration_digest,
          executor_handle: null, identity_digest: '' };
        observer.identity_digest = selfDigest(observer, 'identity_digest');
        const finding = await recordRuntimeFinding({ runDir, candidate, checkpointDigest,
          observedEventDigest: observed.event_digest, recordedBy: observer,
          // producerとは別のcallbackでも同一active bundle/checkpoint bindingを再検査する。
          deriveFinding: (_untrusted, evidence) => {
            return { schema: 'lattice.runtime_conflict_finding.v1',
              kind: derivedKind, todo_ids: derivedTodoIds,
              path: candidate.path, resource_id: candidate.resource_id,
              evidence_digests: [...new Set([checkpointDigest,
                ...candidate.evidence_digests])].sort(), finding_digest: '' };
          },
          verifyFinding: (derived, evidence) => derived.kind === candidate.proposed_kind
            && derived.finding_digest === selfDigest(derived, 'finding_digest')
            && evidence.checkpoint.event_digest === observed.event_digest
            && canonicalizeArtifact(evidence.bundle.manifests)
              === canonicalizeArtifact(fresh.manifests)
            && derived.todo_ids.every((id) => Object.hasOwn(fresh.manifests, id)) });
        if (projectRuntimeState({ events }).freeze !== null) {
          let queue = await readBoundedJson(path.join(runDir, 'queued-events.json'),
            'runtime queue').catch((error) => {
            if (error instanceof CliContractError && error.code === 'INPUT_UNREADABLE') return null;
            throw error;
          });
          if (queue === null) queue = { schema: 'lattice.runtime_queue.v1',
            run_id: request.request_id, frozen_epoch: controlRequest.payload.expected_epoch,
            entries: [], queue_digest: '' };
          else if (!validateRuntimeQueue(queue, request.request_id,
            controlRequest.payload.expected_epoch)) {
            throw new ManagedRuntimeError('RUN_RECOVERY_REQUIRED', 'finding queue binding不正');
          }
          queue.entries.push({ sequence: queue.entries.length + 1, kind: 'finding',
            subject_digest: candidate.candidate_digest,
            artifact_digest: finding.finding_digest });
          queue.queue_digest = selfDigest(queue, 'queue_digest');
          await replaceCanonicalJsonAtomically(runDir, 'queued-events.json', queue);
        }
        const result = buildControlResult({ operation: 'finding_record', outcome: 'recorded',
          eventHeadDigest: events.at(-1).event_digest,
          controlHeadDigest: controlEvents.at(-1).event_digest,
          activeEpoch: controlRequest.payload.expected_epoch,
          stagedEpoch: null });
        result.finding_digest = finding.finding_digest;
        const unsigned = { ...result }; delete unsigned.result_digest;
        result.result_digest = digestArtifact(unsigned);
        return buildControlResponse(controlRequest, 'completed', result,
          controlEvents.at(-1).event_digest);
      }
      if (controlRequest.operation === 'conflict') {
        const findingDigest = controlRequest.payload.artifact_digest;
        const finding = await readBoundedJson(path.join(runDir, 'findings', `${findingDigest}.json`), 'runtime finding');
        const active = await readCommittedEpochStore(runDir);
        if (!validateRuntimeFindingRecord(finding)
          || finding.finding_digest !== findingDigest
          || finding.run_id !== request.request_id) {
          throw new ManagedRuntimeError('FINDING_UNRESOLVED', 'finding binding不正');
        }
        if (finding.plan_epoch !== active.pointer.plan_epoch) {
          throw new ManagedRuntimeError('STALE_FINDING', 'findingはactive epochに属さない');
        }
        // 競合は2者以上いて初めて競合である。1者しか名指していない観測——誰の領分とも
        // 重なっていない予測超過——でfreezeすると、抜け道が無い。処置は2つとも2者を要求する
        // （直列化は`todo_ids.length >= 2`、seam変換は2つの面へ切る）ので、legalなrecompileが
        // 作れないまま止まる。予測が狭かっただけなので、記録して次のcompileで宣言を実態へ
        // 合わせるのが正しい応答である。
        if ((finding.finding?.todo_ids ?? []).length < 2) {
          throw new ManagedRuntimeError('FINDING_NOT_A_CONFLICT',
            '1 TODOしか名指していない観測はfreezeへ運べない。'
            + '予測超過は競合ではないので、記録のまま次のcompileで宣言を観測へ合わせる', {
              finding_kind: finding.finding?.kind ?? null,
              todo_ids: [...(finding.finding?.todo_ids ?? [])],
            });
        }
        let events = await readBoundedJson(path.join(runDir, 'events.json'), 'run events');
        const todoId = finding.finding?.todo_ids?.[0] ?? active.bundle.plan.nodes[0].todo_id;
        events.push(buildNextRunEvent({ events, runId: request.request_id, kind: 'conflict_found', planEpoch: active.pointer.plan_epoch,
          subject: { kind: 'todo', ref: todoId }, payload: {
            ...finding.finding, finding_digest: findingDigest, reported_by: 'lattice-supervisor',
          }, recordedAt: canonicalNow() }));
        events.push(buildNextRunEvent({ events, runId: request.request_id, kind: 'intake_frozen', planEpoch: active.pointer.plan_epoch,
          subject: { kind: 'runtime_plan', ref: active.bundle.plan.plan_ref },
          payload: { frozen_prefix_digest: digestArtifact(events.map(({ event_digest: value }) => value)), reason_kind: finding.finding.kind }, recordedAt: canonicalNow() }));
        await replaceEventsAtomically(runDir, events);
        const result = buildControlResult({ operation: 'conflict', outcome: 'frozen',
          eventHeadDigest: events.at(-1).event_digest, controlHeadDigest: controlEvents.at(-1).event_digest,
          activeEpoch: active.pointer.plan_epoch });
        return buildControlResponse(controlRequest, 'completed', result, controlEvents.at(-1).event_digest);
      }
      if (controlRequest.operation === 'hold') {
        let events = await readBoundedJson(path.join(runDir, 'events.json'), 'run events');
        const conflict = events.findLast((event) => event.kind === 'conflict_found');
        if (!conflict) throw new ManagedRuntimeError('FINDING_UNRESOLVED', '保存済みconflictなし');
        const active = await readCommittedEpochStore(runDir);
        const holdTodoIds = affectedTodoIds(active.bundle.plan, active.bundle.manifests,
          conflict.payload.todo_ids);
        const holdBarrierId = `barrier-${randomUUID()}`;
        const holdRecordedAt = canonicalNow();
        await appendControl({ run_id: request.request_id, kind: 'hold_prepared',
          session_nonce_digest: digestArtifact(sessionNonce), payload: {
            request_id: controlRequest.request_id,
            logical_intent_digest: controlIntentDigest(controlRequest),
            finding_digest: conflict.payload.finding_digest,
            barrier_id: holdBarrierId, recorded_at: holdRecordedAt,
          } });
        const held = await managedSupervisor.holdConflict({
          findingDigest: conflict.payload.finding_digest, frozenEventDigest: events.at(-1).event_digest,
          barrierId: holdBarrierId, reason: conflict.payload.kind,
          recordedAt: holdRecordedAt, todoIds: holdTodoIds,
        });
        controlEvents = await eventStore.readEvents();
        const quiesced = controlEvents.filter((event) => event.kind === 'executor_quiesced'
          && held.quiescence_ack_digests.includes(event.payload?.ack?.ack_digest));
        for (const evidence of quiesced) {
          const checkpoint = evidence.payload.direct_observation.checkpoint;
          events.push(buildNextRunEvent({ events, runId: request.request_id,
            kind: 'checkpoint_observed', planEpoch: controlRequest.payload.expected_epoch,
            subject: { kind: 'todo', ref: evidence.payload.todo_id },
            payload: { ...structuredClone(checkpoint), barrier_final: true,
              barrier_evidence_digest: evidence.payload.evidence_digest },
            recordedAt: holdRecordedAt }));
        }
        const decided = decideHoldAndCarryOver({ runId: request.request_id,
          request: active.bundle.request, plan: active.bundle.plan,
          manifests: active.bundle.manifests, packets: active.bundle.executor_packets,
          events, recordedAt: holdRecordedAt });
        events = decided.events;
        await replaceEventsAtomically(runDir, events);
        if (typeof crashInjector === 'function') await crashInjector('after_hold_effect', {
          request_id: controlRequest.request_id, hold_result_digest: held.result_digest,
        });
        await replaceNamedJsonAtomically(runDir, 'hold-result.json', held);
        const operationReceipt = {
          schema: 'lattice.runtime_control_operation_receipt.v1',
          request_id: controlRequest.request_id,
          logical_intent_digest: controlIntentDigest(controlRequest),
          operation: 'hold', outcome: 'held', effect_digest: held.result_digest,
          receipt_digest: '',
        };
        operationReceipt.receipt_digest = selfDigest(operationReceipt, 'receipt_digest');
        await replaceCanonicalJsonAtomically(runDir, 'hold-operation-receipt.json', operationReceipt);
        const result = buildControlResult({ operation: 'hold', outcome: 'held',
          eventHeadDigest: events.at(-1).event_digest, controlHeadDigest: controlEvents.at(-1).event_digest,
          activeEpoch: 1 });
        return buildControlResponse(controlRequest, 'completed', result, controlEvents.at(-1).event_digest);
      }
      if (controlRequest.operation === 'recompile') {
        const recompileRequest = controlRequest.payload.artifact;
        if (digestArtifact(recompileRequest) !== controlRequest.payload.artifact_digest) {
          throw new ManagedRuntimeError('INVALID_RECOMPILE_REQUEST', 'recompile artifact digest不一致');
        }
        const active = await readCommittedEpochStore(runDir);
        let events = await readBoundedJson(path.join(runDir, 'events.json'), 'run events');
        const freeze = events.findLast((event) => event.kind === 'intake_frozen');
        const holdEvent = events.findLast((event) => event.kind === 'hold_decided'
          && event.plan_epoch === active.pointer.plan_epoch);
        if (freeze === undefined || holdEvent === undefined
          || !validateRuntimeRecompileRequest(recompileRequest, {
            predecessorBundle: active.bundle, frozenEventDigest: freeze.event_digest,
            holdDecisionDigest: holdEvent.payload?.decision_digest, validatePhaseRevision,
          })) throw new ManagedRuntimeError('INVALID_RECOMPILE_REQUEST', 'frozen/hold/successor binding不正');

        // front-endはv1入力を再利用するが、successor identityはv2 digestへ再封印する。
        const successorV1 = { schema: 'lattice.run_request.v1',
          request_id: recompileRequest.successor_request.request_id,
          repo: recompileRequest.successor_request.repo,
          capacity: recompileRequest.successor_request.capacity,
          todos: recompileRequest.successor_request.todos,
          manual_witness: recompileRequest.successor_request.manual_witness,
          sensor_query_set: recompileRequest.successor_request.sensor_query_set,
          executor_capability: recompileRequest.successor_request.executor_capability,
          claim_mode: recompileRequest.successor_request.claim_mode, request_digest: '' };
        successorV1.request_digest = selfDigest(successorV1, 'request_digest');
        const nextEpoch = active.pointer.plan_epoch + 1;
        const compiled = await compileFromRepo({ request: successorV1, cwd: repoRoot,
          planRef: `plan-${recompileRequest.run_id}-e${nextEpoch}`, planEpoch: nextEpoch,
          predecessorRefs: [active.bundle.plan.plan_ref] });
        if (compiled.outcome !== 'dispatchable') {
          throw new ManagedRuntimeError(compiled.code ?? 'SEAM_SPLIT_UNPROVEN', 'successor compileがdispatchableでない');
        }
        const newPlan = structuredClone(compiled.plan);
        newPlan.request_digest = recompileRequest.successor_request.request_digest;
        if (recompileRequest.mode === 'intentional_serial') {
          const serial = recompileRequest.intentional_serial;
          const key = `${serial.todo_ids.join('\0')}\0${serial.resource_id}`;
          const exists = newPlan.conflicts.some((entry) => `${entry.todo_ids.join('\0')}\0${entry.resource_id}` === key);
          if (!exists) newPlan.conflicts.push({ todo_ids: [...serial.todo_ids], resource_id: serial.resource_id });
          newPlan.conflicts.sort((left, right) => `${left.todo_ids.join('\0')}\0${left.resource_id}`
            .localeCompare(`${right.todo_ids.join('\0')}\0${right.resource_id}`));
        }
        if (recompileRequest.mode === 'seam_split') {
          // 変換を含まないbaseを指したseam_splitを通さない（ADR 0141）。splitが新しい面の
          // 所有を宣言するのに後継treeにそのfileが無い、という状態を作らせない。
          const predecessorBaseSha = active.bundle.request.repo.base_sha;
          const successorBaseSha = recompileRequest.successor_request.repo.base_sha;
          const ancestry = await runGit(
            ['merge-base', '--is-ancestor', predecessorBaseSha, successorBaseSha], repoRoot,
          );
          const verdict = verifySeamSplitSuccessor({
            split: recompileRequest.seam_split,
            predecessorBaseSha,
            successorBaseSha,
            successorIsDescendant: ancestry.code === 0,
            successorConflicts: newPlan.conflicts,
            successorWitness: recompileRequest.successor_request.manual_witness,
          });
          if (!verdict.ok) {
            throw new ManagedRuntimeError('SEAM_SPLIT_UNPROVEN',
              `後継baseがseam splitの主張を満たさない: ${verdict.reasons.join(', ')}`);
          }
        }
        newPlan.plan_digest = selfDigest(newPlan, 'plan_digest');
        const executorPackets = buildExecutorPackets({ plan: newPlan, manifests: compiled.manifests });

        // 既存pure coreからcontext invalidationとcarry rebind packetだけを再利用する。
        const predecessorRequest = active.bundle.request.schema === 'lattice.run_request.v1'
          ? active.bundle.request : { ...active.bundle.request, schema: 'lattice.run_request.v1' };
        delete predecessorRequest.predecessor_request_digest;
        delete predecessorRequest.task_migration_digest;
        predecessorRequest.request_digest = selfDigest(predecessorRequest, 'request_digest');
        const corePlan = active.bundle.request.schema === 'lattice.run_request.v1'
          ? active.bundle.plan : { ...active.bundle.plan, request_digest: predecessorRequest.request_digest };
        corePlan.plan_digest = selfDigest(corePlan, 'plan_digest');
        const predecessorEvents = events;
        // event batch receiptより先に、outer reprocessが同じrecompile transactionを
        // 再構成できるbindingをdurable化する。
        const priorPending = await readBoundedJson(path.join(runDir, 'pending-recompile.json'),
          'pending recompile').catch(() => null);
        const pendingRecompile = {
          schema: 'lattice.runtime_pending_recompile.v1',
          control_request_id: controlRequest.request_id,
          reprocess_request_id: priorPending?.reprocess_request_id ?? null,
          reprocess_queue_digest: priorPending?.reprocess_queue_digest ?? null,
          recovery_response_outcome: priorPending?.recovery_response_outcome ?? null,
          recompile_request: structuredClone(recompileRequest),
          predecessor_epoch: active.pointer.plan_epoch,
          frozen_event_digest: freeze.event_digest,
          hold_decision_digest: holdEvent.payload.decision_digest,
          pending_digest: '',
        };
        pendingRecompile.pending_digest = selfDigest(pendingRecompile, 'pending_digest');
        await replaceCanonicalJsonAtomically(runDir, 'pending-recompile.json', pendingRecompile);
        const core = recompileNextEpochPlan({ runId: active.meta.run_id,
          request: predecessorRequest, plan: corePlan, manifests: active.bundle.manifests,
          packets: active.bundle.executor_packets, events, holdDecision: holdEvent.payload,
          additionalConflicts: recompileRequest.mode === 'intentional_serial'
            ? [{ todo_ids: recompileRequest.intentional_serial.todo_ids,
              resource_id: recompileRequest.intentional_serial.resource_id }] : [],
          recordedAt: canonicalNow() });
        const proposedCoreBatch = [];
        let proposedCoreEvents = [...predecessorEvents];
        for (const proposed of core.events.slice(predecessorEvents.length)) {
          const payload = proposed.kind === 'plan_recompiled'
            ? { ...proposed.payload, new_plan_digest: newPlan.plan_digest }
            : proposed.payload;
          const event = buildNextRunEvent({ events: proposedCoreEvents, runId: active.meta.run_id,
            kind: proposed.kind, planEpoch: proposed.plan_epoch,
            subject: proposed.kind === 'plan_recompiled'
              ? { kind: 'runtime_plan', ref: newPlan.plan_ref } : proposed.subject,
            payload, recordedAt: proposed.recorded_at });
          proposedCoreEvents.push(event);
          proposedCoreBatch.push(event);
        }
        events = [...predecessorEvents];
        const planDiff = { ...core.planDiff, new_plan_ref: newPlan.plan_ref };
        planDiff.diff_digest = selfDigest(planDiff, 'diff_digest');
        const rebindPackets = Object.fromEntries(Object.entries(core.rebindPackets)
          .filter(([todoId]) => Object.hasOwn(executorPackets, todoId)));
        const bundleBody = { schema: 'lattice.runtime_epoch_bundle.v1', run_id: active.meta.run_id,
          plan_epoch: nextEpoch, request: recompileRequest.successor_request, plan: newPlan,
          manifests: compiled.manifests, executor_packets: executorPackets,
          rebind_packets: rebindPackets, plan_diff: planDiff,
          task_migration: recompileRequest.task_migration,
          treatment: recompileRequest.mode === 'seam_split'
            ? recompileRequest.seam_split : recompileRequest.intentional_serial,
          phase_revision_digest: null, phase_revision_commit_receipt: null,
          predecessor_bundle_digest: active.bundle.bundle_digest };
        bundleBody.bundle_digest = digestArtifact(bundleBody);
        const treatment = recompileRequest.mode === 'seam_split'
          ? recompileRequest.seam_split : recompileRequest.intentional_serial;
        const treatmentFinding = await readBoundedJson(path.join(runDir, 'findings',
          `${treatment.finding_digest}.json`), 'runtime finding');
        if (!validateRuntimeFindingRecord(treatmentFinding)
          || treatmentFinding.run_id !== active.meta.run_id
          || treatmentFinding.plan_epoch !== active.pointer.plan_epoch
          || treatmentFinding.finding_digest !== treatment.finding_digest) {
          throw new ManagedRuntimeError(treatmentFinding?.plan_epoch !== active.pointer.plan_epoch
            ? 'STALE_FINDING' : 'FINDING_UNRESOLVED', 'treatment findingがactive epochへbindしない');
        }
        if (treatment.finding_digest !== holdEvent.payload?.finding?.finding_digest
          || canonicalizeArtifact(treatmentFinding.finding.todo_ids)
            !== canonicalizeArtifact(treatment.todo_ids ?? treatment.predecessor_task_ids)) {
          throw new ManagedRuntimeError('INVALID_RECOMPILE_REQUEST', 'treatmentがhold finding/todo集合と一致しない');
        }
        if (recompileRequest.mode === 'intentional_serial') {
          // **path競合には資源idが無い。** finding契約はpath形の`resource_id`をnullと定めており、
          // path由来の資源idはmanifestの`resources`にも載らない（載るのは宣言したbare資源だけ）。
          // それでもrouteConflictTreatmentはpath競合を直列化レーンへ振る——請求項7の
          // 「一方を停止し、他方を確定し、停止した方を再開する」がその経路だからである。
          //
          // よってpath findingの時は、係争pathからfront-endと同じ形で資源idを導出して照合する。
          // 導出値との一致を要求するので、資源idを捏造できないという元の保証は保たれる
          // ——照合先がfindingそのものへ固定されるため、manifest所属を見る必要が無い。
          const expectedResource = treatmentFinding.finding.path === null
            ? treatmentFinding.finding.resource_id
            : ownedPathResourceId(treatmentFinding.finding.path);
          if (expectedResource !== treatment.resource_id) {
            throw new ManagedRuntimeError('INVALID_RECOMPILE_REQUEST', 'serial resourceがfinding resourceと一致しない');
          }
          // 宣言済み資源の競合は、従来どおり実ownershipから再導出できることまで要求する。
          if (treatmentFinding.finding.path === null
            && !treatment.todo_ids.every((todoId) => {
              const manifest = active.bundle.manifests[todoId];
              return manifest?.resources?.includes(treatment.resource_id)
                || manifest?.state_effects?.some((effect) => effect.resource_id === treatment.resource_id);
            })) {
            throw new ManagedRuntimeError('INVALID_RECOMPILE_REQUEST', 'serial resourceをfresh ownershipから再導出できない');
          }
        }
        if (recompileRequest.mode === 'seam_split') {
          // **宣言された面の所有も数える。** `resources`／`state_effects`だけを見ていた間、
          // path所有はbefore/afterのどちらにも現れず、seam splitが述べる`added`は常に空の
          // 導出値と突き合わされていた——path競合を切るsplitは原理的に一致しなかった。
          // 資源idの合成形は`verifySeamSplitSuccessor`と同じ`own-<kind>-<sha16>`にする。
          const ownership = (manifests) => Object.entries(manifests).flatMap(([todoId, manifest]) => [
            ...(manifest.owns ?? []).map((own) => ({
              resource_id: ownedResourceId(own.kind, own.target),
              owner_todo_id: todoId, access_kind: 'own' })),
            ...manifest.resources.map((resourceId) => ({ resource_id: resourceId,
              owner_todo_id: todoId, access_kind: 'own' })),
            ...manifest.state_effects.map((effect) => ({ resource_id: effect.resource_id,
              owner_todo_id: todoId, access_kind: 'write' })),
          ]).sort((left, right) => canonicalizeArtifact(left).localeCompare(canonicalizeArtifact(right)));
          const edges = (planValue) => [
            ...planValue.precedence.map((edge) => ({ from_todo_id: edge.from_todo_id,
              to_todo_id: edge.to_todo_id, kind: 'hard_dependency' })),
            ...planValue.conflicts.map((edge) => ({ from_todo_id: edge.todo_ids[0],
              to_todo_id: edge.todo_ids[1], kind: 'conflict' })),
          ].sort((left, right) => canonicalizeArtifact(left).localeCompare(canonicalizeArtifact(right)));
          const difference = (left, right) => left.filter((entry) => !right.some((other) =>
            canonicalizeArtifact(entry) === canonicalizeArtifact(other)));
          // **比較の起点は、観測へ合わせた後の宣言である。**
          //
          // 実行時に見つかった競合は、片方がその資源を所有していないから起きる。変換はその
          // 宣言を観測へ合わせてから導出されるので（翻訳段）、splitが述べる遷移も合わせた後の
          // 状態からのものになる。ここで記録のままのpredecessorと比べると、実行時に見つかった
          // 競合から作ったsplitは永久に一致しない——請求項8が実行時に届かなくなる。
          //
          // 合わせる材料はfindingそのものであり、宣言でも入力でもない。再導出なので、
          // 呼び出し側が何を主張しても結果は変わらない。
          const contestedResource = treatmentFinding.finding.path === null
            ? treatmentFinding.finding.resource_id
            : ownedPathResourceId(treatmentFinding.finding.path);
          const observedTodoIds = [...treatmentFinding.finding.todo_ids].sort();
          const reconciledOwnership = [...ownership(active.bundle.manifests)];
          for (const todoId of observedTodoIds) {
            const entry = { resource_id: contestedResource, owner_todo_id: todoId, access_kind: 'own' };
            if (!reconciledOwnership.some((other) => canonicalizeArtifact(other) === canonicalizeArtifact(entry))) {
              reconciledOwnership.push(entry);
            }
          }
          const reconciledEdges = [...edges(active.bundle.plan)];
          for (let left = 0; left < observedTodoIds.length; left += 1) {
            for (let right = left + 1; right < observedTodoIds.length; right += 1) {
              const edge = { from_todo_id: observedTodoIds[left], to_todo_id: observedTodoIds[right],
                kind: 'conflict' };
              if (!reconciledEdges.some((other) => canonicalizeArtifact(other) === canonicalizeArtifact(edge))) {
                reconciledEdges.push(edge);
              }
            }
          }
          const sortEntries = (entries) => [...entries]
            .sort((left, right) => canonicalizeArtifact(left).localeCompare(canonicalizeArtifact(right)));
          const beforeOwnership = sortEntries(reconciledOwnership);
          const afterOwnership = ownership(compiled.manifests);
          const beforeEdges = sortEntries(reconciledEdges);
          const afterEdges = edges(newPlan);
          const derivedOwnership = { added: difference(afterOwnership, beforeOwnership),
            removed: difference(beforeOwnership, afterOwnership) };
          const derivedEdges = { added: difference(afterEdges, beforeEdges),
            removed: difference(beforeEdges, afterEdges) };
          if (canonicalizeArtifact(derivedOwnership.added)
              !== canonicalizeArtifact(treatment.ownership_diff.added)
            || canonicalizeArtifact(derivedOwnership.removed)
              !== canonicalizeArtifact(treatment.ownership_diff.removed)
            || canonicalizeArtifact(derivedEdges.added)
              !== canonicalizeArtifact(treatment.edge_diff.added)
            || canonicalizeArtifact(derivedEdges.removed)
              !== canonicalizeArtifact(treatment.edge_diff.removed)) {
            throw new ManagedRuntimeError('INVALID_RECOMPILE_REQUEST',
              'seam ownership/edge diffをfresh predecessor/successorから再導出できない');
          }
          const findingPath = treatmentFinding.finding.path;
          if (findingPath !== null) {
            const coversPath = (manifest) => manifest.writes.some((declared) =>
              declared === findingPath || (declared.endsWith('/') && findingPath.startsWith(declared)));
            const overlappingBefore = Object.values(active.bundle.manifests)
              .filter(coversPath).length;
            const overlappingAfter = Object.values(compiled.manifests)
              .filter(coversPath).length;
            if (overlappingAfter > 1) {
              throw new ManagedRuntimeError('INVALID_RECOMPILE_REQUEST',
                'seam successorでfinding pathがsingle ownerへ収束していない');
            }
          } else {
            const findingResource = treatmentFinding.finding.resource_id;
            const resourceOwners = (manifests) => Object.values(manifests).filter((manifest) =>
              manifest.resources.includes(findingResource)
              || manifest.state_effects.some((effect) => effect.resource_id === findingResource)).length;
            if (resourceOwners(compiled.manifests) > 1) {
              throw new ManagedRuntimeError('INVALID_RECOMPILE_REQUEST',
                'seam successorでresourceがsingle ownerへ収束していない');
            }
          }
          const findingConflictResource = treatmentFinding.finding.resource_id ?? treatmentFinding.finding.path;
          if (newPlan.conflicts.some((conflict) => conflict.resource_id === findingConflictResource
            && treatmentFinding.finding.todo_ids.every((todoId) => conflict.todo_ids.includes(todoId)))) {
            throw new ManagedRuntimeError('INVALID_RECOMPILE_REQUEST',
              'seam successorにfinding conflict edgeが残存している');
          }
        }
        const validateCompiledSuccessor = (candidate, context) => validateRuntimeEpochBundle(candidate)
          && candidate.predecessor_bundle_digest === context.predecessor.bundle_digest
          && candidate.plan_epoch === context.pointer.plan_epoch + 1
          && candidate.request.request_digest === recompileRequest.successor_request.request_digest
          && candidate.task_migration.migration_digest === recompileRequest.task_migration.migration_digest
          && canonicalizeArtifact(candidate.treatment) === canonicalizeArtifact(treatment)
          && canonicalizeArtifact(candidate.plan) === canonicalizeArtifact(newPlan)
          && canonicalizeArtifact(candidate.manifests) === canonicalizeArtifact(compiled.manifests)
          && canonicalizeArtifact(candidate.executor_packets) === canonicalizeArtifact(executorPackets)
          && (recompileRequest.mode !== 'intentional_serial'
            || candidate.plan.conflicts.some((entry) => canonicalizeArtifact(entry.todo_ids)
              === canonicalizeArtifact(recompileRequest.intentional_serial.todo_ids)
              && entry.resource_id === recompileRequest.intentional_serial.resource_id));
        const staged = await stageSuccessorEpoch({ runDir,
          transactionId: recompileRequest.request_id, bundle: bundleBody, recompileRequest,
          validateSuccessor: validateCompiledSuccessor, validatePhaseRevision, commitPhaseRevision });
        if (typeof crashInjector === 'function') await crashInjector('after_successor_stage', {
          request_id: controlRequest.request_id, bundle_digest: staged.bundle_digest,
        });
        const queue = await readBoundedJson(path.join(runDir, 'queued-events.json'),
          'runtime queue').catch((error) => {
          if (error instanceof CliContractError && error.code === 'INPUT_UNREADABLE') return null;
          throw error;
        });
        let queuedReplayCommit = null;
        if (queue !== null) {
          if (!validateRuntimeQueue(queue, active.meta.run_id, active.pointer.plan_epoch)
            || queue.queue_digest !== controlRequest.payload.expected_queue_digest) {
            throw new ManagedRuntimeError('RUN_RECOVERY_REQUIRED', 'queued event prefix binding不正');
          }
          const head = queue.entries[0];
          if (head !== undefined && (!['finding', 'conflict_found'].includes(head.kind)
            || head.artifact_digest !== treatment.finding_digest)) {
            throw new ManagedRuntimeError('QUEUED_REPLAY_REQUIRED', 'queue headを同一stagingへ順序通りreplayする必要がある');
          }
          const remaining = head === undefined ? [] : queue.entries.slice(1);
          if (remaining.length > 0) throw new ManagedRuntimeError('QUEUED_REPLAY_REQUIRED',
            'successor activation前にqueue全entryの順序replayが必要');
          const cleared = { schema: 'lattice.runtime_queue.v1', run_id: active.meta.run_id,
            frozen_epoch: active.pointer.plan_epoch, entries: remaining, queue_digest: '' };
          cleared.queue_digest = selfDigest(cleared, 'queue_digest');
          queuedReplayCommit = cleared;
        }

        // treatment/finding、fresh successor、stage、queue headを全検証した後にだけ
        // public run event batchをpublishする。
        events = await publishRuntimeEventBatch({ runDir,
          transactionId: recompileRequest.request_id, phase: 'recompile', planEpoch: nextEpoch,
          bindingDigest: digestArtifact({ successor_epoch: nextEpoch,
            successor_plan_digest: newPlan.plan_digest,
            recompile_request_digest: recompileRequest.request_digest }),
          currentEvents: predecessorEvents, proposedBatch: proposedCoreBatch, crashInjector });

        const controllerActivations = [activation, ...additionalActivations];
        const sortedSuccessorIds = newPlan.nodes.map((node) => node.todo_id).sort();
        const controllerForTodo = (todoId) => controllerActivations[
          Math.max(0, sortedSuccessorIds.indexOf(todoId)) % controllerActivations.length];
        const nonceDigest = digestArtifact(sessionNonce);
        const issuedControlDigest = controlEvents.at(-1).event_digest;
        const activationTransaction = {
          schema: 'lattice.runtime_epoch_activation_transaction.v1',
          request_id: controlRequest.request_id,
          request_digest: controlRequest.request_digest,
          logical_intent_digest: controlIntentDigest(controlRequest),
          recompile_request_digest: recompileRequest.request_digest,
          predecessor_pointer_digest: active.pointer.pointer_digest,
          predecessor_bundle_digest: active.bundle.bundle_digest,
          successor_bundle_digest: staged.bundle_digest,
          successor_epoch: nextEpoch,
          queue_head_digest: controlRequest.payload.expected_queue_digest,
          queue_replay_commit: queuedReplayCommit,
          state: 'prepared', committed_pointer_digest: null, gate_digest: null,
          recovered_todo_ids: [],
          recovery_error: null,
          transaction_digest: '',
        };
        activationTransaction.transaction_digest = selfDigest(activationTransaction, 'transaction_digest');
        await replaceCanonicalJsonAtomically(runDir, 'epoch-activation-transaction.json', activationTransaction);
        const stagedLease = (todoId, packetDigest, owner) => {
          const lease = { schema: 'lattice.runtime_write_lease.v1',
            lease_id: `lease-${recompileRequest.request_id}-${todoId}`, run_id: active.meta.run_id,
            todo_id: todoId, plan_epoch: nextEpoch, packet_digest: packetDigest,
            controller_registration_digest: owner.registration.registration_digest,
            supervisor_session_nonce_digest: nonceDigest, state: 'staged',
            ttl_ms: owner.controllerDescriptor.heartbeat.ttl_ms,
            issued_control_digest: issuedControlDigest, lease_digest: '' };
          lease.lease_digest = selfDigest(lease, 'lease_digest');
          return lease;
        };
        const preparedSuccessors = new Set();
        for (const todoId of core.planDiff.redispatched) {
          const successors = recompileRequest.task_migration.entries
            .find((entry) => entry.predecessor_task_id === todoId)?.successor_task_ids ?? [];
          for (const successorId of successors) {
            const packet = executorPackets[successorId];
            const owner = controllerForTodo(successorId);
            if (packet !== undefined) await managedSupervisor.prepareController({
              controllerId: owner.controllerDescriptor.controller_id,
              executorPacket: packet, stagedLease: stagedLease(successorId, packet.packet_digest, owner) });
            if (packet !== undefined) preparedSuccessors.add(successorId);
          }
        }
        const acceptedCheckpointDigests = new Set(planDiff.accepted_checkpoints);
        const acceptedTodoIds = new Set(projectRuntimeState({ events }).receipts
          .filter((receipt) => receipt.accepted_sequence !== null
            && acceptedCheckpointDigests.has(receipt.payload?.checkpoint_digest))
          .map((receipt) => receipt.todo_id));
        const carriedTodoIds = new Set(planDiff.carried_over);
        const expectedLiveTodoIds = newPlan.nodes.map((node) => node.todo_id)
          .filter((todoId) => !acceptedTodoIds.has(todoId) && !carriedTodoIds.has(todoId)).sort();
        const activatedTodoIds = [...preparedSuccessors].sort();
        if (canonicalizeArtifact(expectedLiveTodoIds) !== canonicalizeArtifact(activatedTodoIds)) {
          throw new ManagedRuntimeError('EPOCH_REBIND_INCOMPLETE', 'successor live taskのrebind/prepare集合が完全でない');
        }
        controlEvents = await eventStore.readEvents();
        const committed = await commitStagedSuccessorEpoch({ runDir,
          transactionId: staged.transaction_id,
          activationRunEventDigest: events.at(-1).event_digest,
          activationControlEventDigest: controlEvents.at(-1).event_digest,
          readActivationControlEvents: () => eventStore.readEvents() });
        if (typeof crashInjector === 'function') await crashInjector('after_successor_pointer_rename', {
          request_id: controlRequest.request_id, pointer_digest: committed.pointer.pointer_digest,
        });
        activationTransaction.state = 'pointer_committed';
        activationTransaction.committed_pointer_digest = committed.pointer.pointer_digest;
        activationTransaction.transaction_digest = selfDigest(activationTransaction, 'transaction_digest');
        await replaceCanonicalJsonAtomically(runDir, 'epoch-activation-transaction.json', activationTransaction);
        if (typeof crashInjector === 'function') await crashInjector('after_successor_pointer_commit', {
          request_id: controlRequest.request_id, pointer_digest: committed.pointer.pointer_digest,
        });
        const activationDigest = digestArtifact({ pointer_digest: committed.pointer.pointer_digest,
          staged_bundle_digest: staged.bundle_digest });
        const activated = await managedSupervisor.commitWriteGate({ planEpoch: nextEpoch,
          committedEpochDigest: committed.pointer.pointer_digest, activationDigest,
          commitReleaseBarrier: (barrier) => commitReleaseEpochBarrier({ runDir, barrier }),
          afterControllerRelease: async (released) => {
            if (released.release_index === 1 && typeof crashInjector === 'function') {
              await crashInjector('after_first_controller_release', released);
            }
          },
          committedAt: canonicalNow() });
        if (queuedReplayCommit !== null) {
          await replaceCanonicalJsonAtomically(runDir, 'queued-events.json', queuedReplayCommit);
        }
        activationTransaction.state = 'gate_committed';
        activationTransaction.gate_digest = activated.gate.gate_digest;
        activationTransaction.transaction_digest = selfDigest(activationTransaction, 'transaction_digest');
        await replaceCanonicalJsonAtomically(runDir, 'epoch-activation-transaction.json', activationTransaction);
        events.push(buildNextRunEvent({ events, runId: active.meta.run_id, kind: 'intake_resumed',
          planEpoch: nextEpoch, subject: { kind: 'runtime_plan', ref: newPlan.plan_ref },
          payload: { plan_diff_digest: planDiff.diff_digest,
            write_gate_digest: activated.gate.gate_digest }, recordedAt: canonicalNow() }));
        await replaceEventsAtomically(runDir, events);
        if (typeof crashInjector === 'function') await crashInjector('after_successor_intake_resume', {
          request_id: controlRequest.request_id, gate_digest: activated.gate.gate_digest,
          event_digest: events.at(-1).event_digest,
        });
        if (recompileRequest.mode === 'intentional_serial'
          && isHostDrivenEpochActivation(activation)) {
          epochDriveActive = true;
          try {
            events = await driveScriptedManagedEpoch({
              runDir,
              repoRoot,
              request: committed.bundle.request,
              committed,
              activation,
              managedSupervisor,
              initialEvents: events,
              controlEvents: () => controlEvents,
              sentinel,
              preDispatchBindings,
              drainEscalations: drainPendingEscalations,
              escalateTerminalConflict,
              preactivated: activated,
            });
          } finally {
            epochDriveActive = false;
          }
        }
        const result = buildControlResult({ operation: 'recompile', outcome: 'recompiled',
          eventHeadDigest: events.at(-1).event_digest,
          controlHeadDigest: (await eventStore.readEvents()).at(-1).event_digest,
          activeEpoch: nextEpoch, stagedEpoch: null });
        return buildControlResponse(controlRequest, 'completed', result, result.control_head_digest);
      }
      if (controlRequest.operation === 'reprocess') {
        const active = await readCommittedEpochStore(runDir);
        const queue = await readBoundedJson(path.join(runDir, 'queued-events.json'), 'runtime queue');
        if (!validateRuntimeQueue(queue, active.meta.run_id, active.pointer.plan_epoch)
          || queue.queue_digest !== controlRequest.payload.expected_queue_digest) {
          throw new ManagedRuntimeError('RUN_RECOVERY_REQUIRED', 'reprocess queue binding不正');
        }
        const pending = await readBoundedJson(path.join(runDir, 'pending-recompile.json'),
          'pending recompile').catch(() => null);
        if (pending?.schema !== 'lattice.runtime_pending_recompile.v1'
          || pending.pending_digest !== selfDigest(pending, 'pending_digest')
          || pending.predecessor_epoch !== active.pointer.plan_epoch) {
          throw new ManagedRuntimeError('RUN_RECOVERY_REQUIRED', 'same staging recompile binding不足');
        }
        const recompileRequest = pending.recompile_request;
        const treatment = recompileRequest.mode === 'seam_split'
          ? recompileRequest.seam_split : recompileRequest.intentional_serial;
        if (queue.entries.some((entry, index) => entry.sequence !== index + 1
          || !['finding', 'conflict_found'].includes(entry.kind)
          || entry.artifact_digest !== treatment.finding_digest)) {
          throw new ManagedRuntimeError('QUEUED_CONFLICT_REMAINS', 'queue headをpending treatmentで解決できない');
        }
        pending.reprocess_request_id = controlRequest.request_id;
        pending.reprocess_queue_digest = queue.queue_digest;
        pending.pending_digest = selfDigest(pending, 'pending_digest');
        await replaceCanonicalJsonAtomically(runDir, 'pending-recompile.json', pending);
        const resumeRequest = createRuntimeControlRequest({
          requestId: pending.control_request_id, runId: active.meta.run_id,
          operation: 'recompile', sessionNonce, payload: controlOperationPayload({
            operation: 'recompile', runRef: controlRequest.payload.run_ref,
            artifact: recompileRequest, artifactDigest: digestArtifact(recompileRequest),
            checkpointDigest: null, expectedEpoch: active.pointer.plan_epoch,
            expectedQueueDigest: queue.queue_digest, shutdownReason: null,
          }),
        });
        const resumed = await executeControl(resumeRequest);
        if (resumed.outcome !== 'completed') {
          throw new ManagedRuntimeError(resumed.result?.unmet?.[0] ?? 'RUN_RECOVERY_REQUIRED',
            resumed.result?.unmet?.[1] ?? 'same staging recompile再開失敗');
        }
        const events = await readBoundedJson(path.join(runDir, 'events.json'), 'run events');
        const nowActive = await readCommittedEpochStore(runDir);
        const resumedControlHead = (await eventStore.readEvents()).at(-1).event_digest;
        const result = buildControlResult({ operation: 'reprocess', outcome: 'reprocessed',
          eventHeadDigest: events.at(-1).event_digest,
          controlHeadDigest: resumedControlHead,
          activeEpoch: nowActive.pointer.plan_epoch, stagedEpoch: null });
        return buildControlResponse(controlRequest, 'completed', result,
          resumedControlHead);
      }
      if (['close', 'abandon'].includes(controlRequest.operation)) {
        let events = await readBoundedJson(path.join(runDir, 'events.json'), 'run events');
        const active = await readCommittedEpochStore(runDir);
        const state = projectRuntimeState({ events });
        const shutdownReason = controlRequest.payload.shutdown_reason;
        if (controlRequest.operation === 'abandon' && !validRuntimeAbandonReason(shutdownReason)) {
          throw new ManagedRuntimeError('INVALID_ABANDON_REASON', 'abandon reasonが監査文字列規律を満たさない');
        }
        if (controlRequest.operation === 'close'
          && (typeof shutdownReason !== 'string' || shutdownReason.length === 0)) {
          throw new ManagedRuntimeError('MANAGED_SHUTDOWN_INCOMPLETE', 'shutdown reason不足');
        }
        let proposed;
        if (controlRequest.operation === 'close') {
          proposed = closeRunAbandoningRemaining({ runId: request.request_id, plan: active.bundle.plan,
            events, recordedAt: canonicalNow() });
        }
        const shutdown = await managedSupervisor.shutdownManaged({ mode: controlRequest.operation,
          reason: shutdownReason, barrierId: `shutdown-${randomUUID()}`,
          frozenEventDigest: events.at(-1).event_digest, recordedAt: canonicalNow() });
        if (controlRequest.operation === 'close') events = proposed.events;
        else {
          events = [...events, buildNextRunEvent({ events, runId: request.request_id, kind: 'run_closed',
            planEpoch: active.pointer.plan_epoch,
            subject: { kind: 'runtime_plan', ref: active.bundle.plan.plan_ref },
            payload: { outcome: 'abandoned', reason: shutdownReason, accepted: state.accepted },
            recordedAt: canonicalNow() })];
        }
        await replaceEventsAtomically(runDir, events);
        // **abandonは成果を捨てる決定である。** worker processの終了はcleanupではなく
        // その決定の一部なので、誰を止めたかを記録へ残す。完走したcloseでは何もしない。
        // u03 C18: 未完了TODOを放棄して閉じるcloseはworkerも止める。作業木はrunの成果なので残す。
        // SIGKILLは停止中(SIGSTOP)のworkerにも届く。
        const stopsWorkers = controlRequest.operation === 'abandon'
          || proposed?.abandoned_todo_ids.length > 0;
        if (stopsWorkers) {
          const reaped = await reapRunWorkerProcesses({ events }).catch(() => null)
            ?? { reaped: [], skipped: [], unavailable: [] };
          // R2k: a killed worker's tree loses a stale index.lock and names unobserved writes.
          const keptWorktrees = await recoverKeptWorktrees({ events });
          if (reaped.reaped.length > 0 || reaped.skipped.length > 0
            || reaped.unavailable.length > 0 || keptWorktrees.length > 0) {
            await appendControl({ run_id: request.request_id, kind: 'worker_processes_terminated',
              session_nonce_digest: digestArtifact(sessionNonce), payload: {
                reason: shutdownReason,
                terminated_pids: [...reaped.reaped].sort((left, right) => left - right),
                skipped_count: reaped.skipped.length,
                ...(reaped.unavailable.length > 0
                  ? { signal_unavailable_pids: [...reaped.unavailable].sort((left, right) => left - right) } : {}),
                ...(keptWorktrees.length > 0 ? { kept_worktrees: keptWorktrees } : {}),
              } });
          }
        }
        if (controlRequest.operation === 'abandon') {
          // 木も畳む。closeでは畳まない——木そのものがrunの成果であり、着地させる前に
          // 消したら受理した内容が残らない。
          await removeScriptedWorktrees({ repoRoot, runDir }).catch(() => null);
        }
        await appendControl({ run_id: request.request_id, kind: 'supervisor_stopped',
          session_nonce_digest: digestArtifact(sessionNonce),
          payload: { shutdown_result_digest: shutdown.result_digest } });
        const result = buildControlResult({ operation: controlRequest.operation,
          outcome: controlRequest.operation === 'close' ? 'closed' : 'abandoned',
          eventHeadDigest: events.at(-1).event_digest,
          controlHeadDigest: controlEvents.at(-1).event_digest,
          activeEpoch: active.pointer.plan_epoch });
        setTimeout(() => {
          server?.close(() => {
            resolveActiveRuntimePaths({ runDir }).then((active) => Promise.all([
              rm(socketPath, { force: true }), rm(active.sessionPath, { force: true }),
              rm(path.join(supervisorDir, 'session'), { force: true }),
            ])).catch(() => {});
          });
        }, 200);
        return buildControlResponse(controlRequest, 'completed', result, controlEvents.at(-1).event_digest);
      }
      throw new ManagedRuntimeError('RUN_NOT_MANAGED', `未知のmanaged operation: ${controlRequest.operation}`);
    } catch (error) {
      const code = error?.code ?? 'ADAPTER_CONTROLLER_UNAVAILABLE';
      let events = await readBoundedJson(path.join(runDir, 'events.json'), 'run events').catch(() => []);
      const result = buildControlResult({ operation: controlRequest.operation, outcome: 'rejected',
        eventHeadDigest: events.at(-1)?.event_digest ?? null,
        controlHeadDigest: controlEvents.at(-1)?.event_digest ?? null, activeEpoch: 1,
        unmet: [code, String(error?.message ?? error)] });
      if (controlRequest.operation === 'activate' && !activationCommitted) {
        setTimeout(() => {
          server?.close(() => {
            Promise.all([
              activation?.disposeController?.(),
              candidateDir ? rm(candidateDir, { recursive: true, force: true }) : Promise.resolve(),
              candidateControllerDir ? rm(candidateControllerDir, { recursive: true, force: true }) : Promise.resolve(),
              rm(socketPath, { force: true }),
              restarting ? Promise.resolve() : rm(path.join(runDir, 'control-request-ledger.json'), { force: true }),
              restarting ? Promise.resolve() : rm(supervisorDir, { recursive: true, force: true }),
            ]).catch(() => {});
          });
        }, 200);
      }
      return buildControlResponse(controlRequest, 'rejected', result, controlEvents.at(-1)?.event_digest ?? null);
    }
  };
  const handler = async (controlRequest) => {
    let known = await requestStore.readRequest(controlRequest);
    let sessionRecoveryResponse = null;
    if (known?.state === 'completed'
      && ['recompile', 'reprocess'].includes(controlRequest.operation)) {
      const recoveryEvents = await readBoundedJson(path.join(runDir, 'events.json'), 'run events');
      const recoveryCommitted = await readCommittedEpochStore(runDir);
      const expectedSuccessor = controlRequest.payload.expected_epoch + 1;
      if (recoveryCommitted?.pointer.plan_epoch === expectedSuccessor
        && !(await isActiveSupervisorGateCommitted(runDir, recoveryEvents, expectedSuccessor))) {
        sessionRecoveryResponse = known.response;
        known = { ...known, state: 'in_progress', response: null };
      }
    }
    // 初回activateがsocket timeoutを超えても、同一request_idの再照会を二重activateとして
    // 実行しない。初回daemon（run_meta.v1）に残るin_progressは、activation代入前後のどちらでも
    // 同じ処理がまだ走っている状態なのでunknownを返す。daemon再起動後（run_meta.v2）の
    // in_progressだけは、直後のrecovery分岐がdurable ledgerから処理を再開する。
    if (known?.state === 'in_progress' && controlRequest.operation === 'activate'
      && !restarting) {
      const events = await readBoundedJson(path.join(runDir, 'events.json'), 'run events').catch(() => []);
      const journal = await eventStore.readEvents();
      const result = buildControlResult({ operation: controlRequest.operation, outcome: 'unknown',
        eventHeadDigest: events.at(-1)?.event_digest ?? null,
        controlHeadDigest: journal.at(-1)?.event_digest ?? null, activeEpoch: 1,
        unmet: ['RUN_OUTCOME_UNKNOWN', '同一request_idのactivateはまだ処理中'] });
      return buildControlResponse(controlRequest, 'unknown', result,
        journal.at(-1)?.event_digest ?? null);
    }
    // 初回daemonにはrestart candidate pointerが無い。完了後に元socketの応答だけを失った
    // 同一requestをpointer recoveryへ流すと、既存activationをもう一度executeしてRUN_BUSYになる。
    // ledgerのexact request digestへ束縛されたcompleted responseをそのまま返す。
    if (known?.state === 'completed' && controlRequest.operation === 'activate'
      && !restarting) {
      if (known.request_digest !== controlRequest.request_digest) {
        throw new ManagedRuntimeError('REQUEST_ID_CONFLICT',
          '同一activate request_idへ異なるrequest digest');
      }
      return known.response;
    }
    if (known !== null && controlRequest.operation === 'activate') {
      const active = await resolveActiveRuntimePaths({ runDir }).catch(() => null);
      if (active?.pointer?.activation_request_id === controlRequest.request_id
        && active.pointer.activation_intent_digest === controlIntentDigest(controlRequest)) {
        const priorResponse = await readBoundedJson(path.join(path.dirname(active.descriptorPath),
          'activation-response.json'), 'activation response');
        if (!validateRuntimeControlResponse(priorResponse, controlRequest.operation)
          || priorResponse.response_digest !== active.pointer.activation_response_digest) {
          throw new ManagedRuntimeError('RUN_RECOVERY_REQUIRED', 'committed activation response binding不正');
        }
        const currentActivation = active.pointer.activation_request_digest
            === controlRequest.request_digest
          && active.pointer.session_nonce_digest === digestArtifact(sessionNonce)
          && known.request_digest === controlRequest.request_digest
          && managedSupervisor !== null;
        if (currentActivation) {
          if (known.state === 'completed') {
            if (known.response.response_digest !== priorResponse.response_digest) {
              throw new ManagedRuntimeError('RUN_RECOVERY_REQUIRED',
                'current activation ledger/pointer response binding不正');
            }
            return known.response;
          }
          return requestStore.replaceCompletedActivationRequest(controlRequest, priorResponse);
        }
      }
      let activationLock;
      try {
        activationLock = await acquireRuntimeLifecycleLock({ runDir,
          sessionNonceDigest: digestArtifact(sessionNonce), operation: controlRequest.operation,
          requestId: controlRequest.request_id, timeoutMs: 0 });
        const freshResponse = await executeControl(controlRequest);
        if (freshResponse.outcome !== 'completed') return freshResponse;
        return requestStore.replaceCompletedActivationRequest(controlRequest, freshResponse);
      } finally {
        await activationLock?.release();
      }
    }
    if (known?.state === 'completed') return known.response;
    if (known?.state === 'in_progress' && controlRequest.operation === 'reprocess'
      && sessionRecoveryResponse === null) {
      const recovered = await readBoundedJson(path.join(runDir,
        `reprocess-operation-response-${controlRequest.request_id}.json`),
      'reprocess operation response').catch(() => null);
      if (validateRuntimeControlResponse(recovered, 'reprocess')
        && recovered.request_id === controlRequest.request_id) {
        return requestStore.completeRequest(controlRequest, recovered);
      }
    }
    const staleInProgress = known?.state === 'in_progress'
      && known.request_digest !== controlRequest.request_digest;
    if (controlRequest.run_id !== request.request_id
      || controlRequest.session_nonce !== sessionNonce || staleInProgress
      || sessionRecoveryResponse !== null) {
      let events = await readBoundedJson(path.join(runDir, 'events.json'), 'run events').catch(() => []);
      const active = await resolveActiveRuntimePaths({ runDir }).catch(() => null);
      const journal = active === null ? []
        : await readBoundedJson(active.controlEventsPath, 'runtime control events').catch(() => []);
      let outcome = 'rejected';
      let operationOutcome = 'rejected';
      let unmet = ['RUN_RECOVERY_REQUIRED', '旧session requestはdurable side effectを導出できない'];
      if (known?.state === 'in_progress') {
        let holdReceipt = controlRequest.operation === 'hold'
          ? await readBoundedJson(path.join(runDir, 'hold-operation-receipt.json'),
            'hold operation receipt').catch(() => null)
          : null;
        if (controlRequest.operation === 'hold' && holdReceipt === null) {
          const reconstructed = reconstructHoldResultFromJournal({ journal,
            runId: request.request_id, requestId: controlRequest.request_id,
            intentDigest: controlIntentDigest(controlRequest) });
          if (reconstructed !== null) {
            await replaceCanonicalJsonAtomically(runDir, 'hold-result.json', reconstructed);
            holdReceipt = {
              schema: 'lattice.runtime_control_operation_receipt.v1',
              request_id: controlRequest.request_id,
              logical_intent_digest: controlIntentDigest(controlRequest),
              operation: 'hold', outcome: 'held', effect_digest: reconstructed.result_digest,
              receipt_digest: '',
            };
            holdReceipt.receipt_digest = selfDigest(holdReceipt, 'receipt_digest');
            await replaceCanonicalJsonAtomically(runDir, 'hold-operation-receipt.json', holdReceipt);
          }
        }
        const held = holdReceipt?.schema === 'lattice.runtime_control_operation_receipt.v1'
          && holdReceipt.request_id === controlRequest.request_id
          && holdReceipt.logical_intent_digest === controlIntentDigest(controlRequest)
          && holdReceipt.operation === 'hold' && holdReceipt.outcome === 'held'
          && holdReceipt.receipt_digest === selfDigest(holdReceipt, 'receipt_digest');
        if (held && !events.some((event) => event.kind === 'hold_decided'
          && event.payload?.finding?.finding_digest
            === journal.find((event) => event.kind === 'hold_prepared'
              && event.payload.request_id === controlRequest.request_id)?.payload.finding_digest)) {
          const heldResult = await readBoundedJson(path.join(runDir, 'hold-result.json'),
            'hold result');
          const evidenceEvents = journal.filter((event) => event.kind === 'executor_quiesced'
            && heldResult.quiescence_ack_digests.includes(event.payload?.ack?.ack_digest));
          for (const evidence of evidenceEvents) {
            if (events.some((event) => event.kind === 'checkpoint_observed'
              && event.payload?.barrier_evidence_digest === evidence.payload.evidence_digest)) continue;
            events.push(buildNextRunEvent({ events, runId: request.request_id,
              kind: 'checkpoint_observed', planEpoch: controlRequest.payload.expected_epoch,
              subject: { kind: 'todo', ref: evidence.payload.todo_id },
              payload: { ...structuredClone(evidence.payload.direct_observation.checkpoint),
                barrier_final: true, barrier_evidence_digest: evidence.payload.evidence_digest },
              recordedAt: canonicalNow() }));
          }
          const activeEpoch = await readCommittedEpochStore(runDir);
          const decided = decideHoldAndCarryOver({ runId: request.request_id,
            request: activeEpoch.bundle.request, plan: activeEpoch.bundle.plan,
            manifests: activeEpoch.bundle.manifests, packets: activeEpoch.bundle.executor_packets,
            events, recordedAt: canonicalNow() });
          events = decided.events;
          await replaceEventsAtomically(runDir, events);
        }
        const found = controlRequest.operation === 'conflict'
          && events.some((event) => event.kind === 'conflict_found'
            && event.payload?.finding_digest === controlRequest.payload.artifact_digest);
        let recordedFinding = null;
        if (controlRequest.operation === 'finding_record') {
          const names = await readdir(path.join(runDir, 'findings')).catch(() => []);
          for (const name of names.filter((entry) => /^[0-9a-f]{64}\.json$/u.test(entry))) {
            const candidate = await readBoundedJson(path.join(runDir, 'findings', name),
              'runtime finding').catch(() => null);
            const input = controlRequest.payload.artifact;
            if (validateRuntimeFindingRecord(candidate)
              && candidate.source_checkpoint_digest === controlRequest.payload.checkpoint_digest
              && candidate.finding.kind === input.proposed_kind
              && canonicalizeArtifact(candidate.finding.todo_ids) === canonicalizeArtifact(input.todo_ids)
              && candidate.finding.path === input.path
              && candidate.finding.resource_id === input.resource_id
              && input.evidence_digests.every((digest) => candidate.finding.evidence_digests.includes(digest))
              && candidate.finding.evidence_digests.includes(controlRequest.payload.checkpoint_digest)) {
              recordedFinding = candidate; break;
            }
          }
        }
        let committed = await readCommittedEpochStore(runDir).catch(() => null);
        let prePointerRecovered = false;
        if (controlRequest.operation === 'recompile'
          && committed?.pointer.plan_epoch === controlRequest.payload.expected_epoch
          && controlRequest.payload.artifact?.predecessor_epoch === committed.pointer.plan_epoch) {
          const recoveredResponse = await executeControl(controlRequest);
          if (recoveredResponse.outcome === 'completed') {
            events = await readBoundedJson(path.join(runDir, 'events.json'), 'run events');
            prePointerRecovered = true;
          }
        }
        let recompiled = controlRequest.operation === 'recompile'
          && (prePointerRecovered || (committed?.pointer.plan_epoch === controlRequest.payload.expected_epoch + 1
          && committed.bundle.request.request_digest
            === controlRequest.payload.artifact?.successor_request?.request_digest
          && !staleInProgress && managedSupervisor.frozen === false
          && !(await isManagedRunFrozen(runDir, events))));
        if (controlRequest.operation === 'recompile' && committed !== null
          && committed.pointer.plan_epoch === controlRequest.payload.expected_epoch + 1
          && committed.bundle.request.request_digest
            === controlRequest.payload.artifact?.successor_request?.request_digest
          && (staleInProgress || managedSupervisor.frozen
            || await isManagedRunFrozen(runDir, events))) {
          const transaction = await readBoundedJson(path.join(runDir,
            'epoch-activation-transaction.json'), 'epoch activation transaction').catch(() => null);
          if (transaction?.schema !== 'lattice.runtime_epoch_activation_transaction.v1'
            || transaction.request_id !== controlRequest.request_id
            || transaction.logical_intent_digest !== controlIntentDigest(controlRequest)
            || transaction.successor_bundle_digest !== committed.bundle.bundle_digest
            || !([null, committed.pointer.pointer_digest].includes(transaction.committed_pointer_digest))
            || (transaction.committed_pointer_digest === null
              && (transaction.state !== 'prepared'
                || transaction.predecessor_bundle_digest !== committed.bundle.predecessor_bundle_digest))
            || transaction.transaction_digest !== selfDigest(transaction, 'transaction_digest')) {
            throw new ManagedRuntimeError('RUN_RECOVERY_REQUIRED', 'activation transaction binding不正');
          }
          if (transaction.committed_pointer_digest === null) {
            transaction.state = 'pointer_committed';
            transaction.committed_pointer_digest = committed.pointer.pointer_digest;
            transaction.transaction_digest = selfDigest(transaction, 'transaction_digest');
            await replaceCanonicalJsonAtomically(runDir, 'epoch-activation-transaction.json', transaction);
          }
          const recoveryControllers = [activation, ...additionalActivations];
          const recoveryTodoIds = committed.bundle.plan.nodes.map((node) => node.todo_id).sort();
          const recoveryControllerForTodo = (todoId) => recoveryControllers[
            Math.max(0, recoveryTodoIds.indexOf(todoId)) % recoveryControllers.length];
          const nonceDigest = digestArtifact(sessionNonce);
          const issuedControlDigest = journal.at(-1)?.event_digest;
          transaction.state = 'recovery_preparing';
          transaction.recovered_todo_ids = [];
          transaction.transaction_digest = selfDigest(transaction, 'transaction_digest');
          await replaceCanonicalJsonAtomically(runDir, 'epoch-activation-transaction.json', transaction);
          const recoveryLease = (todoId, packetDigest, owner) => {
            const lease = { schema: 'lattice.runtime_write_lease.v1',
              lease_id: `lease-recovery-${controlRequest.request_id}-${todoId}`,
              run_id: committed.meta.run_id, todo_id: todoId,
              plan_epoch: committed.pointer.plan_epoch, packet_digest: packetDigest,
              controller_registration_digest: owner.registration.registration_digest,
              supervisor_session_nonce_digest: nonceDigest, state: 'staged',
              ttl_ms: owner.controllerDescriptor.heartbeat.ttl_ms,
              issued_control_digest: issuedControlDigest, lease_digest: '' };
            lease.lease_digest = selfDigest(lease, 'lease_digest');
            return lease;
          };
          const predecessorBundle = await readBoundedJson(path.join(runDir, 'epochs',
            String(committed.pointer.plan_epoch - 1).padStart(8, '0'), 'epoch-bundle.json'),
          'predecessor epoch bundle');
          const recoveryRebindEvidence = new Map();
          for (const [todoId, rebindPacket] of Object.entries(committed.bundle.rebind_packets)) {
            const owner = recoveryControllerForTodo(todoId);
            const dispatch = projectRuntimeState({ events }).dispatches[todoId];
            if (dispatch === undefined) throw new ManagedRuntimeError('RUN_RECOVERY_REQUIRED',
              `carry rebind predecessor dispatch不足: ${todoId}`);
            const evidence = await managedSupervisor.rebindController({ controllerId: owner.controllerDescriptor.controller_id, rebindPacket,
              stagedLease: recoveryLease(todoId, rebindPacket.packet_digest, owner), expected: {
                todo_id: todoId, executor_handle: dispatch.payload.executor_handle,
                worktree_id: dispatch.payload.worktree_id,
                predecessor_packet_digest: predecessorBundle.executor_packets[todoId]?.packet_digest
                  ?? rebindPacket.packet_digest,
                rebind_packet_digest: rebindPacket.packet_digest,
              } });
            recoveryRebindEvidence.set(todoId, { ...evidence,
              controller_registration_digest: owner.registration.registration_digest });
            transaction.recovered_todo_ids.push(todoId);
            transaction.transaction_digest = selfDigest(transaction, 'transaction_digest');
            await replaceCanonicalJsonAtomically(runDir, 'epoch-activation-transaction.json', transaction);
          }
          for (const predecessorId of committed.bundle.plan_diff.redispatched) {
            const successors = committed.bundle.task_migration.entries
              .find((entry) => entry.predecessor_task_id === predecessorId)?.successor_task_ids ?? [];
            for (const todoId of successors) {
              if (Object.hasOwn(committed.bundle.rebind_packets, todoId)) continue;
              const packet = committed.bundle.executor_packets[todoId];
              if (packet === undefined) continue;
              const owner = recoveryControllerForTodo(todoId);
              try {
                await managedSupervisor.prepareController({ controllerId: owner.controllerDescriptor.controller_id,
                  executorPacket: packet, stagedLease: recoveryLease(todoId, packet.packet_digest, owner) });
              } catch (error) {
                transaction.recovery_error = `${error?.code ?? 'ERROR'}:${error?.message ?? error}`;
                transaction.transaction_digest = selfDigest(transaction, 'transaction_digest');
                await replaceCanonicalJsonAtomically(runDir, 'epoch-activation-transaction.json', transaction);
                throw error;
              }
              transaction.recovered_todo_ids.push(todoId);
              transaction.transaction_digest = selfDigest(transaction, 'transaction_digest');
              await replaceCanonicalJsonAtomically(runDir, 'epoch-activation-transaction.json', transaction);
            }
          }
          const recoveryReboundAt = canonicalNow();
          const recoveryReboundBatch = [];
          let recoveryReboundEvents = [...events];
          for (const [todoId, rebindPacket] of Object.entries(committed.bundle.rebind_packets)
            .sort(([left], [right]) => left.localeCompare(right))) {
            const evidence = recoveryRebindEvidence.get(todoId);
            const event = buildNextRunEvent({ events: recoveryReboundEvents,
              runId: committed.meta.run_id, kind: 'epoch_rebound',
              planEpoch: committed.pointer.plan_epoch,
              subject: { kind: 'todo', ref: todoId }, payload: { ...rebindPacket,
                rebind_ack_digest: evidence.ack.ack_digest,
                control_event_digest: evidence.control_event_digest,
                controller_registration_digest: evidence.controller_registration_digest },
              recordedAt: recoveryReboundAt });
            recoveryReboundEvents.push(event);
            recoveryReboundBatch.push(event);
          }
          events = await publishRuntimeEventBatch({ runDir,
            transactionId: transaction.request_id,
            phase: `epoch_rebound_recovery_${nonceDigest}`,
            planEpoch: committed.pointer.plan_epoch,
            bindingDigest: digestArtifact({ successor_bundle_digest: committed.bundle.bundle_digest,
              supervisor_session_nonce_digest: nonceDigest,
              ordered_rebind_packet_digests: Object.entries(committed.bundle.rebind_packets)
                .sort(([left], [right]) => left.localeCompare(right))
                .map(([, packet]) => packet.packet_digest) }),
            currentEvents: events, proposedBatch: recoveryReboundBatch, crashInjector });
          transaction.state = 'recovery_ready';
          transaction.transaction_digest = selfDigest(transaction, 'transaction_digest');
          await replaceCanonicalJsonAtomically(runDir, 'epoch-activation-transaction.json', transaction);
          const activationDigest = digestArtifact({ pointer_digest: committed.pointer.pointer_digest,
            staged_bundle_digest: committed.bundle.bundle_digest });
          let activated;
          try {
            activated = await managedSupervisor.commitWriteGate({
              planEpoch: committed.pointer.plan_epoch,
              committedEpochDigest: committed.pointer.pointer_digest, activationDigest,
              commitReleaseBarrier: (barrier) => commitReleaseEpochBarrier({ runDir, barrier }),
              afterControllerRelease: async (released) => {
                if (released.release_index === 1 && typeof crashInjector === 'function') {
                  await crashInjector('after_first_controller_release', released);
                }
              },
              committedAt: canonicalNow(),
            });
          } catch (error) {
            transaction.recovery_error = `${error?.code ?? 'ERROR'}:${error?.message ?? error}`;
            transaction.transaction_digest = selfDigest(transaction, 'transaction_digest');
            await replaceCanonicalJsonAtomically(runDir, 'epoch-activation-transaction.json', transaction);
            throw error;
          }
          if (transaction.queue_replay_commit !== null) {
            await replaceCanonicalJsonAtomically(runDir, 'queued-events.json',
              transaction.queue_replay_commit);
          }
          if (!events.some((event) => event.kind === 'intake_resumed'
            && event.plan_epoch === committed.pointer.plan_epoch
            && event.payload?.write_gate_digest === activated.gate.gate_digest)) {
            events.push(buildNextRunEvent({ events, runId: committed.meta.run_id,
              kind: 'intake_resumed', planEpoch: committed.pointer.plan_epoch,
              subject: { kind: 'runtime_plan', ref: committed.bundle.plan.plan_ref },
              payload: { plan_diff_digest: committed.bundle.plan_diff.diff_digest,
                write_gate_digest: activated.gate.gate_digest }, recordedAt: canonicalNow() }));
            await replaceEventsAtomically(runDir, events);
          }
          transaction.state = 'gate_committed';
          transaction.gate_digest = activated.gate.gate_digest;
          transaction.transaction_digest = selfDigest(transaction, 'transaction_digest');
          await replaceCanonicalJsonAtomically(runDir, 'epoch-activation-transaction.json', transaction);
          if (typeof crashInjector === 'function') await crashInjector('after_successor_intake_resume', {
            request_id: controlRequest.request_id, gate_digest: activated.gate.gate_digest,
            event_digest: events.at(-1).event_digest,
          });
          recompiled = true;
        }
        const queue = controlRequest.operation === 'reprocess'
          ? await readBoundedJson(path.join(runDir, 'queued-events.json'), 'runtime queue').catch(() => null)
          : null;
        let resumedReprocess = false;
        if (controlRequest.operation === 'reprocess' && committed !== null
          && committed.pointer.plan_epoch >= controlRequest.payload.expected_epoch) {
          const pending = await readBoundedJson(path.join(runDir, 'pending-recompile.json'),
            'pending recompile').catch(() => null);
          if (pending?.schema === 'lattice.runtime_pending_recompile.v1'
            && pending.pending_digest === selfDigest(pending, 'pending_digest')) {
            const resumeRequest = createRuntimeControlRequest({
              requestId: pending.control_request_id, runId: committed.meta.run_id,
              operation: 'recompile', sessionNonce, payload: controlOperationPayload({
                operation: 'recompile', runRef: controlRequest.payload.run_ref,
                artifact: pending.recompile_request,
                artifactDigest: digestArtifact(pending.recompile_request), checkpointDigest: null,
                expectedEpoch: pending.predecessor_epoch,
                expectedQueueDigest: pending.reprocess_queue_digest, shutdownReason: null,
              }),
            });
            let resumed;
            if (committed.pointer.plan_epoch === pending.predecessor_epoch) {
              resumed = await executeControl(resumeRequest);
            } else {
              try {
                resumed = await handler(resumeRequest);
              } catch (error) {
                pending.recovery_response_outcome = `nested_error:${error?.code ?? 'ERROR'}:${error?.message ?? error}`;
                pending.pending_digest = selfDigest(pending, 'pending_digest');
                await replaceCanonicalJsonAtomically(runDir, 'pending-recompile.json', pending);
                throw error;
              }
            }
            pending.recovery_response_outcome = resumed.outcome;
            pending.pending_digest = selfDigest(pending, 'pending_digest');
            await replaceCanonicalJsonAtomically(runDir, 'pending-recompile.json', pending);
            if (resumed.outcome === 'completed') {
              events = await readBoundedJson(path.join(runDir, 'events.json'), 'run events');
              committed = await readCommittedEpochStore(runDir);
              resumedReprocess = true;
              const currentJournal = await eventStore.readEvents();
              const outerResult = buildControlResult({ operation: 'reprocess',
                outcome: 'reprocessed', eventHeadDigest: events.at(-1)?.event_digest ?? null,
                controlHeadDigest: currentJournal.at(-1)?.event_digest ?? null,
                activeEpoch: committed.pointer.plan_epoch, stagedEpoch: null });
              const outerResponse = buildControlResponse(controlRequest, 'completed', outerResult,
                currentJournal.at(-1)?.event_digest ?? null);
              await replaceCanonicalJsonAtomically(runDir,
                `reprocess-operation-response-${controlRequest.request_id}.json`, outerResponse);
              if (sessionRecoveryResponse?.outcome === 'completed') return sessionRecoveryResponse;
              return sessionRecoveryResponse?.outcome === 'rejected'
                ? requestStore.recoverCompletedRequest(controlRequest, outerResponse)
                : requestStore.completeRequest(controlRequest, outerResponse);
            }
          }
        }
        const reprocessed = controlRequest.operation === 'reprocess'
          && (resumedReprocess || (committed?.pointer.plan_epoch === controlRequest.payload.expected_epoch + 1
            && managedSupervisor.frozen === false
            && !(await isManagedRunFrozen(runDir, events))));
        const closed = events.findLast((event) => event.kind === 'run_closed');
        const terminal = held || found || recordedFinding !== null || recompiled || reprocessed
          || (controlRequest.operation === 'close' && closed?.payload?.outcome === 'completed')
          || (controlRequest.operation === 'abandon' && closed?.payload?.outcome === 'abandoned');
        if (terminal) {
          outcome = 'completed';
          operationOutcome = held ? 'held' : found ? 'frozen'
            : recordedFinding !== null ? 'recorded'
              : recompiled ? 'recompiled' : reprocessed ? 'reprocessed'
            : controlRequest.operation === 'close' ? 'closed' : 'abandoned';
          unmet = [];
        }
      }
      const result = buildControlResult({ operation: controlRequest.operation,
        outcome: operationOutcome, eventHeadDigest: events.at(-1)?.event_digest ?? null,
        controlHeadDigest: journal.at(-1)?.event_digest ?? null,
        activeEpoch: (await readCommittedEpochStore(runDir).catch(() => null))?.pointer.plan_epoch ?? 1,
        unmet });
      if (operationOutcome === 'recorded') {
        const names = await readdir(path.join(runDir, 'findings')).catch(() => []);
        const recovered = await Promise.all(names.filter((entry) => /^[0-9a-f]{64}\.json$/u.test(entry))
          .map((entry) => readBoundedJson(path.join(runDir, 'findings', entry), 'runtime finding').catch(() => null)));
        const candidate = recovered.find((entry) => validateRuntimeFindingRecord(entry)
          && entry.source_checkpoint_digest === controlRequest.payload.checkpoint_digest);
        if (candidate !== undefined) {
          result.finding_digest = candidate.finding_digest;
          const body = { ...result }; delete body.result_digest;
          result.result_digest = digestArtifact(body);
        }
      }
      const response = buildControlResponse(controlRequest, outcome, result,
        journal.at(-1)?.event_digest ?? null);
      if (sessionRecoveryResponse !== null) {
        if (outcome !== 'completed') return response;
        return sessionRecoveryResponse.outcome === 'completed' ? sessionRecoveryResponse
          : requestStore.recoverCompletedRequest(controlRequest, response);
      }
      return known?.state === 'in_progress'
        ? requestStore.completeRequest(controlRequest, response)
        : response;
    }
    if (known?.state === 'in_progress') {
      const events = await readBoundedJson(path.join(runDir, 'events.json'), 'run events').catch(() => []);
      const journal = await eventStore.readEvents();
      const result = buildControlResult({ operation: controlRequest.operation, outcome: 'unknown',
        eventHeadDigest: events.at(-1)?.event_digest ?? null,
        controlHeadDigest: journal.at(-1)?.event_digest ?? null, activeEpoch: 1,
        unmet: ['RUN_OUTCOME_UNKNOWN', '同一request_idの処理結果はまだ確定していない'] });
      return buildControlResponse(controlRequest, 'unknown', result,
        journal.at(-1)?.event_digest ?? null);
    }
    let lock;
    try {
      lock = await acquireRuntimeLifecycleLock({ runDir,
        sessionNonceDigest: digestArtifact(sessionNonce), operation: controlRequest.operation,
        requestId: controlRequest.request_id, timeoutMs: 0 });
    } catch (error) {
      const code = error?.code ?? 'RUN_BUSY';
      const events = await readBoundedJson(path.join(runDir, 'events.json'), 'run events').catch(() => []);
      const journal = await eventStore.readEvents().catch(() => []);
      const result = buildControlResult({ operation: controlRequest.operation, outcome: 'rejected',
        eventHeadDigest: events.at(-1)?.event_digest ?? null,
        controlHeadDigest: journal.at(-1)?.event_digest ?? null, activeEpoch: 1,
        unmet: [code, String(error?.message ?? error)] });
      return buildControlResponse(controlRequest, 'rejected', result,
        journal.at(-1)?.event_digest ?? null);
    }
    try {
      const begun = await requestStore.beginRequest(controlRequest);
      if (begun.disposition === 'completed') return begun.response;
      if (begun.disposition === 'in_progress') {
        throw new ManagedRuntimeError('RUN_OUTCOME_UNKNOWN', '同一request_idが処理中');
      }
      const response = await executeControl(controlRequest);
      return requestStore.completeRequest(controlRequest, response);
    } finally {
      await lock.release();
    }
  };
  server = await serveRuntimeControlSocket({ socketPath, handler });
  registerDaemonCleanup(async (signal) => {
    // 監視fdを残さない。取り残すとtest fixtureの後片付けが重くなる。
    sentinel?.close();
    sentinel = null;
    // **これは事故処理であって、正しい閉じ方ではない。** 正規の終了はabandon（破棄の決定）か
    // hold後の再開であり、そのどちらも通らずdaemonが落ちる時だけここへ来る。停止した
    // workerは自分では終われないので、記録から辿って道連れにする。
    await readBoundedJson(path.join(runDir, 'events.json'), 'run events')
      .then((events) => reapRunWorkerProcesses({ events })).catch(() => null);
    if (activationCommitted && activation !== null) {
      await appendControl({ run_id: request.request_id, kind: 'supervisor_stopped',
        session_nonce_digest: digestArtifact(sessionNonce), payload: { signal } });
    }
    await activation?.disposeController?.();
    await Promise.all(additionalActivations.map((entry) => entry.disposeController?.()));
    if (server?.listening) await new Promise((resolve) => server.close(resolve));
    await rm(socketPath, { force: true });
    const active = await resolveActiveRuntimePaths({ runDir }).catch(() => null);
    if (active !== null) await rm(active.sessionPath, { force: true });
    await rm(path.join(supervisorDir, 'session'), { force: true });
  });
  onReady(socketPath);
  await new Promise((resolve) => server.once('close', resolve));
}

