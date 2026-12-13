import path from 'node:path';
import { intakePullTask, acceptPullTask, releasePullTask, detachPullWorker, attachPullWorker, interventionPullTask, PullRunError } from './runtime-pull-intake.mjs';
import { readCommittedEpochStore, RuntimeEpochStoreError } from './runtime-multi-epoch-store.mjs';
import { digestArtifact } from './artifact-contracts.mjs';
import { AdapterRegistryError } from './runtime-adapter-registry.mjs';
import { ManagedRuntimeError } from './runtime-managed-supervisor.mjs';
import { TodoStoreError } from './todo-store.mjs';
import { RuntimeDriverStateError } from './runtime-driver-state.mjs';
import { RuntimeLifecycleLockError } from './runtime-lifecycle-lock.mjs';
import { CliContractError, inspectRunMode, readBoundedJson, requireLegacyRunMode, resolveRunStore, typedFailure, usageFailure } from './runtime-cli-common.mjs';
import { planCompile, planVerify, runAdapterList, runAdapterRegister, runAdapterRegisterSchema, runRequestSchema, runRequestSynthesize } from './runtime-cli-plan.mjs';
import { eventVerify, runAbandon, runClose, runLanding, runList, runObserve, runPullStart, runResume, runSeamProfile, runSeamResolve, runStart, runStatus } from './runtime-cli-run.mjs';
import { runActivate, runManagedControl } from './runtime-cli-control.mjs';

export { runManagedSupervisorDaemon } from './runtime-cli-daemon.mjs';
export { reconstructHoldResultFromJournal } from './runtime-cli-control.mjs';

/**
 * `--version`以外の全argvを受け、exit codeを返す（`doctor --json`はADR 0052で退役済み）。
 * exact argument contract: 位置・順序・件数の完全一致だけを受理する。
 */
