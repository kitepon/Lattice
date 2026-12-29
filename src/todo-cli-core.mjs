import { publicRefusalCode, withRefusalGuidance } from './cli-refusal-guidance.mjs';
import { gitSync } from './git-process.mjs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parseFlagMap, todoActorAgents } from './todo-authoring-input.mjs';
import { TodoStoreError } from './todo-store.mjs';

const CLI_ERROR_SCHEMA = 'lattice.cli_error.v2';

export const DEFAULT_GANTT_SCOPE = 'live';

export const MAX_NOTE_INPUT_BYTES = 16_384;

/** `todo done` without --message records this text. */
export const DONE_WITHOUT_MESSAGE = '証拠の指定なしで完了した。\n';

/**
 * `revise` / `revise-set` / `revise-phase` / `migrate`が配布する名前付き入力契約のJSON
 * Schemaを読む入口。受理するartifact版すべての列挙ではない（`project-cli.mjs`の`runPlanCreateSchema`と同じ作法）。
 *
 * schemaを取る手段がCLIに無いと、AIはsrcを読んで必須keyを数えるしかなくなる
 * （実運用で`phase_todo_revision.v3`の必須12 keyを試行錯誤で当てた）。storeは読まない
 * ——`plan create --schema`と同じく決定的な出力・exit 0にする。
 */
export const TODO_SCHEMA_COMMANDS = Object.freeze({
  revise: { title: 'lattice.todo_revision.v2', file: 'lattice.todo_revision.v2.schema.json' },
  'revise-set': { title: 'lattice.todo_revision_set.v3', file: 'lattice.todo_revision_set.v3.schema.json' },
  'revise-phase': {
    title: 'lattice.phase_todo_revision.v3', file: 'lattice.phase_todo_revision.v3.schema.json',
  },
  migrate: { title: 'lattice.todo_extraction.v4', file: 'lattice.todo_extraction.v4.schema.json' },
  structure: {
    title: 'lattice.todo_structure_set.v1', file: 'lattice.todo_structure_set.v1.schema.json',
  },
  // a32: the witness route's two inputs, so a seat that chose `--set witness` can find their shape.
  'independence witness scaffold': {
    title: 'lattice.todo_witness_draft.v2', file: 'lattice.todo_witness_draft.v2.schema.json',
  },
  'independence compile': { title: 'lattice.todo_witness_set.v5', file: 'lattice.todo_witness_set.v5.schema.json' },
});

const witnessTemplateCommand = (planKey) => `lattice todo independence witness scaffold --template --plan ${planKey}`;

const WITNESS_DRAFT_SCHEMA_COMMAND = 'lattice todo independence witness scaffold --schema --json';

/** a32: where a witness set comes from: the template, filled, through scaffold (which adds digest and observations). */
export const witnessRoute = (planKey) => `Start from \`${witnessTemplateCommand(planKey)}\` (draft shape: \`${WITNESS_DRAFT_SCHEMA_COMMAND}\`),`
  + ` fill each task's owns/reads/writes, then run \`lattice todo independence witness scaffold --plan ${planKey} --input <draft>\`;`
  + ' it writes the witness set that `independence compile` reads (shape: `lattice todo independence compile --schema --json`).';

export async function runTodoSchemaCommand(command, stdout) {
  const spec = TODO_SCHEMA_COMMANDS[command];
  const schemaUrl = new URL(`../docs/schemas/${spec.file}`, import.meta.url);
  const schema = JSON.parse(await readFile(schemaUrl, 'utf8'));
  if (schema?.title !== spec.title) throw new TypeError(`bundled ${command} schema invalid`);
  stdout.write(`${JSON.stringify(schema)}\n`);
}

export function typedFailure(stderr, error, context = {}) {
  const payload = {
    schema: CLI_ERROR_SCHEMA,
    code: publicRefusalCode(error.code, error.detail?.reason),
    message: error.message,
    detail: withRefusalGuidance(error, context),
  };
  stderr.write(`${JSON.stringify(payload)}\n`);
  return 1;
}

