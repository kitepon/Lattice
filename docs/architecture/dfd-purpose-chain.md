# Task Purpose & Downstream Purpose Chain (`dfd-purpose-chain`)

Owner: Lattice統括 (Snow White) for cross-role contract and rollout; Store (Ludmila) for `lattice.todo_plan.v10` task `purpose` persistence, downgrade refusal, and revision carry rules; Plan/lifecycle (Alice) for purpose-first templates/schemas, deterministic work-restatement refusal, downstream `purpose_chain` projection on authoring and `todo start`/`todo show`/`plan show`; Display (Tove) for Gantt/Dashboard detail pane rendering above `design_memo`. See [ADR 0208](../adr/0208-task-purpose-chain.md) and [function-map](function-map.md).

## Purpose & Design Principles

Make every seat—coordinator and worker alike—see **why** a task exists and **how its desired outcome connects in one line to the goal task** whenever creating, editing, inspecting, or starting work, without adding a second graph or role-specific permission machinery:

1. **Every new/revised task records `purpose`:** Non-blank plain text stating the state achieved after the work (what the next task or user can do, or what problem is prevented), distinct from the work steps in `design_memo`. No `NO_PLAN` escape hatch exists for `purpose`.
2. **Authoring order is Purpose → Work:** Templates and schema guidance put `purpose` first, before `title` and `design_memo`, matching the causal order ("purpose comes first; work exists to achieve it").
3. **Deterministic anti-tautology gate + immediate chain preview:** Pure string-normalization rejects `purpose` values that merely repeat `title` (or `design_memo`) with suffix padding (`〜するため`, `〜すること`, `to ...`, etc.), and authoring outputs (`--dry-run` and publish) immediately project the resulting `purpose_chain` so broken causality stands out at once.
4. **One line along existing dependencies:** `purpose_chain` walks existing in-plan forward edges (`from -> to` across `hard_dependencies`, `joins`, and in-plan `predecessor` edges) from the current task down to sink (goal) tasks. No separate graph is stored.

---

## 1. Layer Ownership & Module Boundaries

No `Store -> Plan` import is introduced. Layer direction remains `display / surfaces -> plan/lifecycle -> store`.

| Layer / Module | Owner | Owns | References |
|---|---|---|---|
| Store (`src/todo-contracts.mjs`, `src/todo-store.mjs`, `src/todo-store-view.mjs`, `src/todo-revision.mjs`) | Ludmila | `lattice.todo_plan.v10` (`taskV10` = `taskV9` + `purpose`: `null` (carried legacy task only) or a non-blank string with the `design_memo` bounds; `purpose_removed_on_revision` refuses clearing a recorded purpose), `purpose_schema_downgrade` refusal on `v10 -> v9` revisions, `phase_todo_revision` acceptance of `v10`, `carry_reconciled_metadata` support for `purpose` updates (logged in `authoredSurface` as `changed: purpose`), legacy `v1`–`v9` projection (`purpose: null`) | [dfd-plan-create.md](dfd-plan-create.md), [dfd-plan-revise.md](dfd-plan-revise.md) |
| Plan Authoring (`src/project-cli.mjs`, `src/todo-authoring-input.mjs`, `src/plan-draft.mjs`, `src/plan-backchain.mjs`, `src/plan-revise.mjs`, `src/todo-split-start.mjs`, `docs/schemas/*`) | Alice | `lattice.plan_create_input.v7` (default for `plan create --schema` and `--template`; `v6`-style optional `touches` supported alongside `purpose`), required `task.purpose` in `lattice.plan_draft.v1` (`final.task` and `steps[].task`) and `todo_extraction`, purpose-first template key ordering, deterministic `purpose_restates_work` check, schema description cleanup (replacing `"without adding a product purpose"`), mechanical `purpose` on Lattice-generated `Split <path>#<symbol>` hold tasks, and authoring-time `purpose_chain` preview | [dfd-plan-create.md](dfd-plan-create.md), [dfd-plan-draft.md](dfd-plan-draft.md), [dfd-plan-revise.md](dfd-plan-revise.md) |
| Plan Lifecycle & Read Projections (`src/todo-cli.mjs`, `src/todo-status.mjs`) | Alice | Pure downstream `purpose_chain` derivation over the plan's DAG; projection of `purpose` and `purpose_chain` in `todo start`, `todo show`, `plan show`, and compact/open display task entries (`purpose` field) | [dfd-todo-start.md](dfd-todo-start.md) |
| Display (`src/todo-gantt-html.mjs`, `src/todo-gantt-html-independence.mjs`, `src/todo-gantt-display.mjs`) | Tove | Rendering `目的（ゴールまでの繋がり）` at the top of the selected task's detail pane (above `設計メモ` and `終了条件`), including tolerant unverified-store display and prose byte-budget accounting | — |

