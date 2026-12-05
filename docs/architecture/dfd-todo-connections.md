# Data flow: 接続 (他条件に接続) — Store and readiness

Plan lattice-connect-block-20261115, task b1-store-readiness (Ludmila). Spec: Owner via Trony
(`bot-7b140b27/docs/lattice-connect-spec-20261115.md`); contract: `bot-fc291ae4/docs/lattice-connect-block-20261115.md`.
Words: 前工程 = a task on the same chart (unchanged). 接続 = a condition outside the task's own chart: a task on another
chart, or a BellTeam schedule. ブロック replaces 止め. A 接続 is never called a 前工程.
Alice (CLI, b2) calls the Store functions named here; BellTeam reaches Lattice only through that CLI.

## Records (plan-scoped chain, `plan-scoped.jsonl`, same chain and sealing as `cross_plan_dependency`)

| Event (`todo-contracts.mjs`) | Payload | Rule at append (`appendTodoEvent`, `validateConnectionTransition`) |
|---|---|---|
| `connection_added` | `{task_id, to: {kind: 'schedule', id}, reason}` | `id` is opaque: printable ASCII, no space, 1-128. `task_id` must be a task of the plan (`TASK_NOT_FOUND/task_not_found`; case folded to the canonical id). When the same task + id is already open, nothing is appended and `appendTodoEvent` returns `{unchanged: true, target_event_digest}`. A done or retired task is not refused (nothing to protect). |
| `connection_removed` | `{target_event_digest, reason}` | Target must be a `connection_added` of this chain (`DEPENDENCY_NOT_FOUND/connection_not_found`). When it is not open (already removed or resolved) nothing is appended: `{unchanged: true}`. |
| `connection_resolved` | `{target_event_digest, evidence}` | Same target rule. When it is already settled nothing is appended and the first evidence wins: `{unchanged: true}`. Resolving a removed entry is `DEPENDENCY_INVALID/connection_already_removed`. |

Every write is idempotent, so a retry after an unknown outcome replays to the same state (the CLI reports `unchanged: true`, exit 0).
No lane rule: any actor may write; the actor is recorded in each event. A settled entry may be added again (a new open one).
`listTodoConnections(store, planKey, taskId, {includeRemoved: true})` also lists removed entries (`state: 'removed'`) so a retried remove can answer `unchanged`.

`reason` and `evidence` are non-empty text of at most 16384 bytes. A task target is not a new event: it is today's
`cross_plan_dependency` whose `from.project_id` differs from the chart's (`dependency connect --from-project`).
A reader older than this release meets the unknown kind and answers `UNSUPPORTED_SCHEMA/newer_lattice_value` (upgrade).

## Projection

