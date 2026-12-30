# Seat contract — what the AI states, what the machine derives

Owner goal (2026-11-07): Lattice must be light enough for a BellTeam seat (an AI
running in a Linux container) to use without reading documents. This contract is
the acceptance instrument for that goal. It governs every authoring input, the
seat-facing command surface and the error shape. It does not touch the claimed
product logic (see the patent claim map in [function-map.md](function-map.md)).

Principle: the AI states judgements; the machine derives facts. An input never
asks the AI for a fact the machine can compute. A refusal names the field and
the rule.

## Division of labour

| The AI states (allowed in inputs) | The machine derives (never requested) |
|---|---|
| Plan key (it names the plan; a plan has no separate title); with `plan backchain`, the plan's purpose, final outcome and acceptance (`goal`) | project_id match, plan_key uniqueness, plan_version assignment |
| Task title, design memo (why, what, done-criterion), owner lane | task_id normalisation, ordering of tasks/phases/edges, identifier canonical form |
| Dependencies (A before B), joins | All digests (input, chain, plan, topology, revision), provenance, recorded_at, actor identity (from seat configuration) |
| Phase names and order, required evidence kinds | Gate evaluation, audit-pending derivation |
| On revision: the full desired state plus, per in-progress or done task, carry / reset / remove | Diff against the predecessor, migration table, CAS, retention of the old version, dangling-reference detection |
| Start / done / note / block intent and reason, evidence location | Evidence digest and blob, transition validity (readiness), re-read and publication |
| For an existing capability: the evidence reference | Feature-graph reachability and producer/consumer closure |

## Seat surface (minimal)

Write a plan (create, add and revise share one input shape: `plan revise --input` takes the same plan as `plan create`, and the `{schema, desired, continuity}` wrapper is optional, a31; a plan_key with no active plan is made with `plan create`), read state
(`status --json`, `session-context --json`), start, note, done, block/unblock,
predecessor add / connect condition add, record or ask for a task's three diagrams (`todo diagrams set|need|show`, also `todo start --function --data-flow --state`; [diagrams](dfd-task-diagrams.md): Lattice checks that the references name pushed diagrams and never refuses a start or a done for them), retire one (`todo retire`) or change a pending task's title / design memo (`todo update --plan <key> --task <id> [--title <text>] [--design-memo <text>] --reason <text>`, at least one field; `in-progress`, `done` and `retired` tasks are refused with `todo_update_requires_pending`) without restating the plan (a39). A task is added only by a goal-side draft (`plan backchain --template --plan <key> --json`, then `--draft`; [plan draft](dfd-plan-draft.md)): `todo add` is retired and refuses with `todo_add_retired` and that next_action (Owner decision C, 2026-12-05). Every other command remains but is not part of seat guidance.
Flags such as `--json` never change the outcome of a write command; a flag that
does not apply is ignored or reported by name, never a refusal of the command.
Reads and sensor commands that only ever print JSON (`status`, `session-context`,
`plan show <key>`, `sensor init|sync|diff`, and `plan revise|backchain --input <file>`; `plan backchain --draft <file>` and `--template [--plan <key>]` write the plan goal-side: see [plan draft](dfd-plan-draft.md))
imply a missing `--json` (a20, a24); `plan scope-review` takes it optionally, and `plan create`
and `todo independence mode` accept it as a no-op (a37).

The first plan write of a seat starts its local display: a dashboard supervisor
and dashboard process under the seat root, on 127.0.0.1 (see function map,
Dashboard + network). A seat does nothing to start or stop it; a dashboard
failure never rejects the write.

A seat may say who it is with `LATTICE_SEAT_ID` (letters, digits, `.`, `_`, `-`;
up to 64). The machine derives `seat_id`; it appears at the top level of
`session-context --json` (the turn-start read; `status --json` keeps its frozen
v1 shape, ADR 0131), and the default actor `agent` becomes the seat id
(`LATTICE_TODO_ACTOR_AGENT` still wins), so seats that share one OS user keep
their own `turn.own`. The seat's own
display and delivery state moves under `~/.lattice/seats/<seat_id>`
(`LATTICE_CONFIG_DIR` still wins when set), so the terminal identity and the
default actor `host` become per-seat as well. This is a one-time transition:
a start recorded before the seat first set `LATTICE_SEAT_ID` is retracted in
the old environment, or finished first. An unset or malformed id makes the
seat anonymous; nothing refuses. A malformed non-empty id is named in
`session-context --json` as `seat_id_ignored {value, rule}` so the typo is visible (a33).

