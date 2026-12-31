# Data flow: the diagrams of a task (`todo diagrams`, 2026-12-31)

Status: design, audited 2026-12-31. Host contract: BellTeam "no code without the diagrams of its goal"
(audited 2026-12-31). Lattice records and checks; it never refuses a start, an edit or a done because diagrams are missing.
The host decides what a missing set means. Roles: [function map](function-map.md). Plan module: [module](modules/plan/README.md).

## Words

| Word | Meaning |
|---|---|
| Set | three verified references (function, data flow, state) recorded on one task by `diagrams_recorded` |
| Source, gap | walk every upstream path from the task, the task itself first; each path stops at the first task, retired ones passed through, that has a set (a source) or is a drawing task without one (a gap). A path that ends without either counts for nothing |
| Recorded | at least one source and no gap |
| Upstream | hard dependencies, joins and in-chart ledger edges of the same plan; other plans and 接続 do not count |
| Branched task | an open task (pending, in-progress, blocked) with a parallel open task (neither upstream nor downstream of it) that shares an upstream task with it. A drawing task is never branched and is never that parallel task, but it counts as the shared upstream task of the tasks behind it |
| Holder | the agent of the last `start` of an in-progress task in the current plan version (rebind included, `historical_import` excluded), the rule `todo start` uses. Not the session: an account-slot switch renames it, and a clone is the same Bot |
| Drawing task | a task carrying the mark `diagrams_needed` |
| Diagram store | one bare Git repository per listed repository, under a root the host names |

## Function diagram

```mermaid
flowchart LR
  Seat["seat, through the host"]
  Host["host: BellTeam lattice module"]
  subgraph Plan["Plan and lifecycle (Alice)"]
    Cmd["todo diagrams set / need / show, todo start with references"]
    Rule["projectTaskDiagrams: source, branched, drawing (pure)"]
    Ver["diagram verifier (local objects only)"]
    Fetch["lattice diagrams fetch (host command)"]
  end
  subgraph Store["Store (Ludmilla)"]
    Chain["plan-scoped chain: diagrams_recorded, diagrams_needed"]
    Rev["plan revision, carries both"]
    Disp["display read"]
  end
  Bare["diagram stores (bare Git)"]
  Origin["Git origin"]
  Seat --> Cmd
  Host -->|"before set, outside every lock"| Fetch
  Fetch --> Origin
  Fetch --> Bare
  Cmd --> Ver --> Bare
  Cmd --> Rule
  Cmd -->|"append under the write lock"| Chain
  Cmd -->|"need: one revision"| Rev --> Chain
  Chain --> Rule
  Disp --> Rule
  Rule -->|"member.diagrams"| Host
```

## Data flow

```mermaid
sequenceDiagram
  participant H as Host
  participant P as Plan command
  participant V as Verifier
  participant D as Diagram store
  participant S as Store
  H->>P: diagrams fetch, no chart named
  P->>D: git fetch of all branches, prune
  H->>P: todo diagrams set with three references
  P->>V: check V1 to V7
  V->>D: read commit, file and section
  alt a reference fails
    P-->>H: DIAGRAMS_REFUSED, every failure listed
  else all pass
    P->>S: append diagrams_recorded, holder and plan version checked again under the lock
    S-->>H: recorded set
  end
  H->>P: todo diagrams need
  P->>S: one revision: drawing task, its mark, edges, caller back to pending
  S-->>H: drawing task, tasks still without a set
```

## State transition table

The set of a task. "Recorded" and "waiting" are derived from the chain and the edges; no task state and no task kind is added.