`projectTodoScheduleConnections(events)` (todo-store-view, pure): one entry per `connection_added` with its end.
`projectTodoConnections(members, externalTasks)` (pure): per task `{kind: 'task'|'schedule', ref, state: 'open'|'settled', reason, since, event_digest, settled_at?, evidence?, state_reason?}`.
`ref` is `<project>/<plan>/<task>` for a task and the schedule id for a schedule. A removed connection is not listed (superseded: it is listed as `gone`, see n1).
A schedule connection is settled by `connection_resolved`; a task connection is settled when that task is done or
retired. If its chart cannot be read it stays open and `state_reason` names why (`chart_not_read`, `endpoint_missing`).
**Superseded by [re-judge and waiters (n1)](dfd-connect.md#re-judge-on-a-target-change-and-waiters-n1-2026-11-28):** the state is `open|settled|gone`; a retired or missing target and a removed schedule are `gone` (a removed schedule is listed, not dropped); only an unreadable chart stays open.
`listTodoConnections(store, planKey, taskId)` (todo-readiness) returns one task's entries; `listAllTodoConnections(store)` returns `[{project_id, plan_key, task_id, connections}]` for every task that has any, with one readiness build (the per-task call rebuilds readiness each time: O(tasks²), 1,400 tasks 1,150 ms vs 1 ms); same entries per task. Call `withTodoExternalTasks` first.

## Readiness (`todo-readiness.mjs`)

| Question | Answer |
|---|---|
| Is the task startable (`next_ready`, `isReady`)? | Pending, own phase ready, `startReady`: 前工程 and phase accepts done, and no open schedule 接続. An open task 接続 is already an unfinished external predecessor. |
| `todo start` | Refused `TODO_TRANSITION_REFUSED/invalid_start_transition` with `cause`: `acceptance_edge`; else `predecessor_unfinished` when a same-chart 前工程 is unfinished (`blocking_tasks`, same chart only, plus `blocking_connections` when any is open); else `connection_open` with `blocking_connections: [{kind, ref, reason, since, state_reason?}]`. `--override-reason` still bypasses, as for 前工程. Rebind and historical import are not gated. |
| `todo done` | A schedule 接続 never gates done. A task 接続 (cross-chart edge) gates done as it does today. |
| A 接続 added to an in-progress task | Nothing changes for that task; readiness gates only `start`. |
| `todo show` | `prerequisites.connections` lists open and settled entries; `blocking_tasks` is same-chart only. |
| `todo status`, `session-context` (`lattice.todo_status_result.v10`) | `active_set[].connections` and `connection_pending: [{plan_key, task_id, label, connections}]` (pending tasks that carry any entry) hold the one list: open 他条件に接続 entries `{kind, ref, state: 'open', reason, since, state_reason?}` and 優先接続 entries. Settled entries are history that `todo show` and `todo display read` list. |
| `todo display read` | Adds `connections: [{plan_key, task_id, connections}]` for each task that has any (open and settled 他条件に接続, and 優先接続). An unreadable store shows `[]`; the display never stops. |

## One place: 優先接続 and no edge (Owner via Trony, 2026-11-15)

Each task has ONE list, `connections`, in `todo show` (`prerequisites.connections`), status, session-context and
`todo display read`. It holds the 他条件に接続 entries above and the 優先接続 entries
`{kind: 'priority', agent, since, reason}`, taken from the host-local `todo wait` marks still in effect
(`withTodoPriorityWaits` in `todo-notices.mjs`, same data as the notice `waiting` field, which stays as an alias).
Only 他条件に接続 gates start; a 優先接続 gates nothing. A 接続 is not a tree edge: the Gantt layout draws no edge
for a cross-chart dependency (and no skipped-edge notice), the task trees and status graph already skipped it, and
`blocking_tasks` stays same-chart only. The raw ledger events stay in the display envelope's `store` as records, and
`external_tasks` stays as the states of those other-chart tasks that readiness reads; neither is a relation list.

## Carry across a plan revision

`carriedPlanScopedChain` (`todo-store.mjs`) copies a predecessor's live ledger edges (edge-carry) and now also its
open schedule connections, mapping `task_id` through the genesis `task_migration`; a settled, removed or
removed-task connection is not copied (it equals no connection for readiness).

## Task 接続 resolution (s1, 2026-12-05)

Plan lattice-connect-push-20261205, task s1-connect-store-write (Ludmila). Owner ruling 2026-12-05 (R1/R2): a target's change is
WRITTEN into every waiting task's 接続, not only judged at read time. Alice (a1) finds the waiters and calls the Store; the Store only writes.

| Item | Contract |
|---|---|
| Call | `applyTodoConnectionChanges({repoRoot: <waiting chart>, changes: [{from, to, change, actor, now}], actor?, now?})` (`todo-store.mjs`, public). `from` = the target task ref, `to` = the waiting task ref (`{project_id, plan_key, task_id}`), `actor` = a Store actor `{host, session, agent}`. `change` = `{kind:'settled', evidence:{event_digest, recorded_at?, actor?}}` or `{kind:'removed', reason: target_retired\|target_removed\|target_content_changed\|target_reopened, target_event_digest?}`. |
| Lock | The WAITING chart's own Store lock (`withLock`), one lock per call, batched changes under it. The caller loops over charts and never holds two locks. |
| Records | In the waiting plan's plan-scoped chain, the existing kinds and payloads: `connection_resolved {target_event_digest, evidence}` and `connection_removed {target_event_digest, reason}`, whose `target_event_digest` is the waiter's `cross_plan_dependency` (a task 接続). `evidence` / `reason` hold canonical JSON text: `{event_digest, recorded_at, actor}` / `{reason, target_event_digest?}`; other text reads back as `{text}`. No new kind, no change to a schedule 接続's meaning (an older reader skips them). |
| Result | `{results: [{from, to, status, event_digest?, reason?}]}`, `status`: `applied`; `already` (the same end exists: the first settle or the first removal wins, a retry writes nothing); `no_edge` (no live edge from -> to, or a settle after a removal); `failed` + `reason` (invalid change, a locked / unwritable / unreadable chart, a refused append). Never throws; a failed change does not stop the others. |
| Order | A removal supersedes a settle (reopen after done) and appends a new event; a settle never supersedes a removal. A re-connect by the author is a new edge (new digest). |
| Read | `projectTodoCrossPlanDependencies` keeps the edge and adds `resolution: null \| {kind:'settled'\|'removed', reason?, target_event_digest?, evidence?, at, actor}` (the first settle wins, the first removal wins, removal over settle). `readTodoOutgoingConnections` edges carry it. `projectTodoConnections`: settled -> `state: 'settled'` (`state_reason: target_done`, `settled_at`, `evidence`), removed -> `state: 'gone'` with `state_reason` = the machine reason; both carry `resolution`; `todo show`, display read and status list them as before. |
| Readiness | A cross-chart edge with a `resolution` is not a predecessor (`createTodoReadiness`), so an unreadable target chart no longer blocks it. `resolution: null` keeps the read-time judgment (`judgeTaskConnection`) as the fallback. |
| Carry and repair | An edge with a `resolution` is not carried across the waiting chart's plan revision (as a settled schedule 接続). The stale-binding repair (`repairCrossPlanBindings`) never meets a task 接続: its source is on another chart, not among the Store's members, and no finding is raised for it (fixture: the target chart's revision leaves settled and removed entries ended). |

```
a1 (waiting-chart loop) --applyTodoConnectionChanges--> withLock(waiting chart) -> readTodoStoreLocked
   -> edge = projectTodoCrossPlanDependencies(member) by from/to -> already|no_edge|append connection_resolved/removed
   -> plan-scoped chain  ==> readers: projectTodoCrossPlanDependencies.resolution -> projectTodoConnections / readiness
```

## Data flow

BellTeam `set_schedule(connect)` → CLI `todo connect --to schedule:<id>` (Alice) → `appendTodoEvent(connection_added)` →
plan-scoped chain → readiness: task not startable → status/show/start refusal show it.
Schedule exits 0 → CLI `todo connect resolve` → `connection_resolved` → readiness: startable → startable notice (existing).
`todo connect --to task:...` → today's `cross_plan_dependency`; readiness reads the other chart (`external_tasks`).
No product reads another product's store: BellTeam's schedule store is never read by Lattice.

## Push on change (a1)

The lifecycle side of the Task 接続 resolution: [dfd-connect](dfd-connect.md#push-on-change-a1-connect-push-owner-ruling-2026-12-05). Plan calls the Store's `applyTodoConnectionChanges` once per waiting chart after a write that finished, retired, removed, changed or reopened a task; the Store owns the records, locks and idempotence, Plan owns what changed, who waits and who is told. A resolved edge is read as `settled` / `gone` (state_reason = the machine reason) and never blocks.
