import { publication, planEffects, pendingRebinds } from './plan-operation.mjs';
import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';

import {
  canonicalizeTodoArtifact, exactRecord, isTodoDesignMemo, isTodoDigest,
  isTodoIdentifier, isTodoRef, isTodoTaskKind,
  digestTodoArtifact, todoSelfDigest,
} from './todo-contracts.mjs';
import {
  appendAuthoredTodoPlan, applyPhaseTodoRevision, buildTodoPlan, createTodoStoreWriter,
  readTodoStore, TodoStoreError,
  todoPlanFolderRef,
} from './todo-store.mjs';
import { gitSync } from './git-process.mjs';
import { findingHandoff, planEditAdvice } from './plan-edit-advice.mjs';
import { assertRevisionPurposes, derivePurposeChainRoots, derivePurposeChains } from './todo-purpose-chain.mjs';
import { completeCreateInput, declareTaskKinds, dropDefaultTaskKinds, readAuthoringJsonFile } from './todo-authoring-input.mjs';
import {
  explainPhaseTodoRevision, phaseTodoRevisionPlanVersion, validatePhaseTodoRevision,
} from './todo-revision.mjs';

export const BACKCHAIN_SCHEMA = 'lattice.plan_backchain.v1';
const CREATE_SCHEMA = 'lattice.plan_create_input.v4';
const MAX_TEXT_BYTES = 16_384; // protects: one text field of an authoring input (memory/store line size)
const MAX_BINDING_BYTES = 8_388_608; // protects: reading an unbounded file into memory (same 8 MiB as the authoring input cap)
const BINDING_SCHEMA = 'lattice.plan_backchain_binding.v1';

function fail(reason, pointer, detail = {}) {
  throw new TodoStoreError('PLAN_BACKCHAIN_INVALID', reason, undefined, {
    pointer, ...detail,
  });
}

function text(value) {
  return typeof value === 'string' && value.trim().length > 0
    && Buffer.byteLength(value, 'utf8') <= MAX_TEXT_BYTES;
}

function identifiers(value, { nonempty = false } = {}) {
  return Array.isArray(value) && (!nonempty || value.length > 0)
    && value.every(isTodoIdentifier)
    && new Set(value).size === value.length;
}

function provider(value) {
  return (exactRecord(value, ['kind', 'task_id'])
    && value.kind === 'task' && isTodoIdentifier(value.task_id))
    || (exactRecord(value, ['kind', 'evidence_ref'])
      && value.kind === 'existing' && isTodoRef(value.evidence_ref))
    || (exactRecord(value, ['kind', 'reason', 'question'])
      && value.kind === 'unknown' && text(value.reason) && text(value.question));
}

function registeredTasks(authoring) {
  if (!Array.isArray(authoring?.tasks) || !Array.isArray(authoring?.hard_dependencies)) {
    fail('authoring_invalid', '/authoring_ref');
  }
  if (authoring.schema === CREATE_SCHEMA || authoring.schema === PURPOSE_CREATE_SCHEMA) return authoring.tasks;
  fail('authoring_schema_unsupported', '/authoring_ref', {
    expected: CREATE_SCHEMA, actual: authoring?.schema ?? null,
  });
}

const CHAIN_KEYS = Object.freeze([
  'schema', 'authoring_ref', 'project_id', 'plan_key', 'plan_version',
  'goal', 'features', 'tasks', 'chain_digest',
]);

/**
 * a27: 上位の形の違反をすべて、pointer付きで返す。`authoring_ref`はfileを読む前にここで見るので、
 * 欠けた・壊れたrefが`--input`のpathの誤りに見えることはない。
 */
export function backchainShapeProblems(chain) {
  if (chain === null || typeof chain !== 'object' || Array.isArray(chain)) {
    return [{ violation_kind: 'type', pointer: '/', expected: { type: 'object' },
      actual: { type: Array.isArray(chain) ? 'array' : chain === null ? 'null' : typeof chain } }];
  }
  const problems = [];
  const allowed = [...CHAIN_KEYS, 'continuity'];
  const actual = Object.keys(chain).sort();
  const missing = CHAIN_KEYS.filter((key) => !actual.includes(key)).sort();
  const unexpected = actual.filter((key) => !allowed.includes(key));
  if (missing.length > 0 || unexpected.length > 0) {
    problems.push({ violation_kind: 'unexpected_or_missing_keys', pointer: '/',
      expected: { keys: [...CHAIN_KEYS].sort() }, actual: { keys: actual },
      missing_keys: missing, unexpected_keys: unexpected });
  }
  if ('schema' in chain && chain.schema !== BACKCHAIN_SCHEMA) {
    problems.push({ violation_kind: 'const_mismatch', pointer: '/schema',
      expected: { one_of: [BACKCHAIN_SCHEMA] }, actual: chain.schema });
  }
  if (!isTodoRef(chain.authoring_ref)) {
    problems.push({ violation_kind: 'authoring_ref_invalid', pointer: '/authoring_ref',
      expected: { format: 'repo_relative_path_to_plan_create_input' }, actual: chain.authoring_ref ?? null });
  }
  for (const field of ['project_id', 'plan_key', 'plan_version']) {
    if (field in chain && !isTodoIdentifier(chain[field])) {
      problems.push({ violation_kind: 'identifier_invalid', pointer: `/${field}`,
        expected: { format: 'todo_identifier' }, actual: chain[field] });
    }
  }
  return problems;
}

function failOnShape(chain) {
  const problems = backchainShapeProblems(chain);
  if (problems.length > 0) fail('schema_invalid', problems[0].pointer, { ...problems[0], problems });
}

/**
 * AIの機能分解を検査する。意味の正しさを推測せず、最終機能からの到達性と
 * producer/consumer の契約が閉じていることだけを機械が保証する。
 */
