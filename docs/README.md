# Lattice文書案内

Latticeの文書は、現行契約、現在の計画・構想、履歴、証拠を分ける。通常作業では現行契約と対象の
計画だけを読み、完了planや過去の証拠を自動的に文脈へ入れない。

工程状態、task、Phase、依存、完了証拠の正本は本repoの`.lattice/todo/`だけである。Markdownへ
工程状態を二重化せず、`lattice status --json`、続いて`lattice todo status --json`で読む。

## 現行契約

- [`architecture/function-map.md`](architecture/function-map.md): Canonical module/state ownership and preserved product loop
- [`architecture/dfd-todo-start.md`](architecture/dfd-todo-start.md): Canonical lifecycle field flow, authored order and proposed recovery transitions
- [`architecture/dfd-todo-connections.md`](architecture/dfd-todo-connections.md): 接続 (他条件に接続) events, projection, start gate and status fields
- [`architecture/dfd-runtime-hold-resume.md`](architecture/dfd-runtime-hold-resume.md): Runtime hold/source-commit/recompile/resume, claims 7–10 trace and proposed lock recovery/service boundary
- [`../README.md`](../README.md): 単独導入、利用、診断、更新、releaseの入口
- [`../PLAN.md`](../PLAN.md): 製品思想と研究方向
- [`00_product-contract.md`](00_product-contract.md): 公開製品契約
- [`01_integration-package.md`](01_integration-package.md): hostと任意の工場統合へ提供する面
- [`todo-extraction-v1.md`](todo-extraction-v1.md): 移行由来 `todo_extraction.v4` 契約（新規planの現行入口は `plan create` v7）
- [`06_design-spec.md`](06_design-spec.md): 動的工程表の表示仕様
- [`bridge-setup.md`](bridge-setup.md): optional network bridgeと公開受入
- [`mcp-startup-receipts.md`](mcp-startup-receipts.md): 私有の起動記録、write完了の境界と欠測・容量の限界
- [`ci-contract.md`](ci-contract.md): 製品CIとrelease gate
- [`architecture/dfd-release-publish.md`](architecture/dfd-release-publish.md): CI成功後の明示的 `workflow_dispatch` によるnpm公開・GitHub Release作成の流れ、判定、状態遷移
- [`architecture/dfd-purpose-chain.md`](architecture/dfd-purpose-chain.md): per-task authored `purpose`, purpose-first authoring order, work-restatement refusal and downstream `purpose_chain` projection to goal tasks (ADR 0208)
- [`architecture/dfd-join-briefing.md`](architecture/dfd-join-briefing.md): fail-open `join_briefing` (predecessors >= 2, with optional Sensor wiring highlight) and `goal_briefing` (no successors) on `todo start` / `todo show`
- [`architecture/dfd-todo-cause.md`](architecture/dfd-todo-cause.md): pre-edit root-cause declaration (`lattice todo cause`) and `task_kind`/`has_cause`/`cause_mode` projection for Ratchet lock integration
- [`architecture/dfd-audit-fixes-f5-f7-f8-f9.md`](architecture/dfd-audit-fixes-f5-f7-f8-f9.md): `plan-draft` `duplicate_result` state filter (F5), `cross_plan_findings` dedupe (F7), optional `goal` on `plan create` v7 (F8), and compact `plan show` payload (F9)
- [`architecture/dfd-tool-efficiency-20261217.md`](architecture/dfd-tool-efficiency-20261217.md): `cross_plan_findings` open-plan filter (C1-code), repeatable `--message` on `todo note` (B12), atomic `todo done --note` (D4), and `explore` vs `impact` verification (B11)
- [`architecture/dfd-dashboard-dormant-poll.md`](architecture/dfd-dashboard-dormant-poll.md): dashboard stale-inactive auto-prune/memoization and read-only `persistReceipts: false` store reads
- [`architecture/dfd-oldest-goal-focus.md`](architecture/dfd-oldest-goal-focus.md): oldest goal / tree severity order, `focus_plan_key` / `focus_goal_card_ids` / `focus_tree_card_ids`, orange tree and BellTeam idle-nudge order
- [`architecture/dfd-enforced-plan.md`](architecture/dfd-enforced-plan.md): five gates of a plan declared `enforced` and their self-exits (ADR 0200)
- [`architecture/dfd-witness-declare.md`](architecture/dfd-witness-declare.md): one task's witness row declared by its member, compiled over the declared rows (a40, g4)
- [`architecture/dfd-store-display-read.md`](architecture/dfd-store-display-read.md): Store display read contract (`todo display read|source`, implemented)
- [`architecture/dfd-stage4-perf-20261221.md`](architecture/dfd-stage4-perf-20261221.md): Stage-4 performance hardening (F1 purpose-chain memo/dedupe/head-keyed cache, F2 single-pass `assignGoals`, F3 mutable-only `ganttOverlayFingerprint`, F4/F5 rulings)
- [`architecture/dfd-git-process-resolution.md`](architecture/dfd-git-process-resolution.md): Safe `git` executable resolution from absolute `PATH` entries only (`SEC-272`)
- [`architecture/dfd-started-session-and-status-conflicts.md`](architecture/dfd-started-session-and-status-conflicts.md): Active `started_session` / `started.session` projection (`todo status` v14, `todo show`, `todo display read --compact/--open`, `session-context`) and `parallel_candidates` active-conflict projection (`conflicts_with_active`, `uncovered_active_task_ids`)
- [`adr/`](adr/): 置換されていない不変Decision

## 現在の計画・構想

- 進行中の工程と計画は `.lattice/todo`（CLI: `lattice todo status --json`）が正本。完了済み計画と一回限りの配備記録は Git 履歴へ退避し、現行状態のみを維持する。

## 履歴

- [Release history](../CHANGELOG.md)
- Use Git history for retired documents. Resolve historical citations against the revision that recorded them.

## 証拠

- `evidence/`: Evidence referenced by decisions, operational contracts and their supporting records
- `.lattice/`: repo内の工程store、migration入力、生成artifact。工程を読む正規入口はCLIであり、
  JSONを手で状態更新しない

## 所有境界

Latticeのsource、install、設定、state、schema、migration、診断、復旧、更新、releaseはこのrepoが
所有する。dotagentsは任意の工場導入、host配線、互換性確認を統括するだけで、Latticeの工程や製品状態を
制御しない。Latticeを工場から切り離しても、README、本書、repo内storeから単独運用を完結できる状態を
維持する。
