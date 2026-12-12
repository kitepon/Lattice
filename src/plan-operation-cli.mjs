import path from 'node:path';
import { realpath } from 'node:fs/promises';
import { enterAddressedChart } from './chart-cli.mjs';
import { isTodoIdentifier } from './todo-contracts.mjs';
import { matchFlagCommand, todoActorAgents, readAuthoringJsonFile, repairAuthoringArtifact } from './todo-authoring-input.mjs';
import { identifierFromRepoRoot, runPlanCreate } from './project-cli.mjs';
import { runPlanBackchain } from './plan-backchain.mjs';
import { TODO_FLAG_SPECS, parsePredecessorTarget, resolveRepoRoot, readNoteTextInput, readEvidenceText,
  readTestResultInput, runTodoCli, runNoticedWrite, carryIndependenceAfterRevision } from './todo-cli.mjs';
import { admitTodoOperation, finishTodoOperation, readTodoOperation, TodoStoreError } from './todo-store.mjs';
import { fingerprint, runWinner, target } from './plan-operation.mjs';

function requireContext(valid, code = 'OPERATION_CONTEXT_INVALID') {
  if (!valid) throw new TodoStoreError(code, 'operation_context_invalid');
}

function taskCommand(argv, projectId) {
  const head = argv.slice(0, argv[0] === 'predecessor' ? 2 : 1);
  const key = head.join(' ');
  requireContext(['note', 'done', 'start', 'retire', 'retract', 'predecessor add', 'predecessor remove'].includes(key));
  const flags = matchFlagCommand(argv.filter((word) => word !== '--json'), head, TODO_FLAG_SPECS[key]);
  requireContext(flags && !flags.rebind && isTodoIdentifier(flags.plan)
    && ((key === 'note' && flags.task === undefined) || isTodoIdentifier(flags.task)));
  const { plan, task, after, ...args } = flags;
  const targets = [target(plan, task)];
  if (after) {
    const edge = parsePredecessorTarget(after, projectId);
    requireContext(edge?.sameChart);
    targets[0].role = 'successor';
    targets.push(target(edge.planKey, edge.taskId, 'predecessor'));
  }
  return { action: 'todo ' + key, targets, args, input: null };
}

async function planCommand(argv, root) {
  const create = argv[1] === 'create';
  requireContext(create || argv[1] === 'backchain');
  const flags = matchFlagCommand(argv, argv.slice(0, 2), {
    known: create ? ['input', 'serialization-reviewed', 'json'] : ['input', 'draft', 'json'],
    booleans: ['serialization-reviewed', 'json'],
  });
  requireContext(flags && (flags.input === undefined) !== (flags.draft === undefined));
  const { json, draft, input: file, ...args } = flags;
  const ref = draft ?? file;
  requireContext(typeof ref === 'string');
  const input = await readAuthoringJsonFile(root, ref, { raw: true });
  const key = input?.plan_key;
  requireContext(isTodoIdentifier(key));
  const targets = [target(key)];
  if (create) {
    for (const task of input.tasks ?? []) targets.push(target(key, task.task_id));
  } else {
    requireContext(input.schema === 'lattice.plan_draft.v1');
    if (input.final?.task?.task_id) targets.push(target(key, input.final.task.task_id, 'final'));
    for (const step of input.steps ?? []) if (step.task?.task_id) targets.push(target(key, step.task.task_id));
  }
  return { action: 'plan ' + argv[1], targets, args, input, ref };
}

async function dispatch(ctx, argv, cwd, stdout, stderr, env) {
  if (argv[0] === 'todo') {
    return runTodoCli({ argv: argv.slice(1), cwd, env, stdout, stderr });
  }
  const inputValue = repairAuthoringArtifact(ctx.input);
  const code = await runNoticedWrite({ cwd, env, stdout, run: (out) => argv[1] === 'create'
    ? runPlanCreate({ cwd, env, stdout: out, inputValue, inputRef: ctx.ref })
    : runPlanBackchain({ cwd, env, stdout: out, inputValue, draftRef: ctx.ref }) });
  if (!code && argv[1] === 'backchain') await carryIndependenceAfterRevision({ cwd });
  return code;
}

