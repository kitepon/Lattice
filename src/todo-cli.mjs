import { publication, scoped, resolvedText } from './plan-operation.mjs';
import {
  createTodoReadiness, listAllTodoConnections, listTodoConnections, retireStateConflict, validateProspectiveEvent,
} from './todo-readiness.mjs';
import { cliCommandKind } from './cli-command-kind.mjs';
import { cliFailureClass } from './cli-failure-class.mjs';
import { FLAG_PLACEHOLDER, publicRefusalCode, withRefusalGuidance } from './cli-refusal-guidance.mjs';
import { readTaskBackchainContext } from './plan-backchain.mjs';
import { auditPendingNextCommands, phaseAuditRequired } from './todo-audit-pending.mjs';
import { gitSpawn, gitSync } from './git-process.mjs';
import { createHash } from 'node:crypto';
import {
  lstat, mkdir, readdir, readFile, realpath, writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  explainFlagCommand,
  isAuthoringPathToken,
  matchFlagCommand,
  parseFlagMap,
  readAuthoringJsonFile,
  repairAuthoringArtifact,
  resolveAuthoringInputPath,
  resolveTodoActor,
  todoActorAgents,
} from './todo-authoring-input.mjs';

import {
  TODO_COORDINATION_MODES,
  TODO_DESIGN_MEMO_PROMPT,
  TODO_TEST_RESULT_CONTRACT_ID,
  canonicalizeTodoArtifact,
  digestTodoArtifact,
  explainTodoDesignMemo,
  isTodoDigest,
  isTodoDesignMemo,
  isTodoIdentifier,
  isTodoRef,
  isTodoTestResult,
  todoSelfDigest,
  todoTaskPin,
} from './todo-contracts.mjs';
import {
  adoptTodoDashboardActivity,
  ensureTodoDashboardActivity,
  removeTodoDashboardProject,
  stopTodoDashboardDaemon,
} from './todo-dashboard-registry.mjs';
import { readProjectExternalPane, readRegisteredProjectId, resolveProjectIdentity } from './project-identity.mjs';
import { layoutTodoGantt } from './todo-gantt-layout.mjs';
import { TODO_GANTT_SCOPES } from './todo-gantt-scope.mjs';
import { loadTodoGanttPresentation, projectTodoGanttPresentation } from './todo-gantt-presentation.mjs';
import { loadTodoStructurePresentation } from './todo-structure-presentation.mjs';
import {
  GANTT_DISPLAY_REVALIDATE_MS,
  createTodoGanttDisplayReader, degradedBannerHtml, displayHeadDigest, displayResultBinding,
  emptyStateHtml, projectUnverifiedStore, unregisteredProjectId,
} from './todo-gantt-display.mjs';
import {
  appendTodoEvent,
  appendTodoStructureRealization,
  applyPhaseTodoRevision,
  applyTodoRevision,
  compactTodoVersions,
  applyTodoRevisionSet,
  buildTodoPlan,
  createTodoStoreWriter,
  TodoStoreError,
  isPhaselessTodoPlanSchema,
  isUninitializedTodoStore,
  projectTodoCrossPlanDependencies,
  TERMINAL_AUDIT_PHASE_ID,
  todoPhaseDefinitions,
  readTodoIndependenceArtifact,
  readTodoSeamProposalArtifact,
  predecessorSourceInventory,
  readTodoStore,
  readTodoStructureBinding,
  readTodoStructureRealizationChain,
  readTodoStructureSource,
  todoStructureSourceRef,
  resolveTodoStartRetractionBinding,
  readTodoCarriedBlocks, readTodoPlanCreatedBy, readTodoTaskAdded,
  readTodoWitnessSet,
  todoWitnessRef,
  writeTodoWitnessSet,
  readTodoStoreDisplaySource,
  readTodoStoreForDisplay,
  readTodoChartMeta,
  applyTodoConnectionChanges,
  readTodoStoreStable,
  rebuildTodoSnapshot,
  writeTodoIndependenceArtifact,
  writeTodoSeamProposalArtifact,
  writeTodoStructureBinding,
  writeTodoStructureCompileArtifact,
  writeTodoStructureFinalization,
  writeTodoStructureSource,
  verifyEffectivePhaseTodoRevisionSources,
  verifyTodoRevisionSources,
} from './todo-store.mjs';
import {
  TODO_STRUCTURE_BINDING_SCHEMA,
  TODO_STRUCTURE_REALIZATION_SCHEMA,
  digestTodoStructureTransform,
  explainTodoStructureTransform,
  explainTodoStructureRealization,
  explainTodoStructureSet,
} from './todo-structure-contracts.mjs';
import { collectTodoStructureAuthoritativeObservation } from './todo-structure-authoritative-observation.mjs';
import { compileTodoStructureOverlay } from './todo-structure-overlay.mjs';
import {
  buildTodoStructureCompileArtifact,
  projectTodoStructureEffective,
  readTodoStructureArtifactDiagnostics,
  readTodoStructureFinalizationState,
  readTodoStructureFinalizationsForStatus,
  readTodoStructureState,
} from './todo-structure-store.mjs';
import { withStartRetractionGuard } from './runtime-pull-intake.mjs';
import {
  appendTodoExtraction,
  compileTodoExtraction,
  explainTodoExtraction,
  isTodoExtractionConnectionOnly,
  TODO_EXTRACTION_SCHEMA_V3,
  TODO_EXTRACTION_SCHEMA_V4,
  validateTodoExtraction,
} from './todo-migration.mjs';
import {
  computeTodoDispatchShapeForPlan,
} from './todo-dispatch-shape.mjs';
import {
  computeReadyFrontier,
  projectTodoBindings,
  TODO_STATUS_DISPATCH_ONLY,
  projectTodoStatus,
} from './todo-status.mjs';
import {
  TODO_INDEPENDENCE_PROJECTION_SCHEMA,
  explainTodoWitnessSet,
  isTodoIndependenceLegacyMarker,
  validateTodoIndependence,
  validateTodoIndependenceProjection,
} from './todo-independence-contracts.mjs';
import {
  collectWitnessSensorEvidence,
  compileTodoIndependence,
  migrateWitnessSetTaskIds,
  projectIndependenceFrontier,
  TodoIndependenceError,
} from './todo-independence.mjs';
import {
  selectIndependenceGuidance,
  todoIndependenceGuidance,
  selectWitnessScaffoldGuidance,
  selectSeamProposalGuidance,
  scopeExpansionRecommendations,
} from './todo-independence-guidance.mjs';
import {
  buildSeamProposalQuerySet,
  collectSeamProposalEvidenceBundle,
} from './seam-proposal-queries.mjs';
import {
  SEAM_PROPOSAL_PROJECTION_SCHEMA,
  validateSeamProposalProjection,
} from './seam-proposal-contracts.mjs';
import { compileSeamProposalArtifact, declaredConcernSymbols } from './seam-proposal.mjs';
import { collectSensorEvidence } from './sensor-adapter.mjs';
import { newTodoNotices, projectTodoNotices, waitInEffect, withTodoPriorityWaits } from './todo-notices.mjs';
import { AUDIT_KIND, projectAuditNotices } from './todo-chart-audit.mjs';
import {
  connectionChanges, projectConnectionNotices, pushConnectionChanges, targetStates,
} from './todo-connection-push.mjs';
import {
  externalCycle, readTodoExternalChart, readTodoExternalTasks, TODO_CHARTS_ROOT_ENV, withTodoExternalTasks,
} from './todo-external.mjs';
import { projectTodoTrees } from './todo-trees.mjs';
import { closedDisplayHistory, compactDisplayStore, decodeHistoryCursor, openDisplayResult } from './todo-store-view.mjs';
import { projectTodoBlockers, todoBlockerKey } from './todo-blockers.mjs';
import { listTodoConnectionWaiters, waitersByTask } from './todo-waiters.mjs';
import { readWaitAlerts, runTodoWaits, updateWaitGraphAfterCommit } from './todo-wait-graph.mjs';
import {
  ackTodoNotices, cancelTodoNoticeWait, readAllTodoNoticeAcks, readAllTodoNoticeWaits, readTodoNoticeAcks, writeTodoNoticeWait,
} from './todo-notice-store.mjs';
import { collectTodoIndependenceAuthoritativeObservation } from './todo-independence-authoritative-observation.mjs';
import { applySeamProposal } from './seam-apply.mjs';
import { todoPlanPrecedences } from './seam-verification.mjs';
import {
  WITNESS_DRAFT_SCHEMA, buildWitnessObservationQuerySet, buildWitnessSet, explainWitnessDraft, serializeWitnessSet,
  validateWitnessDraft, witnessDraftTemplate,
} from './witness-scaffold.mjs';
import {
  completePhaseTodoRevision, explainPhaseTodoRevision, explainTodoRevision, explainTodoRevisionSet,
  parseTodoSourceRef, todoLegacyReconciliationDigest, validatePhaseTodoRevision,
  validateTodoRevision, validateTodoRevisionSet,
} from './todo-revision.mjs';
import {
  compileTodoSplit,
  prepareTodoSplitWitnessMigration,
} from './todo-split.mjs';
import {
  appendTodoNote,
  readTodoNoteContext,
  readTodoNoteContextsForPlan,
  readTodoNoteSource,
  readTodoNoteEvents,
  readTodoPlanNotesForStatus,
} from './todo-note-store.mjs';
import { dependencyNoteBody, todoUpdateNoteBody } from './todo-revision-note.mjs';
import { buildDeclarationRow, declaredPaths, proposeFromText, resolveDeclaredRanges } from './todo-declaration.mjs';
import { anchorsOf, claimsOf, judgeTask, neededAnchors, rangeIndex, relationView } from './todo-judgment.mjs';
import { readTodoRelationSummary, readTodoTaskRelations, transactTodoRelations } from './todo-relation-store.mjs';
import { planSplitHold, splitGuide } from './todo-split-start.mjs';
import { cutCost } from './function-split-verify.mjs';
import { reorganizeNotSplit, splitDoneGate, verifySplit } from './todo-function-split.mjs';
import { splitLabels, splitLabelsOf } from './todo-split-labels.mjs';
import { readTodoSplit } from './todo-split-store.mjs';
import { readTodoParallelCandidatesForStatus } from './todo-parallel-candidates.mjs';
import { commitTodoStoreMutation } from './todo-store-git-transaction.mjs';
import { repairTodoStoreWorktreeEol } from './todo-store-worktree-eol.mjs';

const CLI_ERROR_SCHEMA = 'lattice.cli_error.v2';
const DEFAULT_GANTT_SCOPE = 'live';
const MAX_NOTE_INPUT_BYTES = 16_384;
/** `todo done` without --message records this text. */
const DONE_WITHOUT_MESSAGE = '証拠の指定なしで完了した。\n';

/**
 * `revise` / `revise-set` / `revise-phase` / `migrate`が配布する名前付き入力契約のJSON
 * Schemaを読む入口。受理するartifact版すべての列挙ではない（`project-cli.mjs`の`runPlanCreateSchema`と同じ作法）。
 *
 * schemaを取る手段がCLIに無いと、AIはsrcを読んで必須keyを数えるしかなくなる
 * （実運用で`phase_todo_revision.v3`の必須12 keyを試行錯誤で当てた）。storeは読まない
 * ——`plan create --schema`と同じく決定的な出力・exit 0にする。
 */
