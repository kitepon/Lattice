import { scoped } from './plan-operation.mjs';
import { cliCommandKind } from './cli-command-kind.mjs';
import { cliFailureClass } from './cli-failure-class.mjs';
import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { isAuthoringPathToken, matchFlagCommand } from './todo-authoring-input.mjs';
import { TODO_COORDINATION_MODES, isTodoDigest, isTodoIdentifier, todoSelfDigest } from './todo-contracts.mjs';
import { removeTodoDashboardProject, stopTodoDashboardDaemon } from './todo-dashboard-registry.mjs';
import { TODO_GANTT_SCOPES } from './todo-gantt-scope.mjs';
import { compactTodoVersions, createTodoStoreWriter, TodoStoreError, readTodoStore, readTodoStoreDisplaySource } from './todo-store.mjs';
import { runTodoWaits, updateWaitGraphAfterCommit } from './todo-wait-graph.mjs';
import { reorganizeNotSplit, splitDoneGate, verifySplit } from './todo-function-split.mjs';
import { commitTodoStoreMutation } from './todo-store-git-transaction.mjs';
import { archiveAfterFinish, archivedRefusal, finishesWork, offloadAction, todoArchive } from './todo-cli-archive.mjs';
import { addsLink, changesChart, revisesPlan, settleRelations, writesTodoStore } from './todo-cli-classify.mjs';
import { ensureChartFirstCommit } from './chart-cli.mjs';
import { TODO_SCHEMA_COMMANDS, atomicStoreCommitUnsupported, guidanceContext, internalFailure, resolveRepoRoot, runTodoSchemaCommand, supportsAtomicStoreCommit, typedArgumentFailure, typedFailure } from './todo-cli-core.mjs';
import { connectCondition, dependencyConnect, dependencyDisconnect, parseConditionTarget, parsePredecessorTarget, predecessorChange, retiredDependencyCommand, updateTask } from './todo-cli-dependency.mjs';
import { displayHistory, displayRead, historyFlags } from './todo-cli-display.mjs';
import { DONE_FLAG_SPEC, NOTE_FLAG_SPEC, PREDECESSOR_FLAG_SPEC, TODO_COMMAND_NAMES, TODO_FLAG_SPECS, WITNESS_TEMPLATE_FLAG_SPEC, dependencyFlags, explainArgumentRefusal, phaseReasonFlags, phaseReopenFlags, readFlags, repeatedFlagValues } from './todo-cli-flags.mjs';
import { serveGantt } from './todo-cli-gantt-serve.mjs';
import { bindings } from './todo-cli-git.mjs';
import { needDiagrams, referencesFrom, setDiagrams, showDiagrams, startWithDiagramContext, startWithDiagrams } from './todo-cli-diagrams.mjs';
import { carryIndependenceAfterRevision, independence, independenceCompile, independenceMode, independenceWitnessMigrate, seamProfile, seamProposalCompile } from './todo-cli-independence.mjs';
import { readEvidenceText, retiredEvidenceFlag } from './todo-cli-input.mjs';
import { migrate, migrateDryRun } from './todo-cli-migrate.mjs';
import { doneDropped, doneMessage, mutate, mutateUnlessUnchanged, reasonDropped, reopenTask, retireTask, withBlockGuidance } from './todo-cli-mutate.mjs';
import { isNoticeLane, noticeAck, noticeList, noticePriority, openNoticeView, withNotices } from './todo-cli-notices.mjs';
import { parseBaselineExceptFlags, phaseBaseline, phaseDecision, phaseMutation, phaseStatus } from './todo-cli-phase.mjs';
import { adoptDashboardRoot, appendNote, listNotes, status, todoDetail } from './todo-cli-read.mjs';
import { revise, revisePhase, reviseSet, splitTodo } from './todo-cli-revise.mjs';
import { checkDoneNote, recordTodoCause } from './todo-cause.mjs';
import { rebindStart, retractStart, splitDeps, startTask } from './todo-cli-start.mjs';
import { parseAutomatedStructureRealizeArgs, structure, structureCompile, structureFinalize, structureInput, structureInputDryRun, structureRealize, structureRealizeActual } from './todo-cli-structure.mjs';
import { ensureActiveProjectDashboard, rebuildSnapshot, repairStoreEol, verify, verifyFlags, verifyVerdictLine } from './todo-cli-verify.mjs';
import { blockerList, todoWaiters, withWaiters } from './todo-cli-waiters.mjs';
import { readSeamPathNames, seamProposal, seamProposalApply, witnessDeclare, witnessDraftTemplateFor, witnessList, witnessScaffold } from './todo-cli-witness.mjs';

/**
 * `lattice todo` namespace. Exact position, order, and argument count are part of
 * the public contract; usage failures never use a JSON envelope.
 */
