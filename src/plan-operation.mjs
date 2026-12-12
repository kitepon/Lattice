import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { TodoStoreError } from './todo-store.mjs';

// One winner per dispatch, including nested create, revision and witness calls.
const operation = new AsyncLocalStorage();
export const runWinner = (binding, run) => operation.run(binding, run);
export const resolvedText = (ref) => operation.getStore()?.texts.get(ref);
export const scoped = () => operation.getStore() !== undefined;

function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map((key) => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
  }
  if (typeof value === 'number' && !Number.isFinite(value)) throw new TodoStoreError('INPUT_INVALID', 'nonfinite');
  return JSON.stringify(value);
}

export function fingerprint({ projectId, actor, action, targets, args, input }) {
  return 'v1:' + createHash('sha256').update(canonical([1, projectId, actor, action, targets, args, input])).digest('hex');
}

export const target = (planKey, taskId = null, role = taskId === null ? 'plan' : 'task') => ({ role, planKey, taskId });

export function pendingRebinds(member) {
  const started = new Set(member.journal.events.filter((e) => e.kind === 'start'
    && e.payload?.start_mode !== 'historical_import').map((e) => e.task_id));
  return member.tasks.filter((t) => t.status === 'in-progress' && !started.has(t.task_id)).map((t) => t.task_id);
}

export function planEffects({ member, revision, unchanged = false, notes = [], declarations = [] }) {
  const state = operation.getStore();
  if (!state || state.requiredEffects) return;
  const { action, targets } = state;
  const { planKey } = targets[0];
  const effects = unchanged ? [] : [{ id: 'primary', kind: 'plan', action, targets }];
  const append = (group, kind, verb, ids) => ids.forEach((id, i) => effects.push({
    id: group + ':' + i, kind, action: verb, targets: [target(planKey, id)],
  }));
  append('history', 'note', 'history', notes.map((note) => note.scope === 'task' ? note.task_id : null));
  if (unchanged) append('rebind', 'event', 'rebind', pendingRebinds(member));
  else if (revision) {
    const active = new Set(member.tasks.filter((t) => t.status === 'in-progress').map((t) => t.task_id));
    const carried = new Set(revision.task_migration.filter((m) => m.state_policy === 'carry_reconciled_metadata'
      && active.has(m.from_task_id)).map((m) => m.to_task_id));
    append('rebind', 'event', 'rebind', revision.desired_plan.tasks.map((t) => t.task_id).filter((id) => carried.has(id)));
  }
  append('declaration', 'witness', 'declare', declarations.map((t) => t.task_id));
  state.requiredEffects = effects;
}

export function publication(kind, taskId) {
  const state = operation.getStore();
  if (!state) return {};
  const { handle, action, targets } = state;
  state.requiredEffects ??= [{ id: 'primary', action, targets, kind }];
  const { requiredEffects } = state;
  if (kind === 'history') {
    const effectIds = requiredEffects.filter((e) => e.action === 'history').map((e) => e.id);
    return { operation: { handle, requiredEffects, effectIds } };
  }
  const effect = taskId === undefined ? requiredEffects[0]
    : requiredEffects.find((e) => e.action === kind && e.targets[0].taskId === taskId);
  if (!effect) throw new TodoStoreError('OPERATION_INVALID', 'effect_mismatch');
  return { operation: { handle, requiredEffects, effectId: effect.id } };
}
