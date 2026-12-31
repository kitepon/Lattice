#!/usr/bin/env node

import { installPipeCloseGuard } from '../src/cli-stdio.mjs';
import { renderCliHelp } from '../src/cli-help.mjs';
import { installSqliteExperimentalWarningFilter } from '../src/sensor-node-runtime.mjs';
import packageJson from '../package.json' with { type: 'json' };

installPipeCloseGuard();

const operation = process.env.LATTICE_OPERATION_ID !== undefined || process.env.LATTICE_INVOCATION_ID !== undefined
  || (process.argv[2] === 'todo' && process.argv[3] === 'operation');
let args = withImpliedJson(process.argv.slice(2));
// 作業ディレクトリを読まないsurface。cwdが消えた席（閉じたworktree）からでも動かす。
const CWD_FREE_COMMANDS = new Set(['runtime-errors', 'bridge', 'hooks', 'setup', 'factory-diagnostics', 'charts', 'diagrams']);
// 内部故障の観測（下のobserveInternalFailure）が終わるのを、exit前に待つための置き場。
let pendingObservation = Promise.resolve();
installSqliteExperimentalWarningFilter();
const help = operation ? null : renderCliHelp(args);
// K8/K5 (a101, docs/architecture/dfd-charts-read.md): a host addresses a chart by project id; a Store-creating
// command makes it, and a failed run removes only the dir it made (below the dispatch).
let chartCreated = null;
let chartRefusal = null;
if (!operation && help === null && args[0] !== '--version' && !CWD_FREE_COMMANDS.has(args[0])
  && process.env.LATTICE_CHARTS_ROOT && process.env.LATTICE_PROJECT_ID) {
  const { enterAddressedChart } = await import('../src/chart-cli.mjs');
  try {
    const chart = await enterAddressedChart({ env: process.env, argv: args, cwd: workingDirectory() ?? '.' });
    args = chart.argv;
    chartCreated = chart.created;
    process.chdir(chart.dir);
  } catch (error) {
    chartRefusal = error;
  }
}

