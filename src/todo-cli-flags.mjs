import { FLAG_PLACEHOLDER } from './cli-refusal-guidance.mjs';
import { explainFlagCommand, isAuthoringPathToken, matchFlagCommand, parseFlagMap } from './todo-authoring-input.mjs';
import { isTodoDigest, isTodoIdentifier } from './todo-contracts.mjs';
import { parseConditionTarget, parsePredecessorTarget } from './todo-cli-dependency.mjs';

export const TODO_COMMAND_NAMES = Object.freeze([
  'status', 'show', 'note', 'bindings', 'display', 'independence', 'structure', 'seam-profile', 'seam-proposal',
  'verify', 'repair-eol', 'snapshot', 'gantt', 'dashboard', 'phase', 'migrate', 'start', 'block',
  'unblock', 'retire', 'done', 'reopen', 'update', 'split', 'revise', 'revise-phase', 'revise-set',
  'retract', 'cause', 'diagrams', 'dependency', 'predecessor', 'connect', 'add', 'notice', 'wait', 'blockers', 'waiters', 'waits', 'compact', 'function-split', 'archive',
]);

export const DONE_FLAG_SPEC = Object.freeze({
  known: ['plan', 'task', 'evidence', 'test-result', 'message', 'note'],
  required: ['plan', 'task'],
});

const REASON_FLAG_SPEC = Object.freeze({ known: ['plan', 'task', 'reason'], required: ['plan', 'task', 'reason'] });

const PHASE_REASON_FLAG_SPEC = Object.freeze({ known: ['plan', 'phase', 'reason'], required: ['plan', 'phase', 'reason'] });

export const NOTE_FLAG_SPEC = Object.freeze({ known: ['plan', 'task', 'message', 'input', 'supersedes'], required: ['plan'] });

const DEPENDENCY_FLAG_SPEC = Object.freeze({
  known: ['from-project', 'from-plan', 'from-task', 'to-plan', 'to-task', 'reason'],
  required: ['from-plan', 'from-task', 'to-plan', 'to-task', 'reason'],
});

export const PREDECESSOR_FLAG_SPEC = Object.freeze({ known: ['plan', 'task', 'after', 'reason'], required: ['plan', 'task', 'after', 'reason'] });

const UPDATE_FLAG_SPEC = Object.freeze({ known: ['plan', 'task', 'title', 'design-memo', 'reason'], required: ['plan', 'task', 'reason'] });

const CONNECT_FLAG_SPEC = Object.freeze({ known: ['plan', 'task', 'to', 'reason'], required: ['plan', 'task', 'to', 'reason'] });

