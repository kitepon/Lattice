# Data flow: host connection — chart list, change tokens, chart identity, addressing, code charts (a101, 2026-11-14)

Status: contract. Rows K1-K8 are BellTeam's requirements (Flora, 2026-11-14, BellTeam
`docs/architecture/modules/lattice/README.md`, "BellTeam <-> Lattice connection (target, task a102)"), accepted or
reshaped here by Snow White (coordinator). Code starts after Flora agrees to this file.
Tasks: BellTeam chart `bellteam-dev-added/a101` (this contract, release), `a100` (trees, 0.100.0), `a102` (Flora switches
BellTeam over and removes the direct references).
Owner's words (Quo 2026-11-14): "プロダクト間の繋ぎはしっかりと図で定義しよう。全部そうだね。直接参照は便利だけど、
片方のプロダクトが修正された時にサイレントに破壊されるから危険。プロダクト間で契約されてる口でやり取りしてるなら心配はない。"
"機能図、データフロー図だ。"
Canonical ownership in [function-map](function-map.md#host-connection-a101).

## Problem this removes

BellTeam's module reaches into Lattice where no Lattice contract covers it, so a Lattice change can break BellTeam
silently:

| Direct reference today | Replaced by |
|---|---|
| Lists charts by `readdir(<root>)` + `<id>/.lattice` checks | K1 `lattice charts list` |
| Per-chart `todo display source` (one process per chart); an import of Lattice's `src/todo-store.mjs` reported by Trony | K1/K2, one process for all charts |
| Chart name and creator in `.bellteam-chart.json` inside the chart dir | K4, identity owned by Lattice |
| `mkdir <root>/<id>`, `git init`, prune of a failed new dir | K5, Lattice creates the chart |
| Building `<root>/<id>` and running Lattice with that cwd | K8, addressing by project id |
| `git fetch/merge` and `sensor` inside the code chart dir (`code-chart.mjs`) | K7, `lattice chart repo` |
| Owner-lane filing record `.bellteam-owner-decisions.json` in the charts root | Not Lattice: BellTeam moves it to its own state dir (a102) |

## Boundary

- Lattice owns everything under `LATTICE_CHARTS_ROOT`: chart directories, their git repositories, Stores and chart
  identity. BellTeam keeps nothing there.
- BellTeam (caller) passes `LATTICE_CHARTS_ROOT` and `LATTICE_PROJECT_ID` (K8) and reads only the JSON below.
  Notification is pull: BellTeam polls tokens (K2); Lattice runs no watcher for the host.
- A chart is `<LATTICE_CHARTS_ROOT>/<project_id>` holding a Store manifest. A directory without one is not a chart.
- Everything is additive. The seat surface (`plan`, `todo`, `status`, `session-context`, `help`, `--version`) and
  `todo blockers`, `todo unblock`, `todo notice list|ack` are unchanged (K5, K6).

## Function diagram

| Function | Owner | Input | Output |
|---|---|---|---|
| K8 `resolveChartRoot(env, cwd)` | Plan CLI (Alice) | `LATTICE_CHARTS_ROOT` + `LATTICE_PROJECT_ID` (both set: repoRoot = root/id; otherwise cwd as today) | repoRoot for every command |
| K5 chart creation on the first Store-creating command | Plan CLI (Alice) + Store (Ludmila) | K8 repoRoot that does not exist yet | `mkdir` + `git init` + Store; if the command fails, the dir it created is removed |
| K4 creator on Store creation | Store (Ludmila) | `initializeAuthoredTodoStore({..., chartCreator})`; the CLI passes `LATTICE_SEAT_ID` (Store reads no env) | `.lattice/chart.json` `created_by` (only while null), `created_at` (only when the file is first created) |
| K4 `readTodoChartMeta({repoRoot})` / `writeTodoChartMeta({repoRoot, patch})` | Store (Ludmila) | `.lattice/chart.json` `lattice.chart_meta.v1` | `{name, created_by, created_at, repo, no_code_lanes}` (null when unknown; `no_code_lanes` `[]` when unset); write → `{meta, unchanged}` |
| K4 `lattice chart set [--name <text>] [--created-by <id>] [--no-code-lane <lane>[,<lane>...]] [--json]` (at least one; g3: `--no-code-lane` replaces the chart's `no_code_lanes`, `''` clears it, a non-identifier refuses `CHART_NAME_INVALID/chart_no_code_lane_invalid`) | Plan CLI (Alice); the list is stored by Store (`writeTodoChartMeta`) | K8 chart, `LATTICE_SEAT_ID` | `lattice.chart_set_result.v1` (adds `no_code_lanes`) |
| K1 `lattice charts list [--json]` | Plan CLI (Alice) over Store `readTodoStoreDisplaySource` + `readTodoChartMeta` | `LATTICE_CHARTS_ROOT` | `lattice.charts_list_result.v1` |
| K2 `lattice charts source [--project <id>]... [--json]` | Plan CLI (Alice) over Store `readTodoStoreDisplaySource` | `LATTICE_CHARTS_ROOT`, chosen ids | `lattice.charts_source_result.v1` |
| K3 `projectTodoTrees(store)` in `todo display read` and [status](dfd-display-trees.md) | Plan/lifecycle (Alice) | one Store view | `trees` (a100, 0.100.0) |
| K7 `lattice chart repo bind|sync` | Plan CLI (Alice) over git and the bundled sensor | K8 chart | `lattice.chart_repo_result.v1` |
| Caller: list, header ring, cards, change detection, naming, code chart refresh | BellTeam module (Flora) | the JSON above | its screen and MCP results |

## Data flow

| Row / step | Input / read | Output / decision | Failure / recovery |
|---|---|---|---|
| K1 `lattice charts list --json` (one process, any cwd) | every direct child of the root that holds a Store manifest: display source + chart identity | `{schema: lattice.charts_list_result.v1, charts_root, charts: [{project_id, name, created_by, created_at, source}], findings}`; `charts` sorted by project_id; `source` = the chart's `todo display source` result digest (string), changes when its display source or identity changes | Never refuses for one chart: an unreadable chart is listed with `source: null` and a finding `{project_id, reason}`. Root unset: exit 0, `charts: []`, finding `charts_root_unset`; missing root: `charts: []` |
| K2 `lattice charts source --project <id> [--project <id>]... --json` (one process; no `--project` = all charts) | the chosen charts' display source + identity | `{schema: lattice.charts_source_result.v1, charts: {"<project_id>": "<source>" or null}}` | A chosen id with no chart: `null` (gone) |
| K3 `todo display read --json` with K8 env | as today | as today + `trees` | as today |
| K4 naming: `lattice chart set [--name <text>] [--created-by <id>]` (K8 env, `LATTICE_SEAT_ID=<bot id>`) | name rule: 1-40 characters, trimmed, no control characters (BellTeam's `validLatticeName`); same rule for `--created-by` | atomic write of `.lattice/chart.json`; without `--name` the patch has no `name` key, so the name stays as is (null stays null, none is invented); result `{project_id, name, created_by, created_at, unchanged}` (`name` may be null) | Invalid name: `CHART_NAME_INVALID` with field and next_action. Neither flag: `CHART_NAME_INVALID` (`chart_set_flag_missing`) with field and next_action. No chart yet: K5 creates it (identity may precede the first plan) |
| K4 creator | the run that creates the Store | `created_by` = its `LATTICE_SEAT_ID` (null when unset), `created_at` = now | Never overwritten afterwards |
| K4 Store: `readTodoChartMeta` | `.lattice/chart.json`; no lock, no Store needed, no write | `{name, created_by, created_at, repo, no_code_lanes}`; missing file = all null and `[]`; a file without the key is valid | Symlink, non-file, over 64 KiB, bad JSON or shape: `STORE_INCONSISTENT/chart_meta_invalid {ref}`; a higher `lattice.chart_meta.vN`: `UNSUPPORTED_SCHEMA/newer_lattice_value` (registered as `chart_meta` in `NEWEST_KNOWN_TODO_SCHEMA`). The CLI turns either into a per-chart finding |
| K4 Store: `writeTodoChartMeta` | `patch` keys `name`, `created_by`, `repo`, `no_code_lanes` (absent = keep; `repo` replaces the object, null unbinds; `no_code_lanes` replaces the list, sorted and de-duplicated, `[]` removes the key so an unset chart's file keeps the old shape; lane ids are `isTodoIdentifier`); creates `.lattice/` (0700) when missing | Under `.lattice/.chart.write.lock` (store-lock: identified owner, proven-dead recovery; protects the creator from two writers that both read it unrecorded): reread, `created_by` only while null, `created_at` = now only when the file is new, atomic write; `unchanged: true` and no write when equal | An unknown patch key or invalid value: TypeError. A malformed or newer file: the read refusals above, nothing written. Busy lock past the wait: `STORE_WRITE_CONFLICT/store_locked`. `.lattice` a symlink or non-dir: `STORE_INCONSISTENT/unsafe_lattice_root` |
| K4/K5 Store: creator on creation | `initializeAuthoredTodoStore` succeeded (the Store is published) | `writeTodoChartMeta({created_by: chartCreator ?? null})` after activation, so the initializer's rollback never meets chart.json. A dir already holding `.lattice/chart.json` (a `chart set` before the first plan) or a fresh `git init` dir is still an uninitialized Store | A chart.json fault does not fail the published creation; readers report it. Shortcut: only authored creation stamps (migration/import Stores get the creator from `chart set --created-by`); upgrade if a host creates charts by import |
| K4 migration (a102, once per chart) | old `.bellteam-chart.json` | `chart set [--name <old name>] --created-by <old createdBy>`: `--name` only when the sidecar has a name (a nameless chart keeps its null name); `--created-by` applies only while `created_by` is null (`unchanged: true` otherwise); then BellTeam deletes the sidecar | Re-running is harmless (`unchanged: true`) |
| K5 creation | K8 repoRoot missing | the first Store-creating command (`plan create`, `chart set`, and `plan backchain --draft|--input` of a new-plan draft with a `final` goal task, [plan draft](dfd-plan-draft.md)) makes the dir (mode 0700) and `git init`; read commands on a missing chart do not create it | On failure the command removes only a dir it created in this run; a path that is a symlink or not a dir is refused `CHART_PATH_INVALID` (named protection: writes outside the root) and nothing is written |
| K7 `lattice chart repo bind --url <url> --branch <branch>` | K8 chart | records the binding in `.lattice/chart.json` (`repo: {url, branch, accepted_tip}`) | Invalid url/branch: refused with next_action |
| K7 `lattice chart repo sync --json` | binding, chart work tree | depth-1 fetch only while the chart has no HEAD, later fetches without `--depth`; fast-forward only from `accepted_tip`, never reset or force (the one forced checkout finishes our own cut-off one, [across a power cut](#k7-sync-survives-a-power-cut-chart-repo-sync-power-loss-2026-12-30)); then `sensor sync` (or `init` the first time); `{schema: lattice.chart_repo_result.v1, project_id, status: current/synced/dirty/diverged/failed, tip, accepted_tip, sensor}` | `dirty` (a real tracked edit) / `diverged`: nothing moved, status says which; the one exit from `dirty` is the interrupted own checkout (see the sync row of the binding table); `failed`: the step and its message; the next sync retries |

## A chart's first commit (own-chart-first-commit, 2027-01-01)

Independence records are bound to a base commit (`base_sha` = `HEAD`). A chart made by `git init` alone had none, so a
declaration was never compiled. An addressed chart (`LATTICE_CHARTS_ROOT` and `LATTICE_PROJECT_ID` set, command root =
`<root>/<id>`) therefore holds one fixed empty commit: empty tree, fixed author, committer, date and message, so its id
(`CHART_FIRST_COMMIT`) is the same on every host. `commit-tree` does not sign and hooks are off; `update-ref` names
the zero old value, so a commit made at the same moment stays. A repository that is not addressed gets no commit.

### Function

```mermaid
flowchart TD
  create["enterAddressedChart: new chart"] --> init["git init"] --> first["ensureChartFirstCommit"]
  judge["todo start / todo independence ..."] --> first
  first --> addressed{"addressed chart?"}
  addressed -- no --> keep["nothing written"]
  addressed -- yes --> born{".git files name a commit?"}
  born -- yes, no git process --> keep
  born -- no --> write["commit-tree + update-ref HEAD from zero"]
  sync["chartRepoSync"] --> read["HEAD = CHART_FIRST_COMMIT is read as unborn"]
```

### Data flow

```mermaid
flowchart LR
  env["LATTICE_CHARTS_ROOT, LATTICE_PROJECT_ID"] --> ensure["ensureChartFirstCommit"]
  git[".git/HEAD, refs, packed-refs"] --> ensure
  ensure -- fixed commit --> git
  git -- base_sha --> record["independence record"]
  git -- "head (the fixed commit = none)" --> sync["chart repo sync: depth 1, stripped-tree read-tree"]
```

Commands that only read (`list`, `show`, `status`, `display read`) never call it.

### State

| State | Event | Next State |
|---|---|---|
| addressed chart, HEAD unborn | `todo start`, `todo independence ...` | first commit |
| (none) | the chart is created | first commit |
| first commit | `chart repo sync` | repository tip (as from unborn: depth 1, never `diverged`) |
| any other commit | any | unchanged |
| not addressed, HEAD unborn | any | unborn (`declared_unobserved`) |

## K7 sync survives a power cut (chart-repo-sync-power-loss, 2026-12-30)

Cause: git's default `core.fsync` leaves out loose objects, checked-out files are never fsynced, and `runGit` set
neither, so a power cut left 0-byte objects and files under a durable HEAD. `git status`, the first step, then failed
on every later sync.

**Write order.** Each step is durable before the next one starts.

| # | Step | How it is made durable | State after a cut here |
|---|---|---|---|
| 1 | fetch | every sync git call runs with `-c core.fsync=all -c core.fsyncMethod=fsync`; then `.git/shallow` (no git component covers it) is fsynced | objects complete or absent; leftovers are `tmp_*` and locks |
| 2 | marker `refs/lattice/checkout` = tip (only when HEAD ≠ tip) | `update-ref` under the same config | M present, checkout not started |
| 3 | stripped-tree `read-tree` + `update-ref`/`symbolic-ref` to `<branch>` `<tip>` | index and refs by the same config | M present; files of `accepted_tip..M` may be old, new, partial, empty or missing |
| 4 | fsync every file the checkout wrote and its directories (Node) | `fsync` | M present, files complete |
| 5 | save `accepted_tip` = tip | Store `atomicWrite` (already fsyncs) | M = `accepted_tip` |
| 6 | delete M | `update-ref -d` | clean |

**State x event at the start of a sync** (before today's steps). A = `accepted_tip`, M = the marker, P = the non-top-level-.lattice paths that
differ between A and M (all non-top-level-.lattice paths of M when A is null).

| State | Next sync | Next state |
|---|---|---|
| a lock of ours (`index`, `HEAD`, `refs/heads/<branch>`, `refs/lattice/checkout`, `shallow`, `config`, `packed-refs` `.lock`) older than 10 min | remove it (a live sync git call lives far shorter) | continue |
| M and any of those locks, younger | `failed` (step `lock`); nothing read further, removed or checked out (a git child of a killed sync may still be writing) | a sync 10 min later removes the lock |
| no M, a younger lock | `failed` (step `lock`); nothing read further, removed, or written | a sync 10 min later removes the lock |
| no M | today's flow | — |
| no M, but HEAD = A and the index and work tree equal `FETCH_HEAD`, a descendant (a checkout an earlier Lattice left) | set M = `FETCH_HEAD`, then the M rows | M |
| M = A | the checkout had finished: delete M | today's flow |
| M, HEAD not in {unborn, A, M} | someone else moved HEAD: delete M | today's flow (`diverged` / `dirty`) |
| M, every change is ours | remove the files of P (the index stays), stripped-tree `read-tree --reset -u` + `update-ref`/`symbolic-ref` to `<branch>` M, steps 4-6 | clean at M, then today's flow |
| M, a real tracked edit | `dirty`, nothing moved, M kept | ours again once the edit is reverted |
| M, an untracked path where the checkout would write | `failed` (step `checkout`, the path named), nothing moved, M kept | ours again once it is moved away |

Every row is re-enterable: a cut or failure inside recovery leaves M, the index, and files that are old, new or absent,
which the next sync judges again. One sync runs per chart at a time (the host's duty: steps 4-6 hold no git lock).
A = `accepted_tip`, else `refs/remotes/origin/<branch>` (the baseline the sync already uses).

"Every change is ours": (a) no tracked path outside P differs from HEAD in the index or the work tree; (b) each index
entry in P is A's, M's or absent; (c) each work-tree path in P is absent, equal to A's content, or a prefix of M's
content after trailing NUL bytes are dropped (empty included). Content is compared as checkout writes it
(`cat-file --filters` with each side's own `.gitattributes`, `--attr-source`, git 2.41+; older git reads the work
tree's, so a torn `.gitattributes` can answer `dirty` there). A symlink is compared by its target; a submodule entry is
not read.

Protection (nothing outside the work tree or untracked is removed): a path in P whose parent is a symlink or not a
directory counts as absent and is never read or removed (that parent is judged by its own row; one not in P is
untracked). A directory at a path in P counts as absent and is never removed recursively; where M wants a file there,
anything inside it that is not in P is untracked. A path with a `..` or `.git` segment is never ours.

Limits: git older than 2.36 ignores `core.fsync` (behaviour as before). Damage already left by an earlier Lattice
(0-byte objects) has no marker and is not repaired by this; the bellteam chart damaged on 2026-12-30 is repaired by
`bug-store-power-loss-20261230/t02-repair`. A change of file mode alone on a path in P is overwritten. No real power
cut was tested.

## K7 sync never touches `.lattice/` (chart-repo-sync-lattice-guard, 2027-01-02)

**Cause.** `chart repo sync` adds `.lattice/` to `.git/info/exclude` and ran `git checkout -B <branch> <tip>` (and `checkout -f` on power-cut recovery). Git silently overwrites ignored files when the checked-out commit tracks files at the same path. On 2027-01-02 this overwrote live server-hosted `.lattice/todo/manifest.json` on three charts (`kikoeru-redhood`, `livetr`, `nope`) whose repositories tracked legacy `.lattice/` files.

**Why `sparse-checkout` (`!/.lattice/`) was rejected (measured on Git 2.47.3).** When `.lattice/todo/manifest.json` already exists on disk, Git treats the sparse-excluded entry as materialized: the first checkout leaves `.lattice/todo/manifest.json` reported as modified (`M`) in `git status`, the next normal checkout aborts refusing to overwrite it, and `git checkout -f` (power-cut recovery) **deletes** server-hosted `.lattice/todo/manifest.json` from disk.

**Contract and mechanism (data-loss protection).** Server-hosted `.lattice/` (and any case variant at the repository root, matching `/^\.lattice$/iu`) is owned exclusively by Lattice Store and Sensor; `chart repo sync` must never read, write, move, or delete any path under it, even concurrently with Store readers/writers and even when the bound repository adds, edits, or deletes tracked `.lattice/` files (or a `.lattice` file/symlink) across commits:

1. **Stripped root tree (`strippedTree(commit)`).** Inspect root entries of `commit` with `git ls-tree -z <commit>`. When no top-level entry matches `/^\.lattice$/iu`, return `${commit}^{tree}` with zero extra objects. When any top-level entry matches, filter those entries out and write the stripped root tree with `git mktree -z` (under `DURABLE_GIT`). A commit containing only `.lattice/` yields `EMPTY_TREE` (`4b825dc642cb6eb9a060e54bf8d69288fbee4904`). Subdirectory paths such as `sub/.lattice/` and sibling names such as `.lattice-extra` are kept and checked out normally.
2. **Early lock check and index-only cleanup (`stripLatticeFromIndex()`).** Immediately after `sweepStaleLocks(dir, branch)`, `chartRepoSync` checks `lock !== null` and returns `failed` (step `lock`) before touching `.git/index`. It then runs `stripLatticeFromIndex()` unconditionally before the `marker`, `status`, and `head === tip` branches (so upgrading from 0.142.7 when `head === tip` still clears legacy `.lattice/*` entries from `.git/index`): list `.git/index` entries (`git ls-files -z`) whose first segment matches `/^\.lattice$/iu` and, if any exist, remove them from `.git/index` only via `git update-index --force-remove -z --stdin` (never touches the working tree).
3. **Non-clobbering checkout (`checkoutDurably`).** Replace `git checkout -B <branch> <tip>` with:
   - Normal sync (`force: false`): run `git update-index -q --refresh` (best-effort) immediately before `git read-tree -m -u <fromTree> <toTree>` so stat-only shifts (e.g. container `overlayfs` copy-up from `fsyncCheckout` or long fetches) refresh cleanly while real byte modifications remain unrefreshed and fail closed; `fromTree` is `EMPTY_TREE` when `head === null` (unborn or `CHART_FIRST_COMMIT`) and `strippedTree(head)` otherwise, and `toTree` is `strippedTree(tip)`. This preserves untracked-file and local-edit refusal on all non-`.lattice` paths while never touching `.lattice/` (`.lattice` exists in neither tree nor index).
   - Verified power-cut recovery (`force: true`, only after `judgeCheckout` proves `verdict === 'ours'`): `git read-tree --reset -u <toTree>`. Because `.lattice` is absent from `<toTree>` and `.git/index`, recovery never overwrites or deletes `.lattice/`.
   - Then `git update-ref refs/heads/<branch> <tip>` followed by `git symbolic-ref HEAD refs/heads/<branch>` (both under `DURABLE_GIT`), keeping `HEAD` at the exact upstream commit SHA `<tip>` on `<branch>`.
4. **Excluded status, diff, fsync, and recovery paths.**
   - All pathspec-bearing `git` calls (`git status --porcelain --untracked-files=no`, interrupted-checkout `git diff --cached --quiet <interrupted>` / `git diff --quiet`, and `judgeCheckout` `git diff` calls) pass `--no-literal-pathspecs` alongside `-- . :(exclude,icase,top).lattice` so an inherited `GIT_LITERAL_PATHSPECS=1` never disables pathspec magic and the intentional absence of top-level `.lattice` from `.git/index` never causes a false `dirty` result while edits to all other tracked files (including `sub/.lattice/` and `.lattice-extra`) remain `dirty`.
   - `changedEntries(dir, from, to)` filters out entries whose first path segment matches `/^\.lattice$/iu`, so `fsyncCheckout` never opens/fsyncs `.lattice/` paths (preventing `ENOENT` on unmaterialized upstream `.lattice/` files) and `judgeCheckout` never includes any `.lattice/` path in `remove` or flags server-hosted `.lattice/` as `untracked`.

**Power-cut self-exit.** Every step of the power-cut table above remains re-enterable: `CHECKOUT_MARKER` (`refs/lattice/checkout`) pins `<tip>` before `checkoutDurably`, `strippedTree(marker)` is deterministically recomputed from `marker` on recovery, and no failure or cut between `read-tree`, `update-ref`, `symbolic-ref`, `fsyncCheckout`, `saveAccepted`, and marker deletion leaves `.lattice/` touched or sync wedged.

**Consumers.** `HEAD` stays the exact upstream `<tip>` commit SHA (`rev-list`, `merge-base --is-ancestor`, `todo independence`, `sensor`, and BellTeam `diagrams snapshot` — which reads commits from `HEAD` into its own shared checkout — all keep working unchanged). `git ls-files` in the chart directory excludes top-level `.lattice/`, preventing `diagrams compare` from mistaking live server `.lattice/` files for tracked repository files. No Store schema, `lattice.chart_repo_result.v1` field, status code, or CLI flag changes. Two sibling consumers enforce the same invariant:
- **Store (`src/todo-store-git-transaction.mjs`, Ludmilla):** on a repo-bound chart (`meta.repo !== null`), the Git history belongs to the bound product repository, not the host-managed Store; `committedTodoPlanKeys(repoRoot)` returns an empty `Set` (`in_git: false`), and `commitTodoStoreMutation` (`--commit-store`) refuses up front before locks, index, or rollback with `STORE_COMMIT_REPO_BOUND` (`todo_store_commit_refused_on_repo_bound_chart`, failing closed on malformed `chart.json`).
- **CodeGraph observation (`src/todo-independence-authoritative-observation.mjs`, Neve):** `isCleanAtHead` passes `['--no-literal-pathspecs', 'status', '--porcelain', '--untracked-files=all', '--', '.', ':(exclude,icase,top).lattice']` so stripped top-level `.lattice`/`.Lattice` entries never trigger false dirty worktree fallbacks while tracked edits under `sub/.lattice/` remain dirty.

## Shapes

- `trees: [{tree_id, tasks: [{plan_key, task_id}], total, finished}]` (agreed with Flora 2026-11-14): connected
  components, either direction, over all tasks of this chart's active plans via hard_dependencies, joins, same-chart
  cross-plan dependencies (tombstones applied) and `parent_task_id`; a predecessor on another chart never joins; a task
  with no link is a tree of one; retired tasks stay members. `finished` = done or retired. `tree_id` = the smallest
  `plan_key/task_id` in the tree; `trees` sorted by tree_id, `tasks` by (plan_key, task_id).
- `source`: opaque string; compare for equality only. n2: a chart's `source` also moves when a cross-chart 接続 at its border changes (its target's plan changes, a waiter appears or goes; [design](dfd-connect.md#re-judge-on-a-target-change-and-waiters-n1-2026-11-28)), so a host that pulls tokens re-reads the waiting chart the moment its target is done, retired, reopened, renamed or gone. A chart with no cross-chart 接続 keeps the token it had.

## Implementation binding: CLI side (host-cli, Alice)

Store exports agreed with Ludmila 2026-11-14 (host-store): `readTodoChartMeta({repoRoot})` →
`{name, created_by, created_at, repo}` (missing file = all null; a newer `schema` = `UNSUPPORTED_SCHEMA`, a bad file =
`STORE_INCONSISTENT/chart_meta_invalid`); `writeTodoChartMeta({repoRoot, patch})` → `{meta, unchanged}` under its own
`.lattice/.chart.write.lock` (`created_by` only while null, `created_at` when chart.json is first made, `repo` replaced
whole); `initializeAuthoredTodoStore({..., chartCreator})` stamps the creator right after the Store is activated (a malformed chart.json does not fail creation; readers report it).

| Name | Where | Contract |
|---|---|---|
| `enterAddressedChart({env, argv, cwd})` | `src/chart-cli.mjs`, called by `bin/lattice.mjs` before dispatch | K8: both env vars set → `process.chdir(<root>/<id>)`; every command except help, `--version`, `charts` and the other cwd-free groups. Relative `--input` / `--plan-input` / `--review` values are resolved against the caller's cwd first. K5: `plan create --input` and `chart set` on a missing dir `mkdir` (0700) + `git init`; the bin removes that dir when the command exits non-zero (shortcut: an escaped exception skips the removal; every branch returns a typed exit). Refusals (exit 1, `cli_error.v2`): `CHART_PATH_INVALID` (id not a plain name, or a link / non-directory: writes outside the root), `CHART_NOT_FOUND {project_id, path, next_action}` for any other command on a missing chart (protection: running on the caller's cwd is the wrong chart; self-exit: `chart set` or `plan create` creates it) |
| `listCharts(env)` / `chartSources(env, ids)` | `src/chart-cli.mjs` | K1/K2 as above; `source` = sha256 of `[display source, chart meta]`; a meta or display-source failure = `source: null` + finding `{project_id, reason}` (K1); K2 has no findings field, so an unreadable chart is `null` there too |
| `runChartCli({argv, cwd, env, stdout, stderr, created})` | `src/chart-cli.mjs`, `bin/lattice.mjs` `charts`/`chart` branch | K4 `chart set`: `created_by` patch = `--created-by`, else `LATTICE_SEAT_ID` only when K5 created the chart in this run (an existing chart with no creator is not claimed by whoever renames it). `project_id` in results = `LATTICE_PROJECT_ID`, else the repo directory name. K7 `chart repo bind` result: `{schema: lattice.chart_repo_result.v1, project_id, status: 'bound', repo, unchanged}`; invalid url/branch = `CHART_REPO_INVALID {field, rule, next_action}`; a new url or branch resets `accepted_tip` to null. K7 `sync`: adds `.lattice/` to `.git/info/exclude`; first the lock sweep and the checkout marker ([across a power cut](#k7-sync-survives-a-power-cut-chart-repo-sync-power-loss-2026-12-30)); `dirty` (tracked edits) before any fetch, except the interrupted own checkout: HEAD = `accepted_tip`, `FETCH_HEAD` (recorded by the sync that was interrupted) descends from HEAD, and the index and the work tree both equal `FETCH_HEAD`'s tree, so the "edits" are that tip itself; the sync then sets the marker to `FETCH_HEAD`, finishes it like any cut-off checkout and continues (any other tracked change stays `dirty`, nothing moved); unsets promisor config; baseline = `accepted_tip`, else (charts moved before 0.101.0) `refs/remotes/origin/<branch>`; `git fetch --no-tags <url> <branch>`, with `--depth=1` only while HEAD is unborn (the [chart's first commit](#a-charts-first-commit-own-chart-first-commit-2027-01-01) counts as unborn here and in the marker table) so the previous tip stays an ancestor of the new one (origin is never touched); HEAD unborn or equal to the baseline → stripped-tree `read-tree` + `update-ref`/`symbolic-ref` excluding top-level `.lattice` ([never touches .lattice/](#k7-sync-never-touches-lattice-chart-repo-sync-lattice-guard-2027-01-02)), any other HEAD ≠ tip → `diverged`; new tip saved as `accepted_tip`; then `sensor sync` (`init` when it answers `LATTICE_SENSOR_NOT_INITIALIZED`) on every sync. Result adds `failure: {step, message} | null`; no binding = `failed` with step `bind` |
| `runPlanCreate` | `src/project-cli.mjs` | passes `chartCreator: LATTICE_SEAT_ID || null` to `initializeAuthoredTodoStore` (Store does not read env) |

## Speed

K1 and K2 run in one process for all asked charts. They read only the manifest-level display source and `.lattice/chart.json`, never full Stores (n2: plus, for a chart with a plan-scoped chain, the Store's cheap `readTodoOutgoingConnections`: manifest and plan-scoped chain, no replay).

**Cost bound (BellTeam report 2026-12-19, 216 charts, bellteam Store 6.3 GB).** A call about one chart costs that chart plus the charts linked to it, never every chart of the root:

| Call | Reads | Never |
|---|---|---|
| K2 `charts source --project <id>...` | the asked charts; the charts that link to them, named by the wait-graph index (`.lattice-wait-graph.json`, kept current by every write's slice swap) and checked with their cheap token | observing every chart for incoming links; a whole-root wait-graph refresh |
| K3 `todo display read --json --open` | this chart; its outgoing targets (`external_tasks`); the waiting charts the index names for `waiters` | reading every chart's outgoing connections |
| `wait_alerts` on K2 | the index as it stands (stale slices of the charts read in this call are rebuilt) | a whole-root refresh |
| K1 `charts list`, `todo waits --all-charts` | every chart once (whole-root refresh of the index) | — |

Measured before the bound (0.134.0, copy of production, `work` evidence in the coordinator seat): K2 for one 4.7 KB chart 3.0 s, opening files in all 216 charts (13,239 opens, 3,297 under `bellteam`); K3 for the same chart 4.1 s, opening files in 215 charts. A chart the index does not know yet (created by an older CLI) is read once and enters the index; an index that cannot be read falls back to the whole-root refresh for that call only.

## Host Pull Port for Wait-Graph Alerts (`lattice.wait_graph.v1`)

`lattice charts list --json` and `lattice charts source --json` also surface top-level `wait_alerts` from the unified `$LATTICE_CHARTS_ROOT/.lattice-wait-graph.json` index (checked against cheap per-chart `observeDisplaySource` tokens with stale-only slice rebuild outside the leaf lock; see [dfd-wait-graph.md](dfd-wait-graph.md)):

- `wait_alerts: { deadlocks: [{ id, charts_involved, cycle }], broken_waits: [{ id, task_ref, kind }] }`
- Stable `id` (`sha256` of sorted canonical node refs) lets the host (BellTeam) notify lanes or coordinators once per deadlock even when zero tasks are startable, and clear the alert once resolved.
- External alerts never alter any chart's `display source` token or Store digests.

## Release

Trees (K3) in 0.100.0. K1, K2, K4, K5, K7, K8 in 0.101.0. Wait-graph `wait_alerts` pull port in 0.128.0.

## Small reads: cost follows the question

A command about one plan loads that plan and the plans it names. A chart's display source is read once per command: it makes both the change token and the wait graph's freshness token.

### Function

```mermaid
flowchart LR
  Show["todoDetail"] --> Plan["readStoreForPlan"]
  Notes["listNotes"] --> Plan
  Show --> Waiters["listTodoConnectionWaiters (that plan only)"]
  Source["chartSources / listCharts"] --> Alerts["hostWaitAlerts (takes the tokens)"]
  Alerts --> Refresh["refreshWaitGraph"]
```

### Data flow

```mermaid
flowchart LR
  Key["plan key"] --> Own["Store readTodoStoreReadOnly(planKeys)"]
  Own -- "plan keys named by that plan" --> Named["Store readTodoStoreReadOnly(planKeys)"]
  Own -- "the Store refuses (crash-left state)" --> Full["Store readTodoStore (recovers)"]
  Named --> Answer["same answer as a read of the whole chart"]
  Display["display source of each chart, read once"] --> Change["change token"]
  Display -- "Store chartWaitTokenOf" --> Fresh{"wait graph slice current?"}
  Fresh -- no --> Rebuild["read the token again, then the Store, and rebuild the slice"]
```

### State

Stateless: these reads keep nothing between calls.
