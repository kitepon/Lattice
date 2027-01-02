# Plan and lifecycle module

Owner: Plan (Alice, `bot-97f2d937`). Sources and ports are listed in [module.json](module.json).

| Role | Diagram |
|---|---|
| Plan creation and authoring | [dfd-plan-create.md](../../dfd-plan-create.md) |
| Code chart repo sync (K7), across a power cut | [dfd-charts-read.md](../../dfd-charts-read.md#k7-sync-survives-a-power-cut-chart-repo-sync-power-loss-2026-12-30) |
| Task start | [dfd-todo-start.md](../../dfd-todo-start.md) |
| Function split | [dfd-function-split.md](../../dfd-function-split.md) |
| Witness declarations and `witness list` | [dfd-witness-declare.md](../../dfd-witness-declare.md) |
| Startable notices | [dfd-done-notice.md](../../dfd-done-notice.md) |
| Wait graph | [dfd-wait-graph.md](../../dfd-wait-graph.md) |
| Archive of finished trees: commands and readers | [dfd-store-archive.md](../../dfd-store-archive.md) |
| Offload of archived plans: commands and readers | [dfd-store-offload.md](../../dfd-store-offload.md) |
| Diagrams of a task: `todo diagrams`, the check and the diagram stores | [dfd-task-diagrams.md](../../dfd-task-diagrams.md) |
| References to `.c4` and `.machine.json`, `todo start` with the snapshot, `diagrams compare` wiring | [dfd-diagrams-compare.md](../../dfd-diagrams-compare.md) |

## Offload commands and readers

Store owns every file and state; Plan calls its ports, adds `schema`, `project_id` and `result_digest`, and checks flags.

```mermaid
flowchart LR
  CLI["todo archive list / export / remove / restore (todo-cli-archive)"] --> Ports["Store offload ports"]
  Readers["todo show, plan show, note list, history, verify, 接続 add"] --> Read["Store readTodoArchivedPlan"]
  Read -- PLAN_STORED_ELSEWHERE / PLAN_DELETED --> Readers
```

| Reader | Plan's part when the files are not here |
|---|---|
| `todo show`, `plan show`, `note list` | the Store's typed refusal; `todo show` and `note list` ask again after reading notes (`confirmTodoPlanStillHere`) |
| `display history` | index row with `stored: "elsewhere"` or `"deleted"` |
| new 接続 naming a task of another chart's plan | the typed refusal, never `dependency_plan_not_found` |
| `todo verify --archive` | counted in `archived_not_here`; `verify --plan` on it refuses with the code |
| Runtime re-intake of a bound plan (Runtime module) | the same refusal, through its existing `readTodoArchivedPlan` call |