if (operation) {
  const { runOperationCli } = await import('../src/plan-operation-cli.mjs');
  process.exitCode = await runOperationCli(process.argv.slice(2), process.env, process.stdout, process.stderr);
} else if (help !== null) {
  process.stdout.write(help);
} else if (args.length === 1 && args[0] === '--version') {
  process.stdout.write(`${packageJson.version}\n`);
} else if (chartRefusal !== null) {
  process.stderr.write(`${JSON.stringify({ schema: 'lattice.cli_error.v2', code: chartRefusal?.code ?? 'INTERNAL_FAILURE',
    message: chartRefusal?.message ?? String(chartRefusal), detail: chartRefusal?.detail ?? null })}\n`);
  process.exitCode = 1;
} else if (!CWD_FREE_COMMANDS.has(args[0]) && workingDirectory() === null) {
  // 呼び出し元のcwdが削除済み（閉じたworktreeに残ったshell等）。`process.cwd()`のENOENTが
  // 各分岐で生のstackや内部故障（LATTICE.CLI_INTERNAL_FAILED）として漏れていた。製品の故障ではなく
  // 呼び出し環境の不備なので、観測せずtyped契約で原因と直し方を返す。
  process.stderr.write(`${JSON.stringify({
    schema: 'lattice.cli_error.v2', code: 'CWD_UNAVAILABLE',
    message: 'current working directory no longer exists',
    detail: { next_action: 'cd_to_existing_project_directory_then_retry' },
  })}\n`);
  process.exitCode = 1;
} else if (args[0] === 'diagrams') {
  const { runDiagramsCli } = await import('../src/diagram-store.mjs');
  process.exitCode = await runDiagramsCli({ argv: args, env: process.env, stdout: process.stdout, stderr: process.stderr });
} else if (args[0] === 'charts' || args[0] === 'chart') {
  const { runChartCli } = await import('../src/chart-cli.mjs');
  process.exitCode = await runChartCli({ argv: args, cwd: process.cwd(), env: process.env,
    stdout: process.stdout, stderr: process.stderr, created: chartCreated !== null });
} else if (args.length === 2 && args[0] === 'session-context' && args[1] === '--json') {
  const { runSessionContext } = await import('../src/project-cli.mjs');
  process.exitCode = await runSessionContext({
    cwd: process.cwd(), stdout: process.stdout, cliVersion: packageJson.version, env: process.env,
  });
} else if (args.length === 2 && args[0] === 'status' && args[1] === '--json') {
  const { projectStatusFailure, runProjectStatus } = await import('../src/project-cli.mjs');
  try {
    process.exitCode = await runProjectStatus({
      cwd: process.cwd(), stdout: process.stdout, cliVersion: packageJson.version, env: process.env,
    });
  } catch (error) {
    process.exitCode = projectStatusFailure({
      cwd: process.cwd(), stdout: process.stdout, cliVersion: packageJson.version, error,
    });
  }
} else if (args[0] === 'plan' && args[1] === 'create'
  && args[2] !== '--schema' && args[2] !== '--schema-version' && args[2] !== '--template') {
  const { matchFlagCommand } = await import('../src/todo-authoring-input.mjs');
  // --json is a no-op on this write: its output is JSON either way (a37).
  const spec = { known: ['input', 'serialization-reviewed', 'json'], required: ['input'],
    booleans: ['serialization-reviewed', 'json'] };
  const flags = matchFlagCommand(args, ['plan', 'create'], spec);
  if (flags === null) {
    // usage違反も欄（flag）・規則・直し方を返す（u05）。受け取った引数もdetailに残す。
    const { planArgumentFailure } = await import('../src/project-cli.mjs');
    process.exitCode = planArgumentFailure(process.stderr, args, spec);
  } else {
    const { projectCliFailure, runPlanCreate } = await import('../src/project-cli.mjs');
    try {
      process.exitCode = await noticedWrite(false, (stdout) => runPlanCreate({
        cwd: process.cwd(), inputRef: flags.input, stdout,
      }));
    } catch (error) {
      process.exitCode = projectCliFailure(process.stderr, error, { command: 'create', flags });
    }
  }
} else if (args.length === 4 && args[0] === 'plan' && args[1] === 'create'
  && args[2] === '--schema' && args[3] === '--json') {
  const { projectCliFailure, runPlanCreateSchema } = await import('../src/project-cli.mjs');
  try {
    process.exitCode = await runPlanCreateSchema({ stdout: process.stdout });
  } catch (error) {
    process.exitCode = projectCliFailure(process.stderr, error);
  }
} else if (args.length === 4 && args[0] === 'plan' && args[1] === 'create'
  && args[2] === '--template' && args[3] === '--json') {
  const { projectCliFailure, runPlanCreateTemplate } = await import('../src/project-cli.mjs');
  try {
    process.exitCode = await runPlanCreateTemplate({ stdout: process.stdout, cwd: process.cwd() });
  } catch (error) {
    process.exitCode = projectCliFailure(process.stderr, error);
  }
} else if (args.length === 5 && args[0] === 'plan' && args[1] === 'create'
  && args[2] === '--schema-version' && ['1', '2', '3', '4', '5', '6', '7'].includes(args[3]) && args[4] === '--json') {
  const { projectCliFailure, runPlanCreateSchema } = await import('../src/project-cli.mjs');
  try {
    process.exitCode = await runPlanCreateSchema({ stdout: process.stdout, version: Number(args[3]) });
  } catch (error) {
    process.exitCode = projectCliFailure(process.stderr, error);
  }
} else if (args.length === 4 && args[0] === 'plan' && args[1] === 'show'
  && typeof args[2] === 'string' && args[2].length > 0 && args[3] === '--json') {
  const { projectCliFailure, runPlanShow } = await import('../src/project-cli.mjs');
  try {
    process.exitCode = await runPlanShow({ cwd: process.cwd(), planKey: args[2], stdout: process.stdout });
  } catch (error) {
    process.exitCode = projectCliFailure(process.stderr, error);
  }
} else if (args.length === 4 && args[0] === 'plan' && args[1] === 'scope-review'
  && args[2] === '--schema' && args[3] === '--json') {
  const { runPlanScopeReviewSchema } = await import('../src/plan-scope-review.mjs');
  const { projectCliFailure } = await import('../src/project-cli.mjs');
  try {
    process.exitCode = await runPlanScopeReviewSchema({ stdout: process.stdout });
  } catch (error) {
    process.exitCode = projectCliFailure(process.stderr, error);
  }
} else if (args[0] === 'plan' && args[1] === 'scope-review') {
  // 引数違反も欄と直し方をtypedに返す（a22）。素の`plan scope-review`をusage文1行で落とさない。
  const { matchFlagCommand } = await import('../src/todo-authoring-input.mjs');
  const spec = { known: ['plan-input', 'review', 'json'], required: ['plan-input', 'review'], booleans: ['json'] };
  const flags = matchFlagCommand(args, ['plan', 'scope-review'], spec);
  // --json is optional: the output is JSON either way (a37).
  if (flags === null) {
    const { planArgumentFailure } = await import('../src/project-cli.mjs');
    process.exitCode = planArgumentFailure(process.stderr, args, spec);
  } else {
    const { runPlanScopeReview } = await import('../src/plan-scope-review.mjs');
    const { projectCliFailure } = await import('../src/project-cli.mjs');
    try {
      process.exitCode = await runPlanScopeReview({
        cwd: process.cwd(), planInputRef: flags['plan-input'], reviewRef: flags.review, stdout: process.stdout,
      });
    } catch (error) {
      process.exitCode = projectCliFailure(process.stderr, error, { command: 'scope-review', flags });
    }
  }
} else if (args.length === 4 && args[0] === 'plan' && args[1] === 'revise'
  && args[2] === '--schema' && args[3] === '--json') {
  const { planReviseSchema } = await import('../src/plan-revise.mjs');
  const { projectCliFailure } = await import('../src/project-cli.mjs');
  try {
    process.stdout.write(`${JSON.stringify(await planReviseSchema())}\n`);
    process.exitCode = 0;
  } catch (error) {
    process.exitCode = projectCliFailure(process.stderr, error);
  }
} else if (args[0] === 'plan' && args[1] === 'revise') {
  const { matchFlagCommand } = await import('../src/todo-authoring-input.mjs');
  const spec = {
    known: ['plan', 'input', 'dry-run', 'json'], required: ['input'], booleans: ['dry-run', 'json'],
  };
  const flags = matchFlagCommand(args, ['plan', 'revise'], spec);
  if (flags === null || flags.json !== true) {
    const { planArgumentFailure } = await import('../src/project-cli.mjs');
    process.exitCode = planArgumentFailure(process.stderr, args, spec);
  } else {
    const { runPlanRevise } = await import('../src/plan-revise.mjs');
    const { projectCliFailure } = await import('../src/project-cli.mjs');
    try {
      process.exitCode = await noticedWrite(flags['dry-run'] === true, (stdout) => runPlanRevise({ cwd: process.cwd(),
        inputRef: flags.input, planKey: flags.plan, dryRun: flags['dry-run'] === true, stdout, env: process.env }));
      if (process.exitCode === 0 && flags['dry-run'] !== true) {
        await (await import('../src/todo-cli.mjs')).carryIndependenceAfterRevision({ cwd: process.cwd() });
      }
    } catch (error) {
      process.exitCode = projectCliFailure(process.stderr, error, { command: 'revise', flags });
    }
  }
} else if (args.length === 4 && args[0] === 'plan' && args[1] === 'backchain'
  && args[2] === '--schema' && args[3] === '--json') {
  const { backchainSchema } = await import('../src/plan-backchain.mjs');
  const { projectCliFailure } = await import('../src/project-cli.mjs');
  try {
    process.stdout.write(`${JSON.stringify(await backchainSchema())}\n`);
    process.exitCode = 0;
  } catch (error) {
    process.exitCode = projectCliFailure(process.stderr, error);
  }
} else if (args[0] === 'plan' && args[1] === 'backchain') {
  const { matchFlagCommand } = await import('../src/todo-authoring-input.mjs');
  // One entry, three inputs: a finished chain (--input), a goal-side draft (--draft), or the draft skeleton (--template).
  const spec = args.includes('--template') ? {
    known: ['template', 'plan', 'json'], required: [], booleans: ['template', 'json'],
  } : args.includes('--draft') ? {
    known: ['draft', 'dry-run', 'json'], required: ['draft'], booleans: ['dry-run', 'json'],
  } : {
    known: ['input', 'dry-run', 'json'], required: ['input'],
    booleans: ['dry-run', 'json'],
  };
  const flags = matchFlagCommand(args, ['plan', 'backchain'], spec);
  if (flags === null || flags.json !== true) {
    const { planArgumentFailure } = await import('../src/project-cli.mjs');
    process.exitCode = planArgumentFailure(process.stderr, args, spec);
  } else {
    const { runPlanBackchain } = await import('../src/plan-backchain.mjs');
    const { projectCliFailure } = await import('../src/project-cli.mjs');
    try {
      process.exitCode = flags.template === true
        ? await (await import('../src/plan-backchain.mjs')).runPlanBackchainTemplate({
          cwd: process.cwd(), planKey: flags.plan ?? null, stdout: process.stdout })
        : await noticedWrite(flags['dry-run'] === true, (stdout) => runPlanBackchain({
          cwd: process.cwd(), inputRef: flags.input ?? null, draftRef: flags.draft ?? null,
          dryRun: flags['dry-run'] === true, stdout, env: process.env,
        }));
      // A published draft/chain revision is a new plan version like `plan revise`: the independence record is carried onto it.
      if (process.exitCode === 0 && flags['dry-run'] !== true && flags.template !== true) {
        await (await import('../src/todo-cli.mjs')).carryIndependenceAfterRevision({ cwd: process.cwd() });
      }
    } catch (error) {
      process.exitCode = projectCliFailure(process.stderr, error, { command: 'backchain', flags });
    }
  }
} else if (args.length === 2 && args[0] === 'factory-diagnostics' && args[1] === '--json') {
  const { buildFactoryDiagnostics } = await import('../src/factory-diagnostics.mjs');
  const diagnostics = await buildFactoryDiagnostics();
  process.stdout.write(`${JSON.stringify(diagnostics)}\n`);
  process.exitCode = diagnostics.overall === 'ok' ? 0 : 1;
} else if (args[0] === 'sensor') {
  const { runSensorCli } = await import('../src/sensor-cli.mjs');
  process.exitCode = await runSensorCli({
    argv: args.slice(1), stdout: process.stdout, stderr: process.stderr,
  });
} else if (args[0] === 'runtime-errors') {
  process.exitCode = await runRuntimeErrorsCli(args.slice(1));
} else if (args[0] === 'todo') {
  const { runTodoCli } = await import('../src/todo-cli.mjs');
  process.exitCode = await runTodoCli({
    argv: args.slice(1),
    cwd: process.cwd(),
    stdout: process.stdout,
    stderr: process.stderr,
    onInternalFailure: (error, commandKind) => observeInternalFailure(error, commandKind),
  });
  await pendingObservation;
} else if (args[0] === 'bridge') {
  const { runBridgeCli } = await import('../src/bridge-cli.mjs');
  process.exitCode = await runBridgeCli({
    argv: args.slice(1), stdout: process.stdout, stderr: process.stderr, env: process.env,
  });
} else if (args[0] === 'setup') {
  const { runSetupCli } = await import('../src/setup-cli.mjs');
  process.exitCode = await runSetupCli({ argv: args.slice(1), stdout: process.stdout });
} else if (args[0] === 'hooks') {
  const { runHooksCli } = await import('../src/hooks-cli.mjs');
  process.exitCode = await runHooksCli({
    argv: args.slice(1), stdout: process.stdout, stdin: process.stdin, env: process.env,
  });
} else {
  try {
    const { runRuntimeCli } = await import('../src/runtime-cli.mjs');
    process.exitCode = await runRuntimeCli({
      argv: args,
      cwd: process.cwd(),
      stdout: process.stdout,
      stderr: process.stderr,
    });
  } catch (error) {
    // typed契約（cli_error.v2＋exit 1/2）の外へ漏れた例外＝内部故障。opt-in時のみ観測を残す。
    const { cliCommandKind } = await import('../src/cli-command-kind.mjs');
    observeInternalFailure(error, cliCommandKind(args));
    await pendingObservation;
    // **理由を捨てない。** 型名だけでは、何が起きたかを追う手段が無い——実際、seam解決の
    // `witness_set_invalid`はAPIを直接叩くまで見えなかった。typed契約の外へ漏れたこと自体は
    // 内部故障だが、漏れた中身は残す。
    process.stderr.write(`${JSON.stringify({
      schema: 'lattice.cli_error.v2', code: 'INTERNAL_FAILURE',
      message: error?.constructor?.name ?? 'Error',
      detail: {
        reason: typeof error?.message === 'string' && error.message.length > 0
          ? error.message.slice(0, 2_048) : null,
        error_detail: error?.detail ?? null,
      },
    })}\n`);
    process.exitCode = 1;
  }
}

