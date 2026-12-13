// run start/pull/seam/observe/status/list/resume/landing/close/abandon and event verify subcommands (split from runtime-cli.mjs, Issue #350)
import { digestArtifact } from './artifact-contracts.mjs';
import { initializeRunEvents, closeRunAbandoningRemaining, buildNextRunEvent } from './runtime-engine.mjs';
import { mkdir, mkdtemp, lstat, rm, rename, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { startPullRun, observePullRun, statusPullRun, listPullRunEntry, landingPullRun, closePullRun } from './runtime-pull-intake.mjs';
import { readCommittedEpochStore, isManagedRunFrozen } from './runtime-multi-epoch-store.mjs';
import { validateRuntimeSeamRequest, readRuntimeFindingRecord, resolveRuntimeSeam, buildRuntimeSeamResolution } from './runtime-seam-resolve.mjs';
import { fileURLToPath } from 'node:url';
import { readRuntimeDriverState, RuntimeDriverStateError } from './runtime-driver-state.mjs';
import { observeManagedProcessStartIdentity, ManagedRuntimeError } from './runtime-managed-supervisor.mjs';
import { verifyRunEventChain } from './runtime-event-store.mjs';
import { projectRuntimeState, projectRuntimeStatusOverlays } from './runtime-projection.mjs';
import { computeReadyFrontier, recomputeReceiptDecisions } from './runtime-decision-verifier.mjs';
import { validRuntimeAbandonReason } from './runtime-contracts.mjs';
import { COMPILE_RESULT_SCHEMA, CliContractError, KNOWN_ADAPTERS, RUN_REF, RUN_STORE_ROOT, canonicalNow, inspectRunMode, readBoundedJson, requireIgnoredRunStore, requireSafeRunAncestors, resolveRepoBinding, resolveRepoRoot, runGit } from './runtime-cli-common.mjs';
import { compileFromRepo, loadRequest } from './runtime-cli-plan.mjs';
import { readRunStore, replaceEventsAtomically, runStorePath, withLifecycleLock, writeJsonFile } from './runtime-cli-store.mjs';
import { runManagedControl } from './runtime-cli-control.mjs';

export async function runStart({ requestPath, executorAdapter, cwd, stdout }) {
  // --executor省略時の暗黙fallbackは持たない（Decision 8）。未知adapterはtyped reject。
  if (!KNOWN_ADAPTERS.includes(executorAdapter)) {
    throw new CliContractError('UNKNOWN_ADAPTER', `未知のexecutor adapter: ${executorAdapter}`);
  }
  const request = await loadRequest(requestPath);
  if (!Array.isArray(request.executor_capability?.adapters)
    || !request.executor_capability.adapters.includes(executorAdapter)) {
    throw new CliContractError('UNKNOWN_ADAPTER', 'requestのexecutor_capabilityに含まれないadapter');
  }
  const repoRoot = await resolveRepoRoot(cwd);
  await requireSafeRunAncestors(repoRoot);
  await requireIgnoredRunStore(repoRoot);
  await resolveRepoBinding(repoRoot, request);
  const result = await compileFromRepo({
    request,
    cwd: repoRoot,
    planRef: `plan-${request.request_id}-e1`,
    planEpoch: 1,
    predecessorRefs: [],
  });
  if (result.outcome !== 'dispatchable') {
    throw new CliContractError(result.code, 'dispatchable planを発行できない', result.detail);
  }
  const compileArtifact = {
    schema: COMPILE_RESULT_SCHEMA,
    request_digest: request.request_digest,
    plan: result.plan,
    manifests: result.manifests,
    schedule: result.schedule,
    graph_digest: result.graph_digest,
  };
  compileArtifact.result_digest = digestArtifact(compileArtifact);
  const events = initializeRunEvents({
    runId: request.request_id,
    request,
    plan: result.plan,
    manifests: result.manifests,
    recordedAt: new Date().toISOString().replace(/\.\d+Z$/u, '.000Z'),
  });
  const runDir = runStorePath(repoRoot, request.request_id);
  await mkdir(path.dirname(runDir), { recursive: true });
  const temporaryDir = await mkdtemp(path.join(path.dirname(runDir), `.${request.request_id}.tmp-`));
  try {
    await lstat(runDir);
    await rm(temporaryDir, { recursive: true, force: true });
    throw new CliContractError('RUN_EXISTS', 'run storeが既に存在する');
  } catch (error) {
    if (error instanceof CliContractError) throw error;
    if (error?.code !== 'ENOENT') throw error;
  }
  const meta = {
    schema: 'lattice.run_meta.v1',
    run_id: request.request_id,
    executor_adapter: executorAdapter,
    plan_digest: result.plan.plan_digest,
  };
  try {
    await writeJsonFile(path.join(temporaryDir, 'request.json'), request);
    await writeJsonFile(path.join(temporaryDir, 'plan-compile-result.json'), compileArtifact);
    await writeJsonFile(path.join(temporaryDir, 'events.json'), events);
    await writeJsonFile(path.join(temporaryDir, 'run-meta.json'), meta);
    await rename(temporaryDir, runDir);
  } catch (error) {
    await rm(temporaryDir, { recursive: true, force: true });
    if (error?.code === 'EEXIST' || error?.code === 'ENOTEMPTY') {
      throw new CliContractError('RUN_EXISTS', 'run storeが既に存在する');
    }
    throw error;
  }
  const output = {
    schema: 'lattice.run_start_result.v1',
    run_id: request.request_id,
    run_dir: path.relative(repoRoot, runDir),
    executor_adapter: executorAdapter,
    plan_digest: result.plan.plan_digest,
    events_digest: digestArtifact(events.map(({ event_digest: digest }) => digest)),
  };
  output.result_digest = digestArtifact(output);
  stdout.write(`${JSON.stringify(output)}\n`);
  return 0;
}

export async function runPullStart({ runId, planKey, equipment, cwd, stdout }) {
  const repoRoot = await resolveRepoRoot(cwd);
  await requireSafeRunAncestors(repoRoot);
  await requireIgnoredRunStore(repoRoot);
  const runDir = runStorePath(repoRoot, runId);
  await mkdir(path.dirname(runDir), { recursive: true });
  const output = await startPullRun({ repoRoot, runDir, runId, planKey, equipment });
  output.run_dir = path.relative(repoRoot, runDir);
  output.result_digest = digestArtifact(output);
  stdout.write(`${JSON.stringify(output)}\n`);
  return 0;
}

/**
 * 記録済み競合findingを、実際の変換で解消する（請求項8・ADR 0137〜0141）。
 *
 * 事前宣言されたtreatmentが無い競合は、これが無い間ずっと意図的直列へ退化していた。
 * 隔離worktreeで変換し、五条件（ADR 0138）を通り、確定できた時だけseam splitを返す。
 *
 * branchは動かさない。返す`successor_base_sha`へ進めるかどうかは操作するAIが決める——
 * 静的側の`land`と同じ責務分担であり、Latticeは変換・検証・記録と、後継baseの検査を持つ。
 */
export async function runSeamResolve({ runDir, repoRoot, findingDigest, requestPath, stdout }) {
  const committed = await readCommittedEpochStore(runDir);
  if (committed === null) {
    throw new CliContractError('RUN_NOT_MANAGED', 'runがmanaged storeへactivateされていない');
  }
  const declaration = await readBoundedJson(requestPath, 'runtime seam request');
  if (!validateRuntimeSeamRequest(declaration)) {
    throw new CliContractError('INVALID_SEAM_REQUEST', 'lattice.runtime_seam_request.v1として不正');
  }
  if (declaration.run_id !== committed.meta.run_id) {
    throw new CliContractError('INVALID_SEAM_REQUEST', '宣言のrun_idがrun storeと一致しない');
  }
  if (declaration.finding_digest !== findingDigest) {
    throw new CliContractError('INVALID_SEAM_REQUEST', '宣言のfinding_digestが--findingと一致しない');
  }
  const found = await readRuntimeFindingRecord({
    runDir, findingDigest, planEpoch: committed.pointer.plan_epoch,
  });
  if (found.record === null) throw new CliContractError('STALE_FINDING', found.reason);

  const resolved = await resolveRuntimeSeam({
    repoRoot,
    runDir,
    findingRecord: found.record,
    bundle: committed.bundle,
    declaration,
    latticeBin: fileURLToPath(new URL('../bin/lattice.mjs', import.meta.url)),
    compiledAt: canonicalNow(),
  });
  const resolution = buildRuntimeSeamResolution({
    runId: committed.meta.run_id, findingDigest, resolved,
  });
  stdout.write(`${JSON.stringify(resolution)}\n`);
  return resolution.lane === 'seam_transform' ? 0 : 1;
}

/**
 * 切断コストの内訳を、記録済みfindingについて投影する（read-only、docs/plan_seam-cost.md）。
 *
 * `seam resolve`が隔離worktreeで実変換まで行うのに対し、これは**変換を試す前の安い観測**である。
 * 「何を共有しているから単純に切れないのか」を数えられる事実として返し、試すかどうかの判断は
 * 操作するAIに残す。閾値も可否判定も返さない。投影であって記録ではないので、runへ何も書かない。
 *
 * symbolの帰属（concern_symbols）は入力で受ける。実行時のwitnessはpath単位の宣言しか持たず、
 * 係争fileの中で誰がどのsymbolを触るかはAIだけが知っている——ここで推定しない。
 */
export async function runSeamProfile({ runDir, repoRoot, findingDigest, inputPath, stdout }) {
  const committed = await readCommittedEpochStore(runDir);
  if (committed === null) {
    throw new CliContractError('RUN_NOT_MANAGED', 'runがmanaged storeへactivateされていない');
  }
  const found = await readRuntimeFindingRecord({
    runDir, findingDigest, planEpoch: committed.pointer.plan_epoch,
  });
  if (found.record === null) throw new CliContractError('STALE_FINDING', found.reason);
  const finding = found.record.finding;
  if (typeof finding.path !== 'string') {
    throw new CliContractError('SEAM_PROFILE_UNAVAILABLE',
      'path findingではない競合に切断コストの内訳は立たない');
  }

  const declaration = await readBoundedJson(inputPath, 'seam profile input');
  const identifier = /^[0-9A-Za-z](?:[0-9A-Za-z._-]{0,127})$/u;
  const symbols = declaration?.concern_symbols;
  const todoIds = [...finding.todo_ids].sort();
  const declaredIds = symbols === null || typeof symbols !== 'object' || Array.isArray(symbols)
    ? null : Object.keys(symbols).sort();
  if (declaredIds === null
    || declaredIds.join('\0') !== todoIds.join('\0')
    || declaredIds.some((todoId) => !Array.isArray(symbols[todoId])
      || symbols[todoId].length === 0
      || !symbols[todoId].every((name) => identifier.test(name)))) {
    throw new CliContractError('SEAM_PROFILE_UNAVAILABLE',
      'concern_symbolsがfindingのtodo集合と一致しない。'
      + `{"concern_symbols": {${todoIds.map((id) => `"${id}": ["<symbol>"]`).join(', ')}}}の形で渡す`);
  }

  let sourceText;
  try {
    sourceText = await readFile(path.join(repoRoot, finding.path), 'utf8');
  } catch {
    throw new CliContractError('SEAM_PROFILE_UNAVAILABLE', `係争fileを読めない: ${finding.path}`);
  }
  const { computeSeamCostProfile } = await import('./seam-cost.mjs');
  const { profile, reasons } = await computeSeamCostProfile({
    repoRoot, sourcePath: finding.path, sourceText, ownedSymbolsByTask: symbols,
  });
  if (profile === null) {
    throw new CliContractError('SEAM_PROFILE_UNAVAILABLE', reasons.join(',') || 'profile_unavailable');
  }
  stdout.write(`${JSON.stringify(profile)}\n`);
  return 0;
}

const stoppedDriverProjection = () => ({ driver_state: 'stopped', waiting_on: null });

async function runtimeDriverProjection(runDir) {
  const state = await readRuntimeDriverState({ runDir });
  if (state === null || state.driver_state === 'stopped') return stoppedDriverProjection();
  const descriptorPath = path.join(runDir, ...state.supervisor_descriptor_ref.split('/'));
  let descriptor;
  try {
    descriptor = await readBoundedJson(descriptorPath, 'runtime supervisor descriptor');
  } catch (error) {
    if (error instanceof CliContractError && error.code === 'INPUT_UNREADABLE') {
      return stoppedDriverProjection();
    }
    throw error;
  }
  if (descriptor?.descriptor_digest !== state.supervisor_descriptor_digest
    || descriptor?.process_start_identity?.identity_digest
      !== state.supervisor_process_start_identity_digest) {
    throw new RuntimeDriverStateError('INVALID_RUN_STORE', 'driver stateがsupervisor descriptorへbindしない');
  }
  let observedIdentity;
  try {
    observedIdentity = await observeManagedProcessStartIdentity(descriptor.pid);
  } catch (error) {
    if (error instanceof ManagedRuntimeError && error.code === 'ADAPTER_CONTROLLER_UNAVAILABLE') {
      return stoppedDriverProjection();
    }
    throw error;
  }
  if (observedIdentity.identity_digest !== state.supervisor_process_start_identity_digest) {
    return stoppedDriverProjection();
  }
  return { driver_state: 'driving', waiting_on: structuredClone(state.waiting_on) };
}

async function withRuntimeDriverProjection(output, runDir) {
  const projected = { ...output, ...await runtimeDriverProjection(runDir) };
  delete projected.result_digest;
  projected.result_digest = digestArtifact(projected);
  return projected;
}

export async function runObserve({ runDir, stdout }) {
  if ((await inspectRunMode(runDir)).mode === 'pull') {
    const output = await withRuntimeDriverProjection(await observePullRun(runDir), runDir);
    stdout.write(`${JSON.stringify(output)}\n`);
    return 0;
  }
  const { events } = await readRunStore(runDir);
  const chain = verifyRunEventChain({ events });
  if (!chain.valid) {
    throw new CliContractError('EVENT_CHAIN_INVALID', 'event chainが不正', { failed_conditions: chain.failed_conditions });
  }
  const state = projectRuntimeState({ events });
  const output = {
    schema: 'lattice.run_observation.v1',
    running: state.running,
    accepted: state.accepted,
    terminal: state.terminal,
    hold_count: state.holds.length,
    conflict_count: state.conflicts.length,
    freeze_active: state.freeze !== null,
    closed: state.closed,
    event_count: events.length,
    events_digest: digestArtifact(events.map(({ event_digest: digest }) => digest)),
    ...await runtimeDriverProjection(runDir),
  };
  output.result_digest = digestArtifact(output);
  stdout.write(`${JSON.stringify(output)}\n`);
  return 0;
}

export async function runStatus({ runDir, stdout }) {
  if ((await inspectRunMode(runDir)).mode === 'pull') {
    const output = await withRuntimeDriverProjection(await statusPullRun(runDir), runDir);
    stdout.write(`${JSON.stringify(output)}\n`);
    return 0;
  }
  const { events, meta, compileArtifact, managed } = await readRunStore(runDir);
  const chain = verifyRunEventChain({ events });
  if (!chain.valid) {
    throw new CliContractError('EVENT_CHAIN_INVALID', 'event chainが不正', { failed_conditions: chain.failed_conditions });
  }
  const state = projectRuntimeState({ events });
  const computedFrontier = computeReadyFrontier({ plan: compileArtifact.plan, events });
  const managedFrozen = managed === null ? false : await isManagedRunFrozen(runDir, events);
  const frontier = managedFrozen ? { dispatchable: [] } : computedFrontier;
  const output = {
    schema: 'lattice.run_status.v1',
    run_id: meta.run_id,
    executor_adapter: meta.executor_adapter,
    plan_digest: compileArtifact.plan.plan_digest,
    running: state.running,
    accepted: state.accepted,
    dispatchable: frontier.dispatchable,
    freeze_active: state.freeze !== null,
    closed: state.closed,
    event_count: events.length,
    ...await runtimeDriverProjection(runDir),
  };
  if (managed !== null) {
    output.schema = 'lattice.managed_run_status.v1';
    const runtimeProjection = {
      // v2は`treatment_advice`の追加。既定modeが直列化でも変換を試せる場合があることを、
      // 運転側が見える形にした（ct-003）。
      schema: 'lattice.runtime_status_projection.v2',
      ...projectRuntimeStatusOverlays({ events }),
      runtime_frozen: managedFrozen,
    };
    runtimeProjection.projection_digest = digestArtifact(runtimeProjection);
    output.runtime_projection = runtimeProjection;
  }
  output.result_digest = digestArtifact(output);
  stdout.write(`${JSON.stringify(output)}\n`);
  return 0;
}

export async function runList({ cwd, stdout }) {
  const repoRoot = await resolveRepoRoot(cwd);
  await requireSafeRunAncestors(repoRoot);
  const root = path.join(repoRoot, ...RUN_STORE_ROOT);
  let entries;
  try {
    const rootState = await lstat(root);
    if (rootState.isSymbolicLink() || !rootState.isDirectory()) {
      throw new CliContractError('INVALID_RUN_STORE', '.lattice/runsが安全なdirectoryではない');
    }
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT') entries = [];
    else throw error;
  }
  const activeRuns = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || !RUN_REF.test(`.lattice/runs/${entry.name}`)) {
      throw new CliContractError('INVALID_RUN_STORE', `不正なrun store entry: ${entry.name}`);
    }
    const runDir = path.join(root, entry.name);
    const mode = await inspectRunMode(runDir);
    if (mode.mode === 'pull') {
      const pull = await listPullRunEntry(runDir);
      if (!pull.closed) activeRuns.push({
        ...pull.entry, run_ref: `.lattice/runs/${entry.name}`,
      });
      continue;
    }
    const { events, meta, request } = await readRunStore(runDir);
    requireValidEventChain(events);
    if (!projectRuntimeState({ events }).closed) {
      activeRuns.push({
        run_id: meta.run_id,
        run_ref: `.lattice/runs/${entry.name}`,
        base_sha: request.repo.base_sha,
        executor_adapter: meta.executor_adapter,
      });
    }
  }
  const output = { schema: 'lattice.run_list.v1', active_runs: activeRuns };
  output.result_digest = digestArtifact(output);
  stdout.write(`${JSON.stringify(output)}\n`);
  return 0;
}

