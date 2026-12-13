// Store operations: admit, publish, settle and read todo operations.
// Part of the Store split (Issue #350); src/todo-store.mjs re-exports the public surface.
import { fsyncDirectory } from './fs-dir-sync.mjs';
import { sha256Bytes } from './hash-chain.mjs';
import { LOCK_WAIT_MS, transactionHoldsLock, withStoreLock } from './store-lock.mjs';
import { canonicalizeTodoArtifact, exactRecord, isTodoDigest, isTodoIdentifier, isTodoRef, validateTodoManifest, validateTodoPlan } from './todo-contracts.mjs';
import { validatePhaseTodoRevision, validateTodoRevision } from './todo-revision.mjs';
import { randomBytes } from 'node:crypto';
import { link, lstat, mkdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { MANIFEST_REF, STORE_ROOT_REF, atomicWrite, fail, protocolStage } from './todo-store-base.mjs';
import { canonicalLine, pathState, readArtifact, readJournal, readPlanScopedJournal } from './todo-store-journal.mjs';
import { readRetainedVersion } from './todo-store-retained.mjs';
import { readTodoWitnessSet } from './todo-store-witness.mjs';

// L20. Only the admitting process owns the capability, never an ID supplied by a caller.
const operationHandles = new WeakMap();
const operationDomains = ['todo', 'notes'];
const operationSchema = 'lattice.todo_operation.v1';
const sameOperationValue = (a, b) => canonicalizeTodoArtifact(a) === canonicalizeTodoArtifact(b);

export function requireOperation(ok) {
  if (!ok) throw new TypeError('Invalid Todo operation evidence');
}

function operationKey({ projectId, actor, operationId }) {
  requireOperation(isTodoIdentifier(projectId) && typeof actor === 'string' && actor.length > 0
    && typeof operationId === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(operationId));
  return sha256Bytes(canonicalLine([projectId, actor, operationId]));
}

function operationFile(root, key) {
  requireOperation(/^(?:[a-f0-9]{64}|(?:notes|todo)\.pending)$/u.test(key));
  return path.join(root, '.lattice', 'operations', key + '.json');
}

async function operationDirectory(root, create) {
  let dir = root;
  for (const name of ['.lattice', 'operations']) {
    const parent = dir;
    dir = path.join(dir, name);
    if (create) {
      try { await mkdir(dir, { mode: 0o700 }); await fsyncDirectory(parent); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
    const state = await lstat(dir).catch((error) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!state) return false;
    if (name === '.lattice' && !state.isDirectory()) fail('STORE_INCONSISTENT', 'unsafe_lattice_root');
    requireOperation(state.isDirectory());
  }
  return true;
}

async function readOperationFile(root, key) {
  const file = operationFile(root, key);
  try {
    requireOperation((await lstat(file)).isFile());
    const bytes = await readFile(file);
    const { digest, ...value } = JSON.parse(bytes);
    requireOperation(value.schema === operationSchema && digest === sha256Bytes(canonicalLine(value))
      && bytes.equals(canonicalLine({ ...value, digest })));
    if (key.endsWith('.pending')) {
      requireOperation(value.domain + '.pending' === key && isTodoDigest(value.key)
        && isTodoRef(value.ref) && value.ref.startsWith(STORE_ROOT_REF + '/'));
    } else {
      requireOperation(operationKey(value) === key && Array.isArray(value.requiredEffects)
        && Array.isArray(value.completedEffects) && value.binding === sha256Bytes(canonicalLine([key, value.invocationId, value.fingerprint])));
      if (value.requiredEffects.length) checkEffects(value.requiredEffects);
      checkCompleted(value.requiredEffects, value.completedEffects);
    }
    return value;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function saveOperation(root, key, value) {
  return atomicWrite(operationFile(root, key), canonicalLine({ ...value, digest: sha256Bytes(canonicalLine(value)) }));
}

async function proofImage(root, ref) {
  const state = await pathState(root, ref, 'STORE_INCONSISTENT', { missing: true });
  return state === null ? null : sha256Bytes(await readFile(state.absolute));
}

function checkCompleted(required, completed) {
  requireOperation(new Set(completed.map((entry) => entry.id)).size === completed.length);
  for (const { id, reference } of completed) {
    const effect = required.find((e) => e.id === id);
    requireOperation(effect && effect.kind === reference.kind && effect.action === reference.action
      && sameOperationValue(effect.targets, reference.targets) && reference.planKey === effect.targets[0].planKey
      && isTodoIdentifier(reference.planVersion));
  }
}

async function projectOperationSlot(root, record, slot) {
  checkCompleted(record.requiredEffects, slot.entries);
  requireOperation(slot.binding === record.binding);
  const image = await proofImage(root, slot.ref);
  if (image === slot.before) return record;
  requireOperation(image === slot.after);
  const completed = [...record.completedEffects];
  for (const entry of slot.entries) {
    const existing = completed.find(({ id }) => id === entry.id);
    if (existing) requireOperation(sameOperationValue(existing, entry));
    else completed.push(entry);
  }
  return { ...record, completedEffects: completed };
}

// Called under the corresponding domain lock, before even an unscoped writer can replace the postimage.
export async function settleTodoOperation(root, domain, options) {
  const name = domain + '.pending';
  if (!await operationDirectory(root, false)) return;
  const slot = await readOperationFile(root, name);
  if (!slot) return;
  const record = await readOperationFile(root, slot.key);
  const next = await projectOperationSlot(root, record, slot);
  if (next !== record) {
    await saveOperation(root, slot.key, next);
    if (options) await protocolStage(options, 'operation_folded');
  }
  const file = operationFile(root, name);
  await rm(file);
  await fsyncDirectory(path.dirname(file));
}

export async function operationManifest(root) {
  return readArtifact(root, MANIFEST_REF, {
    code: 'STORE_INCONSISTENT', validate: validateTodoManifest, missing: true,
  });
}

async function verifyOperationReference(root, manifest, ref) {
  const { planKey, planVersion, kind } = ref;
  const member = manifest.members.find((item) => item.plan_key === planKey);
  if (!member) return false;
  const base = STORE_ROOT_REF + '/plans/' + planKey;
  const active = await readArtifact(root, member.plan_ref, { code: 'STORE_INCONSISTENT', validate: validateTodoPlan });
  requireOperation(active.plan_version === member.active_plan_version && active.project_id === manifest.project_id
    && active.plan_key === planKey);
  const cache = new Map();
  let plan = active;
  const seen = new Set();
  while (!seen.has(plan.plan_version)) {
    seen.add(plan.plan_version);
    if (plan.plan_version === planVersion) break;
    const revision = plan === active ? await readArtifact(root, base + '/' + plan.plan_version + '/revision.json', {
      code: 'STORE_INCONSISTENT', validate: (v) => validatePhaseTodoRevision(v) || validateTodoRevision(v),
    }) : cache.get(plan.plan_version)?.revision;
    const previous = await readRetainedVersion(root, base, revision.predecessor.plan_version, active, cache);
    requireOperation(previous?.plan.plan_digest === plan.predecessor_plan_digest);
    plan = previous.plan;
  }
  if (plan.plan_version !== planVersion) return false;
  if (kind === 'witness') return isTodoDigest(ref.artifact_digest);
  if (kind === 'note') {
    const { readTodoNoteEvents } = await import('./todo-note-store.mjs');
    const { events } = await readTodoNoteEvents({ repoRoot: root, planKey, scope: ref.scope });
    const event = events[ref.sequence - 1];
    return event?.event_digest === ref.event_digest && event.plan_version === planVersion
      && event.task_id === (ref.taskId ?? null);
  }
  const journal = base + '/' + planVersion + '/journal/active.jsonl';
  if (kind === 'plan') {
    if (plan.plan_digest !== ref.plan_digest) return false;
    const genesis = (await readJournal(root, journal)).events[0];
    return genesis.revision_digest === ref.revision_digest || (!ref.revision_digest && !genesis.revision_digest);
  }
  const ledger = ref.action.startsWith('todo predecessor ');
  const { events } = await (ledger ? readPlanScopedJournal : readJournal)(root, journal);
  return events[ref.sequence]?.event_digest === ref.event_digest;
}

export async function readTodoOperation(scope) {
  const { projectId, actor, operationId } = scope;
  const root = path.resolve(scope.repoRoot);
  const key = operationKey(scope);
  const receipt = { schema: 'lattice.operation_receipt.v1', projectId, actor, operationId,
    invocationId: null, fingerprint: null, status: 'unknown', reference: null,
    requiredEffects: [], completedEffects: [] };
  try {
    if (!await operationDirectory(root, false)) return receipt;
    const original = await readOperationFile(root, key);
    if (!original) return receipt;
    const manifest = await operationManifest(root).catch(() => undefined);
    if (manifest && manifest.project_id !== projectId) return receipt;
    const { invocationId, fingerprint, requiredEffects } = original;
    Object.assign(receipt, { invocationId, fingerprint, requiredEffects });
    if (manifest === undefined) return receipt;
    const slots = () => Promise.all(operationDomains.map((domain) => readOperationFile(root, domain + '.pending')));
    const before = await slots();
    let record = original;
    for (const slot of before) {
      if (slot?.key === key) record = await projectOperationSlot(root, record, slot);
    }
    const verified = [];
    for (const effect of requiredEffects) {
      const entry = record.completedEffects.find(({ id }) => id === effect.id);
      if (entry && await verifyOperationReference(root, manifest, entry.reference).catch(() => false)) verified.push(entry);
    }
    if (!sameOperationValue(before, await slots()) || !sameOperationValue(original, await readOperationFile(root, key))
      || !sameOperationValue(manifest, await operationManifest(root))) return receipt;
    receipt.completedEffects = verified;
    receipt.reference = verified.find(({ id }) => id === requiredEffects[0]?.id)?.reference ?? null;
    if (receipt.reference && verified.length === requiredEffects.length) receipt.status = 'committed';
    else if (!requiredEffects.length && ['refused', 'noop'].includes(record.terminal)) receipt.status = record.terminal;
  } catch { /* Missing or damaged evidence is an observation of unknown outcome. */ }
  return receipt;
}

export async function admitTodoOperation(scope, { invocationId, fingerprint }) {
  const key = operationKey(scope);
  const root = path.resolve(scope.repoRoot);
  requireOperation(!transactionHoldsLock(path.join(root, '.lattice', '.operation.lock')));
  requireOperation(typeof invocationId === 'string' && invocationId.length > 0
    && typeof fingerprint === 'string' && /^v1:[a-f0-9]{64}$/u.test(fingerprint));
  await operationDirectory(root, true);
  const manifest = await operationManifest(root);
  requireOperation(!manifest || manifest.project_id === scope.projectId);
  const { projectId, actor, operationId } = scope;
  const identity = { repoRoot: root, projectId, actor, operationId };
  const binding = sha256Bytes(canonicalLine([key, invocationId, fingerprint]));
  const file = operationFile(root, key);
  const temporary = file + '.' + randomBytes(16).toString('hex') + '.tmp';
  const record = { schema: operationSchema, projectId, actor, operationId, binding, invocationId,
    fingerprint, requiredEffects: [], completedEffects: [], terminal: null };
  let handle = null;
  try {
    await atomicWrite(temporary, canonicalLine({ ...record, digest: sha256Bytes(canonicalLine(record)) }));
    try {
      await link(temporary, file);
      await fsyncDirectory(path.dirname(file));
      handle = Object.freeze({});
      operationHandles.set(handle, { root, key, identity, binding, busy: false });
    } catch (error) { if (error.code !== 'EEXIST') throw error; }
  } finally { await rm(temporary, { force: true }); }
  const receipt = await readTodoOperation(identity);
  if (receipt.fingerprint !== null && receipt.fingerprint !== fingerprint) receipt.status = 'collision';
  return { handle, receipt };
}

export async function finishTodoOperation(handle, outcome) {
  const state = operationHandles.get(handle);
  requireOperation(state && !state.busy && ['committed', 'incomplete', 'refused', 'noop'].includes(outcome));
  operationHandles.delete(handle);
  const { root, key, identity } = state;
  const record = await readOperationFile(root, key);
  requireOperation(record.binding === state.binding);
  if (!record.requiredEffects.length && ['refused', 'noop'].includes(outcome)) {
    await saveOperation(root, key, { ...record, terminal: outcome });
  }
  return readTodoOperation(identity);
}

function checkEffects(effects) {
  requireOperation(Array.isArray(effects) && effects.length && new Set(effects.map((e) => e.id)).size === effects.length);
  for (const e of effects) {
    requireOperation(exactRecord(e, ['id', 'kind', 'action', 'targets']) && typeof e.id === 'string'
      && /^(?:primary|(?:history|rebind|declaration):[0-9]+)$/u.test(e.id)
      && ['note', 'event', 'plan', 'witness'].includes(e.kind)
      && ['todo note', 'todo start', 'todo done', 'todo retire', 'todo retract', 'todo predecessor add',
        'todo predecessor remove', 'plan create', 'plan backchain', 'history', 'rebind', 'declare'].includes(e.action)
      && Array.isArray(e.targets) && e.targets.length && e.targets.every((t) =>
        exactRecord(t, ['role', 'planKey', 'taskId']) && isTodoIdentifier(t.planKey)
        && (t.role === 'plan' ? t.taskId === null
          : ['task', 'successor', 'predecessor', 'final'].includes(t.role) && isTodoIdentifier(t.taskId))));
  }
}

export async function withTodoOperation(options, write, bootstrap = false) {
  const input = options.operation;
  if (input === undefined && !bootstrap) return write(options);
  const root = path.resolve(options.repoRoot ?? process.cwd());
  if (input === undefined && !await operationDirectory(root, false)) return write(options);
  const state = operationHandles.get(input?.handle);
  const lockPath = path.join(root, '.lattice', '.operation.lock');
  if (input !== undefined) {
    requireOperation(state && state.root === root && !state.busy && !transactionHoldsLock(lockPath));
    const requiredEffects = structuredClone(input.requiredEffects);
    checkEffects(requiredEffects);
    requireOperation((input.effectIds !== undefined) === Array.isArray(options.notes));
    const ids = input.effectIds ?? [input.effectId];
    requireOperation(Array.isArray(ids) && ids.length && new Set(ids).size === ids.length
      && ids.every((id) => requiredEffects.some((e) => e.id === id)));
    if (input.effectIds !== undefined) requireOperation(ids.length === options.notes.length && input.effectId === undefined);
    options = { ...options, operation: { ...input, requiredEffects, effectIds: [...ids] } };
    state.busy = true;
  }
  try {
    return await withStoreLock({ lockPath, waitMs: LOCK_WAIT_MS, createParent: false }, async (assertHeld) => {
      if (bootstrap && !await operationManifest(root)) await settleTodoOperation(root, 'todo');
      if (state) {
        state.assertHeld = assertHeld;
        const pending = await Promise.all(operationDomains.map((d) => readOperationFile(root, d + '.pending')));
        requireOperation(!pending.some((slot) => slot?.key === state.key));
        const record = await readOperationFile(root, state.key);
        requireOperation(record?.binding === state.binding && !record.terminal
          && (!record.requiredEffects.length || sameOperationValue(record.requiredEffects, options.operation.requiredEffects)));
      }
      return write(options);
    });
  } finally { if (state) state.busy = false; }
}

function proofEntry(effect, kind, item, edge) {
  const { id, action, targets } = effect;
  const first = targets[0];
  requireOperation(effect.kind === kind && first.planKey === item.plan_key);
  const reference = { kind, action, targets, planKey: item.plan_key, planVersion: item.plan_version };
  if (kind === 'plan') {
    requireOperation(['plan create', 'plan backchain', 'todo start', 'todo predecessor add', 'todo predecessor remove'].includes(action));
    for (const target of targets) {
      if (target.taskId && target.planKey === item.plan_key) requireOperation(item.tasks.some((t) => t.task_id === target.taskId));
    }
    reference.plan_digest = item.plan_digest;
    if (item.revision_digest) reference.revision_digest = item.revision_digest;
  } else if (kind === 'witness') {
    requireOperation(action === 'declare' && Object.hasOwn(item.manual_witness, first.taskId));
    reference.taskId = first.taskId;
    reference.artifact_digest = item.witness_set_digest;
  } else {
    reference.sequence = item.sequence;
    reference.event_digest = item.event_digest;
    if (kind === 'note') {
      requireOperation(['todo note', 'history'].includes(action) && targets.length === 1 && first.taskId === item.task_id);
      reference.scope = item.task_id === null ? 'plan' : 'task';
      if (item.task_id !== null) reference.taskId = item.task_id;
    } else if (edge) {
      const { from, to } = edge;
      requireOperation(action === (item.kind === 'cross_plan_dependency' ? 'todo predecessor add' : 'todo predecessor remove')
        && sameOperationValue(targets, [
          { role: 'successor', planKey: to.plan_key, taskId: to.task_id },
          { role: 'predecessor', planKey: from.plan_key, taskId: from.task_id },
        ]));
    } else {
      const expected = { 'todo start': 'start', 'todo done': 'done', 'todo retire': 'retire',
        'todo retract': 'start_retracted', rebind: 'start' };
      requireOperation(expected[action] === item.kind && first.taskId === item.task_id && targets.length === 1
        && (action === 'rebind') === (item.payload.start_mode === 'rebind'));
    }
  }
  return { id, reference };
}

export async function publishTodoOperation(options, absolute, bytes, kind, items, {
  indices = [0], edge, publish = () => atomicWrite(absolute, bytes),
} = {}) {
  const operation = options.operation;
  if (operation === undefined) return publish();
  const { handle, requiredEffects, effectIds } = operation;
  const state = operationHandles.get(handle);
  requireOperation(state?.busy && state.root === path.resolve(options.repoRoot ?? process.cwd()));
  const { root, key, binding } = state;
  const domain = kind === 'note' ? 'notes' : 'todo';
  const name = domain + '.pending';
  const record = await readOperationFile(root, key);
  requireOperation(record.binding === binding && !record.terminal && !await readOperationFile(root, name));
  const entries = indices.map((index) => {
    const id = effectIds[index];
    requireOperation(items[index].project_id === record.projectId && !record.completedEffects.some((e) => e.id === id));
    return proofEntry(requiredEffects.find((e) => e.id === id), kind, items[index], edge);
  });
  const ref = path.relative(root, absolute).split(path.sep).join('/');
  if (kind === 'plan' && entries[0].reference.action.startsWith('todo predecessor ')) {
    const { action, targets } = entries[0].reference;
    const [to, from] = targets;
    requireOperation(targets.length === 2 && to.role === 'successor' && from.role === 'predecessor'
      && from.planKey === to.planKey);
    const previous = await readArtifact(root, STORE_ROOT_REF + '/plans/' + to.planKey + '/'
      + options.revision.predecessor.plan_version + '/plan.json', { code: 'STORE_INCONSISTENT', validate: validateTodoPlan });
    const hasEdge = (plan) => plan.hard_dependencies.some((e) => e.from.task_id === from.taskId && e.to.task_id === to.taskId);
    requireOperation(hasEdge(previous) !== hasEdge(items[0]) && hasEdge(items[0]) === (action === 'todo predecessor add'));
  }
  if (kind === 'note' || kind === 'witness') {
    const manifest = await operationManifest(root);
    const member = manifest.members.find((m) => m.plan_key === entries[0].reference.planKey);
    requireOperation(manifest.project_id === record.projectId && member
      && member.active_plan_version === entries[0].reference.planVersion);
    const plan = await readArtifact(root, member.plan_ref, { code: 'STORE_INCONSISTENT', validate: validateTodoPlan });
    const tasks = new Set(plan.tasks.map((task) => task.task_id));
    requireOperation(entries.every(({ reference }) => !reference.taskId || tasks.has(reference.taskId)));
  }
  const before = await proofImage(root, ref);
  const after = sha256Bytes(bytes);
  requireOperation(before !== after);
  if (kind === 'witness' && before !== null) {
    const previous = await readTodoWitnessSet({ repoRoot: root, planKey: items[0].plan_key });
    const taskId = entries[0].reference.taskId;
    requireOperation(!Object.hasOwn(previous.manual_witness, taskId)
      || !sameOperationValue(previous.manual_witness[taskId], items[0].manual_witness[taskId]));
  }
  if (!record.requiredEffects.length) await saveOperation(root, key, { ...record, requiredEffects });
  await saveOperation(root, name, { schema: operationSchema, domain, key, binding, entries, ref, before, after });
  await protocolStage(options, 'operation_prepared');
  await state.assertHeld();
  requireOperation(await proofImage(root, ref) === before);
  await publish();
  await protocolStage(options, 'operation_published');
  await settleTodoOperation(root, domain, options);
}
