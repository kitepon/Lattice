import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { compileSchedulabilityGraphV2 } from '../src/schedulability-compiler-v2.mjs';
import { verifySchedulabilityPlanV2 } from '../src/schedulability-verifier-v2.mjs';
import { validateBridgeHubRegistrationRequest } from '../src/bridge-hub-protocol.mjs';
import { validateAdapterRegistry } from '../src/runtime-controller-protocol.mjs';
import { canonicalizeArtifact, digestArtifact } from '../src/artifact-contracts.mjs';
import { selfDigest } from '../src/runtime-contracts.mjs';
import {
  validateRuntimeControlEventPayload,
  validateRuntimeControlRequestLedger,
  validateRuntimeControlJournal,
} from '../src/runtime-control-store.mjs';
import { validateRuntimeDriverState } from '../src/runtime-driver-state.mjs';
import { recordRuntimeError, runtimeErrorsSnapshot } from '../src/runtime-errors.mjs';

// Owner ruling 2026-12-12: count caps on state that only grows protected nothing and broke
// healthy stores permanently. Each test goes one past the old cap.
const DIGEST = 'a'.repeat(64);
const ids = (count, prefix = 'T') => Array.from({ length: count }, (_, index) => `${prefix}${String(index).padStart(6, '0')}`);

test('control journal has no event-count cap (was 100,000)', () => {
  const events = [];
  for (let index = 0; index < 100_001; index += 1) {
    const event = {
      schema: 'lattice.runtime_control_event.v1', run_id: 'run-1', sequence: index + 1,
      previous_digest: index === 0 ? null : events[index - 1].event_digest,
      kind: 'workers_resumed', session_nonce_digest: DIGEST,
      payload: { resumed_todo_ids: [], skipped_count: 0 },
      recorded_at: '2026-12-12T00:00:00.000Z', event_digest: '',
    };
    event.event_digest = selfDigest(event, 'event_digest');
    events.push(event);
  }
  assert.equal(validateRuntimeControlJournal(events, 'run-1'), true);
});

test('control event payload lists have no length cap (was 256 / 4096)', () => {
  assert.equal(validateRuntimeControlEventPayload('workers_resumed', { resumed_todo_ids: ids(5_000), skipped_count: 0 }), true);
  const pids = Array.from({ length: 5_000 }, (_, index) => index + 1);
  assert.equal(validateRuntimeControlEventPayload('worker_processes_terminated',
    { reason: 'discard', terminated_pids: pids, skipped_count: 0 }), true);
});

test('driver state waiting_on has no todo cap (was 256)', () => {
  const state = {
    schema: 'lattice.runtime_driver_state.v1', run_id: 'run-1',
    supervisor_descriptor_ref: 'supervisor/descriptor.json', supervisor_descriptor_digest: DIGEST,
    supervisor_process_start_identity_digest: DIGEST, driver_state: 'driving',
    waiting_on: { kind: 'frontier_dispatch', todo_ids: ids(300) },
    updated_at: '2026-12-12T00:00:00.000Z', state_digest: '',
  };
  state.state_digest = selfDigest(state, 'state_digest');
  assert.equal(validateRuntimeDriverState(state), true);
});

test('adapter registry has no entry cap (was 256)', () => {
  const entries = ids(257, 'a').map((kind) => ({
    adapter_kind: kind,
    launch_descriptor_ref: `.lattice/runtime/adapter-registry/descriptors/${kind}.json`,
    launch_descriptor_digest: DIGEST,
  }));
  const registry = { schema: 'lattice.runtime_adapter_registry.v1', entries, registry_digest: '' };
  registry.registry_digest = selfDigest(registry, 'registry_digest');
  assert.equal(validateAdapterRegistry(registry), true);
});

test('hub registration has no project-id cap (was 256)', () => {
  const projectIds = ids(300, 'p');
  assert.equal(validateBridgeHubRegistrationRequest({
    schema: 'lattice.bridge_hub_registration_request.v1', terminal_id: 'term-1', display_name: 'Term',
    port: 50_000, project_ids: projectIds, adopt: projectIds,
  }), true);
});

