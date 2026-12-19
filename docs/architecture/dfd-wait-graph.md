# Unified Cross-Chart Wait Graph & Deadlock Detection (`lattice.wait_graph.v1`)

Owner: Lattice統括 (Snow White) for the cross-role contract; Store (Ludmila, `src/todo-wait-graph-store.mjs`) for index persistence, leaf lock and token-checked slice swap; Plan/lifecycle (Alice, `src/todo-wait-graph.mjs`) for readiness-backed slice projection, Tarjan SCC deadlock detection, `lattice todo waits` CLI, and alert surfacing; BellTeam integration (Flora) for the host pull notification consumer.

## Purpose & Scope

Give any seat or coordinator a **1-call view** of what every open task is waiting on (across intra-plan, cross-plan, phase-gate, and cross-chart boundaries), detect cross-chart and phase-mediated deadlocks (e.g. `A(waits E) -> B -> C` and `D(waits B) -> E -> F` forming `E -> A -> B -> D -> E` and starving `C`, `F`) plus broken waits, and surface actionable disconnect/resolve commands—without rebuilding the whole multi-chart graph on the fly on every read.

Design choices settled with Owner Quo after Endless's two-round audit (2026-12-13):
- **Single unified materialized file** across charts (`$LATTICE_CHARTS_ROOT/.lattice-wait-graph.json`); standalone fallback `<repoRoot>/.lattice/generated/wait-graph.json` when `LATTICE_CHARTS_ROOT` is unset (`products.standalone`).
- **No over-defensive write blocking:** Write-time `DEPENDENCY_CYCLE` refusals stay on `predecessor add` and `connect condition add` (where they already exist); `plan create`, `plan revise`, `plan backchain`, `revise-phase`, and `split` are never blocked by cross-chart checks—any indirect or simultaneous-write cycle is detected immediately by the post-commit SCC and surfaced in the mutation result's `wait_alerts`.
- **True O(1) `session-context` / `todo status`:** Those surfaces read only the single index file (no 200-chart token scan). Token comparison and stale-only slice rebuild run in `todo waits`, the host pull port, and `todo verify`.
- **Keep `todo waiters` unchanged:** Existing cross-chart reverse-waiter command (`waiters` / `waiters_unread`, `--open`) keeps its exact schema and scope; `todo waits` is the new unified read command.

---

## 1. Storage, Ownership & Layer Direction (R7, F10)

No upward `Store -> Plan` import or global callback registration is allowed. Follow the existing `todo-connection-push.mjs` pattern:

| Layer / Module | Owner | Owns | Calls |
|---|---|---|---|
| `src/todo-wait-graph-store.mjs` | Store (Ludmila) | Index path resolution, `.lattice-wait-graph.lock` (`store-lock.mjs` `withStoreLock`), atomic read/write of `lattice.wait_graph.v1`, cheap per-chart freshness token (`observeDisplaySource`), chart directory discovery under `LATTICE_CHARTS_ROOT`, R3 token-checked slice swap | `src/store-lock.mjs`, `src/todo-store.mjs` (`observeDisplaySource`) |
| `src/todo-wait-graph.mjs` | Plan/lifecycle (Alice) | Chart slice builder over live Store via `createTodoReadiness`, unified graph + Tarjan SCC + starved downstream + `broken_waits` + transitive `root_causes` + stable alert `id`, post-commit update runner (called after mutating commands & `applyTodoConnectionChanges`), `lattice todo waits` CLI, `wait_alerts` projection for `session-context` / `todo status` / host pull port | `src/todo-readiness.mjs`, `src/todo-external.mjs` (`judgeTaskConnection`), `src/todo-wait-graph-store.mjs` |

### Index File Format (`lattice.wait_graph.v1`)