export function validatePlanBackchain(chain, authoring) {
  failOnShape(chain);
  if (chain.continuity !== undefined && (!Array.isArray(chain.continuity)
    || !chain.continuity.every((entry) => exactRecord(entry, ['task_id', 'policy', 'reason'])
      && isTodoIdentifier(entry.task_id) && ['carry', 'reset', 'retire'].includes(entry.policy)
      && text(entry.reason))
    || new Set(chain.continuity.map(({ task_id: id }) => id)).size !== chain.continuity.length)) {
    fail('continuity_invalid', '/continuity');
  }
  if (!isTodoDigest(chain.chain_digest)
    || chain.chain_digest !== todoSelfDigest(chain, 'chain_digest')) {
    fail('digest_mismatch', '/chain_digest');
  }
  if (!exactRecord(chain.goal, ['purpose', 'outcome', 'acceptance', 'required_feature_ids'])
    || !text(chain.goal.purpose) || !text(chain.goal.outcome) || !text(chain.goal.acceptance)
    || !identifiers(chain.goal.required_feature_ids, { nonempty: true })) {
    fail('goal_invalid', '/goal');
  }
  if (!Array.isArray(chain.features) || chain.features.length === 0) fail('features_invalid', '/features'); // no count cap (ADR 0201); bytes bound it
  const features = new Map();
  for (const [index, feature] of chain.features.entries()) {
    if (!exactRecord(feature, [
      'feature_id', 'capability', 'acceptance', 'requires_feature_ids', 'provider',
    ]) || !isTodoIdentifier(feature.feature_id) || !text(feature.capability)
      || !text(feature.acceptance) || !identifiers(feature.requires_feature_ids)
      || !provider(feature.provider)) fail('feature_invalid', `/features/${index}`);
    if (features.has(feature.feature_id)) fail('feature_duplicate', `/features/${index}/feature_id`);
    features.set(feature.feature_id, feature);
  }
  // 意味の検査(u03p A85)は止めずにfindingsへ集める。形・digest・同一性の検査だけが拒否する。
  const found = [];
  const finding = (reason, pointer, detail = {}) => found.push({ reason, pointer, ...detail });
  for (const [index, feature] of chain.features.entries()) {
    for (const id of feature.requires_feature_ids) {
      if (!features.has(id)) finding('required_feature_missing', `/features/${index}/requires_feature_ids`, {
        feature_id: feature.feature_id, required_feature_id: id,
      });
    }
  }
  const authored = registeredTasks(authoring);
  if (chain.project_id !== authoring.project_id || chain.plan_key !== authoring.plan_key
    || chain.plan_version !== authoring.plan_version) fail('authoring_identity_mismatch', '/authoring_ref');
  if (!Array.isArray(chain.tasks)) fail('tasks_invalid', '/tasks');
  const authoredIds = new Set(authored.map(({ task_id: id }) => id));
  const taskMap = new Map();
  for (const [index, task] of chain.tasks.entries()) {
    if (!exactRecord(task, ['task_id', 'requires_feature_ids', 'provides_feature_ids'])
      || !isTodoIdentifier(task.task_id) || !identifiers(task.requires_feature_ids)
      || !identifiers(task.provides_feature_ids)) {
      fail('task_invalid', `/tasks/${index}`);
    }
    if (!authoredIds.has(task.task_id)) {
      finding('task_invalid', `/tasks/${index}`, { task_id: task.task_id, cause: 'task_not_authored' });
      continue;
    }
    if (task.provides_feature_ids.length === 0) {
      finding('task_invalid', `/tasks/${index}`, { task_id: task.task_id, cause: 'provides_empty' });
    }
    if (taskMap.has(task.task_id)) {
      finding('task_duplicate', `/tasks/${index}/task_id`, { task_id: task.task_id });
      continue;
    }
    taskMap.set(task.task_id, task);
  }
  for (const id of [...authoredIds].filter((candidate) => !taskMap.has(candidate))) {
    finding('task_coverage_missing', '/tasks', { task_id: id });
  }
  for (const [index, task] of chain.tasks.entries()) {
    if (taskMap.get(task.task_id) !== task) continue;
    for (const id of task.provides_feature_ids) {
      const feature = features.get(id);
      if (feature?.provider.kind !== 'task' || feature.provider.task_id !== task.task_id) {
        finding('task_output_provider_mismatch', `/tasks/${index}/provides_feature_ids`, { feature_id: id });
      }
    }
    const supplied = new Set(task.provides_feature_ids);
    const needed = [...new Set(task.provides_feature_ids.flatMap((id) =>
      (features.get(id)?.requires_feature_ids ?? []).filter((required) => !supplied.has(required))))];
    if (needed.some((id) => !task.requires_feature_ids.includes(id))) {
      finding('task_inputs_incomplete', `/tasks/${index}/requires_feature_ids`, {
        expected: needed.sort(), actual: task.requires_feature_ids,
      });
    }
  }
  for (const feature of features.values()) {
    if (feature.provider.kind !== 'task') continue;
    const task = taskMap.get(feature.provider.task_id);
    if (task === undefined || !task.provides_feature_ids.includes(feature.feature_id)) {
      finding('feature_provider_missing', `/features/${feature.feature_id}/provider`, {
        feature_id: feature.feature_id,
      });
    }
  }
  const reached = new Set();
  const visiting = new Set();
  const visit = (id) => {
    if (!features.has(id)) {
      finding('required_feature_missing', '/goal/required_feature_ids', { feature_id: id });
      return;
    }
    if (visiting.has(id)) {
      finding('feature_cycle', `/features/${id}/requires_feature_ids`);
      return;
    }
    if (reached.has(id)) return;
    visiting.add(id);
    const feature = features.get(id);
    for (const required of feature.requires_feature_ids) visit(required);
    if (feature.provider.kind === 'task') {
      for (const required of taskMap.get(feature.provider.task_id)?.requires_feature_ids ?? []) visit(required);
    }
    visiting.delete(id);
    reached.add(id);
  };
  for (const id of chain.goal.required_feature_ids) visit(id);
  if (reached.size !== features.size) {
    finding('orphan_feature', '/features', {
      feature_ids: [...features.keys()].filter((id) => !reached.has(id)).sort(),
    });
  }
  const edges = new Set(authoring.hard_dependencies.map(({ from, to }) =>
    `${from.project_id}/${from.plan_key}/${from.task_id}->${to.project_id}/${to.plan_key}/${to.task_id}`));
  for (const [index, task] of chain.tasks.entries()) {
    if (taskMap.get(task.task_id) !== task) continue;
    for (const id of task.requires_feature_ids) {
      const feature = features.get(id);
      if (feature === undefined) {
        finding('task_input_missing', `/tasks/${index}/requires_feature_ids`, { feature_id: id });
        continue;
      }
      if (feature.provider.kind !== 'task') continue;
      const sourceId = feature.provider.task_id;
      if (sourceId === task.task_id) {
        finding('task_requires_own_output', `/tasks/${index}/requires_feature_ids`);
        continue;
      }
      const edge = `${chain.project_id}/${chain.plan_key}/${sourceId}->${chain.project_id}/${chain.plan_key}/${task.task_id}`;
      if (!edges.has(edge)) finding('dependency_missing', `/tasks/${index}/requires_feature_ids`, {
        feature_id: id, from_task_id: sourceId, to_task_id: task.task_id,
      });
    }
  }
  return { features, tasks: taskMap, findings: sortFindings(found) };
}