## Turn-start read (a3, Snow 2026-11-08)

`lattice session-context --json` is the one read a seat makes at the start of a
turn (one process, one store read, ADR 0131). Schema `lattice.session_context.v2`
= v1 plus `turn` and the additive `open_plans` summary. Lattice records and shows; `turn` chooses and
assigns nothing.

| Field | Value |
|---|---|
| `open_plans` | Every [K3 open plan](dfd-display-trees.md), sorted by key. Each row has `plan_key`, `open_count` (unfinished tasks including blocked), `startable_ids` and `in_progress_ids` in task order across seats. No list or byte cuts. Empty on missing or invalid Store. |
| `turn.actor` | `{host, session, agent}` the CLI would write with now (`resolveTodoActor(env)`: `LATTICE_TODO_ACTOR_*`, else the seat defaults). |
| `turn.startable` | `todo.next_ready` as is (`plan_key, task_id, label, done_condition`). |
| `turn.own` | This seat's in-progress and blocked tasks: a task whose status is `in-progress` or `blocked` and whose latest `start` event in its plan's current journal was recorded with `actor.agent === turn.actor.agent`. Entry `{plan_key, task_id, label, status, started_at, blocked_reason, done_condition, task_kind, has_cause, cause_mode}`, sorted by plan_key then task_id (`task_kind` is `"task"|"bug"`, `has_cause` is true when a current `todo cause` note is recorded, `cause_mode` is `"cause"|"mitigation"|null`; see [dfd-todo-cause.md](dfd-todo-cause.md)). Done tasks are history and stay in `todo status`/`todo show`. A carried task whose start lies in a predecessor version appears after its rebind start (blocked carried tasks without one are not listed). The rebind start that `plan revise`, `todo dependency connect/disconnect` or `plan backchain` records keeps the actor of the start it carries, so a revision by another seat never moves the task out of its starter's `turn.own` (a16). |
| `turn.warning` | Present only when the store is missing or unreadable: `{reason}` (the status reason). `startable` and `own` are then `[]`; the read never refuses. |

`resolveProjectState` seeds the project status projection from the same K3 keys as
`status.active_plans`. Before output cuts, `projectTodoStatus` counts unfinished graph
nodes and groups the sorted ready and active IDs. A plan with only finished tasks
linked to another plan’s open work retains its K3 row with zero local work. Only
plans with local work contribute `todo.member_heads`, `coordination` and `plan_notes`
to the project read before detail truncation. Audit and finalization remain visible.
The last tree closing removes the summary row. This projection writes no state.
Standalone `lattice todo status --json` retains historical metadata.

`lattice status --json` keeps `lattice.project_status.v1` exactly; when a store
exists and work is active (`active_run_present`) its `next_action.command` is
`lattice session-context --json` instead of `lattice todo status`. Other
next_action branches are unchanged.

## Error shape

`code` names the kind; `detail.pointer` names the field; `detail.rule` names the
rule that was broken; `detail.next_action` says how to repair. A refusal caused by
an unmet dependency names the blocking task, not the flag that was passed.

## Measurement

Time for a fresh seat, without documents, to author its first plan and start one
task; number of schemas it had to read. Baseline 2026-11-07: about two hours and
four schemas (supervisor's own seat). Target: minutes and zero.

## Ownership

Supervisor (Lattice統括) owns this contract; Plan/lifecycle implements the input
and error shape (tasks t03, t04, t05, t06, t19 of plan
lattice-modernization-20261107); Store implements the append and revision reader
(t02, t10); Surfaces implement per-seat state and identity (t07). Changes to this
file travel in the same diff as the implementation they govern.
