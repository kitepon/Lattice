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
| **F1a** Plan-level purpose-chain memoization | Alice (`bot-97f2d937`, `plan`) — `src/todo-purpose-chain.mjs` | `(plan, extraEdges, forward)` -> `derivePurposeChainsForPlan` (single `byId` map + reverse-DP / memoized route table per plan, returning `Map<taskId, PurposeChain>`). Existing `derivePurposeChain` / `derivePurposeChains` / `derivePurposeChainRoots` keep identical signatures and outputs. | Preserves exact ADR 0208 lexicographic path order, `PURPOSE_CHAIN_PATH_LIMIT` cutoffs, `truncated: true`, and cycle handling (cycle-guard fallback for cyclic edges). Reuses immutable `{task_id, title, purpose, is_goal}` node records. |
| **F1b** Gantt HTML chain reuse & payload deduplication | Tove (`bot-f5890d37`, `display-distribution`) — `src/todo-gantt-html.mjs`, `src/todo-gantt-html-independence.mjs`, client script | `normalizeSections` computes purpose chains once per plan via `derivePurposeChainsForPlan` (or compact per-plan purpose graph `{nodes, forward}`) and reuses the result if the `>24 MiB` `omitProse` fallback runs. In HTML, emit each plan's compact task-purpose table once (`<script type="application/json" data-purpose-graph>`) and assemble `<ol class="purpose-chain-path">` + `<details class="purpose-chain-more">` identically in the detail pane on selection (or preserve server-rendered `<ol>` for small/no-JS fallback if required by tests/standalone HTML). | Displayed UI, Japanese/English fixed phrases (`（purpose未記録）`, `（ゴール）`, `ほかの経路`, `（上限まで）`), and standalone HTML rendering stay 100% identical. Eliminates O(tasks * depth) HTML bloat (430k `<li>`s on `ch2000`). |
| **F1c** Head-keyed live page + gzip cache (`Security flag: cache`) | Tove (`bot-f5890d37`, `display-distribution`) — `src/todo-gantt-live.mjs` | `startTodoGanttDashboardServer` caches rendered `{ html, gzip, head }` keyed strictly by `(projectId, headDigest, lang, surface)` where `lang` is `'ja' | 'en'` and `surface` distinguishes `'public-hub'` vs `'local'`. | **Named protection:** prevents cross-scope, cross-language, or stale-head leakage (`public-hub` never shares entries with `local`; hub enforces `public-visibility.json` before proxying `projectId`). **Self-exit / eviction:** bounded to latest `headDigest` per `(projectId, lang, surface)`; immediately evicted on `lastHeads` change, project removal in `reconcileClients`, and `server.close()`. |
| **F2** Single-pass `assignGoals` & single `buildTodoGraph` | Alice (`bot-97f2d937`, `plan`) — `src/todo-status.mjs` | Precompute open reverse-adjacency and `allConnections` once per call; run one reverse BFS with index-based queue (`head++`, no `Array.prototype.shift()`) across all goals in deterministic goal order. Build `buildTodoGraph` once per status call and pass it into both `readTodoParallelCandidatesForStatus` and `projectTodoStatus`. | Exact tie-break, `tree_rank`, `tree_severity_rank`, `tree_goal_created_at`, `focus_plan_key`, `focus_goal_card_ids`, `focus_tree_card_ids`, and `next_ready` ordering parity verified by deterministic multi-goal test. |
| **F3** Mutable-only `ganttOverlayFingerprint` (`Security flag: cache`) | Alice (`bot-97f2d937`, `plan`) — `src/todo-cli-gantt-serve.mjs` | On every `500 ms` `readHead` poll, check only mutable inputs: `.git/HEAD` + resolved ref + `packed-refs`, `todoStructureSourceRef(planKey)`, active note segment(s) + shallow `readdir` (names/count) of `notes/<planKey>/sealed`, and shallow `readdir` (names/count) of `plans/<planKey>` + `treeSignature` ONLY on the active version dir `member.plan.plan_version` (`independence.json`, `seam-proposal.json`, `structure/`). | Immutable historical version dirs and sealed note segments are no longer `lstat`-walked every `500 ms`. Any new version, compaction, or sealed segment changes `readdir` names/count immediately; `500 ms` poll interval and `30 s` `GANTT_DISPLAY_REVALIDATE_MS` full rebuild remain intact. |

## State Transitions & Cache Invalidation

| Cache / State | Event | Next State |
|---|---|---|
| Live page cache (`(projectId, headDigest, lang, surface)`) | Request with matching key | Cache hit (`gzip` or `html` returned directly; zero re-render) |
| Live page cache | `readHead` returns new `headDigest` for `projectId` | All cached entries for `projectId` deleted; next request renders and caches new head |
| Live page cache | Project removed in `reconcileClients` or `server.close()` | All cached entries for `projectId` (or all projects) deleted |
| `createGanttOverlayHead` (`500 ms` poll) | Mutable fingerprint unchanged & `< 30 s` | Reuse `kept.digest` without reading store overlays |
| `createGanttOverlayHead` | Mutable fingerprint changed OR `>= 30 s` (`GANTT_DISPLAY_REVALIDATE_MS`) | Full `ganttLiveHeadDigest` recomputation; `kept` replaced |