export async function runTodoCli({ argv, cwd, stdout, stderr, env = process.env,
  onInternalFailure = null }) {
  if (!Array.isArray(argv) || typeof cwd !== 'string'
    || typeof stdout?.write !== 'function' || typeof stderr?.write !== 'function'
    || env === null || typeof env !== 'object' || Array.isArray(env)
    || (onInternalFailure !== null && typeof onInternalFailure !== 'function')) {
    throw new TypeError('runTodoCli optionsが不正');
  }
  // typed契約の外へ漏れた例外は、binが渡す観測口へも知らせる（opt-inのruntime error記録）。
  // 観測口を持つのはprocess境界のbinだけ——このmoduleを直接呼ぶ試験や埋め込みは記録しない。
  const failInternally = (error) => {
    try {
      onInternalFailure?.(error, cliCommandKind(['todo', ...argv], { todo: TODO_COMMAND_NAMES }));
    } catch { /* 観測の失敗でCLIの応答を変えない */ }
    return internalFailure(stderr, error);
  };

  const atomicCommit = argv.at(-1) === '--commit-store';
  if (atomicCommit) argv = argv.slice(0, -1);
  if (atomicCommit && ((argv[1] === '--schema' && argv[2] === '--json')
    || (argv[0] === 'dashboard' && (argv[1] === 'remove' || argv[1] === 'stop')))) {
    return atomicStoreCommitUnsupported(stderr, argv);
  }

  // `--schema --json`はstoreを読まない決定的な出力（`plan create --schema`と同じ規律）。
  // 通常dispatchより前に処理し、repoRoot解決やdashboard daemon起動を経由させない。
  if (argv.length >= 3 && argv.at(-2) === '--schema' && argv.at(-1) === '--json'
    && Object.hasOwn(TODO_SCHEMA_COMMANDS, argv.slice(0, -2).join(' '))) {
    try {
      await runTodoSchemaCommand(argv.slice(0, -2).join(' '), stdout);
      return 0;
    } catch (error) {
      return failInternally(error);
    }
  }

  // 登録を外したいprojectのrepoは、もう存在しないことが普通である（それが外す理由になる）。
  // 通常dispatchより前に処理し、repoRoot解決・store読取・dashboard daemon起動を経由させない。
  if (argv.length === 4 && argv[0] === 'dashboard' && argv[1] === 'remove'
    && isTodoIdentifier(argv[2]) && argv[3] === '--json') {
    try {
      await removeTodoDashboardProject({ projectId: argv[2], env });
      const result = {
        schema: 'lattice.todo_dashboard_remove_result.v1',
        project_id: argv[2],
        removed: true,
        result_digest: '',
      };
      result.result_digest = todoSelfDigest(result, 'result_digest');
      stdout.write(`${JSON.stringify(result)}\n`);
      return 0;
    } catch (error) {
      if (typeof error?.code === 'string' && error.detail !== null
        && typeof error.detail === 'object') return typedFailure(stderr, error, guidanceContext(argv));
      return failInternally(error);
    }
  }

  // F6: stopping the seat's dashboard needs no repo, and must not pass through the pre-hook that starts it.
  if (argv.length === 3 && argv[0] === 'dashboard' && argv[1] === 'stop' && argv[2] === '--json') {
    try {
      stdout.write(`${JSON.stringify(await stopTodoDashboardDaemon({ env }))}\n`);
      return 0;
    } catch (error) {
      if (typeof error?.code === 'string' && error.detail !== null
        && typeof error.detail === 'object') return typedFailure(stderr, error, guidanceContext(argv));
      return failInternally(error);
    }
  }

  const automatedStructureRealize = parseAutomatedStructureRealizeArgs(argv);
  let action = null;
  let plainVerify = false; // a19: `todo verify`は--jsonが無ければ1行の判定だけを返す
  if (argv.length === 2 && argv[0] === 'repair-eol' && argv[1] === '--json') {
    // 壊れたstoreを読めない時の入口なので、dashboard所有権pre-hookを通さない。
    action = (repoRoot) => repairStoreEol({ repoRoot });
  } else if ((argv.length === 1 && argv[0] === 'status')
    || (argv.length === 2 && argv[0] === 'status' && argv[1] === '--json')) {
    action = (repoRoot) => status({ repoRoot, env });
  } else if (argv.length === 3 && argv[0] === 'dashboard'
    && argv[1] === 'adopt' && argv[2] === '--json') {
    action = (repoRoot) => adoptDashboardRoot({ repoRoot, env });
  } else if (argv.length === 3 && argv[0] === 'dashboard'
    && argv[1] === 'ensure' && argv[2] === '--json') {
    // 生存保証の独立入口（2026-08-29 オーナー裁定「死んだら自動で起こせ」）。従来は書込み
    // コマンドの副作用でしか daemon を ensure できず、OS再起動後に誰も書込まなければ
    // 公開工程図が503のまま沈黙した。launchd等の周期実行から叩く冪等な入口。
    action = async (repoRoot) => {
      const ensured = await ensureActiveProjectDashboard({ repoRoot,
        env: { ...env, LATTICE_DASHBOARD_AUTOSTART: '1' }, stderr, strict: true });
      return { schema: 'lattice.todo_dashboard_ensure_result.v1',
        ensured: ensured !== null, activity: ensured };
    };
  } else if (argv[0] === 'show' && readFlags(argv, ['show']) !== null) {
    const flags = readFlags(argv, ['show']);
    action = (repoRoot) => todoDetail({ repoRoot, env, planKey: flags.plan, taskId: flags.task });
  } else if ((argv.length === 1 && argv[0] === 'bindings')
    || (argv.length === 2 && argv[0] === 'bindings' && argv[1] === '--json')) {
    action = (repoRoot) => bindings({ repoRoot, requestedPlanKey: null });
  } else if ((argv.length === 3 || argv.length === 4) && argv[0] === 'bindings'
    && argv[1] === '--plan' && isTodoIdentifier(argv[2])
    && (argv.length === 3 || argv[3] === '--json')) {
    action = (repoRoot) => bindings({ repoRoot, requestedPlanKey: argv[2] });
  } else if (argv[0] === 'display' && (argv[1] === 'read' || argv[1] === 'source')
    && (argv.length === 2 || (argv.length === 3 && argv[2] === '--json')
      || (argv[1] === 'read' && argv.slice(2).every((flag) => flag === '--json' || flag === '--compact' || flag === '--open')
        && new Set(argv.slice(2)).size === argv.length - 2))) {
    // Host display read (BellTeam module): a typed inconsistency is a state, never a refusal.
    action = argv[1] === 'read'
      ? async (repoRoot) => displayRead(repoRoot, env, { compact: argv.includes('--compact'), open: argv.includes('--open') })
      : (repoRoot) => readTodoStoreDisplaySource({ repoRoot });
  } else if (argv[0] === 'display' && argv[1] === 'history' && historyFlags(argv) !== null) {
    const flags = historyFlags(argv);
    action = (repoRoot) => displayHistory(repoRoot, flags);
  } else if (argv[0] === 'note' && argv[1] !== 'list') {
    const flags = matchFlagCommand(argv, ['note'], NOTE_FLAG_SPEC);
    const hasMessage = typeof flags?.message === 'string' && flags.message.length > 0;
    const hasInput = isAuthoringPathToken(flags?.input);
    const messages = repeatedFlagValues(argv, 'message');
    const many = messages.length >= 2; // B12: one --message each; never with --supersedes or --input
    if (flags !== null && isTodoIdentifier(flags.plan)
      && (!many || (flags.supersedes === undefined && flags.input === undefined && messages.every((text) => text.length > 0)))
      && (flags.task === undefined || isTodoIdentifier(flags.task))
      && (flags.supersedes === undefined || isTodoDigest(flags.supersedes))
      && hasMessage !== hasInput) {
      action = (repoRoot) => appendNote({
        repoRoot, env, planKey: flags.plan,
        taskId: flags.task ?? null,
        message: hasMessage ? flags.message : null,
        inputRef: hasInput ? flags.input : null,
        supersedes: flags.supersedes ?? null,
        messages: many ? messages : null,
      });
    }
  } else if (argv[0] === 'notice' && argv[1] === 'list'
    && matchFlagCommand(argv, ['notice', 'list'], TODO_FLAG_SPECS['notice list']) !== null) {
    const flags = matchFlagCommand(argv, ['notice', 'list'], TODO_FLAG_SPECS['notice list']);
    if (flags.lane === undefined || isNoticeLane(flags.lane)) {
      action = (repoRoot) => noticeList({ repoRoot, env, lane: flags.lane ?? null, includeAcked: flags['include-acked'] === true });
    }
  } else if (argv[0] === 'notice' && argv[1] === 'ack'
    && matchFlagCommand(argv, ['notice', 'ack'], TODO_FLAG_SPECS['notice ack']) !== null) {
    const flags = matchFlagCommand(argv, ['notice', 'ack'], TODO_FLAG_SPECS['notice ack']);
    const ids = typeof flags.notice === 'string' ? [...new Set(flags.notice.split(',').map((id) => id.trim()))] : [];
    if (isNoticeLane(flags.lane) && ids.length > 0 && ids.every((id) => /^[0-9a-f]{64}$/u.test(id))) {
      action = (repoRoot) => noticeAck({ repoRoot, env, lane: flags.lane, ids });
    }
  } else if (argv[0] === 'compact' && matchFlagCommand(argv, ['compact'], TODO_FLAG_SPECS.compact) !== null) {
    // b10: retained versions keep only their difference from the successor; this finishes the ones written before.
    const flags = matchFlagCommand(argv, ['compact'], TODO_FLAG_SPECS.compact);
    if ((flags.plan === undefined || isTodoIdentifier(flags.plan)) && (flags.limit === undefined || /^[1-9]\d{0,5}$/u.test(flags.limit))) {
      action = (repoRoot) => compactTodoVersions({ repoRoot, writer: createTodoStoreWriter({ caller: 'g5-authoring' }),
        planKey: flags.plan, limit: flags.limit === undefined ? 40 : Number(flags.limit) });
    }
  } else if (argv[0] === 'archive' && (argv.length === 1 || (argv.length === 2 && argv[1] === '--json'))) {
    action = (repoRoot) => todoArchive({ repoRoot });
  } else if (argv[0] === 'archive' && offloadAction(argv, { cwd }) !== null) {
    action = offloadAction(argv, { cwd });
  } else if (argv[0] === 'blockers' && matchFlagCommand(argv, ['blockers'], TODO_FLAG_SPECS.blockers) !== null) {
    action = (repoRoot) => blockerList({ repoRoot });
  } else if (argv[0] === 'waits' && matchFlagCommand(argv, ['waits'], TODO_FLAG_SPECS.waits) !== null) {
    // Wait graph (dfd-wait-graph.md): every wait of the chart with its root causes, and the deadlocks/broken waits among charts.
    const flags = matchFlagCommand(argv, ['waits'], TODO_FLAG_SPECS.waits);
    if ((flags.plan === undefined || isTodoIdentifier(flags.plan)) && (flags.task === undefined || isTodoIdentifier(flags.task))) {
      action = (repoRoot) => runTodoWaits({ repoRoot, env, planKey: flags.plan ?? null, taskId: flags.task ?? null, allCharts: flags['all-charts'] === true });
    }
  } else if (argv[0] === 'waiters' && matchFlagCommand(argv, ['waiters'], TODO_FLAG_SPECS.waiters) !== null) {
    const flags = matchFlagCommand(argv, ['waiters'], TODO_FLAG_SPECS.waiters);
    if ((flags.plan === undefined || isTodoIdentifier(flags.plan)) && (flags.task === undefined || isTodoIdentifier(flags.task))) {
      action = (repoRoot) => todoWaiters({ repoRoot, env, planKey: flags.plan ?? null, taskId: flags.task ?? null, open: flags.open === true });
    }
  } else if ((argv[0] === 'connect' && argv[1] === 'priority' || argv[0] === 'wait')
    && matchFlagCommand(argv, argv[0] === 'wait' ? ['wait'] : ['connect', 'priority'], TODO_FLAG_SPECS[argv[0] === 'wait' ? 'wait' : 'connect priority']) !== null) {
    const flags = matchFlagCommand(argv, argv[0] === 'wait' ? ['wait'] : ['connect', 'priority'], TODO_FLAG_SPECS[argv[0] === 'wait' ? 'wait' : 'connect priority']);
    const reasonOk = flags.reason === undefined
      || (typeof flags.reason === 'string' && flags.reason.length > 0 && flags.reason.length <= 1024 && !/\p{Cc}/u.test(flags.reason));
    if (isTodoIdentifier(flags.plan) && isTodoIdentifier(flags.task) && reasonOk && !(flags.cancel === true && flags.reason !== undefined)) {
      action = async (repoRoot) => {
        const result = await noticePriority({ repoRoot, env, planKey: flags.plan, taskId: flags.task,
          reason: flags.reason ?? null, cancel: flags.cancel === true });
        if (argv[0] === 'wait') {
          stderr.write(`${JSON.stringify({ schema: 'lattice.todo_command_retired.v1', command: 'todo wait',
            still_works_until: 'the next minor version',
            use: `lattice todo connect priority --plan ${flags.plan} --task ${flags.task}${flags.cancel === true ? ' --cancel' : ''}` })}\n`);
        }
        return result;
      };
    }
  } else if (argv[0] === 'note' && argv[1] === 'list' && readFlags(argv, ['note', 'list']) !== null) {
    const flags = readFlags(argv, ['note', 'list']);
    action = (repoRoot) => listNotes({ repoRoot, planKey: flags.plan, taskId: flags.task ?? null });
  } else if (argv.length === 5 && argv[0] === 'independence' && argv[1] === 'witness'
    && argv[2] === 'migrate' && argv[3] === '--plan' && isTodoIdentifier(argv[4])) {
    action = (repoRoot) => independenceWitnessMigrate({ repoRoot, planKey: argv[4] });
  } else if (argv[0] === 'independence' && argv[1] === 'mode'
    && matchFlagCommand(argv, ['independence', 'mode'], TODO_FLAG_SPECS['independence mode']) !== null) {
    const flags = matchFlagCommand(argv, ['independence', 'mode'], TODO_FLAG_SPECS['independence mode']);
    if (isTodoIdentifier(flags.plan) && TODO_COORDINATION_MODES.includes(flags.set)) {
      action = (repoRoot) => independenceMode({
        repoRoot, env, planKey: flags.plan, mode: flags.set, reason: flags.reason,
      });
    }
  } else if (argv[0] === 'predecessor' && ['add', 'remove'].includes(argv[1])
    && matchFlagCommand(argv, argv.slice(0, 2), PREDECESSOR_FLAG_SPEC) !== null
    && parsePredecessorTarget(matchFlagCommand(argv, argv.slice(0, 2), PREDECESSOR_FLAG_SPEC).after, '') !== null
    && ['plan', 'task'].every((name) => isTodoIdentifier(matchFlagCommand(argv, argv.slice(0, 2), PREDECESSOR_FLAG_SPEC)[name]))) {
    const flags = matchFlagCommand(argv, argv.slice(0, 2), PREDECESSOR_FLAG_SPEC);
    action = (repoRoot) => predecessorChange({ repoRoot, env, operation: argv[1], planKey: flags.plan, taskId: flags.task,
      after: flags.after, reason: flags.reason });
  } else if (argv[0] === 'connect' && argv[1] === 'condition' && ['add', 'remove', 'resolve'].includes(argv[2])
    && parseConditionTarget(matchFlagCommand(argv, argv.slice(0, 3), TODO_FLAG_SPECS[argv.slice(0, 3).join(' ')])?.to, '') !== null
    && matchFlagCommand(argv, argv.slice(0, 3), TODO_FLAG_SPECS[argv.slice(0, 3).join(' ')]) !== null
    && ['plan', 'task'].every((name) => isTodoIdentifier(matchFlagCommand(argv, argv.slice(0, 3), TODO_FLAG_SPECS[argv.slice(0, 3).join(' ')])[name]))) {
    const flags = matchFlagCommand(argv, argv.slice(0, 3), TODO_FLAG_SPECS[argv.slice(0, 3).join(' ')]);
    action = (repoRoot) => connectCondition({ repoRoot, env, operation: argv[2], planKey: flags.plan, taskId: flags.task,
      to: flags.to, reason: flags.reason ?? null, message: flags.message ?? null });
  } else if (argv[0] === 'dependency' && argv[1] === 'connect'
    && dependencyFlags(argv) !== null) {
    const flags = dependencyFlags(argv);
    action = async (repoRoot) => retiredDependencyCommand(stderr, 'add', flags, await dependencyConnect({
      repoRoot, env, fromProjectId: flags['from-project'] ?? null, fromPlanKey: flags['from-plan'], fromTaskId: flags['from-task'],
      toPlanKey: flags['to-plan'], toTaskId: flags['to-task'], reason: flags.reason,
    }));
  } else if (argv[0] === 'dependency' && argv[1] === 'disconnect'
    && dependencyFlags(argv) !== null) {
    const flags = dependencyFlags(argv);
    action = async (repoRoot) => retiredDependencyCommand(stderr, 'remove', flags, await dependencyDisconnect({
      repoRoot, env, fromProjectId: flags['from-project'] ?? null, fromPlanKey: flags['from-plan'], fromTaskId: flags['from-task'],
      toPlanKey: flags['to-plan'], toTaskId: flags['to-task'], reason: flags.reason,
    }));
  } else if (argv[0] === 'diagrams' && ['set', 'need', 'show'].includes(argv[1])
    && matchFlagCommand(argv, argv.slice(0, 2), TODO_FLAG_SPECS[`diagrams ${argv[1]}`]) !== null) {
    const flags = matchFlagCommand(argv, argv.slice(0, 2), TODO_FLAG_SPECS[`diagrams ${argv[1]}`]);
    const also = typeof flags.also === 'string' ? flags.also.split(',').map((id) => id.trim()) : [];
    const text = (value) => value === undefined || (typeof value === 'string' && value.trim().length > 0 && value.length <= 1024);
    if (isTodoIdentifier(flags.plan) && isTodoIdentifier(flags.task)
      && (flags.lane === undefined || isTodoIdentifier(flags.lane)) && also.every(isTodoIdentifier)
      && (flags.also === undefined || also.length > 0) && (flags.join === undefined || isTodoIdentifier(flags.join))
      && text(flags.new) && !(flags.join !== undefined && flags.new !== undefined)) {
      const target = { planKey: flags.plan, taskId: flags.task };
      action = {
        set: (repoRoot) => setDiagrams({ repoRoot, env, ...target, references: referencesFrom(flags) }),
        need: (repoRoot) => needDiagrams({ repoRoot, env, ...target, lane: flags.lane ?? null, also,
          join: flags.join ?? null, reason: flags.new ?? null }),
        show: (repoRoot) => showDiagrams({ repoRoot, ...target }),
      }[argv[1]];
    }
  } else if (argv[0] === 'independence' && argv[1] === 'compile') {
    const flags = matchFlagCommand(argv, ['independence', 'compile'], TODO_FLAG_SPECS['independence compile']);
    if (flags !== null && isTodoIdentifier(flags.plan) && isAuthoringPathToken(flags.input)) {
      action = (repoRoot) => independenceCompile({
        repoRoot, planKey: flags.plan, inputRef: flags.input,
      });
    }
  } else if (argv[0] === 'structure' && argv[1] === 'input') {
    const flags = matchFlagCommand(argv, ['structure', 'input'], {
      known: ['plan', 'input', 'dry-run', 'json'],
      required: ['plan', 'input'],
      booleans: ['dry-run', 'json'],
    });
    if (flags !== null && isTodoIdentifier(flags.plan) && isAuthoringPathToken(flags.input)) {
      action = flags['dry-run'] === true
        ? (repoRoot) => structureInputDryRun({
          repoRoot, planKey: flags.plan, inputRef: flags.input,
        })
        : (repoRoot) => structureInput({
          repoRoot, planKey: flags.plan, inputRef: flags.input,
        });
    }
  } else if (argv[0] === 'structure' && argv[1] === 'compile') {
    const flags = matchFlagCommand(argv, ['structure', 'compile'], {
      known: ['plan', 'input'], required: ['plan', 'input'],
    });
    if (flags !== null && isTodoIdentifier(flags.plan) && isAuthoringPathToken(flags.input)) {
      action = (repoRoot) => structureCompile({
        repoRoot, env, planKey: flags.plan, inputRef: flags.input,
      });
    }
  } else if (argv.length === 8 && argv[0] === 'structure' && argv[1] === 'realize'
    && argv[2] === '--plan' && isTodoIdentifier(argv[3])
    && argv[4] === '--task' && isTodoIdentifier(argv[5])
    && argv[6] === '--input' && isAuthoringPathToken(argv[7])) {
    action = (repoRoot) => structureRealize({
      repoRoot, env, planKey: argv[3], taskId: argv[5], inputRef: argv[7],
    });
  } else if (automatedStructureRealize !== null) {
    action = (repoRoot) => structureRealizeActual({
      repoRoot, env, ...automatedStructureRealize,
    });
  } else if (argv.length === 5 && argv[0] === 'structure' && argv[1] === 'finalize'
    && argv[2] === '--plan' && isTodoIdentifier(argv[3]) && argv[4] === '--json') {
    action = (repoRoot) => structureFinalize({ repoRoot, env, planKey: argv[3] });
  } else if (argv[0] === 'structure' && readFlags(argv, ['structure']) !== null) {
    const flags = readFlags(argv, ['structure']);
    action = (repoRoot) => structure({ repoRoot, requestedPlanKey: flags.plan ?? null });
  } else if ((argv.length === 1 && argv[0] === 'independence')
    || (argv.length === 2 && argv[0] === 'independence' && argv[1] === '--json')) {
    action = (repoRoot) => independence({ repoRoot, requestedPlanKey: null });
  } else if ((argv.length === 3 || argv.length === 4) && argv[0] === 'independence'
    && argv[1] === '--plan' && isTodoIdentifier(argv[2])
  && (argv.length === 3 || argv[3] === '--json')) {
    action = (repoRoot) => independence({ repoRoot, requestedPlanKey: argv[2] });
  } else if (argv.length === 4 && argv[0] === 'seam-proposal' && argv[1] === 'apply'
    && argv[2] === '--plan' && isTodoIdentifier(argv[3])) {
    action = (repoRoot) => seamProposalApply({ repoRoot, planKey: argv[3] });
  } else if (argv[0] === 'independence' && argv[1] === 'witness' && argv[2] === 'list'
    && (argv.length === 3 || (argv.length === 4 && argv[3] === '--json'))) {
    action = (repoRoot) => witnessList({ repoRoot });
  } else if (argv[0] === 'independence' && argv[1] === 'witness' && argv[2] === 'scaffold'
    && argv.includes('--template')) {
    const flags = matchFlagCommand(argv, ['independence', 'witness', 'scaffold'], WITNESS_TEMPLATE_FLAG_SPEC);
    if (flags !== null && isTodoIdentifier(flags.plan)) {
      action = (repoRoot) => witnessDraftTemplateFor({ repoRoot, planKey: flags.plan });
    }
  } else if (argv[0] === 'independence' && argv[1] === 'witness' && argv[2] === 'declare') {
    const flags = matchFlagCommand(argv, ['independence', 'witness', 'declare'],
      TODO_FLAG_SPECS['independence witness declare']);
    if (flags !== null && isTodoIdentifier(flags.plan) && isTodoIdentifier(flags.task)) {
      action = (repoRoot) => witnessDeclare({ repoRoot, env, planKey: flags.plan, flags });
    }
  } else if (argv[0] === 'independence' && argv[1] === 'witness' && argv[2] === 'scaffold') {
    const flags = matchFlagCommand(argv, ['independence', 'witness', 'scaffold'],
      TODO_FLAG_SPECS['independence witness scaffold']);
    if (flags !== null && isTodoIdentifier(flags.plan) && isAuthoringPathToken(flags.input)) {
      action = (repoRoot) => witnessScaffold({ repoRoot, planKey: flags.plan, inputRef: flags.input });
    }
  } else if (argv.length === 6 && argv[0] === 'seam-proposal' && argv[1] === 'land'
    && argv[2] === '--plan' && isTodoIdentifier(argv[3])
    && argv[4] === '--names' && isAuthoringPathToken(argv[5])) {
    action = async (repoRoot) => seamProposalApply({
      repoRoot,
      planKey: argv[3],
      pathNames: await readSeamPathNames(repoRoot, argv[5]),
      land: true,
    });
  } else if ((argv.length === 5 || argv.length === 6) && argv[0] === 'seam-profile'
    && argv[1] === '--plan' && isTodoIdentifier(argv[2])
    && argv[3] === '--file' && isAuthoringPathToken(argv[4])
    && (argv.length === 5 || argv[5] === '--json')) {
    action = (repoRoot) => seamProfile({ repoRoot, planKey: argv[2], filePath: argv[4] });
  } else if (argv.length === 4 && argv[0] === 'seam-proposal' && argv[1] === 'compile'
    && argv[2] === '--plan' && isTodoIdentifier(argv[3])) {
    action = (repoRoot) => seamProposalCompile({ repoRoot, planKey: argv[3] });
  } else if ((argv.length === 1 && argv[0] === 'seam-proposal')
    || (argv.length === 2 && argv[0] === 'seam-proposal' && argv[1] === '--json')) {
    action = (repoRoot) => seamProposal({ repoRoot, requestedPlanKey: null });
  } else if ((argv.length === 3 || argv.length === 4) && argv[0] === 'seam-proposal'
    && argv[1] === '--plan' && isTodoIdentifier(argv[2])
    && (argv.length === 3 || argv[3] === '--json')) {
    action = (repoRoot) => seamProposal({ repoRoot, requestedPlanKey: argv[2] });
  } else if (argv[0] === 'verify' && verifyFlags(argv) !== null) {
    const flags = verifyFlags(argv);
    plainVerify = !flags.json;
    action = (repoRoot) => verify({ repoRoot, requestedPlanKey: flags.plan, archive: flags.archive });
  } else if (argv.length === 4 && argv[0] === 'snapshot' && argv[1] === '--rebuild'
    && argv[2] === '--plan' && isTodoIdentifier(argv[3])) {
    action = (repoRoot) => rebuildSnapshot({ repoRoot, planKey: argv[3] });
  } else if (argv.length === 4 && argv[0] === 'gantt' && argv[1] === 'serve'
    && argv[2] === '--port' && /^(?:0|[1-9][0-9]{0,4})$/u.test(argv[3])
    && Number(argv[3]) <= 65_535) {
    action = (repoRoot) => serveGantt({ repoRoot, port: Number(argv[3]), stdout, env });
  } else if (argv.length === 6 && argv[0] === 'gantt' && argv[1] === 'serve'
    && argv[2] === '--port' && /^(?:0|[1-9][0-9]{0,4})$/u.test(argv[3])
    && Number(argv[3]) <= 65_535 && argv[4] === '--scope'
    && TODO_GANTT_SCOPES.includes(argv[5])) {
    action = (repoRoot) => serveGantt({
      repoRoot, port: Number(argv[3]), stdout, env, scope: argv[5],
    });
  } else if (argv[0] === 'gantt' && argv[1] !== 'serve') {
    action = () => {
      throw new TodoStoreError('STATIC_GANTT_RETIRED', 'dynamic_dashboard_only', undefined, {
        next_action: 'lattice todo gantt serve --port 0',
      });
    };
  } else if (argv[0] === 'migrate' && argv[1] !== '--schema') {
    const flags = matchFlagCommand(argv, ['migrate'], {
      known: ['input', 'json', 'serialization-reviewed', 'dry-run'],
      required: ['input'],
      booleans: ['json', 'serialization-reviewed', 'dry-run'],
    });
    if (flags !== null && isAuthoringPathToken(flags.input)) {
      action = flags['dry-run'] === true
        ? (repoRoot) => migrateDryRun({ repoRoot, inputRef: flags.input })
        : (repoRoot) => migrate({ repoRoot, inputRef: flags.input });
    }
  }
  if (action === null && argv[0] === 'revise') {
    const flags = matchFlagCommand(argv, ['revise'], {
      known: ['plan', 'input'], required: ['plan', 'input'],
    });
    if (flags !== null && isTodoIdentifier(flags.plan) && isAuthoringPathToken(flags.input)) {
      action = (repoRoot) => revise({ repoRoot, env, planKey: flags.plan, inputRef: flags.input });
    }
  } else if (argv[0] === 'function-split' && argv[1] === 'verify') {
    const flags = matchFlagCommand(argv, ['function-split', 'verify'], TODO_FLAG_SPECS['function-split verify']);
    if (flags !== null && isTodoIdentifier(flags.plan) && isTodoIdentifier(flags.task)
      && ['commit', 'map'].every((name) => typeof flags[name] === 'string' && flags[name].length > 0)
      && (flags.base === undefined || (typeof flags.base === 'string' && flags.base.length > 0))) {
      action = (repoRoot) => verifySplit({ repoRoot, env, planKey: flags.plan, taskId: flags.task, commit: flags.commit,
        base: flags.base, mapText: flags.map, deps: splitDeps(repoRoot, flags.plan) });
    }
  } else if (argv[0] === 'function-split' && argv[1] === 'decline') {
    const flags = matchFlagCommand(argv, ['function-split', 'decline'], TODO_FLAG_SPECS['function-split decline']);
    if (flags !== null && isTodoIdentifier(flags.plan) && isTodoIdentifier(flags.task)
      && typeof flags.reason === 'string' && flags.reason.length > 0) {
      action = (repoRoot) => reorganizeNotSplit({ repoRoot, env, planKey: flags.plan, taskId: flags.task,
        reason: flags.reason, deps: splitDeps(repoRoot, flags.plan) });
    }
  } else if (argv[0] === 'split') {
    const flags = matchFlagCommand(argv, ['split'], TODO_FLAG_SPECS.split);
    if (flags !== null && isTodoIdentifier(flags.plan) && isAuthoringPathToken(flags.input)) {
      action = (repoRoot) => splitTodo({ repoRoot, env, planKey: flags.plan, inputRef: flags.input });
    }
  } else if (argv[0] === 'revise-set') {
    const flags = matchFlagCommand(argv, ['revise-set'], {
      known: ['input'], required: ['input'],
    });
    if (flags !== null && isAuthoringPathToken(flags.input)) {
      action = (repoRoot) => reviseSet({ repoRoot, env, inputRef: flags.input });
    }
  } else if (argv[0] === 'revise-phase') {
    const flags = matchFlagCommand(argv, ['revise-phase'], {
      known: ['plan', 'input'], required: ['plan', 'input'],
    });
    if (flags !== null && isTodoIdentifier(flags.plan) && isAuthoringPathToken(flags.input)) {
      action = (repoRoot) => revisePhase({ repoRoot, env, planKey: flags.plan, inputRef: flags.input });
    }
  } else if (argv[0] === 'phase' && argv[1] === 'status' && readFlags(argv, ['phase', 'status']) !== null) {
    // a28: a read's --json is optional; its output is JSON either way.
    const flags = readFlags(argv, ['phase', 'status']);
    action = (repoRoot) => phaseStatus({ repoRoot, planKey: flags.plan });
  } else if (argv[0] === 'phase' && argv[1] === 'review'
    && phaseReasonFlags(argv) !== null) {
    const flags = phaseReasonFlags(argv);
    action = (repoRoot) => phaseMutation({ repoRoot, env, planKey: flags.plan, phaseId: flags.phase,
      kind: 'phase_review', payload: { reason: flags.reason } });
  } else if (argv[0] === 'phase' && ['accept', 'reject'].includes(argv[1])) {
    const outcome = argv[1];
    const flags = matchFlagCommand(argv, ['phase', outcome], TODO_FLAG_SPECS[`phase ${outcome}`]);
    const reasonFits = outcome === 'accept' ? flags?.reason === undefined
      : typeof flags?.reason === 'string' && flags.reason.length > 0;
    const textFits = flags !== null && (flags.message === undefined || flags.evidence === undefined)
      && (flags.message === undefined || (typeof flags.message === 'string' && flags.message.length > 0))
      && (flags.evidence === undefined || isAuthoringPathToken(flags.evidence));
    if (flags !== null && isTodoIdentifier(flags.plan) && isTodoIdentifier(flags.phase) && reasonFits && textFits) {
      action = async (repoRoot) => {
        const message = flags.evidence === undefined ? flags.message ?? null : await readEvidenceText(repoRoot, flags.evidence);
        const result = await phaseDecision({ repoRoot, env, planKey: flags.plan, phaseId: flags.phase,
          outcome, message, reason: flags.reason ?? null });
        return flags.evidence === undefined ? result : retiredEvidenceFlag(stderr, `todo phase ${outcome}`, result);
      };
    }
  } else if (argv[0] === 'phase' && argv[1] === 'reopen' && phaseReopenFlags(argv) !== null) {
    const flags = phaseReopenFlags(argv);
    action = (repoRoot) => phaseMutation({ repoRoot, env, planKey: flags.plan, phaseId: flags.phase,
      kind: 'phase_reopen', payload: { reason: flags.reason, override_reason: flags['override-reason'] ?? null } });
  } else if (argv[0] === 'phase' && argv[1] === 'close-unaudited'
    && phaseReasonFlags(argv) !== null) {
    const flags = phaseReasonFlags(argv);
    action = (repoRoot) => phaseMutation({ repoRoot, env, planKey: flags.plan, phaseId: flags.phase,
      kind: 'phase_close_unaudited', payload: { reason: flags.reason } });
  } else if (argv.length >= 4 && argv[0] === 'phase' && argv[1] === 'baseline'
    && argv[2] === '--reason' && argv[3].length > 0
    && parseBaselineExceptFlags(argv.slice(4)) !== null) {
    const exceptPlanKeys = parseBaselineExceptFlags(argv.slice(4));
    action = (repoRoot) => phaseBaseline({ repoRoot, env, reason: argv[3], exceptPlanKeys });
  } else if (argv[0] === 'start') {
    const flags = matchFlagCommand(argv, ['start'], TODO_FLAG_SPECS.start);
    if (flags !== null && flags.rebind === true) {
      if (isTodoIdentifier(flags.plan) && isTodoIdentifier(flags.task)
        && typeof flags.reason === 'string' && flags.reason.length > 0) {
        action = (repoRoot) => rebindStart({
          repoRoot, env, planKey: flags.plan, taskId: flags.task, reason: flags.reason,
        });
      }
    } else if (flags !== null && isTodoIdentifier(flags.plan) && isTodoIdentifier(flags.task)
      && (flags['override-reason'] === undefined || (typeof flags['override-reason'] === 'string'
        && flags['override-reason'].length > 0))) {
      action = (repoRoot, { store } = {}) => startTask({
        repoRoot, store, env, planKey: flags.plan, taskId: flags.task,
        overrideReason: typeof flags['override-reason'] === 'string' ? flags['override-reason'] : null,
      });
    }
    // todo diagrams: references on a start are recorded after it, and never refuse it.
    const given = ['function', 'data-flow', 'state'].some((name) => flags?.[name] !== undefined);
    if (action !== null && given) {
      const start = action;
      action = async (repoRoot, options) => startWithDiagrams({ repoRoot, env, planKey: flags.plan, taskId: flags.task,
        references: referencesFrom(flags), started: await start(repoRoot, options) });
    }
    if (action !== null && flags.rebind !== true) {
      const start = action;
      action = async (repoRoot, options) => startWithDiagramContext({ repoRoot, env, planKey: flags.plan,
        taskId: flags.task, record: !given, started: await start(repoRoot, options) });
    }
  } else if (argv[0] === 'done') {
    const flags = matchFlagCommand(argv, ['done'], DONE_FLAG_SPEC);
    if (flags !== null && isTodoIdentifier(flags.plan) && isTodoIdentifier(flags.task)
      && (flags.message === undefined || flags.evidence === undefined)
      && (flags.evidence === undefined || isAuthoringPathToken(flags.evidence))
      && (flags['test-result'] === undefined || isAuthoringPathToken(flags['test-result']))
      && (flags.note === undefined || (typeof flags.note === 'string' && flags.note.length > 0))) {
      action = (repoRoot, { store } = {}) => mutateUnlessUnchanged({ repoRoot, env, store, planKey: flags.plan, taskId: flags.task,
        kind: 'done', dropped: (recorded) => doneDropped({ repoRoot, flags, recorded }),
        action: async () => {
          if (flags.note !== undefined) checkDoneNote({ store: store ?? await readTodoStore({ repoRoot }), planKey: flags.plan, taskId: flags.task, note: flags.note });
          await splitDoneGate({ repoRoot, store, planKey: flags.plan, taskId: flags.task, deps: splitDeps(repoRoot, flags.plan) });
          const result = await mutate({
            repoRoot, env, store, planKey: flags.plan, taskId: flags.task, kind: 'done', payload: 'authored', note: flags.note ?? null,
            message: await doneMessage({ repoRoot, flags }),
            testResultRef: flags['test-result'] ?? null,
          });
          return flags.evidence === undefined ? result : retiredEvidenceFlag(stderr, 'todo done', result);
        } });
    }
  }
  if (action === null && argv[0] === 'cause') {
    const flags = matchFlagCommand(argv, ['cause'], TODO_FLAG_SPECS.cause);
    if (flags !== null && isTodoIdentifier(flags.plan) && isTodoIdentifier(flags.task)) {
      action = (repoRoot) => recordTodoCause({ repoRoot, env, planKey: flags.plan, taskId: flags.task,
        cause: flags.cause, mitigation: flags.mitigation, followup: flags.followup });
    }
  }
  if (action === null && argv[0] === 'retract') {
    const flags = matchFlagCommand(argv, ['retract'], TODO_FLAG_SPECS.retract);
    if (flags !== null && isTodoIdentifier(flags.plan) && isTodoIdentifier(flags.task)) {
      action = (repoRoot, { store } = {}) => retractStart({
        repoRoot, store, env, planKey: flags.plan, taskId: flags.task, reason: flags.reason,
      });
    }
  } else if (argv[0] === 'block') {
    const flags = matchFlagCommand(argv, ['block'], TODO_FLAG_SPECS.block);
    if (flags !== null && isTodoIdentifier(flags.plan) && isTodoIdentifier(flags.task)) {
      action = (repoRoot, { store } = {}) => mutateUnlessUnchanged({ repoRoot, env, store, planKey: flags.plan, taskId: flags.task,
        kind: 'block', dropped: reasonDropped(flags.reason), action: async () => withBlockGuidance(await mutate({
          repoRoot, env, planKey: flags.plan, taskId: flags.task,
          kind: 'block', payload: { reason: flags.reason },
        })) });
    }
  } else if (argv[0] === 'add') {
    // Owner decision C (2026-12-05): a task is added only through `plan backchain --draft`, which names the downstream task that
    // needs its result and returns the draft findings. Every field `todo add` took has a place in a draft step.
    const named = argv.indexOf('--plan') >= 0 ? argv[argv.indexOf('--plan') + 1] : undefined;
    const planKey = isTodoIdentifier(named) ? named : '<key>';
    action = () => {
      throw new TodoStoreError('INPUT_INVALID', 'todo_add_retired', undefined, {
        pointer: 'todo add', plan_key: planKey === '<key>' ? null : planKey,
        next_action: `lattice plan backchain --template --plan ${planKey} --json (fill steps[]: before = the task that needs the result, task = {task_id, title, kind (task|bug), lane, phase_id, design_memo, done, reason, owns, reads}, after = upstream tasks), then lattice plan backchain --draft <file> --dry-run --json and without --dry-run to publish`,
      });
    };
  } else if (argv[0] === 'retire') {
    // 恒久除去（2026-08-29オーナー裁定）。planの形は変えず、状態遷移として工程を閉じる。
    const flags = matchFlagCommand(argv, ['retire'], TODO_FLAG_SPECS.retire);
    if (flags !== null && isTodoIdentifier(flags.plan) && isTodoIdentifier(flags.task)) {
      action = (repoRoot, { store } = {}) => retireTask({
        repoRoot, store, env, planKey: flags.plan, taskId: flags.task, reason: flags.reason,
      });
    }
  } else if (argv[0] === 'update') {
    const flags = matchFlagCommand(argv, ['update'], TODO_FLAG_SPECS.update);
    if (flags !== null && isTodoIdentifier(flags.plan) && isTodoIdentifier(flags.task)) {
      action = (repoRoot) => updateTask({ repoRoot, env, planKey: flags.plan, taskId: flags.task,
        title: flags.title, designMemo: flags['design-memo'], reason: flags.reason });
    }
  } else if (argv[0] === 'unblock') {
    const flags = matchFlagCommand(argv, ['unblock'], TODO_FLAG_SPECS.unblock);
    if (flags !== null && isTodoIdentifier(flags.plan) && isTodoIdentifier(flags.task)) {
      action = (repoRoot, { store } = {}) => mutateUnlessUnchanged({ repoRoot, env, store, planKey: flags.plan, taskId: flags.task,
        kind: 'unblock', action: () => mutate({
          repoRoot, env, planKey: flags.plan, taskId: flags.task,
          kind: 'unblock', payload: {},
        }) });
    }
  } else if (argv[0] === 'reopen') {
    const flags = matchFlagCommand(argv, ['reopen'], TODO_FLAG_SPECS.reopen);
    if (flags !== null && isTodoIdentifier(flags.plan) && isTodoIdentifier(flags.task)
      && (flags['override-reason'] === undefined
        || (typeof flags['override-reason'] === 'string' && flags['override-reason'].length > 0))) {
      action = (repoRoot) => reopenTask({
        repoRoot, env, planKey: flags.plan, taskId: flags.task,
        payload: {
          reason: flags.reason,
          override_reason: typeof flags['override-reason'] === 'string' ? flags['override-reason'] : null,
        },
      });
    }
  }
  if (action === null) {
    // 書込みの出力は常にJSONなので、`--json`は結果を変えない旗として受ける（seat契約）。
    // 読めなかった時だけ外して読み直すので、既に`--json`を文法に持つ命令は変わらない。
    const withoutJson = argv.filter((value) => value !== '--json');
    if (withoutJson.length < argv.length && writesTodoStore(withoutJson)) {
      return runTodoCli({ argv: atomicCommit ? [...withoutJson, '--commit-store'] : withoutJson,
        cwd, stdout, stderr, env, onInternalFailure });
    }
    const command = typeof argv[0] === 'string' ? argv[0] : null;
    if (command !== null && !TODO_COMMAND_NAMES.includes(command)) {
      return typedArgumentFailure(stderr, 'UNKNOWN_SUBCOMMAND', 'todo_subcommand_unknown', {
        command, available_commands: TODO_COMMAND_NAMES,
        next_action: 'lattice todo --help',
      }, guidanceContext(argv));
    }
    const argumentHelp = argv[0] === 'gantt' && argv[1] === 'serve'
      ? 'lattice todo gantt serve --help'
      : command === null ? 'lattice todo --help' : `lattice todo ${command} --help`;
    const explained = explainArgumentRefusal(argv);
    return typedArgumentFailure(stderr, 'INVALID_ARGUMENTS', 'todo_arguments_invalid',
      explained.rule === undefined ? { command, next_action: argumentHelp } : { command, ...explained },
      guidanceContext(argv));
  }
  if (atomicCommit && !supportsAtomicStoreCommit(argv)) {
    return atomicStoreCommitUnsupported(stderr, argv);
  }

  let repoRoot = null;
  try {
    repoRoot = resolveRepoRoot(cwd);
    // The commands that judge read HEAD as the base commit; an older chart without one gets it first.
    if (['start', 'independence'].includes(argv[0])) await ensureChartFirstCommit({ env, repoRoot });
    // Only a store write claims this terminal as the project's live source; see
    // `writesTodoStore`. This also keeps the pre-hook away from `verify`, whose
    // whole job is to diagnose a store too inconsistent for the pre-hook's own
    // `readTodoStoreStable` to read (2026-08-10 P0: `todo verify` was
    // unreachable for exactly the case it exists to diagnose).
    // F20: it runs after the write, which has just read the Store strictly; a refused write takes the
    // old path (its own Store read), so a readable Store is claimed and an unreadable one is not, as before.
    const claimsDashboard = writesTodoStore(argv);
    const before = changesChart(argv) ? await openNoticeView(repoRoot, env).catch(() => null) : null;
    let written;
    try {
      written = atomicCommit
        ? await commitTodoStoreMutation({ repoRoot, argv, action, env })
        // A store commit re-reads under its own locks, so it gets no pre-write Store.
        : await action(repoRoot, { store: before?.store ?? null });
    } catch (error) {
      if (scoped()) throw error;
      if (claimsDashboard) await ensureActiveProjectDashboard({ repoRoot, env, stderr });
      throw error;
    }
    if (claimsDashboard) await ensureActiveProjectDashboard({ repoRoot, env, stderr, written: true });
    // a7: a new 接続 edge enters the wait-graph slice now, so per-chart reads (K2/K3) name the link without scanning the root. Never throws.
    if (addsLink(argv)) await updateWaitGraphAfterCommit({ repoRoot, env });
    const post = {};
    const noticed = changesChart(argv) ? await withNotices(repoRoot, written, before, env, post) : written;
    const result = ['done', 'retire', 'reopen'].includes(argv[0]) ? await withWaiters(repoRoot, noticed, env, post) : noticed;
    if (result !== null) stdout.write(`${plainVerify ? verifyVerdictLine(result) : JSON.stringify(result)}\n`);
    if (!atomicCommit && revisesPlan(argv)) await carryIndependenceAfterRevision({ cwd });
    if (!atomicCommit && ['done', 'retire'].includes(argv[0]) && typeof result?.plan_key === 'string') {
      await settleRelations({ repoRoot, planKey: result.plan_key });
    }
    // Last step, after views, notices, pushes, relations and notes. A store commit is one commit of one command,
    // so it leaves the move to `todo archive --commit-store`.
    if (!atomicCommit && finishesWork(argv)) await archiveAfterFinish({ repoRoot, store: post.store ?? null, stderr });
    return 0;
  } catch (thrown) {
    const error = await archivedRefusal(thrown, { repoRoot, argv });
    if (scoped()) throw error;
    if (error instanceof TodoStoreError || (typeof error?.code === 'string'
      && error.detail !== null && typeof error.detail === 'object')) {
      return typedFailure(stderr, error, guidanceContext(argv, env));
    }
    // 漏れた`fetch failed`もTypeErrorで届く。呼び出し側の契約違反と答えず、内部故障として観測口へ渡す。
    if (error instanceof TypeError && cliFailureClass(error) !== 'transport') {
      return typedFailure(stderr, {
        code: 'CONTRACT_VIOLATION',
        message: error.message,
        detail: error.detail !== null && typeof error.detail === 'object' && !Array.isArray(error.detail)
          ? error.detail : undefined,
      }, guidanceContext(argv));
    }
    return failInternally(error);
  }
}

