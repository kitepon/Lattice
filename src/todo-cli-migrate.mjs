import { gitSync } from './git-process.mjs';
import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { TODO_COORDINATION_MODES, TODO_DESIGN_MEMO_PROMPT, explainTodoDesignMemo, isTodoIdentifier, todoSelfDigest } from './todo-contracts.mjs';
import { buildTodoPlan, TodoStoreError, isPhaselessTodoPlanSchema, readTodoStore } from './todo-store.mjs';
import { appendTodoExtraction, compileTodoExtraction, explainTodoExtraction, isTodoExtractionConnectionOnly, TODO_EXTRACTION_SCHEMA_V3, TODO_EXTRACTION_SCHEMA_V4, validateTodoExtraction } from './todo-migration.mjs';
import { computeTodoDispatchShapeForPlan } from './todo-dispatch-shape.mjs';
import { computeReadyFrontier } from './todo-status.mjs';
import { assertValidMigrationExtraction, defaultUnknownDispositions, readMigrationInput } from './todo-cli-input.mjs';

export async function migrate({ repoRoot, inputRef }) {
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

export async function migrateDryRun({ repoRoot, inputRef }) {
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
