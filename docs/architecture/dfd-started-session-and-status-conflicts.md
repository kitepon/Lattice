# DFD: Active `started_session` & Status `parallel_candidates` Conflict Projection (`0.137.0`)

- **Owner / Coordinator**: Snow White (`bot-fc291ae4`, Lattice Coordinator)
- **Implementation Modules & Owners**:
  - `store` (`Ludmilla`, `bot-d93014d1`): `src/todo-store-view.mjs` (`journalActivity` `started.session` for `todo display read --compact` / `--open`)
  - `plan` (`Alice`, `bot-97f2d937`): `src/todo-status.mjs`, `src/todo-parallel-candidates.mjs`, `src/todo-cli-read.mjs`, `src/project-cli.mjs`, `docs/00_product-contract.md`
- **Base Revision**: `kitepon/Lattice` `main` @ `17a917e0f451d831420d296f559ad2869ba9664b` (`0.136.1`)
- **Target Schema Bump**: `lattice.todo_status_result.v13` → `lattice.todo_status_result.v14` (additive; zero Store / snapshot / journal schema bump; `todo_display_compact_result.v1` / `todo_display_open_result.v2` additive field `started.session`)

---

## 1. Purpose & Product Boundary

External hosts (such as BellTeam's `seat-clones` integration) set `LATTICE_TODO_ACTOR_SESSION=<session>` when running `lattice todo start` and need to read two facts through Lattice's sanctioned CLI JSON contracts without reading `.lattice/todo/**/journal/active.jsonl` directly:

1. **Active holder session (`started.session` / `started_session`)**: which session started a task, readable from:
   - `todo display read --compact` / `--open` (`store.members[].activity.tasks[].started.session` — additive on the existing `started: { at, agent }` object in `src/todo-store-view.mjs`),
   - `todo status --json` (`active_set[].started_session`),
   - `todo show --json` (top-level `started_session`), and
   - `session-context` (`turn.own[].started_session`).
2. **Ready-vs-active conflicts on `todo status --json`**: `projectIndependenceFrontier` already computes `frontier.conflicts_with_active` and `uncovered_active_task_ids` for `todo independence --plan <P> --json`, but `todo status --json` `parallel_candidates[]` currently omits both. Projecting them directly from `projectIndependenceFrontier` lets hosts classify each ready task as `clear` / `unjudged` / `conflictsWith` in one `todo status` read.

Lattice remains purely a fact-projecting compiler/CLI: it does **not** add any lease, lock, clone awareness, or BellTeam-specific concept (`RULE products.standalone`, `RULE diagrams.product-boundary`).

---

## 2. Data-Flow Diagram

```mermaid
flowchart LR
  subgraph Store["Store (read-only, zero schema change)"]
    Journal["member.journal.events<br/>(kind='start' -> actor.session)"]
    Snapshot["member.tasks<br/>(status, started_at, evidence, ...)"]
    Indep["independence artifact<br/>(.lattice/todo/plans/<P>/v*/independence.json)"]
  end

  subgraph StoreView["store module (Ludmilla, bot-d93014d1)"]
    JournalAct["journalActivity(events, added)<br/>(src/todo-store-view.mjs)<br/>started: {at, agent, session}"]
  end

  subgraph Plan["plan module (Alice, bot-97f2d937)"]
    LastStart["latestStartSession(member, taskId)<br/>pure helper over member.journal.events"]
    Frontier["projectIndependenceFrontier(...)<br/>(existing, unchanged)"]
    Status["projectTodoStatus -> v14<br/>(src/todo-status.mjs)"]
    Parallel["readTodoParallelCandidatesForStatus<br/>(src/todo-parallel-candidates.mjs)"]
    Detail["todoDetail<br/>(src/todo-cli-read.mjs)"]
    Turn["projectTurn<br/>(src/project-cli.mjs)"]
  end

  subgraph CLI["Public CLI JSON Outputs"]
    OutDisplay["lattice todo display read --compact|--open<br/>members[].activity.tasks[].started.session"]
    OutStatus["lattice todo status --json<br/>lattice.todo_status_result.v14<br/>active_set[].started_session<br/>parallel_candidates[].conflicts_with_active<br/>parallel_candidates[].uncovered_active_task_ids"]
    OutShow["lattice todo show --plan P --task T --json<br/>started_session: string | null"]
    OutCtx["lattice session-context --json<br/>todo (v14) + turn.own[].started_session"]
  end

  Journal --> JournalAct --> OutDisplay
  Journal --> LastStart
  Snapshot --> Status
  Snapshot --> Detail
  Snapshot --> Turn
  LastStart --> Status
  LastStart --> Detail
  LastStart --> Turn
  Indep --> Frontier --> Parallel --> Status
  Status --> OutStatus
  Status --> OutCtx
  Detail --> OutShow
  Turn --> OutCtx
```

---

## 3. Public Contract Specifications

### 3.1 `started_session` Projection Rule (Single Canonical Rule)

For any task `(plan_key, task_id)` in a loaded plan `member`:
- **When `state.status === 'in-progress'`**: scan `member.journal.events` for the **last** event with `event.kind === 'start' && event.task_id === task_id`.
  - If found and `typeof event.actor?.session === 'string'` (non-empty): return that string (bounded to `TODO_STATUS_LABEL_LIMIT` in `todo status`).
  - If no `start` event exists in `member.journal.events` (e.g., imported/legacy `in-progress` task): return `null`.
- **When `state.status !== 'in-progress'`** (`pending`, `blocked`, `done`, `retired`): return `null`. (A retracted, blocked, or finished task has no active holder session; historical `start` events do not leak into `started_session`.)
- **Write path unchanged**: `resolveTodoActor(env)` (`src/todo-authoring-input.mjs:49-60`) already accepts any `LATTICE_TODO_ACTOR_SESSION` matching `IDENTIFIER = /^[0-9A-Za-z](?:[0-9A-Za-z._-]{0,127})$/` (`src/todo-contracts.mjs:83,91`) and records it in `event.actor.session` on `todo start`.

### 3.2 `lattice.todo_status_result.v14` (`src/todo-status.mjs`, `src/todo-parallel-candidates.mjs`)

Per ADR 0054 / 0063, `TODO_STATUS_SCHEMA` bumps from `lattice.todo_status_result.v13` to **`lattice.todo_status_result.v14`** (no in-place mutation of `v13`):

1. **`active_set[]`** (`activeTaskEntry`):
   - Exact keys: `['plan_key', 'task_id', 'label', 'started_session', 'unmet_dependencies', 'connections']`.
   - `started_session`: `string | null` (validated as `value.started_session === null || isTodoStatusBoundedText(value.started_session, TODO_STATUS_LABEL_LIMIT)`).
2. **`parallel_candidates[]`** (`parallelCandidateEntry`):
   - Exact keys: `['plan_key', 'coverage', 'unreadable_reason', 'unjudged_task_ids', 'verified_parallel_groups', 'serialize_pairs', 'conflicts_with_active', 'uncovered_active_task_ids', 'next_commands']`.
   - `conflicts_with_active`: array of `{ ready_task_id, active_task_id, type, detail }` projected directly from `projected.frontier.conflicts_with_active` (already sorted by `ready_task_id, active_task_id, type, detail`), validated by `exactRecord(entry, ['ready_task_id', 'active_task_id', 'type', 'detail'])` with `isTodoIdentifier` on both IDs and `isTodoStatusBoundedText` on `type` / `detail`.
   - `uncovered_active_task_ids`: sorted array of `isTodoIdentifier` projected directly from `projected.uncovered_active_task_ids`.
   - **Retention predicate** in `readTodoParallelCandidatesForStatus`: emit the plan entry whenever `readyTaskIds.length > 0` (and `coordination.mode !== 'conversation'`) AND `(unjudged.length > 0 || groups.length > 0 || pairs.length > 0 || conflictsWithActive.length > 0 || uncoveredActive.length > 0)`.
   - **Unreadable fallback** (`unreadableReason !== null`): emit `coverage: null`, `unreadable_reason: unreadableReason`, `unjudged_task_ids: readyTaskIds`, `verified_parallel_groups: []`, `serialize_pairs: []`, `conflicts_with_active: []`, `uncovered_active_task_ids: activeTaskIds` (never claiming zero uncovered active tasks when unreadable).
   - **Consumer semantics for omitted / `conversation` plans**: `readTodoParallelCandidatesForStatus` continues to skip `conversation`-mode plans (`ADR 0160 §2`) and plans with no `readyTaskIds`. Consumers treat any ready task whose plan is omitted, `unreadable`, has `uncovered_active_task_ids.length > 0`, or appears in `unjudged_task_ids` as `unjudged` — never `clear`.

### 3.3 `todo show --json` (`src/todo-cli-read.mjs`)

- `todoDetail` adds top-level `started_session: string | null` (same canonical rule as §3.1).
- Stored `state` (`member.tasks` / `snapshot.json`) is **not** mutated, preserving `validCarriedState` (`src/todo-contracts.mjs:788-793`) and zero Store schema bump.
- Existing `schema` (`lattice.todo_detail_result.v3` / `v4`) is preserved as additive top-level field (consistent with `purpose`, `purpose_chain`, `task_kind`, `relations`, `briefings`).

### 3.4 `todo display read --compact` / `--open` (`src/todo-store-view.mjs`)

- In `journalActivity(events, added)` (`src/todo-store-view.mjs:116`), change:
  `entry.started = { at: event.recorded_at, agent: event.actor?.agent ?? null, session: event.actor?.session ?? null };`
- Applies uniformly to both `compactDisplayStore` (`todo display read --compact` / `--open`) and `closedDisplayHistory` (both share `journalActivity`).
- Note: Unlike `todo status` / `todo show` (which report `started_session` only while `status === 'in-progress'`), `activity.tasks[].started` has always recorded the last `start` event regardless of current task status; hosts combine `member.tasks[].status === 'in-progress'` with `activity.tasks[].started.session` to identify the active holder session.
- Additive field on `started` object; `lattice.todo_display_compact_result.v1` and `lattice.todo_display_open_result.v2` schema strings stay unchanged (consistent with how `oldest-goal focus` additive fields were added in `src/todo-cli-display.mjs:35`).

### 3.5 `session-context` (`src/project-cli.mjs`)

- `todo` embeds `lattice.todo_status_result.v14` directly.
- `projectTurn` `turn.own[]` adds `started_session: state.status === 'in-progress' ? (lastStart.get(state.task_id)?.actor?.session ?? null) : null` using the `lastStart` map it already computes.

---

## 4. Failure Modes, Edge Cases & Guards

| Case | Behavior |
| --- | --- |
| Imported / legacy `in-progress` task with no `start` event in journal | `started_session: null` (never throws, never fabricates `'session'`). |
| Task retracted (`pending`), `blocked`, `done`, or `retired` after a previous `start` | `todo show` returns `started_session: null`; task is not in `active_set[]`. |
| Task started, retracted, and started again by a different session | Latest `start` event wins (`started_session` = second session). |
| `LATTICE_TODO_ACTOR_SESSION` unset or non-identifier at `todo start` | Existing `resolveTodoActor` records `'session'`; projection returns `'session'` faithfully. |
| Independence artifact unreadable or `git HEAD` unresolved | `coverage: null`, `unreadable_reason` populated, `unjudged_task_ids: readyTaskIds`, `conflicts_with_active: []`, `uncovered_active_task_ids: activeTaskIds`. |
| `TODO_STATUS_DISPATCH_ONLY` internal callers | Pass empty `parallelCandidates: []` unchanged; `active_set[]` still projects `started_session` from `store.members` with zero extra I/O. |
| Safety guards (`SECTION guards`) | **Zero new guards or refusals added.** Pure read-only projection. |

---

## 5. Module Ownership & Touched Files

1. **`store` module (`Ludmilla`, `bot-d93014d1`)**:
   - `src/todo-store-view.mjs` (`journalActivity` adds `session: event.actor?.session ?? null` to `entry.started`)
   - Focused test in `test/` verifying `todo display read --compact` and `--open` expose `activity.tasks[].started.session` (including `LATTICE_TODO_ACTOR_SESSION` custom session ID and `null` when absent).
2. **`plan` module (`Alice`, `bot-97f2d937`)**:
   - `src/todo-status.mjs` (`TODO_STATUS_SCHEMA = 'lattice.todo_status_result.v14'`, `activeTaskEntry`, `parallelCandidateEntry`, `projectTodoStatus`)
   - `src/todo-parallel-candidates.mjs` (`conflicts_with_active`, `uncovered_active_task_ids`, unreadable fallback, retention predicate)
   - `src/todo-cli-read.mjs` (`todoDetail` top-level `started_session`)
   - `src/project-cli.mjs` (`projectTurn` `turn.own[].started_session`)
   - `docs/00_product-contract.md` (update `todo_status_result.v13` → `v14`, document `active_set[].started_session`, `parallel_candidates[].conflicts_with_active` / `uncovered_active_task_ids`, `todo show` `started_session`, and `display read` `started.session`)
   - Focused tests in `test/` (verify `v14` schema, `started_session` across `todo status` / `todo show` / `session-context` including legacy `null`, retract→restart, and `conflicts_with_active` / `uncovered_active_task_ids` including unreadable fallback).