/** 決定的な順序(pointer, reason, 正準JSON)で並べ、同一の指摘は1件にする。 */
export function sortFindings(list) {
  const keyed = new Map(list.map((entry) => [canonicalizeTodoArtifact(entry), entry]));
  return [...keyed.entries()].sort(([left, a], [right, b]) =>
    a.pointer.localeCompare(b.pointer) || a.reason.localeCompare(b.reason)
    || (left < right ? -1 : left > right ? 1 : 0)).map(([, entry]) => entry);
}

/** 作業者に下流の用途まで渡す。文の生成は入力済みの定義を転記するだけ。 */
export function backchainTaskMemo(chain, taskId) {
  const features = new Map(chain.features.map((feature) => [feature.feature_id, feature]));
  const task = chain.tasks.find(({ task_id: id }) => id === taskId);
  const lines = [
    '## 機能契約',
    `全体の目的: ${chain.goal.purpose}`,
    `最終ゴール: ${chain.goal.outcome}`,
    `ゴールの受入条件: ${chain.goal.acceptance}`,
    '必要とする機能:',
    ...task.requires_feature_ids.map((id) => {
      const feature = features.get(id);
      if (feature === undefined) return `- ${id}: （機能の定義が無い）`;
      const provider = feature.provider.kind === 'task'
        ? `工程 ${feature.provider.task_id}`
        : feature.provider.kind === 'existing'
          ? `既存機能として申告（参照: ${feature.provider.evidence_ref}）`
          : `未解決（${feature.provider.reason}。確認すること: ${feature.provider.question}）`;
      return `- ${id}: ${feature.capability}（提供元: ${provider}）`;
    }),
    '作る機能:',
    ...task.provides_feature_ids.map((id) => {
      const feature = features.get(id);
      if (feature === undefined) return `- ${id}: （機能の定義が無い）`;
      const consumers = chain.tasks.filter((other) => other.requires_feature_ids.includes(id))
        .map(({ task_id: consumerId }) => consumerId).sort();
      return `- ${id}: ${feature.capability}。受入条件: ${feature.acceptance}。後続: ${consumers.join(', ') || '最終成果'}`;
    }),
  ];
  return lines.join('\n');
}

/**
 * A requirement follows its 前工程: for each lost pair, what `from` provides leaves `to`'s requirements and
 * those of every result `to` provides. Mutates the given feature/task objects (pass copies) and returns the
 * `{task_id, feature_id}` it removed. Providers are read off the feature, so a `from` gone from the plan counts.
 */
export function dropLostRequirements(features, tasks, pairs) {
  const byTask = new Map(tasks.map((task) => [task.task_id, task]));
  const dropped = new Map();
  for (const { from, to } of pairs) {
    const target = byTask.get(to);
    if (target === undefined) continue;
    const gone = new Set(features.filter(({ provider: by }) => by.kind === 'task' && by.task_id === from)
      .map(({ feature_id: id }) => id));
    for (const holder of [target, ...features.filter(({ feature_id: id }) => target.provides_feature_ids.includes(id))]) {
      for (const id of holder.requires_feature_ids.filter((required) => gone.has(required))) {
        dropped.set(`${to}\0${id}`, { task_id: to, feature_id: id });
      }
      holder.requires_feature_ids = holder.requires_feature_ids.filter((required) => !gone.has(required));
    }
  }
  return [...dropped.values()];
}

export function localDesignMemo(memo, chain, taskId) {
  const generated = chain?.tasks.some(({ task_id: id }) => id === taskId)
    ? backchainTaskMemo(chain, taskId) : null;
  const text = memo.trimEnd();
  return generated !== null && text.endsWith(`\n\n${generated}`)
    ? text.slice(0, -generated.length - 2) : text;
}

export function attachBackchainMemos(chain, authoring, { previousChain = null } = {}) {
  const tasks = new Set(chain.tasks.map(({ task_id: id }) => id));
  const amended = {
    ...authoring,
    tasks: authoring.tasks.map((task) => {
      if (!tasks.has(task.task_id)) return task;
      const baseMemo = localDesignMemo(task.design_memo, previousChain, task.task_id);
      const designMemo = `${baseMemo}\n\n${backchainTaskMemo(chain, task.task_id)}`;
      if (!isTodoDesignMemo(designMemo)) fail('design_memo_limit', `/tasks/${task.task_id}/design_memo`);
      return { ...task, design_memo: designMemo };
    }),
  };
  const digestField = 'input_digest';
  amended[digestField] = todoSelfDigest(amended, digestField);
  return amended;
}

