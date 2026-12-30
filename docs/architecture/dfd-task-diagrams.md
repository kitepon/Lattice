# Data flow: the diagrams of a task (`todo diagrams`, 2026-12-31)

Status: design, for Eternity's audit. No code yet. Host contract: BellTeam "no code without the diagrams of its goal"
(audited 2026-12-31). Lattice records and checks; it never refuses a start, an edit or a done because diagrams are missing.
The host decides what a missing set means. Roles: [function map](function-map.md). Plan module: [module](modules/plan/README.md).

## Words

| Word | Meaning |
|---|---|
| Set | three verified references (function, data flow, state) recorded on one task by `diagrams_recorded` |
| Source of a task | the task itself when it has a set; else, on every upstream path in the same plan, the first task with a set. Several paths may give several sources. A retired task is passed through and is never a source |
| Upstream | hard dependencies, joins and in-chart ledger edges of the same plan; other plans and 接続 do not count |
| Branched task | an open task (pending, in-progress, blocked) with a parallel open task (neither upstream nor downstream of it) that shares an upstream task with it. A drawing task is never branched and never makes another task branched |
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
  Rule --> Disp --> Host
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
| none | `set` | caller holds the task (in-progress, last start by this actor), not branched, V1-V7 pass | recorded | `lattice.todo_diagrams_result.v1` |
| none | `set` | a reference fails | none | `DIAGRAMS_REFUSED`, `failures[]` complete |
| none | `set` | caller does not hold it | none | `DIAGRAMS_NOT_HOLDER`, names `todo start` |
| none | `set` | branched | none | `DIAGRAMS_BELONG_UPSTREAM`: parallel tasks, sources with their lanes, drawing tasks of the plan, the `need` command |
| none | `need` | no open drawing task in the plan | waiting | new drawing task before the caller and the pending `--also` tasks |
| none | `need` without `--join` or `--new` | an open drawing task exists | none | `DRAWING_TASK_EXISTS`, lists them |
| none | `need --new <reason>` | | waiting | as the first `need`; the reason is kept in the mark |
| none | `need --join <drawing task>` | open drawing task | waiting | edges only |
| none | `need --join <drawing task>` | drawing task is done and has a set | recorded | edges only; the caller keeps its start |
| waiting | drawing task records its set and is done | | recorded | inherited through the edge |
| waiting | drawing task is done without a set | | none | its `done` succeeds and says `diagrams_missing` with the `set` command; its lane may still `set` |
| waiting | drawing task is retired | | none | `need` or `set` again |
| waiting | drawing task is retracted | | waiting | its lane is offered it again |
| recorded | `set` again on the source | caller is the lane of the source task or the creator of the plan; any state except retired | recorded | the latest event counts for every branch; the earlier one stays in the journal |
| recorded | `set` on a branched downstream task | | recorded | `DIAGRAMS_BELONG_UPSTREAM` |
| recorded | `set` on an unbranched downstream task by its holder | V1-V7 pass | recorded | it becomes its own source |
| any | plan revision that keeps the task | | same | latest record and mark carried |
| any | plan revision that removes the task, or `retire` | | none | not a source any more |
| any | restart, archive read | | same | read from the chain |
| any | crash during `need` | before the manifest switch | same as before | one revision: nothing half-written; call again |
| any | crash between start and record in `todo start` with references | | started, none | call `set` |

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
- The revision API takes the marks of the tasks it adds, so the task and its mark appear with the same manifest switch.
- An identical `set` again answers `unchanged` and appends nothing.
- The plan-scoped head already enters `todo display source`, so a host sees each change.

## The caller in `need`

- In-progress caller: the revision migrates it with `reset` (back to pending) inside `withStartRetractionGuard`, as a retract
  releases its runtime intake. No `start_retracted` is written, so the host records no retract hold.
- `--also` takes tasks of the same goal. Pending ones get the edge. In-progress ones are never stopped: they come back in
  `without_set[]` and join by themselves (`need --join`).
- `without_set[]` also lists every parallel task of the caller that has no source, so none is forgotten.
- `--lane <drawer>` is required for a new drawing task. Title, purpose and design memo are generated from the caller and the
  `--also` tasks. An edge that would close a cycle is refused as in `todo predecessor add`.
- Works on a plan bound to a feature chain. A plan that takes no light revision (source-bound, or older than v7) cannot get a
  drawing task: there the branched rule does not apply and `set` is the way.

## The check (V1-V7)

`<ref>` = `[<repository>@][<40-hex commit>:]<path>#<heading>`. Default repository: the one bound to the chart. Default commit: the
tip of its default branch in the diagram store. `#Parent / Child` names a repeated heading by its path.