export async function runOperationCli(argv, env, stdout, stderr) {
  const { LATTICE_OPERATION_ID: operationId, LATTICE_INVOCATION_ID: invocationId } = env;
  delete env.LATTICE_OPERATION_ID;
  delete env.LATTICE_INVOCATION_ID;
  const print = (receipt) => { stdout.write(JSON.stringify(receipt) + '\n'); return 0; };
  try {
    requireContext(!argv.includes('--commit-store'), 'OPERATION_COMMIT_STORE_UNSUPPORTED');
    const lookup = argv.length === 4 && argv.join(' ') === 'todo operation show --json';
    const actor = todoActorAgents(env).agent;
    requireContext(actor === 'owner' && (env.LATTICE_TODO_ACTOR_AGENT === actor || env.LATTICE_SEAT_ID === actor)
      && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(operationId)
      && (lookup ? invocationId === undefined : invocationId?.trim()));
    const cwd = process.cwd();
    const addressed = env.LATTICE_CHARTS_ROOT && env.LATTICE_PROJECT_ID;
    let repoRoot = addressed ? path.resolve(env.LATTICE_CHARTS_ROOT, addressed) : resolveRepoRoot(cwd);
    const projectId = addressed || identifierFromRepoRoot(repoRoot, 'project');
    requireContext(isTodoIdentifier(projectId));
    if (lookup) {
      if (addressed) {
        try {
          const chart = await enterAddressedChart({ argv, cwd, env });
          repoRoot = await realpath(chart.dir);
        } catch (error) { if (error.code !== 'CHART_NOT_FOUND') throw error; }
      }
      return print(await readTodoOperation({ repoRoot, projectId, actor, operationId }));
    }
    requireContext(argv[0] === 'todo' || argv[0] === 'plan');
    const ctx = argv[0] === 'todo' ? taskCommand(argv.slice(1), projectId)
      : await planCommand(argv, addressed ? cwd : repoRoot);
    if (addressed) {
      const chart = await enterAddressedChart({ env, argv, cwd, draftInput: ctx.input });
      argv = chart.argv;
      repoRoot = await realpath(chart.dir);
      requireContext(resolveRepoRoot(repoRoot) === repoRoot);
    }
    const scope = { repoRoot, projectId, actor, operationId };
    const texts = new Map();
    for (const [flag, read] of [['input', readNoteTextInput], ['evidence', readEvidenceText], ['test-result', readTestResultInput]]) {
      const ref = ctx.args[flag];
      if (ref === undefined) continue;
      const absolute = addressed && flag === 'input' ? path.resolve(cwd, ref) : ref;
      const value = await read(repoRoot, absolute);
      texts.set(absolute, value);
      if (flag !== 'test-result') {
        requireContext(ctx.args.message === undefined);
        delete ctx.args[flag];
        ctx.args.message = value;
      } else ctx.args[flag] = value;
    }
    const { handle, receipt } = await admitTodoOperation(scope, {
      invocationId, fingerprint: fingerprint({ ...scope, ...ctx }),
    });
    if (!handle) return print(receipt);
    const binding = { handle, action: ctx.action, targets: ctx.targets, texts };
    let code;
    let outcome = 'incomplete';
    try {
      code = await runWinner(binding, () => dispatch(ctx, argv, repoRoot, stdout, { write() {} }, env));
      outcome = code ? 'refused' : binding.requiredEffects?.length ? 'committed' : 'noop';
    } catch (error) {
      if (error instanceof TodoStoreError && ['TODO_TRANSITION_REFUSED', 'INPUT_INVALID', 'NOTE_TASK_NOT_FOUND',
        'DEPENDENCY_INVALID', 'DEPENDENCY_CYCLE', 'PLAN_BACKCHAIN_INVALID'].includes(error.code)) outcome = 'refused';
      throw error;
    } finally {
      await finishTodoOperation(handle, outcome);
    }
    if (code) stderr.write(JSON.stringify({ schema: 'lattice.cli_error.v2', code: 'INVALID_ARGUMENTS',
      message: 'operation_invalid', detail: {} }) + '\n');
    return code;
  } catch (error) {
    const code = error instanceof TodoStoreError ? error.code : 'OPERATION_UNAVAILABLE';
    const { revision_applied, revision_digest, plan_version } = error.detail ?? {};
    stderr.write(JSON.stringify({ schema: 'lattice.cli_error.v2', code, message: code,
      detail: { revision_applied, revision_digest, plan_version } }) + '\n');
    return 1;
  }
}