```text
{
  schema: "lattice.wait_graph.v1",
  updated_at: "<ISO-8601 UTC>",
  charts: {
    "<project_id>": {
      token: "<display source digest from observeDisplaySource>",
      updated_at: "<ISO-8601 UTC>",
      tasks: { "<plan>/<task>": { status, phase_id, lane, title, blocked_reason, ... } },
      phases: { "<plan>/<phase>": { status, schema_class: "v4"|"decoupled", predecessor_phase_ids } },
      link_targets: [ "<project_id>" ],   // charts this chart has any 接続 edge to (incl. settled); names the charts linked to a chart without a root scan
      in_chart_edges: [ { from, to, kind, reason?, recorded_at?, actor? } ],
      cross_chart_waits: [ { task_ref, to_project, to_plan, to_task, reason, recorded_at, actor } ],
      schedule_waits: [ { task_ref, schedule_id, reason, recorded_at, actor } ]
    }
  },
  deadlocks: [ { id, cycle, edges, affected_downstream, charts_involved } ],
  broken_waits: [ { id, task_ref, kind, target_ref, reason, resolve_hint, remove_command } ],
  unread_charts: [ { project_id, reason } ]
}
```

- **Sole source of truth:** Each chart's Store (`plan.json`, `plan-scoped.jsonl`, `journal`) remains canonical. The index is a derived materialized view and is always rebuildable from Store truth.
- **Standalone mode:** When `LATTICE_CHARTS_ROOT` is unset, `charts` contains only the single local `project_id` and the file lives at `<repoRoot>/.lattice/generated/wait-graph.json`.

---

## 2. Node & Edge Rules by Plan Schema (R1, R2, R5)

Phases are **first-class nodes** alongside tasks (`task:<project>/<plan>/<task>`, `phase:<project>/<plan>/<phase>`).

### Schema-Class Edge Table (R1)

| Schema class | Schemas (`todo-store-view.mjs`) | Phase/task edge rules (directed: `prerequisite -> dependent`) | Code reference |
|---|---|---|---|
| Coupled phase | `lattice.todo_plan.v4` (`isPhaseTodoPlanSchema && !isDecoupledPhaseTodoPlanSchema`) | 1. `task -> own phase` (all tasks in phase must be done/retired for phase to reach `gate_ready`/`accepted`)<br>2. `predecessor phase -> successor phase` (phase stays `locked` until predecessor phases are `accepted`)<br>3. `predecessor phase (accepted) -> every open task in successor phase` (models `ownPhaseReady` without creating a false cycle with rule 1)<br>4. Cross-phase task predecessor `from -> to` also requires `from`'s phase `accepted` (`dependencyPhaseReady`) | `src/todo-store.mjs` (`derivedPhaseStatus`), `src/todo-readiness.mjs` (`ownPhaseReady`, `dependencyPhaseReady`) |
| Decoupled phase | `v5` / `v7` / `v8` / `v9` (`isDecoupledPhaseTodoPlanSchema`) | 1. `task -> own phase`<br>2. `predecessor phase -> successor phase` (`derivedPhaseStatus` locks successor phase until predecessor accepted)<br>3. `phase -> task` **only** where `phase_accept_dependencies` explicitly names it (`predecessor_phase_ids` gates NO task directly) | `src/todo-store.mjs` (`validateMergedGraph`, `derivedPhaseStatus`), `src/todo-contracts.mjs` (`phase_accept_dependencies`) |
| Non-phase | `v1` / `v2` / `v3` | Task edges only (`hard_dependencies`, `joins`, cross-plan `predecessor`, cross-chart `connect condition`) | `src/todo-readiness.mjs` |

### Readiness Single-Source Contract (R5, F2)

- When building a chart's slice on its live Store, `src/todo-wait-graph.mjs` invokes `createTodoReadiness(store)` directly for in-chart waits:
  - **`pending` tasks:** blocking in-chart refs come directly from `readiness.prerequisites(plan, task)` (`!isReady`).
  - **`in-progress` tasks:** blocking refs come from `!prerequisites().dependenciesDone` (predecessors gate `done`; schedule connections do not).
  - **`blocked` tasks:** recorded as a terminal `blocked` root cause (`blocked_reason`, `remove_command: todo unblock`).
  - **Cross-chart `task:` connections:** stored raw in `cross_chart_waits` and judged over the unified graph using `judgeTaskConnection` (`open | settled | gone`).
