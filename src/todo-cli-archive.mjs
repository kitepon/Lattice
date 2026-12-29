// `todo archive` and the last step of a command that finished a group (docs/architecture/dfd-store-archive.md "When"),
// and the offload commands over one archived plan (docs/architecture/dfd-store-offload.md).
import path from 'node:path';

import { matchFlagCommand } from './todo-authoring-input.mjs';
import { writesTodoStore } from './todo-cli-classify.mjs';
import { TODO_FLAG_SPECS } from './todo-cli-flags.mjs';
import { isTodoIdentifier, todoSelfDigest } from './todo-contracts.mjs';
import {
  archiveFinishedTodoTrees, assertTodoPlanNotArchived, exportTodoArchivedPlan, finishedTodoArchivePlanKeys,
  listTodoArchivedPlans, readTodoStore, removeTodoArchivedPlan, restoreTodoArchivedPlan, TodoStoreError,
} from './todo-store.mjs';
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

const ARCHIVE_DIGEST = /^sha256:[0-9a-f]{64}$/u;
const TIME_WITH_OFFSET = /^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/u;
const isTime = (value) => TIME_WITH_OFFSET.test(value) && !Number.isNaN(Date.parse(value));
const TIME_FORM = '--before takes ISO 8601 with an offset, e.g. 2026-01-01T00:00:00+09:00';
const badValue = (rule) => () => {
  throw new TodoStoreError('INPUT_INVALID', 'archive_flags_invalid', undefined, { next_action: `${rule}. Nothing was changed; see \`lattice todo archive --help\`.` });
};

/** The port call of each command; a bad flag value answers the next call. `dir` resolves a path the caller typed. */
const OFFLOAD = {
  list: ({ before }) => (before === undefined || isTime(before)
    ? (repoRoot) => listTodoArchivedPlans({ repoRoot, before }) : badValue(TIME_FORM)),
  export: ({ plan, to }, dir) => (repoRoot) => exportTodoArchivedPlan({ repoRoot, planKey: plan, to: dir(to) }),
  // exactly one form: a kept copy (`--digest`), or none (`--delete --before`)
  remove: ({ plan, digest, delete: drop, before }) => {
    const form = digest !== undefined ? drop === undefined && before === undefined : drop === true && before !== undefined;
    if (!form) return badValue('remove takes either --digest <digest of the kept export> or --delete --before <time>');
    if (digest !== undefined && !ARCHIVE_DIGEST.test(digest)) return badValue('--digest is the sha256:<64 hex> that `todo archive export` returned');
    if (before !== undefined && !isTime(before)) return badValue(TIME_FORM);
    return (repoRoot) => removeTodoArchivedPlan({ repoRoot, planKey: plan, now: new Date(),
      ...(digest === undefined ? { delete: true, before } : { digest }) });
  },
  restore: ({ plan, from }, dir) => (repoRoot) => restoreTodoArchivedPlan({ repoRoot, planKey: plan, from: dir(from), now: new Date() }),
};

/** `todo archive list|export|remove|restore`: the action, or null for anything else (the caller explains the refusal). */
export function offloadAction(argv, { cwd }) {
  const command = argv[1];
  if (!Object.hasOwn(OFFLOAD, command ?? '')) return null;
  const flags = matchFlagCommand(argv, ['archive', command], TODO_FLAG_SPECS[`archive ${command}`]);
  if (flags === null || (flags.plan !== undefined && !isTodoIdentifier(flags.plan))) return null;
  const port = OFFLOAD[command](flags, (value) => path.resolve(cwd, value));
  return async (repoRoot) => {
    const { project_id: projectId } = await readTodoStore({ repoRoot });
    const result = { schema: `lattice.todo_archive_${command}_result.v1`, project_id: projectId, ...await port(repoRoot), result_digest: '' };
    result.result_digest = todoSelfDigest(result, 'result_digest');
    return result;
  };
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
