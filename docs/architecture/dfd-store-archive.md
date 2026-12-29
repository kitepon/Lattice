# Archive of finished trees

Status: PROPOSED (plan `bug-lattice-live-write-cpu-20261229`). Owner ruling 2026-12-29: finished trees leave the working store. This replaces the withdrawn L1-L4 cache amendment.

Owners: Store, the archive and its move (Ludmilla `bot-d93014d1`); Plan, commands and projections (Alice `bot-97f2d937`). BellTeam consumes unchanged commands (Flora `bot-7e777fe5`).

## Evidence

Copy of the live charts root (251 charts, 3,300 plans, 6.4 GB). The `bellteam` chart has 821 plans, 794 of them closed; 5.1 GB is one closed plan's old versions. Every command reads all 821 plans, and every readiness view reads 27 other charts in full.

Earlier narrowing did not reach the Store: `display read --open` (0.113.0) limits what is returned to open trees, and the closed-member cache (0.137.1) makes finished plans cheaper to read. Both still read every plan.

Prototype: the same copy with finished plans removed from the manifests and folders, product code unchanged (0.137.1). 30 plans stay in `bellteam`; the root shrinks to 329 MB.

| Command | 0.137.1, alone | 0.137.1, 8 readers | Archived, 8 readers |
|---|---|---|---|
| `todo start` | 6.9-10.3 s | 12.8 s | 0.8-1.3 s |
| `todo done` | 9.5 s | not measured | 0.9 s |
| `todo retract` | 6.4 s | 19.9 s | 0.9 s |
| `witness declare` | 6.5 s | not measured | 0.5 s |
| `todo note` | 1.7-2.1 s | 3.3 s | 0.4 s |

The live service measured 17-26 CPU-s per write; the copy with 8 readers reaches 18.4.

## Contract

**What moves.** A plan moves when it is closed (`isClosedTodoMember`: every task done or retired, no open Phase) and no unfinished task of the chart is connected to it, directly or through other closed plans of the same tree. A tree with any unfinished task stays whole. There is no age or size condition.

**When.** The write that finishes the last task or Phase of a tree moves the tree after its own commit, under the same store lock. `lattice todo archive [--json]` moves everything already finished; BellTeam needs it once per chart. A failed move never fails the write that triggered it: the plan stays in the working store and the next such write or `todo archive` tries again.

**Where.** `.lattice/archive/plans/<plan_key>/` (the whole plan folder with its retained versions) and `.lattice/archive/notes/<plan_key>/`, moved by rename on the same file system. Nothing is deleted or rewritten. `.lattice/archive/index.json` holds, per plan, the manifest descriptor and what other readers ask about a finished plan: title, goal, finish time, and per task its state, title, content digest and last event.

**Who reads it.**

| Reader | Working store | Archive |
|---|---|---|
| every write, `status`, `session-context`, `charts source`, `charts list`, `display read`, wait graph | yes | never |
| external edge or 接続 to a task that is not in the working store | yes | index only |
| `todo show`, `plan show`, `note list` naming an archived plan | yes | that plan only |
| `display history` | yes | index, then the plans of the page asked for |
| `todo verify` | yes | only with `--archive` |
| `reopen`, `phase reopen`, `plan revise`, a new edge or note on an archived plan | yes | restores the plan's tree first, then runs |
| `plan create` with an archived key | yes | index only; refused as an existing key, as today |

Command names, result schemas and exit codes stay the same. A result gains `archived: true` where it shows an archived plan.

## Data flow

```mermaid
flowchart LR
  Write["write commits (Store)"] --> Fin{"tree finished?"}
  Fin -- no --> End["result"]
  Fin -- yes --> Idx["1. index entry: moving"] --> Man["2. manifest without the plans"] --> Ren["3. rename folders into the archive"] --> Ok["4. index entry: archived"] --> End
  Daily["daily commands"] --> Work[("working store")]
  Look["show / history / external edge"] --> Work
  Look --> Index[("archive index")] --> Arch[("archived plan")]
  Re["reopen / revise"] --> Restore["restore the tree"] --> Work
```

## State table (per plan)

| State | Event | Next | Guarantee |
|---|---|---|---|
| working | its tree finishes, or `todo archive` | moving | the index entry with the descriptor is on disk before the manifest changes |
| moving, still in the manifest | crash, then the next locked write | working | the entry is dropped; nothing had moved |
| moving, out of the manifest | crash, then the next locked write or an archive read | archived | the renames are finished; each is skipped if already done |
| archived | `reopen`, `revise`, new edge or note | restoring | entry marked restoring, folders renamed back, manifest published, entry dropped |
| restoring | crash, then the next locked write | working | the restore is finished from the entry's descriptor |
| archived | `show`, `history`, external edge | archived | read only |
| any | index missing or unreadable | rebuilt | rebuilt from the archived folders; daily commands do not need it |

## Named protections

- Data loss: rename only, never delete; the entry precedes the manifest change; the store lock covers all four steps.
- Overwriting: a target folder that already exists stops that plan's move and leaves it in the working store.
- No new refusal is added for users.

## Compatibility

A manifest with fewer plans is valid for older versions: 0.137.1 can read and write the working store but cannot show archived plans. `lattice todo archive --restore-all` puts everything back before a rollback that needs them.

## Acceptance

- On a copy of the live charts root: `todo archive` completes on every chart; start, done, retract, declare and note each finish under 5 s with 8 concurrent readers.
- A connection to an archived task gives the same state, reason and target content digest as a full read, on every surface that prints connections; `cross_plan_findings` keep the same totals. An edge the reader could not resolve is never shown as open because its target was archived.
- Unfinished work is unchanged: `status` and `display read --open` give the same open tasks, startable tasks and waits before and after.
- An archived task can be shown and reopened, and history lists the same finished tasks as before.
- A process killed after each of the four steps recovers on the next write with no plan lost.