- **Mandatory acceptance invariant (tested on fresh slices):** For every open `pending` task, `task ∈ waiting[] <=> readiness.isReady === false` with the exact same set of blocking refs.

### Phase Gate & Broken-Wait Classification (R2, F2, F3)

- **Phase gate (`phase_gate` root cause):** A phase in `gate_ready` / `reviewing` (waiting for acceptance) is a normal root cause with `resolve_hint: "todo phase review / todo phase accept"` (**never** `close-unaudited`, because `close-unaudited` does not unlock `phase_accept_dependencies` or successor phases).
- **`broken_waits[]` (waits that never self-settle):**
  - Cross-chart target with `chart_unreadable` (unreadable/deleted chart dir or project_id mismatch), `chart_not_read`, or `charts_root_unset`.
  - A phase in `closed_unaudited` or `rejected` that still has open waiters (hint: `todo phase reopen` then `accept`, or `plan revise`).
  - Note: A `retired` or missing target task in a readable chart is `gone` per `judgeTaskConnection` (does NOT block and is NOT in `broken_waits[]`).
- **Schedules (`schedule:<id>`):** Schedule IDs are opaque to Lattice (`dfd-todo-connections.md`). Until a BellTeam-owned contracted port supplies schedule state, a schedule root is reported honestly as `kind: "schedule"`, `state: "unknown_to_lattice"` (never fabricated as healthy or broken).

---

## 3. Incremental Update, Lock Ordering & State Machine (R3, R4, R7, F6)

### Post-Commit Update Hook (R7)

- Runs at the Plan/CLI boundary **after** every mutating command commits (same pattern as `todo-connection-push.mjs`: `plan create`, `plan revise`, `plan backchain`, `predecessor`, `connect condition`, `todo start|retract|done|retire|reopen|block|unblock|update|split|function-split|phase *|compact|migrate`, `plan-operation`, and for every chart `Y` touched by `applyTodoConnectionChanges`).
- Runs **outside** the chart's Store write lock (0 ms added to Store write locks).
- **Non-fatal (F4d):** Any failure or lock timeout during index update never fails or rolls back the committed mutation; it is surfaced as a non-fatal warning in the command result.

### Leaf Lock & Token-Equality Swap Rule (R3, F6)

- Lock primitive: `store-lock.mjs` `withStoreLock` on `.lattice-wait-graph.lock` (heartbeat 30 s, stale recovery 10 min, host-aware; bounded wait budget e.g. 500 ms on post-commit, skipping update on timeout rather than blocking).
- **Leaf-lock invariant:** `.lattice-wait-graph.lock` NEVER acquires any chart Store lock. Lock-order deadlock is impossible.
- **No lost update (R3):**
  1. Build chart `P`'s slice outside the leaf lock, tagging it with `slice.token = observeDisplaySource(P)`.
  2. Acquire `.lattice-wait-graph.lock`.
  3. Re-read `liveToken = observeDisplaySource(P)` (cheap file read, no Store lock).
  4. **Install `charts[P] = slice` ONLY if `slice.token === liveToken`**; otherwise drop the slice (the newer writer installs its own, or the next checked read rebuilds). This handles restores, `compact`, and `migrate` cleanly with zero stuck stale slices.
  5. Recompute `deadlocks[]` (Tarjan SCC over open nodes/edges) and `broken_waits[]` in memory, atomic write + rename, release lock.

### Index State-Transition Diagram (F10)

