# DFD: Active `started_session` & Status `parallel_candidates` Conflict Projection (`0.137.0`)

- **Owner / Coordinator**: Snow White (`bot-fc291ae4`, Lattice Coordinator)
- **Implementation Modules & Owners**:
  - `store` (`Ludmilla`, `bot-d93014d1`): `src/todo-store-view.mjs` (`journalActivity` `started.session` for `todo display read --compact` / `--open`, ignoring `historical_import`)
  - `plan` (`Alice`, `bot-97f2d937`): `src/todo-status.mjs`, `src/todo-parallel-candidates.mjs`, `src/todo-cli-read.mjs`, `src/todo-cli-revise.mjs`, `src/project-cli.mjs`, `docs/00_product-contract.md`
- **Design Audit**: Eternity (`bot-4af012ad`) `CONDITIONAL_PASS` (`lattice-started-session-01370-20261228/p1-eternity-design-audit`) — all required conditions `R1`–`R4` and all 4 recommended notes folded below.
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
2. **Ready-vs-active conflicts on `todo status --json`**: `projectIndependenceFrontier` already computes `frontier.conflicts_with_active` (within the same plan) and `uncovered_active_task_ids` for `todo independence --plan <P> --json`, but `todo status --json` `parallel_candidates[]` currently omits both. Projecting them from `projectIndependenceFrontier` lets hosts observe active conflicts and uncovered active tasks in one `todo status` read.

Lattice remains purely a fact-projecting compiler/CLI: it does **not** add any lease, lock, clone awareness, or BellTeam-specific concept (`RULE products.standalone`, `RULE diagrams.product-boundary`).

---

## 2. Data-Flow Diagram