function requireValidEventChain(events) {
  const chain = verifyRunEventChain({ events });
  if (!chain.valid) {
    throw new CliContractError('EVENT_CHAIN_INVALID', 'event chainが不正', { failed_conditions: chain.failed_conditions });
  }
}

export async function runResume({ runDir, repoRoot, stdout }) {
  const { events, meta, compileArtifact, request, managed } = await readRunStore(runDir);
  requireValidEventChain(events);
  const state = projectRuntimeState({ events });
  if (state.closed) {
    throw new CliContractError('RUN_CLOSED', 'closed runはresumeできない');
  }
  await resolveRepoBinding(repoRoot, request);
  // managed write gateの完全検証とdispatch・長寿命workerの観測継続はsupervisorだけが
  // 所有する。read-only resumeがCLIからleaseを再認可しないよう、managed runでは
  // 常に空frontierを返し、生きたsupervisorが更新するstoreの現在地だけを返す。
  const managedFrozen = managed === null ? false : await isManagedRunFrozen(runDir, events);
  const frontier = managedFrozen
    ? { dispatchable: [] }
    : computeReadyFrontier({ plan: compileArtifact.plan, events });
  const output = {
    schema: 'lattice.run_resume_result.v1',
    outcome: 'resumable',
    run_id: meta.run_id,
    executor_adapter: meta.executor_adapter,
    dispatchable: frontier.dispatchable,
    running: state.running,
    accepted: state.accepted,
    event_count: events.length,
  };
  output.result_digest = digestArtifact(output);
  stdout.write(`${JSON.stringify(output)}\n`);
  return 0;
}

