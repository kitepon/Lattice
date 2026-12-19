# DFD: Oldest-Goal Focus (goal, tree, highlight and idle-nudge order)

- **Owner:** Lattice coordinator (Snow White, `bot-fc291ae4`)
- **Request (tree order):** Owner ruling 2026-12-19 JST via Trony (BellTeam plan `tree-order-severity-20261219`, Flora design d1 @ `175b51ce`, Eternity audit a1 CONDITIONAL_PASS TO-01/TO-03): one tree order for every seat and screen, severity first, then oldest goal; the orange tree is the first tree of that order.
- **Request:** Owner instruction via Trony (BellTeam coordinator), 2026-12-18, reconfirmed 2026-12-19; corrected 2026-12-19 13:1x JST with a screenshot: "a goal is the thing on the right, and the whole tree should be orange."; refined 2026-12-19 16:22 JST: "a tree that cannot move because of a connection is useless as WIP1." Help every Bot keep WIP=1 by finishing the tree of the oldest goal first.
- **Implementation owners:**
  - Plan/lifecycle (`src/todo-status.mjs`, `src/todo-cli-display.mjs`, `src/todo-cli-gantt.mjs`): Alice (`bot-97f2d937`)
  - Display/distribution (`src/todo-gantt-*.mjs`, dashboard): Tove (`bot-f5890d37`)
  - BellTeam chart snapshot and idle nudge (BellTeam Lattice integration): Flora (`bot-7e777fe5`), through released CLI JSON only
- **State ownership:** no new state. Plan creation time is the Store member field `plan_created_at` (`readTodoPlanCreatedAt`, rule in `dfd-store-display-read.md`, Ludmilla), immutable across plan versions. Readiness is unchanged.

## 1. Goal, goal age, oldest goal, tree

All terms are computed on one chart, on the dependency graph `todo status` already builds for readiness (`buildTodoGraph`): plan `hard_dependencies`, `joins`, and same-chart cross-plan connections (`projectTodoCrossPlanDependencies`). A connection to a task of another chart is not an edge here.