const TODO_SCHEMA_COMMANDS = Object.freeze({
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
const witnessRoute = (planKey) => `Start from \`${witnessTemplateCommand(planKey)}\` (draft shape: \`${WITNESS_DRAFT_SCHEMA_COMMAND}\`),`
  + ` fill each task's owns/reads/writes, then run \`lattice todo independence witness scaffold --plan ${planKey} --input <draft>\`;`
  + ' it writes the witness set that `independence compile` reads (shape: `lattice todo independence compile --schema --json`).';

async function runTodoSchemaCommand(command, stdout) {
  const spec = TODO_SCHEMA_COMMANDS[command];
  const schemaUrl = new URL(`../docs/schemas/${spec.file}`, import.meta.url);
  const schema = JSON.parse(await readFile(schemaUrl, 'utf8'));
  if (schema?.title !== spec.title) throw new TypeError(`bundled ${command} schema invalid`);
  stdout.write(`${JSON.stringify(schema)}\n`);
}

function typedFailure(stderr, error, context = {}) {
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
function guidanceContext(argv, env = {}) {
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
function internalFailure(stderr, error) {
  const constructorName = error?.constructor?.name ?? 'Error';
  const message = typeof error?.message === 'string' && error.message.length > 0
    ? error.message : constructorName;
  const detail = { error_name: constructorName };
  if (typeof error?.stack === 'string' && error.stack.length > 0) {
    detail.stack_excerpt = error.stack.split('\n').slice(0, 6).join('\n');
  }
  return typedFailure(stderr, { code: 'INTERNAL_FAILURE', message, detail });
}

const TODO_COMMAND_NAMES = Object.freeze([
  'status', 'show', 'note', 'bindings', 'display', 'independence', 'structure', 'seam-profile', 'seam-proposal',
  'verify', 'repair-eol', 'snapshot', 'gantt', 'dashboard', 'phase', 'migrate', 'start', 'block',
  'unblock', 'retire', 'done', 'reopen', 'update', 'split', 'revise', 'revise-phase', 'revise-set',
  'retract', 'dependency', 'predecessor', 'connect', 'add', 'notice', 'wait', 'blockers', 'waiters', 'waits', 'compact', 'function-split',
]);

function typedArgumentFailure(stderr, code, message, detail, context = {}) {
  const payload = {
    schema: CLI_ERROR_SCHEMA, code, message,
    detail: withRefusalGuidance({ code, message, detail }, context),
  };
  stderr.write(`${JSON.stringify(payload)}\n`);
  return 2;
}

const DONE_FLAG_SPEC = Object.freeze({
  known: ['plan', 'task', 'evidence', 'test-result', 'message'],
  required: ['plan', 'task'],
});

const REASON_FLAG_SPEC = Object.freeze({ known: ['plan', 'task', 'reason'], required: ['plan', 'task', 'reason'] });
const PHASE_REASON_FLAG_SPEC = Object.freeze({ known: ['plan', 'phase', 'reason'], required: ['plan', 'phase', 'reason'] });
const NOTE_FLAG_SPEC = Object.freeze({ known: ['plan', 'task', 'message', 'input', 'supersedes'], required: ['plan'] });
const DEPENDENCY_FLAG_SPEC = Object.freeze({
  known: ['from-project', 'from-plan', 'from-task', 'to-plan', 'to-task', 'reason'],
  required: ['from-plan', 'from-task', 'to-plan', 'to-task', 'reason'],
});
const PREDECESSOR_FLAG_SPEC = Object.freeze({ known: ['plan', 'task', 'after', 'reason'], required: ['plan', 'task', 'after', 'reason'] });
const UPDATE_FLAG_SPEC = Object.freeze({ known: ['plan', 'task', 'title', 'design-memo', 'reason'], required: ['plan', 'task', 'reason'] });
const CONNECT_FLAG_SPEC = Object.freeze({ known: ['plan', 'task', 'to', 'reason'], required: ['plan', 'task', 'to', 'reason'] });
// a18: one spec per write command is both its parser and the explanation of its refusal.
export const TODO_FLAG_SPECS = Object.freeze({
  start: Object.freeze({
    known: ['plan', 'task', 'parallel-frontier', 'override-reason', 'serial-confirmed', 'rebind', 'reason'],
    required: ['plan', 'task'],
    booleans: ['parallel-frontier', 'serial-confirmed', 'rebind'],
  }),
  done: DONE_FLAG_SPEC,
  block: REASON_FLAG_SPEC,
  retire: REASON_FLAG_SPEC,
  update: UPDATE_FLAG_SPEC,
  retract: REASON_FLAG_SPEC,
  unblock: Object.freeze({ known: ['plan', 'task'], required: ['plan', 'task'] }),
  reopen: Object.freeze({ known: ['plan', 'task', 'reason', 'override-reason'], required: ['plan', 'task', 'reason'] }),
  'dependency connect': DEPENDENCY_FLAG_SPEC,
  'dependency disconnect': DEPENDENCY_FLAG_SPEC,
  'predecessor add': PREDECESSOR_FLAG_SPEC,
  'predecessor remove': PREDECESSOR_FLAG_SPEC,
  'connect condition add': CONNECT_FLAG_SPEC,
  'connect condition remove': CONNECT_FLAG_SPEC,
  'connect condition resolve': Object.freeze({ known: ['plan', 'task', 'to', 'message'], required: ['plan', 'task', 'to', 'message'] }),
  // a23: the remaining writes whose refusal pointed only at --help.
  'phase review': PHASE_REASON_FLAG_SPEC,
  'phase close-unaudited': PHASE_REASON_FLAG_SPEC,
  split: Object.freeze({ known: ['plan', 'input'], required: ['plan', 'input'] }),
  'function-split verify': Object.freeze({ known: ['plan', 'task', 'commit', 'base', 'map'], required: ['plan', 'task', 'commit', 'map'] }),
  'function-split decline': REASON_FLAG_SPEC,
  note: NOTE_FLAG_SPEC,
  // a28: the rest of the writes, and the reads whose --json is optional (their output is JSON either way).
  'phase accept': Object.freeze({ known: ['plan', 'phase', 'evidence', 'message'], required: ['plan', 'phase'] }),
  'phase reject': Object.freeze({ known: ['plan', 'phase', 'evidence', 'message', 'reason'], required: ['plan', 'phase'] }),
  'phase reopen': Object.freeze({ known: ['plan', 'phase', 'reason', 'override-reason'], required: ['plan', 'phase', 'reason'] }),
  'display history': Object.freeze({ known: ['json', 'limit', 'before'], booleans: ['json'] }),
  'independence compile': Object.freeze({ known: ['plan', 'input'], required: ['plan', 'input'] }),
  'independence mode': Object.freeze({ known: ['plan', 'set', 'reason'], required: ['plan', 'set', 'reason'] }),
  'independence witness scaffold': Object.freeze({ known: ['plan', 'input'], required: ['plan', 'input'] }),
  'independence witness declare': Object.freeze({
    known: ['plan', 'task', 'owns', 'reads', 'writes'], required: ['plan', 'task'] }),
  show: Object.freeze({ known: ['plan', 'task', 'json'], required: ['plan', 'task'], booleans: ['json'] }),
  'notice list': Object.freeze({ known: ['lane', 'include-acked', 'json'], required: [], booleans: ['include-acked', 'json'] }),
  'notice ack': Object.freeze({ known: ['lane', 'notice', 'json'], required: ['lane', 'notice'], booleans: ['json'] }),
  blockers: Object.freeze({ known: ['json'], required: [], booleans: ['json'] }),
  waits: Object.freeze({ known: ['plan', 'task', 'all-charts', 'json'], required: [], booleans: ['all-charts', 'json'] }),
waiters: Object.freeze({ known: ['plan', 'task', 'open', 'json'], required: [], booleans: ['open', 'json'] }),
  compact: Object.freeze({ known: ['plan', 'limit', 'json'], required: [], booleans: ['json'] }),
  'connect priority': Object.freeze({ known: ['plan', 'task', 'reason', 'cancel', 'json'], required: ['plan', 'task'], booleans: ['cancel', 'json'] }),
  wait: Object.freeze({ known: ['plan', 'task', 'reason', 'cancel', 'json'], required: ['plan', 'task'], booleans: ['cancel', 'json'] }),
  'note list': Object.freeze({ known: ['plan', 'task', 'json'], required: ['plan'], booleans: ['json'] }),
  'phase status': Object.freeze({ known: ['plan', 'json'], required: ['plan'], booleans: ['json'] }),
  structure: Object.freeze({ known: ['plan', 'json'], required: [], booleans: ['json'] }),
  status: Object.freeze({ known: ['json'], required: [], booleans: ['json'] }),
});
const WITNESS_TEMPLATE_FLAG_SPEC = Object.freeze({
  known: ['template', 'plan', 'json'], required: ['plan'], booleans: ['template', 'json'] });
// a28: command groups, their subcommands and the one a refusal shows as the example.
const TODO_SUBCOMMANDS = Object.freeze({
  dependency: { names: ['connect', 'disconnect'], example: 'connect' },
  predecessor: { names: ['add', 'remove'], example: 'add' },
  connect: { names: ['condition', 'priority'], example: 'priority' },
  phase: { names: ['status', 'review', 'accept', 'reject', 'reopen', 'close-unaudited', 'baseline'], example: 'review' },
});
const GROUP_COMMANDS = ['dependency', 'predecessor', 'connect', 'phase', 'independence', 'note', 'structure', 'function-split'];
const IDENTIFIER_FLAGS = ['plan', 'task', 'phase', 'from-plan', 'from-task', 'to-plan', 'to-task'];
// The shared table is FLAG_PLACEHOLDER (cli-refusal-guidance, a27).
const placeholder = (name) => FLAG_PLACEHOLDER[name] ?? `<${name}>`;
const shellWord = (value) => (/^[\w./:@-]+$/u.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`);

/** The command again, with the flags given and a placeholder for each missing required flag. */
function repairedCommand(head, spec, flags) {
  const words = ['lattice', 'todo', ...head];
  for (const name of spec.known) {
    if (typeof flags[name] === 'string' && flags[name].length > 0) words.push(`--${name}`, shellWord(flags[name]));
    else if (flags[name] === true && spec.booleans?.includes(name)) words.push(`--${name}`);
    else if (spec.required.includes(name)) words.push(`--${name}`, placeholder(name));
  }
  return words.join(' ');
}

/** `dependency connect|disconnect` flags by name (order-free), or null. */
function dependencyFlags(argv) {
  const flags = matchFlagCommand(argv, argv.slice(0, 2), DEPENDENCY_FLAG_SPEC);
  return flags !== null && IDENTIFIER_FLAGS.slice(3).every((name) => isTodoIdentifier(flags[name]))
    && (flags['from-project'] === undefined || isTodoIdentifier(flags['from-project'])) ? flags : null;
}

/** a28: a read command's flags by name (order-free, --json optional) with valid identifiers, or null. */
function readFlags(argv, head) {
  const flags = matchFlagCommand(argv, head, TODO_FLAG_SPECS[head.join(' ')]);
  return flags !== null && ['plan', 'task'].every((name) => flags[name] === undefined || isTodoIdentifier(flags[name]))
    ? flags : null;
}

/** `phase reopen` flags by name; --override-reason, when given, is non-empty. */
function phaseReopenFlags(argv) {
  const flags = matchFlagCommand(argv, ['phase', 'reopen'], TODO_FLAG_SPECS['phase reopen']);
  return flags !== null && isTodoIdentifier(flags.plan) && isTodoIdentifier(flags.phase)
    && (flags['override-reason'] === undefined
      || (typeof flags['override-reason'] === 'string' && flags['override-reason'].length > 0)) ? flags : null;
}

/** `phase review|close-unaudited` flags by name (order-free), or null. */
function phaseReasonFlags(argv) {
  const flags = matchFlagCommand(argv, argv.slice(0, 2), PHASE_REASON_FLAG_SPEC);
  return flags !== null && isTodoIdentifier(flags.plan) && isTodoIdentifier(flags.phase) ? flags : null;
}

/** `todo` without a command, or a group without a subcommand it has; null otherwise (a28). */
function explainMissingSubcommand(argv) {
  if (argv.length === 0) {
    return { pointer: '<command>', rule: 'subcommand_missing', available_commands: TODO_COMMAND_NAMES,
      next_action: 'Name a todo command; for the overview of every plan run `lattice todo status --json`'
        + ' (every command: `lattice todo --help`).' };
  }
  const group = TODO_SUBCOMMANDS[argv[0]];
  if (argv[0] === 'connect' && argv[1] === 'condition' && !['add', 'remove', 'resolve'].includes(argv[2])) {
    const missing = typeof argv[2] !== 'string' || argv[2].startsWith('--');
    return { pointer: missing ? '<subcommand>' : argv[2], rule: missing ? 'subcommand_missing' : 'subcommand_unknown',
      available_subcommands: ['add', 'remove', 'resolve'],
      next_action: 'Name one of add, remove, resolve after `lattice todo connect condition`, e.g.'
        + ' `lattice todo connect condition add --plan <plan> --task <id> --to task:<project>/<plan>/<task> --reason <text>`.' };
  }
  if (group === undefined || group.names.includes(argv[1])) return null;
  const missing = typeof argv[1] !== 'string' || argv[1].startsWith('--');
  const head = [argv[0], group.example];
  const { flags } = parseFlagMap(argv.slice(missing ? 1 : 2));
  return { pointer: missing ? '<subcommand>' : argv[1], rule: missing ? 'subcommand_missing' : 'subcommand_unknown',
    available_subcommands: group.names,
    next_action: `Name one of ${group.names.join(', ')} after \`lattice todo ${argv[0]}\`, e.g.`
      + ` \`${repairedCommand(head, TODO_FLAG_SPECS[head.join(' ')], flags)}\`.` };
}

/** A todo argument refusal names the flag, the rule and the command to run instead. */
function explainArgumentRefusal(argv) {
  const missingSubcommand = explainMissingSubcommand(argv);
  if (missingSubcommand !== null) return missingSubcommand;
  const head = argv[0] === 'independence' && argv[1] === 'witness' ? argv.slice(0, 3)
    : argv[0] === 'connect' && argv[1] === 'condition' ? argv.slice(0, 3)
    : GROUP_COMMANDS.includes(argv[0]) && typeof argv[1] === 'string' && !argv[1].startsWith('--')
      ? argv.slice(0, 2) : argv.slice(0, 1);
  // a32: `scaffold --template` is a read with its own flags.
  const spec = head.join(' ') === 'independence witness scaffold' && argv.includes('--template')
    ? WITNESS_TEMPLATE_FLAG_SPEC : TODO_FLAG_SPECS[head.join(' ')];
  if (spec === undefined) return {};
  const { flags } = parseFlagMap(argv.slice(head.length));
  const flagFailure = explainFlagCommand(argv, head, spec);
  if (flagFailure?.rule === 'flag_missing') {
    const missing = flagFailure.pointer.slice(2);
    const lists = { task: ` (task ids: \`lattice plan show ${flags.plan ?? '<plan>'} --json\`)` }[missing] ?? '';
    return { ...flagFailure, next_action: `Add ${flagFailure.pointer} ${placeholder(missing)}${lists}: \`${repairedCommand(head, spec, flags)}\`.` };
  }
  if (flagFailure?.rule === 'flag_unknown') {
    // a28: a flag the command does not take is named, with the flags it does take and a command that works.
    const takes = spec.known.map((name) => `--${name}`).join(', ') || 'no flags';
    const { [flagFailure.pointer.slice(2)]: _dropped, ...kept } = flags;
    const onePlan = flagFailure.pointer === '--plan' && typeof flags.plan === 'string'
      ? `; for one plan run \`lattice plan show ${flags.plan} --json\`` : '';
    return { ...flagFailure, next_action: `${flagFailure.pointer} does not apply to \`lattice todo ${head.join(' ')}\``
      + ` (it takes ${takes}): \`${repairedCommand(head, spec, kept)}\`${onePlan}.` };
  }
  if (flagFailure !== null) return flagFailure;
  for (const name of IDENTIFIER_FLAGS.filter((key) => spec.known.includes(key))) {
    if (flags[name] === undefined && !spec.required.includes(name)) continue;
    if (!isTodoIdentifier(flags[name])) return { pointer: `--${name}`, rule: 'identifier_invalid', actual: flags[name] };
  }
  if (argv[0] === 'note') {
    const given = ['message', 'input'].filter((name) => typeof flags[name] === 'string' && flags[name].length > 0);
    if (given.length === 0) {
      return { pointer: '--message', rule: 'flag_missing',
        next_action: `Add --message <text> (or --input <file>): \`${repairedCommand(head, { ...spec, required: [...spec.required, 'message'] }, flags)}\`.` };
    }
    if (flags.supersedes !== undefined && !isTodoDigest(flags.supersedes)) {
      return { pointer: '--supersedes', rule: 'digest_invalid', actual: flags.supersedes,
        next_action: `Pass the note_digest of the note to replace (see \`lattice todo note list --plan ${flags.plan} --json\`).` };
    }
    if (given.length === 2) {
      return { pointer: '--input', rule: 'flags_exclusive',
        next_action: `Pass either --message or --input, not both: \`${repairedCommand(head, spec, { ...flags, input: undefined })}\`.` };
    }
  }
  if (argv[0] === 'phase' && ['accept', 'reject'].includes(argv[1])) {
    if (flags.evidence !== undefined && flags.message !== undefined) {
      return { pointer: '--evidence', rule: 'flags_exclusive',
        next_action: `Pass --message <text> alone: \`${repairedCommand(head, spec, { ...flags, evidence: undefined })}\`.` };
    }
    if (argv[1] === 'reject' && !(typeof flags.reason === 'string' && flags.reason.length > 0)) {
      return { pointer: '--reason', rule: 'flag_missing',
        next_action: `A reject needs --reason <text>: \`${repairedCommand(head, { ...spec, required: [...spec.required, 'reason'] }, flags)}\`.` };
    }
  }
  for (const name of ['input', 'evidence']) {
    if (spec.known.includes(name) && flags[name] !== undefined && !isAuthoringPathToken(flags[name])) {
      return { pointer: `--${name}`, rule: 'path_token_invalid' };
    }
  }
  for (const name of ['override-reason', 'reason']) {
    if (spec.known.includes(name) && flags[name] !== undefined
      && !(typeof flags[name] === 'string' && flags[name].length > 0)) {
      return { pointer: `--${name}`, rule: 'flag_missing', next_action: `Give --${name} a non-empty <text>: \`${repairedCommand(head, spec, flags)}\`.` };
    }
  }
  if (argv[0] === 'connect' && argv[1] === 'condition' && parseConditionTarget(flags.to, '') === null) {
    return { pointer: '--to', rule: 'target_invalid', actual: flags.to,
      next_action: 'Name the 接続先 as `task:<project>/<plan>/<task>` (a task on another chart) or `schedule:<id>` (a BellTeam schedule).' };
  }
  if (argv[0] === 'predecessor' && typeof flags.after === 'string' && parsePredecessorTarget(flags.after, '') === null) {
    return { pointer: '--after', rule: 'target_invalid', actual: flags.after,
      next_action: 'Name the 前工程 as `<plan>/<task>`, a task on this chart (task ids: `lattice plan show <plan> --json`).' };
  }
  if (argv[0] === 'start' && flags.rebind === true && !(typeof flags.reason === 'string' && flags.reason.length > 0)) {
    return { pointer: '--reason', rule: 'flag_missing',
      next_action: `--rebind needs --reason <text>: \`${repairedCommand(head, { ...spec, required: [...spec.required, 'reason'] }, flags)}\`.` };
  }
  if (argv[0] !== 'done') return {};
  const hasMessage = typeof flags.message === 'string' && flags.message.length > 0;
  if (flags.message !== undefined && !hasMessage) return { pointer: '--message', rule: 'flag_missing' };
  if (flags.evidence !== undefined && !isAuthoringPathToken(flags.evidence)) {
    return { pointer: '--evidence', rule: 'path_token_invalid' };
  }
  if (flags['test-result'] !== undefined && !isAuthoringPathToken(flags['test-result'])) {
    return { pointer: '--test-result', rule: 'path_token_invalid' };
  }
  return {};
}

function supportsAtomicStoreCommit(argv) {
  const command = argv[0];
  if (command === 'note') return argv[1] !== 'list';
  if (command === 'independence') {
    return argv[1] === 'mode'
      || (argv[1] === 'witness' && ['migrate', 'scaffold', 'declare'].includes(argv[2]) && !argv.includes('--template'));
  }
  if (command === 'snapshot') return argv[1] === '--rebuild';
  if (command === 'migrate') return !argv.includes('--dry-run') && !argv.includes('--schema');
  if (['revise', 'split', 'revise-set', 'revise-phase', 'start', 'retract', 'block',
    'unblock', 'retire', 'done', 'reopen', 'update', 'add', 'function-split'].includes(command)) return true;
  if (command === 'phase') return argv[1] !== 'status';
  return false;
}

function atomicStoreCommitUnsupported(stderr, argv) {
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

function selectMembers(store, requestedPlanKey) {
  if (requestedPlanKey === null) return store.members;
  const member = store.members.find(({ descriptor }) => descriptor.plan_key === requestedPlanKey);
  if (member === undefined) {
    throw new TodoStoreError('STORE_INCONSISTENT', 'plan_not_active');
  }
  return [member];
}

function selectNoteTask(member, requestedTaskId) {
  const exact = member.plan.tasks.find(({ task_id: taskId }) => taskId === requestedTaskId);
  if (exact !== undefined) return exact;
  const folded = requestedTaskId.toLowerCase();
  const matches = member.plan.tasks.filter(({ task_id: taskId }) => taskId.toLowerCase() === folded);
  if (matches.length !== 1) {
    throw new TodoStoreError('NOTE_TASK_NOT_FOUND', 'note_task_not_active', undefined, {
      plan_key: member.plan.plan_key, task_id: requestedTaskId,
    });
  }
  return matches[0];
}

export async function readNoteTextInput(repoRoot, inputRef) {
  if (scoped()) return resolvedText(inputRef);
  // a23: the text is stored in the journal, so (like plan input) a file outside the repo is read too.
  const located = await resolveAuthoringInputPath(repoRoot, inputRef, { inlineFlag: '--message', allowOutsideRepo: true });
  const bytes = await readFile(located.absolute);
  if (bytes.length > MAX_NOTE_INPUT_BYTES) {
    throw new TodoStoreError('INPUT_TOO_LARGE', 'note_input_too_large');
  }
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { throw new TodoStoreError('INPUT_UNREADABLE', 'note_input_invalid_utf8'); }
}

export async function readTestResultInput(repoRoot, inputRef) {
  const result = await readNoteTextInput(repoRoot, inputRef);
  if (!isTodoTestResult(result)) {
    throw new TodoStoreError('INVALID_TEST_RESULT', 'test_result_must_be_non_empty_markdown', undefined, {
      contract_id: TODO_TEST_RESULT_CONTRACT_ID,
    });
  }
  return result;
}

function taskRef(plan, taskId) {
  return { project_id: plan.project_id, plan_key: plan.plan_key, task_id: taskId };
}

function mergedTopology(store) {
  const crossPlanDependencies = projectTodoCrossPlanDependencies(store.members);
  return {
    nodes: store.members.flatMap(({ plan }) => plan.tasks.map(({ task_id: taskId }) => taskRef(plan, taskId))),
    hard_edges: [
      ...store.members.flatMap(({ plan }) => plan.hard_dependencies),
      ...crossPlanDependencies.map(({ from, to }) => ({ from, to })),
    ],
    joins: store.members.flatMap(({ plan }) => plan.joins),
  };
}

function within(root, candidate) {
  return candidate === root || candidate.startsWith(`${root}${path.sep}`);
}

/**
 * 証拠の無い判定`unknown_requires_evidence`は、証拠の無いcarry済みtaskと同じ`register_pending`
 * (状態を取り込まない)として扱う(u03p A64)。機械が決められる答えを人に聞き直さない。
 */
function defaultUnknownDispositions(extraction) {
  const tasks = Array.isArray(extraction?.tasks) ? extraction.tasks : [];
  const unknown = (task) => task?.disposition === 'unknown_requires_evidence';
  if (!tasks.some(unknown)) return { extraction, defaultedPendingTaskIds: [] };
  return {
    extraction: repairAuthoringArtifact({ ...extraction, tasks: tasks.map((task) => (unknown(task)
      ? { ...task, disposition: 'register_pending', start: null, completion: null } : task)) }),
    defaultedPendingTaskIds: tasks.filter(unknown).map(({ task_id: taskId }) => taskId)
      .filter(isTodoIdentifier).sort(),
  };
}

async function readMigrationInput(repoRoot, inputRef, { requireValid = true } = {}) {
  const extraction = await readAuthoringJsonFile(repoRoot, inputRef);
  if (!requireValid) return extraction;
  assertValidMigrationExtraction(extraction);
  return extraction;
}

function assertValidMigrationExtraction(extraction) {
  if (![TODO_EXTRACTION_SCHEMA_V3, TODO_EXTRACTION_SCHEMA_V4].includes(extraction?.schema)) {
    throw new TodoStoreError('INVALID_TODO_EXTRACTION', 'todo_extraction_schema_unsupported', undefined, {
      expected: TODO_EXTRACTION_SCHEMA_V4,
      next_action: 'lattice todo migrate --schema --json',
    });
  }
  if (!validateTodoExtraction(extraction)) {
    // 「schema_invalid」だけでは何のfieldがどう壊れているか分からない（ADR 0130の案内規律）。
    // explainは可否判定を変えず、診断だけを追加する。
    const explained = explainTodoExtraction(extraction);
    const detail = explained.valid ? undefined : {
      violation_kind: explained.reason,
      pointer: explained.path,
      violation_reason: explained.reason,
      violation_path: explained.path,
      ...(explained.task_id === undefined ? {} : { task_id: explained.task_id }),
      ...(explained.expected === undefined ? {} : { expected: explained.expected }),
      ...(explained.actual === undefined ? {} : { actual: explained.actual }),
      ...(explained.path.endsWith('/design_memo')
        ? { design_memo_prompt: TODO_DESIGN_MEMO_PROMPT } : {}),
      next_action: 'correct_the_reported_pointer_then_rerun_migrate_dry_run',
    };
    throw new TodoStoreError('INVALID_TODO_EXTRACTION', 'schema_invalid', undefined, detail);
  }
}

async function readRevisionInput(repoRoot, inputRef, {
  validate = validateTodoRevision,
  invalidCode = 'REVISION_INVALID',
  invalidReason = 'revision_schema_or_digest_invalid',
  explain = explainTodoRevision,
  complete = async (value) => value,
} = {}) {
  const revision = await complete(await readAuthoringJsonFile(repoRoot, inputRef, { invalidCode }));
  if (!validate(revision)) {
    const explained = explain === null ? null : explain(revision);
    throw new TodoStoreError(invalidCode, invalidReason, undefined,
      explained === null || explained.valid ? undefined : {
        violation_reason: explained.reason, violation_path: explained.path,
      });
  }
  return revision;
}

/**
 * One-version alias: `--evidence <file>` stands for `--message <text>` with the file's text. No blob is written
 * and no descriptor is built; the text is the record.
 */
export async function readEvidenceText(repoRoot, evidenceRef, { inlineFlag = '--message' } = {}) {
  if (scoped()) return resolvedText(evidenceRef);
  const located = await resolveAuthoringInputPath(repoRoot, evidenceRef, { inlineFlag });
  const bytes = await readFile(located.absolute);
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { throw new TodoStoreError('INVALID_EVIDENCE', 'evidence_input_invalid_utf8'); }
}

/** The alias says which flag replaces it, after the command succeeded. */
function retiredEvidenceFlag(stderr, command, result) {
  stderr.write(`${JSON.stringify({ schema: 'lattice.todo_command_retired.v1', command: `${command} --evidence`,
    still_works_until: 'the next minor version', use: `lattice ${command} --message <text>` })}\n`);
  return result;
}

async function readJsonInput(repoRoot, inputRef, { validate, invalidCode, expected = null }) {
  let descriptor;
  try {
    descriptor = await readAuthoringJsonFile(repoRoot, inputRef, { invalidCode: 'INVALID_JSON' });
  } catch (error) {
    if (error?.code === 'INVALID_JSON' && expected !== null && error.detail?.reason === 'json_parse_failed') {
      throw new TodoStoreError('INVALID_JSON', 'json_parse_failed', undefined, { expected });
    }
    throw error;
  }
  if (!validate(descriptor)) {
    throw new TodoStoreError(invalidCode, 'schema_invalid', undefined,
      expected === null ? undefined : { expected });
  }
  return descriptor;
}

const WITNESS_SET_TOP_LEVEL_KEYS = ['schema', 'project_id', 'plan_key', 'capacity', 'sensor_query_set',
  'manual_witness', 'witness_set_digest'];
/** a32: the top-level keys a witness set lacks or should not have. */
function witnessSetKeyDiff(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {};
  const keys = Object.keys(value);
  return { missing_keys: WITNESS_SET_TOP_LEVEL_KEYS.filter((key) => !keys.includes(key)),
    unexpected_keys: keys.filter((key) => !WITNESS_SET_TOP_LEVEL_KEYS.includes(key)).sort() };
}

/** 安全読み取りとcanonical JSON規律を共有したまま、witness set契約で検証する。 */
async function readWitnessSetInput(repoRoot, inputRef, planKey = '<key>') {
  let explained = null;
  let witnessInput;
  const witnessSet = await readJsonInput(repoRoot, inputRef, {
    validate: (value) => {
      witnessInput = value;
      explained = explainTodoWitnessSet(value);
      return explained.valid;
    },
    invalidCode: 'INVALID_TODO_WITNESS_SET',
  }).catch((error) => {
    if (error?.code === 'INVALID_TODO_WITNESS_SET' && explained !== null) {
      throw new TodoStoreError('INVALID_TODO_WITNESS_SET', explained.reason, undefined, {
        input_ref: inputRef, path: explained.path, pointer: explained.path || '/',
        ...witnessSetKeyDiff(witnessInput), next_action: witnessRoute(planKey),
      });
    }
    throw error;
  });
  return witnessSet;
}

/** structure draftはpointer診断のためcontract違反でもparseし、判定はdry-runへ返す。 */
async function readStructureSetDraft(repoRoot, inputRef) {
  return readJsonInput(repoRoot, inputRef, {
    validate: () => true,
    invalidCode: 'INVALID_TODO_STRUCTURE_SET',
  });
}

/**
 * gate_readyの次の一歩を1行で言う(ADR 0148裁定8・a22)。全taskが終わった席には、軽い出口
 * (監査せず閉じるclose-unaudited)を先に、監査する道(review→accept)を後に示す。経緯の説明は載せない。
 */
function auditGateGuidance(planKey, phaseId, auditRequired = false) {
  const target = `--plan ${planKey} --phase ${phaseId}`;
  const audit = `lattice todo phase review ${target} --reason <text> → accept ${target} [--message <text>]`;
  // ADR 0200 gate 5: an enforced plan's heavy phase refuses close-unaudited, so only the audit is offered.
  if (auditRequired) return `全ToDoがdone。このplanはenforcedでheavyの段階なので監査する: ${audit}`;
  return `全ToDoがdone。監査せず閉じるなら: lattice todo phase close-unaudited ${target} --reason <text>`
    + `（監査するなら ${audit}）`;
}

/** a36: reviewing and rejected phases say their next command too (the same lines as audit_pending). */
function auditDecisionGuidance(plan, phase) {
  const [first, second] = auditPendingNextCommands(plan.plan_key, phase.phase_id, phase.status);
  return phase.status === 'reviewing'
    ? `監査中（review済み）。受け入れるなら: ${first}（通らないなら: ${second}）`
    : `監査が通らなかった。やり直すなら: ${first}`;
}

/**
 * phase無しplanで、この変異の結果terminal-audit Phaseがgate_ready(全task done・未監査)に
 * なっていれば助言を返す(ADR 0147)。doneの結果だけを見て機械的に判定するので、既にreview
 * まで進んでいれば`gate_ready`ではなくなり、二重に案内しない。phase付きplanや、まだ
 * pending taskが残っているplanではterminal-audit Phase自体が無い/gate_readyでないので、
 * このヘルパはnullを返し既存の`advisory: null`の挙動を変えない。
 */
function terminalAuditDoneAdvisory(plan, phases) {
  if (!isPhaselessTodoPlanSchema(plan.schema)) return null;
  const phase = phases.find(({ phase_id }) => phase_id === TERMINAL_AUDIT_PHASE_ID);
  if (phase?.status !== 'gate_ready') return null;
  return {
    terminal_audit_required: true, phase_id: TERMINAL_AUDIT_PHASE_ID, status: phase.status,
    guidance: auditGateGuidance(plan.plan_key, TERMINAL_AUDIT_PHASE_ID),
  };
}

/** Task ids of a phase; a phaseless plan's implicit terminal-audit phase holds every task. */
function phaseTaskIds(plan, phaseId) {
  return new Set(plan.tasks.filter((task) => isPhaselessTodoPlanSchema(plan.schema)
    || task.phase_id === phaseId).map(({ task_id: id }) => id));
}

function staleAcceptanceGuidance(planKey, phaseId) {
  return '受入後にこのphaseの工程が再開された。記録された受入は古い。受入し直すなら: '
    + `todo phase reopen --plan ${planKey} --phase ${phaseId} --reason <text> → todo phase review → todo phase accept。`;
}

/**
 * u03 A15: an accepted/closed_unaudited phase whose task was reopened after the decision.
 * Derived from the journal, never persisted. A carried decision (not in this journal) precedes it all.
 */
// A15 + u03p review: an accepted phase is stale after a member reopen, or while a member is
// unfinished (a revision carried the acceptance onto tasks it never saw). Derived only.
export function phaseAcceptanceStale(plan, events, phase, tasks = []) {
  if (!['accepted', 'closed_unaudited'].includes(phase.status)) return false;
  const decided = events.findIndex(({ event_digest: digest }) => digest === phase.decision_event_digest);
  const taskIds = phaseTaskIds(plan, phase.phase_id);
  return events.slice(decided + 1).some((event) => event.kind === 'reopen' && taskIds.has(event.task_id))
    || tasks.some(({ task_id: id, status }) => taskIds.has(id) && !['done', 'retired'].includes(status));
}

function reopenAdvisory(plan, phases, taskId) {
  const phase = phases.find((entry) => ['accepted', 'closed_unaudited'].includes(entry.status)
    && phaseTaskIds(plan, entry.phase_id).has(taskId));
  return phase === undefined ? null : {
    phase_acceptance_stale: true, phase_id: phase.phase_id, status: phase.status,
    guidance: staleAcceptanceGuidance(plan.plan_key, phase.phase_id),
  };
}

/** The prospective validator with `external` (xchart predecessor states) bound into the locked store. */
function externalValidator(external) {
  return external.length === 0 ? validateProspectiveEvent
    : (input) => validateProspectiveEvent({ ...input, store: { ...input.store, external_tasks: external } });
}

async function mutate({
  repoRoot, env, planKey, taskId, kind, payload, message = null,
  advisory = null, noteContext = null, structureContext = null, featureContext = null,
  testResultRef = null, actor: carriedActor = null, externalTasks = null,
}) {
  const actor = carriedActor ?? resolveTodoActor(env);
  // xchart: start and authored done check predecessors on other charts too, read before the lock.
  const external = externalTasks ?? (kind === 'start' || (kind === 'done' && payload === 'authored')
    ? (await readTodoExternalTasks(await readTodoStore({ repoRoot }), env)).external_tasks : []);
  const validator = externalValidator(external);
  const testResult = testResultRef === null ? null : await readTestResultInput(repoRoot, testResultRef);
  let eventPayload = payload;
  if (kind === 'done' && payload === 'authored') {
    // The store canonicalizes only the legacy {evidence} input, so the CLI sends the recorded shape itself.
    eventPayload = { done_mode: 'authored', imported: false, message, ...(testResult === null ? {} : { test_result: testResult }) };
  }
  const { event, snapshot, plan, phases } = await appendTodoEvent({
    ...publication('event'), validateProspectiveEvent: validator,
    repoRoot,
    writer: createTodoStoreWriter({ caller: 'g5-authoring' }),
    planKey,
    event: { kind, task_id: taskId, actor, payload: eventPayload },
  });
  const task = snapshot.tasks.find(({ task_id: current }) => current === event.task_id);
  const authoredTask = plan.tasks.find(({ task_id: current }) => current === event.task_id);
  if (authoredTask === undefined) throw new TypeError('mutation task content is missing');
  // advisoryは呼び出し側(startTask)がstart用に既に組んでいればそれを尊重し、無ければ
  // done時は終端監査の要否、reopen時は受入が古くなったphase(u03 A15)を返す。block/unblockはnull。
  // Phase状態はsnapshot(v1にはphasesキーが無い)でなく、appendTodoEventが別途返す
  // 導出ビュー`phases`から読む。
  const resolvedAdvisory = advisory ?? (kind === 'done' ? terminalAuditDoneAdvisory(plan, phases)
    : kind === 'reopen' ? reopenAdvisory(plan, phases, event.task_id) : null);
  // The completion advisory reads what this write committed (plan version + task states returned by the Store), so it adds
  // no chart read and cannot describe another version. Evidence-free completion skips it; it never changes the completion.
  const recordedMessage = kind === 'done' && payload === 'authored' && message !== DONE_WITHOUT_MESSAGE ? message : null;
  const completionAdvice = recordedMessage === null && testResult === null ? null
    : kind !== 'done' || payload !== 'authored' ? null
      : await (await import('./plan-edit-advice.mjs')).completionAdvice({
        repoRoot, plan, states: snapshot.tasks, taskId: event.task_id, planVersion: event.plan_version,
        evidence: { event_digest: event.event_digest,
          message: recordedMessage === null ? null : recordedMessage.slice(0, 400),
          test_result: testResult === null ? null : String(testResult).slice(0, 400) },
      }).catch(() => null);
  const includesNoteContext = kind === 'start';
  if (includesNoteContext && noteContext === null) {
    throw new TypeError('start mutation requires note context');
  }
  const result = {
    schema: includesNoteContext
      ? featureContext === null ? 'lattice.todo_mutation_result.v5' : 'lattice.todo_mutation_result.v6'
      : 'lattice.todo_mutation_result.v2',
    project_id: event.project_id,
    plan_key: event.plan_key,
    plan_version: event.plan_version,
    task_id: event.task_id,
    kind: event.kind,
    sequence: event.sequence,
    event_digest: event.event_digest,
    journal_head_digest: event.event_digest,
    snapshot_digest: snapshot.snapshot_digest,
    status: task.status,
    advisory: resolvedAdvisory,
    ...(completionAdvice === null ? {} : { advice: completionAdvice }),
    ...(includesNoteContext ? {
      design_memo: designMemoProjection(authoredTask),
      done_condition: authoredTask.done_condition ?? null,
      note_context: noteContext,
      structure_context: structureContext,
      ...(featureContext === null ? {} : { feature_context: featureContext }),
    } : {}),
    result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

/** ブロック is the last resort; its result says what to use first (前工程: predecessor, 接続: connect condition). */
const BLOCK_GUIDANCE = '待っているものが自分の工程表の工程なら todo predecessor add（前工程）、それ以外で名指しや確認ができるもの（別の工程表の工程、予定表の確認）は'
  + ' todo connect condition add（他条件に接続）を使う。ブロックは最後の手段（`lattice todo unblock`で外す）。';
function withBlockGuidance(result) {
  const guided = { ...result, next_action: BLOCK_GUIDANCE, result_digest: '' };
  guided.result_digest = todoSelfDigest(guided, 'result_digest');
  return guided;
}

/** retract-anyone: a reopened task is unstarted again; the redo records a start (from any seat). */
async function reopenTask({ repoRoot, env, planKey, taskId, payload }) {
  const result = await mutate({ repoRoot, env, planKey, taskId, kind: 'reopen', payload });
  const hinted = {
    ...result,
    next_action: `${result.plan_key}/${result.task_id} is unstarted again; redo it with`
      + ` \`lattice todo start --plan ${result.plan_key} --task ${result.task_id}\`.`,
    result_digest: '',
  };
  hinted.result_digest = todoSelfDigest(hinted, 'result_digest');
  return hinted;
}

/**
 * 恒久除去（u12）。どの状態からでも`{reason, prior_status}`で閉じる。
 * in-progressは、最新のauthored startに束ねられた未acceptのintakeをRuntimeの解放手順で
 * 先に解放してから閉じる（u03 A14r）。
 * 既にretiredなら成功を返しeventは足さない（応答を失った再試行をエラーにしない）。
 */
// a12: a transition whose target state already holds appends nothing and succeeds
// (`unchanged: true`), so a retry after a lost response is not an error (retire's u12 precedent).
const UNCHANGED_WHEN = {
  start: ({ status }) => status === 'in-progress',
  done: ({ status }) => status === 'done',
  block: ({ status }) => status === 'blocked',
  unblock: ({ status }) => status !== 'blocked',
  retire: ({ status }) => status === 'retired',
};

// a23: what a repeated transition drops (given content differing from the record), and how to keep it.
const NOT_RECORDED_NEXT = {
  done: (on, flags) => `was already done; ${flags} not recorded. Keep the text with \`lattice todo note ${on} --message <text>\`,`
    + ` or replace the record: \`lattice todo reopen ${on} --reason <text>\`, then start and done again.`,
  block: (on, flags) => `was already blocked; ${flags} not recorded. Keep the text with \`lattice todo note ${on} --message <text>\`,`
    + ` or record the new reason: \`lattice todo unblock ${on}\`, then \`lattice todo block ${on} --reason <text>\`.`,
  retire: (on, flags) => `was already retired (permanent); ${flags} not recorded.`
    + ` Keep the text with \`lattice todo note ${on} --message <text>\`.`,
};

/**
 * Unchanged result, or null when the transition must go to the append path.
 * `dropped(recordedEvent)` returns the given flags whose content the record does not hold.
 */
async function unchangedTransition(store, { env, planKey, taskId, kind, dropped = async () => [] }) {
  const member = store.members.find(({ descriptor }) => descriptor.plan_key === planKey);
  const matches = member?.tasks.filter(({ task_id: current }) => current.toLowerCase() === taskId.toLowerCase()) ?? [];
  // Unknown or ambiguous plan/task: the append path keeps Store's refusal.
  if (matches.length !== 1 || !UNCHANGED_WHEN[kind](matches[0])) return null;
  const [state] = matches;
  const events = member.journal.events;
  const recorded = events.findLast((event) => event.kind === kind && event.task_id === state.task_id);
  // Another seat's in-progress task is not this seat's repeated start; keep the task_state refusal.
  if (kind === 'start' && recorded?.actor?.agent !== resolveTodoActor(env).agent) return null;
  const shown = recorded ?? events.findLast((event) => event.task_id === state.task_id) ?? events.at(-1);
  const notRecorded = await dropped(recorded);
  const result = {
    schema: 'lattice.todo_mutation_result.v2',
    project_id: member.plan.project_id, plan_key: planKey, plan_version: member.plan.plan_version,
    task_id: state.task_id, kind, sequence: shown.sequence, event_digest: shown.event_digest,
    journal_head_digest: events.at(-1).event_digest, snapshot_digest: member.snapshot.snapshot_digest,
    status: state.status, advisory: null, unchanged: true,
    // a18: a repeated transition appends nothing, so say which given content was not recorded.
    ...(notRecorded.length === 0 ? (kind === 'block' ? { next_action: BLOCK_GUIDANCE } : {}) : {
      not_recorded: notRecorded,
      next_action: `${planKey}/${state.task_id} ${NOT_RECORDED_NEXT[kind](`--plan ${planKey} --task ${state.task_id}`, notRecorded.join(', '))}`,
    }),
    result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

/** block/unblock/done: an unchanged no-op first, else the append path. */
async function mutateUnlessUnchanged(options) {
  const store = await readTodoStore({ repoRoot: options.repoRoot });
  return (await unchangedTransition(store, options)) ?? options.action();
}

/** a23: block/retire drop a --reason that differs from the recorded one. */
const reasonDropped = (reason) => async (recorded) => (recorded?.payload?.reason === reason ? [] : ['--reason']);

/** The text a `todo done` records: --message, else the text of the one-version `--evidence <file>` alias, else the default. */
async function doneMessage({ repoRoot, flags }) {
  if (typeof flags.message === 'string' && flags.message.length > 0) return flags.message;
  if (isAuthoringPathToken(flags.evidence)) return readEvidenceText(repoRoot, flags.evidence);
  return DONE_WITHOUT_MESSAGE;
}

/** a23: the content flags of a repeated done that the recorded done does not hold. */
async function doneDropped({ repoRoot, flags, recorded }) {
  const sameMessage = async () => (await doneMessage({ repoRoot, flags })) === recorded?.payload?.message;
  const sameTestResult = async () => (await readTestResultInput(repoRoot, flags['test-result'])) === recorded?.payload?.test_result;
  const differs = async (same) => { try { return !(await same()); } catch { return true; } };
  const given = ['message', 'evidence'].filter((name) => flags[name] !== undefined).map((name) => `--${name}`);
  return [
    ...(given.length > 0 && await differs(sameMessage) ? given : []),
    ...(flags['test-result'] !== undefined && await differs(sameTestResult) ? ['--test-result'] : []),
  ];
}

/** a18: the live tasks with an edge (plan, join or ledger) from the task being retired, sorted. */
function retireDependents(store, member, taskId) {
  const planKey = member.plan.plan_key;
  const fromIt = (ref) => ref.plan_key === planKey && ref.task_id === taskId;
  const targets = [
    ...member.plan.hard_dependencies.filter((edge) => fromIt(edge.from)).map((edge) => edge.to),
    ...member.plan.joins.filter((join) => join.after.some(fromIt)).map((join) => join.before),
    ...projectTodoCrossPlanDependencies(store.members).filter((edge) => fromIt(edge.from)).map((edge) => edge.to),
  ];
  const byKey = new Map();
  for (const ref of targets) {
    const status = store.members.find(({ plan }) => plan.plan_key === ref.plan_key)
      ?.tasks.find(({ task_id: id }) => id === ref.task_id)?.status;
    if (status !== undefined && status !== 'retired') {
      byKey.set(`${ref.plan_key}\0${ref.task_id}`, { plan_key: ref.plan_key, task_id: ref.task_id, status });
    }
  }
  return [...byKey.entries()].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)).map(([, task]) => task);
}

async function retireTask({ repoRoot, env, planKey, taskId, reason }) {
  const store = await readTodoStore({ repoRoot });
  const member = store.members.find(({ descriptor }) => descriptor.plan_key === planKey);
  const state = member?.tasks.find(({ task_id: current }) => current === taskId);
  if (state === undefined) {
    // 未知のplan/taskはStoreの既存の拒否をそのまま通す。
    return mutate({ repoRoot, env, planKey, taskId, kind: 'retire', payload: { reason } });
  }
  if (state.status === 'retired') {
    return unchangedTransition(store, { env, planKey, taskId, kind: 'retire', dropped: reasonDropped(reason) });
  }
  const dependents = retireDependents(store, member, taskId);
  const append = async () => {
    let result;
    try {
      result = await mutate({ repoRoot, env, planKey, taskId, kind: 'retire',
        payload: { reason, prior_status: state.status } });
    } catch (error) {
      throw retireStateConflict(error, { planKey, taskId, priorStatus: state.status });
    }
    const { result_digest: _replaced, ...recorded } = result;
    const named = { ...recorded, dependents, ...(dependents.length === 0 ? {} : {
      next_action: `${dependents.map((task) => `${task.plan_key}/${task.task_id} (${task.status})`).join(', ')}`
        + ` no longer wait on ${planKey}/${taskId}; see \`lattice todo status --json\`.`,
    }), result_digest: '' };
    named.result_digest = todoSelfDigest(named, 'result_digest');
    return named;
  };
  // retract-anyone: a reopened task is pending yet may still hold the intake of its earlier start.
  if (!['in-progress', 'pending'].includes(state.status)) return append();
  // Runtime binds an intake to the latest literal start and ignores later done/reopen, so the
  // release targets that start (a reopened task keeps it; a retracted start left in-progress never).
  const start = member.journal.events.findLast((event) => event.task_id === taskId && event.kind === 'start');
  if (start === undefined || start.payload.start_mode === 'historical_import') return append();
  return withStartRetractionGuard({
    repoRoot, planKey, taskId, activationEventDigest: start.event_digest,
    releaseReason: 'task_retired', action: append,
  });
}

async function startStructureContext({ repoRoot, store, planKey, taskId }) {
  const member = store.members.find(({ descriptor }) => descriptor.plan_key === planKey);
  if (member === undefined) throw new TodoStoreError('STORE_INCONSISTENT', 'plan_not_active');
  const source = await readTodoStructureSource({ repoRoot, planKey });
  const binding = await readTodoStructureBinding({
    repoRoot, planKey, planVersion: member.plan.plan_version,
  });
  if (source === null || binding === null) return {
    status: 'not_enabled', enabled: false, freshness: null, stale_reasons: [],
    structure_set_digest: null, task: null, next_actions: [],
  };
  if (source.structure_set_digest !== binding.structure_set_digest) {
    return {
      status: 'unreadable', enabled: true, freshness: 'stale',
      stale_reasons: ['enabled_structure_source_unreadable'],
      structure_set_digest: source.structure_set_digest,
      task: null,
      next_actions: [`lattice todo structure compile --plan ${planKey} --input <file>`],
    };
  }
  const task = source.tasks.find(({ task_id: id }) => id === taskId);
  if (task === undefined) {
    return {
      status: 'unreadable', enabled: true, freshness: 'stale',
      stale_reasons: ['enabled_structure_task_missing'],
      structure_set_digest: source.structure_set_digest,
      task: null,
      next_actions: [`lattice todo structure compile --plan ${planKey} --input <file>`],
    };
  }
  const state = await readTodoStructureState({ repoRoot, store, planKey });
  return {
    status: 'available', enabled: true, freshness: state.status,
    stale_reasons: state.stale_reasons,
    structure_set_digest: source.structure_set_digest,
    task: structuredClone(task),
    next_actions: task.applicability === 'graph'
      ? [
        `lattice todo structure realize --plan ${planKey} --task ${taskId} --planned`,
        `lattice todo structure realize --plan ${planKey} --task ${taskId} --realized <actual-structure.json>`,
      ]
      : [],
  };
}

function designMemoProjection(task) {
  if (typeof task.design_memo === 'string') {
    // 書かれたmemo（NO_PLANを含む）には促しを繰り返さない（a27）。促しは欠けたmemoにだけ要る。
    return { status: 'available', markdown: task.design_memo, prompt: null };
  }
  return { status: 'missing_legacy', markdown: null, prompt: TODO_DESIGN_MEMO_PROMPT };
}

/**
 * 着手しようとしているtaskについて、記録済みの独立性から助言を組む（ADR 0128 Decision 5）。
 *
 * どの ready を取るかは助言のまま。記録があるのに対象工程が未検証なら呼び出し側が
 * start を拒否する（ADR 0182）。助言を計算できない状況——git HEADが読めない等——は
 * silent degradeせず、呼び出し側でstart自体を止める。
 */
async function startAdvisory({ repoRoot, store, projection, planKey, taskId }) {
  // u03 B16/B7: an unreadable record or an unresolved HEAD makes the record unusable for this
  // start; the start is recorded with the no-record advisory and a warning naming why.
  let unusable = null;
  let artifact = null;
  let currentBaseSha = null;
  try {
    artifact = await readTodoIndependenceArtifact({ repoRoot, store, planKey });
    if (artifact !== null) currentBaseSha = currentHeadSha(repoRoot);
  } catch (error) {
    if (!['INDEPENDENCE_ARTIFACT_INVALID', 'INDEPENDENCE_BASE_UNRESOLVED'].includes(error?.code)) throw error;
    unusable = error.code === 'INDEPENDENCE_ARTIFACT_INVALID' ? 'independence_record_unreadable' : 'git_head_unresolved';
    process.emitWarning(`todo start: independence record not used (${unusable}: ${error.detail?.reason ?? error.message})`,
      { code: 'LATTICE_START_INDEPENDENCE_UNUSABLE' });
    artifact = null;
  }
  // 調整方式の宣言（ob03）。未宣言はnullで、「まだ選んでいない」を意味する。
  const coordinationMode = store.members
    .find(({ descriptor }) => descriptor.plan_key === planKey)?.coordination?.mode ?? null;
  if (artifact === null && unusable === null && await declaredWithoutHead({ repoRoot, planKey, taskId })) {
    // declare-without-git: the row is recorded but a Store root with no commit cannot be observed.
    // Declared, never "safe": coverage says so and gate 1 lets the declared task start.
    return {
      coverage: 'declared_unobserved',
      drift_intersecting: null,
      conflicts_with_active: [],
      scope_expansion_recommendations: [],
      uncovered_active_task_ids: projection.active_set
        .filter((task) => task.plan_key === planKey).map(({ task_id: id }) => id),
      self_unknowns: [{ kind: 'observation_unavailable', ref: 'git_head_unresolved' }],
      guidance: todoIndependenceGuidance('independence_declared_unobserved', { planKey }),
    };
  }
  if (artifact === null) {
    // 記録が無ければ鮮度を語る相手がいない。HEADを要求すると、commitがまだ無いrepoで
    // 「判定できない」でなく「startできない」になってしまう。
    return {
      coverage: 'missing',
      drift_intersecting: null,
      conflicts_with_active: [],
      scope_expansion_recommendations: [],
      uncovered_active_task_ids: projection.active_set
        .filter((task) => task.plan_key === planKey).map(({ task_id: id }) => id),
      self_unknowns: [{ kind: 'witness_missing', ref: unusable ?? 'no_independence_record' }],
      guidance: selectIndependenceGuidance({
        coverage: 'missing', taskDeclared: false, taskStale: false, coordinationMode, planKey,
      }),
    };
  }
  const changedPaths = artifact.base_sha !== null && artifact.base_sha !== currentBaseSha
    ? changedPathsSince(repoRoot, artifact.base_sha) : null;
  const member = store.members.find(({ descriptor }) => descriptor.plan_key === planKey);
  const projected = projectIndependenceFrontier({
    artifact,
    readyTaskIds: projection.next_ready
      .filter((task) => task.plan_key === planKey).map(({ task_id: id }) => id),
    activeTaskIds: projection.active_set
      .filter((task) => task.plan_key === planKey).map(({ task_id: id }) => id),
    plan: member?.plan ?? { plan_version: null, topology_digest: null },
    currentBaseSha,
    changedPaths,
  });
  const selfUnknowns = projected.frontier.unknown
    .find((entry) => entry.task_id === taskId)?.unknowns ?? [];
  const conflictsWithActive = projected.frontier.conflicts_with_active
    .filter((entry) => entry.ready_task_id === taskId)
    .map((entry) => ({
      active_task_id: entry.active_task_id,
      type: entry.type,
      detail: entry.detail,
      kind: entry.kind,
      severability: entry.severability,
    }));
  const readyConflict = projected.frontier.serialize_pairs
    .find((pair) => pair.task_ids.includes(taskId)) ?? null;
  const declared = !selfUnknowns.some(({ kind }) => kind === 'witness_missing');
  return {
    coverage: projected.coverage,
    drift_intersecting: projected.drift === null
      ? null : projected.drift.intersecting_task_ids.includes(taskId),
    conflicts_with_active: conflictsWithActive,
    scope_expansion_recommendations: scopeExpansionRecommendations(
      Array.isArray(artifact.scope_expanded) ? artifact.scope_expanded : [],
    ).filter(({ task_id: expandedTaskId }) => expandedTaskId === taskId),
    uncovered_active_task_ids: projected.uncovered_active_task_ids,
    self_unknowns: selfUnknowns,
    guidance: selectIndependenceGuidance({
      coverage: projected.coverage,
      taskDeclared: declared,
      taskStale: selfUnknowns.some(({ kind }) => kind === 'record_stale'),
      contractSuperseded: isTodoIndependenceLegacyMarker(artifact),
      conflictWithActive: conflictsWithActive[0]?.severability ?? null,
      conflictBetweenReady: readyConflict?.severability ?? null,
      verdictsAbsent: selfUnknowns.some(({ kind }) => kind === 'plan_verdicts_absent'),
      coordinationMode, planKey,
    }),
  };
}

/**
 * xchart: the display envelope plus `external_tasks`, so a host computing readiness from it sees other charts too;
 * a100: plus `trees`, each task tree and its size, so the host never computes the graph.
 */
async function displayRead(repoRoot, env, { compact = false, open = false } = {}) {
  const display = await readTodoStoreForDisplay({ repoRoot });
  const externalTasks = display.store ? (await readTodoExternalTasks(display.store, env)).external_tasks : [];
  const result = { schema: 'lattice.todo_display_read_result.v1', ...display, external_tasks: externalTasks,
    trees: display.store ? projectTodoTrees(display.store) : [],
    ...(display.store && splitLabels(display.store).length > 0 ? { labels: splitLabels(display.store) } : {}),
    connections: display.store ? await displayConnections(repoRoot, { ...display.store, external_tasks: externalTasks }) : [],
    ...(display.store ? await waitersFields(display.store, env, { open }) : {}) };
  // trees, labels and connections are read from the full view above; only the shipped store is compacted
  // n3: who added each task (a plan revision, not a journal event), per verified member; a failed read is an empty map.
  const addedByPlan = compact || open ? await tasksAdded(repoRoot, result.store) : new Map();
  const createdByPlan = compact || open ? await plansCreatedBy(repoRoot, result.store) : new Map();
  const light = compact || open ? { ...result, schema: 'lattice.todo_display_compact_result.v1', store: result.store && compactDisplayStore(result.store, { addedByPlan, createdByPlan }) } : result;
  if (!open) return light;
  // next_ready (open v2): `todo status`'s list from this same verified read, so a host needs no second process or Store verification.
  const nextReady = display.state === 'verified'
    ? projectTodoStatus(externalTasks.length > 0 ? { ...display.store, external_tasks: externalTasks } : display.store,
      { planNotes: [], parallelCandidates: [], structureFinalizations: [] }).next_ready : null;
  return openDisplayResult({ ...light, next_ready: nextReady });
}

/** n3: `Map<plan_key, Map<task_id, {at, agent}>>` of the members that have a journal (a raw unverified member has none). */
async function tasksAdded(repoRoot, store) {
  const byPlan = new Map();
  for (const member of store?.members ?? []) {
    if (member.journal === undefined) continue;
    byPlan.set(member.plan.plan_key, await readTodoTaskAdded({ repoRoot, member }).catch(() => new Map()));
  }
  return byPlan;
}

/** s1: `Map<plan_key, {at, agent} | null>` of the members that have a journal; the Store port never throws. */
async function plansCreatedBy(repoRoot, store) {
  const byPlan = new Map();
  for (const member of store?.members ?? []) {
    if (member.journal !== undefined) byPlan.set(member.plan.plan_key, await readTodoPlanCreatedBy({ repoRoot, member }));
  }
  return byPlan;
}

const HISTORY_DEFAULT_LIMIT = 50;

/** `todo display history`: the display envelope plus one page of the tasks of closed trees (newest finish first). */
async function displayHistory(repoRoot, { limit, before }) {
  const display = await readTodoStoreForDisplay({ repoRoot });
  const trees = display.store ? projectTodoTrees(display.store) : [];
  const { state, verified_at: verifiedAt, source, inconsistency, dropped_members: dropped } = display;
  return { schema: 'lattice.todo_display_history_result.v1', state, verified_at: verifiedAt, source, inconsistency,
    dropped_members: dropped, ...closedDisplayHistory({ store: display.store, trees }, { limit, before }) };
}

/** `display history` flags by name (--json optional): `{limit, before}`, or null for an unknown flag, a bad limit or an unparsable cursor. */
function historyFlags(argv) {
  const flags = matchFlagCommand(argv, ['display', 'history'], TODO_FLAG_SPECS['display history']);
  if (flags === null || (flags.limit !== undefined && !/^[1-9][0-9]*$/.test(flags.limit))) return null;
  const before = flags.before === undefined ? null : decodeHistoryCursor(flags.before);
  return flags.before !== undefined && before === null ? null
    : { limit: flags.limit === undefined ? HISTORY_DEFAULT_LIMIT : Number(flags.limit), before };
}

/** 接続: `[{plan_key, task_id, connections}]` for every task that has any (the one list: 他条件に接続 and 優先接続). */
async function displayConnections(repoRoot, store) {
  // The display reads unverified members too and must not stop: an unreadable store shows no 接続.
  try {
    const full = await withTodoPriorityWaits(store, { repoRoot });
    const readiness = createTodoReadiness(full);
    return full.members.flatMap(({ plan }) => (plan.tasks ?? []).map((task) => ({ plan_key: plan.plan_key, task_id: task.task_id,
      connections: readiness.allConnections(readiness.key({ ...plan, task_id: task.task_id })) })))
      .filter(({ connections }) => connections.length > 0);
  } catch { return []; }
}

/** xchart: the Store plus its external predecessors' states; every readiness reader reads through this. */
async function readTodoStoreForReadiness({ repoRoot, env = process.env }) {
  return withTodoPriorityWaits(await withTodoExternalTasks(await readTodoStore({ repoRoot }), env), { repoRoot });
}

async function startTask({
  repoRoot, env, planKey, taskId, overrideReason,
}) {
  const store = await readTodoStoreForReadiness({ repoRoot, env });
  // startはready判定にしかprojectionを使わず、resultを出力しない。
  const projection = projectTodoStatus(store, TODO_STATUS_DISPATCH_ONLY);
  const readyTask = projection.next_ready.find((task) => (
    task.plan_key === planKey && task.task_id.toLowerCase() === taskId.toLowerCase()
  ));
  // u03 B8: `--parallel-frontier` is a policy flag; on a non-ready target it is simply ignored.
  const member = store.members.find(({ descriptor }) => descriptor.plan_key === planKey);
  if (member === undefined) throw new TodoStoreError('STORE_INCONSISTENT', 'plan_not_active');
  const taskMatches = member.plan.tasks.filter(({ task_id: candidate }) => (
    candidate.toLowerCase() === taskId.toLowerCase()
  ));
  if (taskMatches.length === 0) {
    throw new TodoStoreError('TASK_NOT_FOUND', 'task_not_found', undefined, {
      requested_task_id: taskId,
    });
  }
  if (taskMatches.length > 1) {
    throw new TodoStoreError('TASK_ID_AMBIGUOUS', 'task_id_case_ambiguous', undefined, {
      requested_task_id: taskId,
      matching_task_ids: taskMatches.map(({ task_id: candidate }) => candidate).sort(),
    });
  }
  const resolvedTaskId = readyTask?.task_id ?? taskMatches[0].task_id;
  const unchanged = await unchangedTransition(store, { env, planKey, taskId: resolvedTaskId, kind: 'start' });
  if (unchanged !== null) return unchanged;
  // noteはjournal appendより前に読む。壊れていてもstartは通す（ADR 0166 / 0181）。
  let noteContext;
  try {
    ({ context: noteContext } = await readTodoNoteContext({
      repoRoot, store, planKey, taskId: resolvedTaskId,
    }));
  } catch (error) {
    if (!['NOTE_LOG_CORRUPT', 'NOTE_PROJECTION_INVALID'].includes(error?.code)) {
      throw error;
    }
    noteContext = {
      schema: 'lattice.todo_note_context.unreadable.v1',
      project_id: member.plan.project_id,
      plan_key: planKey,
      task_id: resolvedTaskId,
      code: error.code,
      reason: error.detail?.reason ?? 'note_context_unreadable',
      next_action: `lattice todo note list --plan ${planKey} --json`,
    };
  }
  // 助言はjournalへ書く前に確定させる。助言はstartを止めない（u03 B1–B6）。
  const startAdvice = await startAdvisory({
    repoRoot, store, projection, planKey, taskId: resolvedTaskId,
  });
  const got = await readTaskRelations({ repoRoot, planKey, taskId: resolvedTaskId });
  const relations = relationsFrom(resolvedTaskId, got);
  const advisory = relations === null ? startAdvice : { ...startAdvice, relations };
  // ADR 0205 §1: a held task never reaches the gates; --override-reason (witness or enforced) starts it as today.
  if (readyTask !== undefined) {
    const held = await holdForSplit({ repoRoot, env, member, planKey, taskId: resolvedTaskId, read: got.read ?? null, overrideReason });
    if (held !== null) return held;
  }
  if (member.coordination?.mode === 'enforced' && !(await noCodeTask({ repoRoot, member, taskId: resolvedTaskId }))) {
    enforcedStartGate({ advisory, planKey, taskId: resolvedTaskId, overrideReason });
  }
  const structureContext = await startStructureContext({
    repoRoot, store, planKey, taskId: resolvedTaskId,
  });
  // u03 A88: feature context is advisory; an unusable backchain degrades to the v5 result.
  let featureContext = null;
  try {
    featureContext = await readTaskBackchainContext({
      repoRoot, plan: member.plan, taskId: resolvedTaskId,
    });
  } catch (error) {
    if (error?.code !== 'PLAN_BACKCHAIN_INVALID') throw error;
    process.emitWarning(`todo start: backchain not used (${error.detail?.reason ?? error.message}: ${error.detail?.pointer ?? ''})`,
      { code: 'LATTICE_START_BACKCHAIN_UNUSABLE' });
  }
  const started = await mutate({ repoRoot, env, planKey, taskId: resolvedTaskId, kind: 'start',
    payload: { override_reason: overrideReason }, advisory, noteContext,
    structureContext, featureContext, externalTasks: store.external_tasks ?? [] });
  return withSplitGuide({ repoRoot, member, planKey, taskId: resolvedTaskId, started });
}

/**
 * ADR 0205 §1 (b4): `todo start T` writes a function an in-progress task of another lane writes → add S (or join the open S on
 * that function) in one revision and keep T pending. null = start as today: no such overlap, no lane, override, a conversation
 * plan, or a plan a light revision cannot take (an unknown state is not dangerous: the warning names it, nothing is refused).
 */
async function holdForSplit({ repoRoot, env, member, planKey, taskId, read, overrideReason }) {
  if (overrideReason !== null || member.coordination?.mode === 'conversation') return null;
  const hold = planSplitHold({ member, taskId, read });
  if (hold === null) return null;
  const { applyPlanRevision, desiredFromPlan, lightRevisionExpresses } = await import('./plan-revise.mjs');
  const unsupported = (reason) => { process.emitWarning(`todo start: split not used (${reason})`, { code: 'LATTICE_START_SPLIT_UNSUPPORTED' }); return null; };
  if (!lightRevisionExpresses(member)) return unsupported('split_unsupported: the plan cannot take a light revision');
  const desired = desiredFromPlan(member.plan, { env });
  const ref = (id) => ({ project_id: member.plan.project_id, plan_key: planKey, task_id: id });
  desired.tasks = [...desired.tasks, ...hold.tasks];
  desired.hard_dependencies = [...desired.hard_dependencies, ...hold.edges.map(({ from, to }) => ({ from: ref(from), to: ref(to) }))];
  let applied;
  try {
    applied = await applyPlanRevision({ repoRoot, env, input: { schema: 'lattice.plan_revise_input.v1', desired },
      notes: hold.notes, splitMarks: hold.marks });
  } catch (error) {
    if (error?.detail?.reason === 'plan_revise_split_unsupported') {
      return unsupported('split_unsupported: the plan is bound to a feature chain');
    }
    throw error;
  }
  const lanes = hold.splits.map(({ task_id: id }) => [...hold.tasks, ...member.plan.tasks].find(({ task_id: other }) => other === id)?.lane);
  const result = { schema: 'lattice.todo_start_split_result.v1', project_id: member.plan.project_id, plan_key: planKey,
    plan_version: applied.plan_version, task_id: taskId, status: 'pending', splits: hold.splits,
    next_action: `wait: ${hold.splits.map(({ task_id: id }, index) => `${id} is in lane ${lanes[index]}`).join('; ')}; the chart offers ${taskId} again when every split it waits on is done or withdrawn.`,
    result_digest: '' };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

/** What the function-split commands need from this module: retire a task, and declare a row again (resolved at HEAD). */
const splitDeps = (repoRoot, planKey) => ({
  retire: (options) => retireTask(options),
  // strict: the cut must be on HEAD (ADR 0205 §5); the new-name rule (ADR 0204 §7) is for a member's own declare/add.
  declareRow: ({ taskId, flags }) => declareTaskRow({ repoRoot, planKey, taskId, flags, observable: headResolves(repoRoot), strict: true }),
});

/** ADR 0205 §3: starting the split task S shows the worker its members, the size of the cut and what to do (no member rule exists). */
async function withSplitGuide({ repoRoot, member, planKey, taskId, started }) {
  const mark = member.plan.tasks.find(({ task_id: id }) => id === taskId)?.function_split ?? null;
  if (mark === null || started.kind !== 'start') return started;
  const cost = await cutCost({ repoRoot, target: { path: mark.path, symbol: mark.symbol }, memberTaskIds: mark.members })
    .catch(() => ({ profile: null, reasons: ['cut_cost_failed'] }));
  const { result_digest: _digest, ...rest } = started;
  const result = { ...rest, function_split: { path: mark.path, symbol: mark.symbol, members: mark.members, cut_cost: cost,
    guide: splitGuide({ planKey, taskId, mark }) }, result_digest: '' };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

/**
 * a5c/a5d: the open function-level relations of one task, for `todo start` and `todo show` (ADR 0204 §5). One call reads the
 * plan's summary and this task's own small file, never the history (ADR 0203, a4c).
 * → null when the plan has none (the field is then left out), else `{open: [relationView], plan_relation_count, unresolved_count,
 * head_sha}`; an unreadable record is named, never refused: an unknown state is not dangerous.
 */
async function taskRelations({ repoRoot, planKey, taskId }) {
  return relationsFrom(taskId, await readTaskRelations({ repoRoot, planKey, taskId }));
}

/** `{read}` (null = the plan has none) or `{unreadable}`: `todo start` keeps the raw read for the split check. */
async function readTaskRelations({ repoRoot, planKey, taskId }) {
  try {
    return { read: await readTodoTaskRelations({ repoRoot, planKey, taskId }) };
  } catch (error) {
    return { unreadable: error?.detail?.reason ?? error?.code ?? 'relations_unreadable' };
  }
}

function relationsFrom(taskId, { read = null, unreadable = null }) {
  if (unreadable !== null) return { unreadable };
  if (read === null) return null;
  return { open: read.open.map((relation) => relationView(taskId, relation)),
    plan_relation_count: read.relation_count, unresolved_count: read.unresolved_count, head_sha: read.head_sha };
}

/** declare-without-git: HEAD does not resolve (no commit) and the plan's witness set records this task's row. */
async function declaredWithoutHead({ repoRoot, planKey, taskId }) {
  if (headResolves(repoRoot)) return false;
  const recorded = await readTodoWitnessSet({ repoRoot, planKey }).catch(() => null);
  return recorded?.plan_key === planKey && Object.hasOwn(recorded.manual_witness, taskId);
}

function headResolves(repoRoot) {
  try {
    currentHeadSha(repoRoot);
    return true;
  } catch (error) {
    if (error?.code === 'INDEPENDENCE_BASE_UNRESOLVED') return false;
    throw error;
  }
}

const declareCommand = (planKey, taskId) => `lattice todo independence witness declare --plan ${planKey} --task ${taskId}`
  + ' --owns <path>#<function>[,...] [--reads <path>#<function>,...] [--writes <path>,...]'
  + ' (a path alone only for a file with no functions or a new file)';

/**
 * g3: a task in a lane the host marked `no_code_lanes` (`chart set --no-code-lane`) touches no code, so gates 1–3 do not apply:
 * it counts as declared with an empty boundary and can neither conflict nor go stale. Lattice names no lane itself.
 * An unreadable chart meta means no lane is marked (the gates apply).
 */
async function noCodeTask({ repoRoot, member, taskId }) {
  const { lane, function_split: split } = member.plan.tasks.find(({ task_id: id }) => id === taskId) ?? {};
  // ADR 0205 §3: a split task overlaps its own members by construction and carries no witness row.
  if (split) return true;
  return (await readTodoChartMeta({ repoRoot }).catch(() => null))?.no_code_lanes?.includes(lane) ?? false;
}

/** ADR 0200 gates 1–3: an enforced plan does not start undeclared, stale or conflicting work. Reads the advisory only. */
function enforcedStartGate({ advisory, planKey, taskId, overrideReason }) {
  const unknown = (kind) => advisory.self_unknowns.some((entry) => entry.kind === kind);
  const refuse = (reason, detail) => {
    throw new TodoStoreError('TODO_TRANSITION_REFUSED', reason, undefined, { plan_key: planKey, task_id: taskId, ...detail });
  };
  if (advisory.coverage === 'missing' || unknown('witness_missing')) {
    refuse('enforced_witness_undeclared', { next_action: `Declare the functions ${taskId} touches, then start again: \`${declareCommand(planKey, taskId)}\`.` });
  }
  if (advisory.drift_intersecting === true || unknown('record_stale')) {
    refuse('enforced_witness_stale', { next_action: `Main changed under ${taskId}'s declared files since the check: declare them again (it recompiles), then start: \`${declareCommand(planKey, taskId)}\`.` });
  }
  if (advisory.conflicts_with_active.length > 0 && overrideReason === null) {
    const active = advisory.conflicts_with_active.map(({ active_task_id: id }) => id);
    refuse('enforced_conflict_with_active', { conflicts_with_active: advisory.conflicts_with_active,
      next_action: `${taskId} overlaps in-progress ${active.join(', ')}: make it a 前工程 with \`lattice todo predecessor add --plan ${planKey} --task ${taskId} --after ${planKey}/${active[0]} --reason <text>\`,`
        + ` or start anyway with \`lattice todo start --plan ${planKey} --task ${taskId} --override-reason <text>\` (the reason is recorded).` });
  }
}

// plan改訂でcarryされたin-progress ToDoの再束縛入口（ADR 0191）。task状態・開始時刻は
// 変えず、現plan_version・現actorのstart束縛だけをjournalへ積む。runtime intakeは
// literal startだけを束縛に使いcarryを推定しないため、改訂を跨いだ進行中工程の
// 再開はこの入口だけが正規経路になる。advisory・independence gateは初回startで
// 済んでいるため再適用しない。
// actor: 改訂が運ぶstartの記録者。渡せば現在の席でなくその記録者でrebind startを積む（a16）。
export async function rebindStart({ repoRoot, env, planKey, taskId, reason, actor = null }) {
  const store = await readTodoStore({ repoRoot });
  const member = store.members.find(({ descriptor }) => descriptor.plan_key === planKey);
  if (member === undefined) throw new TodoStoreError('STORE_INCONSISTENT', 'plan_not_active');
  const task = member.tasks.find(({ task_id: candidate }) => candidate === taskId);
  if (task === undefined) {
    throw new TodoStoreError('TASK_NOT_FOUND', 'task_not_found', undefined, {
      requested_task_id: taskId,
    });
  }
  if (task.status !== 'in-progress') {
    throw new TodoStoreError('TASK_START_BINDING_UNSUPPORTED', 'rebind_requires_in_progress', undefined, {
      task_id: taskId, status: task.status,
    });
  }
  let noteContext;
  try {
    ({ context: noteContext } = await readTodoNoteContext({ repoRoot, store, planKey, taskId }));
  } catch (error) {
    if (!['NOTE_LOG_CORRUPT', 'NOTE_PROJECTION_INVALID'].includes(error?.code)) throw error;
    noteContext = {
      schema: 'lattice.todo_note_context.unreadable.v1',
      project_id: member.plan.project_id,
      plan_key: planKey,
      task_id: taskId,
      code: error.code,
      reason: error.detail?.reason ?? 'note_context_unreadable',
      next_action: `lattice todo note list --plan ${planKey} --json`,
    };
  }
  return mutate({
    repoRoot, env, planKey, taskId, kind: 'start',
    payload: { start_mode: 'rebind', reason }, noteContext, actor,
  });
}

/**
 * perf-rebind: rebind every carried in-progress task after a revision with the same start event and validator as
 * `rebindStart`, but one store read and one external-chart read for all of them (the caller has the store and drops the
 * per-task result, so no per-task store or note-context read). Each event is still its own locked append, so a
 * refusal names its task. `tasks: [{task_id, actor}]`; calls `onFailure(taskId, error)` and stops at the first refusal.
 */
export async function rebindCarriedStarts({ repoRoot, env, store, planKey, tasks, reason, onFailure }) {
  if (tasks.length === 0) return;
  const validator = externalValidator((await readTodoExternalTasks(store, env)).external_tasks);
  const writer = createTodoStoreWriter({ caller: 'g5-authoring' });
  for (const { task_id: taskId, actor } of tasks) {
    try {
      await appendTodoEvent({ ...publication('rebind', taskId), validateProspectiveEvent: validator, repoRoot, writer, planKey,
        event: { kind: 'start', task_id: taskId, actor: actor ?? resolveTodoActor(env),
          payload: { start_mode: 'rebind', reason } } });
    } catch (error) {
      onFailure(taskId, error);
    }
  }
}

async function retractStart({ repoRoot, env, planKey, taskId, reason }) {
  const store = await readTodoStore({ repoRoot });
  const binding = resolveTodoStartRetractionBinding(store, { planKey, taskId });
  return withStartRetractionGuard({
    repoRoot,
    planKey,
    taskId: binding.task_id,
    activationEventDigest: binding.activation_event_digest,
    action: () => mutate({
      repoRoot, env, planKey, taskId: binding.task_id, kind: 'start_retracted',
      payload: { reason, target_start_digest: binding.activation_event_digest },
    }),
  });
}

/**
 * `phase accept|reject`: the decision binds to the current review and records an optional --message.
 * No evidence is asked for; the phase closes on the decision alone.
 */
async function phaseDecision({ repoRoot, env, planKey, phaseId, outcome, message = null, reason = null }) {
  const store = await readTodoStore({ repoRoot });
  const member = store.members.find(({ plan }) => plan.plan_key === planKey);
  if (member === undefined) {
    throw new TodoStoreError('PHASE_DECISION_INVALID', 'plan_not_active', undefined, { plan_key: planKey });
  }
  const state = member.phases.find(({ phase_id: current }) => current === phaseId);
  if (state === undefined) {
    throw new TodoStoreError('PHASE_DECISION_INVALID', 'phase_not_found', undefined, {
      plan_key: planKey, phase_id: phaseId,
      phases: todoPhaseDefinitions(member.plan).map(({ phase_id: id }) => id),
    });
  }
  if (state.status !== 'reviewing' || state.review_event_digest === null) {
    throw new TodoStoreError('PHASE_DECISION_INVALID', 'phase_not_reviewing', undefined, {
      plan_key: planKey, phase_id: phaseId, status: state.status,
      next_action: `lattice todo phase review --plan ${planKey} --phase ${phaseId} --reason <text>`,
    });
  }
  const payload = {
    review_event_digest: state.review_event_digest,
    ...(outcome === 'reject' ? { reason } : {}),
    ...(message === null ? {} : { message }),
  };
  return phaseMutation({ repoRoot, env, planKey, phaseId, kind: `phase_${outcome}`, payload });
}

async function phaseMutation({ repoRoot, env, planKey, phaseId, kind, payload }) {
  if (kind === 'phase_close_unaudited') {
    // ADR 0200 gate 5: an enforced plan keeps the audit its author required for a heavy phase.
    const member = (await readTodoStore({ repoRoot })).members.find(({ descriptor }) => descriptor.plan_key === planKey);
    const phase = member === undefined ? undefined
      : todoPhaseDefinitions(member.plan).find(({ phase_id: id }) => id === phaseId);
    if (phaseAuditRequired(member, phase?.gate_policy)) {
      throw new TodoStoreError('TODO_TRANSITION_REFUSED', 'enforced_heavy_phase_unaudited', undefined, {
        plan_key: planKey, phase_id: phaseId,
        next_action: `Audit it: \`lattice todo phase review --plan ${planKey} --phase ${phaseId} --reason <text>\` then \`lattice todo phase accept --plan ${planKey} --phase ${phaseId}\``
          + ' (a --message <text> is optional); or revise the phase to a non-heavy gate_policy with `lattice plan revise` (recorded).',
      });
    }
  }
  const { event, snapshot, phases } = await appendTodoEvent({
    validateProspectiveEvent,
    repoRoot, writer: createTodoStoreWriter({ caller: 'g5-authoring' }), planKey,
    event: { kind, phase_id: phaseId, actor: resolveTodoActor(env), payload },
  });
  // snapshot.phasesはv1(phase無しplan)には存在しない。導出ビュー`phases`を見る
  // (これは暗黙のterminal-audit Phaseにも常に埋まっている)。
  const phase = phases.find(({ phase_id: current }) => current === phaseId);
  if (phase === undefined) throw new TodoStoreError('STORE_INCONSISTENT', 'phase_not_active');
  const result = {
    schema: 'lattice.phase_mutation_result.v1', project_id: event.project_id,
    plan_key: event.plan_key, plan_version: event.plan_version, phase_id: event.phase_id,
    kind: event.kind, sequence: event.sequence, event_digest: event.event_digest,
    journal_head_digest: event.event_digest, snapshot_digest: snapshot.snapshot_digest,
    status: phase.status,
    result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

/**
 * 調整方式を宣言する（ob03・オーナー裁定C①）。
 *
 * witnessが全planの暗黙義務だった時、「誰がやるか」が誰にも属さず、正確な案内が素通りされた。
 * 起票後にこのコマンドで明示選択させ、eventのactorへ帰属を残す。宣言はdispatchを変えない
 * ——未宣言でもready frontierは通常どおり出る（ADR 0160・ob04のProtected behavior）。
 */
async function independenceMode({ repoRoot, env, planKey, mode, reason }) {
  const { event } = await appendTodoEvent({
    validateProspectiveEvent,
    repoRoot, writer: createTodoStoreWriter({ caller: 'g5-authoring' }), planKey,
    event: { kind: 'coordination_mode', actor: resolveTodoActor(env), payload: { mode, reason } },
  });
  const result = {
    schema: 'lattice.todo_coordination_mode_result.v1', project_id: event.project_id,
    plan_key: event.plan_key, plan_version: event.plan_version,
    mode: event.payload.mode, reason: event.payload.reason,
    declared_by: event.actor, declared_at: event.recorded_at,
    // 宣言はplan-scoped chainのheadを進める。lifecycle journalのheadは動かない——
    // 「作業が進んだ」の意味をここへ混ぜないため、journal_head_digestは返さない。
    sequence: event.sequence, event_digest: event.event_digest,
    plan_scoped_head_digest: event.event_digest,
    result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

const dependencyRef = (store, planKey, taskId) => ({
  project_id: store.project_id, plan_key: planKey, task_id: taskId });

/**
 * 同一plan内の依存の変更を軽量改訂として適用する(a14)。現行planから作った desired の辺だけを
 * 足す/外し、共有の applyPlanRevision(公開→履歴note→作業中taskの結び直し)に任せる。
 * 理由は plan の履歴noteに `dependency <operation> <from>→<to>: <reason>` として残る。
 */
async function dependencyRevision({
  repoRoot, env, store, member, operation, fromTaskId, toTaskId, reason,
}) {
  const { applyPlanRevision, desiredFromPlan } = await import('./plan-revise.mjs');
  const planKey = member.plan.plan_key;
  const desired = desiredFromPlan(member.plan, { env });
  const from = dependencyRef(store, planKey, fromTaskId);
  const to = dependencyRef(store, planKey, toTaskId);
  desired.hard_dependencies = operation === 'connect'
    ? [...desired.hard_dependencies, { from, to }]
    : desired.hard_dependencies.filter((edge) => !(edge.from.task_id === fromTaskId
      && edge.to.task_id === toTaskId));
  let applied;
  try {
    applied = await applyPlanRevision({
      repoRoot, env, input: { schema: 'lattice.plan_revise_input.v1', desired },
      notes: [{ task_id: fromTaskId,
        body: dependencyNoteBody(operation, fromTaskId, toTaskId, reason) }],
    });
  } catch (error) {
    // a18: the new edge closes a cycle; nothing stored is inconsistent, so name the edge and the path.
    if (operation === 'connect' && error instanceof TodoStoreError && error.detail?.reason === 'merged_cycle') {
      throw new TodoStoreError('DEPENDENCY_CYCLE', 'dependency_cycle', undefined, {
        from, to, cycle: error.detail.cycle ?? null });
    }
    throw error;
  }
  const result = {
    schema: 'lattice.todo_dependency_revision_result.v1', project_id: store.project_id,
    plan_key: planKey, operation, from, to, reason, actor: desired.actor,
    plan_version: applied.plan_version, revision_digest: applied.revision.revision_digest,
    rebound_task_ids: applied.rebound_task_ids, ...(applied.advice === undefined ? {} : { advice: applied.advice }),
    result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

/**
 * `todo update`: a pending task's title and/or design memo, through the same light revision as `todo predecessor`
 * (every other task, edge, 接続 and in-progress actor is carried; a backchain-bound plan keeps its binding, so a later
 * `plan backchain --draft` stays valid; the memo given is the task's own text, the generated 機能契約 is appended again).
 */
async function updateTask({ repoRoot, env, planKey, taskId, title, designMemo, reason }) {
  const blank = (value) => value !== undefined && value.trim() === '';
  if ((title === undefined && designMemo === undefined) || blank(title) || blank(designMemo)) {
    throw new TodoStoreError('INPUT_INVALID', 'todo_update_requires_field', undefined, {
      pointer: title === undefined ? '--design-memo' : '--title', plan_key: planKey, task_id: taskId,
      next_action: `lattice todo update --plan ${planKey} --task ${taskId} [--title <text>] [--design-memo <text>] --reason <text>: give at least one of --title or --design-memo, non-empty.` });
  }
  const store = await readTodoStore({ repoRoot });
  const member = store.members.find(({ plan }) => plan.plan_key === planKey);
  if (member === undefined) throw new TodoStoreError('STORE_INCONSISTENT', 'plan_not_active', undefined, { plan_key: planKey });
  if (!member.plan.tasks.some(({ task_id: id }) => id === taskId)) {
    throw new TodoStoreError('TASK_NOT_FOUND', 'task_not_found', undefined, { requested_task_id: taskId });
  }
  const status = member.tasks.find(({ task_id: id }) => id === taskId)?.status;
  if (status !== 'pending') {
    throw new TodoStoreError('TODO_TRANSITION_REFUSED', 'todo_update_requires_pending', undefined, {
      plan_key: planKey, task_id: taskId, status,
      next_action: status === 'in-progress'
        ? `${taskId} is in progress: record the change with \`lattice todo note --plan ${planKey} --task ${taskId}\`, or \`lattice todo retract --plan ${planKey} --task ${taskId} --reason <text>\` first and update it while it is pending.`
        : `${taskId} is ${status}: only a pending task is updated (\`lattice todo show --plan ${planKey} --task ${taskId} --json\`).` });
  }
  const { applyPlanRevision, desiredFromPlan } = await import('./plan-revise.mjs');
  const desired = desiredFromPlan(member.plan, { env });
  desired.tasks = desired.tasks.map((task) => (task.task_id !== taskId ? task
    : { ...task, ...(title === undefined ? {} : { title }), ...(designMemo === undefined ? {} : { design_memo: designMemo }) }));
  const applied = await applyPlanRevision({ repoRoot, env, input: { schema: 'lattice.plan_revise_input.v1', desired },
    notes: [{ task_id: taskId, body: todoUpdateNoteBody(taskId, reason) }] });
  const result = {
    schema: 'lattice.todo_update_result.v1', project_id: store.project_id, plan_key: planKey, task_id: taskId,
    updated: [...(title === undefined ? [] : ['title']), ...(designMemo === undefined ? [] : ['design_memo'])],
    reason, actor: desired.actor, unchanged: applied.revision === null,
    plan_version: applied.plan_version, revision_digest: applied.revision?.revision_digest ?? null,
    rebound_task_ids: applied.rebound_task_ids, ...(applied.advice === undefined ? {} : { advice: applied.advice }),
    result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

/**
 * ADR 0204: the functions the new task changes, written once now. The task is already added; nothing here can refuse the add,
 * so a failure comes back as `declaration` (`written: false`) and the same flags are given again to `witness declare`.
 * Without seeds the title and design memo are searched for names that exist in the code graph; those are proposed, never recorded.
 */
export async function declareOnAdd({ repoRoot, planKey, taskId, flags }) {
  const seeded = (value) => typeof value === 'string' || Array.isArray(value);
  if (!seeded(flags.owns) && !seeded(flags.reads)) {
    const proposed = await proposeFromText({ root: repoRoot, observable: headResolves(repoRoot), title: flags.title, memo: flags['design-memo'] });
    return { written: false, resolved: [], unresolved: [], malformed: [], proposed };
  }
  try {
    const { declaration } = await declareTaskRow({ repoRoot, planKey, taskId, flags, observable: headResolves(repoRoot) });
    // as witness declare: a row not written says what to correct and that the same flags go to `witness declare` (ADR 0204 §7.4)
    return declaration.written || declaration.malformed.length + declaration.unresolved.length === 0 ? declaration
      : { ...declaration, next_action: declarationNextAction(planKey, taskId, declaration) };
  } catch (error) {
    if (!(error instanceof TodoStoreError)) throw error;
    return { written: false, resolved: [], unresolved: [], malformed: [],
      refused: { code: error.code, ...error.detail } };
  }
}

/**
 * Plan create/revise input `tasks[].touches` (ADR 0204 §6): declared after the plan is written, one row per task through the same
 * path as `todo add`. A task's failure comes back under its id and never undoes the plan. → `{task_id: declaration}`, or null.
 * shortcut: one Resolve and one witness write per task; batch them when a plan routinely declares dozens of tasks.
 */
export async function declareTouches({ repoRoot, planKey, touches }) {
  if (touches.length === 0) return null;
  const declarations = {};
  for (const { task_id: taskId, owns, reads } of touches) {
    declarations[taskId] = await declareOnAdd({ repoRoot, planKey, taskId, flags: { owns, reads } });
  }
  return declarations;
}

const samePlanEdge = (member, fromTaskId, toTaskId) => member.plan.hard_dependencies.some((edge) => (
  edge.from.task_id === fromTaskId && edge.to.task_id === toTaskId));

/**
 * 開発中に発見した依存を接続する。同一planの辺はplan本体の軽量改訂(a14)、plan跨ぎは
 * consumer planのplan-scoped chainへ。
 */
async function dependencyConnect(options) {
  const { repoRoot, env, fromProjectId = null, fromPlanKey, fromTaskId, toPlanKey, toTaskId, reason } = options;
  const store = await readTodoStore({ repoRoot });
  // xchart: --from-project omitted or this project = the in-chart routes below, unchanged.
  if (fromProjectId !== null && fromProjectId !== store.project_id) return dependencyConnectExternal({ ...options, store });
  if (fromPlanKey !== toPlanKey) return dependencyConnectLedger(options);
  const member = store.members.find(({ plan }) => plan.plan_key === fromPlanKey);
  const tasks = member?.plan.tasks ?? [];
  // 台帳経路と同じ事前検査(plan不在・task不在・自己辺・既存辺・完了済み終点)の拒否を保つ。
  if (member === undefined || !tasks.some(({ task_id: id }) => id === fromTaskId)
    || !tasks.some(({ task_id: id }) => id === toTaskId) || fromTaskId === toTaskId) {
    return dependencyConnectLedger(options);
  }
  // a28: an edge already in the plan body or the ledger is the requested state; nothing is added twice.
  if (samePlanEdge(member, fromTaskId, toTaskId) || liveLedgerEdge(store, options)) {
    return dependencyUnchanged(store, options);
  }
  if (member.tasks.find(({ task_id: id }) => id === toTaskId)?.status === 'done') {
    throw new TodoStoreError('DEPENDENCY_INVALID', 'dependency_target_terminal');
  }
  const { lightRevisionExpresses } = await import('./plan-revise.mjs');
  // 軽量改訂で表せないplan(create v1〜v3由来・源泉束縛・compile_binding付き)は、従来どおり台帳へ積む。
  if (!lightRevisionExpresses(member)) return dependencyConnectLedger(options);
  return dependencyRevision({
    repoRoot, env, store, member, operation: 'connect', fromTaskId, toTaskId, reason });
}

/** A live ledger edge with these endpoints (cross-plan, or an earlier same-plan connect). */
function liveLedgerEdge(store, { fromProjectId = null, fromPlanKey, fromTaskId, toPlanKey, toTaskId }) {
  return projectTodoCrossPlanDependencies(store.members).some((dependency) => (
    dependency.from.project_id === (fromProjectId ?? store.project_id) && dependency.from.plan_key === fromPlanKey && dependency.from.task_id === fromTaskId
    && dependency.to.plan_key === toPlanKey && dependency.to.task_id === toTaskId));
}

/** a28: connect of an existing edge succeeds unchanged, like a repeated done/block/retire (a12). */
function dependencyUnchanged(store, { fromProjectId = null, fromPlanKey, fromTaskId, toPlanKey, toTaskId }) {
  const from = { project_id: fromProjectId ?? store.project_id, plan_key: fromPlanKey, task_id: fromTaskId };
  const to = { project_id: store.project_id, plan_key: toPlanKey, task_id: toTaskId };
  const result = {
    schema: 'lattice.todo_dependency_unchanged_result.v1', project_id: store.project_id,
    operation: 'connect', from, to, unchanged: true,
    next_action: `${fromPlanKey}/${fromTaskId} -> ${toPlanKey}/${toTaskId} already exists; nothing was recorded`
      + ` (see \`lattice plan show ${toPlanKey} --json\`).`,
    result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

/** 台帳(cross_plan_dependency event)への接続。plan跨ぎの本線。 */
async function dependencyConnectLedger({
  repoRoot, env, fromPlanKey, fromTaskId, toPlanKey, toTaskId, reason,
}) {
  const store = await readTodoStore({ repoRoot });
  const dependencyMember = (planKey) => {
    const member = store.members.find(({ plan }) => plan.plan_key === planKey);
    if (member === undefined) {
      throw new TodoStoreError('DEPENDENCY_INVALID', 'dependency_plan_not_found', undefined, {
        plan_key: planKey,
      });
    }
    return member;
  };
  const source = dependencyMember(fromPlanKey);
  const target = dependencyMember(toPlanKey);
  const endpoints = { fromPlanKey, fromTaskId, toPlanKey, toTaskId };
  if (!source.plan.tasks.some(({ task_id: taskId }) => taskId === fromTaskId)) {
    throw new TodoStoreError('DEPENDENCY_INVALID', 'dependency_task_not_found', undefined, {
      plan_key: fromPlanKey, task_id: fromTaskId,
    });
  }
  if (!target.plan.tasks.some(({ task_id: taskId }) => taskId === toTaskId)) {
    throw new TodoStoreError('DEPENDENCY_INVALID', 'dependency_task_not_found', undefined, {
      plan_key: toPlanKey, task_id: toTaskId,
    });
  }
  if (liveLedgerEdge(store, endpoints)) return dependencyUnchanged(store, endpoints);
  const from = {
    project_id: store.project_id, plan_key: fromPlanKey, task_id: fromTaskId,
  };
  from.expected_topology_digest = todoTaskPin(from); // ADR 0206: the edge depends on its source task, not on the plan's other tasks
  const to = {
    project_id: store.project_id, plan_key: toPlanKey, task_id: toTaskId,
    expected_topology_digest: target.plan.topology_digest,
  };
  return appendLedgerEdge({ repoRoot, env, store, from, to, reason });
}

async function appendLedgerEdge({ repoRoot, env, store, from, to, reason }) {
  const { event } = await appendTodoEvent({
    validateProspectiveEvent,
    ...publication('event'), repoRoot, writer: createTodoStoreWriter({ caller: 'g5-authoring' }), planKey: to.plan_key,
    event: {
      kind: 'cross_plan_dependency', actor: resolveTodoActor(env), payload: { from, to, reason },
    },
  });
  const result = {
    schema: 'lattice.todo_dependency_connect_result.v1', project_id: store.project_id,
    from: event.payload.from, to: event.payload.to, reason: event.payload.reason,
    connected_by: event.actor, connected_at: event.recorded_at,
    event_digest: event.event_digest, plan_scoped_head_digest: event.event_digest,
    result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

/**
 * xchart: wait on a task of another chart. The other chart is read read-only (plan, task, topology, cycle);
 * the edge is the existing ledger event on this chart's to-plan, nothing is written there.
 */
async function dependencyConnectExternal({
  repoRoot, env, store, fromProjectId, fromPlanKey, fromTaskId, toPlanKey, toTaskId, reason,
}) {
  const target = store.members.find(({ plan }) => plan.plan_key === toPlanKey);
  if (target === undefined) {
    throw new TodoStoreError('DEPENDENCY_INVALID', 'dependency_plan_not_found', undefined, { plan_key: toPlanKey });
  }
  if (!target.plan.tasks.some(({ task_id: taskId }) => taskId === toTaskId)) {
    throw new TodoStoreError('DEPENDENCY_INVALID', 'dependency_task_not_found', undefined, {
      plan_key: toPlanKey, task_id: toTaskId,
    });
  }
  const endpoints = { fromProjectId, fromPlanKey, fromTaskId, toPlanKey, toTaskId };
  if (liveLedgerEdge(store, endpoints)) return dependencyUnchanged(store, endpoints);
  const other = await readTodoExternalChart(env, fromProjectId);
  const source = other.members.find(({ plan }) => plan.plan_key === fromPlanKey);
  if (source === undefined) {
    throw new TodoStoreError('DEPENDENCY_INVALID', 'dependency_plan_not_found', undefined, {
      project_id: fromProjectId, plan_key: fromPlanKey,
    });
  }
  if (!source.plan.tasks.some(({ task_id: taskId }) => taskId === fromTaskId)) {
    throw new TodoStoreError('DEPENDENCY_INVALID', 'dependency_task_not_found', undefined, {
      project_id: fromProjectId, plan_key: fromPlanKey, task_id: fromTaskId,
    });
  }
  const from = { project_id: fromProjectId, plan_key: fromPlanKey, task_id: fromTaskId,
    expected_topology_digest: source.plan.topology_digest };
  const to = { project_id: store.project_id, plan_key: toPlanKey, task_id: toTaskId,
    expected_topology_digest: target.plan.topology_digest };
  const cycle = await externalCycle({ env, fromStore: other, from, to, localStore: store });
  if (cycle !== null) {
    throw new TodoStoreError('DEPENDENCY_CYCLE', 'cross_plan_dependency_cycle', undefined, { from, to, cycle });
  }
  return appendLedgerEdge({ repoRoot, env, store, from, to, reason });
}

// connectの対。同一planでplan本体が持つ辺は軽量改訂で外し(a14)、それ以外は台帳の除去へ。
async function dependencyDisconnect(options) {
  const { repoRoot, env, fromPlanKey, fromTaskId, toPlanKey, toTaskId, reason } = options;
  // xchart: --from-project equal to this project is the in-chart route.
  const fromProjectId = options.fromProjectId === null || options.fromProjectId === undefined
    || options.fromProjectId === (await readTodoStore({ repoRoot })).project_id ? null : options.fromProjectId;
  if (fromProjectId !== null) return dependencyDisconnectLedger({ ...options, fromProjectId });
  if (fromPlanKey === toPlanKey) {
    const store = await readTodoStore({ repoRoot });
    const member = store.members.find(({ plan }) => plan.plan_key === fromPlanKey);
    if (member !== undefined && samePlanEdge(member, fromTaskId, toTaskId)) {
      return dependencyRevision({
        repoRoot, env, store, member, operation: 'disconnect', fromTaskId, toTaskId, reason });
    }
  }
  return dependencyDisconnectLedger(options);
}

// 誤って張った線の除去（tombstone）。端点で一意に生きた接続を特定し、
// その接続eventが積まれているplanのplan-scoped chainへ除去eventを積む。
async function dependencyDisconnectLedger({
  repoRoot, env, fromProjectId = null, fromPlanKey, fromTaskId, toPlanKey, toTaskId, reason,
}) {
  const store = await readTodoStore({ repoRoot });
  const live = projectTodoCrossPlanDependencies(store.members).filter((dependency) => (
    dependency.from.project_id === (fromProjectId ?? store.project_id) && dependency.from.plan_key === fromPlanKey && dependency.from.task_id === fromTaskId
    && dependency.to.plan_key === toPlanKey && dependency.to.task_id === toTaskId
  ));
  if (live.length === 0) {
    const from = { ...(fromProjectId === null ? {} : { project_id: fromProjectId }), plan_key: fromPlanKey, task_id: fromTaskId };
    const to = { plan_key: toPlanKey, task_id: toTaskId };
    if (fromPlanKey === toPlanKey && fromProjectId === null) {
      const member = store.members.find(({ plan }) => plan.plan_key === toPlanKey);
      const predecessors = (member?.plan.hard_dependencies ?? [])
        .filter((edge) => edge.to.task_id === toTaskId).map((edge) => edge.from.task_id).sort();
      throw new TodoStoreError('DEPENDENCY_NOT_FOUND', 'dependency_not_found', undefined, {
        from, to, predecessors,
        next_action: `${toPlanKey} has no dependency ${fromTaskId} -> ${toTaskId}`
          + ` (${toTaskId} depends on ${predecessors.length === 0 ? 'nothing in this plan' : predecessors.join(', ')});`
          + ` see \`lattice plan show ${toPlanKey} --json\`.`,
      });
    }
    throw new TodoStoreError('DEPENDENCY_NOT_FOUND', 'cross_plan_dependency_not_found', undefined, { from, to });
  }
  const [target] = live;
  const owner = store.members.find((member) => (member.plan_scoped?.events ?? [])
    .some((event) => event.event_digest === target.event_digest));
  const { event } = await appendTodoEvent({
    validateProspectiveEvent,
    ...publication('event'), repoRoot, writer: createTodoStoreWriter({ caller: 'g5-authoring' }), planKey: owner.plan.plan_key,
    event: {
      kind: 'cross_plan_dependency_removed', actor: resolveTodoActor(env),
      payload: { target_event_digest: target.event_digest, reason },
    },
  });
  const result = {
    schema: 'lattice.todo_dependency_disconnect_result.v1', project_id: store.project_id,
    from: target.from, to: target.to, reason,
    removed_event_digest: target.event_digest,
    disconnected_by: event.actor, disconnected_at: event.recorded_at,
    event_digest: event.event_digest,
    result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

/** `dependency connect|disconnect` is an alias for one minor version: each run says which of the two commands replaces it. */
function retiredDependencyCommand(stderr, operation, flags, result) {
  const edge = `--plan ${flags['to-plan']} --task ${flags['to-task']}`;
  const use = flags['from-project'] === undefined
    ? `lattice todo predecessor ${operation} ${edge} --after ${flags['from-plan']}/${flags['from-task']} --reason <text>`
    : `lattice todo connect condition ${operation} ${edge} --to task:${flags['from-project']}/${flags['from-plan']}/${flags['from-task']} --reason <text>`;
  stderr.write(`${JSON.stringify({ schema: 'lattice.todo_command_retired.v1', command: `todo dependency ${operation === 'add' ? 'connect' : 'disconnect'}`,
    still_works_until: 'the next minor version', use })}\n`);
  return result;
}

// 前工程 (`todo predecessor`) and 他条件に接続 (`todo connect condition`) are two commands with disjoint targets
// ([connect flow](../docs/architecture/dfd-connect.md)): each refuses the other's target and names the right command.

/** `<plan>/<task>` (this chart); `<project>/<plan>/<task>` or a `task:`/`schedule:` target are another chart or a schedule. */
export function parsePredecessorTarget(text, projectId) {
  if (typeof text !== 'string') return null;
  if (/^schedule:/u.test(text)) return { sameChart: false };
  const parts = text.replace(/^task:/u, '').split('/');
  if (parts.length < 2 || parts.length > 3 || !parts.every(isTodoIdentifier)) return null;
  const [owner, planKey, taskId] = parts.length === 3 ? parts : [projectId, ...parts];
  return { sameChart: owner === projectId, projectId: owner, planKey, taskId };
}

/** `task:<project>/<plan>/<task>` or `schedule:<id>` (id: printable ASCII, no spaces, <= 128). null when malformed (exit 2, pointer --to). */
function parseConditionTarget(text, projectId) {
  if (typeof text !== 'string') return null;
  if (text.startsWith('schedule:')) {
    const id = text.slice('schedule:'.length);
    return /^[!-~]{1,128}$/u.test(id) ? { kind: 'schedule', id, ref: id } : null;
  }
  const parts = text.startsWith('task:') ? text.slice('task:'.length).split('/') : [];
  if (parts.length !== 3 || !parts.every(isTodoIdentifier)) return null;
  const [owner, planKey, taskId] = parts;
  return { kind: 'task', projectId: owner, planKey, taskId, ref: `${owner}/${planKey}/${taskId}`, sameChart: owner === projectId };
}

async function predecessorChange({ repoRoot, env, operation, planKey, taskId, after, reason }) {
  const store = await readTodoStore({ repoRoot });
  const target = parsePredecessorTarget(after, store.project_id);
  if (target === null) {
    throw new TodoStoreError('DEPENDENCY_INVALID', 'predecessor_target_invalid', undefined, {
      after, next_action: 'Name the 前工程 as `<plan>/<task>`, a task on this chart (task ids: `lattice plan show <plan> --json`).' });
  }
  if (!target.sameChart) {
    throw new TodoStoreError('CONNECTION_INVALID', 'predecessor_target_not_same_chart', undefined, {
      after,
      next_action: `${after} is not a task on this chart, so it is a 接続, not a 前工程: \`lattice todo connect condition ${operation}`
        + ` --plan ${planKey} --task ${taskId} --to ${/^(task|schedule):/u.test(after) ? after : `task:${after}`} --reason <text>\`.`,
    });
  }
  const options = {
    repoRoot, env, fromProjectId: null, fromPlanKey: target.planKey, fromTaskId: target.taskId,
    toPlanKey: planKey, toTaskId: taskId, reason,
  };
  return operation === 'add' ? dependencyConnect(options) : dependencyDisconnect(options);
}

function connectionResult(store, { operation, planKey, taskId, target, event = null, unchanged = false, reason = null, evidence = null, next_action = null }) {
  const result = {
    schema: unchanged ? 'lattice.todo_connection_unchanged_result.v1' : 'lattice.todo_connection_result.v1',
    project_id: store.project_id, operation, plan_key: planKey, task_id: taskId,
    to: { kind: target.kind, ref: target.ref },
    ...(reason === null ? {} : { reason }), ...(evidence === null ? {} : { evidence }),
    ...(event === null ? { unchanged: true } : {
      event_digest: event.event_digest, recorded_at: event.recorded_at, actor: event.actor }),
    next_action,
    result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

/** Whether this plan's chain ever recorded a cross-chart edge to the target (a removed edge is not listed; a retried remove stays safe). */
function everConnected(member, taskId, target) {
  return (member.plan_scoped?.events ?? []).some((event) => event.kind === 'cross_plan_dependency'
    && event.payload?.to?.task_id === taskId && event.payload?.from?.project_id === target.projectId
    && event.payload?.from?.plan_key === target.planKey && event.payload?.from?.task_id === target.taskId);
}

/**
 * `todo connect condition add|remove|resolve`: a task on another chart, or a BellTeam schedule, as a 接続.
 * Every write is idempotent (a retry after an unknown outcome is safe): add of an open identical 接続, resolve of a
 * settled one and remove with nothing open answer `unchanged: true`; only a target never added is refused.
 */
async function connectCondition({ repoRoot, env, operation, planKey, taskId, to, reason = null, message = null }) {
  const store = await readTodoStoreForReadiness({ repoRoot, env });
  const target = parseConditionTarget(to, store.project_id);
  const refuse = (code, why, detail) => new TodoStoreError(code, why, undefined, { to, ...detail });
  if (target.kind === 'task' && target.sameChart) {
    throw refuse('CONNECTION_INVALID', 'condition_target_same_chart', {
      next_action: `${target.planKey}/${target.taskId} is on this chart, so it is a 前工程, not a 接続: \`lattice todo predecessor ${operation === 'remove' ? 'remove' : 'add'}`
        + ` --plan ${planKey} --task ${taskId} --after ${target.planKey}/${target.taskId} --reason <text>\`.` });
  }
  const member = store.members.find(({ plan }) => plan.plan_key === planKey);
  if (member === undefined) throw new TodoStoreError('STORE_INCONSISTENT', 'plan_not_active', undefined, { plan_key: planKey });
  if (!member.plan.tasks.some(({ task_id: id }) => id === taskId)) {
    throw new TodoStoreError('TASK_NOT_FOUND', 'task_not_found', undefined, { requested_task_id: taskId });
  }
  const base = { operation, planKey, taskId, target };
  const addAgain = `lattice todo connect condition add --plan ${planKey} --task ${taskId} --to ${to} --reason <text>`;
  const notFound = () => refuse('CONNECTION_INVALID', 'connection_not_found', {
    next_action: `${planKey}/${taskId} has no 接続 to ${to}; add it with \`${addAgain}\` (list them with \`lattice todo show --plan ${planKey} --task ${taskId} --json\`, prerequisites.connections).` });
  if (target.kind === 'task') {
    if (operation === 'resolve') {
      throw refuse('CONNECTION_INVALID', 'condition_task_target_settles_itself', {
        next_action: `A 接続 to a task settles when ${target.ref} is done or retired; only \`schedule:<id>\` is resolved by hand.` });
    }
    const edge = { repoRoot, env, fromProjectId: target.projectId, fromPlanKey: target.planKey, fromTaskId: target.taskId,
      toPlanKey: planKey, toTaskId: taskId, reason };
    if (operation === 'add') return dependencyConnect(edge);
    try {
      return await dependencyDisconnect(edge);
    } catch (error) {
      if (error?.code !== 'DEPENDENCY_NOT_FOUND') throw error;
      if (!everConnected(member, taskId, target)) throw notFound();
      return connectionResult(store, { ...base, unchanged: true, next_action: `${to} is already removed; nothing was recorded.` });
    }
  }
  // Store is idempotent (appendTodoEvent answers `unchanged`), so no pre-check; the newest entry for this ref names the target.
  const shown = listTodoConnections(store, planKey, taskId)
    .filter((entry) => entry.kind === 'schedule' && entry.ref === target.id)
    .sort((left, right) => (left.since < right.since ? 1 : left.since > right.since ? -1 : 0))[0] ?? null;
  if (operation !== 'add' && shown === null) throw notFound();
  const event = {
    add: { kind: 'connection_added', payload: { task_id: taskId, to: { kind: 'schedule', id: target.id }, reason } },
    remove: { kind: 'connection_removed', payload: { target_event_digest: shown?.event_digest, reason } },
    resolve: { kind: 'connection_resolved', payload: { target_event_digest: shown?.event_digest, evidence: message } },
  }[operation];
  const recorded = await appendTodoEvent({
    validateProspectiveEvent, repoRoot, writer: createTodoStoreWriter({ caller: 'g5-authoring' }), planKey,
    event: { ...event, actor: resolveTodoActor(env) },
  });
  if (recorded.unchanged === true) {
    return connectionResult(store, { ...base, unchanged: true, next_action: `${to} is already ${{ add: 'connected', remove: 'removed', resolve: 'settled' }[operation]}; nothing was recorded.` });
  }
  return connectionResult(store, { ...base, event: recorded.event, reason, evidence: message,
    next_action: operation === 'add'
      ? `${planKey}/${taskId} cannot start until ${to} settles; the schedule's command settles it with \`lattice todo connect condition resolve\`.`
      : null });
}

async function phaseStatus({ repoRoot, planKey }) {
  const store = await readTodoStore({ repoRoot });
  const [member] = selectMembers(store, planKey);
  const structureFinalization = await readTodoStructureFinalizationState({
    repoRoot, store, planKey: member.plan.plan_key,
  });
  // ADR 0147以降、phase無しplan(v1/v2/v3)もreadTodoStoreが導出済みの暗黙terminal-audit
  // Phaseをmember.phasesへ積んでいる(snapshot artifactの形式は変えない・v1にはphasesキーが
  // 無いのでsnapshot.phasesは直接読まない)。ここでPHASE_UNAVAILABLEへ拒否せず、その暗黙Phase
  // をそのまま返す——`implicit`で機械可読に「宣言されたPhaseではない」ことを示す。
  const implicit = isPhaselessTodoPlanSchema(member.plan.schema);
  // ADR 0148裁定8: gate_readyのPhaseには、なぜ監査前になったかと次の一歩をここでも言う
  // (todo doneのadvisoryと同じ文言)。implicit(暗黙のterminal-audit Phase)に限らず、
  // v4/v5の実Phaseがgate_readyになった場合も同じ理由で同じ案内が要る。
  const phases = member.phases.map((phase) => ({
    ...phase,
    acceptance_stale: phaseAcceptanceStale(member.plan, member.journal.events, phase, member.tasks),
    guidance: phaseAcceptanceStale(member.plan, member.journal.events, phase, member.tasks)
      ? staleAcceptanceGuidance(member.plan.plan_key, phase.phase_id)
      : phase.status === 'gate_ready'
      ? [
        auditGateGuidance(member.plan.plan_key, phase.phase_id, phaseAuditRequired(member,
          todoPhaseDefinitions(member.plan).find(({ phase_id: id }) => id === phase.phase_id)?.gate_policy)),
        ...(structureFinalization.required && structureFinalization.status !== 'fresh'
          ? [`構造finalizationが${structureFinalization.status}です。先に lattice todo structure finalize --plan ${member.plan.plan_key} --json を実行してください。`]
          : []),
      ].join('\n')
      : ['reviewing', 'rejected'].includes(phase.status) ? auditDecisionGuidance(member.plan, phase) : null,
  }));
  const result = {
    schema: 'lattice.phase_status_result.v2', project_id: store.project_id,
    plan_key: member.plan.plan_key, plan_version: member.plan.plan_version,
    journal_head_digest: member.journal.events.at(-1).event_digest,
    implicit, phases,
    structure_finalization: {
      enabled: structureFinalization.enabled, required: structureFinalization.required,
      status: structureFinalization.status, reason: structureFinalization.reason,
      stale_reasons: structureFinalization.stale_reasons,
      next_command: structureFinalization.required && structureFinalization.status !== 'fresh'
        ? `lattice todo structure finalize --plan ${member.plan.plan_key} --json` : null,
    },
    result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

/**
 * `phase baseline --reason <text> [--except <plan_key>]...`の可変長`--except`を解析する。
 * 他のargvはすべて固定位置(argv.length + 位置一致)で判定しているが、0回以上繰り返せる
 * flagだけは固定位置で表現できないため、並び全体を見る専用ヘルパへ切り出す
 * (bridge-cliの`parseOptions`と同じ発想)。不正な並びはnullを返し、呼び出し側の
 * 分岐条件がそのままusageFailureへ落ちる。
 */
function parseBaselineExceptFlags(rest) {
  if (rest.length % 2 !== 0) return null;
  const planKeys = [];
  for (let index = 0; index < rest.length; index += 2) {
    if (rest[index] !== '--except' || !isTodoIdentifier(rest[index + 1])) return null;
    planKeys.push(rest[index + 1]);
  }
  return planKeys;
}

/**
 * `phase baseline`——現在gate_readyかつphase eventを1つも持たないPhaseを一括で
 * closed_unauditedへ宣言する(ADR 0148裁定6)。「phase eventを1つも持たない」は
 * derivedStatusだけでは判定できない——一度reviewしてからreopenしたPhaseは、構造的には
 * また`gate_ready`に戻り得るが、既に監査に触れている以上は対象外である。journalの実event
 * 履歴(phase_id別に`phase_`で始まるkindがあるか)を直接見て区別する。
 *
 * `--except`はplan単位の除外(ADR 0148裁定7)。ServerManagerの26 ToDoのような
 * 「最近の作業でコードも生きている」campaignを基準線で流さないための口であり、
 * Phase単位では絞れない(そのplanのPhaseは丸ごと対象外になる)。
 */
async function phaseBaseline({ repoRoot, env, reason, exceptPlanKeys }) {
  const store = await readTodoStore({ repoRoot });
  const knownPlanKeys = new Set(store.members.map(({ descriptor }) => descriptor.plan_key));
  const unknownExcept = exceptPlanKeys.filter((planKey) => !knownPlanKeys.has(planKey));
  if (unknownExcept.length > 0) {
    throw new TodoStoreError('PHASE_BASELINE_INVALID', 'except_plan_key_unknown', undefined, {
      unknown_plan_keys: unknownExcept,
    });
  }
  const exceptSet = new Set(exceptPlanKeys);
  const applied = [];
  const excluded = [];
  const notApplicable = [];
  const failed = [];
  for (const member of store.members) {
    const planKey = member.descriptor.plan_key;
    const touchedPhaseIds = new Set(member.journal.events
      .filter((event) => event.kind.startsWith('phase_'))
      .map((event) => event.phase_id));
    for (const phase of member.phases) {
      const entry = { plan_key: planKey, phase_id: phase.phase_id, status: phase.status };
      // 「対象外だったもの(既にaccepted等)も区別して返す」——まだgate_readyに到達していない
      // (locked/active)のと、既に監査の決着が付いている(accepted/rejected/closed_unaudited)のは
      // 原因が違うので、causeを分けて機械可読にする。
      if (['accepted', 'rejected', 'closed_unaudited'].includes(phase.status)) {
        notApplicable.push({ ...entry, cause: `already_${phase.status}` });
      } else if (phase.status !== 'gate_ready') {
        notApplicable.push({ ...entry, cause: 'not_gate_ready' });
      } else if (touchedPhaseIds.has(phase.phase_id)) {
        notApplicable.push({ ...entry, cause: 'already_has_phase_event' });
      } else if (exceptSet.has(planKey)) {
        excluded.push({ ...entry, cause: 'excepted' });
      } else {
        // ADR 0148裁定6の非目標: journalはappend-onlyで、一度書いた宣言を後から取り消す
        // 手段が無い。1件失敗しても既に書けた他件を無かったことにはできない以上、
        // 全件一括のtransactionは新設せず、appendTodoEvent単位(1 event = 1排他書込み)の
        // 独立実行を続ける。各書込みは呼ぶたびにstoreを読み直してgate_ready前提を
        // 再検証するため、他項目の成否とは無関係に安全である——1件の失敗で残りを
        // 止めず、続行して全件の結果をtypedで返す。
        try {
          const result = await phaseMutation({
            repoRoot, env, planKey, phaseId: phase.phase_id,
            kind: 'phase_close_unaudited', payload: { reason },
          });
          applied.push({ ...entry, event_digest: result.event_digest,
            journal_head_digest: result.journal_head_digest });
        } catch (error) {
          failed.push({ ...entry, code: error?.code ?? 'INTERNAL_FAILURE',
            message: typeof error?.message === 'string' ? error.message : null });
        }
      }
    }
  }
  const result = {
    schema: 'lattice.phase_baseline_result.v1',
    reason, except_plan_keys: [...exceptSet].sort(),
    applied, excluded, not_applicable: notApplicable, failed,
    result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

async function migrate({ repoRoot, inputRef }) {
  const { extraction, defaultedPendingTaskIds } = defaultUnknownDispositions(
    await readMigrationInput(repoRoot, inputRef, { requireValid: false }));
  assertValidMigrationExtraction(extraction);
  // dispatch_shapeは結果へ載せる観測であり、直列度では書込みを拒まない（ADR 0180）。
  const registered = extraction.tasks.filter(({ disposition }) => disposition.startsWith('register_'));
  const connectionOnly = isTodoExtractionConnectionOnly(extraction);
  if (registered.length === 0 && !connectionOnly) {
    throw new TodoStoreError('MIGRATION_EMPTY', 'no_registered_tasks');
  }

  const dispatchShape = connectionOnly ? null : computeTodoDispatchShapeForPlan({
    projectId: extraction.project_id,
    planKey: extraction.plan_key,
    taskIds: registered.map(({ task_id: taskId }) => taskId),
    hardDependencies: extraction.hard_dependencies,
    joins: extraction.joins,
  });

  const imported = await appendTodoExtraction({ repoRoot, extraction });
  let companion = null;
  if ((imported.crossPlanDependencies ?? []).length > 0) {
    const connectedStore = await readTodoStore({ repoRoot });
    const event = imported.crossPlanDependencies[0];
    companion = {
      repair: event.payload.from,
      target: event.payload.to,
      reason: event.payload.reason,
      event_digest: event.event_digest,
      connected_frontier: computeReadyFrontier(connectedStore),
      next_action: imported.connectionOnly === true ? 'lattice todo status --json'
        : isPhaselessTodoPlanSchema(imported.plan.schema)
        ? `lattice todo revise-phase --plan ${imported.plan.plan_key} --input <phase-revision.json>`
        : 'lattice todo status --json',
    };
  }
  const result = {
    // companionを足す時点でv4へ上げ、通常移行もnullを常在させてresult shapeを固定する。
    schema: 'lattice.todo_migrate_result.v4',
    project_id: imported.plan.project_id,
    plan_key: imported.plan.plan_key,
    plan_version: imported.plan.plan_version,
    extraction_digest: extraction.extraction_digest,
    imported_task_count: registered.length,
    defaulted_pending_task_ids: defaultedPendingTaskIds,
    completed_task_count: extraction.tasks.filter(({ disposition }) => disposition === 'register_done').length,
    plan_ref: imported.descriptor.plan_ref,
    journal_ref: imported.descriptor.journal_ref,
    snapshot_ref: imported.descriptor.snapshot_ref,
    topology_digest: imported.plan.topology_digest,
    journal_head_digest: imported.events.at(-1).event_digest,
    dispatch_shape: dispatchShape === null ? null : {
      task_count: dispatchShape.task_count,
      critical_path_length: dispatchShape.critical_path_length,
      max_frontier_width: dispatchShape.max_frontier_width,
      serialization_ratio: dispatchShape.serialization_ratio,
    },
    // ADR 0147裁定3: phase無しplanの作成は拒否せず、終端監査が要ることを結果へ明示するに
    // 留める。extraction経由のmigrateは常にphase無しplan(todo_plan.v2)を作るが、将来の
    // 拡張に備えisPhaselessTodoPlanSchemaで動的に判定する。
    terminal_audit_required: imported.connectionOnly !== true && isPhaselessTodoPlanSchema(imported.plan.schema),
    phase_guidance: imported.connectionOnly !== true && isPhaselessTodoPlanSchema(imported.plan.schema) ? {
      capability: 'acquire_phase',
      preserves_completed_state: true,
      schema_command: 'lattice todo revise-phase --schema --json',
      required_state_policy: 'acquire_phase',
      next_action: `lattice todo revise-phase --plan ${imported.plan.plan_key} --input <phase-revision.json>`,
    } : null,
    // ob03: 起票直後のplanは必ず調整方式が未宣言である。ここで案内しないと、選ぶ機会が
    // 「誰も呼ぶ動機の無いdrilldown」にしか無くなる——前campaignの監査前と同じ形になる。
    coordination_guidance: imported.connectionOnly === true ? null : {
      mode: null,
      modes: [...TODO_COORDINATION_MODES],
      next_action: `lattice todo independence mode --plan ${imported.plan.plan_key} --set <witness|conversation|enforced> --reason <text>`,
    },
    companion,
    result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

function extractionFreshnessViolations(repoRoot, extraction) {
  let reachable;
  try {
    // rev-listの出力はobject数に比例して伸びる（本repo実測で既定maxBuffer 1MiB超過済み）。
    // 隣のgit showと同様にmaxBufferを明示しないと、ENOBUFSが握られて
    // source_reachability_unreadableへ誤変換される。
    // Blobs anchored by 0.105 and earlier live under refs/lattice/evidence/*; they are not a reachable source.
    reachable = new Set(gitSync(['rev-list', '--objects', '--exclude=refs/lattice/evidence/*', '--all'], {
      cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: Infinity,
    }).split('\n').filter(Boolean).map((line) => line.split(' ')[0]));
  } catch {
    return [{ code: 'source_reachability_unreadable', path: '/tasks', task_ids: [],
      next_action: 'git fsck --connectivity-only' }];
  }
  const violations = [];
  for (const [index, task] of (Array.isArray(extraction.tasks) ? extraction.tasks : []).entries()) {
    const source = task?.source;
    if (source === null || typeof source !== 'object'
      || !['checked', 'unchecked'].includes(source.checkbox_state)
      || task.narrative_ref !== source.origin_plan_ref) continue;
    const at = `/tasks/${index}/source`;
    if (!reachable.has(source.source_commit)) {
      violations.push({ code: 'source_commit_unreachable', path: `${at}/source_commit`,
        task_ids: [task.task_id].filter(isTodoIdentifier), next_action: 'commit_or_reference_source_commit' });
      continue;
    }
    let markdown;
    try {
      markdown = gitSync(['show', `${source.source_commit}:${source.origin_plan_ref}`], {
        cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: Infinity,
      });
    } catch {
      violations.push({ code: 'source_path_unreadable', path: `${at}/origin_plan_ref`,
        task_ids: [task.task_id].filter(isTodoIdentifier), next_action: 'correct_pinned_source_ref' });
      continue;
    }
    const line = markdown.split('\n')[source.origin_line - 1];
    const checkbox = /^\s*[-*+]\s+\[([ xX])\]/u.exec(line ?? '');
    const actual = checkbox === null ? null : checkbox[1].toLowerCase() === 'x' ? 'checked' : 'unchecked';
    if (actual !== source.checkbox_state) {
      violations.push({ code: 'source_checkbox_state_mismatch', path: `${at}/checkbox_state`,
        task_ids: [task.task_id].filter(isTodoIdentifier), next_action: 'refresh_extraction_from_pinned_source' });
    }
  }
  return violations;
}

function extractionAuthoringViolations(extraction, now = new Date()) {
  const violations = [];
  const tasks = Array.isArray(extraction?.tasks) ? extraction.tasks : [];
  for (const [index, task] of tasks.entries()) {
    const taskIds = isTodoIdentifier(task?.task_id) ? [task.task_id] : [];
    if (task?.disposition === 'register_done'
      && task?.completion?.done_mode !== 'historical_import') {
      violations.push({ code: 'enum_mismatch', path: `/tasks/${index}/completion/done_mode`,
        task_ids: taskIds, expected: 'historical_import',
        actual: task?.completion?.done_mode ?? null,
        next_action: 'use_historical_import_for_imported_completion' });
    }
    if (task?.migration_context !== null && typeof task?.migration_context === 'object'
      && !Array.isArray(task.migration_context.notes)) {
      violations.push({ code: 'expected_array', path: `/tasks/${index}/migration_context/notes`,
        task_ids: taskIds, expected: 'array', actual: typeof task.migration_context.notes,
        next_action: 'replace_notes_with_a_bounded_string_array' });
    }
  }
  if (typeof extraction?.extraction_digest === 'string') {
    const expected = todoSelfDigest(extraction, 'extraction_digest');
    if (extraction.extraction_digest !== expected) {
      violations.push({ code: 'extraction_digest_mismatch', path: '/extraction_digest', task_ids: [],
        expected, actual: extraction.extraction_digest,
        next_action: 'replace_extraction_digest_with_expected' });
    }
  }
  const edges = Array.isArray(extraction?.hard_dependencies) ? extraction.hard_dependencies : [];
  const edgeKey = (edge) => [edge?.from?.project_id, edge?.from?.plan_key, edge?.from?.task_id,
    edge?.to?.project_id, edge?.to?.plan_key, edge?.to?.task_id].join('\0');
  for (let index = 1; index < edges.length; index += 1) {
    if (edgeKey(edges[index - 1]) >= edgeKey(edges[index])) {
      violations.push({ code: 'array_not_sorted', path: `/hard_dependencies/${index}`, task_ids: [],
        expected: 'strict ascending order', sort_key: 'from.project_id, from.plan_key, from.task_id, '
          + 'to.project_id, to.plan_key, to.task_id',
        next_action: 'sort_hard_dependencies_by_the_reported_key' });
      break;
    }
  }
  const registered = new Set(tasks.filter(({ disposition }) => typeof disposition === 'string'
    && disposition.startsWith('register_')).map(({ task_id: taskId }) => taskId));
  const connectionOnly = isTodoExtractionConnectionOnly(extraction);
  const unresolvedLocal = (ref) => ref?.project_id === extraction?.project_id
    && ref?.plan_key === extraction?.plan_key && !connectionOnly && !registered.has(ref?.task_id);
  for (const [index, edge] of edges.entries()) {
    for (const side of ['from', 'to']) {
      if (unresolvedLocal(edge?.[side])) {
        violations.push({ code: 'local_ref_unresolved', path: `/hard_dependencies/${index}/${side}`,
          task_ids: isTodoIdentifier(edge[side].task_id) ? [edge[side].task_id] : [],
          expected: 'task_id registered in this extraction', actual: edge[side].task_id ?? null,
          next_action: 'register_the_task_or_reference_its_actual_project_and_plan' });
      }
    }
  }
  const recordedAt = Date.parse(extraction?.recorded_at);
  const maxFutureSkewMs = 5 * 60 * 1_000;
  if (Number.isFinite(recordedAt) && recordedAt > now.valueOf() + maxFutureSkewMs) {
    violations.push({ code: 'future_clock_skew', path: '/recorded_at', task_ids: [],
      expected: { current_time: now.toISOString(), max_future_skew_ms: maxFutureSkewMs },
      actual: extraction.recorded_at, next_action: 'correct_recorded_at_and_recompute_extraction_digest' });
  }
  return violations;
}

async function migrateDryRun({ repoRoot, inputRef }) {
  const { extraction, defaultedPendingTaskIds } = defaultUnknownDispositions(
    await readMigrationInput(repoRoot, inputRef, { requireValid: false }));
  const violations = [];
  const tasks = Array.isArray(extraction?.tasks) ? extraction.tasks : [];
  const designMemoSchema = [TODO_EXTRACTION_SCHEMA_V3, TODO_EXTRACTION_SCHEMA_V4].includes(extraction?.schema);
  const invalidMemos = (designMemoSchema ? tasks : []).map((task, index) => ({
    task, index, explained: explainTodoDesignMemo(task?.design_memo),
  })).filter(({ explained }) => !explained.valid).slice(0, 64);
  const supportedSchema = [TODO_EXTRACTION_SCHEMA_V3, TODO_EXTRACTION_SCHEMA_V4]
    .includes(extraction?.schema);
  if (!supportedSchema) {
    violations.push({ code: 'schema_retired', path: '/schema', task_ids: [],
      expected: TODO_EXTRACTION_SCHEMA_V4,
      actual: typeof extraction?.schema === 'string' ? extraction.schema
        : { type: typeof extraction?.schema },
      next_action: 'lattice todo migrate --schema --json' });
  }
  for (const { task, index, explained } of invalidMemos) {
    violations.push({ code: `design_memo_${explained.reason}`, path: `/tasks/${index}/design_memo`,
      task_ids: isTodoIdentifier(task?.task_id) ? [task.task_id] : [],
      expected: explained.expected, actual: explained.actual,
      prompt: TODO_DESIGN_MEMO_PROMPT, next_action: 'lattice todo migrate --schema --json' });
  }
  const schemaValid = supportedSchema && validateTodoExtraction(extraction);
  if (!schemaValid) {
    const explained = explainTodoExtraction(extraction);
    if (!explained.valid && !explained.path.endsWith('/design_memo')) {
      violations.push({ code: explained.reason, path: explained.path,
        task_ids: isTodoIdentifier(explained.task_id) ? [explained.task_id] : [],
        ...(explained.expected === undefined ? {} : { expected: explained.expected }),
        ...(explained.actual === undefined ? {} : { actual: explained.actual }),
        next_action: 'correct_extraction_input' });
    }
  }
  for (const violation of extractionAuthoringViolations(extraction)) {
    if (!violations.some((entry) => entry.code === violation.code && entry.path === violation.path)) {
      violations.push(violation);
    }
  }
  const registered = tasks.filter(({ disposition }) => typeof disposition === 'string'
    && disposition.startsWith('register_'));
  const connectionOnly = schemaValid && isTodoExtractionConnectionOnly(extraction);
  if (registered.length === 0 && !connectionOnly) {
    violations.push({ code: 'no_registered_tasks', path: '/tasks', task_ids: [],
      next_action: 'register_at_least_one_task' });
  }

  let dispatchShape = null;
  let plannedPlan = null;
  let plannedConnection = null;
  if (schemaValid && (registered.length > 0 || connectionOnly)) {
    try {
      const compiled = compileTodoExtraction(extraction, repoRoot);
      if (connectionOnly) {
        plannedConnection = {
          source: compiled.crossPlanDependencies[0].from,
          target: compiled.crossPlanDependencies[0].to,
          reason: compiled.crossPlanDependencies[0].reason,
        };
      } else {
        plannedPlan = buildTodoPlan(compiled.plan);
        dispatchShape = computeTodoDispatchShapeForPlan({
          projectId: extraction.project_id, planKey: extraction.plan_key,
          taskIds: registered.map(({ task_id: taskId }) => taskId),
          hardDependencies: extraction.hard_dependencies, joins: extraction.joins,
        });
      }
    } catch (error) {
      plannedPlan = null;
      dispatchShape = null;
      violations.push({ code: error?.detail?.reason ?? 'topology_invalid', path: '/hard_dependencies',
        task_ids: [], next_action: 'correct_extraction_topology' });
    }
    if (plannedPlan !== null && dispatchShape !== null) {
      violations.push(...extractionFreshnessViolations(repoRoot, extraction));
      let manifestPresent = false;
      try {
        const stats = await lstat(path.join(repoRoot, '.lattice', 'todo', 'manifest.json'));
        manifestPresent = stats.isFile() && !stats.isSymbolicLink();
      } catch (error) {
        if (error?.code !== 'ENOENT') {
          throw new TodoStoreError('MIGRATION_DRY_RUN_IO_FAILED', 'manifest_status_unreadable',
            undefined, { path: '.lattice/todo/manifest.json' });
        }
      }
      if (manifestPresent) {
        const store = await readTodoStore({ repoRoot });
        if (store.project_id !== extraction.project_id) {
          violations.push({ code: 'project_id_mismatch', path: '/project_id', task_ids: [],
            next_action: 'use_the_active_store_project_id' });
        }
        if (store.members.some(({ plan }) => plan.plan_key === extraction.plan_key)) {
          violations.push({ code: 'plan_key_already_exists', path: '/plan_key', task_ids: [],
            next_action: 'choose_a_new_plan_key_or_use_revision' });
        }
      }
    }
  }
  const bounded = violations.slice(0, 64);
  const result = {
    schema: 'lattice.todo_migrate_dry_run_result.v2',
    valid: bounded.length === 0,
    project_id: isTodoIdentifier(extraction?.project_id) ? extraction.project_id : null,
    plan_key: isTodoIdentifier(extraction?.plan_key) ? extraction.plan_key : null,
    violations: bounded,
    overflow_count: Math.max(0, violations.length - bounded.length),
    defaulted_pending_task_ids: defaultedPendingTaskIds,
    planned: plannedConnection !== null ? {
      connection_only: true,
      source: plannedConnection.source,
      target: plannedConnection.target,
      reason: plannedConnection.reason,
    } : plannedPlan === null ? null : {
      connection_only: false,
      plan_schema: plannedPlan.schema,
      task_count: registered.length,
      topology_digest: plannedPlan.topology_digest,
      dispatch_shape: {
        task_count: dispatchShape.task_count,
        critical_path_length: dispatchShape.critical_path_length,
        max_frontier_width: dispatchShape.max_frontier_width,
        serialization_ratio: dispatchShape.serialization_ratio,
      },
    },
    next_action: bounded.length === 0
      ? `lattice todo migrate --input ${inputRef}`
      : 'correct_all_reported_violations_and_rerun_dry_run',
    result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

async function revise({ repoRoot, env, planKey, inputRef }) {
  const revision = await readRevisionInput(repoRoot, inputRef);
  if (revision.plan_key !== planKey) {
    throw new TodoStoreError('REVISION_INVALID', 'requested_plan_mismatch');
  }
  const member = (await readTodoStore({ repoRoot }).catch(() => null))?.members.find(({ plan }) => plan.plan_key === planKey);
  return withEditAdvice({ repoRoot, member, desired: revision.desired_plan, receipt: await applyTodoRevision({
    repoRoot, writer: createTodoStoreWriter({ caller: 'g5-authoring' }), revision,
    actor: resolveTodoActor(env), recordedAt: new Date().toISOString(),
  }) });
}

/** The advisory of an ordinary plan edit (docs/architecture/dfd-finding-handoff.md) rides on the receipt; it never changes the write. */
async function withEditAdvice({ repoRoot, member, desired, receipt }) {
  if (member === undefined || desired === undefined) return receipt;
  const { planEditAdvice } = await import('./plan-edit-advice.mjs');
  const advice = await planEditAdvice({ repoRoot, before: member.plan, after: desired, states: member.tasks }).catch(() => null);
  if (advice === null) return receipt;
  const next = { ...receipt, advice };
  if (typeof receipt.result_digest === 'string') next.result_digest = todoSelfDigest({ ...next, result_digest: '' }, 'result_digest');
  return next;
}

async function reviseSet({ repoRoot, env, inputRef }) {
  const revisionSet = await readRevisionInput(repoRoot, inputRef, {
    validate: validateTodoRevisionSet,
    invalidCode: 'REVISION_SET_INVALID',
    invalidReason: 'revision_set_schema_invalid',
    explain: explainTodoRevisionSet,
  });
  return applyTodoRevisionSet({
    repoRoot, writer: createTodoStoreWriter({ caller: 'g5-authoring' }), revisionSet,
    actor: resolveTodoActor(env), recordedAt: new Date().toISOString(),
  });
}

async function revisePhase({ repoRoot, env, planKey, inputRef }) {
  const revision = await readRevisionInput(repoRoot, inputRef, {
    validate: validatePhaseTodoRevision, invalidCode: 'REVISION_INVALID',
    invalidReason: 'phase_revision_schema_or_digest_invalid',
    explain: explainPhaseTodoRevision,
    complete: async (value) => {
      // 先行を読めない/無いときは補わず、検証と適用が通常の診断を返す。
      const store = await readTodoStore({ repoRoot }).catch(() => null);
      const member = store?.members.find(({ plan }) => plan.plan_key === value?.plan_key);
      if (member === undefined) return value;
      return completePhaseTodoRevision(value, { member, buildPlan: buildTodoPlan,
        predecessorInventory: value?.schema === 'lattice.phase_todo_revision.v3'
          ? await predecessorSourceInventory(repoRoot, member) : null });
    },
  });
  if (revision.plan_key !== planKey) throw new TodoStoreError('REVISION_INVALID', 'requested_plan_mismatch');
  const member = (await readTodoStore({ repoRoot }).catch(() => null))?.members.find(({ plan }) => plan.plan_key === planKey);
  return withEditAdvice({ repoRoot, member, desired: revision.desired_plan, receipt: await applyPhaseTodoRevision({
    repoRoot, writer: createTodoStoreWriter({ caller: 'g5-authoring' }),
    revision, actor: resolveTodoActor(env), recordedAt: new Date().toISOString() }) });
}

async function splitTodo({ repoRoot, env, planKey, inputRef }) {
  const proposal = await readMigrationInput(repoRoot, inputRef, { requireValid: false });
  const store = await readTodoStore({ repoRoot });
  const member = store.members.find(({ descriptor }) => descriptor.plan_key === planKey);
  if (member === undefined) throw new TodoStoreError('STORE_INCONSISTENT', 'plan_not_active');
  const witnessSet = await readTodoWitnessSet({ repoRoot, planKey });
  if (witnessSet === null) {
    throw new TodoStoreError('WITNESS_MIGRATION_UNAVAILABLE', 'witness_set_absent', undefined, {
      witness_ref: todoWitnessRef(planKey), next_action: witnessRoute(planKey),
    });
  }
  const compiled = await compileTodoSplit({ repoRoot, member, proposal });
  const actor = resolveTodoActor(env);
  const recordedAt = new Date().toISOString();
  // splitのmigrationは既存taskへのidentity写像だけである。宣言を純粋に移行・検査し、
  // 同じcanonical bytesをwitness先へ書けることまでapply前に確定する。これにより、
  // witness失敗をrevision適用後に返してplan/sourceだけ進んだ状態を作らない。
  const preparedWitness = prepareTodoSplitWitnessMigration({
    witnessSet, revision: compiled.revision,
  });
  const { ref: witnessRef } = await writeTodoWitnessSet({
    repoRoot, witnessSet: preparedWitness.witnessSet,
  });
  const witnessMigration = {
    schema: 'lattice.todo_witness_migrate_result.v1',
    project_id: store.project_id,
    plan_key: planKey,
    plan_version: compiled.revision.desired_plan.plan_version,
    witness_ref: witnessRef,
    migrated_count: preparedWitness.migrated_count,
    removed_count: preparedWitness.removed_count,
    unchanged_count: preparedWitness.unchanged_count,
    witness_set_digest: preparedWitness.witnessSet.witness_set_digest,
    result_digest: '',
  };
  witnessMigration.result_digest = todoSelfDigest(witnessMigration, 'result_digest');
  const receipt = compiled.revision.schema === 'lattice.phase_todo_revision.v3'
    ? await applyPhaseTodoRevision({
      repoRoot, writer: createTodoStoreWriter({ caller: 'g5-authoring' }),
      revision: compiled.revision, actor, recordedAt,
    })
    : await applyTodoRevision({
      repoRoot, writer: createTodoStoreWriter({ caller: 'g5-authoring' }),
      revision: compiled.revision, actor, recordedAt,
    });
  const result = {
    schema: 'lattice.todo_split_result.v1',
    project_id: store.project_id,
    plan_key: planKey,
    predecessor_task_id: proposal.task_id,
    residual_task_id: proposal.task_id,
    extracted_task_ids: compiled.extracted_task_ids,
    plan_version: compiled.revision.desired_plan.plan_version,
    revision_digest: compiled.revision.revision_digest,
    revision_receipt_digest: receipt.receipt_digest ?? receipt.result_digest,
    witness_migration_result_digest: witnessMigration.result_digest,
    result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

async function status({ repoRoot, env }) {
  // No plan yet is an empty project, not a broken store: answer zero plans and how to make one.
  if (await isUninitializedTodoStore({ repoRoot })) {
    const result = {
      schema: 'lattice.todo_status_uninitialized.v1',
      plan_count: 0,
      next_actions: ['lattice plan create --template --json', 'lattice plan create --input <file>'],
      result_digest: '',
    };
    result.result_digest = todoSelfDigest(result, 'result_digest');
    return result;
  }
  const store = await readTodoStoreForReadiness({ repoRoot, env });
  const result = projectTodoStatus(store, {
    planNotes: await readTodoPlanNotesForStatus({ repoRoot, store }),
    parallelCandidates: await readTodoParallelCandidatesForStatus({
      repoRoot, store, gitHead: currentHeadSha, changedPathsSince,
    }),
    structureFinalizations: await readTodoStructureFinalizationsForStatus({ repoRoot, store }),
  });
  const waitAlerts = await readWaitAlerts({ repoRoot, env, projectId: store.project_id });
  if (waitAlerts !== null) result.wait_alerts = waitAlerts;
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

async function adoptDashboardRoot({ repoRoot, env }) {
  const store = await readTodoStoreStable({ repoRoot });
  const actor = resolveTodoActor(env);
  const identity = await resolveProjectIdentity({ repoRoot, projectId: store.project_id, env });
  await adoptTodoDashboardActivity({
    repoRoot, projectId: store.project_id, displayName: identity.displayName,
    sessionId: actor.session, env,
  });
  const result = {
    schema: 'lattice.todo_dashboard_adopt_result.v1',
    project_id: store.project_id,
    adopted: true,
    next_action: `open /projects/${encodeURIComponent(store.project_id)}/ on the dynamic dashboard`,
    result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

async function todoDetail({ repoRoot, env, planKey, taskId }) {
  const store = await readTodoStoreForReadiness({ repoRoot, env });
  const [member] = selectMembers(store, planKey);
  const task = selectNoteTask(member, taskId);
  const state = member.tasks.find(({ task_id: current }) => current === task.task_id);
  if (state === undefined) throw new TodoStoreError('STORE_INCONSISTENT', 'task_state_missing');
  const { context } = await readTodoNoteContext({
    repoRoot, store, planKey, taskId: task.task_id,
  });
  const featureContext = await readTaskBackchainContext({
    repoRoot, plan: member.plan, taskId: task.task_id,
  });
  const relations = await taskRelations({ repoRoot, planKey, taskId: task.task_id });
  const labels = splitLabelsOf(member).filter(({ task_id: id }) => id === task.task_id).map(({ label }) => label);
  // the verify record is read by `todo show S` only (ADR 0205 §2); an unreadable one is named, never a refusal
  const splitRecord = task.function_split ? await readTodoSplit({ repoRoot, planKey, taskId: task.task_id })
    .catch((error) => ({ unreadable: error?.detail?.reason ?? error?.code ?? 'split_record_unreadable' })) : undefined;
  const result = {
    schema: featureContext === null ? 'lattice.todo_detail_result.v3' : 'lattice.todo_detail_result.v4',
    project_id: store.project_id,
    plan_key: planKey,
    plan_version: member.plan.plan_version,
    // v7以前のtaskは欄を持たないのでnullで投影する（u12）。
    task: { ...task, done_condition: task.done_condition ?? null,
      added: (await readTodoTaskAdded({ repoRoot, member }).catch(() => new Map())).get(task.task_id) ?? null },
    design_memo: designMemoProjection(task),
    state,
    prerequisites: taskPrerequisites(store, member, task.task_id),
    ...await taskWaiters(store, env, planKey, task.task_id),
    note_context: context,
    ...(relations === null ? {} : { relations }),
    ...(labels.length === 0 ? {} : { labels }),
    ...(splitRecord === undefined ? {} : { split_record: splitRecord }),
    ...(featureContext === null ? {} : { feature_context: featureContext }),
    result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

/** n2: `waiters` (all states) and `waiters_unread` of one task; a failed scan is `waiters: null` + the reason. */
async function taskWaiters(store, env, planKey, taskId) {
  const fields = await waitersFields(store, env, { planKey, taskId });
  return fields.waiters == null ? fields : { ...fields, waiters: fields.waiters[0]?.waiters ?? [] };
}

/** xchart: what a task waits on, by the readiness predicate (`ready` is the start path's own answer). */
function taskPrerequisites(store, member, taskId) {
  const readiness = createTodoReadiness(store);
  const key = readiness.key({ ...member.plan, task_id: taskId });
  const { blocking } = readiness.prerequisites(key);
  return { ready: readiness.isReady(key), tasks: readiness.prerequisiteRefs(key).tasks,
    blocking_tasks: blocking.blocking_tasks ?? [], blocking_phases: blocking.blocking_phases ?? [],
    connections: readiness.allConnections(key) };
}

/**
 * `taskId === null`はplan単位note。task noteと違い宛先taskが無いので、
 * 訂正できる相手はplan noteだけ、返すcontextも特定taskのものにできない。
 */
async function appendNote({ repoRoot, env, planKey, taskId, message, inputRef, supersedes }) {
  const store = await readTodoStore({ repoRoot });
  const [member] = selectMembers(store, planKey);
  const task = taskId === null ? null : selectNoteTask(member, taskId);
  const body = inputRef === null ? message : await readNoteTextInput(repoRoot, inputRef);
  // 訂正はscopeを跨げない。plan noteはplan chainの中だけ、task noteは自分のtaskの中だけを
  // 訂正できる。contextはplan noteも載せるので、task側はscopeで絞らないと跨げてしまう。
  // w2: the note chains and the version lineage are read once, before anything is written (a broken history still refuses first),
  // and the context is projected once, after the append. Only a correction needs the history before it (eligibleSupersedes
  // is read only when supersedes is set).
  const source = task === null ? null : await readTodoNoteSource({ repoRoot, store, planKey, taskId: task.task_id });
  let eligibleSupersedes = [];
  if (supersedes !== null) {
    eligibleSupersedes = task === null
      ? (await readTodoNoteEvents({ repoRoot, planKey, scope: 'plan' })).events.map(({ event_digest: digest }) => digest)
      : source.project().history.filter(({ scope }) => scope === 'task').map(({ event_digest: digest }) => digest);
  }
  const event = await appendTodoNote({
    ...publication('note'),
    repoRoot,
    projectId: store.project_id,
    planKey,
    planVersion: member.plan.plan_version,
    taskId: task?.task_id ?? null,
    actor: resolveTodoActor(env),
    recordedAt: new Date().toISOString(),
    body,
    supersedes,
    eligibleSupersedes,
  });
  // plan noteはどのtaskのcontextにも載るので、1つを選んで返すと嘘になる。全部読むなら
  // `note list --plan <k>`。書けたことの証拠はeventそのものが持つ。
  const context = source === null ? null : source.project([event]).context;
  const result = {
    schema: 'lattice.todo_note_append_result.v2',
    project_id: store.project_id,
    plan_key: planKey,
    scope: task === null ? 'plan' : 'task',
    task_id: task?.task_id ?? null,
    event,
    note_context: context,
    result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

async function listNotes({ repoRoot, planKey, taskId }) {
  const store = await readTodoStore({ repoRoot });
  const [member] = selectMembers(store, planKey);
  const chain = await readTodoNoteEvents({ repoRoot, planKey });
  const planChain = await readTodoNoteEvents({ repoRoot, planKey, scope: 'plan' });
  // plan全体の一覧は両chainを返す。`full_history_command`がこの形を指す以上、片方でも
  // 落とせば「full」と名乗りながら全部を取りに行けない。並びはcontextと同じくplanが先。
  let notes = [...planChain.events, ...chain.events];
  let archived = [];
  let resolvedTaskId = null;
  if (taskId !== null) {
    const task = selectNoteTask(member, taskId);
    resolvedTaskId = task.task_id;
    const projected = await readTodoNoteContext({
      repoRoot, store, planKey, taskId: task.task_id,
    });
    // `--task`は「そのtaskのnote」を問う形。plan noteはtaskのものではないので混ぜない
    // ——欲しければ`--task`を外す。
    notes = projected.history.filter(({ scope }) => scope === 'task');
    archived = projected.archived;
  }
  const result = {
    schema: 'lattice.todo_note_list_result.v2',
    project_id: store.project_id,
    plan_key: planKey,
    requested_task_id: resolvedTaskId,
    notes,
    archived,
    note_head_digest: chain.head_digest,
    plan_note_head_digest: planChain.head_digest,
    result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

async function bindings({ repoRoot, requestedPlanKey }) {
  return projectTodoBindings(await readTodoStore({ repoRoot }), { requestedPlanKey });
}

function currentHeadSha(repoRoot) {
  let head;
  try {
    head = gitSync(['rev-parse', 'HEAD'], {
      cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    throw new TodoStoreError('INDEPENDENCE_BASE_UNRESOLVED', 'git_head_unresolved');
  }
  return validHeadSha(head);
}

function validHeadSha(head) {
  if (!/^[0-9a-f]{40}$/u.test(head)) {
    throw new TodoStoreError('INDEPENDENCE_BASE_UNRESOLVED', 'git_head_invalid');
  }
  return head;
}

/** git stdout without blocking the event loop (the live gantt daemon serves every project from one loop). */
function gitOutput(args, cwd) {
  return new Promise((resolve, reject) => {
    const child = gitSpawn(args, { cwd, stdio: ['ignore', 'pipe', 'ignore'] });
    let output = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => { output += chunk; });
    child.once('error', reject);
    child.once('close', (code) => (code === 0 ? resolve(output) : reject(new Error(`git exited ${code}`))));
  });
}

/** `currentHeadSha` for the gantt overlay: same result and errors, git run asynchronously. */
async function currentHeadShaAsync(repoRoot) {
  let head;
  try { head = (await gitOutput(['rev-parse', 'HEAD'], repoRoot)).trim(); } catch {
    throw new TodoStoreError('INDEPENDENCE_BASE_UNRESOLVED', 'git_head_unresolved');
  }
  return validHeadSha(head);
}

/**
 * `base_sha..HEAD`で変わったrepo相対pathを返す。
 *
 * baseがgit historyから到達できない場合（rebase・shallow等）はnullを返す。
 * 「変更なし」の空配列と「差分を確定できない」を同じ顔にしない——前者は記録の有効性を
 * 支える事実だが、後者は支えない（ADR 0128 Decision 4）。
 */
function changedPathsSince(repoRoot, baseSha) {
  try {
    gitSync(['cat-file', '-e', `${baseSha}^{commit}`], {
      cwd: repoRoot, stdio: ['ignore', 'ignore', 'ignore'],
    });
  } catch {
    return null;
  }
  let output;
  try {
    output = gitSync(['diff', '--name-only', '--no-renames', `${baseSha}..HEAD`], {
      cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return null;
  }
  return changedPathList(output);
}

function changedPathList(output) {
  return [...new Set(output.split('\n').map((line) => line.trim()).filter((line) => line.length > 0))]
    .sort();
}

/** `changedPathsSince` for the gantt overlay: same result, git run asynchronously. */
async function changedPathsSinceAsync(repoRoot, baseSha) {
  try { await gitOutput(['cat-file', '-e', `${baseSha}^{commit}`], repoRoot); } catch { return null; }
  try {
    return changedPathList(await gitOutput(['diff', '--name-only', '--no-renames', `${baseSha}..HEAD`], repoRoot));
  } catch { return null; }
}

function structureGitIdentity(repoRoot, baselineSha, violations) {
  let currentHeadSha = null;
  try {
    currentHeadSha = gitSync(['rev-parse', 'HEAD'], {
      cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).replace(/\r?\n$/u, '');
  } catch {
    violations.push({
      code: 'git_head_unresolved', path: '/baseline_sha',
      expected: 'current repository HEAD commit', actual: null,
      next_action: 'repair_git_head_then_rerun_structure_input_dry_run',
    });
    return { currentHeadSha: null };
  }
  if (!/^[0-9a-f]{40}$/u.test(currentHeadSha)) {
    violations.push({
      code: 'git_head_invalid', path: '/baseline_sha',
      expected: '40 lowercase hex commit OID', actual: currentHeadSha,
      next_action: 'repair_git_head_then_rerun_structure_input_dry_run',
    });
    return { currentHeadSha: null };
  }
  try {
    gitSync(['cat-file', '-e', `${baselineSha}^{commit}`], {
      cwd: repoRoot, stdio: ['ignore', 'ignore', 'ignore'],
    });
  } catch {
    violations.push({
      code: 'baseline_commit_unresolved', path: '/baseline_sha',
      expected: 'commit object reachable in this repository', actual: baselineSha,
      next_action: 'fetch_the_baseline_or_correct_baseline_sha',
    });
    return { currentHeadSha };
  }
  try {
    gitSync(['merge-base', '--is-ancestor', baselineSha, currentHeadSha], {
      cwd: repoRoot, stdio: ['ignore', 'ignore', 'ignore'],
    });
  } catch {
    violations.push({
      code: 'baseline_not_ancestor', path: '/baseline_sha',
      expected: { ancestor_of: currentHeadSha }, actual: baselineSha,
      next_action: 'select_an_ancestor_baseline_or_rebase_the_structure_input',
    });
  }
  return { currentHeadSha };
}

async function analyzeStructureInput({ repoRoot, planKey, inputRef }) {
  const structureSet = await readStructureSetDraft(repoRoot, inputRef);
  const violations = [];
  const explained = explainTodoStructureSet(structureSet);
  if (!explained.valid) {
    violations.push({
      code: explained.reason,
      path: explained.path,
      ...(explained.detail === undefined ? {} : { actual: explained.detail }),
      next_action: 'correct_the_reported_pointer_then_rerun_structure_input_dry_run',
    });
  }

  const store = await readTodoStore({ repoRoot });
  const member = store.members.find(({ descriptor }) => descriptor.plan_key === planKey) ?? null;
  if (member === null) {
    violations.push({
      code: 'plan_not_active', path: '/plan_key', expected: planKey,
      actual: typeof structureSet?.plan_key === 'string' ? structureSet.plan_key : null,
      next_action: 'define_the_plan_before_adding_structure_input',
    });
  }

  let currentHeadSha = null;
  if (explained.valid && member !== null) {
    const identities = [
      ['project_id', store.project_id, structureSet.project_id],
      ['plan_key', planKey, structureSet.plan_key],
      ['plan_version', member.plan.plan_version, structureSet.plan_version],
      ['topology_digest', member.plan.topology_digest, structureSet.topology_digest],
    ];
    for (const [field, expected, actual] of identities) {
      if (actual !== expected) {
        violations.push({
          code: `${field}_mismatch`, path: `/${field}`, expected, actual,
          next_action: 'regenerate_structure_input_for_the_active_plan_identity',
        });
      }
    }
    const expectedTaskIds = member.tasks.filter(({ status }) => status !== 'done')
      .map(({ task_id: taskId }) => taskId);
    const coverage = explainTodoStructureSet(structureSet, { expectedTaskIds });
    if (!coverage.valid && ['coverage_missing', 'coverage_extra'].includes(coverage.reason)) {
      violations.push({
        code: coverage.reason, path: coverage.path,
        expected: { task_ids: [...expectedTaskIds].sort() },
        actual: coverage.detail,
        next_action: 'list_every_unfinished_task_as_graph_or_excluded',
      });
    }
    ({ currentHeadSha } = structureGitIdentity(repoRoot, structureSet.baseline_sha, violations));
  }

  const bounded = violations.slice(0, 64);
  const result = {
    schema: 'lattice.todo_structure_input_dry_run_result.v1',
    valid: bounded.length === 0,
    project_id: member?.plan.project_id ?? null,
    plan_key: member?.plan.plan_key ?? planKey,
    plan_version: member?.plan.plan_version ?? null,
    input_ref: inputRef,
    source_ref: todoStructureSourceRef(planKey),
    current_head_sha: currentHeadSha,
    violations: bounded,
    overflow_count: Math.max(0, violations.length - bounded.length),
    next_action: bounded.length === 0
      ? `lattice todo structure input --plan ${planKey} --input ${inputRef}`
      : 'correct_the_reported_violations_then_rerun_structure_input_dry_run',
    result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return { result, structureSet };
}

async function structureInputDryRun({ repoRoot, planKey, inputRef }) {
  return (await analyzeStructureInput({ repoRoot, planKey, inputRef })).result;
}

async function structureInput({ repoRoot, planKey, inputRef }) {
  const analyzed = await analyzeStructureInput({ repoRoot, planKey, inputRef });
  if (!analyzed.result.valid) {
    throw new TodoStoreError('INVALID_TODO_STRUCTURE_SET', 'structure_input_dry_run_failed', undefined, {
      violations: analyzed.result.violations,
      overflow_count: analyzed.result.overflow_count,
      next_action: `lattice todo structure input --plan ${planKey} --input ${inputRef} --dry-run --json`,
    });
  }
  const written = await writeTodoStructureSource({ repoRoot, structureSet: analyzed.structureSet });
  const result = {
    schema: 'lattice.todo_structure_input_result.v1',
    project_id: analyzed.structureSet.project_id,
    plan_key: analyzed.structureSet.plan_key,
    plan_version: analyzed.structureSet.plan_version,
    topology_digest: analyzed.structureSet.topology_digest,
    baseline_sha: analyzed.structureSet.baseline_sha,
    structure_set_digest: analyzed.structureSet.structure_set_digest,
    source_ref: written.ref,
    enabled: false,
    next_action: `commit ${written.ref}, then run lattice todo structure compile --plan ${planKey} --input ${written.ref}`,
    result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

function structurePlanMember(store, requestedPlanKey) {
  if (requestedPlanKey !== null) {
    const member = store.members.find(({ plan }) => plan.plan_key === requestedPlanKey);
    if (member === undefined) {
      throw new TodoStoreError('STRUCTURE_PLAN_NOT_FOUND', 'plan_not_active', undefined, {
        plan_key: requestedPlanKey,
      });
    }
    return member;
  }
  if (store.members.length !== 1) {
    throw new TodoStoreError('STRUCTURE_PLAN_AMBIGUOUS', 'plan_selection_ambiguous', undefined, {
      plan_keys: store.members.map(({ plan }) => plan.plan_key).sort(),
      next_action: 'rerun_with_plan_flag',
    });
  }
  return store.members[0];
}

function parseAutomatedStructureRealizeArgs(argv) {
  if (argv[0] !== 'structure' || argv[1] !== 'realize'
    || argv[2] !== '--plan' || !isTodoIdentifier(argv[3])
    || argv[4] !== '--task' || !isTodoIdentifier(argv[5])) return null;
  let cursor;
  let usePlanned;
  let realizedRef = null;
  if (argv[6] === '--planned') {
    cursor = 7; usePlanned = true;
  } else if (argv[6] === '--realized' && isAuthoringPathToken(argv[7])) {
    cursor = 8; usePlanned = false; realizedRef = argv[7];
  } else {
    return null;
  }
  const commitRefs = [];
  while (cursor < argv.length) {
    if (argv[cursor] !== '--commit' || typeof argv[cursor + 1] !== 'string') return null;
    commitRefs.push(argv[cursor + 1]);
    cursor += 2;
  }
  return {
    planKey: argv[3], taskId: argv[5], usePlanned, realizedRef, commitRefs,
  };
}

function structureNextActions({ coverage, planKey, findings = [], staleReasons = [] }) {
  const actions = [];
  const add = (value) => { if (!actions.includes(value)) actions.push(value); };
  if (coverage === 'missing') {
    add(`lattice todo structure input --plan ${planKey} --input <structure-set.json> --dry-run --json`);
    add(`lattice todo structure input --plan ${planKey} --input <structure-set.json>`);
    add(`lattice todo structure compile --plan ${planKey} --input .lattice/todo/structure/${planKey}.json`);
  } else if (['inconsistent', 'unknown'].includes(coverage)) {
    findings.forEach(({ next_action: nextAction }) => add(nextAction));
    add(`lattice todo structure input --plan ${planKey} --input <corrected-structure-set.json> --dry-run --json`);
    add(`lattice todo structure compile --plan ${planKey} --input .lattice/todo/structure/${planKey}.json`);
  } else if (coverage === 'stale') {
    if (staleReasons.includes('realization_head_digest')) {
      add(`lattice todo structure --plan ${planKey} --json`);
    } else {
      add(`lattice todo structure realize --plan ${planKey} --task <task-id> --planned`);
      add(`lattice todo structure realize --plan ${planKey} --task <task-id> --realized <actual-structure.json>`);
    }
    add(`lattice todo structure finalize --plan ${planKey} --json`);
  } else if (coverage === 'superseded') {
    add(`lattice todo structure input --plan ${planKey} --input <migrated-structure-set.json> --dry-run --json`);
  } else if (coverage === 'consistent') {
    add(`lattice todo structure --plan ${planKey} --json`);
    add(`lattice todo structure realize --plan ${planKey} --task <task-id> --planned`);
    add(`lattice todo structure realize --plan ${planKey} --task <task-id> --realized <actual-structure.json>`);
    add(`lattice todo structure finalize --plan ${planKey} --json`);
  }
  return actions;
}

async function structureCompile({ repoRoot, env, planKey, inputRef }) {
  const structureSet = await readStructureSetDraft(repoRoot, inputRef);
  const explained = explainTodoStructureSet(structureSet);
  if (!explained.valid) {
    throw new TodoStoreError('INVALID_TODO_STRUCTURE_SET', explained.reason, undefined, {
      input_ref: inputRef, path: explained.path,
      next_action: `lattice todo structure input --plan ${planKey} --input ${inputRef} --dry-run --json`,
    });
  }
  const store = await readTodoStore({ repoRoot });
  const member = structurePlanMember(store, planKey);
  const source = await readTodoStructureSource({ repoRoot, planKey });
  if (source === null) {
    throw new TodoStoreError('STRUCTURE_SOURCE_MISSING', 'planned_source_missing', undefined, {
      plan_key: planKey,
      next_action: `lattice todo structure input --plan ${planKey} --input ${inputRef}`,
    });
  }
  if (canonicalizeTodoArtifact(source) !== canonicalizeTodoArtifact(structureSet)) {
    throw new TodoStoreError('STRUCTURE_SOURCE_MISMATCH', 'compile_input_is_not_saved_source', undefined, {
      input_ref: inputRef, source_ref: todoStructureSourceRef(planKey),
      next_action: `lattice todo structure input --plan ${planKey} --input ${inputRef}`,
    });
  }
  const existingBinding = await readTodoStructureBinding({
    repoRoot, planKey, planVersion: member.plan.plan_version,
  });
  if (existingBinding !== null) {
    throw new TodoStoreError('STRUCTURE_ALREADY_ENABLED', 'immutable_binding_exists', undefined, {
      plan_key: planKey, plan_version: member.plan.plan_version,
      next_action: `lattice todo structure --plan ${planKey} --json`,
    });
  }
  const actor = resolveTodoActor(env);
  const observation = await collectTodoStructureAuthoritativeObservation({ repoRoot, structureSet });
  const sourceEvidence = observation.source_evidence;
  const gitProvenance = observation.git_provenance;
  const realizations = [];
  for (const task of structureSet.tasks.filter(({ applicability }) => applicability === 'graph')) {
    realizations.push(...await readTodoStructureRealizationChain({
      repoRoot, structureSet, taskId: task.task_id,
    }));
  }
  const overlay = compileTodoStructureOverlay({
    structureSet,
    topology: mergedTopology(store),
    taskStates: member.tasks.map(({ task_id: taskId, status }) => ({ task_id: taskId, status })),
    sourceProjection: sourceEvidence.projection,
    gitProvenance,
    realizations,
  });
  const compiledAt = new Date().toISOString();
  const artifact = buildTodoStructureCompileArtifact({
    structureSet, sourceProjection: sourceEvidence.projection, gitProvenance, overlay,
    realizations, compiledAt, actor,
  });
  const written = await writeTodoStructureCompileArtifact({ repoRoot, artifact });
  let bindingRef = null;
  if (overlay.verdict === 'consistent') {
    const binding = {
      schema: TODO_STRUCTURE_BINDING_SCHEMA,
      project_id: structureSet.project_id, plan_key: structureSet.plan_key,
      plan_version: structureSet.plan_version, topology_digest: structureSet.topology_digest,
      profile: structureSet.profile, baseline_sha: structureSet.baseline_sha,
      structure_set_digest: structureSet.structure_set_digest,
      compiled_head_sha: artifact.current_head_sha,
      compile_artifact_digest: artifact.artifact_digest,
      activated_at: compiledAt, actor, binding_digest: '',
    };
    binding.binding_digest = todoSelfDigest(binding, 'binding_digest');
    bindingRef = (await writeTodoStructureBinding({ repoRoot, binding })).ref;
  }
  const nextActions = structureNextActions({
    coverage: overlay.verdict, planKey, findings: overlay.findings,
  });
  const result = {
    schema: 'lattice.todo_structure_compile_result.v1',
    project_id: structureSet.project_id, plan_key: planKey,
    plan_version: structureSet.plan_version, topology_digest: structureSet.topology_digest,
    structure_set_digest: structureSet.structure_set_digest,
    current_head_sha: artifact.current_head_sha,
    verdict: overlay.verdict, enabled: bindingRef !== null,
    artifact_ref: written.ref, binding_ref: bindingRef,
    finding_summary: overlay.finding_summary, findings: overlay.findings,
    next_actions: nextActions, result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

async function readStructureRealizationInput(repoRoot, inputRef) {
  let explained = null;
  return readJsonInput(repoRoot, inputRef, {
    validate: (value) => {
      explained = explainTodoStructureRealization(value);
      return explained.valid;
    },
    invalidCode: 'INVALID_TODO_STRUCTURE_REALIZATION',
  }).catch((error) => {
    if (error?.code === 'INVALID_TODO_STRUCTURE_REALIZATION' && explained !== null) {
      throw new TodoStoreError(error.code, explained.reason, undefined, {
        input_ref: inputRef, path: explained.path,
      });
    }
    throw error;
  });
}

async function readStructureRealizedTransformInput(repoRoot, inputRef) {
  let explained = null;
  return readJsonInput(repoRoot, inputRef, {
    validate: (value) => {
      explained = explainTodoStructureTransform(value);
      return explained.valid;
    },
    invalidCode: 'INVALID_TODO_STRUCTURE_TRANSFORM',
  }).catch((error) => {
    if (error?.code === 'INVALID_TODO_STRUCTURE_TRANSFORM' && explained !== null) {
      throw new TodoStoreError(error.code, explained.reason, undefined, {
        input_ref: inputRef, path: explained.path,
      });
    }
    throw error;
  });
}

async function readCurrentStructureEffective(repoRoot, structureSet) {
  const realizations = [];
  for (const task of structureSet.tasks.filter(({ applicability }) => applicability === 'graph')) {
    realizations.push(...await readTodoStructureRealizationChain({
      repoRoot, structureSet, taskId: task.task_id,
    }));
  }
  return projectTodoStructureEffective({ structureSet, realizations });
}

async function recordStructureRealization({ repoRoot, planKey, taskId, realization }) {
  const appended = await appendTodoStructureRealization({ repoRoot, realization });
  const structureSet = await readTodoStructureSource({ repoRoot, planKey });
  const effective = await readCurrentStructureEffective(repoRoot, structureSet);
  const taskProjection = effective.tasks.find(({ task_id: id }) => id === taskId);
  const result = {
    schema: 'lattice.todo_structure_realize_result.v1',
    project_id: realization.project_id, plan_key: planKey,
    plan_version: realization.plan_version, task_id: taskId,
    realization_ref: appended.ref,
    realization_digest: realization.realization_digest,
    previous_realization_digest: appended.previous_realization_digest,
    history_length: appended.history_length,
    effective: taskProjection,
    next_action: `lattice todo done --plan ${planKey} --task ${taskId} --message <text>`,
    result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

async function structureRealize({ repoRoot, env, planKey, taskId, inputRef }) {
  const realization = await readStructureRealizationInput(repoRoot, inputRef);
  const actor = resolveTodoActor(env);
  if (realization.plan_key !== planKey || realization.task_id !== taskId) {
    throw new TodoStoreError('STRUCTURE_REALIZATION_BINDING_MISMATCH',
      'cli_target_mismatch', undefined, {
        expected: { plan_key: planKey, task_id: taskId },
        actual: { plan_key: realization.plan_key, task_id: realization.task_id },
      });
  }
  if (canonicalizeTodoArtifact(realization.actor) !== canonicalizeTodoArtifact(actor)) {
    throw new TodoStoreError('STRUCTURE_REALIZATION_BINDING_MISMATCH',
      'actor_environment_mismatch', undefined, {
      expected_actor: actor, actual_actor: realization.actor,
    });
  }
  return recordStructureRealization({ repoRoot, planKey, taskId, realization });
}

function resolveStructureRealizationCommits(repoRoot, refs) {
  const requested = refs.length === 0 ? ['HEAD'] : refs;
  const resolved = [];
  for (const ref of requested) {
    if (!(ref === 'HEAD' || /^[0-9a-f]{40}$/u.test(ref))) {
      throw new TodoStoreError('STRUCTURE_REALIZATION_COMMIT_REF_INVALID',
        'commit_ref_must_be_head_or_full_sha', undefined, { commit_ref: ref });
    }
    let oid;
    try {
      oid = gitSync(['rev-parse', '--verify', `${ref}^{commit}`], {
        cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
    } catch {
      throw new TodoStoreError('STRUCTURE_REALIZATION_COMMIT_REF_INVALID',
        'commit_ref_unresolved', undefined, { commit_ref: ref });
    }
    if (!/^[0-9a-f]{40}$/u.test(oid)) {
      throw new TodoStoreError('STRUCTURE_REALIZATION_COMMIT_REF_INVALID',
        'commit_ref_resolved_invalid_oid', undefined, { commit_ref: ref });
    }
    if (resolved.includes(oid)) {
      throw new TodoStoreError('STRUCTURE_REALIZATION_COMMIT_REF_INVALID',
        'duplicate_commit_ref', undefined, { commit_ref: ref, commit_oid: oid });
    }
    resolved.push(oid);
  }
  return resolved.sort();
}

async function structureRealizeActual({
  repoRoot, env, planKey, taskId, realizedRef, usePlanned, commitRefs,
}) {
  const structureSet = await readTodoStructureSource({ repoRoot, planKey });
  if (structureSet === null) {
    throw new TodoStoreError('STRUCTURE_REALIZATION_BINDING_MISMATCH',
      'planned_structure_source_missing', undefined, { plan_key: planKey });
  }
  const task = structureSet.tasks.find(({ task_id: id }) => id === taskId);
  if (task?.applicability !== 'graph') {
    throw new TodoStoreError('STRUCTURE_REALIZATION_BINDING_MISMATCH',
      'task_not_graph_applicable', undefined, { plan_key: planKey, task_id: taskId });
  }
  const realized = usePlanned
    ? structuredClone(task.planned)
    : await readStructureRealizedTransformInput(repoRoot, realizedRef);
  const chain = await readTodoStructureRealizationChain({
    repoRoot, structureSet, taskId,
  });
  const previous = chain.at(-1) ?? null;
  const realization = {
    schema: TODO_STRUCTURE_REALIZATION_SCHEMA,
    project_id: structureSet.project_id,
    plan_key: structureSet.plan_key,
    plan_version: structureSet.plan_version,
    task_id: taskId,
    sequence: (previous?.sequence ?? 0) + 1,
    previous_digest: previous?.realization_digest ?? null,
    structure_set_digest: structureSet.structure_set_digest,
    planned_digest: digestTodoStructureTransform(task.planned),
    head_sha: currentHeadSha(repoRoot),
    commit_oids: resolveStructureRealizationCommits(repoRoot, commitRefs),
    realized,
    supersedes: previous?.realization_digest ?? null,
    actor: resolveTodoActor(env),
    recorded_at: new Date().toISOString(),
    realization_digest: '',
  };
  realization.realization_digest = todoSelfDigest(realization, 'realization_digest');
  return recordStructureRealization({ repoRoot, planKey, taskId, realization });
}

async function structureFinalize({ repoRoot, env, planKey }) {
  const store = await readTodoStore({ repoRoot });
  const member = structurePlanMember(store, planKey);
  const source = await readTodoStructureSource({ repoRoot, planKey });
  const binding = await readTodoStructureBinding({
    repoRoot, planKey, planVersion: member.plan.plan_version,
  });
  if (source === null || binding === null
    || source.structure_set_digest !== binding.structure_set_digest) {
    throw new TodoStoreError('STRUCTURE_FINALIZATION_UNAVAILABLE',
      'structure_not_enabled_or_stale', undefined, {
        plan_key: planKey,
        next_action: `lattice todo structure compile --plan ${planKey} --input .lattice/todo/structure/${planKey}.json`,
      });
  }
  const incompleteTaskIds = member.tasks
    .filter(({ status }) => status !== 'done')
    .map(({ task_id: taskId }) => taskId).sort();
  if (incompleteTaskIds.length > 0) {
    throw new TodoStoreError('STRUCTURE_FINALIZATION_UNAVAILABLE',
      'plan_not_fully_done', undefined, {
        plan_key: planKey, incomplete_task_ids: incompleteTaskIds,
      });
  }
  const realizations = [];
  const effectiveTransforms = new Map();
  for (const task of source.tasks.filter(({ applicability }) => applicability === 'graph')) {
    const chain = await readTodoStructureRealizationChain({
      repoRoot, structureSet: source, taskId: task.task_id,
    });
    const latest = chain.at(-1);
    if (latest === undefined) {
      throw new TodoStoreError('STRUCTURE_FINALIZATION_UNAVAILABLE',
        'realization_missing', undefined, {
          plan_key: planKey, task_id: task.task_id,
          next_action: `lattice todo structure realize --plan ${planKey} --task ${task.task_id} --realized <actual-structure.json>`,
        });
    }
    realizations.push(...chain);
    effectiveTransforms.set(task.task_id, latest.realized);
  }
  const actor = resolveTodoActor(env);
  const observation = await collectTodoStructureAuthoritativeObservation({
    repoRoot, structureSet: source, effectiveTransforms,
  });
  const sourceEvidence = observation.source_evidence;
  const gitProvenance = observation.git_provenance;
  const overlay = compileTodoStructureOverlay({
    structureSet: source,
    topology: mergedTopology(store),
    taskStates: member.tasks.map(({ task_id: taskId, status }) => ({ task_id: taskId, status })),
    sourceProjection: sourceEvidence.projection,
    gitProvenance,
    realizations,
  });
  const artifact = buildTodoStructureCompileArtifact({
    structureSet: source, sourceProjection: sourceEvidence.projection,
    gitProvenance, overlay, realizations,
    compiledAt: new Date().toISOString(), actor,
  });
  let finalizationRef = null;
  if (overlay.verdict === 'consistent') {
    finalizationRef = (await writeTodoStructureFinalization({ repoRoot, artifact })).ref;
  }
  const finalizationNextActions = [...new Set([
    ...overlay.findings.map(({ next_action: nextAction }) => nextAction),
    `lattice todo structure finalize --plan ${planKey} --json`,
  ])];
  const result = {
    schema: 'lattice.todo_structure_finalize_result.v1',
    project_id: source.project_id, plan_key: source.plan_key,
    plan_version: source.plan_version, topology_digest: source.topology_digest,
    structure_set_digest: source.structure_set_digest,
    current_head_sha: artifact.current_head_sha,
    realization_head_digest: artifact.realization_head_digest,
    verdict: overlay.verdict, finalized: finalizationRef !== null,
    finalization_ref: finalizationRef,
    finalization_digest: finalizationRef === null ? null : artifact.artifact_digest,
    finding_summary: overlay.finding_summary, findings: overlay.findings,
    next_actions: finalizationRef === null
      ? finalizationNextActions
      : [`lattice todo phase status --plan ${planKey}`],
    result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

async function structure({ repoRoot, requestedPlanKey }) {
  const store = await readTodoStore({ repoRoot });
  const member = structurePlanMember(store, requestedPlanKey);
  const state = await readTodoStructureState({
    repoRoot, store, planKey: member.plan.plan_key,
  });
  const unboundVerdict = state.status === 'missing'
    && state.reason === 'activation_binding_missing'
    && ['inconsistent', 'unknown'].includes(state.compiled_verdict)
    ? state.compiled_verdict : null;
  const coverage = unboundVerdict
    ?? (state.status === 'fresh' ? state.effective_verdict : state.status);
  const findings = state.artifact?.overlay?.findings ?? [];
  const source = await readTodoStructureSource({ repoRoot, planKey: member.plan.plan_key });
  const effective = source !== null && source.plan_version === member.plan.plan_version
    ? await readCurrentStructureEffective(repoRoot, source) : null;
  const nextActions = structureNextActions({
    coverage, planKey: member.plan.plan_key, findings, staleReasons: state.stale_reasons,
  });
  const finalization = await readTodoStructureFinalizationState({
    repoRoot, store, planKey: member.plan.plan_key,
  });
  const result = {
    schema: 'lattice.todo_structure_projection.v1',
    project_id: store.project_id, plan_key: member.plan.plan_key,
    plan_version: member.plan.plan_version, topology_digest: member.plan.topology_digest,
    coverage, freshness: state.status,
    enabled: state.binding_digest !== null,
    structure_set_digest: state.structure_set_digest,
    artifact_digest: state.artifact_digest,
    compiled_verdict: state.compiled_verdict,
    verdict: unboundVerdict ?? state.effective_verdict,
    stale_reasons: state.stale_reasons,
    graph: state.artifact?.overlay?.graph ?? null,
    finding_summary: state.artifact?.overlay?.finding_summary ?? null,
    findings,
    effective,
    finalization: {
      required: finalization.required, status: finalization.status,
      reason: finalization.reason, finalization_digest: finalization.finalization_digest,
      stale_reasons: finalization.stale_reasons,
    },
    next_actions: nextActions,
    result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

async function independenceCompile({ repoRoot, planKey, inputRef }) {
  const witnessSet = await readWitnessSetInput(repoRoot, inputRef, planKey);
  const storeForReady = await readTodoStore({ repoRoot });
  const memberForReady = storeForReady.members.find(({ descriptor }) => descriptor.plan_key === planKey);
  if (!memberForReady) {
    throw new TodoStoreError('STORE_INCONSISTENT', 'plan_not_active', undefined, { plan_key: planKey });
  }
  const planTaskIds = new Set(memberForReady.plan.tasks.map(({ task_id: taskId }) => taskId));
  const declaredIds = Object.keys(witnessSet.manual_witness ?? {});
  const absentFromPlan = declaredIds.filter((taskId) => !planTaskIds.has(taskId)).sort();
  if (absentFromPlan.length > 0) {
    throw new TodoIndependenceError(
      'INDEPENDENCE_TASK_ABSENT',
      'witness_task_absent_from_plan',
      { task_ids: absentFromPlan },
    );
  }
  // g4: a ready task nobody declared is `witness_missing` for itself only (projectIndependenceFrontier), so it no longer stops the compile.
  const observation = await collectTodoIndependenceAuthoritativeObservation({ repoRoot, witnessSet });
  const baseSha = observation.head_sha;
  const store = storeForReady;
  const member = store.members.find(({ descriptor }) => descriptor.plan_key === planKey);
  if (!member) throw new TodoStoreError('STORE_INCONSISTENT', 'plan_not_active', undefined, { plan_key: planKey });

  // 前回artifactを渡して膨張の履歴を継ぐ。**例外を握り潰さない。**
  // `readTodoIndependenceArtifact` は「欠落だけnull・旧版はlegacy marker・壊れた記録は
  // INDEPENDENCE_ARTIFACT_INVALIDでtyped fail」を既に区別している。ここでcatchすると
  // **corrupt/permission/I-Oまで「初回」へ化けて履歴が黙って切れる**（suzune の監査で実測・room [1148]）。
  const previousArtifact = await readTodoIndependenceArtifact({ repoRoot, store, planKey });
  // a5b: resolve the declared functions once so the compile judges a path declared with functions by those functions only.
  const anchors = Object.values(witnessSet.manual_witness).flatMap((row) => anchorsOf(claimsOf(row)));
  const functionRanges = anchors.length === 0 ? null
    : rangeIndex(await resolveDeclaredRanges({ root: repoRoot, anchors }));
  const artifact = compileTodoIndependence({
    witnessSet,
    plan: member.plan,
    baseSha,
    compiledAt: new Date().toISOString(),
    sensorEvidence: observation.sensor_evidence,
    previousArtifact,
    functionRanges,
  });
  const { ref } = await writeTodoIndependenceArtifact({ repoRoot, artifact });
  // compile成功後にだけ、受理した宣言をruntime readerが要求するcanonical bytesで固定する。
  // inputがstore自身でも外部draftでも、唯一の正規writerを通して同じ契約へ収束させる。
  await writeTodoWitnessSet({ repoRoot, witnessSet });

  const result = {
    schema: 'lattice.todo_independence_compile_result.v2',
    project_id: artifact.project_id,
    plan_key: artifact.plan_key,
    plan_version: artifact.plan_version,
    base_sha: artifact.base_sha,
    artifact_ref: ref,
    outcome: artifact.outcome,
    task_count: artifact.task_ids.length,
    conflict_count: artifact.conflicts.length,
    unknown_count: artifact.unknowns.length,
    scope_expansion_recommendations: scopeExpansionRecommendations(artifact.scope_expanded),
    result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

/**
 * revision後のwitness宣言をtask migrationで写す（ADR 0128 Decision 6）。
 *
 * compileしないので証拠を固定化せず、dirty worktreeを拒否しない。
 * 想定運用は「移行 → commit → cleanな状態でcompile」である。
 */
async function independenceWitnessMigrate({ repoRoot, planKey }) {
  const store = await readTodoStore({ repoRoot });
  const member = store.members.find(({ descriptor }) => descriptor.plan_key === planKey);
  if (!member) {
    throw new TodoStoreError('STORE_INCONSISTENT', 'plan_not_active', undefined, { plan_key: planKey });
  }
  const witnessSet = await readTodoWitnessSet({ repoRoot, planKey });
  if (witnessSet === null) {
    throw new TodoStoreError('WITNESS_MIGRATION_UNAVAILABLE', 'witness_set_absent', undefined, {
      witness_ref: todoWitnessRef(planKey), next_action: witnessRoute(planKey),
    });
  }
  const revision = member.revision;
  if (!revision || !Array.isArray(revision.task_migration)) {
    // revisionを経ていないplanには写す先が無い。「移行済み」と装わない。
    throw new TodoStoreError('WITNESS_MIGRATION_UNAVAILABLE', 'plan_has_no_revision', undefined, {
      plan_key: planKey, plan_version: member.plan.plan_version,
    });
  }

  const migration = migrateWitnessSetTaskIds({
    witnessSet,
    taskMigration: revision.task_migration,
    planTaskIds: member.plan.tasks.map(({ task_id: taskId }) => taskId),
  });
  const { ref } = await writeTodoWitnessSet({ repoRoot, witnessSet: migration.witnessSet });

  const result = {
    schema: 'lattice.todo_witness_migrate_result.v1',
    project_id: store.project_id,
    plan_key: planKey,
    plan_version: member.plan.plan_version,
    witness_ref: ref,
    migrated_count: migration.migrated_count,
    removed_count: migration.removed_count,
    unchanged_count: migration.unchanged_count,
    witness_set_digest: migration.witnessSet.witness_set_digest,
    result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

/**
 * g4: the independence artifact is keyed to the plan version, so a revision (todo add, predecessor, plan revise ...) leaves the
 * new version without a record and an enforced plan refuses every start. After a revision, move the recorded declarations to the
 * new version and recompile over them: unchanged tasks keep their verdicts, a new undeclared task is `witness_missing` for itself
 * only. Best effort: the revision is already recorded, so a failure is one warning with the way out, never an error.
 */
export async function carryIndependenceAfterRevision({ cwd }) {
  let planKey = null;
  try {
    const repoRoot = resolveRepoRoot(cwd);
    const store = await readTodoStore({ repoRoot });
    for (const member of store.members) {
      planKey = member.plan.plan_key;
      if (!['witness', 'enforced'].includes(member.coordination?.mode) || !headResolves(repoRoot)) continue;
      const artifact = await readTodoIndependenceArtifact({ repoRoot, store, planKey });
      if (artifact !== null && !isTodoIndependenceLegacyMarker(artifact)) continue;
      if (await readTodoWitnessSet({ repoRoot, planKey }) === null) continue;
      if (Array.isArray(member.revision?.task_migration)) await independenceWitnessMigrate({ repoRoot, planKey });
      await independenceCompile({ repoRoot, planKey, inputRef: todoWitnessRef(planKey) });
    }
  } catch (error) {
    process.emitWarning(`independence record not carried to the new plan version${planKey === null ? '' : ` of ${planKey}`}`
      + ` (${error?.detail?.reason ?? error?.message ?? error}): declare a task again, or run \`lattice todo independence witness migrate --plan <key>\``
      + ' and then compile', { code: 'LATTICE_INDEPENDENCE_NOT_CARRIED' });
  }
}

async function independence({ repoRoot, requestedPlanKey }) {
  const store = await readTodoStore({ repoRoot });
  if (requestedPlanKey !== null
    && !store.members.some(({ descriptor }) => descriptor.plan_key === requestedPlanKey)) {
    throw new TodoStoreError('STORE_INCONSISTENT', 'plan_not_active', undefined, {
      plan_key: requestedPlanKey,
    });
  }
  const frontier = computeReadyFrontier(store);
  const readyPlanKeys = [...new Set(frontier.map(({ plan_key: key }) => key))].sort();
  // planを絞らない呼び出しではreadyがどのplanを指しているかで決める。readyが無い時は
  // 全planが候補になる。どちらの場合も候補が複数なら、片方だけ見せて答えたことにしない。
  // ここで黙ってnullへ倒すと、記録があるのにcoverage missingと報告してしまう。
  const candidatePlanKeys = readyPlanKeys.length > 0
    ? readyPlanKeys
    : store.members.map(({ descriptor }) => descriptor.plan_key).sort();
  if (requestedPlanKey === null && candidatePlanKeys.length > 1) {
    throw new TodoStoreError('INDEPENDENCE_PLAN_AMBIGUOUS', 'plan_selection_ambiguous', undefined, {
      plan_keys: candidatePlanKeys,
      ready_plan_keys: readyPlanKeys,
      next_action: 'rerun_with_plan_flag',
    });
  }
  const planKey = requestedPlanKey ?? candidatePlanKeys[0] ?? null;

  const currentBaseSha = currentHeadSha(repoRoot);
  const ready = frontier.filter((task) => task.plan_key === planKey);
  const member = planKey === null
    ? undefined : store.members.find(({ descriptor }) => descriptor.plan_key === planKey);
  const artifact = member === undefined
    ? null : await readTodoIndependenceArtifact({ repoRoot, store, planKey });
  const active = projectTodoStatus(store, TODO_STATUS_DISPATCH_ONLY).active_set
    .filter((task) => task.plan_key === planKey);
  // HEADが進んでいる時だけdiffを取る。一致していれば宣言境界を見るまでもない。
  const changedPaths = artifact !== null && artifact.base_sha !== null
    && artifact.base_sha !== currentBaseSha
    ? changedPathsSince(repoRoot, artifact.base_sha) : null;

  const projected = projectIndependenceFrontier({
    artifact,
    readyTaskIds: ready.map(({ task_id: taskId }) => taskId),
    activeTaskIds: active.map(({ task_id: taskId }) => taskId),
    plan: member?.plan ?? { plan_version: null, topology_digest: null },
    currentBaseSha,
    changedPaths,
  });

  const result = {
    schema: TODO_INDEPENDENCE_PROJECTION_SCHEMA,
    project_id: store.project_id,
    plan_key: planKey,
    coverage: projected.coverage,
    compiled_base_sha: artifact?.base_sha ?? null,
    current_base_sha: currentBaseSha,
    plan_version: artifact?.plan_version ?? null,
    topology_digest: artifact?.topology_digest ?? null,
    active_task_ids: projected.active_task_ids,
    uncovered_active_task_ids: projected.uncovered_active_task_ids,
    drift: projected.drift,
    // planを読みに来た人にも、着手する人と同じ文言を返す（ADR 0130 Decision 1）。
    guidance: selectIndependenceGuidance({
      coverage: projected.coverage,
      // 旧契約markerはreadyが空でも「対象なし」へ隠さず、superseded guidanceを返す。
      readyCount: isTodoIndependenceLegacyMarker(artifact) ? null : ready.length,
      contractSuperseded: isTodoIndependenceLegacyMarker(artifact),
      taskDeclared: projected.frontier.unknown
        .every(({ unknowns }) => !unknowns.some(({ kind }) => kind === 'witness_missing')),
      taskStale: projected.frontier.unknown
        .some(({ unknowns }) => unknowns.some(({ kind }) => kind === 'record_stale')),
      conflictWithActive: projected.frontier.conflicts_with_active[0]?.severability ?? null,
      conflictBetweenReady: projected.frontier.serialize_pairs[0]?.severability ?? null,
      // 案内の正本は1つ（ADR 0130 Decision 1）。着手する人と読みに来た人が同じ状況について
      // 違う文言を受け取らないよう、調整方式もここへ渡す。
      coordinationMode: member?.coordination?.mode ?? null, planKey,
      verdictsAbsent: projected.frontier.unknown
        .some(({ unknowns }) => unknowns.some(({ kind }) => kind === 'plan_verdicts_absent')),
    }),
    frontier: projected.frontier,
    result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  if (!validateTodoIndependenceProjection(result)) {
    throw new TodoStoreError('INDEPENDENCE_PROJECTION_INVALID', 'independence_projection_invalid');
  }
  return result;
}

/**
 * 切断コストの内訳を投影する（read-only、docs/plan_seam-cost.md）。
 *
 * 係争fileについて「何を共有しているから単純に切れないのか」を数えられる事実として出す。
 * task別のsymbol帰属はwitness setのconcern_anchorsから取る——係争資源に対する宣言は
 * そこに既に在り、ここで発明しない。閾値も可否判定も返さない。
 *
 * 投影であって記録ではない。sensorが進めば変わる値なので、artifactへ焼き込まず
 * stdoutへ返すだけにする（ADR 0127のindependence記録と同じ線）。
 */
async function seamProfile({ repoRoot, planKey, filePath }) {
  const witnessSet = await readTodoWitnessSet({ repoRoot, planKey });
  if (witnessSet === null) {
    throw new TodoStoreError('SEAM_PROFILE_UNAVAILABLE', 'witness_set_absent', undefined, {
      plan_key: planKey, next_action: 'declare_witness_set',
    });
  }
  const ownedSymbolsByTask = {};
  for (const [taskId, witness] of Object.entries(witnessSet.manual_witness ?? {})) {
    const symbols = (witness.concern_anchors ?? [])
      .filter((anchor) => anchor.within?.target === filePath)
      .flatMap((anchor) => anchor.symbols);
    if (symbols.length > 0) ownedSymbolsByTask[taskId] = [...symbols].sort();
  }
  if (Object.keys(ownedSymbolsByTask).length < 2) {
    // 帰属が2 task未満なら「切断のコスト」という問いが立たない。宣言が無いことを
    // 空の内訳へ丸めず、何を書けば観測できるかを返す（ADR 0130の案内規律）。
    throw new TodoStoreError('SEAM_PROFILE_UNAVAILABLE', 'concern_anchors_below_two_tasks', undefined, {
      plan_key: planKey, file: filePath,
      next_action: 'declare_concern_anchors_for_contested_file',
    });
  }
  let sourceText;
  try {
    sourceText = await readFile(path.join(repoRoot, filePath), 'utf8');
  } catch {
    throw new TodoStoreError('SEAM_PROFILE_UNAVAILABLE', 'contested_file_unreadable', undefined, {
      file: filePath,
    });
  }
  const { computeSeamCostProfile } = await import('./seam-cost.mjs');
  const { profile, reasons } = await computeSeamCostProfile({
    repoRoot, sourcePath: filePath, sourceText, ownedSymbolsByTask,
  });
  if (profile === null) {
    throw new TodoStoreError('SEAM_PROFILE_UNAVAILABLE', reasons[0] ?? 'profile_unavailable');
  }
  return profile;
}

const independenceCompileCommand = (planKey, input = '<file>') => `lattice todo independence compile --plan ${planKey} --input ${input}`;

async function seamProposalCompile({ repoRoot, planKey }) {
  const currentBaseSha = currentHeadSha(repoRoot);
  const store = await readTodoStore({ repoRoot });
  const member = store.members.find(({ descriptor }) => descriptor.plan_key === planKey);
  if (!member) {
    throw new TodoStoreError('STORE_INCONSISTENT', 'plan_not_active', undefined, {
      plan_key: planKey,
    });
  }
  const independenceArtifact = await readTodoIndependenceArtifact({ repoRoot, store, planKey });
  if (independenceArtifact === null || !validateTodoIndependence(independenceArtifact)) {
    throw new TodoStoreError(
      'SEAM_PROPOSAL_COMPILE_UNAVAILABLE',
      independenceArtifact === null ? 'independence_artifact_absent' : 'independence_artifact_superseded',
      undefined,
      { next_action: independenceCompileCommand(planKey) },
    );
  }
  if (independenceArtifact.outcome !== 'compiled') {
    throw new TodoStoreError('SEAM_PROPOSAL_COMPILE_UNAVAILABLE', 'independence_outcome_not_compiled', undefined, {
      outcome: independenceArtifact.outcome,
      next_action: independenceCompileCommand(planKey),
    });
  }
  if (independenceArtifact.base_sha !== currentBaseSha) {
    throw new TodoStoreError('SEAM_PROPOSAL_COMPILE_UNAVAILABLE', 'independence_artifact_stale', undefined, {
      independence_base_sha: independenceArtifact.base_sha,
      current_base_sha: currentBaseSha,
      next_action: independenceCompileCommand(planKey),
    });
  }
  const witnessSet = await readTodoWitnessSet({ repoRoot, planKey });
  if (witnessSet === null) {
    throw new TodoStoreError('SEAM_PROPOSAL_COMPILE_UNAVAILABLE', 'witness_set_absent', undefined, {
      next_action: independenceCompileCommand(planKey),
    });
  }
  if (witnessSet.witness_set_digest !== independenceArtifact.witness_set_digest) {
    throw new TodoStoreError('SEAM_PROPOSAL_COMPILE_UNAVAILABLE', 'witness_set_changed', undefined, {
      next_action: independenceCompileCommand(planKey),
    });
  }

  const { query_set: querySet } = buildSeamProposalQuerySet({
    conflictResources: independenceArtifact.conflict_resources,
    concernSymbols: declaredConcernSymbols(witnessSet.manual_witness),
  });
  const [sensorEvidence, proposalEvidence] = await Promise.all([
    collectWitnessSensorEvidence({ cwd: repoRoot, witnessSet }),
    collectSeamProposalEvidenceBundle({ cwd: repoRoot, querySet }),
  ]);
  const artifact = compileSeamProposalArtifact({
    independenceArtifact,
    witnessSet,
    plan: member.plan,
    compiledAt: new Date().toISOString(),
    sensorEvidence,
    evidence: proposalEvidence.evidence,
    rawCollected: proposalEvidence.raw_collected,
  });
  const { ref } = await writeTodoSeamProposalArtifact({ repoRoot, artifact });
  const verdictCounts = {
    seam_candidate: artifact.decisions.filter(({ verdict }) => verdict === 'seam_candidate').length,
    intentional_serial: artifact.decisions
      .filter(({ verdict }) => verdict === 'intentional_serial').length,
    unknown_requires_evidence: artifact.decisions
      .filter(({ verdict }) => verdict === 'unknown_requires_evidence').length,
  };
  const result = {
    schema: 'lattice.seam_proposal_compile_result.v1',
    project_id: artifact.project_id,
    plan_key: artifact.plan_key,
    plan_version: artifact.source_binding.plan_version,
    base_sha: artifact.source_binding.base_sha,
    artifact_ref: ref,
    component_count: artifact.decisions.length,
    conflict_resource_count: artifact.decisions
      .reduce((count, decision) => count + decision.conflicts.length, 0),
    verdict_counts: verdictCounts,
    result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

/**
 * 下書きとfresh観測から、そのまま通るwitness setを書き出す。
 *
 * 推定はしない。何を所有し何を触るかは下書きが述べ、ここが供給するのはAIには作れないもの——
 * affected testのfresh観測、query setとprovenanceの配線、canonical bytesと自己digest——だけである。
 */
/** a32: the starting draft for `planKey`: its tasks that are not done or retired, nothing declared yet. */
async function witnessDraftTemplateFor({ repoRoot, planKey }) {
  const store = await readTodoStore({ repoRoot });
  const member = store.members.find(({ descriptor }) => descriptor.plan_key === planKey);
  if (member === undefined) throw new TodoStoreError('STORE_INCONSISTENT', 'plan_not_active', undefined, { plan_key: planKey });
  // a35: start from what is already declared. An unreadable set only loses the prefill, not the template.
  const witnessSet = await readTodoWitnessSet({ repoRoot, planKey }).catch(() => null);
  return witnessDraftTemplate({ projectId: member.plan.project_id, planKey, witnessSet,
    taskIds: member.tasks.filter(({ status }) => !['done', 'retired'].includes(status)).map(({ task_id: id }) => id) });
}

async function witnessScaffold({ repoRoot, planKey, inputRef }) {
  let explained = null;
  const draft = await readJsonInput(repoRoot, inputRef, {
    validate: (value) => (explained = explainWitnessDraft(value)).valid,
    invalidCode: 'WITNESS_DRAFT_INVALID',
  }).catch((error) => {
    // a32: name the failing field and where the draft shape is, not a schema command that does not exist.
    if (error?.code === 'WITNESS_DRAFT_INVALID' && explained !== null && !explained.valid) {
      const { valid: _valid, reason, path: at, ...keys } = explained;
      throw new TodoStoreError('WITNESS_DRAFT_INVALID', reason, undefined, {
        input_ref: inputRef, pointer: at, ...keys, next_action: witnessRoute(planKey),
      });
    }
    throw error;
  });
  if (draft.plan_key !== planKey) {
    throw new TodoStoreError('INPUT_INVALID', 'witness_draft_plan_mismatch', undefined, {
      draft_plan_key: draft.plan_key, plan_key: planKey,
    });
  }
  return scaffoldWitnessDraft({ repoRoot, planKey, draft });
}

/** The fresh observation a witness set carries: the affected tests of every owned path. → `{paths, observationByPath}`. */
async function observeWitnessDraft({ repoRoot, draft }) {
  const { queries, paths } = buildWitnessObservationQuerySet(draft);
  const collected = await collectSensorEvidence({ cwd: repoRoot, querySet: { queries } });
  const observationByPath = {};
  queries.forEach((query, index) => {
    if (query.operation !== 'affected') return;
    const entry = collected.outcomes[index]?.targets?.[0];
    // 観測できていないものを空配列へ丸めない。丸めるとdriftでcompileが落ちる。
    // 不存在（absent）は観測**できている**——fsのlstat結果である。未観測と混ぜると、
    // 創作境界を宣言したToDoが「まだ確かめていない」側へ落ちる（ADR 0136）。
    if (!Array.isArray(entry?.data?.affectedTests) || !Array.isArray(entry?.data?.changedFiles)) return;
    observationByPath[query.target] = {
      state: entry.path_state === 'absent' ? 'absent' : 'present',
      affectedTests: [...entry.data.affectedTests],
      changedFiles: [...entry.data.changedFiles],
    };
  });
  return { paths, observationByPath };
}

/** The scaffold itself: fresh observation, wiring and digest for a checked draft, then the write. */
async function scaffoldWitnessDraft({ repoRoot, planKey, draft }) {
  const { paths, observationByPath } = await observeWitnessDraft({ repoRoot, draft });
  const { witnessSet, reasons } = buildWitnessSet({ draft, observationByPath });
  if (witnessSet === null) {
    // 理由コードは具体的なのに次の一手が汎用だと、何をどう直すのかが伝わらない。
    const guidance = selectWitnessScaffoldGuidance(reasons);
    throw new TodoStoreError('WITNESS_SCAFFOLD_INCOMPLETE', 'witness_scaffold_incomplete', undefined, {
      reasons, guidance, next_action: guidance.next_action,
    });
  }
  const ref = todoWitnessRef(planKey);
  await mkdir(path.dirname(path.join(repoRoot, ref)), { recursive: true });
  await writeFile(path.join(repoRoot, ref), serializeWitnessSet(witnessSet));
  return {
    schema: 'lattice.todo_witness_scaffold_result.v1',
    project_id: draft.project_id,
    plan_key: planKey,
    witness_ref: ref,
    observed_paths: paths,
    task_count: Object.keys(witnessSet.manual_witness).length,
    witness_set_digest: witnessSet.witness_set_digest,
    next_action: independenceCompileCommand(planKey, ref),
  };
}

/**
 * declare-hint-knows-order: offer `todo start` only for a task the start path accepts now; otherwise name what it
 * waits on (the blocking set a start refusal computes), so the hint never leads into predecessor_unfinished.
 */
function declaredStartHint(store, member, state) {
  const { plan_key: planKey } = member.plan;
  const taskId = state.task_id;
  if (state.status !== 'pending') return `${taskId} is already ${state.status}; no start is needed.`;
  const readiness = createTodoReadiness(store);
  const key = readiness.key({ ...member.plan, task_id: taskId });
  if (readiness.isReady(key)) return `The declared task can start: \`lattice todo start --plan ${planKey} --task ${taskId}\`.`;
  const { blocking } = readiness.prerequisites(key);
  const waits = [
    ...(blocking.blocking_tasks ?? []).map((ref) => `${ref.plan_key}/${ref.task_id} (${ref.status})`),
    ...(blocking.blocking_phases ?? []).map((ref) => `phase ${ref.plan_key}/${ref.phase_id} (${ref.status})`),
  ];
  const on = waits.length > 0 ? `it waits on ${waits.join(', ')}`
    : `its phase is ${readiness.ownPhaseStatus(key) ?? 'not active'}`;
  return `${taskId} cannot start yet: ${on}. Start it once \`lattice todo status --json\` lists it in next_ready.`;
}

/**
 * a40: one task's witness row, declared by its member. Rows nobody declared stay out (an empty row
 * would claim "touches nothing"); compile runs on the declared rows (g4), `waiting_for` names the ready tasks still undeclared.
 */
async function witnessDeclare({ repoRoot, env, planKey, flags }) {
  const store = await readTodoStoreForReadiness({ repoRoot, env });
  const member = store.members.find(({ descriptor }) => descriptor.plan_key === planKey);
  if (member === undefined) throw new TodoStoreError('STORE_INCONSISTENT', 'plan_not_active', undefined, { plan_key: planKey });
  const taskId = flags.task;
  const state = member.tasks.find(({ task_id: id }) => id === taskId);
  if (state === undefined) {
    throw new TodoStoreError('TASK_NOT_FOUND', 'task_not_found', undefined, { requested_task_id: taskId });
  }
  if (['done', 'retired'].includes(state.status)) {
    throw new TodoStoreError('INPUT_INVALID', 'witness_declare_task_finished', undefined, {
      plan_key: planKey, task_id: taskId, status: state.status,
      next_action: `${planKey}/${taskId} is ${state.status}; only unfinished tasks are declared (see \`lattice todo status --json\`).`,
    });
  }
  const observable = headResolves(repoRoot);
  const declared = await declareTaskRow({ repoRoot, planKey, taskId, flags, observable });
  const base = {
    schema: 'lattice.todo_witness_declare_result.v2', project_id: member.plan.project_id, plan_key: planKey,
    task_id: taskId, declaration: declared.declaration,
  };
  if (declared.scaffolded === null) {
    // Names that do not resolve never fail the command (ADR 0204 §6): the row stays unwritten and the same declare retries.
    const result = { ...base, witness_ref: null, witness_set_digest: null, compiled: false, waiting_for: [], compile: null,
      next_action: declarationNextAction(planKey, taskId, declared.declaration), result_digest: '' };
    result.result_digest = todoSelfDigest(result, 'result_digest');
    return result;
  }
  const { row, scaffolded, keep } = declared;
  const waitingFor = projectTodoStatus(await readTodoStoreForReadiness({ repoRoot, env }), TODO_STATUS_DISPATCH_ONLY).next_ready
    .filter((task) => task.plan_key === planKey && !keep.has(task.task_id))
    .map(({ task_id: id }) => id).sort();
  // declare-without-git: a Store root with no commit cannot be observed, so the row is recorded and not compiled.
  const compile = observable
    ? await independenceCompile({ repoRoot, planKey, inputRef: scaffolded.witness_ref }) : null;
  const result = {
    ...base, owns: row.owns, reads: row.reads, writes: row.writes, witness_ref: scaffolded.witness_ref,
    witness_set_digest: scaffolded.witness_set_digest, compiled: compile !== null, waiting_for: waitingFor,
    compile,
    ...(observable ? {} : {
      observation: 'unavailable',
      next_action: `The Store root has no commit (git HEAD unresolved), so ${taskId}'s row is recorded but not observed or compiled:`
        + ` coverage reads declared_unobserved (not judged safe). ${declaredStartHint(store, member, state)}`,
    }),
    result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

/** What to do when a declaration was not written: the names that failed, with the nearest ones. */
function declarationNextAction(planKey, taskId, declaration) {
  const parts = [];
  for (const { text, reason } of declaration.malformed) parts.push(`${text} (${reason}; write path#function, e.g. src/a.mjs#foo or src/a.mjs#Klass.method)`);
  for (const entry of declaration.unresolved) {
    const near = entry.nearest.length > 0 ? ` nearest: ${entry.nearest.join(', ')}` : '';
    const where = entry.elsewhere.length > 0 ? ` found elsewhere: ${entry.elsewhere.join(', ')}` : '';
    parts.push(`${entry.path}#${entry.symbol} (${entry.reason});${near}${where}`.replace(/;$/u, ''));
  }
  return `${planKey}/${taskId}'s functions were not recorded: ${parts.join('; ')}. Correct the names and run the same declaration again;`
    + ' the task itself is unchanged.';
}

/**
 * One task's witness row from `--owns/--reads/--writes` (paths, or path#function): resolves the functions through the
 * code graph and, when every name resolves, writes the plan's witness set with the row and the task's conflict relations
 * in one `transactTodoRelations` call (ADR 0204 §3, a5). `scaffolded: null` = not written. Never refused for a conflict:
 * `conflicts` lists the tasks this one overlaps, `[]` when none.
 * Resolve and the fresh observation run before the Store lock; if another declaration changed the set meanwhile (a row or
 * path this attempt did not resolve or observe), the call writes nothing and the attempt runs again (three at most).
 */
async function declareTaskRow({ repoRoot, planKey, taskId, flags, observable, strict = false }) {
  const store = await readTodoStore({ repoRoot });
  const member = store.members.find(({ descriptor }) => descriptor.plan_key === planKey);
  if (member === undefined) throw new TodoStoreError('STORE_INCONSISTENT', 'plan_not_active', undefined, { plan_key: planKey });
  const writer = createTodoStoreWriter({ caller: 'todo-relations' });
  const mine = declaredPaths(flags);
  const task = member.plan.tasks.find(({ task_id: id }) => id === taskId);
  const headSha = observable ? currentHeadSha(repoRoot) : null;
  const peek = await readTodoWitnessSet({ repoRoot, planKey }).catch(() => null);
  let alsoResolve = neededAnchors(peek?.plan_key === planKey ? peek.manual_witness : {}, taskId, mine);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const { row, declaration, ranges } = await buildDeclarationRow({
      root: repoRoot, observable, owns: flags.owns, reads: flags.reads, writes: flags.writes, alsoResolve, strict,
      text: { title: task?.title, memo: typeof task?.design_memo === 'string' ? task.design_memo : undefined } });
    if (row === null) return { declaration, scaffolded: null };
    const resolved = new Set([...alsoResolve, ...declaration.resolved].map(({ path: where, symbol }) => `${where}\0${symbol}`));
    const draftFor = (witnessSet, unfinishedTaskIds) => {
      const template = witnessDraftTemplate({ projectId: member.plan.project_id, planKey,
        witnessSet: witnessSet?.plan_key === planKey ? witnessSet : null, taskIds: unfinishedTaskIds });
      const keep = new Set([...Object.keys(witnessSet?.plan_key === planKey ? witnessSet.manual_witness : {}), taskId]);
      const draft = { ...template, tasks: Object.fromEntries(Object.entries(template.tasks)
        .filter(([id]) => keep.has(id)).map(([id, task]) => [id, id === taskId ? row : task])) };
      if (!validateWitnessDraft(draft)) {
        const { valid: _valid, reason, path: at, ...keys } = explainWitnessDraft(draft);
        throw new TodoStoreError('WITNESS_DRAFT_INVALID', reason, undefined, {
          pointer: at, ...keys, next_action: witnessRoute(planKey) });
      }
      return { draft, keep };
    };
    const unfinishedNow = member.tasks.filter(({ status }) => !['done', 'retired'].includes(status)).map(({ task_id: id }) => id);
    const first = draftFor(peek, unfinishedNow);
    const observed = await observeWitnessDraft({ repoRoot, draft: first.draft });
    const known = new Set(observed.paths);
    let outcome = null;
    let stale = null;
    await transactTodoRelations({ ...publication('declare', taskId), repoRoot, planKey, writer, update: ({ witnessSet, openRelations, unfinishedTaskIds }) => {
      const { draft, keep } = draftFor(witnessSet, unfinishedTaskIds);
      const missingPaths = buildWitnessObservationQuerySet(draft).paths.filter((target) => !known.has(target));
      const needed = neededAnchors(witnessSet?.plan_key === planKey ? witnessSet.manual_witness : {}, taskId, mine);
      if (missingPaths.length > 0 || needed.some(({ path: where, symbol }) => !resolved.has(`${where}\0${symbol}`))) {
        stale = needed;
        return {};
      }
      const built = buildWitnessSet({ draft, observationByPath: observed.observationByPath });
      if (built.witnessSet === null) {
        const guidance = selectWitnessScaffoldGuidance(built.reasons);
        throw new TodoStoreError('WITNESS_SCAFFOLD_INCOMPLETE', 'witness_scaffold_incomplete', undefined, {
          reasons: built.reasons, guidance, next_action: guidance.next_action });
      }
      const judged = judgeTask({ taskId, rows: built.witnessSet.manual_witness, ranges: rangeIndex(ranges), openRelations });
      outcome = { witnessSet: built.witnessSet, judged, keep, paths: observed.paths };
      return { witnessSet: built.witnessSet, relations: judged.relations, gone: judged.gone, headSha,
        unresolvedCount: judged.unresolved };
    } });
    if (outcome !== null) {
      const { witnessSet, judged, keep, paths } = outcome;
      declaration.conflicts = judged.relations.map((relation) => relationView(taskId, relation));
      const ref = todoWitnessRef(planKey);
      return { row, declaration, keep, scaffolded: {
        schema: 'lattice.todo_witness_scaffold_result.v1', project_id: member.plan.project_id, plan_key: planKey, witness_ref: ref,
        observed_paths: paths, task_count: Object.keys(witnessSet.manual_witness).length,
        witness_set_digest: witnessSet.witness_set_digest, next_action: independenceCompileCommand(planKey, ref) } };
    }
    alsoResolve = stale;
  }
  throw new TodoStoreError('STORE_WRITE_CONFLICT', 'witness_set_changing', undefined, {
    next_action: `Other declarations on ${planKey} kept changing the witness set; run the same declaration again.` });
}

/**
 * 着地時に使うsurface名。提案が出すhash由来の仮名を、人が読む名前へ置き換える。
 *
 * 名前を付けるのは判断なので製品が発明しない（AGENTS.md「装置の境界」）。与えられた名前は
 * 導出の入力として最初から使う——後から改名すると、生成済みのimport指定子が旧名を指す。
 */
async function readSeamPathNames(repoRoot, inputRef) {
  const value = await readJsonInput(repoRoot, inputRef, {
    validate: (candidate) => candidate !== null && typeof candidate === 'object'
      && !Array.isArray(candidate)
      && candidate.schema === 'lattice.seam_path_names.v1'
      && typeof candidate.names === 'object' && candidate.names !== null
      && !Array.isArray(candidate.names)
      && Object.entries(candidate.names)
        .every(([key, target]) => isTodoIdentifier(key) && isTodoRef(target)),
    invalidCode: 'SEAM_PATH_NAMES_INVALID',
    expected: {
      schema: 'lattice.seam_path_names.v1',
      shape: '{ "schema": "lattice.seam_path_names.v1", "names": { "<task_id>": "<repo相対path>" } }',
      note: '所有面はtask_idごとに、共有面は"shared"というkeyで名前を与える',
    },
  });
  return value.names;
}

/**
 * 記録済みseam提案を隔離worktreeで適用し、五条件で採否を決める（ADR 0137・0138）。
 *
 * 本repositoryは変更しない。採用された変換の着地は別入口が持つ——検証と着地を同じ操作に
 * すると、五条件を満たさない変換が「途中まで着地した」状態を作りうる。
 */
async function seamProposalApply({ repoRoot, planKey, pathNames = {}, land = false }) {
  const store = await readTodoStore({ repoRoot });
  const member = store.members.find(({ descriptor }) => descriptor.plan_key === planKey);
  if (!member) {
    throw new TodoStoreError('STORE_INCONSISTENT', 'plan_not_active', undefined, { plan_key: planKey });
  }
  const artifact = await readTodoSeamProposalArtifact({ repoRoot, store, planKey });
  if (artifact === null) {
    throw new TodoStoreError('SEAM_PROPOSAL_COMPILE_UNAVAILABLE', 'seam_proposal_absent', undefined, {
      plan_key: planKey, next_action: `lattice todo seam-proposal compile --plan ${planKey}`,
    });
  }
  const witnessSet = await readTodoWitnessSet({ repoRoot, planKey });
  if (witnessSet === null) {
    throw new TodoStoreError('SEAM_PROPOSAL_COMPILE_UNAVAILABLE', 'witness_set_absent', undefined, {
      plan_key: planKey, next_action: independenceCompileCommand(planKey),
    });
  }
  const baseArtifact = await readTodoIndependenceArtifact({ repoRoot, store, planKey });
  const { outcome: result, files } = await applySeamProposal({
    repoRoot,
    planKey,
    pathNames,
    sourceProposal: artifact,
    witnessSet,
    // 配布物内の自分自身を指す。repoRoot配下を指すと、Lattice自身のrepositoryでしか動かない
    // ——消費側のprojectに`bin/lattice.mjs`は存在しない。
    latticeBin: fileURLToPath(new URL('../bin/lattice.mjs', import.meta.url)),
    sharedPathFor: (sourcePath) => sourcePath.replace(/(\.[^./]+)$/u, '.seam-shared$1'),
    executors: witnessSet.capacity.executors,
    precedences: todoPlanPrecedences(member.plan),
    compileIndependence: {
      baseArtifact,
      // 変換後のworktreeで、写した宣言と再indexした索引から実compileする。
      // 仮想再compileの再実行では、実ソースで残余0である証拠にならない（ADR 0137 Decision 4）。
      inWorktree: async ({ worktreePath, witnessSet: postWitness }) => compileTodoIndependence({
        witnessSet: postWitness,
        plan: member.plan,
        baseSha: artifact.source_binding.base_sha,
        compiledAt: new Date().toISOString(),
        sensorEvidence: await collectWitnessSensorEvidence({
          cwd: worktreePath, witnessSet: postWitness,
        }),
      }),
    },
  });
  if (!land) return result;
  // 着地は採用された変換だけへ。検証と着地を同じ操作にしないのは、五条件を満たさない変換が
  // 途中まで着地した状態を作らないためである（ADR 0137）。
  if (result.decision !== 'accepted' || files === null) {
    return { ...result, landed: false, landed_paths: [] };
  }
  const landed = [];
  for (const [target, text] of Object.entries(files)) {
    const absolute = path.join(repoRoot, target);
    await mkdir(path.dirname(absolute), { recursive: true });
    await writeFile(absolute, text);
    landed.push(target);
  }
  return { ...result, landed: true, landed_paths: landed.sort() };
}

function summarizeSeamProposalDecision(decision) {
  return {
    component_id: decision.component_id,
    verdict: decision.verdict,
    task_ids: decision.task_ids,
    conflicts: decision.conflicts.map(({
      resource_id: resourceId, kind, target, task_pairs: taskPairs,
    }) => ({
      resource_id: resourceId,
      kind,
      target,
      task_pairs: taskPairs,
    })),
    proposed_surfaces: decision.seam_candidate?.proposed_surfaces ?? [],
    affected_tests: decision.seam_candidate?.affected_tests ?? [],
    limits: decision.seam_candidate?.limits ?? [],
    reasons: decision.reasons,
    unknowns: decision.unknowns,
  };
}

async function seamProposal({ repoRoot, requestedPlanKey }) {
  const store = await readTodoStore({ repoRoot });
  if (requestedPlanKey !== null
    && !store.members.some(({ descriptor }) => descriptor.plan_key === requestedPlanKey)) {
    throw new TodoStoreError('STORE_INCONSISTENT', 'plan_not_active', undefined, {
      plan_key: requestedPlanKey,
    });
  }
  const frontier = computeReadyFrontier(store);
  const readyPlanKeys = [...new Set(frontier.map(({ plan_key: key }) => key))].sort();
  const candidatePlanKeys = readyPlanKeys.length > 0
    ? readyPlanKeys
    : store.members.map(({ descriptor }) => descriptor.plan_key).sort();
  if (requestedPlanKey === null && candidatePlanKeys.length > 1) {
    throw new TodoStoreError('SEAM_PROPOSAL_PLAN_AMBIGUOUS', 'plan_selection_ambiguous', undefined, {
      plan_keys: candidatePlanKeys,
      ready_plan_keys: readyPlanKeys,
      next_action: 'rerun_with_plan_flag',
    });
  }
  const planKey = requestedPlanKey ?? candidatePlanKeys[0] ?? null;
  const member = store.members.find(({ descriptor }) => descriptor.plan_key === planKey);
  const currentBaseSha = currentHeadSha(repoRoot);
  const independenceArtifact = member === undefined
    ? null : await readTodoIndependenceArtifact({ repoRoot, store, planKey });
  const artifact = member === undefined
    ? null : await readTodoSeamProposalArtifact({ repoRoot, store, planKey });

  let coverage = 'verified';
  if (artifact === null) coverage = 'missing';
  else {
    const binding = artifact.source_binding;
    const independenceMatches = independenceArtifact !== null
      && validateTodoIndependence(independenceArtifact)
      && independenceArtifact.schema === binding.independence_schema
      && independenceArtifact.result_digest === binding.independence_result_digest
      && independenceArtifact.witness_set_digest === binding.witness_set_digest
      && independenceArtifact.plan_version === binding.plan_version
      && independenceArtifact.topology_digest === binding.topology_digest
      && independenceArtifact.base_sha === binding.base_sha;
    const planMatches = member !== undefined
      && member.plan.plan_version === binding.plan_version
      && member.plan.topology_digest === binding.topology_digest;
    if (!independenceMatches || !planMatches) coverage = 'superseded';
    else if (binding.base_sha !== currentBaseSha) coverage = 'stale';
  }

  const components = artifact?.decisions.map(summarizeSeamProposalDecision) ?? [];
  const result = {
    schema: SEAM_PROPOSAL_PROJECTION_SCHEMA,
    project_id: store.project_id,
    plan_key: planKey,
    coverage,
    compiled_base_sha: artifact?.source_binding.base_sha ?? null,
    current_base_sha: currentBaseSha,
    plan_version: artifact?.source_binding.plan_version ?? null,
    topology_digest: artifact?.source_binding.topology_digest ?? null,
    independence_result_digest: artifact?.source_binding.independence_result_digest ?? null,
    compiled_at: artifact?.compiled_at ?? null,
    guidance: selectSeamProposalGuidance({
      coverage,
      unknownKinds: components.flatMap(({ unknowns }) => unknowns.map(({ kind }) => kind)),
      planKey,
    }),
    component_count: artifact === null ? null : components.length,
    conflict_resource_count: artifact === null ? null : components
      .reduce((count, component) => count + component.conflicts.length, 0),
    components,
    result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  if (!validateSeamProposalProjection(result)) {
    throw new TodoStoreError('SEAM_PROPOSAL_PROJECTION_INVALID', 'seam_proposal_projection_invalid');
  }
  return result;
}

async function readNarrative(repoRoot, ref) {
  const canonicalRoot = await realpath(repoRoot);
  const source = parseTodoSourceRef(ref);
  const fileRef = source?.path ?? ref;
  const absolute = path.resolve(canonicalRoot, fileRef);
  if (!within(canonicalRoot, absolute)) {
    throw new TodoStoreError('STORE_INCONSISTENT', 'narrative_path_outside_repo', undefined, { ref });
  }
  let stats;
  try { stats = await lstat(absolute); } catch {
    throw new TodoStoreError('STORE_INCONSISTENT', 'narrative_missing', undefined, { ref });
  }
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new TodoStoreError('STORE_INCONSISTENT', 'unsafe_narrative_path', undefined, { ref });
  }
  const resolved = await realpath(absolute);
  if (resolved !== absolute || !within(canonicalRoot, resolved)) {
    throw new TodoStoreError('STORE_INCONSISTENT', 'narrative_path_alias_or_escape', undefined, { ref });
  }
  const fileBytes = await readFile(resolved);
  let bytes = fileBytes;
  if (source !== null) {
    const lines = [];
    let start = 0;
    for (let index = 0; index <= fileBytes.length; index += 1) {
      if (index === fileBytes.length || fileBytes[index] === 0x0a) {
        lines.push(fileBytes.subarray(start, index));
        start = index + 1;
      }
    }
    bytes = lines[source.line - 1];
    if (bytes === undefined) {
      throw new TodoStoreError('STORE_INCONSISTENT', 'narrative_line_missing', undefined, { ref });
    }
  }
  let markdown;
  try { markdown = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch {
    throw new TodoStoreError('STORE_INCONSISTENT', 'narrative_invalid_utf8', undefined, { ref });
  }
  return { markdown, content_digest: createHash('sha256').update(bytes).digest('hex') };
}

async function loadNarratives(store, repoRoot) {
  const content = new Map();
  const bindings = [];
  const narratives = [];
  for (const member of store.members) for (const task of member.plan.tasks) {
    const ref = taskRef(member.plan, task.task_id);
    if (task.narrative_ref === null) {
      bindings.push({ ...ref, narrative_ref: null, content_digest: null });
      narratives.push({ ref, markdown: '', narrative_ref: null, content_digest: null });
      continue;
    }
    let loaded = content.get(task.narrative_ref);
    if (loaded === undefined) {
      loaded = await readNarrative(repoRoot, task.narrative_ref);
      content.set(task.narrative_ref, loaded);
    }
    bindings.push({ ...ref, narrative_ref: task.narrative_ref, content_digest: loaded.content_digest });
    narratives.push({ ref, markdown: loaded.markdown, narrative_ref: task.narrative_ref,
      content_digest: loaded.content_digest });
  }
  return { narratives, bindings };
}

/**
 * 図が描く全planについて独立性を投影する（ADR 0129 Decision 4）。
 *
 * Ganttは複数planを同時に描くので、単一plan前提の`todo independence`の曖昧判定は持ち込まない。
 * plan単位で記録を引き、記録が無いplanは投影を持たないまま通す——描けない事実を
 * 図の側で作り出さない。
 */
/**
 * live配信の更新検知に使うhead digest（ADR 0129 Decision 6）。
 *
 * manifest_digestだけでは、独立性の再compileもHEAD前進も検知できず画面が古いまま残る。
 * 同じ値を描画側と検知側で別々に組み立てると、更新されない状態が静かに再発するため、
 * 一つの関数だけが組む。
 */
export async function ganttLiveHeadDigest({
  repoRoot, store, head = sharedHeadSha(repoRoot), noteSignatures = null, noteEntries = null,
}) {
  const [independence, seamProposals, noteHeads, structures] = await Promise.all([
    independenceForGantt({ repoRoot, store, head }),
    seamProposalsForGantt({ repoRoot, store, head }),
    noteHeadsForGantt({ repoRoot, store, noteSignatures, noteEntries }),
    loadTodoStructurePresentation({ repoRoot, readModel: store }),
  ]);
  return digestTodoArtifact({
    schema: 'lattice.todo_gantt_live_head.v3',
    manifest_digest: store.manifest.manifest_digest,
    independence: independence === null ? null : independence.map((entry) => ({
      plan_key: entry.plan_key,
      coverage: entry.coverage,
      frontier_digest: digestTodoArtifact(entry.frontier),
    })),
    seam_proposals: seamProposals.map((entry) => ({
      plan_key: entry.plan_key,
      coverage: entry.coverage,
      projection_digest: digestTodoArtifact(entry),
    })),
    note_heads: noteHeads,
    structure_projection_digest: structures.projection_digest,
  });
}

/**
 * `noteSignatures`/`noteEntries` (F6): a plan whose note files kept the signature taken before this
 * read reuses its last binding instead of re-verifying the whole chain.
 */
async function noteHeadsForGantt({ repoRoot, store, noteSignatures = null, noteEntries = null }) {
  const bindings = [];
  for (const member of store.members) {
    const planKey = member.plan.plan_key;
    const signature = noteSignatures?.get(planKey);
    const kept = signature === undefined ? undefined : noteEntries?.get(planKey);
    if (kept !== undefined && kept.signature === signature) {
      bindings.push(kept.binding);
      continue;
    }
    let binding;
    try {
      const chain = await readTodoNoteEvents({ repoRoot, planKey });
      binding = { plan_key: planKey, note_head_digest: chain.head_digest, error: null };
    } catch (error) {
      if (typeof error?.code !== 'string' || !error.code.startsWith('NOTE_')) throw error;
      binding = { plan_key: planKey, note_head_digest: null, error: error.code };
    }
    if (signature !== undefined) noteEntries?.set(planKey, { signature, binding });
    bindings.push(binding);
  }
  return bindings;
}

async function notesForGantt({ repoRoot, store }) {
  const contexts = [];
  const warnings = [];
  const headBindings = [];
  for (const member of store.members) {
    try {
      const projected = await readTodoNoteContextsForPlan({
        repoRoot, store, planKey: member.plan.plan_key,
      });
      contexts.push(...projected.contexts);
      headBindings.push({
        plan_key: member.plan.plan_key, note_head_digest: projected.note_head_digest,
      });
    } catch (error) {
      if (typeof error?.code !== 'string' || !error.code.startsWith('NOTE_')) throw error;
      warnings.push({ plan_key: member.plan.plan_key, code: error.code, message: error.message });
      headBindings.push({ plan_key: member.plan.plan_key, note_head_digest: null });
    }
  }
  return { contexts, warnings, headBindings };
}

/** One `git rev-parse HEAD` per overlay computation, shared by every plan and overlay that needs it. */
function sharedHeadSha(repoRoot) {
  let pending = null;
  return () => (pending ??= currentHeadShaAsync(repoRoot));
}

async function independenceForGantt({ repoRoot, store, head = sharedHeadSha(repoRoot) }) {
  const frontier = computeReadyFrontier(store);
  const status = projectTodoStatus(store, TODO_STATUS_DISPATCH_ONLY);
  let currentBaseSha = null;
  const projections = [];
  for (const member of store.members) {
    const planKey = member.plan.plan_key;
    let artifact = null;
    let unreadableReason = null;
    try {
      artifact = await readTodoIndependenceArtifact({ repoRoot, store, planKey });
    } catch (error) {
      if (!(error instanceof TodoStoreError)) throw error;
      unreadableReason = `${error.code}:${error.detail?.reason ?? error.message}`;
    }
    if (unreadableReason !== null) {
      if (currentBaseSha === null) currentBaseSha = await head();
      const projected = projectIndependenceFrontier({
        artifact: null,
        readyTaskIds: frontier.filter((task) => task.plan_key === planKey)
          .map(({ task_id: taskId }) => taskId),
        activeTaskIds: status.active_set.filter((task) => task.plan_key === planKey)
          .map(({ task_id: taskId }) => taskId),
        plan: member.plan,
        currentBaseSha,
        changedPaths: null,
      });
      projections.push({
        project_id: member.plan.project_id,
        plan_key: planKey,
        coverage: 'unreadable',
        unreadable_reason: unreadableReason,
        frontier: projected.frontier,
      });
      continue;
    }
    if (artifact === null) continue;
    // 記録があるplanが1つでもあれば鮮度の判定にHEADが要る。
    if (currentBaseSha === null) currentBaseSha = await head();
    const changedPaths = artifact.base_sha !== null && artifact.base_sha !== currentBaseSha
      ? await changedPathsSinceAsync(repoRoot, artifact.base_sha) : null;
    const projected = projectIndependenceFrontier({
      artifact,
      readyTaskIds: frontier.filter((task) => task.plan_key === planKey)
        .map(({ task_id: taskId }) => taskId),
      activeTaskIds: status.active_set.filter((task) => task.plan_key === planKey)
        .map(({ task_id: taskId }) => taskId),
      plan: member.plan,
      currentBaseSha,
      changedPaths,
    });
    projections.push({
      project_id: member.plan.project_id,
      plan_key: planKey,
      coverage: projected.coverage,
      unreadable_reason: null,
      frontier: projected.frontier,
    });
  }
  return projections.length === 0 ? null : projections;
}

/**
 * 図が描く全planのseam提案記録を読む。生成は行わず、記録が無いplanもmissing guidanceを
 * 持つ投影として残すので、「提案対象なし」と「まだ生成していない」を混同しない。
 */
async function seamProposalsForGantt({ repoRoot, store, head = sharedHeadSha(repoRoot) }) {
  let currentBaseSha = null;
  const projections = [];
  for (const member of store.members) {
    const planKey = member.plan.plan_key;
    let artifact = null;
    try {
      artifact = await readTodoSeamProposalArtifact({ repoRoot, store, planKey });
    } catch (error) {
      if (!(error instanceof TodoStoreError)) throw error;
      projections.push({
        project_id: member.plan.project_id,
        plan_key: planKey,
        coverage: 'superseded',
        unreadable_reason: `${error.code}:${error.detail?.reason ?? error.message}`,
        guidance: selectSeamProposalGuidance({ coverage: 'superseded', planKey }),
        component_count: null,
        conflict_resource_count: null,
        components: [],
      });
      continue;
    }
    if (artifact === null) {
      projections.push({
        project_id: member.plan.project_id,
        plan_key: planKey,
        coverage: 'missing',
        unreadable_reason: null,
        guidance: selectSeamProposalGuidance({ coverage: 'missing', planKey }),
        component_count: null,
        conflict_resource_count: null,
        components: [],
      });
      continue;
    }

    if (currentBaseSha === null) currentBaseSha = await head();
    let independenceArtifact = null;
    let unreadableReason = null;
    try {
      independenceArtifact = await readTodoIndependenceArtifact({ repoRoot, store, planKey });
    } catch (error) {
      if (!(error instanceof TodoStoreError)) throw error;
      unreadableReason = `${error.code}:${error.detail?.reason ?? error.message}`;
    }
    const binding = artifact.source_binding;
    const independenceMatches = independenceArtifact !== null
      && validateTodoIndependence(independenceArtifact)
      && independenceArtifact.schema === binding.independence_schema
      && independenceArtifact.result_digest === binding.independence_result_digest
      && independenceArtifact.witness_set_digest === binding.witness_set_digest
      && independenceArtifact.plan_version === binding.plan_version
      && independenceArtifact.topology_digest === binding.topology_digest
      && independenceArtifact.base_sha === binding.base_sha;
    const planMatches = member.plan.plan_version === binding.plan_version
      && member.plan.topology_digest === binding.topology_digest;
    const coverage = !independenceMatches || !planMatches ? 'superseded'
      : binding.base_sha !== currentBaseSha ? 'stale' : 'verified';
    const components = artifact.decisions.map(summarizeSeamProposalDecision);
    projections.push({
      project_id: member.plan.project_id,
      plan_key: planKey,
      coverage,
      unreadable_reason: unreadableReason,
      guidance: selectSeamProposalGuidance({ coverage, planKey }),
      component_count: components.length,
      conflict_resource_count: components
        .reduce((count, component) => count + component.conflicts.length, 0),
      components,
    });
  }
  return projections;
}

export async function renderTodoGanttForProject({
  repoRoot, stable = false, displayName = null, env = process.env, readModel = null,
  scope = DEFAULT_GANTT_SCOPE, degraded = false,
}) {
  // Loaded here, not at the top: only gantt rendering needs the HTML/markdown modules (perf F17).
  const { renderTodoGanttHtml, TODO_GANTT_RENDERER_VERSION } = await import('./todo-gantt-html.mjs');
  const { verifyNarrativeAnchors } = await import('./todo-narrative-anchor.mjs');
  const store = await withTodoExternalTasks(readModel
    ?? (stable ? await readTodoStoreStable({ repoRoot }) : await readTodoStore({ repoRoot })), env);
  const identity = displayName === null
    ? await resolveProjectIdentity({ repoRoot, projectId: store.project_id, env })
    : { displayName };
  // degraded (display of an unverified/last_verified store): every current-file overlay is
  // omitted, since computing one can reach strict Store validation.
  // u03 D-gantt: an invalid presentation file only costs the lane names; the page uses the
  // defaults and says so. (Authoring input is not validated here, so nothing is stored.)
  const notices = [];
  let presentation = null;
  if (!degraded) {
    try {
      presentation = await loadTodoGanttPresentation({ repoRoot, readModel: store });
    } catch (error) {
      if (!(error instanceof TodoStoreError) || error.code !== 'PRESENTATION_INVALID') throw error;
      presentation = projectTodoGanttPresentation(store, null);
      notices.push({
        code: 'PRESENTATION_INVALID',
        message: '表示設定が不正なため、既定の表示で描いています',
        detail: { reason: error.message },
      });
    }
  }
  const head = sharedHeadSha(repoRoot);
  const [independence, seamProposals, notes, structures] = degraded
    ? [null, null, { contexts: null, warnings: [], headBindings: [] }, null]
    : await Promise.all([
      independenceForGantt({ repoRoot, store, head }),
      seamProposalsForGantt({ repoRoot, store, head }),
      notesForGantt({ repoRoot, store }),
      loadTodoStructurePresentation({ repoRoot, readModel: store }),
    ]);
  const layout = layoutTodoGantt(store, { scope, independence, seamProposals });
  // When the diagram hides history, the page also carries the full diagram so
  // the reader can bring it back in place. Nothing is hidden under `all`.
  const expandedLayout = layout.scope.folded_task_count === 0
    ? null : layoutTodoGantt(store, {
      scope: 'all', independence, seamProposals,
    });
  const narrative = degraded ? { narratives: [], bindings: [] }
    : await loadNarratives(store, repoRoot);
  const anchorOutcomes = degraded ? [] : verifyNarrativeAnchors({
    readModel: store,
    narratives: narrative.narratives,
  });
  const outcomesByRef = new Map(anchorOutcomes.map((entry) => [
    JSON.stringify([entry.ref.project_id, entry.ref.plan_key, entry.ref.task_id]), entry,
  ]));
  const narrativeBindings = narrative.bindings.map((entry) => {
    const key = JSON.stringify([entry.project_id, entry.plan_key, entry.task_id]);
    const anchor = outcomesByRef.get(key);
    return { ...entry, anchored: anchor.anchored, reason: anchor.reason };
  });
  const memberBindings = store.members.map((member) => ({
    plan_key: member.descriptor.plan_key,
    topology_digest: member.plan.topology_digest,
    journal_head_digest: member.journal.events.at(-1)?.event_digest ?? null,
  }));
  // One 接続 area per task: 他条件に接続 and 優先接続 from the single `connections` list. One readiness build for
  // every task (F1: the per-task listTodoConnections rebuilt it for each task); same entries, same order.
  const connections = listAllTodoConnections(store);
  const metadata = {
    manifest_digest: store.manifest.manifest_digest,
    member_bindings: memberBindings,
    narrative_bindings_digest: digestTodoArtifact(narrativeBindings),
    presentation_digest: presentation?.presentation_digest ?? null,
    layout_digest: digestTodoArtifact(layout),
    note_bindings_digest: digestTodoArtifact(notes.headBindings),
    connections_digest: digestTodoArtifact(connections),
    structure_projection_digest: structures?.projection_digest ?? null,
    renderer_version: TODO_GANTT_RENDERER_VERSION,
    project_display_name: identity.displayName,
    folded_task_count: layout.scope.folded_task_count,
  };
  const rendered = renderTodoGanttHtml({
    readModel: store,
    layout,
    expandedLayout,
    narratives: narrative.narratives,
    anchorOutcomes,
    presentation,
    metadata,
    noteContexts: notes.contexts,
    noteWarnings: notes.warnings,
    structurePresentation: structures,
    notices,
    connections,
  });
  return { store, metadata, memberBindings, rendered };
}

/**
 * The two serving paths (public daemon, local live gantt) render the Store's typed
 * display result: a read-only view refuses nothing, so an inconsistent store is shown
 * as a banner state, never a 500. One-shot CLI renders keep their strict reads.
 */
export function createTodoGanttDisplayServing({
  repoRoot, projectId, scope = DEFAULT_GANTT_SCOPE, env = process.env, reader = null, ...readers
}) {
  reader ??= createTodoGanttDisplayReader({ repoRoot, ...readers });
  const overlayHead = createGanttOverlayHead(repoRoot);
  return {
    render: async ({ displayName }) => {
      const result = await reader.read();
      const { html, banner_html: bannerHtml = null } = await renderGanttDisplayResult({
        repoRoot, result, displayName, scope, env,
      });
      return { html, banner_html: bannerHtml, head_digest: await ganttDisplayHead({ result, overlayHead }),
        // 配信のたびに読む。外部ペインを差した／外した側にdaemon再起動を要求しない。
        external_pane: result.state === 'unavailable' ? null
          : await readProjectExternalPane({ repoRoot, projectId }) };
    },
    readHead: async () => ganttDisplayHead({ result: await reader.read(), overlayHead }),
  };
}

async function ganttDisplayHead({ result, overlayHead }) {
  return displayHeadDigest(result, result.state === 'verified' ? await overlayHead(result.store) : null);
}

/**
 * F6 (performance audit 2026-12-05): the overlay head of one serving (one repoRoot), rebuilt only when
 * its inputs move. The 500 ms poll used to re-verify every note chain, recompute the frontier and run git
 * each time. The key is the Store read model (the display reader hands back the same object while the
 * Store source token is unchanged; note appends and overlay artifacts do not move that token) plus
 * `ganttOverlayFingerprint`: the file identity of every other overlay input and HEAD read from `.git`.
 * The digest itself is still built only by `ganttLiveHeadDigest` (ADR 0129 Decision 6). A full
 * recomputation runs at least every GANTT_DISPLAY_REVALIDATE_MS, like the display reader's.
 */
function createGanttOverlayHead(repoRoot, now = Date.now) {
  let kept = null;
  let gitDirs = null;
  const noteEntries = new Map(); // plan_key -> {signature, binding}
  return async (store) => {
    const startedAt = now();
    const full = kept === null || startedAt - kept.verifiedAt >= GANTT_DISPLAY_REVALIDATE_MS;
    if (full) {
      gitDirs = null;
      noteEntries.clear();
    }
    gitDirs ??= resolveGitDirs(repoRoot);
    // Taken before the computation: a change made while it runs gives the next poll a new key.
    const fingerprint = await ganttOverlayFingerprint({ repoRoot, store, gitDirs: await gitDirs });
    if (!full && kept.store === store && kept.key === fingerprint.key) return kept.digest;
    const digest = await ganttLiveHeadDigest({
      repoRoot, store, noteSignatures: fingerprint.notes, noteEntries,
    });
    kept = { store, key: fingerprint.key, digest, verifiedAt: full ? startedAt : kept.verifiedAt };
    return digest;
  };
}

/** Absolute git dir and common dir of repoRoot (worktrees keep HEAD in the first, refs in the second). */
async function resolveGitDirs(repoRoot) {
  try {
    const [gitDir, commonDir] = (await gitOutput(['rev-parse', '--absolute-git-dir', '--git-common-dir'], repoRoot))
      .split('\n').map((line) => line.trim());
    return { gitDir, commonDir: path.resolve(repoRoot, commonDir) };
  } catch { return null; }
}

/** ino/size/mtime/ctime of a file, or of every file under a directory; a missing path is its own value. */
async function treeSignature(target) {
  let info;
  try { info = await lstat(target); } catch (error) { return `${target}:${error?.code ?? 'unreadable'}`; }
  if (!info.isDirectory()) return `${target}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
  const names = (await readdir(target).catch(() => [])).sort();
  return [`${target}:dir`, ...await Promise.all(names.map((name) => treeSignature(path.join(target, name))))].join('\n');
}

/**
 * Everything the overlay head reads besides the Store read model (enumerated from
 * independenceForGantt, seamProposalsForGantt, noteHeadsForGantt and loadTodoStructurePresentation):
 * per plan its note directory (task chain active + sealed segments), its structure source, and for every
 * plan version directory `independence.json`, `seam-proposal.json` and `structure/` (binding,
 * compile, finalization, realizations; a superseded source reads an older version's); plus HEAD
 * (symbolic or detached), the ref it names and `packed-refs`. Writers publish by rename or append, so
 * a change always moves ino, size or mtime.
 */
async function ganttOverlayFingerprint({ repoRoot, store, gitDirs }) {
  const parts = [];
  if (gitDirs === null) parts.push('git:unresolved');
  else {
    const head = await readFile(path.join(gitDirs.gitDir, 'HEAD'), 'utf8').catch((error) => `unreadable:${error?.code}`);
    const ref = /^ref: (\S+)/u.exec(head)?.[1] ?? null;
    parts.push(`git:${head.trim()}`,
      ref === null ? 'ref:none' : await treeSignature(path.join(gitDirs.commonDir, ref)),
      await treeSignature(path.join(gitDirs.commonDir, 'packed-refs')));
  }
  const notes = new Map();
  for (const member of store.members) {
    const planKey = member.plan.plan_key;
    const sourceRef = path.resolve(repoRoot, todoStructureSourceRef(planKey));
    const todoRoot = path.dirname(path.dirname(sourceRef)); // .lattice/todo
    // The note store keeps each plan's chains under notes/<plan_key> (todo-note-store.mjs NOTE_ROOT_REF).
    const noteSignature = await treeSignature(path.join(todoRoot, 'notes', planKey));
    notes.set(planKey, noteSignature);
    parts.push(`plan:${planKey}`, noteSignature, await treeSignature(sourceRef));
    const plansDir = path.join(todoRoot, 'plans', planKey);
    for (const version of (await readdir(plansDir).catch(() => [])).sort()) {
      for (const name of ['independence.json', 'seam-proposal.json', 'structure']) {
        parts.push(await treeSignature(path.join(plansDir, version, name)));
      }
    }
  }
  return { key: parts.join('\n'), notes };
}

async function renderGanttDisplayResult({ repoRoot, result, displayName, scope, env }) {
  const render = async (store, state, dropped, inconsistency = result.inconsistency) => {
    const { rendered } = await renderTodoGanttForProject({
      repoRoot, stable: true, displayName, scope, env, readModel: store, degraded: true,
    });
    return { html: rendered.html, banner_html: degradedBannerHtml({
      state, verifiedAt: result.verified_at, inconsistency, dropped }) };
  };
  const storeDropped = Array.isArray(result.dropped_members) ? result.dropped_members : [];
  switch (result.state) {
    case 'verified': {
      try {
        const { rendered } = await renderTodoGanttForProject({
          repoRoot, stable: true, displayName, scope, env, readModel: result.store,
        });
        return { html: rendered.html };
      } catch (error) {
        // The Store read verified, but a body the page draws (a narrative_ref file or line) is gone:
        // a typed fault is a banner state like the Store's own, never a raw 500.
        if (!(error instanceof TodoStoreError)) throw error;
        return render(result.store, 'unverified', storeDropped, { code: error.code, detail: { reason: error.detail?.reason } });
      }
    }
    case 'unverified': {
      const { store, dropped } = projectUnverifiedStore(result.store);
      const all = [...storeDropped, ...dropped];
      if (store.members.length === 0) {
        return { html: emptyStateHtml({ inconsistency: result.inconsistency, dropped: all }) };
      }
      return render(store, 'unverified', all);
    }
    case 'last_verified': return render(result.store, 'last_verified', storeDropped);
    case 'unavailable':
      return { html: emptyStateHtml({ inconsistency: result.inconsistency, dropped: storeDropped }) };
    default:
      throw new TypeError(`unknown Store display state: ${result.state}`);
  }
}

/**
 * Start the local live gantt from the display read, so an inconsistent store does not stop it
 * from starting (the same stop the typed states remove from the page itself).
 */
export async function startTodoGanttDisplayLive({
  repoRoot, port = 0, env = process.env, scope = DEFAULT_GANTT_SCOPE, onShutdown = null, ...readers
}) {
  const { startTodoGanttLiveServer } = await import('./todo-gantt-live.mjs');
  const reader = createTodoGanttDisplayReader({ repoRoot, ...readers });
  const { projectId: carried, planKeys } = displayResultBinding(await reader.read());
  const projectId = carried ?? await readRegisteredProjectId({ repoRoot }) ?? unregisteredProjectId(repoRoot);
  let identity = { displayName: projectId };
  try { identity = await resolveProjectIdentity({ repoRoot, projectId, env }); } catch (error) {
    if (carried !== null) throw error; // a readable store keeps the strict identity contract
  }
  const live = await startTodoGanttLiveServer({
    projectId, displayName: identity.displayName, port, onShutdown,
    ...createTodoGanttDisplayServing({ repoRoot, projectId, scope, env, reader }),
  });
  return { live, planKeys };
}

async function serveGantt({ repoRoot, port, stdout, env, scope = DEFAULT_GANTT_SCOPE }) {
  let stop;
  const stopped = new Promise((resolve) => { stop = resolve; });
  const { live, planKeys } = await startTodoGanttDisplayLive({
    repoRoot, port, env, scope, onShutdown: process.platform === 'win32' ? stop : null,
  });
  const result = { schema: 'lattice.todo_gantt_live_result.v3', project_id: live.projectId,
    resource_scope: 'project', selection_scope: scope,
    included_plan_keys: planKeys,
    media_type: 'text/html; charset=utf-8', dynamic: true,
    host: live.host, port: live.port, project_path: live.projectPath,
    url: live.url, events_url: live.eventsUrl };
  stdout.write(`${JSON.stringify(result)}\n`);
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
  await stopped;
  await live.close();
  return null;
}

/**
 * Whether this command should mark the repo as an actively-worked project.
 *
 * Being "active" is not a local convenience: the bridge heartbeat sends every
 * active project to the hub, and the hub routes the published dashboard from
 * that set. So a command that flips this flag is claiming, on the operator's
 * behalf, that this terminal serves this project — for the next two hours.
 *
 * A read must never make that claim. Running `lattice todo status` inside a
 * clone to look at it once used to register the project here, contest it with
 * whichever terminal actually serves it, and (before partial acceptance landed)
 * take that terminal's whole project set down with it. The diagnosing operator
 * extended the very outage they were investigating (2026-08-10).
 *
 * The rule is an allowlist of store writes, not a denylist of known-bad reads.
 * The denylist it replaces had grown one incident at a time — `verify` was
 * added to it the day before, after `todo verify` turned out to be unreachable
 * for exactly the store inconsistency it exists to diagnose — and every read
 * added later would have defaulted back to claiming ownership.
 *
 * `dashboard` commands are excluded: they own the registry themselves, and
 * pre-registering the current repo ahead of `dashboard remove` would re-add
 * what the operator is asking to drop.
 */
function writesTodoStore(argv) {
  const [command, second, third] = argv;
  if (argv.includes('--schema')) return false;
  switch (command) {
    case 'note': return second !== 'list';
    case 'migrate': return !argv.includes('--dry-run');
    case 'snapshot': return argv.includes('--rebuild');
    case 'independence': return second === 'compile' || second === 'mode'
      || (second === 'witness' && ['migrate', 'scaffold', 'declare'].includes(third) && !argv.includes('--template'));
    case 'structure': return ['compile', 'realize', 'finalize'].includes(second)
      || (second === 'input' && !argv.includes('--dry-run'));
    case 'seam-proposal': return ['compile', 'apply', 'land'].includes(second);
    case 'dependency': return ['connect', 'disconnect'].includes(second);
    case 'predecessor': return ['add', 'remove'].includes(second);
    case 'connect': return second === 'condition' && ['add', 'remove', 'resolve'].includes(argv[2]);
    case 'phase': return second !== 'status';
    case 'start': case 'retract': case 'block': case 'unblock': case 'retire': case 'done':
    case 'reopen': case 'update': case 'split': case 'revise': case 'revise-phase': case 'revise-set': case 'add':
    case 'function-split':
      return true;
    default: return false;
  }
}

/**
 * a5: `todo done` / `todo retire` do not take the relations lock, so a finished task can leave an open relation. One empty
 * transaction closes it, and only when the plan has relations at all (one small read otherwise). Never fails the command:
 * the next write of the plan closes it the same way.
 */
async function settleRelations({ repoRoot, planKey }) {
  try {
    if (((await readTodoRelationSummary({ repoRoot, planKey }))?.relation_count ?? 0) === 0) return;
    await transactTodoRelations({ repoRoot, planKey, writer: createTodoStoreWriter({ caller: 'todo-relations' }), update: () => ({}) });
  } catch { /* shortcut: relations left open until the plan's next write; no relation is ever worth failing a done */ }
}

/** g4: the todo commands that write a new plan version (the plan revise command carries on its own in bin/lattice.mjs). */
function revisesPlan(argv) {
  return ['add', 'update', 'revise', 'revise-phase', 'revise-set', 'split', 'dependency', 'predecessor'].includes(argv[0])
    && !(argv[0] === 'dependency' && !['connect', 'disconnect'].includes(argv[1]))
    && !(argv[0] === 'predecessor' && !['add', 'remove'].includes(argv[1]));
}

/** notice-impl: the writes that can make a task startable carry `notices` ([startable notices](dfd-done-notice.md)). */
function releasesTasks(argv) {
  const [command, second] = argv;
  return ['done', 'retire', 'unblock'].includes(command)
    || (command === 'phase' && ['accept', 'close-unaudited'].includes(second))
    || (command === 'dependency' && second === 'disconnect')
    || (command === 'predecessor' && second === 'remove')
    || (command === 'connect' && second === 'condition' && ['remove', 'resolve'].includes(argv[2]));
}

/** i2: every write that changes a plan or a task returns the notices it opened (startable and audit findings). */
function changesChart(argv) {
  const [command, second] = argv;
  return releasesTasks(argv) || revisesPlan(argv)
    || ['start', 'retract', 'reopen', 'block', 'split', 'function-split'].includes(command)
    || (command === 'phase' && ['review', 'reject', 'reopen', 'accept', 'close-unaudited', 'baseline'].includes(second));
}

/** `declared(planKey, taskId)`: whether an enforced plan's witness set records the task's row (unreadable = none). */
async function declaredWitnessRows(repoRoot, store) {
  const rows = new Map();
  for (const member of store.members) {
    if (member.coordination?.mode !== 'enforced') continue;
    const recorded = await readTodoWitnessSet({ repoRoot, planKey: member.plan.plan_key }).catch(() => null);
    rows.set(member.plan.plan_key, new Set(Object.keys(recorded?.manual_witness ?? {})));
  }
  return (planKey, taskId) => rows.get(planKey)?.has(taskId) === true;
}

/** The Store, or null where none exists yet (the BellTeam reads walk every chart directory). */
async function readTodoStoreOrNull(repoRoot) {
  try { return await readTodoStore({ repoRoot }); }
  catch (error) {
    if (error?.code !== 'STORE_UNINITIALIZED') throw error;
    return null;
  }
}

/** `todo blockers` (blockers-list, dfd-blockers.md): every blocked task with its full reason and unblock command. */
async function blockerList({ repoRoot }) {
  const store = await readTodoStoreOrNull(repoRoot);
  // blockers-carry: a task blocked before a revision has its block event in an earlier version's journal.
  const blockEvents = new Map();
  for (const member of store?.members ?? []) {
    const taskIds = member.tasks.filter((state) => state.status === 'blocked' && !member.journal.events
      .some((event) => event.kind === 'block' && event.task_id === state.task_id)).map(({ task_id: id }) => id);
    if (taskIds.length === 0) continue;
    for (const [taskId, event] of await readTodoCarriedBlocks({ repoRoot, member, taskIds })) {
      if (event !== null) blockEvents.set(todoBlockerKey(member.plan.plan_key, taskId), event);
    }
  }
  const result = {
    schema: 'lattice.todo_blockers_result.v1', project_id: store?.project_id ?? null,
    blockers: store === null ? [] : projectTodoBlockers(store, { blockEvents }),
    result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

/** n2: the waiters of every task of `store` as result fields; a failed scan is named, never "no waiters". */
async function waitersFields(store, env, options = {}) {
  // A single chart (no charts root) has no other chart to wait from: results keep their shape, `todo waiters` answers empty.
  if (options.always !== true && !(typeof env?.[TODO_CHARTS_ROOT_ENV] === 'string' && env[TODO_CHARTS_ROOT_ENV] !== '')) return {};
  try {
    const { waiters, unread } = await listTodoConnectionWaiters(store, env);
    return { waiters: waitersByTask(waiters, options), waiters_unread: unread };
  } catch (error) {
    return { waiters: null, waiters_unavailable: error?.detail?.reason ?? error?.message ?? 'waiters_unreadable' };
  }
}

/** `todo waiters [--plan <key>] [--task <id>] [--open]`: who waits on tasks of this chart through 接続, from other charts. */
async function todoWaiters({ repoRoot, env, planKey = null, taskId = null, open = false }) {
  const store = await readTodoStoreOrNull(repoRoot);
  const fields = store === null ? { waiters: [], waiters_unread: [] }
    : await waitersFields(store, env, { open, planKey, taskId, always: true });
  const result = { schema: 'lattice.todo_waiters_result.v1', project_id: store?.project_id ?? null,
    tasks: fields.waiters ?? [], unread: fields.waiters_unread ?? [],
    ...(fields.waiters === null ? { waiters_unavailable: fields.waiters_unavailable } : {}), result_digest: '' };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

/** n2: a done, retire or reopen names who waits on that task (all states), so its writer sees whom the change re-judged. */
async function withWaiters(repoRoot, result, env) {
  if (result === null || typeof result !== 'object' || typeof result.result_digest !== 'string'
    || typeof result.plan_key !== 'string' || typeof result.task_id !== 'string') return result;
  const store = await readTodoStoreOrNull(repoRoot);
  const fields = store === null ? { waiters: null, waiters_unavailable: 'store_missing' }
    : await waitersFields(store, env, { planKey: result.plan_key, taskId: result.task_id });
  if (!('waiters' in fields)) return result;
  const carried = { ...result, ...fields, waiters: fields.waiters === null ? null : (fields.waiters[0]?.waiters ?? []),
    result_digest: '' };
  carried.result_digest = todoSelfDigest(carried, 'result_digest');
  return carried;
}

/** Open notices with their waiters (wait-design); an unreadable wait file is named, its waits read as none. */
async function openNoticeView(repoRoot, env) {
  const store = await readTodoStoreForReadiness({ repoRoot, env });
  const declared = await declaredWitnessRows(repoRoot, store);
  const stored = await readAllTodoNoticeWaits({ repoRoot });
  // Readers return raw records: waits that ended since the file's last write are dropped here.
  const waits = stored.waits.flatMap((record) => record.waits.map((wait) => ({ plan_key: record.plan_key, ...wait })))
    .filter((wait) => waitInEffect(store, wait));
  // The audit findings of the open trees ride the same contract (dfd-finding-handoff); advisory, so a failure costs only them.
  const audit = await projectAuditNotices({ repoRoot, store }).catch(() => []);
  const notices = [...projectTodoNotices(store, { declared, waits }), ...audit, ...projectConnectionNotices(store)];
  return { store, notices, waitUnreadable: stored.unreadable };
}

/** lane -> notice_id -> [{waiting_digest, recipients}] from ack set records. */
function ackIndex(records) {
  const index = new Map();
  for (const record of records) {
    const byId = new Map();
    for (const ack of record.acks) byId.set(ack.notice_id, [...(byId.get(ack.notice_id) ?? []), ack]);
    index.set(record.lane, byId);
  }
  return index;
}

/** Flora's amendment: who earlier acks of this notice_id covered, so a re-opened notice goes only to the rest. */
function withAckState(notice, index) {
  const acks = index.get(notice.lane)?.get(notice.notice_id) ?? [];
  return {
    ...notice,
    acked_recipients: [...new Set(acks.flatMap(({ recipients }) => recipients))].sort(),
    acked: acks.some(({ waiting_digest: digest }) => digest === notice.waiting_digest),
  };
}

const noticeRecipients = (notice) => [...new Set([notice.lane, ...notice.waiting.map(({ agent }) => agent)])].sort();

/**
 * a1 (dfd-connect.md "Push on change"): the end of every 接続 to a task this write finished, retired, removed, changed or reopened is
 * written into the waiting charts (Store applyTodoConnectionChanges), and each waiting lane gets a notice (the ended 接続, and the
 * startable notice if the waiting task became startable). A failed chart is reported in `results`; nothing here fails the write.
 */
async function pushToWaiters({ repoRoot, env, before, after }) {
  const none = { results: [], notices: [] };
  try {
    const changes = connectionChanges(targetStates(before), targetStates(after));
    if (changes.length === 0 || !(typeof env?.[TODO_CHARTS_ROOT_ENV] === 'string' && env[TODO_CHARTS_ROOT_ENV] !== '')) return none;
    const { waiters } = await listTodoConnectionWaiters(after, env);
    if (waiters.size === 0) return none;
    const actor = resolveTodoActor(env);
    const { results } = await pushConnectionChanges({ projectId: after.project_id, changes, waiters, env, actor,
      now: new Date().toISOString(), apply: applyTodoConnectionChanges });
    const told = new Set(results.filter(({ status }) => status === 'applied').map((entry) => `${entry.project_id}\0${entry.plan_key}\0${entry.task_id}`));
    const notices = [];
    for (const chart of [...new Set([...told].map((id) => id.split('\0')[0]))].sort()) {
      const view = await openNoticeView(path.join(path.resolve(env[TODO_CHARTS_ROOT_ENV]), chart), env).catch(() => null);
      for (const notice of view?.notices ?? []) {
        const ours = told.has(`${chart}\0${notice.plan_key}\0${notice.task_id}`);
        if (!ours) continue;
        const fresh = ['connection_settled', 'connection_removed'].includes(notice.kind)
          ? changes.some(({ plan_key: plan, task_id: task }) => notice.target.project_id === after.project_id && notice.target.plan_key === plan && notice.target.task_id === task)
          : (notice.kind ?? 'startable') === 'startable';
        if (fresh) notices.push({ ...notice, project_id: chart });
      }
    }
    return { results, notices };
  } catch (error) {
    return { results: [{ status: 'failed', reason: error?.detail?.reason ?? error?.message ?? 'push_unavailable' }], notices: [] };
  }
}

/** A committed write is never undone for its notices: an unreadable projection says so and `notice list` recovers. */
async function withNotices(repoRoot, result, before, env) {
  if (result === null || typeof result !== 'object' || typeof result.result_digest !== 'string') return result;
  let extra;
  try {
    if (before === null) throw new Error('notices_before_unreadable');
    const after = await openNoticeView(repoRoot, env);
    const released = newTodoNotices(before.notices, after.notices);
    // a1: what this write changed in a task other charts wait on is written into those charts and their lanes are told.
    const pushed = before.store === null ? { results: [], notices: [] } : await pushToWaiters({ repoRoot, env, before: before.store, after: after.store });
    // An unreadable ack set only means nobody counts as covered yet: delivery repeats, nothing is lost.
    const index = ackIndex(released.length === 0 ? []
      : await readAllTodoNoticeAcks({ repoRoot }).then(({ acks }) => acks, () => []));
    extra = { notices: [...released.map((notice) => {
      const { acked: _acked, ...rest } = withAckState(notice, index);
      return rest;
    }), ...pushed.notices],
    ...(pushed.results.length === 0 ? {} : { connections: pushed.results }) };
    // Wait graph: non-fatal, outside the chart lock; refreshes this chart's slice and the charts the push touched.
    const graph = await updateWaitGraphAfterCommit({ repoRoot, env, touchedProjectIds: pushed.results.map((entry) => entry.project_id).filter((id) => typeof id === 'string') });
    if (graph.wait_alerts !== null) extra.wait_alerts = graph.wait_alerts;
    if (graph.warning !== null) extra.wait_graph_warning = graph.warning;
  } catch (error) {
    extra = { notices: null, notices_unavailable: error?.detail?.reason ?? error?.message ?? 'notices_unreadable' };
  }
  const carried = { ...result, ...extra, result_digest: '' };
  carried.result_digest = todoSelfDigest(carried, 'result_digest');
  return carried;
}

// Same bound as the Store's lane check (1..256 chars, no control characters).
const isNoticeLane = (value) => typeof value === 'string' && value.length > 0 && value.length <= 256
  && !/[\u0000-\u001f\u007f]/u.test(value);

function noticeAckRefusal(error, lane) {
  if (!['STORE_CORRUPT', 'UNSUPPORTED_SCHEMA'].includes(error?.code)) throw error;
  return { lane_file: error.detail?.ref ?? null, code: error.code, reason: error.detail?.reason ?? error.message };
}

/** `todo notice list`: open notices, unacked unless asked; one unreadable ack file never hides the rest. */
async function noticeList({ repoRoot, env, lane, includeAcked }) {
  const view = await openNoticeView(repoRoot, env);
  const open = view.notices.filter((notice) => lane === null || notice.lane === lane);
  const records = [];
  const ackUnreadable = [];
  if (lane === null) {
    const all = await readAllTodoNoticeAcks({ repoRoot });
    records.push(...all.acks);
    ackUnreadable.push(...all.unreadable);
  } else {
    try {
      const record = await readTodoNoticeAcks({ repoRoot, lane });
      if (record !== null) records.push(record);
    } catch (error) {
      ackUnreadable.push(noticeAckRefusal(error, lane));
    }
  }
  const index = ackIndex(records);
  // Acked iff (notice_id, waiting_digest) was acked: a wait added after an ack makes the notice unacked again.
  const notices = open.map((notice) => withAckState(notice, index)).filter((notice) => includeAcked || !notice.acked);
  const result = {
    schema: 'lattice.todo_notice_list_result.v1', project_id: view.store.project_id, lane, notices,
    ack_unreadable: ackUnreadable, wait_unreadable: view.waitUnreadable, result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

/** `todo notice ack`: an id that is no longer open is reported as closed, never refused (nothing is left to ack). */
async function noticeAck({ repoRoot, env, lane, ids }) {
  const view = await openNoticeView(repoRoot, env);
  const laneNotices = view.notices.filter((notice) => notice.lane === lane);
  const openIds = laneNotices.map(({ notice_id: id }) => id);
  const open = new Set(openIds);
  // The ack covers the notice as it is now: its waiter set (waiting_digest) and everyone it was delivered to.
  const live = laneNotices.filter(({ notice_id: id }) => ids.includes(id)).map((notice) => ({
    notice_id: notice.notice_id, waiting_digest: notice.waiting_digest, recipients: noticeRecipients(notice),
  }));
  const written = live.length === 0 ? { acked: [], already: [] } : await ackTodoNotices({
    repoRoot, lane, notices: live, openIds, actor: resolveTodoActor(env), now: new Date().toISOString(),
  });
  const idsOf = (pairs) => [...new Set(pairs.map(({ notice_id: id }) => id))].sort();
  const result = {
    schema: 'lattice.todo_notice_ack_result.v1', project_id: view.store.project_id, lane,
    acked: idsOf(written.acked), already: idsOf(written.already), closed: ids.filter((id) => !open.has(id)).sort(),
    result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

/**
 * `todo connect priority` (優先接続; `todo wait` is its alias for one minor version): record that this agent asks to be told the
 * moment T can start. A record, never a gate: an already startable or finished T is answered with a state and nothing is written.
 */
async function noticePriority({ repoRoot, env, planKey, taskId, reason, cancel }) {
  const view = await openNoticeView(repoRoot, env);
  const { store } = view;
  const member = store.members.find(({ plan }) => plan.plan_key === planKey);
  if (member === undefined) throw new TodoStoreError('STORE_INCONSISTENT', 'plan_not_active', undefined, { plan_key: planKey });
  const task = member.tasks.find(({ task_id: id }) => id === taskId);
  if (task === undefined) {
    throw new TodoStoreError('TASK_NOT_FOUND', 'task_not_found', undefined, { requested_task_id: taskId });
  }
  const { agent } = resolveTodoActor(env);
  const base = { schema: 'lattice.todo_connect_priority_result.v1', project_id: store.project_id, plan_key: planKey, task_id: taskId, agent };
  let rest;
  if (cancel) {
    const { cancelled } = await cancelTodoNoticeWait({ repoRoot, planKey, taskId, agent });
    rest = { state: 'cancelled', cancelled, since: null, reason: null, notice: null, next_action: null };
  } else if (!['pending', 'blocked'].includes(task.status)) {
    rest = { state: 'not_pending', status: task.status, since: null, reason: null, notice: null, next_action: null };
  } else {
    const notice = view.notices.find((entry) => (entry.kind ?? 'startable') === 'startable' && entry.plan_key === planKey && entry.task_id === taskId) ?? null;
    const ready = notice !== null || projectTodoStatus(store, TODO_STATUS_DISPATCH_ONLY).next_ready
      .some((entry) => entry.plan_key === planKey && entry.task_id === taskId);
    if (ready) {
      rest = { state: 'startable_now', since: null, reason: null, notice,
        next_action: notice?.next_action ?? `lattice todo start --plan ${planKey} --task ${taskId}` };
    } else {
      const now = new Date().toISOString();
      const { since } = await writeTodoNoticeWait({
        repoRoot, planKey, taskId, agent, reason: reason ?? null, now,
        keep: (wait) => waitInEffect(store, { plan_key: planKey, ...wait }),
      });
      rest = { state: 'prioritized', since, reason: reason ?? null, notice: null, next_action: null };
    }
  }
  const result = { ...base, ...rest, result_digest: '' };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

/**
 * `written`: a store write has just succeeded, and its own strict read proved the Store readable, so the
 * project id comes from the manifest instead of a second full read (F20, performance audit 2026-12-05).
 * Otherwise an unreadable Store still skips registration: a broken Store is never registered.
 */
async function ensureActiveProjectDashboard({ repoRoot, env, stderr, strict = false, written = false }) {
  if (env.LATTICE_DASHBOARD_AUTOSTART === '0') return null;
  let actor;
  try { actor = resolveTodoActor(env); } catch (error) { if (strict) throw error; return null; }
  const sessionId = actor.session;
  let projectId;
  try {
    projectId = written ? (await readTodoStoreDisplaySource({ repoRoot })).project_id
      : (await readTodoStoreStable({ repoRoot })).project_id;
  } catch (error) { if (strict) throw error; return null; }
  if (typeof projectId !== 'string') return null;
  let identity;
  try { identity = await resolveProjectIdentity({ repoRoot, projectId, env }); }
  catch (error) { if (strict) throw error; return null; }
  try {
    const activity = await ensureTodoDashboardActivity({
      repoRoot, projectId, displayName: identity.displayName, sessionId, env, stderr,
    });
    const { reportProjectDashboardDelivery } = await import('./dashboard-delivery.mjs');
    const delivery = await reportProjectDashboardDelivery({ projectId, env, stderr });
    if (strict && delivery.state === 'failed') {
      throw new TodoStoreError('DASHBOARD_DELIVERY_FAILED', 'dashboard_delivery_failed', undefined,
        { delivery });
    }
    return { ...activity, delivery };
  } catch (error) {
    // dashboardは副作用。start/doneをdashboard故障で止めない（ADR 0181）。
    if (strict) throw error;
    stderr?.write(`${JSON.stringify({ schema: 'lattice.dashboard_delivery.v1', state: 'failed',
      reason: error.code ?? 'DASHBOARD_FAILED', project_ids: [projectId], urls: [],
      next_action: 'lattice todo dashboard ensure --json' })}\n`);
    return null;
  }
}

async function verify({ repoRoot, requestedPlanKey }) {
  // k4: the full history checks (hash chain, canonical bytes, whole-snapshot comparison) run only here, on request.
  const store = await readTodoStore({ repoRoot, verifyHistory: true });
  const members = selectMembers(store, requestedPlanKey);
  // note chainはlifecycle storeと独立だが、verifyは両方を検査する。破損を空扱いしない。
  for (const member of members) {
    await readTodoNoteEvents({ repoRoot, planKey: member.plan.plan_key });
  }
  const verifiedSourceInventories = new Map();
  for (const member of members) {
    const planKey = member.descriptor.plan_key;
    if (member.revision !== null) {
      switch (member.revision.schema) {
        case 'lattice.todo_revision.v1':
        case 'lattice.todo_revision.v2':
          await verifyTodoRevisionSources({ repoRoot, revision: member.revision });
          verifiedSourceInventories.set(member.descriptor.plan_key,
            member.revision.source_inventory);
          break;
        case 'lattice.phase_todo_revision.v1':
        case 'lattice.phase_todo_revision.v2':
        case 'lattice.phase_todo_revision.v3':
        case 'lattice.phase_todo_revision.v4':
        case 'lattice.phase_todo_revision.v5':
          verifiedSourceInventories.set(member.descriptor.plan_key,
            await verifyEffectivePhaseTodoRevisionSources({ repoRoot, member }));
          break;
        default:
          throw new TodoStoreError('REVISION_INVALID', 'revision_schema_or_digest_invalid');
      }
    }
  }
  const verifiedMembers = members.map((member) => {
    const reconciled = member.revision !== null;
    const sourceInventory = verifiedSourceInventories.get(member.descriptor.plan_key) ?? null;
    const phaseRevision = ['lattice.phase_todo_revision.v1', 'lattice.phase_todo_revision.v2',
      'lattice.phase_todo_revision.v3', 'lattice.phase_todo_revision.v4',
      'lattice.phase_todo_revision.v5']
      .includes(member.revision?.schema);
    return {
      plan_key: member.descriptor.plan_key,
      plan_version: member.plan.plan_version,
      topology_digest: member.plan.topology_digest,
      journal_head_digest: member.journal.events.at(-1).event_digest,
      through_sequence: member.journal.events.at(-1).sequence,
      snapshot_stale: member.snapshot_stale,
      reconciliation_state: reconciled ? 'reconciled' : 'registered_unreconciled',
      revision_digest: reconciled ? member.revision.revision_digest : null,
      reconciliation_digest: reconciled
        ? phaseRevision && member.revision.schema !== 'lattice.phase_todo_revision.v3'
          ? member.revision.revision_digest : member.revision.reconciliation.reconciliation_digest
        : todoLegacyReconciliationDigest({ planDigest: member.plan.plan_digest,
          journalHeadDigest: member.journal.events.at(-1).event_digest }),
      source_inventory_count: reconciled
        ? sourceInventory.active.length + sourceInventory.excluded_tombstones.length : null,
      active_task_count: reconciled
        ? sourceInventory.active.length : null,
      excluded_tombstone_count: reconciled
        ? sourceInventory.excluded_tombstones.length : null,
      reconciliation_guidance: {
        meaning: 'source_inventory_verification_state',
        lifecycle_blocked: false,
        dashboard_visibility_blocked: false,
        // どちらの状態も何もしなくてよい（a22）。値はnoneに揃える（a27）。次の軽い改訂がreconciledにする。
        schema_command: null,
        next_action: 'none',
      },
    };
  });
  const structureDiagnostics = [];
  for (const member of members) {
    const diagnostics = await readTodoStructureArtifactDiagnostics({
      repoRoot,
      store: { ...store, members: [member] },
    });
    structureDiagnostics.push(...diagnostics);
  }
  if (structureDiagnostics.length > 0) {
    throw new TodoStoreError(
      'STRUCTURE_ARTIFACT_INVALID', structureDiagnostics[0].reason, undefined,
      { diagnostics: structureDiagnostics },
    );
  }
  const result = {
    schema: 'lattice.todo_verify_result.v4',
    project_id: store.project_id,
    requested_plan_key: requestedPlanKey,
    verified_members: verifiedMembers,
    snapshot_stale: verifiedMembers.some((member) => member.snapshot_stale),
    // shortcut: constant [] so v4 readers keep working; drop the key with the next verify schema bump.
    uncommitted_evidence: [],
    result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

// `todo verify`の人間向け1行。--jsonと同じresultから導く（verifyは不整合を例外で拒否するので、
// ここへ届くのは検証が通った結果だけ。注意が要るのはsnapshot古さだけ）。
function verifyVerdictLine(result) {
  const members = result.verified_members.map((member) => `${member.plan_key} ${member.reconciliation_state}${
    member.reconciliation_state === 'reconciled' ? '' : ', nothing to do'}`);
  const notes = [];
  if (result.snapshot_stale) notes.push('snapshot stale');
  const count = result.verified_members.length;
  return `todo verify: ${notes.length === 0 ? 'ok' : 'attention'}, ${count} plan${count === 1 ? '' : 's'} verified`
    + `${notes.map((note) => `, ${note}`).join('')} (${members.join('; ')})`;
}

async function rebuildSnapshot({ repoRoot, planKey }) {
  // Read first so every typed validation failure happens before the rebuild writer is entered.
  const store = await readTodoStore({ repoRoot });
  const [member] = selectMembers(store, planKey);
  const snapshot = await rebuildTodoSnapshot({ repoRoot, planKey });
  const result = {
    schema: 'lattice.todo_snapshot_result.v1',
    project_id: store.project_id,
    plan_key: planKey,
    snapshot_ref: member.descriptor.snapshot_ref,
    through_sequence: snapshot.through_sequence,
    journal_head_digest: snapshot.journal_head_digest,
    snapshot_digest: snapshot.snapshot_digest,
    result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

async function repairStoreEol({ repoRoot }) {
  const repair = await repairTodoStoreWorktreeEol({ repoRoot });
  const store = await readTodoStore({ repoRoot });
  const result = {
    schema: 'lattice.todo_eol_repair_result.v1',
    project_id: store.project_id,
    ...repair,
    repaired_count: repair.repaired_refs.length,
    result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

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
    if (flags !== null && isTodoIdentifier(flags.plan)
      && (flags.task === undefined || isTodoIdentifier(flags.task))
      && (flags.supersedes === undefined || isTodoDigest(flags.supersedes))
      && hasMessage !== hasInput) {
      action = (repoRoot) => appendNote({
        repoRoot, env, planKey: flags.plan,
        taskId: flags.task ?? null,
        message: hasMessage ? flags.message : null,
        inputRef: hasInput ? flags.input : null,
        supersedes: flags.supersedes ?? null,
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
  } else if ((argv.length === 1 && argv[0] === 'verify')
    || (argv.length === 2 && argv[0] === 'verify' && argv[1] === '--json')) {
    plainVerify = argv.length === 1;
    action = (repoRoot) => verify({ repoRoot, requestedPlanKey: null });
  } else if ((argv.length === 3 || argv.length === 4) && argv[0] === 'verify'
    && argv[1] === '--plan' && isTodoIdentifier(argv[2])
    && (argv.length === 3 || argv[3] === '--json')) {
    plainVerify = argv.length === 3;
    action = (repoRoot) => verify({ repoRoot, requestedPlanKey: argv[2] });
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
      action = (repoRoot) => startTask({
        repoRoot, env, planKey: flags.plan, taskId: flags.task,
        overrideReason: typeof flags['override-reason'] === 'string' ? flags['override-reason'] : null,
      });
    }
  } else if (argv[0] === 'done') {
    const flags = matchFlagCommand(argv, ['done'], DONE_FLAG_SPEC);
    if (flags !== null && isTodoIdentifier(flags.plan) && isTodoIdentifier(flags.task)
      && (flags.message === undefined || flags.evidence === undefined)
      && (flags.evidence === undefined || isAuthoringPathToken(flags.evidence))
      && (flags['test-result'] === undefined || isAuthoringPathToken(flags['test-result']))) {
      action = (repoRoot) => mutateUnlessUnchanged({ repoRoot, env, planKey: flags.plan, taskId: flags.task,
        kind: 'done', dropped: (recorded) => doneDropped({ repoRoot, flags, recorded }),
        action: async () => {
          await splitDoneGate({ repoRoot, planKey: flags.plan, taskId: flags.task, deps: splitDeps(repoRoot, flags.plan) });
          const result = await mutate({
            repoRoot, env, planKey: flags.plan, taskId: flags.task, kind: 'done', payload: 'authored',
            message: await doneMessage({ repoRoot, flags }),
            testResultRef: flags['test-result'] ?? null,
          });
          return flags.evidence === undefined ? result : retiredEvidenceFlag(stderr, 'todo done', result);
        } });
    }
  }
  if (action === null && argv[0] === 'retract') {
    const flags = matchFlagCommand(argv, ['retract'], TODO_FLAG_SPECS.retract);
    if (flags !== null && isTodoIdentifier(flags.plan) && isTodoIdentifier(flags.task)) {
      action = (repoRoot) => retractStart({
        repoRoot, env, planKey: flags.plan, taskId: flags.task, reason: flags.reason,
      });
    }
  } else if (argv[0] === 'block') {
    const flags = matchFlagCommand(argv, ['block'], TODO_FLAG_SPECS.block);
    if (flags !== null && isTodoIdentifier(flags.plan) && isTodoIdentifier(flags.task)) {
      action = (repoRoot) => mutateUnlessUnchanged({ repoRoot, env, planKey: flags.plan, taskId: flags.task,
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
      action = (repoRoot) => retireTask({
        repoRoot, env, planKey: flags.plan, taskId: flags.task, reason: flags.reason,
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
      action = (repoRoot) => mutateUnlessUnchanged({ repoRoot, env, planKey: flags.plan, taskId: flags.task,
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

  try {
    const repoRoot = resolveRepoRoot(cwd);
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
        : await action(repoRoot);
    } catch (error) {
      if (scoped()) throw error;
      if (claimsDashboard) await ensureActiveProjectDashboard({ repoRoot, env, stderr });
      throw error;
    }
    if (claimsDashboard) await ensureActiveProjectDashboard({ repoRoot, env, stderr, written: true });
    const noticed = changesChart(argv) ? await withNotices(repoRoot, written, before, env) : written;
    const result = ['done', 'retire', 'reopen'].includes(argv[0]) ? await withWaiters(repoRoot, noticed, env) : noticed;
    if (result !== null) stdout.write(`${plainVerify ? verifyVerdictLine(result) : JSON.stringify(result)}\n`);
    if (!atomicCommit && revisesPlan(argv)) await carryIndependenceAfterRevision({ cwd });
    if (!atomicCommit && ['done', 'retire'].includes(argv[0]) && typeof result?.plan_key === 'string') {
      await settleRelations({ repoRoot, planKey: result.plan_key });
    }
    return 0;
  } catch (error) {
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