/**
 * accepted receiptが束縛したworktree HEADの、remote既定branchへの着地状態を投影する。
 *
 * receipt本体はhead_shaを持たない。裁定時にexact bindされたcheckpoint_digestから、
 * 同じTODOのcheckpoint_observed.diff.head_shaへ辿る。git refsとrun storeを読むだけで、
 * branchもevent列も動かさない。未着地・upstream無しは判断結果であり失敗ではない。
 */
async function buildRunLandingReport({ runDir, repoRoot, events: providedEvents = null,
  runId: providedRunId = null }) {
  let events = providedEvents;
  let runId = providedRunId;
  if (events === null || runId === null) {
    const stored = await readRunStore(runDir);
    events = stored.events;
    runId = stored.meta.run_id;
  }
  requireValidEventChain(events);
  const state = projectRuntimeState({ events });

  const push = await runGit(['rev-parse', '--symbolic-full-name', '@{push}'], repoRoot);
  let pushState = 'no_upstream';
  let pushRef = null;
  let unpushedCommits = null;
  let remoteName = null;
  if (push.code === 0 && push.stdout.trim().length > 0) {
    pushRef = push.stdout.trim();
    const remoteMatch = /^refs\/remotes\/([^/]+)\/.+$/u.exec(pushRef);
    remoteName = remoteMatch?.[1] ?? null;
    const count = await runGit(['rev-list', '--count', `${pushRef}..HEAD`], repoRoot);
    if (count.code !== 0 || !/^\d+$/u.test(count.stdout.trim())) {
      throw new CliContractError('LANDING_GIT_UNRESOLVED',
        `push差分を読めない: ${count.stderr.trim() || count.stdout.trim()}`);
    }
    pushState = 'tracked';
    unpushedCommits = Number(count.stdout.trim());
  }

  if (remoteName === null) {
    const remotes = await runGit(['remote'], repoRoot);
    if (remotes.code !== 0) {
      throw new CliContractError('LANDING_GIT_UNRESOLVED',
        `remote一覧を読めない: ${remotes.stderr.trim()}`);
    }
    const names = remotes.stdout.split('\n').map((name) => name.trim()).filter(Boolean);
    if (names.length === 1) [remoteName] = names;
  }
  let defaultBranchState = 'unresolved';
  let defaultBranchRef = null;
  if (remoteName !== null) {
    const symbolic = await runGit(
      ['symbolic-ref', '--quiet', `refs/remotes/${remoteName}/HEAD`], repoRoot,
    );
    const candidate = symbolic.stdout.trim();
    if (symbolic.code === 0
      && candidate.startsWith(`refs/remotes/${remoteName}/`)
      && candidate !== `refs/remotes/${remoteName}/HEAD`) {
      defaultBranchState = 'resolved';
      defaultBranchRef = candidate;
    }
  }

  const acceptedReceipts = [];
  const accepted = state.receipts
    .filter((receipt) => receipt.accepted_sequence !== null)
    .sort((left, right) => left.todo_id.localeCompare(right.todo_id)
      || left.receipt_id.localeCompare(right.receipt_id));
  for (const receipt of accepted) {
    const checkpointDigest = receipt.payload?.checkpoint_digest;
    const checkpoint = state.checkpoints.findLast((entry) => (
      entry.todo_id === receipt.todo_id
      && entry.sequence < receipt.accepted_sequence
      && entry.payload?.checkpoint_digest === checkpointDigest
    ));
    const candidateHead = checkpoint?.payload?.diff?.head_sha;
    const headSha = typeof candidateHead === 'string' && /^[0-9a-f]{40}$/u.test(candidateHead)
      ? candidateHead : null;
    let landingState = 'head_unavailable';
    let landed = false;
    if (headSha !== null && defaultBranchRef === null) {
      landingState = 'default_branch_unresolved';
    } else if (headSha !== null) {
      const ancestry = await runGit(
        ['merge-base', '--is-ancestor', headSha, defaultBranchRef], repoRoot,
      );
      if (ancestry.code === 0) {
        landingState = 'landed';
        landed = true;
      } else if (ancestry.code === 1) {
        landingState = 'not_landed';
      } else {
        throw new CliContractError('LANDING_GIT_UNRESOLVED',
          `receipt HEADの祖先性を読めない: ${ancestry.stderr.trim()}`);
      }
    }
    acceptedReceipts.push({
      todo_id: receipt.todo_id,
      receipt_id: receipt.receipt_id,
      head_sha: headSha,
      landing_state: landingState,
      landed,
    });
  }

  const output = {
    schema: 'lattice.run_landing_report.v1',
    run_id: runId,
    landed: acceptedReceipts.length > 0 && acceptedReceipts.every((receipt) => receipt.landed),
    accepted_receipts: acceptedReceipts,
    repository: {
      default_branch_state: defaultBranchState,
      default_branch_ref: defaultBranchRef,
      push_state: pushState,
      push_ref: pushRef,
      unpushed_commits: unpushedCommits,
    },
  };
  output.result_digest = digestArtifact(output);
  return output;
}