---

## 2. Authoring Contract: How `purpose` Is Prompted & Validated

### 2.1 Purpose-First Template Key Order & Contrastive Prompts

Both authoring templates place `purpose` **first** inside every task object and contrast **desired resulting state** (`purpose`) against **concrete work** (`design_memo`):

- **`lattice plan create --template --json`** (`lattice.plan_create_input.v7`):
  ```json
  {
    "schema": "lattice.plan_create_input.v7",
    "plan_key": "<repo-or-main>",
    "phases": [
      { "phase_id": "p1", "title": "First phase" },
      { "phase_id": "p2", "title": "Second phase" }
    ],
    "tasks": [
      {
        "task_id": "t1",
        "purpose": "",
        "title": "First task",
        "kind": "task",
        "phase_id": "p1",
        "design_memo": ""
      },
      {
        "task_id": "t2",
        "purpose": "",
        "title": "Second task",
        "kind": "task",
        "phase_id": "p1",
        "design_memo": ""
      }
    ],
    "hard_dependencies": [
      { "from": { "task_id": "t1" }, "to": { "task_id": "t2" } }
    ]
  }
  ```
- **`lattice plan backchain --template [--plan <key>] --json`** (`lattice.plan_draft.v1`):
  - `final.task` and `steps[].task` put `purpose` immediately after `task_id` (before `title`, `kind`, `design_memo`, `done`):
    - `purpose`: `"<what state is achieved for the user or downstream task once this finishes (what breaks without it) — never restate the work steps>"`
    - `design_memo`: `"<concrete work to achieve that state>"`

### 2.2 Schema Description Cleanup

In `docs/schemas/lattice.plan_create_input.*.schema.json` and `docs/schemas/lattice.todo_extraction.*.schema.json`, replace the misleading phrase:
- Before: `"confirm that every task preserves an owner-supplied work specification without adding a product purpose"`
- After: `"confirm that every task stays within the owner-supplied scope without inventing unrequested work, while stating each task's purpose (the state achieved by completing it)"`

### 2.3 Deterministic Refusal Rules (No Embedded AI Inference)

Validation on `purpose` runs deterministically in Plan authoring (`validatePlanCreateInput`, `plan-draft.mjs` `newTask`, `todo migrate`):

| Condition | Code / Violation | Pointer | Guidance (`prompt` / `next_action`) |
|---|---|---|---|
| Missing, `null`, or whitespace-only `purpose` | `PURPOSE_REQUIRED` / `purpose_empty` | `/tasks/<i>/purpose` (or `/steps/<i>/task/purpose`, `/final/task/purpose`) | `"この工程が終わった結果、次の工程や利用者がどうなれる状態にしたいか（これが無いと何が困るか）を purpose に書いてください。"` |
| `NO_PLAN` or placeholder token (`<...>`) written in `purpose` | `INPUT_INVALID` / `purpose_placeholder_refused` | Same | `"purpose に NO_PLAN や雛形文字列は使えません。目的の無い工程は登録せず、実現したい状態を書くか工程自体を外してください。"` |
| Restatement of `title` or `design_memo` | `INPUT_INVALID` / `purpose_restates_work` | Same | `"purpose が作業名（title / design_memo）の言い換えになっています。『何をするか』ではなく『作業の結果、次の工程や利用者がどうなれる状態にしたいか』を書いてください。"` |