await pendingObservation;
// A dry-run that made the chart only to preview a new-plan draft leaves nothing behind either.
if (chartCreated !== null && ((process.exitCode ?? 0) !== 0 || args.includes('--dry-run'))) {
  // shortcut: an exception that escapes the dispatch skips this removal; every branch above returns a typed exit.
  const { rm } = await import('node:fs/promises');
  process.chdir(process.env.LATTICE_CHARTS_ROOT);
  await rm(chartCreated, { recursive: true, force: true });
}
if (!operation) await scheduleRuntimeErrorReport();

/**
 * 未受領のruntime error記録を、切り離した子processで送らせる（ADR 0193）。このCLIの応答は待たせない。
 * 送信を有効にしていない端末では、設定fileの有無を1回見るだけで終わる。hookは打鍵ごとに走るので見ない。
 */
async function scheduleRuntimeErrorReport() {
  // `reporting verify`の直後は送らない。受け口は1分に1回まで受けるので、続けて送ると断られる。
  if (help !== null || args[0] === '--version' || args[0] === 'hooks'
    || (args[0] === 'runtime-errors' && (args[1] === 'report' || (args[1] === 'reporting' && args[2] === 'verify')))) return;
  try {
    const { runtimeErrorReportingEnabled } = await import('../src/runtime-errors.mjs');
    if (!runtimeErrorReportingEnabled()) return;
    const { runtimeErrorAutoReportDue } = await import('../src/runtime-error-reporting.mjs');
    if (!runtimeErrorAutoReportDue()) return;
    const { spawn } = await import('node:child_process');
    const { tmpdir } = await import('node:os');
    const { fileURLToPath } = await import('node:url');
    spawn(process.execPath, [fileURLToPath(import.meta.url), 'runtime-errors', 'report', '--auto', '--json'],
      { cwd: tmpdir(), detached: true, stdio: 'ignore', windowsHide: true }).unref();
  } catch { /* 送信の予約に失敗しても、打たれたcommandの結果は変えない。 */ }
}

