# DFD: Plan Authoring, Audit & Payload Hygiene (`F5` / `F7` / `F8` / `F9`)

- **Owner:** Lattice統括 (Snow White)
- **Implementation owner:** Plan/lifecycle (Alice, `bot-97f2d937`)
- **State ownership:** Read/authoring projection and optional backchain binding only. **Zero `todo_plan` Store schema bump** (100% compatible with `0.130.1` readers).

## 1. Scope (Owner-Approved Endless Audit Findings, 2026-12-16)

| Finding | Upstream Cause | Target Contract | Files |
|---|---|---|---|
| **F5** (`duplicate_result` state filter) | `src/plan-draft.mjs:437-447` groups all `inScope` features without filtering out `done`/`retired` task providers, whereas `todo-chart-audit.mjs` skips finished tasks. | Skip features whose `provider.kind === 'task'` has `stateOf(provider.task_id)` in `['done', 'retired']` when checking `duplicate_result` in `plan-draft.mjs`. Active duplicates still report. | `src/plan-draft.mjs` |
| **F7** (`cross_plan_findings` dedupe) | `src/todo-status.mjs:705, 735-738` emits raw `readModel.cross_plan_findings`, repeating the same `(ref.project_id, ref.plan_key, ref.task_id, reason)` up to 4 times (11.7 KB of a 22.4 KB `session-context`). | Dedupe `cross_plan_findings` in `projectTodoStatus` by `${ref.project_id}\0${ref.plan_key}\0${ref.task_id}\0${reason}` (preserving first occurrence in canonical order); set `total = deduped.length` and `entries = deduped.slice(0, TODO_STATUS_FINDING_LIMIT)`. | `src/todo-status.mjs` |
| **F8** (`plan create` optional `goal`) | `lattice.plan_create_input.v7` rejects top-level `goal`, yet `todo-chart-audit.mjs:52-58` raises `goal_not_declared` on every open terminal task of a newly created plan. | Accept optional top-level `goal: { purpose, outcome, acceptance, required_task_ids?: string[] }` on `lattice.plan_create_input.v7` (omit blank `goal` from `--template`). When supplied, validate non-blank fields (`required_task_ids` defaults to terminal tasks) and write the standard backchain binding with `authoring_ref: isTodoRef(authoringRef) ? authoringRef : 'plan-create.json'` (matching `plan-draft.mjs:347`, so absolute temp `--input` paths never persist invalid `authoring_ref`). For already-stored `0.131.0` bindings whose `schema`, `plan_digest`, `binding_digest`, and `chain.chain_digest` all verify but `chain.authoring_ref` is an absolute path, `readPlanBackchainBinding` validates against a copy with `authoring_ref: 'plan-create.json'` and returns the normalized `authoring_ref` (while keeping `validatePlanBackchain` strict on authoring inputs). Omitting `goal` stays backwards-compatible. | `src/project-cli.mjs`, `src/plan-backchain.mjs`, `docs/schemas/lattice.plan_create_input.v7.schema.json` |
| **F9** (`plan show` payload compaction) | `plan show` (`src/project-cli.mjs:1127`) emits full nested `purpose_chains[].purpose_chain.path` arrays (28–57% of JSON, duplicating `tasks[]`) and repeats the full `\n\n## 機能契約\n...` goal block inside every task's `design_memo` (5–20 KB extra) even though `plan show` already returns top-level `goal`. | 1. In `plan show`, project compact `purpose_chains` containing `{ task_id, line, ...(additional_lines ? { additional_lines } : {}) }` instead of repeating nested `path` task objects already present in `result.tasks`.<br>2. In `plan show`, when top-level `result.goal !== null`, strip the auto-appended `\n\n## 機能契約\n...` footer from each `tasks[].design_memo` (`todo show` and `todo start` on a single task keep the full `design_memo` unchanged). | `src/project-cli.mjs`, `src/todo-purpose-chain.mjs` |

## 2. Data-Flow Diagram

```text
[plan create --input v7 (+ optional goal)]
   ├─► validate plan_create_input.v7 (optional top-level goal)
   ├─► write todo_plan.v10 (unchanged Store schema)
   └─► if goal present -> splitCreateGoal (authoring_ref = isTodoRef(ref) ? ref : 'plan-create.json') -> write backchain binding
          └─► readPlanBackchainBinding verifies digests (normalizing legacy 0.131.0 absolute authoring_ref on read) -> zero spurious goal_not_declared or authoring_ref_invalid

[plan backchain --draft]
   └─► plan-draft.mjs duplicate_result check
          └─► filter out task providers with status done|retired (matches todo-chart-audit)

[session-context / todo status]
   └─► todo-status.mjs projectTodoStatus
          └─► dedupe cross_plan_findings by (ref.project_id, ref.plan_key, ref.task_id, reason)

[plan show]
   └─► project-cli.mjs
          ├─► compact purpose_chains: [{ task_id, line, additional_lines? }]
          └─► when top-level goal !== null: strip repeated "\n\n## 機能契約\n..." footer from tasks[].design_memo
```

## 3. Verification

- Focused tests covering all four findings:
  - F5: `plan backchain --draft` ignores `done`/`retired` tasks in `duplicate_result`, still flags active duplicates.
  - F7: `projectTodoStatus` / `session-context` deduplicates repeated `cross_plan_findings` by `(ref, reason)`.
  - F8: `plan create` with top-level `goal` (including absolute `--input /tmp/...`) stores repo-relative `authoring_ref: 'plan-create.json'`, populates `plan show` `goal`, and emits zero `goal_not_declared` or `authoring_ref_invalid` errors; already-stored `0.131.0` bindings with valid digests and absolute `authoring_ref` read cleanly and rewrite cleanly via `plan backchain --draft`, while `plan backchain --input` still rejects absolute `authoring_ref`; `plan create` without `goal` still works unchanged.
  - F9: `plan show` returns compact `purpose_chains` (no nested `path` array duplicating `tasks[]`) and omits the repeated `## 機能契約` block from `tasks[].design_memo` when top-level `goal` is present.