export async function runLanding({ runDir, repoRoot, stdout }) {
  const output = (await inspectRunMode(runDir)).mode === 'pull'
    ? await landingPullRun({ runDir, repoRoot })
    : await buildRunLandingReport({ runDir, repoRoot });
  stdout.write(`${JSON.stringify(output)}\n`);
  return 0;
}

export async function runClose({ runDir, repoRoot, stdout, requestId = null }) {
  if ((await inspectRunMode(runDir)).mode === 'pull') {
    const output = await closePullRun({ runDir, repoRoot });
    stdout.write(`${JSON.stringify(output)}\n`);
    return 0;
  }
  return withLifecycleLock(runDir, async () => {
    const { events, meta, compileArtifact, request, managed } = await readRunStore(runDir);
    requireValidEventChain(events);
    const initialState = projectRuntimeState({ events });
    let next = events;
    let alreadyClosed = initialState.closed;
    const existingClose = events.findLast((event) => event.kind === 'run_closed');
    if (alreadyClosed && existingClose?.payload?.outcome === 'abandoned') {
      throw new CliContractError('RUN_ABANDONED', 'abandoned runは正常closeへ変更できない');
    }
    let abandonedTodoIds = [];
    if (!alreadyClosed) {
      const closed = closeRunAbandoningRemaining({
        runId: meta.run_id,
        plan: compileArtifact.plan,
        events,
        recordedAt: canonicalNow(),
      });
      abandonedTodoIds = closed.abandoned_todo_ids;
      if (managed !== null) {
        await runManagedControl({ runDir, runRef: path.relative(repoRoot, runDir),
          operation: 'close', artifactDigest: null, stdout, shutdownReason: 'normal-close',
          emit: false, requestId });
        next = (await readRunStore(runDir)).events;
      } else {
        next = closed.events;
        await replaceEventsAtomically(runDir, next);
      }
    }
    const output = {
      schema: 'lattice.run_close_result.v1',
      outcome: 'closed',
      run_id: meta.run_id,
      already_closed: alreadyClosed,
      ...(abandonedTodoIds.length > 0 ? { abandoned_todo_ids: abandonedTodoIds } : {}),
      event_count: next.length,
      events_digest: digestArtifact(next.map(({ event_digest: digest }) => digest)),
      landing: await buildRunLandingReport({
        runDir, repoRoot, events: next, runId: meta.run_id,
      }),
    };
    output.result_digest = digestArtifact(output);
    stdout.write(`${JSON.stringify(output)}\n`);
    return 0;
  });
}