test('runtime error store has no record cap (was 256, then store_overflow)', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lattice-limits-'));
  try {
    const configPath = path.join(root, 'config', 'factory-reporter.json');
    await mkdir(path.dirname(configPath), { recursive: true });
    await writeFile(configPath, JSON.stringify({
      schema_version: '1.0', host: { id: 'h', profile: 'mac' }, collection: { enabled: true }, reporting: { enabled: false },
    }));
    const options = {
      env: { ...process.env, LATTICE_RUNTIME_ERROR_REPORTING: '0' }, configPath,
      storePath: path.join(root, 'state', 'runtime-errors.json'),
    };
    for (let index = 0; index < 260; index += 1) {
      const safeContext = { command_kind: `cmd-${index}`, error_kind: 'Error', cause_code: 'none' };
      assert.equal(recordRuntimeError('LATTICE.CLI_INTERNAL_FAILED', { ...options, safeContext }).status, 'recorded');
    }
    assert.equal(runtimeErrorsSnapshot(0, undefined, options).runtime_errors.length, 260);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('control request ledger has no entry-count cap (was 100,000, and 10,000 nodes in artifact-contracts)', () => {
  const entries = ids(100_001, 'r').map((requestId) => ({
    request_id: requestId, request_digest: DIGEST, intent_digest: DIGEST, state: 'in_progress', response: null,
  }));
  const ledger = { schema: 'lattice.runtime_control_request_ledger.v1', run_id: 'run-1', entries, ledger_digest: '' };
  ledger.ledger_digest = selfDigest(ledger, 'ledger_digest');
  assert.equal(validateRuntimeControlRequestLedger(ledger, 'run-1'), true);
});

test('artifact canonicalization has no collection, node, string or size cap; depth stays guarded', () => {
  const wide = Object.fromEntries(ids(300, 'k').map((key) => [key, 1]));
  assert.ok(canonicalizeArtifact(wide).length > 0, 'object with 300 keys (was 256)');
  assert.ok(canonicalizeArtifact(ids(20_000)).length > 0, 'array with 20,000 items (was 256 items / 10,000 nodes)');
  assert.ok(canonicalizeArtifact({ text: 'x'.repeat(2_000_000) }).length > 1_048_576, 'string and total bytes (were 16 KiB / 1 MiB)');
  assert.match(digestArtifact(wide), /^[0-9a-f]{64}$/);
  let deep = 1;
  for (let level = 0; level < 40; level += 1) deep = { deep };
  assert.throws(() => canonicalizeArtifact(deep), /nesting/);
});

test('io_warning_observed list past the old 256 validates with its digest', () => {
  const todoIds = ids(300);
  const base = { warning_kind: 'io_overlap_warning', todo_ids: todoIds, path: 'a.txt', probe_outcome: 'observed' };
  assert.equal(validateRuntimeControlEventPayload('io_warning_observed', { ...base,
    warning_digest: digestArtifact({ warning_kind: base.warning_kind, todo_ids: todoIds, path: base.path }) }), true);
});

test('schedulability compile and verify have no input todo or capacity cap (was 256)', () => {
  const todos = ids(300);
  const graph = { schema_version: 'lattice.normalized_boundary_graph.v2', todos, conflicts: [], precedences: [], unknowns: [], capacity: 300 };
  // Past 8 todos only verdicts are computed (CPU guard); the point is that 300 is no longer refused at input.
  const compiled = compileSchedulabilityGraphV2(graph, { omitWavesOverLimit: true });
  assert.equal(compiled.outcome, 'compiled');
  assert.equal(compiled.plan, null);
  assert.equal(compileSchedulabilityGraphV2(graph).code, 'NODE_LIMIT_EXCEEDED');
  assert.doesNotThrow(() => verifySchedulabilityPlanV2(graph, { schema_version: 'lattice.plan_graph.v2', waves: [{ todo_ids: todos }], minimum_feasible_waves: 1 }));
});
