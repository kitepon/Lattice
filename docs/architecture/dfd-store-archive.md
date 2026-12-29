# Archive of finished trees

Status: AUDITED (Eternity, CONDITIONAL_PASS @17355055; conditions A1-A8 are folded in below; A9 and the restore parts of the others fell away with the restore; plan `bug-lattice-live-write-cpu-20261229`). Owner ruling 2026-12-29: finished trees leave the working store. What to do about the size of the archived data (compaction, deletion, retention) was out of scope of that plan; lossless compaction of superseded versions, archived plans included, is designed in [version compaction](dfd-store-version-compact.md#sealed-segments-and-archived-plans-archived-plan-compact-20261230) (plan `archived-plan-compact-20261230`). The move itself deletes nothing. Removing an archived plan's files and restoring them, only on a host's call, is the [offload port](dfd-store-offload.md). This replaces the withdrawn L1-L4 cache amendment.

Owners: Store, the archive and its move (Ludmilla `bot-d93014d1`); Plan, commands and projections (Alice `bot-97f2d937`). BellTeam consumes unchanged commands (Flora `bot-7e777fe5`).

## Evidence

Copy of the live charts root (251 charts, 3,300 plans, 6.4 GB). The `bellteam` chart has 821 plans, 794 of them closed; 5.1 GB is one closed plan's old versions. Every command reads all 821 plans, and every readiness view reads 27 other charts in full. Earlier narrowing did not reach the Store: `display read --open` (0.113.0) limits what is returned, and the closed-member cache (0.137.1) makes finished plans cheaper to read. Both still read every plan.

Prototype: the same copy with the groups defined below removed from the manifests and folders, product code unchanged (0.137.1). `bellteam` keeps 84 plans, the whole root 409, and the root shrinks to 335 MB.

| Command | 0.137.1, alone | 0.137.1, 8 readers | Archived, 8 readers |
|---|---|---|---|
| `todo start` | 6.9-10.3 s | 12.8 s | 0.9-1.5 s |
| `todo done` | 9.5 s | not measured | 1.0 s |
| `todo retract` | 6.4 s | 19.9 s | 0.9 s |
| `witness declare` | 6.5 s | not measured | 0.8 s |
| `todo note` | 1.7-2.1 s | 3.3 s | 0.5 s |

The live service measured 17-26 CPU-s per write; the copy with 8 readers reaches 18.4. The prototype has no archive index, so the product adds the cost of reading it. 0.137.1 ran `status` and `todo verify` normally with an extra `.lattice/todo/archive/` folder present.

## What moves (A1, A2, A8)

- The narrowing moves from the display to the archive (Owner, 2026-12-29): a finished tree leaves the working store, and the display shows what is there. The judgment is the existing one (`projectTodoTrees`, `isOpenTree`); the display's per-task filter in `openDisplayResult` is removed.
- The unit is the plan. A plan stays when it holds a task of an open tree, when it has a pending audit (a declared open Phase or the implicit audit of a phaseless plan) or a pending structure finalization, or when a live reference (hard dependency, join, phase acceptance, plan-scoped edge) links it to a plan that stays. Every other plan moves; the plans linked to each other are the group.
- The last condition keeps references from dangling, for older versions too. On the live copy it holds back one plan in `bellteam`: 83 by the display rule, 84 in all. Finished trees inside a plan that stays are not split off.
- If every group of a chart is finished, the group finished last stays: a manifest needs at least one plan.
- There is no age or size condition.

## When (A3)

- Archiving is the last step of a command that finished a group, after its views, notices, pushes, relations and notes. It takes the lock again by itself, settles the pending operation receipt first, and judges the group again under the lock.
- The step moves every finished group of the chart, not only the one just finished, so an existing chart is cleared by its next finishing command.
- `lattice todo archive [--json]` moves everything already finished and publishes one manifest for the whole batch. BellTeam runs it once per chart as part of taking the new version, since the unfiltered display would show all finished work until then.
- A failed move never fails the command: the group is tried again by the next such command or `todo archive`.
- A `--commit-store` command commits its own write only and does not move; `todo archive --commit-store` moves and commits. The finishing commands are `done`, `retire`, `phase accept`, `phase close-unaudited` and `structure finalize`.

## Where (A6, A7)

- `.lattice/todo/archive/plans/<plan_key>/` (the whole plan folder with its retained versions) and `.lattice/todo/archive/notes/<plan_key>/`, moved by rename on the same file system. This is inside the commit, rollback and path-check scope of `--commit-store`. The move deletes and rewrites nothing.
- `archive.json` in the plan's own folder holds the manifest descriptor and the move state. It is the source of truth and travels with the rename.
- `.lattice/todo/archive/index.json` is derived from those files and the plans. Per plan: title, goal, finish time; per task: state, title, content digest, last event, `tree_id`, and the connections it waits on.
- `.lattice/todo/archive/summary.json` is derived too: closed tree and task totals and the last activity, so `display read` need not parse the index.
- Files kept by plan key elsewhere (relations, splits, structure, notices) stay where they are and are read by key as today.

## Locks (A4, A5)

- The move holds the Store lock, then the notes lock (the order of the git transaction), and settles the notes receipt before moving.
- The note writer checks inside its lock that the plan is in the working store; if not, it answers that the plan is archived.
- A reader without the lock that misses a file reads the manifest again and retries if its digest changed. Only an unchanged manifest makes a missing file an error.
- A reader never finishes a rename. It looks for the plan in both places; only a lock holder repairs.

## Who reads it

| Reader | Archive |
|---|---|
| every write, `status`, `session-context`, `charts source`, `charts list`, wait graph | never |
| Runtime pull run: `run intake accept` and `run intake` of an already intaked task, whose bound plan left the working store | that plan only (`readTodoArchivedPlan`); the working store wins while the plan is in it. Its boundary files left with it and it cannot be recompiled, so a re-intake returns the recorded intake unchanged; an intake already on hold stays on hold until `run close` releases it |
| `display read` | summary only, for `closed` and the last activity. `--open` no longer filters: it returns every plan of the working store (Owner, 2026-12-29), because archiving now does the narrowing. `closed` keeps its meaning, all finished trees of the chart: the archived ones plus those still in a plan that stays |
| external edge or 接続 to a task that is not in the working store, `connect condition add` naming one, and the list of tasks waiting on a target (both directions) | index only; the answer equals a full read (state, reason, content digest) |
| the before/after comparison of connections | a plan that left the view but is in the index is archived, never `target_removed` |
| `todo show`, `plan show`, `note list` naming an archived plan | that plan only |
| `display history` | index, then the plans of the page asked for; it still lists every finished tree, archived or still in a plan that stays |
| Gantt and the full `display read` lists | working store only; archived work is in `display history` |
| `todo verify` | only with `--archive`; without it the result says how many plans it did not check |
| any write to an archived plan (`reopen`, `phase reopen`, `plan revise`, `todo add`, a note, a new edge on a waiting task) | index only; nothing is written, and the answer says the plan is archived and that follow-up work goes into a new plan |
| `plan create` with an archived key | index only; refused as an existing key, as today |
| `todo compact` | every archived plan: superseded versions only, under the Store lock ([version compaction](dfd-store-version-compact.md#sealed-segments-and-archived-plans-archived-plan-compact-20261230)) |

An index that is missing or unreadable answers `unread`, never `missing`: missing reads as gone and would stop blocking. The next lock holder rebuilds it. Command names and exit codes stay the same. A result gains `archived: true` where it shows an archived plan. `display read` of a chart with archived work adds `archive: {state: 'read', closed, last_activity_at}` (or `{state: 'unread'}`, with `closed` then counting the working store only). An unread index of another chart reads as the existing `chart_unreadable`. `todo verify` without `--archive` adds `archived_unchecked`.

A finished plan's `plan_notes`, `coordination` and `cross_plan_findings` rows leave `status` with it: `status` never reads the archive.

## Ports

Store publishes these from `src/todo-store.mjs`; names and shapes are in `src/todo-store-archive.mjs`.

| Port | Use by Plan |
|---|---|
| `finishedTodoArchivePlanKeys(store, {heldPlanKeys})` | pure; after a write, whether there is anything to move |
| `archiveFinishedTodoTrees({repoRoot, heldPlanKeys, now})` | `todo archive` and the last step of a command, every finished group of the chart; `heldPlanKeys(view)` returns the plans with a pending structure finalization |
| `readTodoArchiveIndex`, `readTodoArchiveSummary` | connections, history, `plan create`; `display read` totals |
| `readTodoArchivedPlan({repoRoot, planKey, now})` | show, note list, history page |
| `assertTodoPlanNotArchived`, `todoPlanArchivedError` | the answer to a write aimed at an archived plan (`PLAN_ARCHIVED`) |
| `todoPlanFolderRef(repoRoot, planKey)` | by-key readers of a plan folder (the purpose chain's `backchain.json`) |
| `isOpenTree` | the one open/closed judgment, with Plan's `projectTodoTrees` |

A plan has no title or goal field, so the index carries none; a reader that shows them reads the plan.

In the move, `archive/pending.json` names the plans being moved or still to be moved, so a lock holder finds an interrupted move without
opening the archive. The index is written with step 1, before the manifest changes, so a plan missing from the
working store is always in the index; step 4 marks `archive.json` archived and writes the summary. A reader that
loses a plan under it sees that the manifest was published and reads again.

## Data flow

```mermaid
flowchart LR
  Cmd["command: commit, views, notices, pushes, notes"] --> Fin{"group finished?"}
  Fin -- no --> End["result"]
  Fin -- yes --> Lock["Store lock, notes lock, settle receipts, judge again, check target folders"]
  Lock --> Desc["1. archive.json in each plan folder: moving"] --> Man["2. manifest without the group"] --> Ren["3. rename plan and notes folders"] --> Ok["4. archive.json: archived; index and summary"] --> End
  Daily["daily commands"] --> Work[("working store")]
  Look["show / history / connections"] --> Work
  Look --> Index[("archive index")] --> Arch[("archived plan")]
```

## State table (per plan)

Every repair is done by the next lock holder.

| State | Event | Next | Guarantee |
|---|---|---|---|
| working | its group finishes, or `todo archive`, and no target folder exists | moving | `archive.json` is on disk before the manifest changes |
| working | a target folder already exists | working | nothing changes; the result names the plan |
| moving, still in the manifest | crash | working | `archive.json` is removed; nothing had moved |
| moving, out of the manifest | crash, or a rename fails (open file on Windows) | archived | readers find the plan where it still is; `pending.json` keeps naming it, and each lock holder repeats the rename, each skipped if already done |
| moving, out of the manifest | a later batch moves | archived | the batch is added to `pending.json`, never replaces it |
| archived | `show`, `history`, connection | archived | read only |
| any | index or summary missing or unreadable | rebuilt | from the `archive.json` files and the plans, in the archive folder or named by `pending.json`; until then a read answers `unread` |

## Named protections

- Data loss: rename only, never delete; the descriptor precedes the manifest change; the Store and notes locks cover all four steps.
- Overwriting: an existing target folder stops that group's move; the plans stay readable in the working store.

## Compatibility

0.137.1 reads and writes the working store of an archived chart but cannot show archived plans, and reads a connection to one as gone.

## Acceptance

- On a copy of the live charts root: `todo archive` completes on every chart; start, done, retract, declare and note each finish under 5 s with 8 concurrent readers.
- `status` and `display read --open` give the same open tasks, startable tasks, waits and closed totals before and after (`display read --open` additionally carries the finished trees of plans that stay); every surface that prints connections gives the same answers (`plan_notes`, `coordination` and `cross_plan_findings` owned by archived plans leave `status` with them). One limit: the list of tasks waiting on a target scans only the charts the wait-graph index still links, so a link held only by archived waiters can drop out of it.
- An archived task can be shown, a write to it changes nothing and says it is archived, and history lists the same finished tasks as before.
- A chart whose plans are all finished; a chart where a finished plan references a finished task of an open plan (A1).
- Readers looping during `todo archive` never fail; a note written during a move is kept.
- `--commit-store` followed by a fresh clone keeps the archive.
- 0.137.1 runs status, start and done on an archived chart.
- A process killed after each step of the move recovers on the next write with no plan lost.