| State | Event | Guard | Next | Result or refusal |
|---|---|---|---|---|
| none | `set` | caller is the holder, not branched, V1-V7 pass | recorded | `lattice.todo_diagrams_result.v1` |
| none | `set` | a reference fails | none | `DIAGRAMS_REFUSED`, `failures[]` complete |
| none, waiting | `set` on a drawing task, any state except retired | caller is its holder, its lane or the creator of the plan; V1-V7 pass | recorded | also after a done without a set |
| none | `set` | caller may not | none | `DIAGRAMS_NOT_HOLDER`, names `todo start`; when the task is in progress by this agent without a start in this plan version, `todo start --rebind --reason <text>` |
| none | `set` | branched | none | `DIAGRAMS_BELONG_UPSTREAM`: parallel tasks, sources with their lanes, drawing tasks of the plan, the `need` command |
| none, or recorded by an upstream source | `need` | no open drawing task in the plan | waiting | new drawing task before the caller and the pending `--also` tasks |
| recorded by its own set | `need` | | recorded | `DIAGRAMS_RECORDED`, names `set` |
| any | `need` for an in-progress task of another holder, or a done, blocked or retired one | | same | `DIAGRAMS_NOT_HOLDER`, or the task-state refusal |
| none | `need` without `--join` or `--new` | an open drawing task exists | none | `DRAWING_TASK_EXISTS`, lists them |
| none | `need --new <reason>` | | waiting | as the first `need`; the reason is kept in the mark |
| none | `need --join <drawing task>` | open drawing task | waiting | edges only; an in-progress caller goes back to pending, as with a new one |
| none | `need --join <drawing task>` | drawing task is done and has a set | recorded | edges only; the caller keeps its start |
| none, waiting | `need` in every form; judged before the rows below | a gap of the caller or of an `--also` task is a done drawing task: another drawing could not close that gap | same | `DRAWING_TASK_MISSING_SET`, lists them and names the ways on in this order: `set` on it (its lane or the plan's creator); leave the `--also` task out when only that one has the gap; `todo retire` it, which cannot be undone, and call `need` again |
| none | `need --join <task>` | not a drawing task, retired, or done without a set and no gap of the caller | none | `NOT_A_DRAWING_TASK`, `DRAWING_TASK_RETIRED`, `DRAWING_TASK_MISSING_SET` (names `set` on it, or `need` without this `--join`, with `--new <reason>` when another drawing task is open; never retire) |
| waiting | `need --new <reason>` again | the caller already waits on an open drawing task marked with the same reason | waiting | as `need --join` of that task: a pending `--also` task without the edge gets it; `unchanged` when no edge is missing, so a call whose answer was lost can be repeated |
| any | `need` for a drawing task itself | | same | `TODO_TRANSITION_REFUSED` (`diagrams_need_on_drawing_task`), names `set` |
| waiting | drawing task records its set and is done | | recorded | inherited through the edge |
| waiting | drawing task is done without a set | | none | its `done` succeeds and says `diagrams_missing` with the `set` command; its lane or the plan's creator may still `set`, or it is retired and `need` called again |
| waiting | drawing task is retired | | none | `need` or `set` again |
| waiting | drawing task is retracted | | waiting | its lane is offered it again |
| recorded | `set` again on the source | caller is the holder or lane of the source task or the creator of the plan; any state except retired | recorded | the latest event counts for every branch; the earlier one stays in the journal |
| recorded | `set` on a branched downstream task | | recorded | `DIAGRAMS_BELONG_UPSTREAM` |
| recorded | `set` on an unbranched downstream task by its holder | V1-V7 pass | recorded | it becomes its own source |
| any | plan revision that keeps the task | | same | latest record and mark carried |
| any | plan revision that removes the task, or `retire` | | none | not a source any more |
| any | restart, archive read | | same | read from the chain |
| any | crash during `need` | before the manifest switch | same as before | one revision: nothing half-written; call again (id and text of the drawing task come only from the arguments and the plan, so the same call builds the same revision) |
| none | `todo start` with a snapshot ([rules](dfd-diagrams-compare.md#todo-start)) and no references | the touched modules are certain (declared functions, or a lane that owns exactly one module) and all moved | recorded | one `diagrams_recorded`, all three kinds naming `module.c4#module` of the first module |
| none | the same | a module has not moved, or the modules are only a guess | none | shown in `diagram_context`, not recorded |
| none | the same | the diagram store lacks the snapshot commit | none | started; `failures` names `commit_not_found`; the next `start` or `set` records it |
| recorded, waiting | the same | | same | nothing is overwritten |
| none, branched task | the first row, or `set` with three `module.c4#module` references | | recorded | the branched rule does not apply: `module.c4` is one shared model, so nothing can diverge |
| none | crash between start and record in `todo start` with a snapshot | | started, none | the same `todo start` again records it |
| recorded | the snapshot is removed, or the module falls back to Converted | | recorded | the record names a commit and stays true |
| any | crash between start and record in `todo start` with references | | started, none | call `set`, or the same `todo start` again |
| any | `todo start` with references on a task this agent already holds | | as `set` | `unchanged` start, `set` still runs, `diagrams` in the result |
| any | `todo start` with references that does not start (split hold, refusal) | | same | nothing recorded |

## Events (Store)

Both are plan-scoped kinds beside `connection_*`: `task_id` and `phase_id` of the event are null, the task is in the payload,
the schema is that chain's own `lattice.todo_event.v3` on every plan version.

| Kind | Payload |
|---|---|
| `diagrams_recorded` | `{task_id, function, data_flow, state}`; each `{repository, commit, path, heading, blob}` (`repository` = `owner/repo`, `blob` = the file's Git object id) |
| `diagrams_needed` | `{task_id, reason}`; `task_id` = the drawing task, `reason` = the `--new` text or null |

- New kinds only: no known event, plan, manifest or chart-meta shape changes, so a Lattice that does not know them answers
  `UNSUPPORTED_SCHEMA / newer_lattice_value` ([newer value](dfd-store-newer-value.md)), never corrupt.
- `carriedPlanScopedChain` copies the latest record and the mark of each kept task with its actor and time. A `reset` task keeps both.
- The revision API takes `addedDiagramMarks` (`[{task_id, reason}]`), apart from `splitMarks` (refused on a plan bound to a feature chain), for bound and
  unbound plans alike, and `carriedPlanScopedChain` appends them, so the task and its mark appear with the same manifest switch.
- An identical `set` again answers `unchanged` and appends nothing.
- The plan-scoped head already enters `todo display source`, so a host sees each change.
- Store ports: `appendTodoEvent` with `diagrams_recorded` (Plan's `validateProspectiveEvent` runs under the write lock; identical
  set = `{unchanged, target_event_digest}`; no `operation`), `applyPhaseTodoRevision({addedDiagramMarks})` (tasks new in the
  desired plan; refused otherwise and on revision v3), `projectTodoTaskDiagrams(events)` -> `{records, marks}` by task id.

## The caller in `need`

- In-progress caller: the revision migrates it with `reset` (back to pending) inside `withStartRetractionGuard` (reason
  `start_retracted`), as a retract releases its runtime intake; without a start in this plan version there is no intake and no
  guard. Other in-progress tasks are carried and rebound to their own holder. No `start_retracted` is written, so the host records no retract hold.
- `--also` takes tasks of the same goal; the caller named again is ignored, a done or retired one is refused. Pending ones get the edge. In-progress ones are never stopped: they come back in
  `without_set[]` and join by themselves (`need --join`).
- `without_set[]` also lists every parallel task of the caller that is not recorded, so none is forgotten.
- `--lane <drawer>` is required for a new drawing task. Title, purpose and design memo are generated from the caller and the
  `--also` tasks; the purpose names what those tasks can do then, not the drawing (`isPurposeWorkRestatement`). Its phase is the
  caller's, or that of an `--also` task when it comes before the caller's, so no target's phase gate waits on it. An edge that would close a cycle is refused as in `todo predecessor add`.
- `need` counts as a plan revision (`writesTodoStore`, `revisesPlan`, `changesChart`), `set` as a store write: witnesses migrate
  and the write returns its notices. A drawing task has no 前工程, so it has no notice of its own: the host's round offers it.
- Works on a plan bound to a feature chain. Where `lightRevisionExpresses(member)` is false no drawing task can be added: there the
  branched rule does not apply, and `need` answers `DIAGRAMS_NEED_UNSUPPORTED`, naming `set`.

## The check (V1-V7)

`<ref>` = `[<repository>@][<40-hex commit>:]<path>#<heading>`. Default repository: the one bound to the chart. Default commit: the
tip of its default branch in the diagram store. `#Parent / Child` names a repeated heading by its path; a heading that
itself reads `Parent / Child` is tried first. Closing `#` of a heading are ignored. Only ATX headings (`#`) count.

| # | Rule | Failure |
|---|---|---|
| V1 | all three references are given | `diagram_missing` |
| V2 | the repository is listed | `repository_not_listed` |
| V3 | the commit is reachable from `refs/remotes/origin/*` | `commit_not_found` |
| V4 | the path is a regular Markdown, `.c4` or `.machine.json` file of that commit, at most 1 MiB (no symlink). [How V4 to V6 read the last two](dfd-diagrams-compare.md#references-to-the-new-diagrams) | `file_not_found` |
| V5 | the heading text matches exactly and once, fenced code ignored; the section ends at the next heading of the same or a higher level | `heading_not_found`, `heading_ambiguous` |
| V6 | function, data flow: a mermaid `flowchart`, `graph` or sequence diagram with an edge. State: a mermaid state diagram with an edge, a table with state-transition columns and a data row, or `Stateless: <reason>` | `no_diagram_in_section` |
| V7 | three different sections, none inside another (compared within one repository, commit and path) | `same_section` |

State-transition columns: the header has `State`, `Event` and `Next` or `Next State` (case ignored), in any order, backticks
ignored, other columns allowed; the separator row and at least one data row follow. BellTeam's stateful-table header (`Row ID, State, Event, Next State, Exit/Abort, Test ID`) passes; demanding exactly
that header would refuse this document and the host contract itself.
The machine does not judge whether a diagram is right, current or about this goal.

## Diagram stores and the fetch

| Step | Input | Output | Failure |
|---|---|---|---|
| Listing | `LATTICE_DIAGRAM_STORES` (root directory) and `LATTICE_DIAGRAM_REPOS` (`owner/repo`, comma-separated), both from the host's environment; a seat cannot pass either | the list for V2 | root unset = standalone: the only repository is the chart's own Git repository (`repo` of `chart.json`, else `remote.origin.url`) with its `refs/remotes/origin/*`, and nothing is fetched; without `refs/remotes/origin/HEAD` a reference must name its commit |
| `lattice diagrams fetch --repo <owner/repo> [--limit-seconds <n>] --json` | a listed repository; the credential, if any, comes only through Git's own environment | bare store `<root>/<owner>/<repo>.git`, made on first use; refspec `+refs/heads/*:refs/remotes/origin/*`, `--prune --no-tags`; origin's default branch kept as `refs/remotes/origin/HEAD` | `DIAGRAM_UNREADABLE` (unreachable, time limit: call again), `DIAGRAM_REPO_AUTH_FAILED` (host setting), `DIAGRAM_REPO_NOT_LISTED` |

- At the limit git and its transport helpers stop together: their process group gets `SIGTERM`, then `SIGKILL`; Windows has no
  group, so `taskkill /T /F` stops the tree from git while git is still alive (forced: a left lock waits for the sweep below).
- The first fetch takes the whole history; the host runs it when it lists the repository, with its own limit. Later ones default to 25 s.
- It reads no chart and no working directory (`CWD_FREE_COMMANDS`), takes no Store lock and never prompts (`GIT_TERMINAL_PROMPT=0`).
  The host skips it only when every reference names a full commit already reachable from the stored default branch: another branch
  may have been deleted since. It runs one fetch per repository at a time.
- Making the store is safe to repeat. `tmp_pack_*` files older than an hour and `*.lock` files older than 10 minutes, left by a
  killed fetch, are removed first. A repository that is not listed is `DIAGRAM_REPO_NOT_LISTED`; a first fetch that fails removes
  the store it made.
- A failed fetch leaves the store as it was; `set` still passes when its commits are there.
- Never the chart checkout: a fetch there writes `FETCH_HEAD` and `.git/shallow`, which [K7 sync](dfd-charts-read.md) reads.
- GitHub addresses only, https or ssh, compared as `owner/repo`. A URL with a credential in it is refused.

## Ports

| Port | Command | Result |
|---|---|---|
| P1 | `todo diagrams set --plan --task --function --data-flow --state`; `todo start` takes the same three. Each is optional to the parser: a missing one is V1's `diagram_missing`, listed with the others | the record. `todo start` starts as today and adds `diagrams: {recorded, failures}`; a branched task gives the failure `DIAGRAMS_BELONG_UPSTREAM` |
| P2 | `todo diagrams need --plan --task --lane [--also a,b] [--join <task> \| --new <reason>]` | `{drawing_task_id, created, waiting[], without_set[]}` |
| P3 | `lattice diagrams fetch` | above |
| P5 | `todo display read` (full, `--compact`, `--open`): each member gets `diagrams: [{task_id, recorded, sources[], branched, drawing}]` for its open tasks, added by Plan's `displayRead` to the Store's view before it is compacted; `todo show` adds the references; `todo diagrams show --plan --task` gives one task | additive fields |

## Guards

| Guard | Protects | Ends by |
|---|---|---|
| holder check on `set` and `need` | overwriting another Bot's record; stopping another Bot's work | `todo start`; the lane of a drawing or source task and the plan's creator may `set` |
| branched check on `set` | two diverging sets for one goal | `need`, `need --join` |
| repository list | wrong connection target: the host fetching any address a seat names | the host lists it |

## Build

| Part | Owner | Files |
|---|---|---|
| Kinds, validators, projection of records and marks, carry, marks in the revision API, `diagrams` passed through the compact view | Store (Ludmilla) | `todo-contracts.mjs` (agreed with Alice), `todo-store-write.mjs`, `todo-store-view.mjs`, `todo-store-revision.mjs`, `todo-store-phase-revision.mjs` |
| Verifier, fetch | Plan (Alice) | new `diagram-check.mjs`, `diagram-store.mjs`; `bin/lattice.mjs`, `scripts/verify-cli-surface.mjs` |
| Source and branched rule, commands, start option, done notice, display field, help, seat contract | Plan (Alice) | new `todo-diagrams.mjs`, `todo-cli-diagrams.mjs`; `todo-cli.mjs`, `todo-cli-flags.mjs`, `todo-cli-classify.mjs`, `todo-cli-start.mjs`, `todo-cli-mutate.mjs`, `todo-cli-display.mjs`, `todo-cli-read.mjs`, `plan-revise.mjs`, `cli-help.mjs`, `seat-contract.md`, Plan's `module.json` |

Acceptance: the published 0.140.2 reads a chart holding both events as `newer_lattice_value`; a chart without them keeps every
byte and every result except the additive display field.
