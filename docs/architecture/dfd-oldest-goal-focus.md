# DFD: Oldest-Goal Focus (highlight and idle-nudge order)

- **Owner:** Lattice coordinator (Snow White, `bot-fc291ae4`)
- **Request:** Owner instruction via Trony (BellTeam coordinator), 2026-12-18, reconfirmed 2026-12-19: help every Bot keep WIP=1 by finishing the branch of the oldest open goal first.
- **Implementation owners:**
  - Plan/lifecycle (`src/todo-status.mjs`, session-context projection): Alice (`bot-97f2d937`)
  - Display/distribution (`src/todo-gantt-*.mjs`, dashboard): Tove (`bot-f5890d37`)
  - BellTeam idle nudge (BellTeam Lattice integration): Flora (`bot-7e777fe5`), through released CLI JSON only
- **State ownership:** no new state. Plan creation time is the Store member field `plan_created_at` (`readTodoPlanCreatedAt`, rule in `dfd-store-display-read.md`, Ludmilla), immutable across plan versions. Readiness is unchanged.

## 1. Order key (one rule, one place)

Startable tasks are ordered by `(severity_rank, goal_created_at, plan_key, task_id)`, ascending.

| Field | Value | Source |
|---|---|---|
| `severity_rank` | 0 = `kind: "bug"` and title starts with `[FATAL]`; 1 = `kind: "bug"` and title starts with `[HIGH]`; 2 = everything else | task kind + title (common rule lattice.task) |
| `goal_created_at` | ISO time the plan (its goal) was first created. Revisions (`plan revise`, `plan backchain`) and added tasks never make a plan younger. `null` only when the Store holds no creation time for the plan; it sorts after every dated plan. | Store: the plan creation time, kept immutable across plan versions (Ludmilla). 0.133.0 read the current version's first journal event, which a revision resets (BellTeam report 2026-12-19: audit-gemini-web-wave2-20261218 jumped from 2026-12-18T20:10Z to 2026-12-19T01:39Z after one backchain step). |
| `plan_key`, `task_id` | tie-breakers (today's order) | plan |

The **focus plan** of a chart is the open plan (has a not-done, not-retired task) with the smallest `goal_created_at` (ties by `plan_key`). Severity does not change the focus plan; it only moves urgent bug tasks to the front of the startable list.

The rule is computed once, in Plan/lifecycle (`todo-status.mjs`). Display and BellTeam read the projected fields and never re-derive them from titles or journals.

## 2. Data flow and ports

```text
Store journal view (first.at)  ──►  todo-status (Alice)
plan tasks (kind, title)       ──►    compareTaskEntries := order key
                                      next_ready[] / dispatch_frontier sorted by key
                                      next_ready[i] += { severity_rank, goal_created_at }
                                      status += focus_plan_key
                                          │
             ┌────────────────────────────┼───────────────────────────────┐
             ▼                            ▼                               ▼
  dashboard / Gantt (Tove)        lattice session-context / status   BellTeam idle nudge (Flora)
  open tasks of focus_plan_key     JSON for seats                    merge startable tasks of one Bot
  drawn in one distinct colour                                        across charts, sort by the same key
  + legend label (not colour only)                                    from the fields, name the first
                                                                      one as "start this"
```

| Port | Provider | Consumer | Contract |
|---|---|---|---|
| `todo display read --json --open` (K3, `lattice.todo_display_open_result`) | Alice (`src/todo-cli-display.mjs` passes the status list and `focus_plan_key`); schema string in `src/todo-store-view.mjs` `openDisplayResult` is Ludmilla's | Flora (BellTeam nudge reads this, per chart; `todo status` only as fallback) | `next_ready[i].severity_rank`, `next_ready[i].goal_created_at` (same entries as `todo status`, verified reads only, else `next_ready: null`), top-level `focus_plan_key`. |
| `todo status` / `session-context` JSON | Alice | seats, Tove, Flora (fallback) | `next_ready` and `dispatch_frontier` sorted by the key; each `next_ready` entry carries `severity_rank` (0-2) and `goal_created_at` (ISO or null); status carries `focus_plan_key` (plan key or null when nothing is open). Schema version bumped; readers registered. |
| Store member read model | Ludmilla | Alice | `members[i].plan_created_at` (ISO or null): the plan creation time, carried unchanged by every revision; `todo-status` reads it as `goal_created_at`, never the current version's journal events. |
| Display projection | Alice (status) | Tove | Reads `focus_plan_key`; highlights the **focus tree** in orange (`--focus`, 橙) with a 3px frame and the text badge "◆ 最古ゴール" (never colour alone): the focus plan's open tasks plus every open upstream task that leads into them through drawn dependency edges (any plan on the chart), and those edges. Tasks waiting on a predecessor or open connection are drawn as waiting (not as startable focus). Owner ruling 2026-12-19 10:44 JST: the oldest goal is the WIP to prioritise, whatever it waits on; show its related tree in orange. |
| Released CLI JSON | Lattice release (Snow White) | Flora | BellTeam sorts its per-Bot cross-chart list with the key built from the fields above; tasks waiting on a predecessor or open connection stay out, as today. |

## 3. Failure

- No creation time in the Store: `goal_created_at: null`, sorted last; the plan still shows and stays startable. No refusal.
- An old BellTeam reading the new JSON ignores the added fields; order changes only, no missing tasks.
- The highlight never hides or disables a task; it only colours.

## 4. Verification (diff-scoped)

- Alice: unit test with three plans (old normal, young `[HIGH]` bug, young normal): `next_ready` = young `[HIGH]` bug, old normal, young normal; `focus_plan_key` = old plan; adding a task to the young plan, or revising it with `plan backchain`/`plan revise`, does not change its `goal_created_at`.
- Tove: render test showing the focus plan's open tasks and their open upstream tasks (including another plan's task feeding them) carry the focus class and the orange frame/badge, their connecting edges carry the focus edge class, unrelated and done tasks do not; waiting tasks are not marked startable.
- Acceptance (Snow White): real dashboard screenshot and a real BellTeam nudge after release.