```text
  [absent] ──(first write or checked read)──▶ [rebuilding]
  [corrupt] ─(JSON/schema error on read)────▶ [rebuilding]
  [fresh] ───(chart mutates / token drift)──▶ [stale]
  [stale] ───(post-commit or checked read)──▶ [rebuilding]
  [rebuilding] ─(lock ok + token match + rename)──▶ [fresh]
  [rebuilding] ─(lock busy / I/O error)───────────▶ [stale] (reader answers from memory; next write/checked read retries)
```

Every non-`fresh` state has a self-exit path without manual intervention.

### Per-Surface Freshness & Rebuild Matrix (R4)

| Surface | Reads index? | Checks per-chart tokens? | Rebuilds stale slices? | On lock busy / unread |
|---|---|---|---|---|
| `lattice todo waits` | Yes | Yes (cheap `observeDisplaySource` per chart under `LATTICE_CHARTS_ROOT`; adds new charts, drops deleted charts) | Yes (only mismatching slices, replayed **outside** leaf lock; swap inside leaf lock) | Answers from in-memory merged graph; lists unreadable charts in `unread_charts[]` |
| Host pull port (`charts list` / `charts source` alert summary) | Yes | Yes (same cheap token check + stale-only rebuild outside leaf lock) | Yes | Same as `todo waits` |
| `session-context` / `todo status` | Yes (1 file, O(1)) | **No** (no 200-chart scan) | **No** (never rebuilds implicitly) | Omits or reports index unavailable without failing status |
| Post-commit update (mutation result `wait_alerts`) | Yes (updates own slice) | Own chart token (`R3`) | Own slice only | Non-fatal warning; mutation still succeeds |
| `todo verify` | Yes | Yes | Rebuilds stale/corrupt slices | Reports discrepancies |

---

## 4. Output Contracts & Actionable Hints (F7, F8, R8)

### `lattice todo waits [--plan <key>] [--task <id>] [--all-charts] [--json]`

