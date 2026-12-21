# DFD — Stage-4 Performance Hardening (F1, F2, F3; F4/F5 Rulings, 2026-12-21)

Scope: eliminate the measured Stage-4 performance bottlenecks from Jiz's audit
(`bot-74cb5662/docs/reports/Lattice-0.136.1-20261221.md` on `521b11dc`) without altering user-visible
UI, `500 ms` live-update responsiveness, ADR 0208 purpose-chain semantics, or public-hub visibility
boundaries.

## Pre-Coding Production Measurements (`t5m-snow-p4-measure`, `521b11dc`)

Executed read-only in `/tmp` on `main-server` by Emma (`bot-29f8f415`, completed run `task-2266`,
exit 0, scratch cleaned up) with Trony's approval:

- **F4 (`.lattice-wait-graph.json`)**: `4,696,013` bytes across `220` charts (`18,245` tasks);
  `readWaitGraphIndex` warm 5-run times `[27.17, 28.32, 24.63, 23.09, 21.6]` ms, median
  **`24.63 ms`** (`< 200 ms` threshold) -> **Ruled out per measurement (zero code change)**.
- **F1 (real charts, top 3 of 220 scanned)**:
  - `bellteam` (`588` plans, `8,277` tasks): median **`17,521.79 ms`** (`[22502.52, 18605.48, 17521.79, 17427.04, 16970.24]`), `296,086,007` B HTML (282.4 MiB), `3,867.8 MB` peak RSS -> **High `I-H1`/`I-H2` confirmed**.
  - `approval-box` (`36` plans, `967` tasks): median `800.48 ms`, `8,763,422` B HTML, `2,258.8 MB` peak RSS.
  - `comprehensive-audit` (`37` plans, `554` tasks): median `692.99 ms`, `6,744,697` B HTML, `1,644.2 MB` peak RSS.
- **F5 (`src/bridge-hub-server.mjs`, Low `I-L1`, `Security flag: cache`)**: measured `3.49 ms` at
  `4,096`-entry cap (`0.21 ms` at `256`) -> **Won't fix for `0.136.1`** (zero post-Stage-5 cache edits).

## Functions, Ownership, and Contracts