export async function runAbandon({ runDir, runRef, reason, stdout, requestId = null }) {
  if (!validRuntimeAbandonReason(reason)) {
    throw new CliContractError(
      'INVALID_ABANDON_REASON',
      'reasonは前後空白・制御文字を含まない1〜256文字の説明でなければならない',
    );
  }
  return withLifecycleLock(runDir, async () => {
    const current = await readRunStore(runDir);
    const { events, meta, compileArtifact } = current;
    requireValidEventChain(events);
    const state = projectRuntimeState({ events });
    if (state.closed) {
      const existing = events.findLast((event) => event.kind === 'run_closed');
      if (current.managed !== null && existing?.payload?.outcome === 'abandoned'
        && existing.payload.reason === reason) {
        const output = { schema: 'lattice.run_abandon_result.v1', outcome: 'abandoned', reason,
          run_id: meta.run_id, event_count: events.length,
          events_digest: digestArtifact(events.map(({ event_digest: value }) => value)) };
        output.result_digest = digestArtifact(output); stdout.write(`${JSON.stringify(output)}\n`); return 0;
      }
      throw new CliContractError('RUN_CLOSED', 'closed runはabandonできない');
    }
    let next = [...events];
    if (current.managed !== null) {
      await runManagedControl({ runDir, runRef, operation: 'abandon', artifactDigest: null,
        shutdownReason: reason, stdout, emit: false, requestId });
      next = (await readRunStore(runDir)).events;
    } else next.push(buildNextRunEvent({
      events: next,
      runId: meta.run_id,
      kind: 'run_closed',
      planEpoch: compileArtifact.plan.plan_epoch,
      subject: { kind: 'runtime_plan', ref: compileArtifact.plan.plan_ref },
      payload: { outcome: 'abandoned', reason, accepted: state.accepted },
      recordedAt: canonicalNow(),
    }));
    if (current.managed === null) await replaceEventsAtomically(runDir, next);
    const output = {
      schema: 'lattice.run_abandon_result.v1',
      outcome: 'abandoned',
      reason,
      run_id: meta.run_id,
      event_count: next.length,
      events_digest: digestArtifact(next.map(({ event_digest: digest }) => digest)),
    };
    output.result_digest = digestArtifact(output);
    stdout.write(`${JSON.stringify(output)}\n`);
    return 0;
  });
}