export async function readPlanBackchainBinding({ repoRoot, plan }) {
  // An archived plan's folder is under archive/.
  const ref = `${await todoPlanFolderRef(repoRoot, plan.plan_key)}/${plan.plan_version}/backchain.json`;
  const absolute = path.resolve(repoRoot, ref);
  let bytes;
  try {
    const state = await lstat(absolute);
    if (!state.isFile() || state.isSymbolicLink() || state.size > MAX_BINDING_BYTES
      || await realpath(absolute) !== absolute) fail('binding_unsafe', ref);
    bytes = await readFile(absolute);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    if (error instanceof TodoStoreError) throw error;
    fail('binding_unreadable', ref);
  }
  let binding;
  try { binding = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { fail('binding_invalid_json', ref); }
  if (!exactRecord(binding, ['schema', 'plan_digest', 'chain', 'binding_digest'])
    || binding.schema !== BINDING_SCHEMA || binding.plan_digest !== plan.plan_digest
    || !isTodoDigest(binding.binding_digest)
    || binding.binding_digest !== todoSelfDigest(binding, 'binding_digest')) {
    fail('binding_invalid', ref);
  }
  let chain = binding.chain;
  const authoring = {
    schema: CREATE_SCHEMA, project_id: plan.project_id, plan_key: plan.plan_key,
    plan_version: plan.plan_version, tasks: plan.tasks,
    hard_dependencies: plan.hard_dependencies,
  };
  // shortcut: 0.131.0 stored the absolute plan-create path; read it as 'plan-create.json', remove once no such binding remains.
  if (typeof chain?.authoring_ref === 'string' && !isTodoRef(chain.authoring_ref) && /^([/\\]|[A-Za-z]:[/\\])/u.test(chain.authoring_ref)
    && chain.chain_digest === todoSelfDigest(chain, 'chain_digest')) {
    chain = { ...chain, authoring_ref: 'plan-create.json' };
    chain.chain_digest = todoSelfDigest(chain, 'chain_digest');
    validatePlanBackchain(chain, authoring);
    return { ...binding, chain };
  }
  validatePlanBackchain(chain, authoring);
  return binding;
}

export async function readTaskBackchainContext({ repoRoot, plan, taskId }) {
  const binding = await readPlanBackchainBinding({ repoRoot, plan });
  if (binding === null) return null;
  const chain = binding.chain;
  const task = chain.tasks.find(({ task_id: id }) => id === taskId);
  const ref = `.lattice/todo/plans/${plan.plan_key}/${plan.plan_version}/backchain.json`;
  if (task === undefined) fail('binding_task_missing', ref, { task_id: taskId });
  const features = new Map(chain.features.map((feature) => [feature.feature_id, feature]));
  const downstream = chain.tasks.filter((other) => other.task_id !== taskId
    && other.requires_feature_ids.some((id) => task.provides_feature_ids.includes(id)))
    .map(({ task_id: id }) => id).sort();
  const required = task.requires_feature_ids.map((id) => features.get(id)).filter(Boolean);
  return {
    schema: 'lattice.todo_feature_context.v1',
    plan_key: chain.plan_key, plan_version: chain.plan_version,
    goal: chain.goal,
    requires: required,
    provides: task.provides_feature_ids.map((id) => features.get(id)).filter(Boolean),
    downstream_task_ids: downstream,
    unknown_feature_ids: required.filter(({ provider }) => provider.kind === 'unknown')
      .map(({ feature_id: id }) => id),
    chain_digest: chain.chain_digest,
  };
}

function gitRoot(cwd) {
  try {
    return path.resolve(gitSync(['rev-parse', '--show-toplevel'], {
      cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).replace(/\r?\n$/u, ''));
  } catch { fail('repository_unresolved', '/'); }
}

/** null when the repo-relative ref is a readable regular file inside the repo, else unsafe | missing | unreadable. */
export async function existingReferenceProblem(canonicalRoot, ref) {
  const absolute = path.resolve(canonicalRoot, ref);
  if (!absolute.startsWith(`${canonicalRoot}${path.sep}`)) return 'unsafe';
  let state;
  try { state = await lstat(absolute); } catch { return 'missing'; }
  let resolved;
  try { resolved = await realpath(absolute); } catch { return 'unreadable'; }
  return !state.isFile() || state.isSymbolicLink() || !resolved.startsWith(`${canonicalRoot}${path.sep}`)
    ? 'unsafe' : null;
}

/** advisory (a draft): a receipt carried from an earlier version that is gone is reported, never invented or refused. */
async function verifyExistingFeatureReferences(repoRoot, chain, { advisory = false } = {}) {
  const canonicalRoot = await realpath(repoRoot);
  const unresolved = [];
  for (const feature of chain.features) {
    if (feature.provider.kind !== 'existing') continue;
    const problem = await existingReferenceProblem(canonicalRoot, feature.provider.evidence_ref);
    if (problem !== null && advisory) {
      unresolved.push({ reason: 'observation_unresolved', pointer: `/features/${feature.feature_id}/provider`,
        feature_id: feature.feature_id, evidence_ref: feature.provider.evidence_ref, cause: problem, carried: true });
    } else if (problem !== null) {
      fail(`existing_feature_reference_${problem}`, `/features/${feature.feature_id}/provider`, {
        evidence_ref: feature.provider.evidence_ref,
      });
    }
  }
  return unresolved;
}

const DONE_CONDITION_PLAN_SCHEMA = 'lattice.todo_plan.v8';
const SPLIT_PLAN_SCHEMA = 'lattice.todo_plan.v9';
const PURPOSE_PLAN_SCHEMA = 'lattice.todo_plan.v10';
const PURPOSE_CREATE_SCHEMA = 'lattice.plan_create_input.v7';
const BACKCHAIN_PLAN_SCHEMAS = ['lattice.todo_plan.v7', DONE_CONDITION_PLAN_SCHEMA, SPLIT_PLAN_SCHEMA, PURPOSE_PLAN_SCHEMA];

/**
 * authoring（create入力またはplan本体）から後継planの種を作る。
 * 作る版: 先行planがv9、または splitMarks が分割を書くならv9（v8へ戻さない）。v5入力か先行planがv8ならv8、それ以外はv7。
 * v8でdone_conditionを書いていないtask（v4入力）は、先行planの同じtaskの値を引き継ぐ
 * （書き換えも消去もしていないので意味を変えない）。新規taskはnull。
 * v9のfunction_splitは作成者が書けない（ADR 0205 §2）: 先行planの同じtaskの値を引き継ぎ、
 * splitMarks（Map task_id → 印 | null、`todo start` の分割だけが渡す）が上書きする。
 * v10（ADR 0208）: v7入力または先行planがv10ならv10。purposeは入力に書いてあればそれ、無ければ先行planの同じtaskの値、新規はnull
 * （nullは旧planから手つかずで残るtaskだけ。書く入口が先に断る）。
 */
export function planSeed(authoring, predecessorPlanDigest, predecessorPlan = null, splitMarks = null) {
  const marks = splitMarks ?? new Map();
  const v10 = authoring.schema === PURPOSE_CREATE_SCHEMA || authoring.schema === PURPOSE_PLAN_SCHEMA || predecessorPlan?.schema === PURPOSE_PLAN_SCHEMA;
  const v9 = v10 || authoring.schema === SPLIT_PLAN_SCHEMA || predecessorPlan?.schema === SPLIT_PLAN_SCHEMA
    || [...marks.values()].some((mark) => mark !== null);
  const v8 = v9 || authoring.schema === 'lattice.plan_create_input.v5'
    || authoring.schema === DONE_CONDITION_PLAN_SCHEMA
    || predecessorPlan?.schema === DONE_CONDITION_PLAN_SCHEMA;
  const carried = (field) => new Map(['lattice.todo_plan.v8', SPLIT_PLAN_SCHEMA, PURPOSE_PLAN_SCHEMA].includes(predecessorPlan?.schema)
    ? predecessorPlan.tasks.map((task) => [task.task_id, task[field] ?? null]) : []);
  const inherited = carried('done_condition');
  const split = carried('function_split');
  const purposes = carried('purpose');
  return {
    schema: v10 ? PURPOSE_PLAN_SCHEMA : v9 ? SPLIT_PLAN_SCHEMA : v8 ? DONE_CONDITION_PLAN_SCHEMA : 'lattice.todo_plan.v7', project_id: authoring.project_id,
    plan_key: authoring.plan_key, predecessor_plan_digest: predecessorPlanDigest,
    tasks: v8 ? authoring.tasks.map((task) => ({ ...task,
      done_condition: Object.hasOwn(task, 'done_condition')
        ? task.done_condition : inherited.get(task.task_id) ?? null,
      ...(v9 ? { function_split: marks.has(task.task_id) ? marks.get(task.task_id)
        : Object.hasOwn(task, 'function_split') ? task.function_split : split.get(task.task_id) ?? null } : {}),
      ...(v10 ? { purpose: Object.hasOwn(task, 'purpose') && task.purpose !== undefined ? task.purpose : purposes.get(task.task_id) ?? null } : {}) }))
      : authoring.tasks,
    phases: authoring.phases,
    hard_dependencies: authoring.hard_dependencies, joins: authoring.joins,
    phase_accept_dependencies: authoring.phase_accept_dependencies,
  };
}

function featureGraphDigest(chain) {
  return digestTodoArtifact({ goal: chain.goal, features: chain.features, tasks: chain.tasks });
}

export function taskSignature(chain, taskId) {
  const task = chain?.tasks?.find(({ task_id: id }) => id === taskId);
  if (task === undefined) return null;
  const byId = new Map(chain.features.map((feature) => [feature.feature_id, feature]));
  const ids = [...new Set([...task.requires_feature_ids, ...task.provides_feature_ids])].sort();
  return canonicalizeTodoArtifact({
    requires_feature_ids: task.requires_feature_ids,
    provides_feature_ids: task.provides_feature_ids,
    features: ids.map((id) => byId.get(id) ?? null),
  });
}

function incoming(plan, taskId) {
  return canonicalizeTodoArtifact({
    hard: plan.hard_dependencies.filter(({ to }) => to.task_id === taskId),
    phase: plan.phase_accept_dependencies.filter(({ to }) => to.task_id === taskId),
    joins: plan.joins.filter(({ before }) => before.task_id === taskId),
  });
}

function compileTaskMigration(previousPlan, oldChain, desiredSeed, newChain) {
  const desired = new Map(desiredSeed.tasks.map((task) => [task.task_id, task]));
  const decisions = new Map((newChain.continuity ?? []).map((entry) => [entry.task_id, entry]));
  const oldIds = new Set(previousPlan.tasks.map(({ task_id: id }) => id));
  if ([...decisions.keys()].some((id) => !oldIds.has(id))) fail('continuity_task_missing', '/continuity');
  return previousPlan.tasks.map((oldTask) => {
    const id = oldTask.task_id;
    const nextTask = desired.get(id);
    const decision = decisions.get(id);
    if (nextTask === undefined) {
      if (decision !== undefined && decision.policy !== 'retire') {
        fail('continuity_removed_task_mismatch', '/continuity', { task_id: id });
      }
      return { from_task_id: id, to_task_id: 'removed', state_policy: 'removed' };
    }
    if (decision?.policy === 'retire') fail('continuity_live_task_mismatch', '/continuity', { task_id: id });
    // No earlier chain = no earlier contract to compare: absence is not a change (it would reset every task's history).
    const sameContract = oldChain === null || taskSignature(oldChain, id) === taskSignature(newChain, id);
    const sameTask = oldTask.title === nextTask.title && oldTask.lane === nextTask.lane
      && oldTask.phase_id === nextTask.phase_id
      && oldTask.parent_task_id === nextTask.parent_task_id
      && localDesignMemo(oldTask.design_memo, oldChain, id)
        === localDesignMemo(nextTask.design_memo, newChain, id)
      && canonicalizeTodoArtifact(oldTask.compile_binding)
        === canonicalizeTodoArtifact(nextTask.compile_binding)
      && incoming(previousPlan, id) === incoming(desiredSeed, id);
    const carry = decision?.policy === 'carry'
      || (decision === undefined && sameContract && sameTask);
    return { from_task_id: id, to_task_id: id,
      state_policy: carry ? 'carry_reconciled_metadata' : 'reset_pending' };
  // Code-unit order, as validTaskMigration requires (localeCompare misorders mixed-case ids such as T and split-…).
  }).sort((left, right) => (left.from_task_id < right.from_task_id ? -1 : left.from_task_id > right.from_task_id ? 1 : 0));
}

export function compilePhaseMigration(previousPlan, desiredSeed, taskMigration) {
  const nextPhases = new Map(desiredSeed.phases.map((phase) => [phase.phase_id, phase]));
  const oldPhases = new Set(previousPlan.phases.map(({ phase_id: id }) => id));
  const affected = new Set(taskMigration.filter(({ state_policy }) =>
    !['carry', 'carry_reconciled_metadata'].includes(state_policy))
    .map(({ from_task_id: id }) => previousPlan.tasks.find(({ task_id }) => task_id === id)?.phase_id));
  for (const task of desiredSeed.tasks) {
    if (!previousPlan.tasks.some(({ task_id: id }) => id === task.task_id)) affected.add(task.phase_id);
  }
  return [
    ...previousPlan.phases.map((phase) => {
      const next = nextPhases.get(phase.phase_id);
      if (next === undefined) return { from_phase_id: phase.phase_id,
        to_phase_id: 'removed', state_policy: 'removed' };
      const carry = !affected.has(phase.phase_id)
        && canonicalizeTodoArtifact(phase) === canonicalizeTodoArtifact(next);
      return { from_phase_id: phase.phase_id, to_phase_id: phase.phase_id,
        state_policy: carry ? 'carry' : 'reset' };
    }),
    ...desiredSeed.phases.filter(({ phase_id: id }) => !oldPhases.has(id))
      .map(({ phase_id: id }) => ({ from_phase_id: null,
        to_phase_id: id, state_policy: 'reset' })),
  ];
}

export async function compileBackchainRevision({ repoRoot, member, chain, authoring }) {
  if (!BACKCHAIN_PLAN_SCHEMAS.includes(member.plan.schema)) {
    fail('predecessor_plan_schema_unsupported', '/plan_key', {
      actual: member.plan.schema, next_action: 'author_a_new_backchain_plan',
    });
  }
  const previousBinding = await readPlanBackchainBinding({ repoRoot, plan: member.plan });
  const previousChain = previousBinding?.chain ?? null;
  const amended = attachBackchainMemos(chain, authoring, { previousChain });
  const predecessor = {
    plan_digest: member.plan.plan_digest,
    journal_head_digest: member.journal.events.at(-1).event_digest,
    plan_version: member.plan.plan_version,
  };
  const seed = planSeed(amended, predecessor.plan_digest, member.plan);
  const taskMigration = compileTaskMigration(member.plan, previousChain, seed, chain);
  const phaseMigration = compilePhaseMigration(member.plan, seed, taskMigration);
  const version = phaseTodoRevisionPlanVersion({
    projectId: chain.project_id, planKey: chain.plan_key, predecessor,
    desiredPlan: seed, taskMigration, phaseMigration,
    featureGraphDigest: featureGraphDigest(chain),
  });
  const successorChain = { ...chain, plan_version: version, chain_digest: '' };
  successorChain.chain_digest = todoSelfDigest(successorChain, 'chain_digest');
  const desiredPlan = buildTodoPlan({ ...seed, plan_version: version });
  const { findings } = validatePlanBackchain(successorChain, {
    schema: CREATE_SCHEMA, project_id: desiredPlan.project_id,
    plan_key: desiredPlan.plan_key, plan_version: desiredPlan.plan_version,
    tasks: desiredPlan.tasks, hard_dependencies: desiredPlan.hard_dependencies,
  });
  const revision = {
    schema: 'lattice.phase_todo_revision.v4',
    project_id: chain.project_id, plan_key: chain.plan_key,
    predecessor, desired_plan: desiredPlan, task_migration: taskMigration,
    phase_migration: phaseMigration, backchain: successorChain, revision_digest: '',
  };
  revision.revision_digest = todoSelfDigest(revision, 'revision_digest');
  if (!validatePhaseTodoRevision(revision)) {
    fail('revision_invalid', '/revision', { diagnosis: explainPhaseTodoRevision(revision) });
  }
  return { revision, findings };
}

async function activeIntentUnchanged({ repoRoot, member, chain, authoring }) {
  if (!BACKCHAIN_PLAN_SCHEMAS.includes(member.plan.schema)) return false;
  const binding = await readPlanBackchainBinding({ repoRoot, plan: member.plan });
  if (binding === null || featureGraphDigest(binding.chain) !== featureGraphDigest(chain)) return false;
  const amended = attachBackchainMemos(chain, authoring, { previousChain: binding.chain });
  const seed = planSeed(amended, null, member.plan);
  return seed.schema === member.plan.schema && canonicalizeTodoArtifact({
    tasks: seed.tasks, phases: amended.phases,
    hard_dependencies: amended.hard_dependencies, joins: amended.joins,
    phase_accept_dependencies: amended.phase_accept_dependencies,
  }) === canonicalizeTodoArtifact({
    tasks: member.plan.tasks, phases: member.plan.phases,
    hard_dependencies: member.plan.hard_dependencies, joins: member.plan.joins,
    phase_accept_dependencies: member.plan.phase_accept_dependencies,
  });
}

/**
 * 公開前のmemberから、作業中taskごとに最新startの記録者を集める（task_id → actor）。
 * 改訂後のrebind startがこの記録者を保つので、別の席が改訂しても`turn.own`は始めた席に残る（a16）。
 * `taskMigration`が番号を付け替える改訂では、記録者を後継のtask_idへ移す。
 * shortcut: このmemberにstartが無いtask（rebindせずに公開された版で運ばれたもの）は今の席で結び直す。古い版の
 * journalまで遡る必要が出たらStoreの保持版readerを使う。
 */
export function carriedStartActors(member, taskMigration = []) {
  const actors = new Map();
  if (member === null || member === undefined) return actors;
  const inProgress = new Set(member.tasks.filter(({ status }) => status === 'in-progress')
    .map(({ task_id: taskId }) => taskId));
  for (const event of member.journal.events) {
    if (event.kind === 'start' && inProgress.has(event.task_id)) actors.set(event.task_id, event.actor);
  }
  for (const { from_task_id: from, to_task_id: to } of taskMigration) {
    if (from !== to && to !== 'removed' && actors.has(from)) actors.set(to, actors.get(from));
  }
  return actors;
}

export async function rebindCarriedWork({ repoRoot, planKey, env,
  reason = 'ゴール変更後のplan versionへ作業中ToDoを結び直す',
  failureCode = 'BACKCHAIN_REBIND_PENDING', carriedActors = new Map() }) {
  // perf-rebind: one store read for every carried task (was 5 full passes per task through rebindStart).
  const store = await readTodoStore({ repoRoot });
  const member = store.members.find(({ plan }) => plan.plan_key === planKey);
  const rebound = pendingRebinds(member);
  const { rebindCarriedStarts } = await import('./todo-cli.mjs');
  await rebindCarriedStarts({ repoRoot, env, store, planKey, reason,
    tasks: rebound.map((taskId) => ({ task_id: taskId, actor: carriedActors.get(taskId) ?? null })),
    onFailure: (taskId, error) => {
      throw new TodoStoreError(failureCode, 'carried_task_rebind_failed', undefined, {
        task_id: taskId, plan_version: member.plan.plan_version,
        cause_code: error?.code ?? 'unknown',
        next_action: `lattice todo start --plan ${planKey} --task ${taskId} --rebind --reason <text>`,
      });
    } });
  return rebound;
}

const draftOutput = async (report, repoRoot) => (report === null ? {} : { draft: report.summary, draft_findings: report.findings,
  finding_handoff: await findingHandoff({ repoRoot, planKey: report.summary.plan_key, findings: report.findings }) });

export async function runPlanBackchain({ cwd, inputValue = null, inputRef = null, draftRef = null, stdout, dryRun = false, env = process.env }) {
  const repoRoot = gitRoot(cwd);
  const loadStore = async () => {
    try {
      await lstat(path.join(repoRoot, '.lattice', 'todo', 'manifest.json'));
      return await readTodoStore({ repoRoot });
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      return null;
    }
  };
  let chain;
  let authoring;
  let store;
  let draftReport = null;
  // The seat's structured-input route passes JSON through --input: a draft is recognized by its schema.
  let given = inputValue ?? (draftRef !== null ? await readAuthoringJsonFile(repoRoot, draftRef, { invalidCode: 'PLAN_BACKCHAIN_INVALID' }) : null);
  if (given === null) {
    given = await readAuthoringJsonFile(repoRoot, inputRef, { invalidCode: 'PLAN_BACKCHAIN_INVALID' });
    if (given?.schema === 'lattice.plan_draft.v1') draftRef = inputRef; else draftRef = null;
  }
  if (draftRef !== null) {
    const draft = given;
    store = await loadStore();
    const { compilePlanDraft } = await import('./plan-draft.mjs');
    ({ chain, authoring, report: draftReport } = await compilePlanDraft({
      repoRoot, draft, draftRef, store, env,
      member: store?.members.find(({ plan }) => plan.plan_key === draft?.plan_key) ?? null,
    }));
  } else {
    chain = given;
    failOnShape(chain);
    const completed = completeCreateInput(await readAuthoringJsonFile(repoRoot, chain.authoring_ref, {
      invalidCode: 'PLAN_BACKCHAIN_INVALID',
    }), { env, now: new Date() });
    // Owner decision 2026-12-13: the authoring file states each task's kind; omission no longer defaults to "task".
    const unkinded = (Array.isArray(completed?.tasks) ? completed.tasks : []).findIndex((task) => !isTodoTaskKind(task?.kind));
    if (unkinded >= 0) {
      fail('authoring_task_kind_required', `/authoring_ref/tasks/${unkinded}/kind`, { expected: ['task', 'bug'],
        next_action: 'Set the task kind in the authoring file to "task" (normal work) or "bug" (bug, incident, rejection or vulnerability fix).' });
    }
    authoring = dropDefaultTaskKinds(completed);
    store = await loadStore();
  }
  const { findings: allFindings } = validatePlanBackchain(chain, authoring);
  // A draft over a legacy plan declares only the branch it touches; tasks elsewhere are unassessed, not missing.
  const featureChainFindings = draftReport === null ? allFindings
    : allFindings.filter(({ reason }) => reason !== 'task_coverage_missing');
  const carriedGaps = await verifyExistingFeatureReferences(repoRoot, chain, { advisory: draftReport !== null });
  if (carriedGaps.length > 0) draftReport.findings = sortFindings([...draftReport.findings, ...carriedGaps]);
  let member = null;
  if (store !== null) {
    if (store.project_id !== chain.project_id) fail('project_id_mismatch', '/project_id');
    member = store.members.find(({ plan }) => plan.plan_key === chain.plan_key) ?? null;
  }
  // ADR 0208: a v7 authoring input states a purpose on every new or edited task (a task carried untouched from a legacy plan keeps null).
  if (authoring.schema === PURPOSE_CREATE_SCHEMA) {
    assertRevisionPurposes(member?.plan ?? null, authoring.tasks, (index) => `/authoring_ref/tasks/${index}/purpose`);
  }
  if (member === null && (chain.continuity?.length ?? 0) > 0) {
    fail('continuity_without_predecessor', '/continuity');
  }
  const unchanged = member !== null && await activeIntentUnchanged({
    repoRoot, member, chain, authoring,
  });
  const revision = member === null || unchanged ? null
    : (await compileBackchainRevision({ repoRoot, member, chain, authoring })).revision;
  const amended = revision === null ? attachBackchainMemos(chain, authoring) : null;
  if (!unchanged && revision === null) {
    try { buildTodoPlan({ ...planSeed(amended, null), plan_version: chain.plan_version }); }
    catch { fail('authoring_plan_invalid', '/authoring_ref'); }
  }
  // A finished chain revised through --input gets the same cut-off advisory; a draft already carries draft_findings + handoff.
  const editAdvice = draftReport === null && revision !== null
    ? Object.fromEntries([['advice', await planEditAdvice({ repoRoot, before: member.plan, after: revision.desired_plan, states: member.tasks })]].filter(([, v]) => v !== null)) : {};
  const unknownFeatureIds = chain.features.filter(({ provider: source }) => source.kind === 'unknown')
    .map(({ feature_id: id }) => id).sort();
  if (dryRun) {
    const checked = {
      schema: 'lattice.plan_backchain_check.v1', valid: true,
      validation_scope: 'feature_chain_and_plan_shape',
      project_id: chain.project_id, plan_key: chain.plan_key,
      task_count: chain.tasks.length, feature_count: chain.features.length,
      unknown_feature_ids: unknownFeatureIds, chain_digest: chain.chain_digest,
      operation: unchanged ? 'unchanged' : revision !== null ? 'revise'
        : store === null ? 'create' : 'add',
      task_migration: revision?.task_migration ?? null,
      feature_chain_findings: featureChainFindings,
      ...await draftOutput(draftReport, repoRoot),
      ...backchainPurposeChains(revision?.desired_plan ?? (unchanged ? member.plan : buildTodoPlan({ ...planSeed(amended, null), plan_version: chain.plan_version })), draftReport),
      ...editAdvice,
      result_digest: '',
    };
    checked.result_digest = todoSelfDigest(checked, 'result_digest');
    stdout.write(`${JSON.stringify(checked)}\n`);
    return 0;
  }
  const addedTasks = revision ? draftReport?.added ?? [] : [];
  const noted = addedTasks.filter(({ reason }) => reason !== null);
  if (unchanged || revision || store) planEffects({ member, revision, unchanged, notes: noted,
    declarations: addedTasks.filter((row) => row.owns != null || row.reads != null) });
  let created;
  let effectiveChain = chain;
  if (unchanged) {
    const binding = await readPlanBackchainBinding({ repoRoot, plan: member.plan });
    effectiveChain = binding.chain;
    created = { schema: 'lattice.plan_backchain_unchanged.v1',
      plan_key: member.plan.plan_key, plan_version: member.plan.plan_version,
      plan_digest: member.plan.plan_digest };
  } else if (revision !== null) {
    created = await applyPhaseTodoRevision({
      ...publication('plan'),
      repoRoot, writer: createTodoStoreWriter({ caller: 'g5-authoring' }),
      revision, actor: authoring.actor, recordedAt: new Date().toISOString(),
    });
    effectiveChain = revision.backchain;
    // The reason of each added task is recorded as the plan note the retired `todo add` wrote (todo-revision-note).
    if (noted.length > 0) {
      const { todoAddNoteBody } = await import('./todo-revision-note.mjs');
      await (await import('./plan-revise.mjs')).appendRevisionHistoryNotes({ repoRoot, revision, actor: authoring.actor,
        notes: noted.map(({ task_id: id, reason }) => ({ scope: 'plan', task_id: id, body: todoAddNoteBody(id, reason) })) });
    }
  } else if (store === null) {
    const { runPlanCreate } = await import('./project-cli.mjs');
    let output = '';
    await runPlanCreate({ cwd: repoRoot, inputRef: chain.authoring_ref,
      inputValue: declareTaskKinds(amended), featureChain: chain,
      stdout: { write(value) { output += value; } } });
    created = JSON.parse(output);
  } else {
    const plan = buildTodoPlan({
      ...planSeed(amended, null), plan_version: chain.plan_version,
    });
    const addedStore = await appendAuthoredTodoPlan({
      ...publication('plan'),
      repoRoot, writer: createTodoStoreWriter({ caller: 'g5-authoring' }),
      plan, genesis: { actor: authoring.actor, recorded_at: authoring.recorded_at,
        provenance: null }, featureChain: chain,
    });
    const added = addedStore.members.find(({ plan: candidate }) => candidate.plan_key === plan.plan_key);
    created = {
      schema: 'lattice.plan_backchain_add_result.v1',
      plan_key: added.plan.plan_key, plan_version: added.plan.plan_version,
      plan_digest: added.plan.plan_digest,
    };
  }
  const reboundTaskIds = unchanged || revision !== null
    ? await rebindCarriedWork({ repoRoot, planKey: chain.plan_key, env,
      carriedActors: carriedStartActors(member) }) : [];
  // ADR 0204: the functions each added task changes are declared once, as `todo add` did (a failure never undoes the plan).
  // One at a time: every declaration writes the plan's relations store under one .write.lock, so parallel ones refuse each other.
  let declarations = null;
  if (revision !== null && (draftReport?.added.length ?? 0) > 0) {
    const { declareOnAdd } = await import('./todo-cli.mjs');
    declarations = {};
    for (const { task_id: id, title, design_memo: memo, owns, reads } of draftReport.added) {
      declarations[id] = await declareOnAdd({ repoRoot, planKey: chain.plan_key, taskId: id,
        flags: { title, 'design-memo': memo,
          owns: Array.isArray(owns) ? owns.join(',') : owns, reads: Array.isArray(reads) ? reads.join(',') : reads } });
    }
  }
  const finalStore = await readTodoStore({ repoRoot });
  const finalMember = finalStore.members.find(({ plan }) => plan.plan_key === chain.plan_key);
  const result = {
    schema: 'lattice.plan_backchain_result.v1',
    project_id: chain.project_id, plan_key: chain.plan_key,
    plan_version: created.plan_version, plan_digest: created.plan_digest ?? null,
    feature_count: chain.features.length, task_count: chain.tasks.length,
    unknown_feature_ids: unknownFeatureIds,
    chain_digest: effectiveChain.chain_digest, authoring_result: created,
    rebound_task_ids: reboundTaskIds,
    feature_chain_findings: featureChainFindings,
    ...await draftOutput(draftReport, repoRoot),
    ...backchainPurposeChains(finalMember.plan, draftReport),
    ...(declarations === null ? {} : { declarations }),
    ...editAdvice,
    operation: unchanged ? 'unchanged' : revision !== null ? 'revise'
      : store === null ? 'create' : 'add',
    journal_head_digest: finalMember.journal.events.at(-1).event_digest,
    result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  stdout.write(`${JSON.stringify(result)}\n`);
  return 0;
}

/** ADR 0208: purpose_chains of the tasks a draft adds (every root of an --input plan) down to the goal task, v10 plans only. */
function backchainPurposeChains(plan, draftReport) {
  if (plan.schema !== PURPOSE_PLAN_SCHEMA) return {};
  const added = draftReport?.summary.added_task_ids;
  return { purpose_chains: added === undefined ? derivePurposeChainRoots(plan) : derivePurposeChains(plan, added) };
}

/**
 * F8: `plan create` input with an optional top-level `goal` {purpose, outcome, acceptance, required_task_ids?}.
 * Returns the input without `goal` plus the standard feature chain that binds it (one feature per task, provided by that task,
 * requiring the features of its in-plan prerequisites), so `plan show` exposes the goal and no `goal_not_declared` fires.
 * Without `goal` the input comes back untouched with `chain: null`.
 */
export function splitCreateGoal(given, authoringRef) {
  if (given === null || typeof given !== 'object' || !('goal' in given)) return { input: given, goal: null };
  const { goal, ...input } = given;
  const bad = (pointer, expected) => { throw new TodoStoreError('INPUT_INVALID', 'plan_create_goal_invalid', undefined, {
    pointer, expected, actual: goal ?? null,
    next_action: 'Write goal as {"purpose": "...", "outcome": "...", "acceptance": "...", "required_task_ids": ["<task_id>"]}; required_task_ids is optional (default: the plan\'s final tasks).' }); };
  if (!exactRecord(goal, ['purpose', 'outcome', 'acceptance']) && !exactRecord(goal, ['purpose', 'outcome', 'acceptance', 'required_task_ids'])) bad('/goal', 'object');
  for (const key of ['purpose', 'outcome', 'acceptance']) if (!text(goal[key])) bad(`/goal/${key}`, 'non-blank text');
  const tasks = Array.isArray(input.tasks) ? input.tasks.filter((task) => isTodoIdentifier(task?.task_id)) : [];
  const ids = new Set(tasks.map(({ task_id: id }) => id));
  if (goal.required_task_ids !== undefined && (!identifiers(goal.required_task_ids, { nonempty: true }) || !goal.required_task_ids.every((id) => ids.has(id)))) {
    bad('/goal/required_task_ids', 'unique task_ids of this plan');
  }
  const requires = new Map(tasks.map(({ task_id: id }) => [id, new Set()]));
  const mine = (ref) => ref?.plan_key === undefined || ref.plan_key === input.plan_key;
  for (const { from, to } of input.hard_dependencies ?? []) if (mine(from) && mine(to) && requires.has(to?.task_id) && ids.has(from?.task_id)) requires.get(to.task_id).add(from.task_id);
  for (const { before, after } of input.joins ?? []) {
    if (!mine(before) || !requires.has(before?.task_id)) continue;
    for (const ref of after ?? []) if (mine(ref) && ids.has(ref?.task_id)) requires.get(before.task_id).add(ref.task_id);
  }
  const waited = new Set([...requires.values()].flatMap((set) => [...set]));
  const required = goal.required_task_ids ?? [...ids].filter((id) => !waited.has(id)).sort();
  const sorted = [...ids].sort();
  const chain = { schema: BACKCHAIN_SCHEMA, authoring_ref: isTodoRef(authoringRef) ? authoringRef : 'plan-create.json', project_id: input.project_id, plan_key: input.plan_key,
    plan_version: input.plan_version,
    goal: { purpose: goal.purpose, outcome: goal.outcome, acceptance: goal.acceptance, required_feature_ids: required.map((id) => `f-${id}`) },
    features: sorted.map((id) => {
      const task = tasks.find(({ task_id: other }) => other === id);
      return { feature_id: `f-${id}`, capability: String(task.title ?? id), acceptance: String(task.done_condition ?? task.purpose ?? task.title ?? id),
        requires_feature_ids: [...requires.get(id)].sort().map((from) => `f-${from}`), provider: { kind: 'task', task_id: id } };
    }),
    tasks: sorted.map((id) => ({ task_id: id, requires_feature_ids: [...requires.get(id)].sort().map((from) => `f-${from}`), provides_feature_ids: [`f-${id}`] })),
    chain_digest: '' };
  chain.chain_digest = todoSelfDigest(chain, 'chain_digest');
  return { input, goal: chain };
}

/** `plan backchain --template [--plan K]`: the draft skeleton, seeded from the active plan when one is named. */
export async function runPlanBackchainTemplate({ cwd, planKey = null, stdout }) {
  const repoRoot = gitRoot(cwd);
  let store = null;
  try {
    await lstat(path.join(repoRoot, '.lattice', 'todo', 'manifest.json'));
    store = await readTodoStore({ repoRoot });
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  const member = planKey === null ? null : store?.members.find(({ plan }) => plan.plan_key === planKey) ?? null;
  if (planKey !== null && member === null) {
    fail('plan_not_active', '/plan', { plan_key: planKey, next_action: 'Run lattice todo status --json to list the active plan keys.' });
  }
  const { draftTemplate } = await import('./plan-draft.mjs');
  stdout.write(`${JSON.stringify(await draftTemplate({ repoRoot, member, store }))}\n`);
  return 0;
}

export async function backchainSchema() {
  return JSON.parse(await readFile(new URL('../docs/schemas/lattice.plan_backchain.v1.schema.json', import.meta.url), 'utf8'));
}