// a18: one spec per write command is both its parser and the explanation of its refusal.
export const TODO_FLAG_SPECS = Object.freeze({
  start: Object.freeze({
    known: ['plan', 'task', 'parallel-frontier', 'override-reason', 'serial-confirmed', 'rebind', 'reason',
      'function', 'data-flow', 'state'],
    required: ['plan', 'task'],
    booleans: ['parallel-frontier', 'serial-confirmed', 'rebind'],
  }),
  done: DONE_FLAG_SPEC,
  'diagrams set': Object.freeze({ known: ['plan', 'task', 'function', 'data-flow', 'state', 'json'], required: ['plan', 'task'], booleans: ['json'] }),
  'diagrams need': Object.freeze({ known: ['plan', 'task', 'lane', 'also', 'join', 'new', 'json'], required: ['plan', 'task'], booleans: ['json'] }),
  'diagrams show': Object.freeze({ known: ['plan', 'task', 'json'], required: ['plan', 'task'], booleans: ['json'] }),
  block: REASON_FLAG_SPEC,
  retire: REASON_FLAG_SPEC,
  update: UPDATE_FLAG_SPEC,
  retract: REASON_FLAG_SPEC,
  cause: Object.freeze({ known: ['plan', 'task', 'cause', 'mitigation', 'followup', 'json'], required: ['plan', 'task'], booleans: ['json'] }),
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
  'archive list': Object.freeze({ known: ['before', 'json'], required: [], booleans: ['json'] }),
  'archive export': Object.freeze({ known: ['plan', 'to', 'json'], required: ['plan', 'to'], booleans: ['json'] }),
  'archive remove': Object.freeze({ known: ['plan', 'digest', 'delete', 'before', 'json'], required: ['plan'], booleans: ['delete', 'json'] }),
  'archive restore': Object.freeze({ known: ['plan', 'from', 'json'], required: ['plan', 'from'], booleans: ['json'] }),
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

export const WITNESS_TEMPLATE_FLAG_SPEC = Object.freeze({
  known: ['template', 'plan', 'json'], required: ['plan'], booleans: ['template', 'json'] });

// a28: command groups, their subcommands and the one a refusal shows as the example.
const TODO_SUBCOMMANDS = Object.freeze({
  diagrams: { names: ['set', 'need', 'show'], example: 'set' },
  dependency: { names: ['connect', 'disconnect'], example: 'connect' },
  predecessor: { names: ['add', 'remove'], example: 'add' },
  connect: { names: ['condition', 'priority'], example: 'priority' },
  phase: { names: ['status', 'review', 'accept', 'reject', 'reopen', 'close-unaudited', 'baseline'], example: 'review' },
});

const GROUP_COMMANDS = ['diagrams', 'dependency', 'predecessor', 'connect', 'phase', 'independence', 'note', 'structure', 'function-split', 'archive'];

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

/** B12: every value of a repeatable `--name <text>` flag, in order (parseFlagMap keeps only the last). */
export function repeatedFlagValues(argv, name) {
  const values = [];
  argv.forEach((token, index) => {
    const next = argv[index + 1];
    if (token === `--${name}` && typeof next === 'string' && !next.startsWith('--')) values.push(next);
  });
  return values;
}

/** `dependency connect|disconnect` flags by name (order-free), or null. */
export function dependencyFlags(argv) {
  const flags = matchFlagCommand(argv, argv.slice(0, 2), DEPENDENCY_FLAG_SPEC);
  return flags !== null && IDENTIFIER_FLAGS.slice(3).every((name) => isTodoIdentifier(flags[name]))
    && (flags['from-project'] === undefined || isTodoIdentifier(flags['from-project'])) ? flags : null;
}

/** a28: a read command's flags by name (order-free, --json optional) with valid identifiers, or null. */
export function readFlags(argv, head) {
  const flags = matchFlagCommand(argv, head, TODO_FLAG_SPECS[head.join(' ')]);
  return flags !== null && ['plan', 'task'].every((name) => flags[name] === undefined || isTodoIdentifier(flags[name]))
    ? flags : null;
}

/** `phase reopen` flags by name; --override-reason, when given, is non-empty. */
export function phaseReopenFlags(argv) {
  const flags = matchFlagCommand(argv, ['phase', 'reopen'], TODO_FLAG_SPECS['phase reopen']);
  return flags !== null && isTodoIdentifier(flags.plan) && isTodoIdentifier(flags.phase)
    && (flags['override-reason'] === undefined
      || (typeof flags['override-reason'] === 'string' && flags['override-reason'].length > 0)) ? flags : null;
}

/** `phase review|close-unaudited` flags by name (order-free), or null. */
export function phaseReasonFlags(argv) {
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
export function explainArgumentRefusal(argv) {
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
    if (repeatedFlagValues(argv, 'message').length >= 2 && (flags.supersedes !== undefined || flags.input !== undefined)) {
      return { pointer: flags.input !== undefined ? '--input' : '--supersedes', rule: 'flags_exclusive',
        next_action: 'Repeat --message alone (one note per --message, appended in order); --supersedes and --input take a single note.' };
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
  if (flags.note !== undefined && !(typeof flags.note === 'string' && flags.note.length > 0)) return { pointer: '--note', rule: 'flag_missing' };
  if (flags.evidence !== undefined && !isAuthoringPathToken(flags.evidence)) {
    return { pointer: '--evidence', rule: 'path_token_invalid' };
  }
  if (flags['test-result'] !== undefined && !isAuthoringPathToken(flags['test-result'])) {
    return { pointer: '--test-result', rule: 'path_token_invalid' };
  }
  return {};
}