// typed契約の外へ漏れた例外を、opt-inのruntime error記録へ残す。どの面で・どの種類の例外で
// 落ちたかを固定語彙の分類（safe_context）で添える——error_codeだけでは原因を追えなかった。
// 取消は記録せず、通信の失敗が漏れたものは内部故障と別の記録になる（ADR 0196）。
function observeInternalFailure(error, commandKind) {
  pendingObservation = import('../src/runtime-errors.mjs').then(({ observeEscapedCliFailure }) => {
    observeEscapedCliFailure({ error, commandKind, version: packageJson.version });
  }).catch(() => {});
}

// These commands only ever print JSON, so a missing --json is implied (a20, a24). Plan writes are
// (revise, backchain) implied only once --input carries a value, so a missing --input is still named as such.
function withImpliedJson(argv) {
  if (argv.includes('--json') || argv.includes('--help') || argv.includes('-h')) return argv;
  const [command, sub] = argv;
  const bare = !argv.some((word) => word.startsWith('-'));
  const input = Math.max(argv.indexOf('--input'), argv.indexOf('--draft'));
  const implied = (bare && argv.length === 1 && (command === 'status' || command === 'session-context'))
    || (bare && argv.length === 3 && command === 'plan' && sub === 'show')
    || (bare && command === 'sensor' && (sub === 'init' || sub === 'sync') && argv.length <= 3)
    || (command === 'sensor' && (sub === 'diff' || sub === 'resolve' || sub === 'touched'))
    || (command === 'plan' && sub === 'backchain' && argv.includes('--template'))
    || (command === 'plan' && (sub === 'revise' || sub === 'backchain')
      && input > 1 && typeof argv[input + 1] === 'string' && !argv[input + 1].startsWith('-'));
  return implied ? [...argv, '--json'] : argv;
}

