// `todo archive` and the last step of a command that finished a group (docs/architecture/dfd-store-archive.md "When").
import { writesTodoStore } from './todo-cli-classify.mjs';
import { isTodoIdentifier, todoSelfDigest } from './todo-contracts.mjs';
import { archiveFinishedTodoTrees, assertTodoPlanNotArchived, finishedTodoArchivePlanKeys, readTodoStore } from './todo-store.mjs';
import { readTodoStructureFinalizationsForStatus } from './todo-structure-store.mjs';

/** Plan's part of the judgment: a plan with a pending structure finalization stays. */
const heldPlanKeys = (repoRoot) => async (store) => (await readTodoStructureFinalizationsForStatus({ repoRoot, store }))
  .map(({ plan_key: planKey }) => planKey);

export const finishesWork = ([command, second]) => command === 'done' || command === 'retire'
  || (command === 'phase' && ['accept', 'close-unaudited'].includes(second))
  || (command === 'structure' && second === 'finalize');

export async function todoArchive({ repoRoot }) {
  const { project_id: projectId } = await readTodoStore({ repoRoot });
  const { archived, skipped } = await archiveFinishedTodoTrees({ repoRoot, heldPlanKeys: heldPlanKeys(repoRoot), now: new Date() });
  const result = { schema: 'lattice.todo_archive_result.v1', project_id: projectId, archived, skipped, result_digest: '' };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

const PLAN_NOT_FOUND = new Set(['plan_not_active', 'dependency_plan_not_found', 'note_plan_not_active']);

/** A write that did not find its plan answers `PLAN_ARCHIVED` when that is why; any other refusal is unchanged. */
export async function archivedRefusal(error, { repoRoot, argv }) {
  if (repoRoot === null || !writesTodoStore(argv) || !PLAN_NOT_FOUND.has(error?.detail?.reason)) return error;
  const named = ['--plan', '--from-plan', '--to-plan'].map((flag) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined));
  for (const planKey of new Set([error.detail.plan_key, ...named].filter(isTodoIdentifier))) {
    try { await assertTodoPlanNotArchived({ repoRoot, planKey }); } catch (refusal) {
      return refusal?.code === 'PLAN_ARCHIVED' ? refusal : error;
    }
  }
  return error;
}

/** Never fails the command that finished the group: the next one, or `todo archive`, tries again. */
export async function archiveAfterFinish({ repoRoot, store = null, stderr }) {
  try {
    const view = store ?? await readTodoStore({ repoRoot });
    const held = heldPlanKeys(repoRoot);
    if (finishedTodoArchivePlanKeys(view, { heldPlanKeys: [] }).length === 0
      || finishedTodoArchivePlanKeys(view, { heldPlanKeys: await held(view) }).length === 0) return;
    await archiveFinishedTodoTrees({ repoRoot, heldPlanKeys: held, now: new Date() });
  } catch (error) {
    stderr.write(`${JSON.stringify({ schema: 'lattice.todo_archive_delivery.v1', state: 'failed',
      reason: error?.detail?.reason ?? error?.code ?? error?.message ?? 'archive_failed',
      next_action: 'lattice todo archive --json' })}\n`);
  }
}
