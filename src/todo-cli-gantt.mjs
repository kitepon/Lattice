import { listAllTodoConnections } from './todo-readiness.mjs';
import { createHash } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { digestTodoArtifact } from './todo-contracts.mjs';
import { PROJECT_IDENTITY_REF, resolveProjectIdentity } from './project-identity.mjs';
import { layoutTodoGantt } from './todo-gantt-layout.mjs';
import { loadTodoGanttPresentation, projectTodoGanttPresentation } from './todo-gantt-presentation.mjs';
import { loadTodoStructurePresentation } from './todo-structure-presentation.mjs';
import { TodoStoreError, readTodoIndependenceArtifact, readTodoSeamProposalArtifact, readTodoStore, readTodoStoreStable } from './todo-store.mjs';
import { buildTodoGraph, computeReadyFrontier, TODO_STATUS_DISPATCH_ONLY, projectTodoStatus } from './todo-status.mjs';
import { validateTodoIndependence } from './todo-independence-contracts.mjs';
import { projectIndependenceFrontier } from './todo-independence.mjs';
import { selectSeamProposalGuidance } from './todo-independence-guidance.mjs';
import { withTodoExternalTasks } from './todo-external.mjs';
import { parseTodoSourceRef } from './todo-revision.mjs';
import { readTodoNoteContextsForPlan, readTodoNoteEvents } from './todo-note-store.mjs';
import { DEFAULT_GANTT_SCOPE } from './todo-cli-core.mjs';
import { changedPathsSinceAsync, currentHeadShaAsync } from './todo-cli-git.mjs';
import { taskRef, within } from './todo-cli-input.mjs';
import { summarizeSeamProposalDecision } from './todo-cli-witness.mjs';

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
  // LP4-04: external_pane / displayName live in .lattice/project.json; the live page cache keys on this digest.
  const identityDigest = await readFile(path.join(repoRoot, PROJECT_IDENTITY_REF)).then((bytes) => createHash('sha256').update(bytes).digest('hex'), () => null);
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
    project_identity_digest: identityDigest,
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
  const graph = buildTodoGraph(store);
  const frontier = computeReadyFrontier(store, graph);
  const status = projectTodoStatus(store, TODO_STATUS_DISPATCH_ONLY, null, graph);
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
  // oldest-goal focus: one projection, read by display (dfd-oldest-goal-focus.md); an unverified store draws no focus.
  const focus = degraded ? null : projectTodoStatus(store, TODO_STATUS_DISPATCH_ONLY);
  const focusGoalCardIds = focus?.focus_goal_card_ids ?? [];
  const focusTreeCardIds = focus?.focus_tree_card_ids ?? [];
  const layout = layoutTodoGantt(store, { scope, independence, seamProposals, focusGoalCardIds, focusTreeCardIds });
  // When the diagram hides history, the page also carries the full diagram so
  // the reader can bring it back in place. Nothing is hidden under `all`.
  const expandedLayout = layout.scope.folded_task_count === 0
    ? null : layoutTodoGantt(store, {
      scope: 'all', independence, seamProposals, focusGoalCardIds, focusTreeCardIds,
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