```mermaid
flowchart LR
  subgraph Store["Store (read-only, zero schema change)"]
    Journal["member.journal.events<br/>(kind='start' excl. historical_import -> actor.session)"]
    Snapshot["member.tasks<br/>(status, started_at, evidence, ...)"]
    Indep["independence artifact<br/>(.lattice/todo/plans/<P>/v*/independence.json)"]
  end

  subgraph StoreView["store module (Ludmilla, bot-d93014d1)"]
    JournalAct["journalActivity(events, added)<br/>(src/todo-store-view.mjs)<br/>started: {at, agent, session}<br/>ignores start_mode='historical_import'"]
  end

  subgraph Plan["plan module (Alice, bot-97f2d937)"]
    Rebind["rebindCarriedWork / carriedStartActors<br/>(src/todo-cli-revise.mjs: revise, revise-set,<br/>revise-phase, split keep original start actor)"]
    LastStart["latestStartSession(member, taskId)<br/>ignores start_mode='historical_import'<br/>accepts start_mode='rebind'"]
    Frontier["projectIndependenceFrontier(...)<br/>(existing, unchanged)"]
    Status["projectTodoStatus -> v14<br/>(src/todo-status.mjs)<br/>64 KiB cap drops parallel_candidates<br/>before next_ready/active_set"]
    Parallel["readTodoParallelCandidatesForStatus<br/>(src/todo-parallel-candidates.mjs)<br/>skip when readyTaskIds.length === 0"]
    Detail["todoDetail<br/>(src/todo-cli-read.mjs)"]
    Turn["projectTurn<br/>(src/project-cli.mjs)"]
  end

  subgraph CLI["Public CLI JSON Outputs"]
    OutDisplay["lattice todo display read --compact|--open<br/>members[].activity.tasks[].started.session"]
    OutStatus["lattice todo status --json<br/>lattice.todo_status_result.v14<br/>active_set[].started_session<br/>parallel_candidates[].conflicts_with_active<br/>parallel_candidates[].uncovered_active_task_ids"]
    OutShow["lattice todo show --plan P --task T --json<br/>started_session: string | null"]
    OutCtx["lattice session-context --json<br/>todo (v14) + turn.own[].started_session"]
  end

  Rebind --> Journal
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

### 3.1 `started_session` Projection & Revision Preservation Rule (`R1`)

For any task `(plan_key, task_id)` in a loaded plan `member`:
- **When `state.status === 'in-progress'`**: scan `member.journal.events` for the **last** event with `event.kind === 'start' && event.task_id === task_id && event.payload?.start_mode !== 'historical_import'` (explicitly accepting normal starts and `start_mode === 'rebind'`).
  - If found and `typeof event.actor?.session === 'string'` (non-empty): return that string (bounded to `TODO_STATUS_LABEL_LIMIT` in `todo status`).
  - Otherwise (imported task with only `historical_import`, or brief window between revision publish and rebind / `PLAN_REBIND_PENDING` / `BACKCHAIN_REBIND_PENDING`): return `null`.
- **When `state.status !== 'in-progress'`** (`pending`, `blocked`, `done`, `retired`): return `null`. (A retracted, blocked, or finished task has no active holder session; historical `start` events do not leak into `started_session`.)
- **Preservation across all revision commands (`R1a`)**: `todo revise`, `todo revise-set`, `todo revise-phase`, and `todo split` (`src/todo-cli-revise.mjs`) MUST preserve the original `start` actor on carried `in-progress` tasks by calling the existing `rebindCarriedWork` / `carriedStartActors` (matching `plan add`, `plan revise`, and `plan backchain`).
- **Host interpretation contract (`R1c` & placeholder note)**:
  - **`started_session === null` on an `in-progress` task means `"holder unknown"`, NEVER `"not held"`**; hosts must make **no state transition** on `null`.
  - **`'session'`** is the fallback placeholder written by `resolveTodoActor(env)` (`src/todo-authoring-input.mjs:49-60`) when `LATTICE_TODO_ACTOR_SESSION` is unset or not a valid `IDENTIFIER` (`src/todo-contracts.mjs:83,91`). Hosts must **not** match clone identity against `'session'`.

### 3.2 `lattice.todo_status_result.v14` (`src/todo-status.mjs`, `src/todo-parallel-candidates.mjs`, `R2`–`R4`)

Per ADR 0054 / 0063, `TODO_STATUS_SCHEMA` bumps from `lattice.todo_status_result.v13` to **`lattice.todo_status_result.v14`** (no in-place mutation of `v13`):

1. **`active_set[]`** (`activeTaskEntry`):
   - Exact keys: `['plan_key', 'task_id', 'label', 'started_session', 'unmet_dependencies', 'connections']`.
   - `started_session`: `string | null` (validated as `value.started_session === null || isTodoStatusBoundedText(value.started_session, TODO_STATUS_LABEL_LIMIT)`).
2. **`parallel_candidates[]`** (`parallelCandidateEntry`):
   - Exact keys: `['plan_key', 'coverage', 'unreadable_reason', 'unjudged_task_ids', 'verified_parallel_groups', 'serialize_pairs', 'conflicts_with_active', 'uncovered_active_task_ids', 'next_commands']`.
   - **`conflicts_with_active` (`R3`)**: array of `{ ready_task_id, active_task_id, type, detail }` (same-plan active tasks only; mapped explicitly from `projected.frontier.conflicts_with_active`, stripping `kind` and `severability`), clamping `detail` with `displayText(entry.detail, 'conflict', TODO_STATUS_REASON_LIMIT)`. Apply the same `displayText(..., TODO_STATUS_REASON_LIMIT)` clamp to `serialize_pairs[].detail` (`R3`).
   - **`uncovered_active_task_ids`**: sorted array of `isTodoIdentifier` projected from `projected.uncovered_active_task_ids`.
   - **No-ready skip (`R2` live bug fix)**: when `readyTaskIds.length === 0`, `readTodoParallelCandidatesForStatus` MUST emit **no entry**, **including when `unreadableReason !== null`** (fixes the live `TODO_STATUS_INVALID_RESULT` bug where all startable tasks are `in-progress` and `independence.json` is unreadable).
   - **Validator & emitter parity (`R2`)**: both `readTodoParallelCandidatesForStatus` and `parallelCandidateEntry` in `src/todo-status.mjs` use the exact same non-empty predicate:
     `unjudged_task_ids.length > 0 || verified_parallel_groups.length > 0 || serialize_pairs.length > 0 || conflicts_with_active.length > 0 || uncovered_active_task_ids.length > 0` (or `unreadable_reason !== null` with `readyTaskIds.length > 0`).
   - **Unreadable fallback (`readyTaskIds.length > 0 && unreadableReason !== null`)**: emit `coverage: null`, `unreadable_reason: unreadableReason`, `unjudged_task_ids: readyTaskIds`, `verified_parallel_groups: []`, `serialize_pairs: []`, `conflicts_with_active: []`, `uncovered_active_task_ids: activeTaskIds`.
   - **Omitted / single-ready / `conversation` semantics**: `readTodoParallelCandidatesForStatus` continues to skip `conversation`-mode plans (`ADR 0160 §2`), plans with `readyTaskIds.length === 0`, and plans whose sole ready task is judged clear with no active conflicts and all active tasks covered (no `parallel_groups` of length `>= 2`). Consumers treat any omitted plan as `unjudged`, never `clear` (or call `todo independence --plan <P> --json` if they specifically need to distinguish single-ready `clear` from `unjudged`).
3. **64 KiB capture reducer (`R4`)**:
   - When the serialized status payload exceeds `TODO_STATUS_CAPTURE_LIMIT` (64 KiB), drop whole `parallel_candidates` entries (whole plans, recorded in `truncated`) **before** halving `next_ready` or `active_set`.
   - **Never** cut inside an entry's `conflicts_with_active` or `serialize_pairs` (a dropped row would falsely read as `clear`).
   - **Host truncation contract**: if `truncated` names `parallel_candidates`, omitted plans MUST be treated as `unjudged`; if `truncated` names `active_set`, an omitted task's holder MUST be treated as `unknown`.

### 3.3 `todo show --json` (`src/todo-cli-read.mjs`)

- `todoDetail` adds top-level `started_session: string | null` (same canonical rule as §3.1).
- Stored `state` (`member.tasks` / `snapshot.json`) is **not** mutated, preserving `validCarriedState` (`src/todo-contracts.mjs:788-793`) and zero Store schema bump.
- Existing `schema` (`lattice.todo_detail_result.v3` / `v4`) is preserved as additive top-level field (consistent with `purpose`, `purpose_chain`, `task_kind`, `relations`, `briefings`).

### 3.4 `todo display read --compact` / `--open` (`src/todo-store-view.mjs`, `R1`)

- In `journalActivity(events, added)` (`src/todo-store-view.mjs:116`), ignore `event.payload?.start_mode === 'historical_import'` when updating `entry.started`, and record:
  `entry.started = { at: event.recorded_at, agent: event.actor?.agent ?? null, session: event.actor?.session ?? null };`
- Applies uniformly to both `compactDisplayStore` (`todo display read --compact` / `--open`) and `closedDisplayHistory` (both share `journalActivity`).
- Note: Unlike `todo status` / `todo show` (which report `started_session` only while `status === 'in-progress'`), `activity.tasks[].started` records the last non-import `start` event regardless of current status; hosts combine `member.tasks[].status === 'in-progress'` with `activity.tasks[].started?.session ?? null`, treating `null` on an `in-progress` task as `"holder unknown"` (never `"not held"`), and never matching clone identity on `'session'`.
- Additive field on `started` object; `lattice.todo_display_compact_result.v1` and `lattice.todo_display_open_result.v2` schema strings stay unchanged.

### 3.5 `session-context` (`src/project-cli.mjs`)

- `todo` embeds `lattice.todo_status_result.v14` directly.
- `projectTurn` `turn.own[]` adds `started_session: state.status === 'in-progress' ? latestStartSession(member, state.task_id) : null` using the same rule as §3.1 (ignoring `historical_import`).

---

## 4. Failure Modes, Edge Cases & Guards

| Case | Behavior |
| --- | --- |
| Imported `in-progress` task (`start_mode === 'historical_import'` in `todo-store-import.mjs:223`) or legacy task with no `start` event | `started_session: null` (and `activity.tasks[].started === null` if no non-import start exists). Hosts treat `null` on `in-progress` as `"holder unknown"`, never `"not held"`. |
| Carried `in-progress` task through `plan add/revise/backchain`, `todo revise/revise-set/revise-phase/split` | Original `start` actor preserved via `rebindCarriedWork` / `carriedStartActors` (`start_mode: 'rebind'`); `started_session` keeps the original session. If rebind is pending (`*_REBIND_PENDING`), `started_session` is `null` (`holder unknown`). |
| Task retracted (`pending`), `blocked`, `done`, or `retired` after a previous `start` | `todo show` returns `started_session: null`; task is not in `active_set[]`. |
| Task started, retracted, and started again by a different session | Latest non-import `start` event wins (`started_session` = second session). |
| `LATTICE_TODO_ACTOR_SESSION` unset or non-identifier at `todo start` | Existing `resolveTodoActor` records `'session'`; hosts do not match clone identity on `'session'`. |
| Unreadable `independence.json` with `readyTaskIds.length === 0` (`R2` bug fix) | No `parallel_candidates` entry emitted; `todo status --json` succeeds (no `TODO_STATUS_INVALID_RESULT`). |
| Unreadable `independence.json` or unresolved `git HEAD` with `readyTaskIds.length > 0` | `coverage: null`, `unreadable_reason` populated, `unjudged_task_ids: readyTaskIds`, `conflicts_with_active: []`, `uncovered_active_task_ids: activeTaskIds`. |
| Long precedence reason (`<= 4,096 B`) or target path (`<= 1,024 B`) in conflict `detail` (`R3`) | Clamped via `displayText(..., TODO_STATUS_REASON_LIMIT)` (512 chars) in both `conflicts_with_active` and `serialize_pairs`. |
| Large conflict list pushing status over 64 KiB (`R4`) | Whole `parallel_candidates` plans dropped first (recorded in `truncated`) before touching `next_ready` / `active_set`; never cuts inside `conflicts_with_active`. |
| `TODO_STATUS_DISPATCH_ONLY` internal callers | Pass empty `parallelCandidates: []` unchanged; `active_set[]` still projects `started_session` from `store.members` with zero extra I/O. |
| Safety guards (`SECTION guards`) | **Zero new guards or refusals added.** Pure read-only projection + existing `rebindCarriedWork` reuse. |

---

## 5. Module Ownership & Touched Files

1. **`store` module (`Ludmilla`, `bot-d93014d1`)**:
   - `src/todo-store-view.mjs` (`journalActivity` ignores `start_mode === 'historical_import'` and adds `session: event.actor?.session ?? null` to `entry.started`)
   - Focused tests in `test/` verifying `todo display read --compact` / `--open` expose `activity.tasks[].started.session` (custom `LATTICE_TODO_ACTOR_SESSION`, `null` when absent, and `historical_import` ignored).
2. **`plan` module (`Alice`, `bot-97f2d937`)**:
   - `src/todo-status.mjs` (`TODO_STATUS_SCHEMA = 'lattice.todo_status_result.v14'`, `activeTaskEntry`, `parallelCandidateEntry` parity with emitter, 64 KiB reducer dropping `parallel_candidates` before `next_ready`/`active_set`)
   - `src/todo-parallel-candidates.mjs` (`conflicts_with_active` mapped to exact 4 keys + clamped `detail`, `serialize_pairs` clamped `detail`, `uncovered_active_task_ids`, skip when `readyTaskIds.length === 0` even if unreadable)
   - `src/todo-cli-read.mjs` (`todoDetail` top-level `started_session`, ignoring `historical_import`)
   - `src/todo-cli-revise.mjs` (call `rebindCarriedWork` / `carriedStartActors` for `revise`, `revise-set`, `revise-phase`, `split` so carried `in-progress` tasks retain original `actor.session`)
   - `src/project-cli.mjs` (`projectTurn` `turn.own[].started_session`)
   - `docs/00_product-contract.md` (update `todo_status_result.v13` → `v14`, document `started_session`, `started.session`, `conflicts_with_active`, `uncovered_active_task_ids`, `null` = holder unknown, `'session'` placeholder, and `truncated` host contract)
   - Focused tests in `test/` covering `v14`, `started_session` (including `revise-phase`, `split`, `historical_import`, retract→restart), `conflicts_with_active` / `uncovered_active_task_ids` (same-plan, long `detail` clamp, unreadable + 0-ready regression, and 64 KiB truncation keeping `next_ready` intact).
