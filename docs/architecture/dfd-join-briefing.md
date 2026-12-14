# DFD: Join-Point & Goal-Task Briefing (`join_briefing` / `goal_briefing`)

- **Owner:** Lattice統括 (Snow White)
- **Role split:** CodeGraph (Neve) owns `src/sensor-join-briefing.mjs` (`inspectPredecessorWiring`); Plan/lifecycle (Alice) owns `src/todo-join-briefing.mjs` and thin hooks in `src/todo-cli-start.mjs` / `src/todo-cli-read.mjs`.
- **State ownership:** Read-only projection. Adds no persisted store fields, no schema version bump, and no write-time or completion-time gate.

## 1. Problem & Invariant

When parallel predecessor tasks pass unit tests against mocks, contract mismatches (event key drift, payload shape drift) and unwired/test-only functions surface at two places:

1. **Join tasks** (`predecessors.length >= 2`, combining in-plan edges, joins, and cross-plan connections): surfaced on `todo start` and `todo show`.
2. **Goal tasks** (`successors.length === 0` across the store): surfaced on `todo start`.

### Hard Non-Gate & Fast-Index-Only Rule (Fail-Open)

- `join_briefing` and `goal_briefing` are **advisory only**.
- They **never** refuse or block `todo start`, `todo show`, or `todo done` (per common rules `SECTION guards`).
- **Existing-index-only (no cold worktrees / no `sensor init`):** `inspectPredecessorWiring` MUST query ONLY the existing maintained `.lattice/sensor/sensor.db` at `repoRoot` (running `git diff` + `sensor touched` + `resolveAnchors` directly against `repoRoot`). It MUST NEVER call `withObservedTree`, NEVER create `/tmp/lattice-independence-observation-*` temporary worktrees, and NEVER run a cold `lattice-sensor init`. Checking callers against the current maintained index also reflects actual production wiring today rather than a stale historical commit.
- **Skip finished tasks:** `taskBriefings` returns `{}` immediately when the target task state is `done` or `retired`.
- Any missing or unreadable repository, commit SHA, `git diff`, or `.lattice/sensor/sensor.db` index degrades silently: the briefing still returns `guidance` (and `predecessor_ids` for joins) while omitting `wiring`. Any unexpected error inside the helper degrades to `{}`.

## 2. Data-Flow Diagram

```text
[CLI: todo start / todo show]
   │
   ├─► todo-cli-start.mjs / todo-cli-read.mjs (thin hook)
   │      │
   │      ▼
   │   todo-join-briefing.mjs (Plan/lifecycle, Alice)
   │      ├─► todo-readiness.mjs
   │      │      • predecessorsOf(store, member, taskId)
   │      │      • hasNoSuccessor(store, member, taskId)
   │      │
   │      ├─► [if predecessors.length >= 2]
   │      │      • extract valid commit SHAs from predecessor done evidence (cap 20)
   │      │      • call sensor-join-briefing.mjs :: inspectPredecessorWiring({ repoRoot, commits })
   │      │            │
   │      │            ▼
   │      │         sensor-join-briefing.mjs (CodeGraph, Neve)
   │      │            • git diff -> changed file line ranges (no worktree)
   │      │            • query existing repoRoot/.lattice/sensor/sensor.db directly:
   │      │                sensor touched + resolveAnchors (related callers) — NEVER withObservedTree / sensor init
   │      │            • classify callers: production_callers vs test_callers
   │      │            • flag test_only_or_unwired = (callers_known && production_callers.length === 0)
   │      │            • fail-open: returns { available: false, reason, functions: [] } on any missing repo/SHA/index
   │      │      • attach `wiring` ONLY when available === true and unwired functions exist (or omit when unavailable)
   │      │      • emit `join_briefing: { guidance, predecessor_ids, wiring? }`
   │      │
   │      └─► [if todo start && hasNoSuccessor]
   │             • emit `goal_briefing: { guidance }`
   │
   └─► JSON / text CLI output (advisory fields merged; never blocks exit 0)
```

## 3. Contracted Ports

| Port | Provider | Consumer | Input | Output / Failure Contract |
|---|---|---|---|---|
| `inspectPredecessorWiring` | CodeGraph (`src/sensor-join-briefing.mjs`) | Plan/lifecycle (`src/todo-join-briefing.mjs`) | `{ repoRoot, baseRef?, headRef?, commits?, maxFunctions? }` | `{ available: true, functions, ranges, truncated }` or `{ available: false, reason, functions: [] }`. Never throws. Unresolved symbols have `callers_known: false` and are never flagged `test_only_or_unwired`. |
| `join_briefing` / `goal_briefing` projection | Plan/lifecycle (`src/todo-join-briefing.mjs`) | `src/todo-cli-start.mjs`, `src/todo-cli-read.mjs` | `(store, member, taskId, { repoRoot, includeGoal })` | `{ join_briefing?, goal_briefing? }`. Entire call is wrapped in `try/catch -> {}`. |

## 4. Boundary & Verification

- No `Store -> Plan` or `Store -> CodeGraph` import is introduced.
- Test coverage: `test/sensor-join-briefing.test.mjs` (CodeGraph port & fail-open cases) and `test/todo-join-briefing.test.mjs` (join/goal classification, sensor-present wiring highlight, sensor-absent degradation, and non-blocking `todo done`).
