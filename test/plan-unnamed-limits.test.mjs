import assert from 'node:assert/strict';
import test from 'node:test';
import { todoSelfDigest } from '../src/todo-contracts.mjs';
import { validatePlanBackchain } from '../src/plan-backchain.mjs';
import { validateProjectStatus } from '../src/project-cli.mjs';
import { explainTodoRevisionSet } from '../src/todo-revision.mjs';

// ADR 0201 / guards.remove-unnamed: counts of state that only grows must never make a healthy chart fail.

function status(activePlans, activeRuns) {
  const result = {
    schema: 'lattice.project_status.v1', cli: { available: true, version: '0.0.0' }, project: { root: '/r', git_head: null, project_id: 'example' },
    state: 'active_run', store: { ref: '.lattice/todo', absolute_path: null },
    active_plans: Array.from({ length: activePlans }, (_, i) => ({ plan_key: `plan-${i}`, plan_version: 'v1' })),
    active_runs: Array.from({ length: activeRuns }, (_, i) => ({ plan_key: 'p', task_id: `t${i}`, label: 'label' })),
    can_create_plan: true, next_action: { command: 'lattice status', reason: 'runs are active' }, result_digest: '',
  };
  result.result_digest = todoSelfDigest(result, 'result_digest');
  return result;
}

test('project status validates 257 active plans and 2001 active runs', () => {
  assert.equal(validateProjectStatus(status(257, 2_001)), true);
});

test('a plan_backchain continuity list may hold more than 512 entries', () => {
  const chain = {
    schema: 'lattice.plan_backchain.v1', authoring_ref: 'p.json', project_id: 'example', plan_key: 'search',
    plan_version: 'v2', goal: { purpose: 'p', outcome: 'o', acceptance: 'a', required_feature_ids: ['results'] },
    features: [{ feature_id: 'results', capability: 'c', acceptance: 'a', requires_feature_ids: [],
      provider: { kind: 'task', task_id: 'search' } }],
    tasks: [{ task_id: 'search', requires_feature_ids: [], provides_feature_ids: ['results'] }],
    continuity: Array.from({ length: 513 }, (_, i) => ({ task_id: `t${i}`, policy: 'carry', reason: 'r' })),
    chain_digest: '',
  };
  chain.chain_digest = todoSelfDigest(chain, 'chain_digest');
  // The authoring input is not valid on purpose: the refusal must come from there, never from the continuity count.
  assert.throws(() => validatePlanBackchain(chain, {}), (error) => error.detail.pointer !== '/continuity');
});

test('a revision set may hold more than 64 revisions (refused for its content, not its count)', () => {
  const set = { schema: 'lattice.todo_revision_set.v1', project_id: 'example', revisions: Array.from({ length: 65 }, () => ({})),
    revision_set_digest: '' };
  set.revision_set_digest = todoSelfDigest(set, 'revision_set_digest');
  const explained = explainTodoRevisionSet(set);
  assert.equal(explained.valid, false);
  assert.notEqual(explained.reason, 'bounded_collection_violation');
});