**Deterministic restatement predicate (`isPurposeWorkRestatement(purpose, title, designMemo)`):**
1. Trim whitespace, normalize Unicode NFKC, lowercase ASCII, strip punctuation/brackets/whitespace (`[\s、。.,:：;；!！?？「」『』()（）\[\]`'"]`), and strip trailing boilerplate purpose suffixes:
   - Japanese suffixes: `するため`, `すること`, `するためです`, `のため`, `を目的とする`, `を実現する`, `を実現するため`, `を行うため`, `を実施するため` (after stripping action-verb endings such as `する` where applicable so `"Xを実装する"` and `"Xを実装するため"` normalize to the same stem `"Xを実装"`).
   - English prefixes/suffixes: leading `to `, `for `, `in order to `, `so that ` and trailing ` is done`, ` is implemented`.
2. Refuse as `purpose_restates_work` if the normalized `purpose` stem is empty or equals the normalized `title` stem or the normalized `design_memo` stem.

### 2.4 Revising Legacy (`v1`–`v9`) Plans

- Existing stored plans (`v1`–`v9`) remain 100% readable without migration (`task.purpose` projects as `null`).
- **One rule (Store, `taskV10`).** A `v10` task's `purpose` is `null` or a non-blank string with the `design_memo` bounds (no `NO_PLAN`, no placeholder). `null` is allowed only on a task carried over from a legacy `v1`–`v9` plan that never had a purpose; a task that has a purpose keeps one: a revision that clears it back to `null` is refused (`purpose_removed_on_revision`, `from_task_id`/`to_task_id` in the detail), and `v10` never goes back to `v9` or earlier (`purpose_schema_downgrade`).
- **Authoring (Plan, `p2`).** New plans (`plan create`, a new `plan backchain` with `final`) are `v10` and require a non-blank `purpose` on every task. `plan backchain --draft` or `plan revise` on an active legacy plan upgrades it to `v10` and requires a non-blank `purpose` on every new or edited task; untouched legacy tasks stay `purpose: null`, so inserting a task never deadlocks (a legacy task gets its purpose whenever the coordinator edits it).
- Lattice-authored split-hold tasks (`src/todo-split-start.mjs` `planSplitHold`, ADR 0205) automatically set a non-empty mechanical `purpose`: e.g. `"競合している関数境界を先に分離し、後続の並列工程が互いの変更を壊さず同時着手できる状態にする"`.

---

## 3. Downstream `purpose_chain` Derivation & Surface Projection

### 3.1 Derivation Rule (Walking Existing Edges to the Goal)

Given a plan `member.plan` and a target `taskId`:
1. Build the in-plan forward adjacency `from_task_id -> sorted unique [to_task_id]` from:
   - `plan.hard_dependencies` (same `project_id` and `plan_key`)
   - `plan.joins` (`after[] -> target` within the same plan, if target is a task; phase/join semantics preserved)
   - Live in-plan ledger `predecessor` edges (`cross_plan_dependencies` where `from` and `to` share `plan_key`)
2. Walk forward (`to`) from `taskId` along the DAG until reaching a **sink task** (a task in the plan with out-degree 0—i.e., a goal task of the plan; cycle-safe via visited set).
3. Represent each step node as:
   ```json
   {
     "task_id": "<id>",
     "title": "<title>",
     "purpose": "<purpose string or null on legacy plans>",
     "is_goal": true
   }
   ```
   (`is_goal: true` on the terminal sink node, `false` on upstream nodes).
4. **Shape of `purpose_chain`:**
   - Primary linear path (`path`): deterministic primary path from `taskId` to a goal task (choosing lexicographically first successor when branching, or the single path when linear—which covers the standard chain `task -> next -> ... -> goal`).
   - Formatted one-line summary (`line`): joins each node along `path` with ` → `, e.g.:
     `"[t1] <t1.purpose> → [t2] <t2.purpose> → [goal] <goal.purpose>"` (falling back to `title` with `(purpose未記録)` only for legacy `v1`–`v9` tasks).
   - Additional branch paths (`additional_paths`, omitted when `path` is the sole path to a goal): up to a bounded cap (e.g., 8 paths) in deterministic lexicographical order when a task feeds multiple downstream branches/goals, with `truncated: true` only if capped.

### 3.2 Surfaces Carrying `purpose` and `purpose_chain`

| Surface | Who sees it | Returned fields |
|---|---|---|
| `lattice todo start --plan <P> --task <T> [--json]` | Worker or Coordinator starting work | `purpose: string \| null`, `purpose_chain: { path, line, additional_paths? }` alongside `design_memo` and `done_condition` |
| `lattice todo show --plan <P> --task <T> --json` | Worker or Coordinator inspecting a task | `task.purpose` + top-level `purpose_chain` |
| `lattice plan create --input <file> [--json]` | Coordinator creating a plan | Per-task or per-root-to-goal `purpose_chains` summary so the coordinator immediately sees the chained purposes upon registration |
| `lattice plan backchain --draft <file> [--dry-run] --json` | Coordinator adding tasks or drafting from goal | Each added step's `purpose_chain` down to the goal task in both `--dry-run` preview and publish result |
| `lattice plan revise [--plan <P>] --input <file> [--dry-run] --json` | Coordinator revising a plan | `purpose_chains` for added or purpose-modified tasks (and goal tasks) in both `--dry-run` and publish result, ensuring the coordinator carries forward the plan's purpose when editing tasks |
| `lattice plan show <P> --json` | Coordinator reading the whole plan before editing | `tasks[].purpose` plus goal-task summary / `purpose_chains` |
| Gantt / Dashboard detail pane | Human owner & any viewing seat | `目的（ゴールまでの繋がり）` rendered at the top of the detail pane as a clear one-line/step progression from the selected task to the goal task, above `設計メモ` |

---

## 4. Verification & Acceptance Conditions

1. **Authoring refusal & template tests:**
   - `plan create --template --json` and `plan backchain --template --json` emit `purpose` before `title` and `design_memo`.
   - Blank/missing `purpose`, `NO_PLAN` in `purpose`, and `purpose` restating `title` or `design_memo` (with or without `〜するため` / `〜すること` / `to ...`) are deterministically refused with pointer and actionable guidance.
2. **Chain derivation tests:**
   - Linear chain `A -> B -> C (goal)` produces `purpose_chain.path` `[A, B, C]` and `line` `"[A] ... → [B] ... → [C] ..."` on `todo start`, `todo show`, `plan create`, `plan backchain --dry-run`, and `plan revise --dry-run`.
   - Multi-branch DAGs (`A -> B -> G1` and `A -> C -> G2`) deterministically emit primary `path` and `additional_paths` without hanging or duplicating nodes.
   - In-plan `todo predecessor add` dynamically updates `purpose_chain` on subsequent `todo show` / `todo start` because derivation reads live in-plan edges.
3. **Store backward compatibility & revision carry tests:**
   - Existing `todo_plan.v1`–`v9` fixtures and `.lattice/todo/` stores pass `todo verify` and read commands unchanged (`purpose: null`).
   - Revising a `v10` plan to a pre-`v10` schema is refused (`purpose_schema_downgrade`).
   - `planSplitHold` (ADR 0205) succeeds on `v10` plans with a valid mechanical `purpose`.
4. **Display tests:**
   - Gantt detail pane renders the purpose chain above `design_memo` on `v10` tasks and omits/degrades cleanly on legacy `v1`–`v9` tasks without failing unverified display reads.
