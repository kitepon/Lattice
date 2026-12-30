import { createTodoStoreWriter, readTodoWitnessSet } from './todo-store.mjs';
import { readTodoRelationSummary, transactTodoRelations } from './todo-relation-store.mjs';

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
export function writesTodoStore(argv) {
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
    case 'diagrams': return ['set', 'need'].includes(second);
    case 'connect': return second === 'condition' && ['add', 'remove', 'resolve'].includes(argv[2]);
    case 'phase': return second !== 'status';
    case 'start': case 'retract': case 'cause': case 'block': case 'unblock': case 'retire': case 'done':
    case 'reopen': case 'update': case 'split': case 'revise': case 'revise-phase': case 'revise-set': case 'add':
    case 'function-split':
      return true;
    case 'archive': return !['list', 'export'].includes(second);
    default: return false;
  }
}

/**
 * a5: `todo done` / `todo retire` do not take the relations lock, so a finished task can leave an open relation. One empty
 * transaction closes it, and only when the plan has relations at all (one small read otherwise). Never fails the command:
 * the next write of the plan closes it the same way.
 */
export async function settleRelations({ repoRoot, planKey }) {
  try {
    if (((await readTodoRelationSummary({ repoRoot, planKey }))?.relation_count ?? 0) === 0) return;
    await transactTodoRelations({ repoRoot, planKey, writer: createTodoStoreWriter({ caller: 'todo-relations' }), update: () => ({}) });
  } catch { /* shortcut: relations left open until the plan's next write; no relation is ever worth failing a done */ }
}

/** g4: the todo commands that write a new plan version (the plan revise command carries on its own in bin/lattice.mjs). */
export function revisesPlan(argv) {
  if (argv[0] === 'diagrams') return argv[1] === 'need';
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

/** The writes that add a 接続 edge: they leave the wait-graph slice stale (and a per-chart read blind to the link) unless it is swapped after the commit. */
export const addsLink = (argv) => (argv[0] === 'connect' && argv[1] === 'condition' && argv[2] === 'add')
  || (argv[0] === 'dependency' && argv[1] === 'connect');

/** i2: every write that changes a plan or a task returns the notices it opened (startable and audit findings). */
export function changesChart(argv) {
  const [command, second] = argv;
  return releasesTasks(argv) || revisesPlan(argv)
    || ['start', 'retract', 'reopen', 'block', 'split', 'function-split'].includes(command)
    || (command === 'phase' && ['review', 'reject', 'reopen', 'accept', 'close-unaudited', 'baseline'].includes(second));
}

/** `declared(planKey, taskId)`: whether an enforced plan's witness set records the task's row (unreadable = none). */
export async function declaredWitnessRows(repoRoot, store) {
  const rows = new Map();
  for (const member of store.members) {
    if (member.coordination?.mode !== 'enforced') continue;
    const recorded = await readTodoWitnessSet({ repoRoot, planKey: member.plan.plan_key }).catch(() => null);
    rows.set(member.plan.plan_key, new Set(Object.keys(recorded?.manual_witness ?? {})));
  }
  return (planKey, taskId) => rows.get(planKey)?.has(taskId) === true;
}