- Schema: `lattice.todo_waits_result.v1`
- Default scope: current chart (`--all-charts` shows every chart under `LATTICE_CHARTS_ROOT`; `--plan` / `--task` focuses on one plan or one task's upstream wait tree + downstream impact).
- **`deadlocks[]`:** `{ id, cycle: [...], edges: [{ from, to, kind, reason, recorded_at, actor, remove_command, resolve_hint }], affected_downstream: [...], charts_involved: [...] }`
  - `id`: `sha256` of sorted canonical node refs in the SCC (R8a, stable across polls so hosts notify once per deadlock and detect resolution).
  - `recorded_at` / `actor`: populated from ledger events (`connection_added`, cross-plan dependency) when present; `null` for bare plan-authored edges (no guessing).
- **`broken_waits[]`:** `{ id, task_ref, kind, target_ref, reason, remove_command, resolve_hint }` (`id` = `sha256(task_ref + kind + target_ref)`).
- **`waiting[]`:** `{ task_ref, status, lane, title, direct_waits: [...], root_causes: [{ kind, ref, status?, detail?, remove_command, resolve_hint }] }`.
- **`unread_charts[]`:** `[{ project_id, reason }]`.

### Per-Kind `remove_command` / `resolve_hint` Table (F8, R2)

Every `remove_command` is emitted as `{ project_id, argv, display }` (ready for both BellTeam MCP `{project, args}` and shell) or `null` when removal requires a different operation:

| Wait kind | `remove_command` | `resolve_hint` |
|---|---|---|
| `hard_dependency` / `predecessor` | `{ project_id, argv: ["todo", "predecessor", "remove", "--plan", P, "--task", T, "--after", AFTER, "--reason", "<text>"] }` | Remove prerequisite edge |
| `cross_chart` (`task:`) | `{ project_id, argv: ["todo", "connect", "condition", "remove", "--plan", P, "--task", T, "--to", "task:...", "--reason", "<text>"] }` | Remove cross-chart connection |
| `join` / `phase_order` / `phase_accept` | `null` | `lattice plan revise` to alter phase/join topology |
| `phase_gate` (`gate_ready` / `reviewing`) | `null` | `lattice todo phase review` / `todo phase accept` (never `close-unaudited`) |
| `broken_phase` (`closed_unaudited` / `rejected` with waiters) | `null` | `lattice todo phase reopen` then `accept`, or `plan revise` |
| `blocked` | `{ project_id, argv: ["todo", "unblock", "--plan", P, "--task", T, "--reason", "<text>"] }` | Unblock task |
| `schedule` | `null` | Resolve via `todo connect condition resolve` or remove schedule in host (`remove_schedule`) |

### Alert Surfacing & Digest Rules (F7, R8d)

- **Mutation results:** Any mutating command whose post-commit SCC sees a deadlock touching the mutated chart includes `wait_alerts: { deadlock_ids, broken_wait_ids, next_action: "lattice todo waits --json" }`.
- **`session-context` / `todo status`:** Include the same compact `wait_alerts` summary (O(1) read of `.lattice-wait-graph.json`) when non-empty. Alerts from another chart NEVER alter this chart's `display source` token or Store digests; `todo status` / `session-context` `result_digest` covers its returned JSON payload (including `wait_alerts`).
- **Host pull port (F7b):** `lattice charts list --json` (and `charts source --json`, see [dfd-charts-read.md](dfd-charts-read.md)) exposes top-level `wait_alerts: { deadlocks: [{ id, charts_involved, cycle }], broken_waits: [{ id, task_ref, kind }] }` so BellTeam's periodic sweep notifies lanes/coordinator once per stable `id` even when zero tasks are startable.

---

## 5. Verification & Scale Gate (F2, F10)

1. **Readiness parity test (F2/R5):** Across coupled (`v4`), decoupled (`v5`–`v9`), cross-plan, cross-chart, `blocked`, `in-progress`, `closed_unaudited`, and `retired` fixtures, assert `pending` task ∈ `waiting[] <=> readiness.isReady === false` with identical blocking refs.
2. **Deadlock & starved downstream test:** Verify `A(waits E) -> B -> C` + `D(waits B) -> E -> F` across two charts detects `E -> A -> B -> D -> E` with stable `id`, lists `C` and `F` in `affected_downstream`, and surfaces `wait_alerts` on the closing write and host pull port.
3. **Token-equality swap & leaf-lock test (R3/F6):** Verify stale slice drop on token mismatch, recovery after restore/`compact`, and non-fatal skip when `.lattice-wait-graph.lock` is busy.
4. **Scale benchmark (F10):** Before releasing `0.128.0`, measure `.lattice-wait-graph.json` size and per-write slice swap latency at ~200 charts.

## 6. Implementation Notes (`src/todo-wait-graph.mjs`)

- A slice also carries `terminal_waits[]` (`{task_ref, kind, ref, status}`): a wait with no graph edge, such as a v4 task whose own phase is in `gate_ready`/`reviewing` with every predecessor phase accepted. It is a root cause (`phase_gate`) and can never be part of a cycle.
- Without `LATTICE_CHARTS_ROOT` (standalone) the hook and `todo waits` write no index file: one chart has no cross-chart wait, and an untracked `.lattice/generated/wait-graph.json` would dirty the worktree (found by `todo-structure-lifecycle.integration`). `todo waits` answers from memory.
- A cross-chart wait on a chart that is not in the index yet is listed in `unread_charts[]` as `chart_not_indexed` and forms no edge; it is `broken` only when the refresh could not read that chart.
- `session-context`, `todo status` and mutation results read the index file once (`readWaitAlerts`); `todo waits`, `charts list` and `charts source` call `refreshWaitGraph`, which compares live tokens and rebuilds only the stale slices outside the leaf lock.
- Measured on a synthetic 200-chart x 12-task index: 525 KiB file, one real chart's swap plus global recompute 8 ms, full global recompute plus projection about 65 ms.