/**
 * bin: `plan create|revise` and a `plan backchain` publish are chart writes too. `run(stdout)` prints the result line; it comes back with the
 * notices the write opened (a store that did not exist before opens from none). Dry-runs and reads do not call this.
 */
export async function runNoticedWrite({ cwd, env, stdout, run }) {
  const repoRoot = resolveRepoRoot(cwd);
  // A chart with no Store yet is not read first: a read that creates its directories would make the first plan create's rename fail on Windows.
  const hasStore = repoRoot !== null && await lstat(path.join(repoRoot, '.lattice', 'todo', 'manifest.json')).then(() => true, () => false);
  const before = repoRoot === null ? null : hasStore ? await openNoticeView(repoRoot, env).catch(() => null) : { notices: [], store: null };
  let captured = '';
  const code = await run({ write(value) { captured += value; return true; } });
  const line = captured.trim();
  if (code !== 0 || repoRoot === null || line === '') { stdout.write(captured); return code; }
  let result;
  try { result = JSON.parse(line); } catch { stdout.write(captured); return code; }
  stdout.write(`${JSON.stringify(await withNotices(repoRoot, result, before, env))}\n`);
  return code;
}

export { TODO_FLAG_SPECS } from './todo-cli-flags.mjs';
export { resolveRepoRoot } from './todo-cli-core.mjs';
export { readEvidenceText, readNoteTextInput, readTestResultInput } from './todo-cli-input.mjs';
export { phaseAcceptanceStale } from './todo-cli-guidance.mjs';
export { rebindCarriedStarts, rebindStart } from './todo-cli-start.mjs';
export { declareOnAdd, declareTouches, parsePredecessorTarget } from './todo-cli-dependency.mjs';
export { carryIndependenceAfterRevision } from './todo-cli-independence.mjs';
export { ganttLiveHeadDigest, renderTodoGanttForProject } from './todo-cli-gantt.mjs';
export { createTodoGanttDisplayServing, startTodoGanttDisplayLive } from './todo-cli-gantt-serve.mjs';
