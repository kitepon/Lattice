# DFD: Cross-Product Tool Efficiency (`C1-code`, `B12`, `D4`, `B11`)

- **Owner:** Lattice統括 (Snow White, `bot-fc291ae4`)
- **Implementation owners:**
  - Store (`src/todo-store-write.mjs`, `src/todo-note-store.mjs`): Ludmilla (`bot-d93014d1`)
  - Plan/lifecycle (`src/todo-status.mjs`, `src/todo-cli-flags.mjs`, `src/todo-cli-read.mjs`, `src/todo-cli-mutate.mjs`, `src/todo-cli.mjs`, `src/cli-help.mjs`): Alice (`bot-97f2d937`)
  - CodeGraph (`sensor/` MCP `explore` vs `impact` verification): Neve (`bot-383145be`)
- **State ownership:** Zero `todo_plan` or journal Store schema bump. 100% compatible with `0.131.1` readers. Zero feature, gate, or safety removal.

## 1. Target Contracts

| Item | Owner | Target Contract (Zero Feature/Gate Loss) | Files |
|---|---|---|---|
| **C1-code** (`cross_plan_findings` open-plan filter) | Alice (`bot-97f2d937`) | In `src/todo-status.mjs` (`projectTodoStatus`), when `openPlans` is provided (from `session-context`), filter `cross_plan_findings.entries` to findings whose owning plan (`entry.owner_plan_key ?? entry.ref.plan_key`) has `openPlans.get(key)?.open_count > 0` (matching the existing `member_heads`/`coordination`/`plan_notes` filter at `:697-698`). Keep `cross_plan_findings.total` exact (= total distinct findings across all plans before open-plan filtering) and include additive `omitted_closed_count` (when `> 0`) or additive metadata so callers can distinguish zero findings from findings belonging only to closed plans without breaking existing consumers. `todo status` (where `openPlans === null`) remains unchanged. | `src/todo-status.mjs`, `src/todo-contracts.mjs` (if validator checks keys) |
| **B12** (`todo note` repeatable `--message`) | Alice (`bot-97f2d937`) | Allow repeatable `--message <text>` on `lattice todo note` (N >= 1 messages in one CLI call -> 1 Store batch write via existing `appendTodoNotes` in `src/todo-note-store.mjs:343`). Single `--message` preserves the exact current `lattice.todo_note_append_result.v2` output (`event`, `note_context`). Multiple `--message` flags validate all bodies before writing via `appendTodoNotes`, return `event: events.at(-1)` plus additive `events` array (in input order) and projected `note_context` (for task scope). Reject combining multiple `--message` with `--supersedes` or `--input`. | `src/todo-cli-flags.mjs`, `src/todo-cli-read.mjs`, `src/todo-cli.mjs`, `src/cli-help.mjs` |
| **D4** (`todo done --note` atomic Store+Plan) | Ludmilla (`bot-d93014d1`) + Alice (`bot-97f2d937`) | **Store port (`appendTodoEvent` in `src/todo-store-write.mjs`):** Accept optional `note?: { body: string }` on `appendTodoEvent` (allowed only when `event.kind === 'done'`). Validate `note.body` (same bounds/rules as `appendTodoNote`) BEFORE mutating the lifecycle journal so an invalid note refuses cleanly without committing `done`. Commit the `done` event first, then append the task note inside the same `withTodoOperation` (calling `appendTodoNote` with the active operation) ONLY when `done` commits — so a refused `done` NEVER writes or duplicates a note. Return `note_event` alongside `{ event, snapshot, plan, phases }` (null when omitted).<br>**Plan/CLI (`src/todo-cli-flags.mjs`, `src/todo-cli-mutate.mjs`, `src/todo-cli.mjs`):** Accept optional `--note <text>` on `lattice todo done`.<br>1. `kind: "bug"` root-cause gate MUST continue checking `--message` / previously recorded `has_cause` ONLY — `--note "原因: ..."` MUST NEVER satisfy or bypass the bug cause gate (pin with a regression test).<br>2. On repeated `done` for an already-done task (`unchangedTransition` / `doneDropped`), include `'--note'` in `not_recorded` cleanly without introducing extra CLI command strings that leak into `gemini-web` passthrough.<br>3. Include additive `note_event` in the `todo done` JSON result when `--note` was recorded. | `src/todo-store-write.mjs`, `src/todo-cli-flags.mjs`, `src/todo-cli-mutate.mjs`, `src/todo-cli.mjs`, `src/cli-help.mjs` |
| **B11** (`explore` blast-radius vs `impact`) | Neve (`bot-383145be`) | Primary-code verification only (no rule change until confirmed): compare `lattice_sensor_explore`'s appended blast-radius section against `lattice_sensor_impact` for edited symbols (depth, callers, truncation, fields, edge cases) and report exact equivalence verdict with file/line citations to Snow White -> Trony/Behemoth. | `sensor/` (read/verify only) |

## 2. Data-Flow Diagram

```text
[session-context] (openPlans !== null)
   └─► todo-status.mjs projectTodoStatus
          ├─► dedupe cross_plan_findings by (ref, reason) -> total = distinct count
          ├─► filter entries to openPlans.get(owner_plan_key ?? ref.plan_key)?.open_count > 0
          └─► emit { total, entries, ...(omitted_closed_count > 0 ? { omitted_closed_count } : {}) }

[lattice todo note --plan P [--task T] --message M1 [--message M2 ...]]
   ├─► 1 message  -> appendTodoNote  -> lattice.todo_note_append_result.v2 { event, note_context }
   └─► N messages -> appendTodoNotes -> lattice.todo_note_append_result.v2 { event: last, events, note_context }
                     (refuses if combined with --supersedes or --input)

[lattice todo done --plan P --task T --message M [--note N]]
   ├─► already done -> unchangedTransition (not_recorded includes '--note', no duplicate note written)
   ├─► bug cause gate checks ONLY --message / existing has_cause (ignores --note)
   └─► appendTodoEvent({ ..., event: done, note: { body: N } })   [ONE atomic Store operation]
          ├─► validate note body BEFORE journal write (invalid note refuses, journal untouched)
          ├─► validate & commit done event (refused done -> zero note written)
          └─► append task note inside same operation -> return { event, snapshot, plan, phases, note_event }
```

## 3. Verification

- **Store (`e2`):** `appendTodoEvent` with `note` commits both `done` + task note; invalid `note` refuses without committing `done`; refused `done` (e.g. pending/blocked) writes zero notes.
- **Plan/CLI (`e3`):**
  - C1-code: `session-context` (`openPlans`) filters closed-plan `cross_plan_findings` entries while preserving exact `total` and `omitted_closed_count`; `todo status` without `openPlans` stays unchanged.
  - B12: `todo note --message A --message B` appends 2 ordered notes in one call; single `--message` stays byte-compatible; `--message A --message B --supersedes ...` refused.
  - D4: `todo done --message E --note N` writes both in one call; refused `done` writes zero notes; `kind: "bug"` with `--note "原因: ..."` (no valid `--message` / `has_cause`) is STILL refused; repeated `done --note N` reports `--note` in `not_recorded` without writing a duplicate note.
- **CodeGraph (`e4`):** Primary-code file/line verdict on `lattice_sensor_explore` blast-radius vs `lattice_sensor_impact`.