| Term | Rule |
|---|---|
| open card | a task that is not `done` and not `retired` |
| card id | `<plan_key>/<task_id>` (identifiers never contain `/`, so the id is unambiguous; BellTeam uses the same string as its card id) |
| goal | an open card with no open successor |
| goal age | `plan_created_at` of the goal card's plan (`null` when the Store holds none; sorts after every dated goal) |
| tree of a goal | the goal plus every open card that reaches it through edges; a finished card ends the walk (it no longer holds the goal back) |
| frontier of a tree | the tree's open cards whose every predecessor on the graph is finished |
| open 接続 | an open connection of kind `task` (another chart's task, or a same-chart task not yet done) or `schedule` on the card (`readiness.allConnections`, `state: "open"`); 優先接続 (`priority`) is not a wait |
| movable tree | a tree with at least one frontier card that has no open 接続, or whose lane is `approval-box` (the Owner can act on it whatever it is connected to) |
| tree severity | the lowest `severity_rank` (§2) among the tree's open cards, so a [FATAL]/[HIGH] bug anywhere in a tree puts the whole tree ahead |
| tree order (goal order) | ascending `(tree severity, goal age with null last, plan_key, task_id)` over the goals of movable trees; goals of trees that are not movable are left out. `tree rank` = the 0-based position in this order |
| oldest goal | the first goal in tree order (none when no tree is movable, so nothing is orange). The name is kept (the Owner named the badge 最古ゴール); it is the oldest goal among the trees of the most severe class |
| focus tree | the tree of the oldest goal (tree rank 0) |

Every open card reaches at least one goal. A card that reaches several goals belongs to each of their trees. A startable card (in `next_ready`) is a frontier card with no open 接続, so every tree it belongs to is movable.

## 2. Order key (one rule, one place)

Each open card's **own tree** is the first tree in tree order (movable trees only) among the trees it belongs to (first visit when the goals are walked in tree order, which is the minimum tree rank); every startable card has one. Startable tasks (`next_ready`, `dispatch_frontier`) are ordered ascending by `(tree_rank, severity_rank, plan_key, task_id)`. The focus tree's startable tasks therefore always come first, and inside one tree an urgent bug task comes first.

| Field on each `next_ready` entry | Value |
|---|---|
| `severity_rank` | 0 = `kind: "bug"` and title starts with `[FATAL]`; 1 = `kind: "bug"` and title starts with `[HIGH]`; 2 = everything else (common rule lattice.task) |
| `goal_created_at` | the goal age of the task's own tree's goal (ISO or `null`); equal to `tree_goal_created_at`, kept for older readers. Revisions and added tasks never make a plan younger. |
| `tree_rank` | the own tree's tree rank on this chart (0 = the orange tree). Chart-local: never compare it across charts alone. |
| `tree_severity_rank` | the own tree's tree severity (0, 1 or 2) |
| `tree_goal_created_at` | the own tree's goal age (ISO or `null`) |

A consumer that merges several charts (BellTeam nudge) sorts by `(tree_severity_rank, tree_goal_created_at null last, tree_rank, project id, plan_key, task_id)`; the first two keys are the tree's own key, so trees of different charts interleave in the one tree order, and `tree_rank` keeps each chart's order on ties.

The rules are computed once, in Plan/lifecycle (`todo-status.mjs`). Display and BellTeam read the projected fields and never re-derive goals, trees or ages from edges, titles or journals.

## 3. Projected focus fields

`todo status` / `session-context` (`lattice.todo_status_result.v13`) and the K3 open read (`todo display read --json --open`, `lattice.todo_display_open_result.v2`, additive) carry, at top level:

| Field | Value |
|---|---|
| `focus_plan_key` | the plan of the oldest goal (first tree in tree order, §1), or `null` when nothing is open (or the open read is not verified) |
| `focus_goal_card_ids` | `[<card id of the oldest goal>]`, or `[]` |
| `focus_tree_card_ids` | card ids of the focus tree, goal included, sorted ascending; `[]` when nothing is open |

The lists are never cut (they are bounded by the chart's open cards).

## 4. Data flow and ports

```text
Store members (plan_created_at)   ──►  todo-status (Alice)
plan tasks, edges, connections    ──►    goals, tree order (severity, age), own tree per card, focus tree
                                         next_ready[] / dispatch_frontier sorted by (tree_rank, severity_rank, plan, task)
                                         status += focus_plan_key, focus_goal_card_ids, focus_tree_card_ids
                                             │
            ┌────────────────────────────────┼─────────────────────────────────────┐
            ▼                                ▼                                     ▼
 todo-cli-gantt (Alice) passes        session-context / status JSON       K3 open read (todo-cli-display, Alice)
 focusGoalCardIds/focusTreeCardIds    for seats                           passes the same three fields
            ▼                                                                      ▼
 dashboard / Gantt (Tove)                                                 BellTeam (Flora): snapshot focus
 orange frame + orange inner edges on tree cards,                         {planKey, goalCardIds, cardIds} passed
 "◆ 最古ゴール" on the goal only, "最古ゴールの木" on                       through; idle nudge sorts by the key
 the other tree cards                                                     fields of §2
```

| Port | Provider | Consumer | Contract |
|---|---|---|---|
| `todo display read --json --open` (K3) | Alice (`src/todo-cli-display.mjs` passes the status fields; `openDisplayResult` in `src/todo-store-view.mjs`, Ludmilla's, spreads them unchanged) | Flora | `next_ready[i].severity_rank`, `next_ready[i].goal_created_at`, `next_ready[i].tree_rank`, `next_ready[i].tree_severity_rank`, `next_ready[i].tree_goal_created_at` (same entries as `todo status`, verified reads only, else `next_ready: null`), top-level `focus_plan_key`, `focus_goal_card_ids`, `focus_tree_card_ids` (§3; `null`, `[]`, `[]` when not verified). |
| status projection focus (`projectTodoStatus`) | Alice | seats, Alice's gantt caller, Flora (fallback) | §2 and §3. Schema `lattice.todo_status_result.v13` (v13: `next_ready` entries add `tree_rank`, `tree_severity_rank`, `tree_goal_created_at`; order is the tree order of §2); readers registered. |
| Gantt layout options (`layoutTodoGantt(store, {focusGoalCardIds, focusTreeCardIds})`) | Alice (`src/todo-cli-gantt.mjs` passes the two status lists, `[]` when degraded) | Tove | Display never walks edges for the focus. A node in `focusTreeCardIds` gets `visibility.focus`; a node in `focusGoalCardIds` also gets `visibility.focus_goal`; an edge gets `visibility.focus` when both ends are tree nodes. |
| Display rendering | Tove | dashboard viewers | Tree nodes: orange (`--focus`, `#c2410c`) 3px frame; tree edges orange and thicker. Text (never colour alone): the goal card shows "◆ 最古ゴール", every other tree card shows "最古ゴールの木"; the accessible label starts with the same words. Legend: "◆ 橙の太枠と橙の線: 最古ゴール（右端）と、そこへ繋がる未完了工程". Waiting tasks stay drawn as waiting. |
| Store member read model | Ludmilla | Alice | `members[i].plan_created_at` (ISO or null), carried unchanged by every revision. |
| Released CLI JSON | Lattice release (Snow White) | Flora | Exact version and the fields above. |

## 5. Failure

- No creation time in the Store: goal age `null`, sorted last; the card still shows and stays startable. No refusal.
- An old BellTeam reading the new JSON ignores the added fields; order changes only, no missing tasks.
- A cycle cannot exist (plans refuse it); the walk still marks visited cards once.
- The highlight never hides or disables a task; it only colours and labels.

## 6. Verification (diff-scoped)

- Alice: plans created in the order F, G, U. F has one task f1 that feeds G's t1 -> t2 -> t3; U has one open task u1. The goals are G/t3 and U/u1 (the feeder F is never a goal while G/t1 is open, though F is the oldest plan): `focus_plan_key` = G, `focus_goal_card_ids` = [G/t3], `focus_tree_card_ids` = [F/f1, G/t1, G/t2, G/t3], and `next_ready` lists F/f1 before U/u1 with `goal_created_at` = G's age. A done middle card ends the walk. Revising a plan does not change any age. The K3 open read carries the same three fields.
- Alice (movable trees, Owner 2026-12-19 16:22 JST): (1) the oldest tree whose only frontier card has an open `task` or `schedule` 接続 is skipped and the next oldest movable tree is the focus, and its tasks lead `next_ready`; (2) a frontier card in lane `approval-box` makes its tree movable even with an open 接続; (3) when every tree's frontier waits on an open 接続, `focus_plan_key` is `null` and both card-id lists are `[]`.
- Alice (tree order, 2026-12-19): (1) an older normal tree and a newer tree holding a `[HIGH]` bug card anywhere in it (not only on the frontier): the newer tree is the focus, its startable tasks have `tree_rank` 0, `tree_severity_rank` 1 and the newer `tree_goal_created_at`, and lead `next_ready`; the older tree's task has `tree_rank` 1; (2) two trees of equal severity: the older goal is rank 0, and inside one tree a `[HIGH]` bug task precedes a normal task; (3) a card in two trees gets the lower rank and that tree's goal age; (4) `dispatch_frontier` and the K3 open read carry the same order and the three new fields.
- Tove: render test: tree cards carry the focus class and orange frame, only the goal card has "◆ 最古ゴール", the other tree cards have "最古ゴールの木", edges between tree cards carry the focus edge class, unrelated and done cards do not; no focus without the option lists.
- Acceptance (Snow White): on the live bellteam chart data the goal is the right end of the tree and the tree spans plans; real dashboard screenshot after release.