| # | Rule | Failure |
|---|---|---|
| V1 | all three references are given | `diagram_missing` |
| V2 | the repository is listed | `repository_not_listed` |
| V3 | the commit is reachable from `refs/remotes/origin/*` | `commit_not_found` |
| V4 | the path is a regular Markdown file of that commit, at most 1 MiB (no symlink) | `file_not_found` |
| V5 | the heading text matches exactly and once, fenced code ignored; the section ends at the next heading of the same or a higher level | `heading_not_found`, `heading_ambiguous` |
| V6 | function, data flow: a mermaid flowchart or sequence diagram with an edge. State: a mermaid state diagram with an edge, a table with state-transition columns and a data row, or `Stateless: <reason>` | `no_diagram_in_section` |
| V7 | three different sections, none inside another | `same_section` |

State-transition columns: the header has `State`, `Event` and `Next` or `Next State` (case ignored), in any order, other columns
allowed. BellTeam's stateful-table header (`Row ID, State, Event, Next State, Exit/Abort, Test ID`) passes; demanding exactly
that header would refuse this document and the host contract itself.
The machine does not judge whether a diagram is right, current or about this goal.

## Diagram stores and the fetch

| Step | Input | Output | Failure |
|---|---|---|---|
| Listing | `LATTICE_DIAGRAM_STORES` (root directory) and `LATTICE_DIAGRAM_REPOS` (`owner/repo`, comma-separated), both from the host's environment; a seat cannot pass either | the list for V2 | root unset = standalone: the only repository is the chart's own Git repository with its `refs/remotes/origin/*`, and nothing is fetched |
| `lattice diagrams fetch --repo <owner/repo> [--limit-seconds <n>] --json` | a listed repository; the credential, if any, comes only through Git's own environment | bare store `<root>/<owner>/<repo>.git`, made on first use; refspec `+refs/heads/*:refs/remotes/origin/*`, `--prune --no-tags`; origin's default branch noted | `DIAGRAM_UNREADABLE` (unreachable, time limit: call again), `DIAGRAM_REPO_AUTH_FAILED` (host setting) |

- The first fetch takes the whole history; the host runs it when it lists the repository, with its own limit. Later ones default to 25 s.
- It reads no chart, takes no Store lock and never prompts (`GIT_TERMINAL_PROMPT=0`). The host skips it when every named commit is
  already present, and runs one fetch per repository at a time.
- A failed fetch leaves the store as it was; `set` still passes when its commits are there.
- Never the chart checkout: a fetch there writes `FETCH_HEAD` and `.git/shallow`, which [K7 sync](dfd-charts-read.md) reads.
- GitHub addresses only, https or ssh, compared as `owner/repo`. A URL with a credential in it is refused.

## Ports

| Port | Command | Result |
|---|---|---|
| P1 | `todo diagrams set --plan --task --function --data-flow --state`; `todo start` takes the same three | the record. `todo start` always starts as today and adds `diagrams: {recorded, failures}` |
| P2 | `todo diagrams need --plan --task --lane [--also a,b] [--join <task> \| --new <reason>]` | `{drawing_task_id, created, waiting[], without_set[]}` |
| P3 | `lattice diagrams fetch` | above |
| P5 | `todo display read` (full, `--compact`, `--open`): each member gets `diagrams: [{task_id, recorded, sources[], branched, drawing}]` for its open tasks; `todo show` adds the references; `todo diagrams show --plan --task` gives one task | additive fields |

## Guards

| Guard | Protects | Ends by |
|---|---|---|
| holder check on `set` | overwriting another seat's record | `todo start`; the source's lane and the plan's creator may replace |
| branched check on `set` | two diverging sets for one goal | `need`, `need --join` |
| repository list | wrong connection target: the host fetching any address a seat names | the host lists it |

## Build

| Part | Owner | Files |
|---|---|---|
| Kinds, validators, projection of records and marks, carry, marks in the revision API, display fields | Store (Ludmilla) | `todo-contracts.mjs` (agreed with Alice), `todo-store-write.mjs`, `todo-store-view.mjs`, `todo-store-revision.mjs`, `todo-store-phase-revision.mjs` |
| Verifier, fetch | Plan (Alice) | new `diagram-check.mjs`, `diagram-store.mjs` |
| Source and branched rule, commands, start option, done notice, help, seat contract | Plan (Alice) | new `todo-diagrams.mjs`, `todo-cli-diagrams.mjs`; `todo-cli-start.mjs`, `cli-help.mjs`, `seat-contract.md` |

Acceptance: the published 0.140.2 reads a chart holding both events as `newer_lattice_value`; a chart without them keeps every
byte and every result except the additive display field.