export async function runRuntimeCli({ argv, cwd, stdout, stderr }) {
  if (!Array.isArray(argv) || typeof cwd !== 'string'
    || typeof stdout?.write !== 'function' || typeof stderr?.write !== 'function') {
    throw new TypeError('runRuntimeCli optionsが不正');
  }
  let requestIdOverride = null;
  if (argv.length >= 2 && argv.at(-2) === '--request-id') {
    if (!/^[0-9A-Za-z](?:[0-9A-Za-z._-]{0,127})$/u.test(argv.at(-1) ?? '')) {
      return typedFailure(stderr, 'INVALID_REQUEST_ID', 'request-idは128文字以下の識別子でなければならない');
    }
    requestIdOverride = argv.at(-1);
    argv = argv.slice(0, -2);
    if (argv[0] !== 'run' || !['activate', 'close', 'abandon', 'conflict', 'hold', 'recompile', 'reprocess'].includes(argv[1])
      && !(argv[0] === 'run' && argv[1] === 'finding' && argv[2] === 'record')) {
      return typedFailure(stderr, 'INVALID_REQUEST_ID', '--request-idはrun mutationだけで指定できる');
    }
  }
  let action = null;
  if (argv.length === 4
    && argv[0] === 'plan' && argv[1] === 'compile'
    && argv[2] === '--schema' && argv[3] === '--json') {
    action = () => runRequestSchema({ stdout });
  } else if (argv.length === 5
    && argv[0] === 'run' && argv[1] === 'adapter' && argv[2] === 'register'
    && argv[3] === '--schema' && argv[4] === '--json') {
    action = () => runAdapterRegisterSchema({ stdout });
  } else if (argv.length === 9
    && argv[0] === 'run' && argv[1] === 'request' && argv[2] === 'synthesize'
    && argv[3] === '--witness' && typeof argv[4] === 'string' && argv[4].length > 0
    && argv[5] === '--base-sha' && typeof argv[6] === 'string' && argv[6].length > 0
    && argv[7] === '--id' && typeof argv[8] === 'string' && argv[8].length > 0) {
    action = () => runRequestSynthesize({
      cwd, witnessPath: argv[4], baseSha: argv[6], requestId: argv[8], stdout,
    });
  } else if (argv.length === 5
    && argv[0] === 'run' && argv[1] === 'adapter' && argv[2] === 'register'
    && argv[3] === '--input' && typeof argv[4] === 'string' && argv[4].length > 0) {
    action = () => runAdapterRegister({
      cwd,
      inputPath: path.resolve(cwd, argv[4]),
      stdout,
    });
  } else if (argv.length === 4
    && argv[0] === 'run' && argv[1] === 'adapter' && argv[2] === 'list'
    && argv[3] === '--json') {
    action = () => runAdapterList({ cwd, stdout });
  } else if (argv.length === 4
    && argv[0] === 'run' && argv[1] === 'start'
    && argv[2] === '--schema' && argv[3] === '--json') {
    action = () => runRequestSchema({ stdout });
  } else if (argv.length === 4
    && argv[0] === 'plan' && argv[1] === 'compile' && argv[2] === '--request'
    && typeof argv[3] === 'string' && argv[3].length > 0) {
    action = () => planCompile({ requestPath: path.resolve(cwd, argv[3]), cwd, stdout });
  } else if (argv.length === 6
    && argv[0] === 'plan' && argv[1] === 'verify'
    && argv[2] === '--request' && typeof argv[3] === 'string' && argv[3].length > 0
    && argv[4] === '--plan' && typeof argv[5] === 'string' && argv[5].length > 0) {
    action = () => planVerify({
      requestPath: path.resolve(cwd, argv[3]),
      planPath: path.resolve(cwd, argv[5]),
      cwd,
      stdout,
    });
  } else if (argv.length === 6
    && argv[0] === 'run' && argv[1] === 'start'
    && argv[2] === '--request' && typeof argv[3] === 'string' && argv[3].length > 0
    && argv[4] === '--executor' && typeof argv[5] === 'string' && argv[5].length > 0) {
    action = () => runStart({
      requestPath: path.resolve(cwd, argv[3]),
      executorAdapter: argv[5],
      cwd,
      stdout,
    });
  } else if (argv.length === 10
    && argv[0] === 'run' && argv[1] === 'start'
    && argv[2] === '--selection' && argv[3] === 'pull'
    && argv[4] === '--id' && typeof argv[5] === 'string' && argv[5].length > 0
    && argv[6] === '--plan' && typeof argv[7] === 'string' && argv[7].length > 0
    && argv[8] === '--equipment' && argv[9] === 'detached-worktree') {
    action = () => runPullStart({
      runId: argv[5], planKey: argv[7], equipment: argv[9], cwd, stdout,
    });
  } else if (argv.length === 6
    && argv[0] === 'run' && argv[1] === 'intake'
    && argv[2] === '--run' && typeof argv[3] === 'string' && argv[3].length > 0
    && argv[4] === '--task' && typeof argv[5] === 'string' && argv[5].length > 0) {
    action = async () => {
      const { repoRoot, runDir } = await resolveRunStore(cwd, argv[3]);
      const output = await intakePullTask({ repoRoot, runDir, taskId: argv[5] });
      stdout.write(`${JSON.stringify(output)}\n`); return 0;
    };
  } else if (argv.length === 7
    && argv[0] === 'run' && argv[1] === 'intake' && argv[2] === 'accept'
    && argv[3] === '--run' && typeof argv[4] === 'string' && argv[4].length > 0
    && argv[5] === '--task' && typeof argv[6] === 'string' && argv[6].length > 0) {
    action = async () => {
      const { repoRoot, runDir } = await resolveRunStore(cwd, argv[4]);
      const output = await acceptPullTask({ repoRoot, runDir, taskId: argv[6] });
      stdout.write(`${JSON.stringify(output)}\n`); return 0;
    };
  } else if (argv.length === 7
    && argv[0] === 'run' && argv[1] === 'intake' && argv[2] === 'release'
    && argv[3] === '--run' && typeof argv[4] === 'string' && argv[4].length > 0
    && argv[5] === '--task' && typeof argv[6] === 'string' && argv[6].length > 0) {
    action = async () => {
      const { runDir } = await resolveRunStore(cwd, argv[4]);
      const output = await releasePullTask({ runDir, taskId: argv[6] });
      stdout.write(`${JSON.stringify(output)}\n`); return 0;
    };
  } else if (argv.length === 7
    && argv[0] === 'run' && argv[1] === 'intake' && argv[2] === 'detach'
    && argv[3] === '--run' && typeof argv[4] === 'string' && argv[4].length > 0
    && argv[5] === '--task' && typeof argv[6] === 'string' && argv[6].length > 0) {
    action = async () => {
      const { runDir } = await resolveRunStore(cwd, argv[4]);
      const output = await detachPullWorker({ runDir, taskId: argv[6] });
      stdout.write(`${JSON.stringify(output)}\n`); return 0;
    };
  } else if (argv.length === 9
    && argv[0] === 'run' && argv[1] === 'intake' && argv[2] === 'attach'
    && argv[3] === '--run' && typeof argv[4] === 'string' && argv[4].length > 0
    && argv[5] === '--task' && typeof argv[6] === 'string' && argv[6].length > 0
    && argv[7] === '--input' && typeof argv[8] === 'string' && argv[8].length > 0) {
    action = async () => {
      const { runDir } = await resolveRunStore(cwd, argv[4]);
      const input = await readBoundedJson(path.resolve(cwd, argv[8]), 'pull worker attach input');
      const output = await attachPullWorker({ runDir, taskId: argv[6], input });
      stdout.write(`${JSON.stringify(output)}\n`); return 0;
    };
  } else if (argv.length === 7
    && argv[0] === 'run' && argv[1] === 'intake' && argv[2] === 'intervention'
    && argv[3] === '--run' && typeof argv[4] === 'string' && argv[4].length > 0
    && argv[5] === '--task' && typeof argv[6] === 'string' && argv[6].length > 0) {
    action = async () => {
      const { runDir } = await resolveRunStore(cwd, argv[4]);
      const output = await interventionPullTask(runDir, argv[6]);
      stdout.write(`${JSON.stringify(output)}\n`); return 0;
    };
  } else if (argv.length === 4
    && argv[0] === 'run' && argv[1] === 'activate'
    && argv[2] === '--run' && typeof argv[3] === 'string' && argv[3].length > 0) {
    action = async () => {
      if (process.platform === 'win32') {
        return typedFailure(
          stderr,
          'PLATFORM_UNSUPPORTED',
          'Lattice managed runtime v1 is POSIX-only; use WSL2 on Windows',
        );
      }
      const { repoRoot, runDir, runRef } = await resolveRunStore(cwd, argv[3]);
      await requireLegacyRunMode(runDir, 'activate');
      return runActivate({ runDir, runRef, repoRoot, stdout, requestId: requestIdOverride });
    };
  } else if (argv.length === 4
    && argv[0] === 'run' && ['observe', 'status', 'resume', 'landing', 'close'].includes(argv[1])
    && argv[2] === '--run' && typeof argv[3] === 'string' && argv[3].length > 0) {
    action = async () => {
      const { repoRoot, runDir } = await resolveRunStore(cwd, argv[3]);
      if (argv[1] === 'observe') return runObserve({ runDir, stdout });
      if (argv[1] === 'status') return runStatus({ runDir, stdout });
      if (argv[1] === 'resume') {
        if ((await inspectRunMode(runDir)).mode === 'pull') {
          throw new PullRunError('RUN_MODE_MISMATCH', 'pull runはresumeでleaseを再認可しない');
        }
        return runResume({ runDir, repoRoot, stdout });
      }
      if (argv[1] === 'landing') return runLanding({ runDir, repoRoot, stdout });
      return runClose({ runDir, repoRoot, stdout, requestId: requestIdOverride });
    };
  } else if (argv.length === 6
    && argv[0] === 'run' && argv[1] === 'abandon'
    && argv[2] === '--run' && typeof argv[3] === 'string' && argv[3].length > 0
    && argv[4] === '--reason' && typeof argv[5] === 'string') {
    action = async () => {
      const { runDir } = await resolveRunStore(cwd, argv[3]);
      await requireLegacyRunMode(runDir, 'abandon');
      return runAbandon({ runDir, runRef: argv[3], reason: argv[5], stdout,
        requestId: requestIdOverride });
    };
  } else if (argv.length === 6
    && argv[0] === 'run' && argv[1] === 'conflict'
    && argv[2] === '--run' && typeof argv[3] === 'string' && argv[3].length > 0
    && argv[4] === '--finding' && /^[0-9a-f]{64}$/u.test(argv[5])) {
    action = async () => {
      const { runDir, runRef } = await resolveRunStore(cwd, argv[3]);
      await requireLegacyRunMode(runDir, 'conflict');
      return runManagedControl({
        runDir, runRef, operation: 'conflict', artifactDigest: argv[5], stdout,
        requestId: requestIdOverride,
      });
    };
  } else if (argv.length === 9
    && argv[0] === 'run' && argv[1] === 'seam' && argv[2] === 'profile'
    && argv[3] === '--run' && typeof argv[4] === 'string' && argv[4].length > 0
    && argv[5] === '--finding' && /^[0-9a-f]{64}$/u.test(argv[6])
    && argv[7] === '--input' && typeof argv[8] === 'string' && argv[8].length > 0) {
    action = async () => {
      const { repoRoot, runDir } = await resolveRunStore(cwd, argv[4]);
      await requireLegacyRunMode(runDir, 'seam profile');
      return runSeamProfile({ runDir, repoRoot, findingDigest: argv[6],
        inputPath: path.resolve(cwd, argv[8]), stdout });
    };
  } else if (argv.length === 9
    && argv[0] === 'run' && argv[1] === 'seam' && argv[2] === 'resolve'
    && argv[3] === '--run' && typeof argv[4] === 'string' && argv[4].length > 0
    && argv[5] === '--finding' && /^[0-9a-f]{64}$/u.test(argv[6])
    && argv[7] === '--input' && typeof argv[8] === 'string' && argv[8].length > 0) {
    action = async () => {
      const { repoRoot, runDir } = await resolveRunStore(cwd, argv[4]);
      await requireLegacyRunMode(runDir, 'seam resolve');
      return runSeamResolve({ runDir, repoRoot, findingDigest: argv[6],
        requestPath: path.resolve(cwd, argv[8]), stdout });
    };
  } else if (argv.length === 8
    && argv[0] === 'run' && argv[1] === 'finding' && argv[2] === 'record'
    && argv[3] === '--run' && typeof argv[4] === 'string' && argv[4].length > 0
    && argv[5] === '--checkpoint' && /^[0-9a-f]{64}$/u.test(argv[6])
    && argv[7] === '--input') {
    // exact argvにはinput valueが必要なため、この8要素形は必ずusage拒否される。
    action = null;
  } else if (argv.length === 9
    && argv[0] === 'run' && argv[1] === 'finding' && argv[2] === 'record'
    && argv[3] === '--run' && typeof argv[4] === 'string' && argv[4].length > 0
    && argv[5] === '--checkpoint' && /^[0-9a-f]{64}$/u.test(argv[6])
    && argv[7] === '--input' && typeof argv[8] === 'string' && argv[8].length > 0) {
    action = async () => {
      const { runDir, runRef } = await resolveRunStore(cwd, argv[4]);
      await requireLegacyRunMode(runDir, 'finding record');
      if (await readCommittedEpochStore(runDir) === null) {
        throw new CliContractError('RUN_NOT_MANAGED', 'runがmanaged storeへactivateされていない');
      }
      const artifact = await readBoundedJson(path.resolve(cwd, argv[8]), 'runtime finding candidate');
      return runManagedControl({ runDir, runRef, operation: 'finding_record', artifact,
        artifactDigest: digestArtifact(artifact), checkpointDigest: argv[6], stdout,
        requestId: requestIdOverride });
    };
  } else if (argv.length === 6
    && argv[0] === 'run' && argv[1] === 'recompile'
    && argv[2] === '--run' && typeof argv[3] === 'string' && argv[3].length > 0
    && argv[4] === '--input' && typeof argv[5] === 'string' && argv[5].length > 0) {
    action = async () => {
      const { runDir, runRef } = await resolveRunStore(cwd, argv[3]);
      await requireLegacyRunMode(runDir, 'recompile');
      if (await readCommittedEpochStore(runDir) === null) {
        throw new CliContractError('RUN_NOT_MANAGED', 'runがmanaged storeへactivateされていない');
      }
      const artifact = await readBoundedJson(path.resolve(cwd, argv[5]), 'runtime recompile request');
      return runManagedControl({ runDir, runRef, operation: 'recompile', artifact,
        artifactDigest: digestArtifact(artifact), stdout, requestId: requestIdOverride });
    };
  } else if (argv.length === 4
    && argv[0] === 'run' && ['hold', 'reprocess'].includes(argv[1])
    && argv[2] === '--run' && typeof argv[3] === 'string' && argv[3].length > 0) {
    action = async () => {
      const { runDir, runRef } = await resolveRunStore(cwd, argv[3]);
      await requireLegacyRunMode(runDir, argv[1]);
      return runManagedControl({
        runDir, runRef, operation: argv[1], artifactDigest: null, stdout,
        requestId: requestIdOverride,
      });
    };
  } else if (argv.length === 3
    && argv[0] === 'run' && argv[1] === 'list' && argv[2] === '--json') {
    action = () => runList({ cwd, stdout });
  } else if (argv.length === 4
    && argv[0] === 'event' && argv[1] === 'verify'
    && argv[2] === '--run' && typeof argv[3] === 'string' && argv[3].length > 0) {
    action = async () => {
      const { runDir } = await resolveRunStore(cwd, argv[3]);
      await requireLegacyRunMode(runDir, 'event verify');
      return eventVerify({ runDir, stdout });
    };
  }
  if (action === null) return usageFailure(stderr, argv);
  try {
    return await action();
  } catch (error) {
    if (error instanceof CliContractError) {
      return typedFailure(stderr, error.code, error.message, error.detail);
    }
    if (error instanceof TypeError) {
      return typedFailure(stderr, 'CONTRACT_VIOLATION', error.message);
    }
    if (error instanceof RuntimeEpochStoreError) {
      return typedFailure(stderr, error.code, error.message, error.detail);
    }
    if (error instanceof AdapterRegistryError) {
      return typedFailure(stderr, error.code, error.message, error.detail);
    }
    if (error instanceof ManagedRuntimeError) {
      return typedFailure(stderr, error.code, error.message);
    }
    if (error instanceof PullRunError || error instanceof TodoStoreError
      || error instanceof RuntimeDriverStateError
      || error instanceof RuntimeLifecycleLockError) {
      return typedFailure(stderr, error.code, error.message, error.detail);
    }
    throw error;
  }
}