| Finding | Owner / Module | Input -> Transform -> Output | Invariants & Cache / Guard Safety |
|---|---|---|---|
| **F1a** Plan-level purpose-chain memoization (`LP4-03`) | Alice (`bot-97f2d937`, `plan`) — `src/todo-purpose-chain.mjs` | `(plan, extraEdges, forward)` -> `derivePurposeChainsForPlan` (single `byId` map, Kahn's reverse-peeling in `O(V+E)` for acyclic nodes with `{ routes, truncated }` memo propagating `v.truncated` and stopping at `PURPOSE_CHAIN_PATH_LIMIT + 1`, falling back to `trail`-aware `walk` only for cycle-reachable nodes). Reuses immutable `{task_id, title, purpose, is_goal}` node records. Existing exports keep identical signatures and outputs. | Preserves exact ADR 0208 lexicographic path order, `PURPOSE_CHAIN_PATH_LIMIT` cutoffs, `truncated: true`, and cycle `is_goal: false` parity. Export `derivePurposeChainsForPlan` registered in `plan/module.json` `provides` and `display-distribution/module.json` `uses`. |
| **F1b** Gantt layout grouping, single SVG render & Option A client-assembled purpose chain (`LP4-01`, `LP4-02`) | Tove (`bot-f5890d37`, `display-distribution`) — `src/todo-gantt-layout.mjs`, `src/todo-gantt-html.mjs`, `src/todo-gantt-html-independence.mjs`, `src/todo-gantt-english.mjs` | (1) `orderLayers` groups columns by `plan_key` before `lane` (matching `renderTodoSummary`), eliminating cross-plan SVG bridge explosion on multi-plan charts like `bellteam` (282.4 MiB -> local plan edges). (2) Hoist `renderTodoGanttSvg` outside `build()` so `svg` and `expandedSvg` render at most once; when `scope === 'live'` exceeds `24 MiB`, drop hidden `expandedSvg` BEFORE stripping live prose. (3) **Option A**: compute chains once via `derivePurposeChainsForPlan` (reused on `omitProse` retry), emit one compact `<script type="application/json" data-purpose-graph>` via `serializeJsonForScript`, keep `<section class="purpose-chain"><h2>目的（ゴールまでの繋がり）</h2>` + static legacy/omitted warnings server-rendered (auto-translated by `englishGanttHtml`), and hydrate `<ol class="purpose-chain-path">` + `<details class="purpose-chain-more">` via DOM API (`createElement`/`textContent`, zero `innerHTML`) on selection and initial `#task=` hash load with `document.documentElement.lang === 'en'` phrase parity. Bump `TODO_GANTT_RENDERER_VERSION` (`v23`). | Zero UX change, zero XSS (`textContent` only), exact JA/EN parity, eliminates both `ch2000` 430k `<li>` bloat and `bellteam` 282.4 MiB SVG bridge explosion. |
| **F1c** Head-keyed live page + gzip cache (`LP4-04`, `Security flag: cache`) | Tove (`bot-f5890d37`, `display-distribution`) — `src/todo-gantt-live.mjs` | `startTodoGanttDashboardServer` caches rendered `{ html, gzip, head, displayName, externalPaneKey }` keyed strictly by `(projectId, headDigest, lang, surface)` where `lang` is `'ja' | 'en'` and `surface` separates `'public-hub'` vs `'local'`. Before storing an in-flight render, confirm `!closed`, `registry.get(projectId) !== null`, and `lastHeads.get(projectId)` has not moved. | **Named protection:** prevents cross-scope, cross-language, or stale-head/stale-`external_pane` leakage. **Self-exit / eviction:** bounded to latest `headDigest` per `(projectId, lang, surface)`; `.lattice/project.json` included in `F3` fingerprint so `external_pane`/`displayName` changes invalidate `headDigest`; immediately evicted on head change, project removal in `reconcileClients`, and `server.close()`. |
| **F2** Set-free `O(V+E)` two-pass `assignGoals` & single `buildTodoGraph` (`LP4-05`) | Alice (`bot-97f2d937`, `plan`) — `src/todo-status.mjs`, `src/todo-parallel-candidates.mjs`, `src/todo-cli-gantt.mjs` | Build `createTodoReadiness(readModel)` once in `buildTodoGraph`; precompute `openPreds` and `isMovableFrontier`; run forward topological pass (`subMovable`, `subSeverity`) -> sort movable sinks -> reverse topological pass (`bestRank`) + single-goal BFS for `focus_tree_card_ids` (`O(V + E + M log M)` time, `O(V)` memory, no per-node `Set<goal>`). Share one prebuilt `graph` across `computeReadyFrontier`, `readTodoParallelCandidatesForStatus`, and `projectTodoStatus`. | Exact tie-break, `tree_rank`, `tree_severity_rank`, `tree_goal_created_at`, `focus_plan_key`, `focus_goal_card_ids`, `focus_tree_card_ids`, and `next_ready` ordering parity verified by deterministic multi-goal test. |
| **F3** Mutable-only `ganttOverlayFingerprint` (`LP4-06`, `LP4-04`, `Security flag: cache`) | Alice (`bot-97f2d937`, `plan`) — `src/todo-cli-gantt-serve.mjs` | On every `500 ms` `readHead` poll, check only mutable inputs: `.git/HEAD` + resolved ref + `packed-refs`, `.lattice/project.json` (for `external_pane`/`displayName`), `todoStructureSourceRef(planKey)`, `notes/<planKey>/{active.jsonl,plan-active.jsonl}` + shallow `readdir` of `notes/<planKey>/{sealed,plan-sealed}`, and shallow `readdir` of `plans/<planKey>` + `treeSignature` ONLY on `plans/<planKey>/<member.plan.plan_version>/{independence.json,seam-proposal.json,structure}` (plus superseded `source.plan_version/structure/{binding,compile}.json` if `structure/<planKey>.json` names an older version). | Immutable historical version dirs and sealed note segments are no longer `lstat`-walked every `500 ms`. `500 ms` poll interval and `30 s` `GANTT_DISPLAY_REVALIDATE_MS` full rebuild remain intact. |

## State Transitions & Cache Invalidation

| Cache / State | Event | Next State |
|---|---|---|
| Live page cache (`(projectId, headDigest, lang, surface)`) | Request with matching key | Cache hit (`gzip` or `html` returned directly; zero re-render) |
| Live page cache | `readHead` returns new `headDigest` for `projectId` | All cached entries for `projectId` deleted; next request renders and caches new head |
| Live page cache | Project removed in `reconcileClients` or `server.close()` | All cached entries for `projectId` (or all projects) deleted |
| `createGanttOverlayHead` (`500 ms` poll) | Mutable fingerprint unchanged & `< 30 s` | Reuse `kept.digest` without reading store overlays |
| `createGanttOverlayHead` | Mutable fingerprint changed OR `>= 30 s` (`GANTT_DISPLAY_REVALIDATE_MS`) | Full `ganttLiveHeadDigest` recomputation; `kept` replaced |