export async function eventVerify({ runDir, stdout }) {
  const { events, compileArtifact } = await readRunStore(runDir);
  const chain = verifyRunEventChain({ events });
  const checks = [...chain.checks.map(({ id, passed }) => ({ id: `chain:${id}`, passed }))];
  // dispatch replay（保存planのepochのdecisionのみ。多epoch runは各epoch planを要する）。
  events.forEach((event, index) => {
    if (event.kind !== 'dispatch_decided') return;
    if (event.plan_epoch !== compileArtifact.plan.plan_epoch) return;
    const recomputed = computeReadyFrontier({
      plan: compileArtifact.plan,
      events: events.slice(0, index),
    });
    checks.push({
      id: `dispatch_replay:seq${event.sequence}`,
      passed: JSON.stringify(event.payload.dispatchable) === JSON.stringify(recomputed.dispatchable),
    });
  });
  const receiptCheck = recomputeReceiptDecisions({ plan: compileArtifact.plan, events });
  const acceptedFromEvents = projectRuntimeState({ events }).accepted;
  checks.push({
    id: 'receipt_replay',
    passed: receiptCheck.decisions
      .filter(({ decision }) => decision === 'accepted')
      .every(({ todo_id: todoId }) => acceptedFromEvents.includes(todoId)),
  });
  const failed = checks.filter(({ passed }) => !passed).map(({ id }) => id);
  const output = {
    schema: 'lattice.event_verification.v1',
    valid: failed.length === 0,
    checks_total: checks.length,
    failed_conditions: failed,
    events_digest: digestArtifact(events.map(({ event_digest: digest }) => digest)),
  };
  output.result_digest = digestArtifact(output);
  stdout.write(`${JSON.stringify(output)}\n`);
  if (failed.length > 0) {
    // ADR 0052 Decision 1: failed_conditionsはstdoutのevent_verification.v1が既に持つ＝detailで二重化しない。
    throw new CliContractError('EVENT_VERIFICATION_FAILED', 'event検証が失敗');
  }
  return 0;
}

