# Data flow: one task's witness row (a40, 2026-11-12)

Status: requested by Trony (BellTeam coordinator) for ~15 members on one repo, each
declaring their own task's files; adopted by Snow White. Canonical ownership is in
[function-map](function-map.md). The draft → witness set → compile contracts are
unchanged (ADR 0127, ADR 0136, a32/a35); this command composes them for one row.

| Owner / step | Input / read | Output / decision | Failure / recovery |
|---|---|---|---|
| Independence: `todo independence witness declare --plan <key> --task <id> [--owns <path>[#<function>][,…]] [--reads <path>[#<function>][,…]] [--writes …]` | Fresh Store member; the plan's recorded witness set (`readTodoWitnessSet`, unreadable = none, as the a35 template) | Draft = `witnessDraftTemplateFor` restricted to rows the witness set already records plus this task, with this task's row replaced by the flags (comma-separated repo-relative paths; omitted = `[]`). `path#function` (ADR 0204 §1, a3b, `src/todo-declaration.mjs`): split at the first `#` (`parseAnchor`); the path joins `owns`/`reads`, the function goes to `concern_anchors` (owns) or `read_anchors` (reads) of that row, as the dotted name the task wrote; all names of the command are resolved in one call to the code graph's Resolve (`resolveAnchors`) before anything is written. A row with `read_anchors` makes the plan's set `lattice.todo_witness_set.v6`; every other set stays v5. A row nobody declared is never written as empty: an empty row would claim "touches nothing". Concern anchors and unknowns of other rows are kept by the template; this task's row has none (use the draft route for them). | Plan not active → `plan_not_active`; task not in the plan → `TASK_NOT_FOUND/task_not_found`; task done or retired → `INPUT_INVALID/witness_declare_task_finished` (its row would be dropped by the template). All before any write. Functions (ADR 0204 §7): a name that does not resolve, a Store root with no code tree (`no_code_tree`) or a Resolve that cannot answer (`resolve_unavailable`) never fail the command and never stop the row: exit 0, the row is written with the name kept as a new name (`new_symbols`), and `declaration.new_names` lists it with the nearest ones. Only an entry that cannot be stored (not `path#dotted.name`, `path_invalid`, `symbol_empty`) leaves `declaration.written: false` and the row unwritten. The `todo done S` rewrite is strict (ADR 0205 §5): a mapped name not on HEAD is unresolved and done refuses. No index yet: Resolve's first call runs one `sensor init` (later calls reuse it). |
| Independence: scaffold | That draft | Same path as `witness scaffold --input`: fresh affected-test observation, query wiring, digest; writes `.lattice/todo/witness/<key>.json`. | Draft and scaffold refusals unchanged (`WITNESS_DRAFT_INVALID`, `WITNESS_SCAFFOLD_INCOMPLETE`) with their next_action. Nothing written on refusal. |
| Independence: compile over the declared rows (g4) | Written witness set, current ready tasks of the plan | The existing `independence compile` on the written ref runs whenever HEAD resolves; the result names `waiting_for` (ready tasks not yet declared). An undeclared ready task is `witness_missing` for itself only and is kept out of every parallel group, so it stays "not judged", never "safe". | Compile refusals unchanged, except `INDEPENDENCE_READY_UNDECLARED`, which no longer exists. Observation (a2, ADR 0204 Observe, `collectTodoIndependenceAuthoritativeObservation` over `withObservedTree`, which Touched also uses for its range end): when the work tree outside `.lattice/` is clean at HEAD, the sensor queries run on the tree's own maintained index after an incremental `sensor sync` (first use on a tree without an index: one `sensor init`); clean and HEAD are checked before and after the sync, and a break falls through. A dirty tree is never observed: it falls back to the detached worktree of HEAD with a fresh index, as before (protects the judgment from uncommitted state; the exit is the fallback itself, nothing is refused). |
| Independence: result | — | `lattice.todo_witness_declare_result.v2` `{project_id, plan_key, task_id, declaration: {written, resolved: [{path, symbol, kind, start_line, end_line}], new_names: [{path, symbol, nearest[], elsewhere[]}] (names kept in the row as `new_symbols`, ADR 0204 §7), whole_files: [{path, access, functions, candidates[], text}] (a path declared without `#` that holds functions, counted by Resolve `files` in the same call; information only, ADR 0204 §7.3; left out when Resolve is unavailable), unresolved: [{path, symbol, reason, nearest[], elsewhere[]}] (path_invalid / symbol_empty only; the row is not written), malformed: [{text, reason}]}, owns, reads, writes, witness_ref, witness_set_digest, compiled, waiting_for, compile, result_digest}`; `compile` is the compile result or null. When `declaration.written` is false the result has `witness_ref`/`witness_set_digest` null, `compiled: false` and a `next_action`; `owns`/`reads`/`writes` are absent. | — |
| Independence: Store root with no commit (declare-without-git, 2026-11-12) | `headResolves(repoRoot)` (`git rev-parse HEAD`; unresolved = unborn HEAD: a repository that is not an addressed chart, which holds [a first commit](dfd-charts-read.md#a-charts-first-commit-own-chart-first-commit-2027-01-01)) | The row is scaffolded and written as above; compile is skipped even when every ready task is declared. Result adds `observation: "unavailable"` and `next_action`: `todo start` for the task only when it is ready (`createTodoReadiness.isReady`); a pending task that is not ready gets the unfinished predecessors or unaccepted phases (`prerequisites().blocking`, the set a start refusal names) or its own phase status, and a started or blocked task gets its status (declare-hint-knows-order, 2026-11-12). `startAdvisory`: no artifact, HEAD unresolved and the recorded witness set has a row for the task → `coverage: "declared_unobserved"`, `self_unknowns: [{kind: observation_unavailable, ref: git_head_unresolved}]`, guidance `independence_declared_unobserved` (next_action `none`); never `verified`. | A task without a row keeps `coverage: missing` (gate 1 still refuses it on an enforced plan). After the first commit, the next declare compiles as usual. |

Protected state: other tasks' recorded rows (kept as recorded), the independence
artifact (written only by compile). No new judgement: what a task owns is the
member's statement; the machine adds observation and digests only.

## All open plans' declarations, finished tasks included (witness-list, design 2027-01-02, audited)

Status: passed audit `bellteam/diagram-view-20270102/a1-eternity-audit` with condition M3 (recorded diagrams in each row), written in below (requested by Flora for BellTeam `diagram-view`); the Store part is agreed by Ludmila (2027-01-02).
Owners: Plan (Alice) the command and who counts as declared; Store (Ludmila) the new file and its one writer.

```mermaid
flowchart LR
  W["every witness set write: declare, scaffold --input, compile, witness migrate, split"] --> S["Store witness writer"]
  S -- "row leaves the set while its task is done" --> K[("witness-done/&lt;plan&gt;.json")]
  S --> L[("witness/&lt;plan&gt;.json")]
  R["todo independence witness list --json"] -- "one Store read, no lock" --> T[("Store: plans and task states")]
  R --> L
  R --> K
```

### Keeping a finished task's row

| Step | Rule |
|---|---|
| Where | `.lattice/todo/witness-done/<plan_key>.json`, `lattice.todo_witness_done.v1` `{schema, project_id, plan_key, tasks: {<task_id>: {owns: [path], reads: [path], writes: [path]}}}`, canonical JSON + LF. Paths only: no anchors, no observation, no digest of the set. A separate directory, because a plan key can contain `.`. The witness set and its schema do not change. |
| Writer | The Store's witness set writer (`writeTodoWitnessSetUnderOperation`), the one point every write goes through. A row that is in the recorded set, is absent from the new one and whose task is `done` is merged into the kept file (a later row of the same task replaces it). Task states are read for that plan only, and only when a row leaves. No caller passes anything new. |
| Direct write removed | `witness scaffold --input` writes the file itself today (`writeFile`); it moves to `writeTodoWitnessSet`. |
| Order | Kept file first, then the witness set. A crash between them leaves the row in both; the set wins on read, and the retry rewrites the same bytes. |
| Writer failures | All inside the Store lock. The kept file is read only when a `done` row is actually leaving. If it is damaged or of a newer schema then, the whole write is refused with the typed error (the only copy is never overwritten). If the recorded witness set is absent or damaged, there is nothing to keep and the write proceeds as today, so a rewrite can still repair it. A newer recorded set is refused. |
| Store port and version | Read: `readTodoWitnessDone({repoRoot, planKey})`, `null` when absent, typed failure when damaged or newer. `todo_witness_done: 1` is registered in `NEWEST_KNOWN_TODO_SCHEMA` and `NEWER_SCHEMA_FAMILY`. Both are the Store's (Ludmila). |
| Judgment | Compile, relations, `waiting_for`, enforced start, `todo show` and the draft template never read the kept file, so a kept row cannot change a verdict and needs no fresh observation (its files may be gone). |
| Withdrawn row | A row removed while its task is unfinished (left out of a scaffold or compile draft) is not kept. |
| Revision | Task ids that stay keep their row. A revision that removes a task hides its row (the list walks the plan's tasks). Shortcut: a revision that carries a done task to a new id leaves the row under the old id, so the task reads as undeclared; follow the migration here if such revisions appear. |
| Known limit | A row withdrawn while its task is unfinished leaves an older kept row from an earlier `done` round in place, so after reopen → withdraw → `done` the list shows that older row. |
| Lifetime | The file stays after the plan's last task finishes (as `witness/` does); the list skips the plan. Reopened task: only the live set counts for it. |
| Compatibility | Older seats ignore the directory (as `relations/`). A write by an older version drops finished rows without keeping them; they read as undeclared. It is committed with the rest of `.lattice/todo`; offload leaves it, as it leaves `witness/`. |

Rows dropped before this ships are not recovered.

### `todo independence witness list --json`

A read: no lock, no write, not in the write-command lists, listed in help. One `readTodoStoreReadOnly`, then at most two small files per plan that has an open task (a task neither `done` nor `retired`). Read order per plan: the witness set first, then the kept file. The writer goes kept → set and readers take no lock, so the reverse order could see the old kept file with the new set and report a finished row as `null`.

```
{ schema: "lattice.todo_witness_list_result.v1", project_id,
  plans: [ { plan_key, plan_version,
             tasks: [ { task_id, status, declaration: { owns, reads, writes } | null,
                        deletes: [ { path, symbol } ] | null,
                        diagrams: [ { task_id, function, data_flow, state } ] | null } ] } ],
  unreadable: [ { plan_key, reason } ],
  result_digest }
```

| Case | Answer |
|---|---|
| Task in the live set | Its row as paths: path-kind `owns`; `reads` and `writes` as recorded (`writes` repeats the owned paths). Kept rows have the same shape. |
| `done` task not in the live set | The kept row, else `null`. |
| Any other task not in the live set | `null`. Never an empty declaration: `null` = no data, `[]` = the member declared none. |
| Retired task | Left out. |
| Plan with no open task | Left out. |
| A plan's set or kept file damaged or newer | That plan is in `unreadable` (with the error reason) and not in `plans`; the others answer. |
| The Store itself unreadable | The command fails as other reads do. |

No filters, paging or function anchors in `declaration`.

`deletes` (added for Flora, the consumer) is what the plan's recorded structure input marks with effect `delete`; it is not a declaration and never changes `declaration`.

| Case | `deletes` |
|---|---|
| Source | One more read per plan with an open task, through the existing Store port `readTodoStructureSource`: `tasks[].planned.code_anchors` with effect `delete`, matched by task id. No new member input, no Store change, no git or sensor run. Realizations are not read, so this is the plan as recorded. |
| Entry | `{path, symbol}`, sorted, no duplicates. `symbol: null` = the file; a name = only that symbol goes, so the file must not be shown as removed. |
| Task in the input, nothing to delete | `[]`. |
| No input for the plan, task not in it or `excluded`, or input missing, damaged or newer | `null`. It never fails the row or puts the plan in `unreadable`. |

`diagrams` (audit condition M3) is the recorded diagrams of every listed task, `done` ones included; the display read gives them for open tasks only.

| Case | `diagrams` |
|---|---|
| Source | The same Store read: `projectTaskDiagrams` (`src/todo-diagrams.mjs`) per plan, with the chart's cross-plan ledger computed once. No extra read. |
| Entry | One per source record of the task (`of(task_id).sources`, its own or inherited from upstream, as for an open task), sorted by `task_id`: that task's id and its three references `{repository, commit, path, heading, blob}` as recorded. |
| No source record | `null`, never `[]`. |
| A source is still missing upstream (`gaps`) | The records that exist are listed. |
