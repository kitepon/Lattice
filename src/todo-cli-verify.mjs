import { resolveTodoActor } from './todo-authoring-input.mjs';
import { isTodoIdentifier, todoSelfDigest } from './todo-contracts.mjs';
import { ensureTodoDashboardActivity } from './todo-dashboard-registry.mjs';
import { resolveProjectIdentity } from './project-identity.mjs';
import { TodoStoreError, readTodoArchivedPlan, readTodoStore, readTodoStoreDisplaySource, readTodoStoreStable, rebuildTodoSnapshot, verifyEffectivePhaseTodoRevisionSources, verifyTodoRevisionSources } from './todo-store.mjs';
import { readTodoStructureArtifactDiagnostics } from './todo-structure-store.mjs';
import { todoLegacyReconciliationDigest } from './todo-revision.mjs';
import { readTodoNoteEvents } from './todo-note-store.mjs';
import { repairTodoStoreWorktreeEol } from './todo-store-worktree-eol.mjs';
import { selectMembers } from './todo-cli-input.mjs';
import { TODO_PLAN_NOT_HERE, readTodoArchiveLookup } from './todo-archive-lookup.mjs';

/**
 * `written`: a store write has just succeeded, and its own strict read proved the Store readable, so the
 * project id comes from the manifest instead of a second full read (F20, performance audit 2026-12-05).
 * Otherwise an unreadable Store still skips registration: a broken Store is never registered.
 */
export async function ensureActiveProjectDashboard({ repoRoot, env, stderr, strict = false, written = false }) {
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

/** `verify [--plan <key>] [--archive] [--json]`: `{plan, archive, json}`, or null for anything else. */
export function verifyFlags(argv) {
  const flags = { plan: null, archive: false, json: false };
  for (let i = 1; i < argv.length; i += 1) {
    if (argv[i] === '--json' && !flags.json && i === argv.length - 1) flags.json = true;
    else if (argv[i] === '--archive' && !flags.archive) flags.archive = true;
    else if (argv[i] === '--plan' && flags.plan === null && isTodoIdentifier(argv[i + 1])) flags.plan = argv[i += 1];
    else return null;
  }
  return flags;
}

export async function verify({ repoRoot, requestedPlanKey, archive = false }) {
  // k4: the full history checks (hash chain, canonical bytes, whole-snapshot comparison) run only here, on request.
  const store = await readTodoStore({ repoRoot, verifyHistory: true });
  // Archived plans are read only on request; without --archive the result says how many it did not check.
  const index = await readTodoArchiveLookup(repoRoot);
  const archived = [];
  const inStore = (planKey) => store.members.some(({ plan }) => plan.plan_key === planKey);
  // The plan asked for by name answers with the typed code when its files are not here.
  if (requestedPlanKey !== null && !inStore(requestedPlanKey) && index.plans.has(requestedPlanKey)) {
    await readTodoArchivedPlan({ repoRoot, planKey: requestedPlanKey, now: new Date() });
  }
  let notHere = 0;
  if (archive) {
    for (const planKey of index.plans.keys()) {
      if (inStore(planKey)) continue; // mid-move: the working store wins
      try {
        archived.push(...(await readTodoArchivedPlan({ repoRoot, planKey, now: new Date() }))?.members ?? []);
      } catch (error) {
        if (!Object.hasOwn(TODO_PLAN_NOT_HERE, error?.code)) throw error;
        notHere += 1;
      }
    }
  }
  const archivedKeys = new Set(archived.map(({ plan }) => plan.plan_key));
  const members = selectMembers({ ...store, members: [...store.members, ...archived] }, requestedPlanKey);
  const unchecked = [...index.plans.keys()].filter((key) => !store.members.some(({ plan }) => plan.plan_key === key)).length;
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
      ...(archivedKeys.has(member.plan.plan_key) ? { archived: true } : {}),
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
    ...(!archive && unchecked > 0 ? { archived_unchecked: unchecked } : {}),
    ...(notHere > 0 ? { archived_not_here: notHere } : {}),
    ...(index.unread ? { archive_state: 'unread' } : {}),
    result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

// `todo verify`の人間向け1行。--jsonと同じresultから導く（verifyは不整合を例外で拒否するので、
// ここへ届くのは検証が通った結果だけ。注意が要るのはsnapshot古さだけ）。
export function verifyVerdictLine(result) {
  const members = result.verified_members.map((member) => `${member.plan_key} ${member.reconciliation_state}${
    member.reconciliation_state === 'reconciled' ? '' : ', nothing to do'}`);
  const notes = [];
  if (result.snapshot_stale) notes.push('snapshot stale');
  const count = result.verified_members.length;
  return `todo verify: ${notes.length === 0 ? 'ok' : 'attention'}, ${count} plan${count === 1 ? '' : 's'} verified`
    + `${notes.map((note) => `, ${note}`).join('')} (${members.join('; ')})`;
}

export async function rebuildSnapshot({ repoRoot, planKey }) {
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

export async function repairStoreEol({ repoRoot }) {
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