/** What the printers need to name a concrete repair: the command and the --plan/--task the caller typed. */
export function guidanceContext(argv, env = {}) {
  const { flags } = parseFlagMap(argv.slice(1));
  return {
    family: 'todo',
    command: typeof argv[0] === 'string' ? argv[0] : null,
    plan: typeof flags.plan === 'string' ? flags.plan : undefined,
    task: typeof flags.task === 'string' ? flags.task : undefined,
    flags,
    // a36: who this seat is now and was before LATTICE_SEAT_ID, so a start refusal can name its own old start.
    actors: todoActorAgents(env),
  };
}

/**
 * An error that reached here is, by definition, one none of the typed
 * TodoStoreError/TypeError branches recognized — the one case where the
 * caller most needs to know *what actually happened*. Collapsing it to just
 * the constructor name (`{code:'INTERNAL_FAILURE',message:'Error'}`) was
 * itself a diagnosability defect: a crashed `todo start` produced exactly
 * that content-free payload, and the only way to find the real cause
 * (`manifest_journal_head_mismatch`) was importing todo-store.mjs directly
 * and calling readTodoStore() by hand (2026-08-10 P0). The actual message
 * and a short stack excerpt cost nothing to include — this is a local CLI's
 * own stderr, not a response surface with an untrusted audience.
 */
export function internalFailure(stderr, error) {
  const constructorName = error?.constructor?.name ?? 'Error';
  const message = typeof error?.message === 'string' && error.message.length > 0
    ? error.message : constructorName;
  const detail = { error_name: constructorName };
  if (typeof error?.stack === 'string' && error.stack.length > 0) {
    detail.stack_excerpt = error.stack.split('\n').slice(0, 6).join('\n');
  }
  return typedFailure(stderr, { code: 'INTERNAL_FAILURE', message, detail });
}

export function typedArgumentFailure(stderr, code, message, detail, context = {}) {
  const payload = {
    schema: CLI_ERROR_SCHEMA, code, message,
    detail: withRefusalGuidance({ code, message, detail }, context),
  };
  stderr.write(`${JSON.stringify(payload)}\n`);
  return 2;
}

export function supportsAtomicStoreCommit(argv) {
  const command = argv[0];
  if (command === 'note') return argv[1] !== 'list';
  if (command === 'independence') {
    return argv[1] === 'mode'
      || (argv[1] === 'witness' && ['migrate', 'scaffold', 'declare'].includes(argv[2]) && !argv.includes('--template'));
  }
  if (command === 'snapshot') return argv[1] === '--rebuild';
  if (command === 'migrate') return !argv.includes('--dry-run') && !argv.includes('--schema');
  if (['revise', 'split', 'revise-set', 'revise-phase', 'start', 'retract', 'cause', 'block',
    'unblock', 'retire', 'done', 'reopen', 'update', 'add', 'function-split'].includes(command)) return true;
  if (command === 'phase') return argv[1] !== 'status';
  if (command === 'archive') return !['list', 'export'].includes(argv[1]);
  return false;
}

export function atomicStoreCommitUnsupported(stderr, argv) {
  return typedArgumentFailure(stderr, 'STORE_COMMIT_UNSUPPORTED',
    'todo_command_does_not_mutate_only_the_store', {
      command: argv.slice(0, 3),
      next_action: 'remove_--commit-store_or_use_a_supported_todo_write_command',
    }, guidanceContext(argv));
}

export function resolveRepoRoot(cwd) {
  try {
    // gitはWindowsでもforward slashを返すため、OS nativeへ正規化する（runtime-cliと同じ規律）。
    // trimは末尾空白のrepo rootを改変するのでnewlineだけを剥がす。
    return path.resolve(gitSync(['rev-parse', '--show-toplevel'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).replace(/\r?\n$/u, ''));
  } catch {
    throw new TodoStoreError('REPO_UNRESOLVED', 'git_toplevel_unresolved', 'cwdのgit toplevelを解決できない', {
      next_action: 'cd into the project repository, or run `git init` there first',
    });
  }
}