// i2: a chart write made outside `todo ...` returns the notices it opened like every other write (dfd-finding-handoff).
async function noticedWrite(read, run) {
  if (read) return run(process.stdout);
  const { runNoticedWrite } = await import('../src/todo-cli.mjs');
  return runNoticedWrite({ cwd: process.cwd(), env: process.env, stdout: process.stdout, run });
}

function workingDirectory() {
  try {
    return process.cwd();
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

// `enable`の署名者の指定: `--key-id <id> [--signer-cwd <dir>] [--url <url>] -- <署名者argv...>`。key-idとargvは対で、
// どちらも無ければ今の署名者を引き継ぐ。形の違いは null（usage）。
function reportingChange(flags) {
  const dash = flags.indexOf('--');
  const head = dash < 0 ? flags : flags.slice(0, dash);
  const command = dash < 0 ? [] : flags.slice(dash + 1);
  const values = {};
  for (let index = 0; index < head.length; index += 2) {
    if (head[index + 1] === undefined || !['--key-id', '--signer-cwd', '--url'].includes(head[index])) return null;
    values[head[index]] = head[index + 1];
  }
  if ((values['--key-id'] === undefined) !== (command.length === 0)) return null;
  if (values['--key-id'] === undefined && values['--signer-cwd'] !== undefined) return null;
  return { ...(values['--key-id'] !== undefined && { signer: { key_id: values['--key-id'], command, cwd: values['--signer-cwd'] ?? null } }),
    ...(values['--url'] !== undefined && { url: values['--url'] }) };
}

async function runRuntimeErrorsCli(rest) {
  const runtimeErrors = await import('../src/runtime-errors.mjs');
  const usage = () => {
    process.stderr.write(`${JSON.stringify({ schema: 'lattice.cli_error.v2', code: 'USAGE', message: 'usage: lattice runtime-errors <snapshot [--after-cursor N] [--limit N]|ack <cursor>|diagnostics|resolve <fingerprint>|reopen <fingerprint>|compact|report|reporting <status|enable [--key-id <id> [--signer-cwd <dir>] [--url <url>] -- <signer argv...>]|disable|verify>> --json' })}\n`);
    return 2;
  };
  const options = { version: packageJson.version };
  if (rest.at(-1) !== '--json') return usage();
  const words = rest.slice(0, -1);
  try {
    let result;
    if (words[0] === 'snapshot') {
      let afterCursor = 0;
      let limit = 256;
      const flags = words.slice(1);
      while (flags.length > 0) {
        const flag = flags.shift();
        const raw = flags.shift();
        if (raw === undefined || !/^\d+$/.test(raw)) return usage();
        if (flag === '--after-cursor') afterCursor = Number(raw);
        else if (flag === '--limit') limit = Number(raw);
        else return usage();
      }
      result = runtimeErrors.runtimeErrorsSnapshot(afterCursor, limit, options);
    } else if (words[0] === 'ack' && words.length === 2 && /^\d+$/.test(words[1])) {
      result = runtimeErrors.acknowledgeRuntimeErrors(Number(words[1]), options);
    } else if (words[0] === 'diagnostics' && words.length === 1) {
      result = runtimeErrors.runtimeErrorsDiagnostics(options);
    } else if ((words[0] === 'resolve' || words[0] === 'reopen') && words.length === 2) {
      result = runtimeErrors.setRuntimeErrorStatus(words[1], words[0] === 'resolve' ? 'resolved' : 'open', options);
    } else if (words[0] === 'compact' && words.length === 1) {
      result = runtimeErrors.compactRuntimeErrors(options);
    } else if (words[0] === 'reporting' && words.length === 2 && words[1] === 'verify') {
      // 空の報告を1通送って経路を確かめる。受領まで確かめられた時だけexit 0。
      const reporting = await import('../src/runtime-error-reporting.mjs');
      result = await reporting.verifyRuntimeErrorReporting(options);
      process.stdout.write(`${JSON.stringify(result)}\n`);
      return result.outcome === 'verified' ? 0 : 1;
    } else if (words[0] === 'reporting' && (words[1] === 'enable' || (words.length === 2 && ['status', 'disable'].includes(words[1])))) {
      const reporting = await import('../src/runtime-error-reporting.mjs');
      const change = words[1] === 'enable' ? reportingChange(words.slice(2)) : {};
      if (change === null) return usage();
      result = words[1] === 'status' ? reporting.runtimeErrorReportingStatus(options)
        : reporting.setRuntimeErrorReporting(words[1] === 'enable', options, change);
    } else if (words[0] === 'report' && (words.length === 1 || (words.length === 2 && words[1] === '--auto'))) {
      // 送れなかった時も結果は1行で返す。受領まで済んだ時と、送るものが無い時だけexit 0。
      const reporting = await import('../src/runtime-error-reporting.mjs');
      result = await reporting.reportRuntimeErrors({ ...options, auto: words.length === 2 });
      process.stdout.write(`${JSON.stringify(result)}\n`);
      return ['delivered', 'nothing_pending'].includes(result.outcome) ? 0 : 1;
    } else {
      return usage();
    }
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`${JSON.stringify({ schema: 'lattice.cli_error.v2', code: 'RUNTIME_ERRORS_FAILED', message: error?.message ?? 'unknown' })}\n`);
    return 1;
  }
}
