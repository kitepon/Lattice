# DFD: Pre-Edit Root-Cause Declaration (`lattice todo cause`)

- **Owner:** Lattice統括 (Snow White)
- **Implementation owner:** Plan/lifecycle (Alice, `bot-97f2d937`) — `src/todo-cause.mjs` and thin hooks in `src/todo-cli-*.mjs` & `src/project-cli.mjs`.
- **Host / Ratchet boundary:** BellTeam統括 (Trony) — Flora (`src/lattice/` local per-seat lock ledger) + Guilty (`bellteam-ratchet.mjs` pre-edit lock hook).
- **State ownership:** Stored as canonical task notes through the existing Store port (`appendTodoNote` / `readTodoNoteContext`). **Zero `todo_plan` schema bump and zero journal event schema change** (100% backwards-compatible with `0.129.0` readers).

## 1. Purpose & Guard Invariants

Enforce root-cause identification **before** editing product code on `kind: "bug"` tasks (Owner decision 2026-12-14 08:04 JST), with:
- **Named protection (`RULE guards.named-protection`):** Prevents corrupting/overwriting product code with ungrounded symptom-only band-aids before upstream cause is identified.
- **Same-turn self-exit (`RULE guards.self-exit`):** The worker itself unlocks edits immediately in the same turn by running `lattice todo cause` on the active task — **zero other-Bot approval waits, zero new daemons, zero generic word-hunting**.
- **Deadlock safety:** Non-bug tasks (`task_kind: "task"`) are never locked. Retracting (`todo retract`) or closing (`todo done`) clears the host ledger. Unreadable host ledger fails open.

## 2. State Transition & Data-Flow Diagram

```text
[kind:"bug" task pending]
   │
   ├─► lattice todo start --plan P --task T --json
   │      └─► returns { ..., kind: "start", task_kind: "bug", has_cause: false, cause_mode: null }
   │      └─► BellTeam src/lattice/ updates local seat lock ledger -> LOCKED (reads/probes/docs OK; product-code Edit/Write denied)
   │
   ├─► Worker investigates (read, grep, logs, repro, code trace)
   │
   ├─► lattice todo cause --plan P --task T --cause "<upstream mechanism + primary evidence>" --json
   │   OR (emergency production outage / money or data loss / security only):
   │   lattice todo cause --plan P --task T --mitigation "<stopgap>" --followup "<plan/task>" --json
   │      │
   │      ▼
   │   src/todo-cause.mjs (Plan/lifecycle, Alice)
   │      • validates task exists and task.kind === "bug" (else NOT_A_BUG_TASK)
   │      • validates mutually exclusive (--cause) vs (--mitigation + --followup)
   │      • validates text non-blank, isTodoDesignMemo bounds, no placeholder/escape token (NO_PLAN, <...>)
   │      • in mitigation mode: validates --followup points to an existing OPEN (pending|in-progress) task with kind === "bug"
   │      • persists canonical task note via Store port `appendTodoNote`:
   │          - cause mode:      "原因: <cause>"
   │          - mitigation mode: "止血: <mitigation> / 根治工程: <plan/task>"
   │      • returns lattice.todo_cause_result.v1:
   │          { schema, project_id, plan_key, task_id, kind: "cause", task_kind: "bug",
   │            has_cause: true, cause_mode: "cause"|"mitigation", followup_task: string|null,
   │            note_digest, recorded_at }
   │      └─► BellTeam src/lattice/ updates local seat lock ledger synchronously -> UNLOCKED (same turn!)
   │
   ├─► Worker edits product code, verifies fix, runs lattice todo done --plan P --task T --json
   │      └─► returns { ..., kind: "done", task_kind: "bug", has_cause: true, cause_mode }
   │      └─► BellTeam clears seat lock ledger (and TODO_DONE_ROOT_CAUSE_REQUIRED accepts has_cause === true)
   │
   └─► (On seat restart / re-sync)
       lattice session-context --json -> turn.own[] includes { ..., task_kind, has_cause, cause_mode }
```

## 3. Contracted Ports & JSON Shapes

### 3.1 `lattice todo cause` (new CLI subcommand)

| Flag | Required | Rule |
|---|---|---|
| `--plan <plan_key>` | Yes | Target plan key |
| `--task <task_id>` | Yes | Target task ID; must have `kind === "bug"` |
| `--cause <text>` | Exclusive with `--mitigation` | Upstream mechanism & primary evidence; non-blank, `isTodoDesignMemo` bounds, no `NO_PLAN` / `<...>` |
| `--mitigation <text>` | With `--followup` | Emergency temporary stopgap; same text bounds as `--cause` |
| `--followup <plan/task>` | With `--mitigation` | Must resolve to an existing open (`pending` or `in-progress`) `kind === "bug"` task in the store (cannot be the same task) |
| `--json` | Optional | Emit `lattice.todo_cause_result.v1` JSON |

### 3.2 Additive Fields on Existing JSON Results

To avoid colliding with existing mutation `"kind"` (`"start"` / `"done"` / `"start_retracted"`), every surface exposes:
- `task_kind`: `"task" | "bug"` (legacy tasks without `kind` project as `"task"`)
- `has_cause`: `boolean` (`false` for `"task"`; for `"bug"`, `true` iff any current non-superseded note on the task matches `原因: <non-empty>` or `止血: <non-empty> / 根治工程: <plan/task>`)
- `cause_mode`: `"cause" | "mitigation" | null`

Surfaces carrying these three fields:
1. `lattice todo start` (`todo-cli-start.mjs`)
2. `lattice todo done` (`todo-cli-mutate.mjs`)
3. `lattice todo retract` (`todo-cli-start.mjs`)
4. `lattice todo show` (`todo-cli-read.mjs`)
5. `lattice session-context` -> `turn.own[]` (`project-cli.mjs`; zero extra note reads when `task_kind === "task"`)

## 4. Boundary & Verification

- **No Store schema change:** uses existing `appendTodoNote` / `readTodoNoteContext` Store ports (`modules/store/module.json`).
- **Focused test suite:** `test/todo-cause.test.mjs` covering:
  1. `todo start` on `kind: "bug"` returns `task_kind: "bug", has_cause: false, cause_mode: null`; `session-context` `turn.own[]` matches.
  2. `todo cause --cause "..."` records canonical note, returns `lattice.todo_cause_result.v1` (`has_cause: true, cause_mode: "cause"`), and subsequent `todo show` / `session-context` / `todo done` report `has_cause: true, cause_mode: "cause"`.
  3. `todo cause --mitigation "..." --followup "<plan/task>"` accepts an open `kind: "bug"` followup and refuses missing, closed, non-bug, or self followup.
  4. Refuses `kind: "task"`, blank/placeholder cause (`NO_PLAN`, `<...>`), and mixing `--cause` with `--mitigation`.
  5. `kind: "task"` tasks report `task_kind: "task", has_cause: false, cause_mode: null`.
