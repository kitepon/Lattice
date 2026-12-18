# DFD: Dashboard Dormant-Repo Auto-Prune & Read-Only Receipts

- **Owner:** Lattice統括 (Snow White, `bot-fc291ae4`)
- **Implementation owners:**
  - Store (`src/todo-store-read.mjs`, `src/todo-store-cache.mjs`): Ludmilla (`bot-d93014d1`)
  - Display & Distribution (`src/todo-dashboard-registry.mjs`, `bin/lattice-dashboard.mjs`): Tove (`bot-f5890d37`)
- **State ownership:** `~/.lattice/dashboard/projects.json` (Display/Distribution) and `.lattice/generated/store-verified/receipts.json` (Store). Zero `todo_plan` or journal schema bump.

## 1. Root Cause (Primary Evidence, 2026-12-18)

1. **1-second re-hydration loop on dormant repos:** `bin/lattice-dashboard.mjs:143-146` runs `synchronize()` every `1_000 ms`, calling `readVisibleTodoDashboardProjects` (`src/todo-dashboard-registry.mjs:197-199`). For every entry in `~/.lattice/dashboard/projects.json` whose `last_seen_at` is older than `TODO_DASHBOARD_STALE_MS`, it invokes `projectHasActiveRun(entry)` -> `readCachedStore(entry.repo_root)` -> `readFile(<repo>/.lattice/todo/manifest.json)` every 1 second forever, even after the repo was confirmed inactive. When Developer Cloud evicts an idle repo to an on-demand stub, `lattice-dashboard` triggers full re-hydration within 1 second.
2. **Startup/upgrade `receipts.json` writes resetting disk `mtime`:** `readTodoStore` (`src/todo-store-read.mjs:214`) unconditionally calls `acceptedKeys.persist(repoRoot)` even when invoked by the read-only dashboard daemon (`createTodoStoreCache`), writing `.lattice/generated/store-verified/receipts.json` into monitored repos on startup/upgrade and resetting their idle `mtime`.

## 2. Target Contract & Data-Flow

| Layer | Port / Contract | Files |
|---|---|---|
| **Store** (`d2`, Ludmilla) | Add optional `persistReceipts = true` to `readTodoStore`, `readTodoStoreStable`, and `createTodoStoreCache({ readStable, persistReceipts = true })`. When `persistReceipts === false`, reads may still attach/consult existing `receipts.json` if present, but MUST NEVER call `acceptedKeys.persist(repoRoot)` (zero writes to repo disk, zero `mtime` resets). | `src/todo-store-read.mjs`, `src/todo-store-cache.mjs` |
| **Display & Distribution** (`d3`, Tove) | 1. Add `pruneStaleTodoDashboardProject({ projectId, expectedLastSeenAt, env })` in `src/todo-dashboard-registry.mjs` (lock-protected; removes the entry ONLY when its stored `last_seen_at === expectedLastSeenAt`, so concurrent `registerTodoDashboardActivity` in that repo is never clobbered; returns `{ removed: boolean }`).<br>2. In `bin/lattice-dashboard.mjs`:<br>- Create the store cache with `createTodoStoreCache({ persistReceipts: false })`.<br>- Maintain an in-memory map `checkedStaleInactive` keyed by `project_id -> "${repo_root}\0${last_seen_at}"` (cleaning entries no longer in `projects.json`).<br>- When `readVisibleTodoDashboardProjects` invokes `projectHasActiveRun(entry)` for a stale entry (`now - Date.parse(entry.last_seen_at) > TODO_DASHBOARD_STALE_MS`):<br>  - If `checkedStaleInactive.get(entry.project_id) === "${entry.repo_root}\0${entry.last_seen_at}"`, return `false` immediately with zero disk I/O.<br>  - Otherwise read the store once: if active (`active_set.length > 0 || members.some(todoDashboardMemberNeedsVisibility)`), keep visible and do NOT prune; if cleanly confirmed inactive, record in `checkedStaleInactive` AND call `pruneStaleTodoDashboardProject({ projectId: entry.project_id, expectedLastSeenAt: entry.last_seen_at, env })` so future restarts/upgrades never touch the dormant repo again; if reading threw an error (e.g., offline stub / I/O error), record in `checkedStaleInactive` to stop 1-second retries without falsely pruning.<br>- Whenever any `lattice` command runs in that repo later, `registerTodoDashboardActivity` re-registers it with a fresh `last_seen_at` automatically. | `src/todo-dashboard-registry.mjs`, `bin/lattice-dashboard.mjs` |

```text
[bin/lattice-dashboard.mjs synchronize() every 1 s]
   └─► readVisibleTodoDashboardProjects({ env, projectHasActiveRun })
          ├─► fresh (now - last_seen_at <= TODO_DASHBOARD_STALE_MS) -> visible (no probe needed)
          └─► stale (now - last_seen_at > TODO_DASHBOARD_STALE_MS)
                 ├─► memo hit (same repo_root + last_seen_at) -> return false (0 disk I/O)
                 └─► first check -> readCachedStore(repo_root, persistReceipts: false) [0 disk writes]
                        ├─► active run / needs visibility -> visible (keep in projects.json)
                        ├─► cleanly inactive -> memoize + pruneStaleTodoDashboardProject(expectedLastSeenAt)
                        └─► read error -> memoize (stop 1s loop; do not prune)
```

## 3. Verification

- **Store (`d2`):** `readTodoStoreStable({ repoRoot, persistReceipts: false })` and `createTodoStoreCache({ persistReceipts: false }).read(repoRoot)` return valid store data and create/modify zero `.lattice/generated/store-verified/receipts.json` files (while default `persistReceipts: true` still writes receipts).
- **Display & Distribution (`d3`):**
  - `pruneStaleTodoDashboardProject` removes an entry when `last_seen_at` matches, and leaves it untouched when `last_seen_at` was concurrently refreshed by `registerTodoDashboardActivity`.
  - Repeated `synchronize()` ticks read a stale-inactive repo at most once, prune it from `projects.json`, keep a stale-active repo visible, and never loop-read a stale repo whose read failed.
