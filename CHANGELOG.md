# Changelog

## 0.143.0 — 2027-01-02

`lattice todo independence witness list [--json]` reads the declared paths, recorded delete anchors and recorded diagrams of every plan with an open task in one read-only call, finished tasks included ([dfd-witness-declare.md](docs/architecture/dfd-witness-declare.md), [dfd-store-witness-done.md](docs/architecture/dfd-store-witness-done.md)). Existing witness set schemas and compilation verdicts do not change; older seats ignore `.lattice/todo/witness-done/`.

- **`lattice todo independence witness list [--json]`:** lock-free read returning `lattice.todo_witness_list_result.v1` (`plans[]`, `unreadable[]`, `result_digest`) over every plan with at least one task neither `done` nor `retired`, skipping retired tasks. Each task row carries `declaration` (`{owns, reads, writes}` as paths, or `null` when undeclared), `deletes` (`[{path, symbol}]` from recorded `structure/<plan>.json` `effect: "delete"` anchors, or `null` when absent/unreadable), and `diagrams` (recorded `function`/`data_flow`/`state` references per source task, finished tasks included, or `null`). Damaged or newer `witness/` or `witness-done/` files isolate only that plan under `unreadable[]`.
- **Keep finished tasks' witness rows:** `writeTodoWitnessSetUnderOperation` now preserves path-only rows of `done` tasks that leave a witness set into `.lattice/todo/witness-done/<plan_key>.json` (`lattice.todo_witness_done.v1`, registered in `NEWEST_KNOWN_TODO_SCHEMA` and `NEWER_SCHEMA_FAMILY`) before publishing the new witness set, exposed via `readTodoWitnessDone`. `witness scaffold --input` now routes through `writeTodoWitnessSet` instead of writing the witness file directly. Kept rows never enter independence compilation or verdicts; rows dropped before `0.143.0` are not recovered.

## 0.142.9 — 2027-01-02

`diagrams compare` recognizes inert `net` and `tls` imports across default, namespace, and `require` bindings, and follows PEP 328 package boundaries for non-relative Python imports. No Store schema, command or result key change.

- **Fix, inert `net`/`tls` imports:** `sensor/src/graph/file-facts.ts` stays rule-free and extracts `ImportFact.names` when the file has no parse error (`!tree.rootNode.hasError`) for named ESM imports/re-exports, destructured 1-argument `require(...)` with strict `property_identifier` keys, direct non-computed member access on 1-argument `require(...)`, and single non-exported whole-module bindings (`import m`, `import * as m`, `const|let|var m = require(...)`, or combined `import m, { ... }`) whose every other reference (`identifier`, `shorthand_property_identifier`, `shorthand_property_identifier_pattern`) is solely a read-only non-computed `member_expression`. `src/diagram-compare.mjs` generalizes `INERT_NAMES` to `net` (`isIP`, `isIPv4`, `isIPv6`) and `tls` (`rootCertificates`, `getCACertificates`), eliminating false `boundary_not_drawn` findings while keeping escapes, parse errors, unused bindings, dynamic `import()`, and non-inert members fail-closed ([dfd-diagrams-compare.md](docs/architecture/dfd-diagrams-compare.md#boundaries)).
- **Fix, Python package boundaries:** `pythonTargets` skips contiguous enclosing directories containing a tracked `__init__.py` (stopping at `.`) before resolving non-relative (`dots === 0`) imports nearest-first up to the repository root, preventing standard-library imports (such as `from collections import Counter`) inside regular packages from falsely matching sibling modules as `connection_not_drawn` while preserving package-qualified imports, relative (`dots > 0`) imports, standalone script siblings, PEP 420 namespace packages, and `src/` layouts; files whose every ancestor through `.` contains `__init__.py` record `absence_uncertain` ([dfd-diagrams-compare.md](docs/architecture/dfd-diagrams-compare.md#uses)).

## 0.142.8 — 2027-01-02

`chart repo sync` never overwrites, reads, or deletes server-hosted `.lattice/` (or case variants at the repository root), even when the bound repository tracks legacy `.lattice/` files. No Store schema, `lattice.chart_repo_result.v1` field, or CLI flag change.

- **Fix, K7 `chart repo sync`:** previously `chart repo sync` added `.lattice/` to `.git/info/exclude` and ran `git checkout -B <branch> <tip>` (and `checkout -f` in power-cut recovery), which silently overwrote ignored server-hosted `.lattice/todo/manifest.json` and `.lattice/chart.json` when the checked-out commit tracked legacy `.lattice/` paths. Sync now strips top-level `/^\.lattice$/iu` entries from root trees (`ls-tree -z` + `mktree -z` under `DURABLE_GIT`, returning `EMPTY_TREE` when empty and creating zero extra objects when absent), checks for live locks immediately after `sweepStaleLocks` and runs index-only `stripLatticeFromIndex()` unconditionally (including on upgrade when `head === tip`), runs `update-index -q --refresh` before `read-tree -m -u` (or `read-tree --reset -u` on verified power-cut recovery) followed by `update-ref` + `symbolic-ref` keeping `HEAD` at the exact upstream commit, passes `--no-literal-pathspecs` with `-- . :(exclude,icase,top).lattice` on `status`/`diff` calls, and filters top-level `.lattice` out of `changedEntries` ([dfd-charts-read.md](docs/architecture/dfd-charts-read.md#k7-sync-never-touches-lattice-chart-repo-sync-lattice-guard-2027-01-02)). `sub/.lattice/` and `.lattice-extra` remain tracked normally.
- **Fix, repo-bound Store commits and `in_git`:** on a repo-bound chart (`meta.repo !== null`), Git history belongs to the bound product repository rather than the host-managed Store. `committedTodoPlanKeys` returns an empty set (`in_git: false` in `todo archive list` / `remove`), and `commitTodoStoreMutation` (`--commit-store`) refuses up front before locks, index, or rollback with `STORE_COMMIT_REPO_BOUND` (failing closed on malformed `chart.json`) ([dfd-store-offload.md](docs/architecture/dfd-store-offload.md#compatibility)).
- **Fix, `isCleanAtHead` parity:** `src/todo-independence-authoritative-observation.mjs` passes `--no-literal-pathspecs` and `-- . :(exclude,icase,top).lattice` so stripped case-variant `.Lattice/` entries never trigger false dirty worktree fallbacks while tracked edits under `sub/.lattice/` remain dirty.

## 0.142.7 — 2027-01-02

`diagrams compare` resolves Python imports in `src/` layouts and recognizes C++ and other languages that load state machines. No Store schema, command or result key change.

- **Fix, Python imports:** `pythonTargets` resolved non-relative Python imports only beside the importing file and at the repository root, falsely refusing valid drawn calls in `src/` layouts (such as `from pkg.b.m import f` in `src/pkg/a/m.py`) as `connection_not_in_code` and missing undrawn imports under `src/`. It now searches every parent directory above the file, nearest first up to the repository root, while keeping relative imports strictly relative ([dfd-diagrams-compare.md](docs/architecture/dfd-diagrams-compare.md#uses)).
- **Fix, `machine_not_loaded`:** C, C++, Objective-C, Java, Kotlin, Go, Rust, Ruby, PHP, Dart, Scala, Lua and PowerShell (`.ps1`) were not recognized as program files that load `.machine.json` files. The twelve languages now count when a tracked non-test file of the machine's module names `"<name>.machine.json"` (with single quotes, backticks and `/` or `\` separators allowed, per-language comment-only lines skipped, and `Load("<name>")` kept for C# and Swift); `.ps1` follows the Python and shell rule including `computed_import` for runtime-built names ([dfd-diagrams-compare.md](docs/architecture/dfd-diagrams-compare.md#loading-a-machine)).

## 0.142.6 — 2027-01-02

Overlap between tasks is judged on every chart, and `diagrams compare` finds state machine files that no code loads. No Store schema, command or result key change.

- **Fix, charts without a commit:** a chart made by Lattice had no git commit, so a declaration was never compiled, `todo start` answered `declared_unobserved` and `todo independence` failed with `INDEPENDENCE_BASE_UNRESOLVED`. A chart addressed by `LATTICE_CHARTS_ROOT` and `LATTICE_PROJECT_ID` now holds one fixed empty first commit. A new chart gets it when it is made, an existing one at its next `todo start` or `todo independence` command. Commands that only read do not write it, `chart repo sync` treats it like no commit, and a repository that is not such a chart gets none ([dfd-charts-read.md](docs/architecture/dfd-charts-read.md#a-charts-first-commit-own-chart-first-commit-2027-01-01)).
- **What that changes:** on a plan in mode `enforced`, such a chart now refuses a start that overlaps with an active task. Until now it let every declared task start, because nothing was judged.
- **Fix, `diagrams compare`:** `machine_not_loaded` counted every file that contains the name of the machine, also a `module.json`, a packing list or a comment, so it could not appear where every machine is listed. Only program code that loads the file counts now. Where a path is put together at run time, the machine is listed under `unjudged` ([dfd-diagrams-compare.md](docs/architecture/dfd-diagrams-compare.md#loading-a-machine)).
- **Measured** on BellTeam with 200 machines: 0 findings on the unchanged code, exactly one after one load was removed, and all 200 after every load was removed. The time did not change measurably.

## 0.142.5 — 2027-01-02

An audit notice about tasks that declare the same result is sent once ([dfd-finding-handoff.md](docs/architecture/dfd-finding-handoff.md#one-audit-notice-per-task-and-finding)). No Store schema, command or result key change.

- **Fix:** the `notice_id` of a `duplicate_result` notice contained the unfinished related tasks. Each time one of them was done, every other lane got the notice again and its ack no longer counted. The id now stays the same while the finding stands. A task that shares results with two groups gets one notice that names both.
- **Text:** the notice and the plan draft advice no longer call the work duplicate. They say that the declared result and acceptance are identical, that nothing is to be done if each task covers a different part, and that one is to be retired only if they are the same work.
- **After the update:** `duplicate_result` notices that are open now appear once more, because their id changes. The ids and acks of all other notices stay as they are.

## 0.142.4 — 2027-01-02

Small commands and the diagram comparison cost what their answer needs ([dfd-charts-read.md](docs/architecture/dfd-charts-read.md#small-reads-cost-follows-the-question)), and a read that meets a write is no longer refused. No Store schema, command or result key change. Apart from that fix, the answers are the same as those of 0.142.3.

- **`todo show`, `todo note list`:** load the plan you ask about and the plans it names, not every plan of the chart.
- **`charts source`, `charts list`:** read each chart once. The change token and the check for `wait_alerts` now come from the same read.
- **`diagrams compare`:** one `git grep` for all machine files, not one per file.
- **Fix:** `todo display read` and the other reads that never write could answer `unverified` with `manifest_journal_head_mismatch` while another process was writing. The event was already saved in the journal; only the manifest was still to follow. They now read the saved event and answer `verified`. A manifest head the journal does not hold is still reported ([dfd-store-display-read.md](docs/architecture/dfd-store-display-read.md#a-read-that-meets-a-write)).
- **Windows:** the machine identity in a lock record is read with `reg.exe`, not PowerShell. The value is the same. A command that takes a lock starts PowerShell once less, which matters where a security product holds each PowerShell start for seconds ([dfd-runtime-hold-resume.md](docs/architecture/dfd-runtime-hold-resume.md)).
- **Measured** on a rebuilt copy of 13 BellTeam charts, medians: `todo show` 395 -> 218 ms and 220 -> 117 MB, `todo note list` 276 -> 178 ms and 173 -> 111 MB, `charts list` 341 -> 243 ms, `charts source` of one chart 361 -> 288 ms. `diagrams compare` on BellTeam with 193 machine files: 21.6 -> 11.6 s.

## 0.142.3 — 2027-01-02

Reading a large chart costs less time and memory ([dfd-store-read-perf.md](docs/architecture/dfd-store-read-perf.md), [dfd-connect.md](docs/architecture/dfd-connect.md)). No Store schema, command or result key change.

- **`todo display read`:** the connections between plans are computed once per read, not once per plan. Another chart is read only for the plans this chart waits on. The archive index is no longer parsed for targets in archived plans. An outdated display checkpoint is replaced without reading it back.
- **Every read:** a plan that was revised many times no longer has all its old versions opened again. The inherited coordination mode is kept in the derived `.lattice/generated/store-inherited-coordination/`, which can be deleted at any time.
- **Measured** on a rebuilt copy of BellTeam's chart (125 open plans), a write before each read: `todo display read --open` 740-940 -> 530-810 ms and 294 -> 262 MB. The output is the same as that of 0.142.2.
- **One difference:** when the archive index cannot be read, lists of open waits leave out a target whose plan is archived. They named it as unreadable before.

## 0.142.2 — 2027-01-01

`lattice diagrams compare` no longer asks for a wire where an import can open nothing ([dfd-diagrams-compare.md](docs/architecture/dfd-diagrams-compare.md)). No Store schema, finding code or key change.

- **Fix:** `boundary_not_drawn` counted every import of a connection library, whatever was imported. A list import or re-export from `net` of only `isIP`, `isIPv4` or `isIPv6`, and any import of `@modelcontextprotocol/sdk/types` or `sdk/validation`, no longer count. On BellTeam six false findings are gone and no other finding changed.
- **What still counts:** every other import of a listed library, also in a file that has one of the imports above.

## 0.142.1 — 2027-01-01

`lattice diagrams compare` names the right diagram when the called end of a connection does not exist ([dfd-diagrams-compare.md](docs/architecture/dfd-diagrams-compare.md)). No Store schema, finding code or key change.

- **Fix:** for a `callee` that is empty, missing or in a test file, `write` told the reader to edit the diagram of the called module. The connection is drawn in the diagram of its source, so `write` now names that one. The texts for a `caller` and for the `entry` of a port were right and stay as they are.

## 0.142.0 — 2027-01-01

Lattice can tell where drawn diagrams and the code differ, and `todo start` can show the diagrams of the code a task touches ([dfd-diagrams-compare.md](docs/architecture/dfd-diagrams-compare.md)). It reports only: nothing refuses a start, an edit or a done. No Store schema change; without the new host setting `todo start` answers as before.

- **`lattice diagrams compare --model <file> --path <checkout>`** compares a model of the drawn connections (`diagrams.model.v1`) with one checkout. It needs no chart and no server. It finds uses that are not drawn, drawn calls that are not in the code, functions that do not exist or belong to another module, undrawn process and network connections, and state machine files nothing loads. Each finding says what to change and whose diagram it is. It exits 0 with or without findings, and 2 when it could not compare.
- **What it is sure of:** measured on BellTeam, no wrong pair in JavaScript (1,470), C# (548, against the compiler) and Swift (511, against the compiler index). Whatever it cannot be sure of is counted under `unjudged` and never reported as a finding.
- **`todo diagrams set`** also takes a view of a `.c4` file, `stateless` in a `.c4` file, a `.machine.json` state machine, and `module.c4#module` for all three kinds at once.
- **`todo start`** shows the diagrams, neighbours and open findings of the touched modules when the host names a snapshot in `LATTICE_DIAGRAM_SNAPSHOT`. It records `module.c4#module` by itself when the modules are certain and have moved. A missing or broken snapshot never stops a start.
- **Code graph:** `export ... from` now counts as an import. Existing indexes are rebuilt once on their next update.
- **Limits:** an undrawn connection between two parts of a C# or Swift app can be missed, because only certain uses count. Whether a drawing names the right function is not judged.

## 0.141.0 — 2026-12-31

A task can record where its three diagrams are, function, data flow and state ([dfd-task-diagrams.md](docs/architecture/dfd-task-diagrams.md)). Lattice checks and shows them; it never refuses a start, an edit or a done because they are missing. Upgrade every seat before the first use: 0.140.2 and earlier answer `UNSUPPORTED_SCHEMA` (made by a newer Lattice) for a chart that holds such a record. A chart without one keeps every byte.

- **`todo diagrams set`** records three references (`[owner/repo@][commit:]path#heading`) after checking that each names a pushed Markdown section holding the right kind of diagram. A refusal lists every failure. `todo start` takes the same three options and starts even when a reference fails.
- **`todo diagrams need`** adds one task that draws the diagrams before the tasks that need them. An in-progress caller goes back to pending. `--join` waits on a drawing task that exists; a finished one with diagrams is inherited at once.
- **`todo diagrams show`**, `todo show` and `todo display read` (additive field `diagrams` per plan) tell whether a task has diagrams and from which task they come.
- **`lattice diagrams fetch`** (for hosts) keeps one bare Git repository per listed repository, apart from the chart checkout. Without a host setting the chart's own repository is read and nothing is fetched.
- **Limits:** whether a diagram is right, current or about the goal is not judged. A plan bound to Markdown sources, or older than v7, takes no drawing task.

## 0.140.2 — 2026-12-30

A power cut during `lattice chart repo sync` no longer stops a code chart from updating ([dfd-charts-read.md](docs/architecture/dfd-charts-read.md#k7-sync-survives-a-power-cut-chart-repo-sync-power-loss-2026-12-30)). No Store schema, result or exit-code change.

- **Fix:** git does not flush new objects or checked-out files to disk by default, so a power cut could leave empty objects and files under the new commit, and every later sync then failed at its first step. The sync now makes each step durable before the next one and marks an unfinished checkout (`refs/lattice/checkout`). The next sync finishes it.
- **What it never overwrites:** a real edit to a tracked file still answers `dirty`, and an untracked file where the checkout would write answers `failed` with its path. Nothing is moved in either case, and undoing the edit or moving the file lets the next sync finish. One exception: when a sync was cut off or refused, an untracked file there that is empty or holds only the beginning of the incoming file looks like our own unfinished write, and the next sync replaces it with the full file.
- **Stale git locks:** the sync removes its own git lock files once they are older than 10 minutes. With a younger one it does not start finishing a checkout.
- **Limits:** needs git 2.36 or later; an older git behaves as before. Empty objects an earlier version already left are not repaired. A cut was simulated by killing the sync and emptying the files; no real power cut was tested.

## 0.140.1 — 2026-12-30

A removed predecessor no longer leaves its requirement behind ([dfd-plan-revise.md](docs/architecture/dfd-plan-revise.md#dropped-requirements)). No Store schema or exit-code change.

- **Fix:** in a plan with a feature chain, `todo predecessor remove` dropped the edge, but the downstream task still listed the removed task's result as required, and nothing could clear it afterwards. `todo predecessor remove` and `plan revise` now drop the requirement in the same revision, unless another edge or a join from the same task still feeds it. Recorded state is kept: a finished task stays finished with its evidence.
- **Clearing old leftovers:** run `lattice todo predecessor remove --plan <key> --task <id> --after <plan>/<task> --reason <text>` once more for the removed edge. It works when that task is retired or no longer in the plan. An archived plan is refused and stays as it is.
- **What was dropped is shown:** the result lists `dropped_requirements` and the plan note names them. Adding the edge back does not bring a requirement back; publish the finished chain with `plan backchain --input` for that.
- **Guidance:** `todo retire` names the command that also drops the requirement, `unlink_edge_missing` points to it, and `plan backchain --template` shows the `unlink` and `existing` step shapes.

## 0.140.0 — 2026-12-30

A finished plan can leave the disk and come back: four commands over one archived plan ([dfd-store-offload.md](docs/architecture/dfd-store-offload.md)). Nothing runs by itself, and a chart where none of them is used keeps the same files. Upgrade every seat to 0.140.0 before a host calls `todo archive remove`: earlier versions refuse the `archive.json` it writes as made by a newer Lattice.

- **Commands:**
  - `lattice todo archive list [--before <time>]` lists the archived plans whose files are here, with size, finish time and whether Git holds a copy.
  - `todo archive export --plan <key> --to <dir>` copies one plan with its notes and returns a digest of the copy. The Store is not changed.
  - `todo archive remove --plan <key> --digest <digest>` removes the files once the Store still holds exactly the exported bytes. `--delete --before <time>` removes them without a copy.
  - `todo archive restore --plan <key> --from <dir>` takes the export back after checking every file.
  - An answer that changes nothing (`changed`, `gone`, `present`) exits 0, also with `--commit-store`, which then makes no commit. Exported and restored files are readable by their owner only (0600).
- **While a plan is away:** connections, the history list and an index rebuild work as before. `todo show`, `plan show`, `todo note list`, a new connection to the plan and a runtime re-intake answer `PLAN_STORED_ELSEWHERE` or `PLAN_DELETED`; `display history` marks its rows with `stored`; `todo verify --archive` counts such plans in `archived_not_here`.
- **Interrupted commands:** a removal or restore cut short at any step ends in a defined state. The next command that changes a plan (not `todo note`) finishes a removal; a restore can be run again.
- **Measured on a copy of a live chart** (one plan of 5.28 GB in 18,579 files, linked to 8 others): files and reads are identical after the round trip. With a cold file cache, `remove` holds the chart's other writes for 5.4 to 6.5 s and `--delete` for 2.3 s; writes during a 34 s restore took 1.3 s at most.
- **Limits:** removal does not rewrite Git history (`in_git: true` says that a copy remains there). `restore --commit-store` holds up the chart's other writes for the whole copy; a plain restore does not.

## 0.139.0 — 2026-12-30

Lossless compaction reaches archived plans and the sealed journal files it used to leave plain. No Store schema or exit-code change. Upgrade every seat to 0.139.0 before writing new revisions or running `todo compact` on a shared chart: the 0.139.0 successor-write hook also packs sealed segments, and 0.138 reads added-by, created-at, created-by, carried-block reasons and rebinds through a packed sealed segment as unknown (and fails old-version operation receipt checks) while reading active versions unchanged.

- **Store (`src/todo-store-retained.mjs`, `src/todo-store-journal.mjs`):**
  - `lattice todo compact` also packs `journal/sealed/` of superseded versions and walks archived plans. On the live charts one archived plan held 4.5 of its 5.3 GB in such files. A plain file is removed only after its `.gz` unpacks to the same bytes.
  - The Store lock is taken once to list plans, once per working plan to read its active plan and version folders together, and per write/segment swap instead of for the whole call, so other commands are not held up and concurrent archive/revision writes do not cause false skips or failures.
  - One unreadable plan or version is reported on its own entry and no longer stops the others.
  - `--limit` now counts versions over the whole call (default 40), not per plan. The result gains `packed`, `archived` and `more`; rerun while `more` is true.
  - A new revision packs the version it replaces, sealed files included.
- **Store (`src/todo-store-archive.mjs`):** a finished plan whose move to the archive was held up (an open file on Windows) stays in the archive index when that is rebuilt, and a later batch no longer makes Lattice forget to finish the move.
- **Live-root copy A/B measurement (251 charts):** total `7.47 GB` -> `3.64 GB` (saved `3.83 GB` / `51.3%`); `bellteam` `6.37 GB` -> `2.91 GB` (saved `3.46 GB` / `54.3%`); `bellteam-dev-added` `5.27 GB` -> `1.83 GB` (saved `3.45 GB` / `65.4%`, `2,444` sealed segments packed to `1,053.8 MB`, `1` active-version segment untouched). Zero `stopped` entries; 0 diffs across `2,994` archived plans (active-version bytes and `readTodoArchivedPlan`), all `251` charts (`todo display history` excluding `verified_at`/`repository_identity`, `todo verify --archive` 251/251 pass), and `245` sampled CLI plans (`todo show`, `todo note list`). Fresh `bellteam` sweep (`--limit 40`, measured on `489250de` before adding the per-working-plan read hold): `64` calls in `193.2 s` (`107` compacted, `2,442` packed); per-call wall time min `1,140 ms`, median `2,540 ms`, p95 `5,014 ms`, max `21,379 ms`; Store lock hold (`2,829` holds) min `0 ms`, median `2 ms`, p95 `17 ms`, max `506 ms`.

## 0.138.1 — 2026-12-30

Fix for splitting a contested function into other files. No Store, CLI schema or exit-code change.

- **Plan/lifecycle (`src/todo-function-split.mjs`):** `todo function-split verify` no longer rejects a correct cut that moves the functions to other files. A declared row lists each owned path in `writes` too; `moveAnchor` removed the emptied old path from `owns` only, so both tasks were read as claiming the whole old file (`still write the same lines`). The old path now leaves both lists, in `verify` and in the rewrite at `todo done`.
- **README (English and Japanese):** replaced the `todo seam-proposal` steps with the current flow for two tasks that change the same function: `todo start` adds a split task, an agent makes the cut, `todo function-split verify` checks five conditions, then merge and `todo done`. Tasks that declare different functions of one file already run in parallel.
- **CI (`scripts/run-ci.mjs`):** a scoped macOS run builds the bundled sensor whenever it selects a product suite. The macOS narrowing replaced the scope's own `buildSensor` with a check for a suite that is not on the macOS list, so suites that reach the sensor through the CLI started without `sensor/dist`.

## 0.138.0 — 2026-12-29

Archive of finished trees out of the working Store per Owner ruling and Eternity-audited design [dfd-store-archive.md](docs/architecture/dfd-store-archive.md). Zero Store schema bump; 0.137.1 continues reading and writing the working store of an archived chart.

- **Store archive & recovery (`src/todo-store-archive.mjs`, `src/todo-store-read.mjs`, `src/todo-store-write.mjs`, `src/todo-store-view.mjs`, `src/todo-store-base.mjs`, `src/todo-store-init.mjs`, `src/todo-store-retained.mjs`, `src/todo-store.mjs`):**
  - Moves finished plan groups (using the display's `projectTodoTrees` + `isOpenTree` judgment, holding plans with pending audits, pending structure finalizations, or live references to a staying plan, and keeping the most recently finished group when all plans are finished) to `.lattice/todo/archive/plans/<plan_key>/` and `.lattice/todo/archive/notes/<plan_key>/` via same-filesystem rename under the Store and notes locks.
  - Writes `archive.json` per plan before manifest update, `archive/pending.json` for crash/Windows-rename recovery on the next lock holder, and derived `archive/index.json` + `archive/summary.json` (fail-closed `unread` when missing/unreadable; rebuilt by the next lock holder).
  - Lockless readers retry once on manifest digest change when a file moves mid-read.
- **Plan CLI archive command, auto-archive & readers (`src/todo-cli-archive.mjs`, `src/todo-archive-lookup.mjs`, `src/todo-cli-display.mjs`, `src/todo-cli-read.mjs`, `src/todo-cli-verify.mjs`, `src/todo-cli-dependency.mjs`, `src/todo-cli-notices.mjs`, `src/todo-cli-waiters.mjs`, `src/todo-external.mjs`, `src/todo-note-store.mjs`, `src/todo-waiters.mjs`, `src/todo-cli.mjs`, `src/project-cli.mjs`, `src/plan-backchain.mjs`, `src/plan-revise.mjs`):**
  - Added `lattice todo archive [--json] [--commit-store]` and automatic post-finish archiving on `done`, `retire`, `phase accept`, `phase close-unaudited`, and `structure finalize` (skipped under `--commit-store`; fail-open so a move error never fails the finishing command).
  - Removed the redundant per-task filter in `todo display read --open`: `--open` returns every plan of the working store plus `archive: { state, closed, last_activity_at }`, while `closed` and `todo display history` cover both working and archived finished trees.
  - External connection/waiter checks, `todo show`, `plan show`, `todo note list`, `todo verify [--archive]`, and `plan create` consult the archive index/plan as specified; writes targeting an archived plan fail cleanly with `PLAN_ARCHIVED`.
- **Live-root copy A/B benchmark (251 charts, 6.4 GB; `bellteam` 821 plans -> 84 working / 737 archived):**
  - `todo archive` across all 251 charts: `63.0 s`, `2,891` plans archived, `0` skipped, `0` failures (`bellteam`: `3.68 s`, `737` plans).
  - `bellteam` reads: `todo status` `6,182 ms` -> `501 ms` (12.3x), `todo display read --open` `4,396 ms` -> `527 ms` (8.3x), `todo display history` `1,111 ms` -> `325 ms` (3.4x).
  - `bellteam` writes under 8 concurrent `todo status` readers (72 reads, 0 failures): `witness declare` `677 ms`, `todo note` `969 ms`, `todo start` `1,002 ms`, `todo retract` `1,038 ms`, `todo done` `1,220 ms` (all under 1.3 s vs. 17–26 CPU-s on 0.137.1).

## 0.137.1 — 2026-12-29

Store read performance and Plan CLI single-command store reuse fix per Eternity-audited design [dfd-store-read-perf.md](docs/architecture/dfd-store-read-perf.md). Zero Store schema bump; zero CLI schema or exit-code changes.

- **Store read caching & validation scaling (`src/todo-store-read.mjs`, `src/todo-store-read-cache.mjs`, `src/todo-store-journal.mjs`, `src/todo-verified-receipts.mjs`, `src/todo-store-write.mjs`, `src/todo-store-import.mjs`, `src/todo-store-init.mjs`, `src/todo-store-revision.mjs`, `src/todo-store-phase-revision.mjs`):**
  - Raised `AcceptedKeys` receipts cap (`MAX_KEYS` `1,024` -> `16,384`, `MAX_FILE_BYTES` `1 MiB` -> `4 MiB`) and updated `VALIDATOR_MODULES` to hash the split Store implementation modules, eliminating 0%-hit LRU thrashing on charts with hundreds of plans.
  - Propagated `canonical: verifyHistory` to `readSnapshotArtifact`, resolved `canonicalRepoRoot` once per `readTodoStoreView`, and bounded-parallelized member loading (concurrency 16).
  - Added an in-process member memo (LRU cap `2,048`, live `manifest.members[i]` descriptor rebinding, isolated envelopes, invalidated on Store writes) and a fail-open cross-process derived closed-member cache (`.lattice/generated/store-read-cache/closed.json.gz`, `256 KiB`/member & `16 MiB` total caps, full `lstat` invalidation including `revision.json` and sealed segments, bypassed on `verifyHistory: true` and target write `bypassCachePlanKeys`, read-only on `persistReceipts: false`, buffer-safe `plan_scoped` hydration before writes).
- **Plan CLI single-command Store reuse (`src/todo-cli.mjs`, `src/todo-cli-mutate.mjs`, `src/todo-cli-notices.mjs`, `src/todo-cli-start.mjs`, `src/todo-cli-waiters.mjs`, `src/todo-wait-graph.mjs`, `src/todo-function-split.mjs`, `src/todo-cli-display.mjs`):**
  - Passed pre-write `store` from `openNoticeView` into pre-write helpers (`mutateUnlessUnchanged`, `checkDoneNote`, `splitDoneGate`, `mutate` external check, `retireTask`, `startTask`) without crossing the write boundary.
  - Consolidated post-write reads across `mutate` (`purposeChain` + `causeFields`), `startTask -> withJoinBriefing`, `withNotices` (capturing `observeChartWaitToken` before `openNoticeView`), `updateWaitGraphAfterCommit`, and `withWaiters`.
- **810-plan (787 closed, 23 open, 9,720 tasks) A/B benchmark (`0.137.0` -> `0.137.1`):** `todo start` `49,475 ms` -> `1,309 ms` (37.8x), `todo retract` `50,005 ms` -> `1,185 ms` (42.2x), `todo done` `7,456 ms` -> `1,288 ms` (5.8x), `todo note` `3,086 ms` -> `388 ms` (8.0x), `todo show` (warm) `2,296 ms` -> `404 ms` (5.7x), `session-context` `3,290 ms` -> `820 ms` (4.0x).

## 0.137.0 — 2026-12-28

Active `started_session` / `started.session` projection and status-surface active-conflict projection (`lattice.todo_status_result.v14`) per audited design [dfd-started-session-and-status-conflicts.md](docs/architecture/dfd-started-session-and-status-conflicts.md). Zero Store schema bump.

- **Store display reads (`src/todo-store-view.mjs`):** `journalActivity` now projects `started: { at, agent, session }` on `todo display read --compact` and `--open` (and closed history), ignoring `start_mode: "historical_import"` while accepting `start_mode: "rebind"`. Schema strings (`lattice.todo_display_compact_result.v1` / `lattice.todo_display_open_result.v2`) stay unchanged.
- **Plan/lifecycle status & detail reads (`src/todo-status.mjs`, `src/todo-cli-read.mjs`, `src/project-cli.mjs`, `src/todo-cli-revise.mjs`):**
  - Bumped `todo status --json` schema to `lattice.todo_status_result.v14` (and synced `docs/00_product-contract.md` / `docs/01_integration-package.md`).
  - Added `started_session: string | null` (latest non-import `start` event's `actor.session` while `in-progress`, else `null`) to `todo status --json` `active_set[]`, `todo show --json` (top-level, without mutating stored `state`), and `session-context` `turn.own[]`.
  - Preserved original `start` actors across `todo revise`, `revise-set`, `revise-phase`, and `split` via `rebindCarriedWork` / `carriedStartActors`.
- **Active-conflict projection & status hardening (`src/todo-parallel-candidates.mjs`, `src/todo-status.mjs`):**
  - Added `conflicts_with_active` (`{ ready_task_id, active_task_id, type, detail }` clamped to `TODO_STATUS_REASON_LIMIT`, same clamp applied to `serialize_pairs[].detail`) and `uncovered_active_task_ids` to `parallel_candidates[]`, with matching emitter/validator predicates.
  - Fixed live `TODO_STATUS_INVALID_RESULT` bug when all startable tasks are `in-progress` (`readyTaskIds.length === 0`) and `independence.json` is unreadable: `readTodoParallelCandidatesForStatus` now emits no entry when there are zero ready tasks.
  - Under the 64 KiB `TODO_STATUS_CAPTURE_LIMIT`, `parallel_candidates` entries are now dropped whole (recorded in `truncated`) before halving `next_ready` or `active_set`, never cutting inside `conflicts_with_active`.

## 0.136.1 — 2026-12-21

Comprehensive audit hardening across display usability (Stage-1 PR #409), showcase documentation (Stage-2 PR #410), and code/architecture integrity (Stage-3 F1–F11 + F12, F13, F15). Zero Store schema bump.

- **Display & usability (PR #409):** darkened dashboard status palette (`--accent: #1d62b8`, `--good: #0a7a0a`, `--critical: #b92b2b`, `--orange: #b54012`) to meet WCAG AA (`>= 4.5:1`), improved JA/EN empty-store onboarding copy on `/projects/` (HTTP 200), and raised desktop `.brand a` / `.footer a` tap targets to `min-height: 36px`.
- **Showcase & repository docs (PR #410):** added bilingual 1-line Quick Links Bar linking `https://lattice.kitepon.dev/`, Mermaid `flowchart LR` architecture/workflow diagrams, `SECURITY.md`, and `CONTRIBUTING.md`.
- **Hub, dashboard, runtime error reporting & CLI schemas (Stage-3 F1–F5, F12):**
  - `src/bridge-hub-server.mjs` & `bin/lattice-hub.mjs`: `readBridgeHubTerminalSecrets` treats only `ENOENT` as `{}` (quarantines corrupt/invalid files with `LATTICE_BRIDGE_HUB_SECRETS_QUARANTINED`, fails closed with HTTP 500 `BRIDGE_HUB_TERMINAL_SECRETS_UNREADABLE` on unreadable/I/O errors); relative `LATTICE_HUB_RUNTIME_DIR` fails startup with `LATTICE_HUB_RUNTIME_DIR_INVALID`; startup JSON logs `runtime_dir`.
  - `src/runtime-error-reporting.mjs` & `src/runtime-errors.mjs`: removed hardcoded LAN `DEFAULT_INTAKE_URL`; Stage-1 URL gate returns `not_configured` / `invalid_url` before spawning signer or writing delivery cooldown state.
  - `bin/lattice-dashboard.mjs` & `src/todo-dashboard-registry.mjs`: invalid non-empty `LATTICE_DASHBOARD_PORT` emits `LATTICE_DASHBOARD_PORT_INVALID` warning with fallback port without breaking autostart (`0..65535` remains valid).
  - `src/todo-cli-gantt-serve.mjs` & `src/todo-gantt-live.mjs`: removed unauthenticated Windows `onShutdown` from interactive `todo gantt serve` (`SEC-164` now enforced unconditionally on any server with `onShutdown`).
  - `src/runtime-cli-plan.mjs` & `package.json`: `run --schema` serves `RUN_REQUEST_SCHEMA` (`lattice.run_request.v5`), `package.json` `files[]` includes `run_request` `v3`–`v5`, and `test/packaged-schemas.test.mjs` scans all `src/*.mjs` schema loaders.
- **Release workflow & docs alignment (Stage-3 F6–F11):** gated `.github/workflows/publish.yml` to explicit `workflow_dispatch` on `main` (preventing premature mid-audit publishes) with idempotent `v<version>` tag & GitHub Release creation; synced `docs/06_design-spec.md`, `AGENTS.md`, `docs/00_product-contract.md`, `docs/01_integration-package.md`, `docs/todo-extraction-v1.md`, `docs/architecture/function-map.md`, `docs/README.md`, `README*.md`, `CONTRIBUTING.md`, `SECURITY.md`, and `sensor/{BUNDLING.md,NOTICE}` with current code and CI diff-scoping (`LATTICE_CI_FULL=1`).
- **Performance hardening (Stage-4 F1–F3):**
  - `src/todo-purpose-chain.mjs`: added plan-level memoized reverse-DP `derivePurposeChainsForPlan` (Kahn reverse-peeling with cycle-reachable fallback) preserving exact ADR 0208 path order and `truncated` semantics.
  - `src/todo-gantt-layout.mjs`, `src/todo-gantt-html.mjs`, `src/todo-gantt-html-independence.mjs`: grouped layout columns by `plan_key` before `lane` (eliminating cross-plan SVG bridge explosion), hoisted `renderTodoGanttSvg` outside `build()` (dropping hidden `expandedSvg` before stripping live prose over 24 MiB), and moved per-task purpose-chain DOM assembly to a single `<script type="application/json" data-purpose-graph>` + XSS-safe client DOM hydrator (`createElement`/`textContent`, JA/EN parity; renderer `v23`).
  - `src/todo-gantt-live.mjs`: added head-keyed live page + gzip cache strictly keyed by `(projectId, headDigest, lang, surface)` with immediate eviction on head change, project removal, and close.
  - `src/todo-status.mjs` & `src/todo-parallel-candidates.mjs`: replaced quadratic per-goal backward walks in `assignGoals` with a set-free two-pass `O(V + E + M log M)` algorithm and shared `createTodoReadiness` / `buildTodoGraph` across status callers.
  - `src/todo-cli-gantt-serve.mjs`: restricted `500 ms` `ganttOverlayFingerprint` polls to mutable inputs only (active version dir, active/plan-active notes, shallow `readdir` of sealed notes and plan versions, `.lattice/project.json`, and git HEAD/refs) while keeping `500 ms` live updates and `30 s` full rebuilds intact.
- **Security hardening (Stage-5 `SEC-272`, `SEC-271`):**
  - `src/git-process.mjs` (`resolveExecutableFromPath`, `resolveGitExecutable`, `win32` `.exe`/`.com` only), `sensor/src/git-process.ts` (`resolveExecutableFromPath`, `resolveCmdExecutable`, `resolveNpmExecutable`), and every `child_process` helper start across `src/`, `bin/`, and `sensor/src/` (`git`, `pwsh.exe`, `taskkill.exe`, `wscript.exe`, `ssh`, `cmd.exe`, `npm`, `latticeSensor`): resolved helper executables to absolute paths from absolute `PATH` entries only (or `%ComSpec%` / `%SystemRoot%\System32`), skipping empty, `.`, relative, and Windows drive-relative entries, with zero bare-name fallback, `windowsHide: true`, fail-open `hooks-cli.mjs` preserved, and a zero-allowlist static bare-name scan test in `test/git-process.test.mjs` (`SEC-272`).
  - `.github/workflows/publish.yml`, `.github/workflows/product-full-ci.yml`, `scripts/ci-linux-node-runtime.sh`, `scripts/ci-windows-node-runtime.ps1`: updated pinned CI/publish Node runtime from `24.22.0` to `24.24.0` with official `nodejs.org/dist/v24.24.0/SHASUMS256.txt` digests (`SEC-271`).

## 0.136.0 — 2026-12-19

One tree order for the orange tree and the idle nudge (Owner ruling 2026-12-19 JST via BellTeam coordinator; BellTeam design tree-order-severity-20261219, audit TO-01/TO-03; contract [dfd-oldest-goal-focus.md](docs/architecture/dfd-oldest-goal-focus.md)). Zero Store schema bump.

- **Plan/lifecycle (`src/todo-status.mjs`):** trees are ordered by `(tree severity, goal age null last, plan_key, task_id)`, where tree severity is the lowest `severity_rank` among the tree's open cards (movable trees only, as in 0.135.0). `focus_plan_key` / `focus_goal_card_ids` / `focus_tree_card_ids` name the first tree of that order, so a tree holding a `[FATAL]`/`[HIGH]` bug is orange ahead of an older normal tree. `lattice.todo_status_result.v13`: each `next_ready` entry adds `tree_rank` (chart-local, 0 = the orange tree), `tree_severity_rank` and `tree_goal_created_at` (`goal_created_at` unchanged, same value); `next_ready` and `dispatch_frontier` order by `(tree_rank, severity_rank, plan_key, task_id)`. `todo display read --json --open` (K3) carries the same entries. 0.135.x sorted startable tasks by severity first while the orange tree ignored severity, so the nudge and the orange tree named different trees (bellteam, 2026-12-19). A host merging several charts sorts by `(tree_severity_rank, tree_goal_created_at, tree_rank, project, plan_key, task_id)`.

## 0.135.1 — 2026-12-19

Per-chart reads no longer scan the whole charts root (BellTeam report 2026-12-19: 2.8-5.6 s per chart read over 215 charts; contract [dfd-charts-read.md](docs/architecture/dfd-charts-read.md) Speed "Cost bound"). JSON shapes and tokens unchanged; zero Store schema bump.

- **Plan/lifecycle (`src/chart-cli.mjs`, `src/todo-wait-graph.mjs`, `src/todo-waiters.mjs`) — bug fix:** `charts source --project <id>` (K2), its `wait_alerts`, and the `waiters` of `todo display read` (K3) read only the asked charts and the charts linked to them, named by the wait-graph index (each slice now carries `link_targets`). A chart the index cannot vouch for is read directly; an unreadable index falls back to the whole root. `charts list` (K1) and `todo waits --all-charts` stay whole-root and refresh the index. 0.135.0 and older observed every chart on every per-chart call (production copy, 216 charts: K2 3.0 s for any chart, files of all 216 charts opened).
- **Wait graph — bug fix:** `todo connect condition add` and `todo dependency connect` now swap the chart's wait-graph slice after the commit; before, a new 接続 edge left the slice stale until a whole-root refresh.

## 0.135.0 — 2026-12-19

Oldest-goal focus on movable trees only (Owner ruling 2026-12-19 16:22 JST via BellTeam coordinator: "a tree that cannot move because of a connection is useless as WIP1"; contract [dfd-oldest-goal-focus.md](docs/architecture/dfd-oldest-goal-focus.md)). Field shapes unchanged (status v12, K3 open read unchanged); zero Store schema bump.

- **Plan/lifecycle (`src/todo-status.mjs`):** a goal counts only when its tree is movable: some frontier card (open, every predecessor finished) has no open `task`/`schedule` 接続 (優先接続 is not a wait), or sits in lane `approval-box`. Goal order, goal rank, `goal_created_at` and `focus_plan_key` / `focus_goal_card_ids` / `focus_tree_card_ids` use movable trees only; when no tree is movable the focus is `null` / `[]` / `[]` (nothing orange). 0.134.0 kept the orange on a tree whose only frontier task waited on a 接続 (bellteam, 2026-12-19).

## 0.134.0 — 2026-12-19

Oldest goal is the right end of a tree (Owner correction 2026-12-19 13:1x JST via BellTeam coordinator, with a production screenshot; contract [dfd-oldest-goal-focus.md](docs/architecture/dfd-oldest-goal-focus.md)). Zero Store schema bump.

- **Plan/lifecycle (`src/todo-status.mjs`, `src/todo-cli-display.mjs`, `src/todo-cli-gantt.mjs`) — bug fix:** a goal is an open card with no open successor on the status graph (plan edges, joins, same-chart cross-plan connections), ordered by its plan's `plan_created_at`, then plan_key and task_id. 0.133.x took the oldest open plan as the goal, so a feeder plan older than its consumer (bellteam `npm-tar8-recheck-20261212` feeding `bug-9637de1ed900-r3`) won the focus and the right end was plain. `lattice.todo_status_result.v12` adds `focus_goal_card_ids` and `focus_tree_card_ids` (`<plan_key>/<task_id>`, the goal plus every open card reaching it, across plans); `focus_plan_key` is the oldest goal's plan. `next_ready` / `dispatch_frontier` order by `(severity_rank, goal rank, plan_key, task_id)` so the focus tree starts first; each entry's `goal_created_at` is the age of the oldest goal it reaches. `todo display read --json --open` carries the same three focus fields (additive, schema string unchanged).
- **Display (`src/todo-gantt-*.mjs`):** the Gantt/dashboard draws the focus from the passed lists only (its own upstream walk is gone): orange frame on every tree card and orange edges inside the tree; "◆ 最古ゴール" only on the goal card, "最古ゴールの木" on the other tree cards, with the accessible label starting with the same words.

## 0.133.1 — 2026-12-19

Oldest-goal focus follow-up (Owner ruling 2026-12-19 10:44 JST via BellTeam coordinator; contract [dfd-oldest-goal-focus.md](docs/architecture/dfd-oldest-goal-focus.md)). `focus_plan_key` is unchanged (the oldest open plan, whatever it waits on). Additive fields only; zero Store schema bump.

- **Display (`src/todo-gantt-*.mjs`):** the focus is drawn as the whole tree into the oldest goal: the focus plan's open tasks plus every open task of any plan that reaches them through dependency edges, and the edges between them (`visibility.focus` on edges, SVG class `focus-edge`). `--focus` changes from purple to orange (`#c2410c`); legend and notes say 橙; the "◆ 最古ゴール" badge stays so the mark never relies on colour alone.
- **Store (`src/todo-store-read.mjs`, `src/todo-store-retained.mjs`):** each read-model member carries `plan_created_at`, the plan's first creation time, recovered from the current journal and the retained predecessor chain and kept across revisions (derived cache `.lattice/generated/store-plan-created-at/`, not written under `persistReceipts: false`).
- **Plan/lifecycle (`src/todo-status.mjs`) — bug fix:** `goal_created_at` (next_ready order, `focus_plan_key`) now reads `plan_created_at`. 0.133.0 took the earliest `recorded_at` of the current plan version's journal, and `plan revise` / `plan backchain` start a new version whose journal begins at revision time, so a revised plan looked newly created.

## 0.133.0 — 2026-12-19

Oldest-goal focus: help every Bot keep WIP=1 by finishing the oldest open goal first (Owner instruction via BellTeam coordinator; contract [dfd-oldest-goal-focus.md](docs/architecture/dfd-oldest-goal-focus.md)). Additive JSON fields only; readiness unchanged; zero Store schema bump.

- **Plan/lifecycle (`src/todo-status.mjs`, `src/todo-cli-display.mjs`, `src/todo-cli-gantt.mjs`):** `lattice.todo_status_result.v11` orders `next_ready` and `dispatch_frontier` by `(severity_rank, goal_created_at, plan_key, task_id)` (severity_rank 0 = `[FATAL]` bug, 1 = `[HIGH]` bug, 2 = other; goal_created_at = the plan's first journal event). Each `next_ready` entry carries `severity_rank` and `goal_created_at`; status carries `focus_plan_key` (the open plan with the oldest goal). The same fields ride `todo display read --json --open`.
- **Display (`src/todo-gantt-*.mjs`):** dashboard and Gantt draw the open tasks of `focus_plan_key` with a purple 3px frame, a "◆ 最古ゴール" badge, aria label and legend line; waiting tasks keep the frame but not the startable mark.

## 0.132.1 — 2026-12-18

Fix `lattice-dashboard` 1-second polling of dormant repos (which triggered immediate re-hydration loops on Developer Cloud stubs) and startup/upgrade `receipts.json` writes resetting idle repo `mtime` (zero Store schema bump; 100% compatible with `0.132.0`).

- **Display & Distribution (`src/todo-dashboard-registry.mjs`, `bin/lattice-dashboard.mjs`):** Added `pruneStaleTodoDashboardProject` (lock-protected, guarded by `expectedLastSeenAt`) and `createTodoDashboardStaleProbe`. `lattice-dashboard` now checks each stale entry in `projects.json` at most once per `(repo_root, last_seen_at)`, auto-pruning cleanly-confirmed inactive entries so neither the 1-second loop nor future restarts touch dormant repos, while keeping stale-active repos visible and avoiding infinite retries on unreadable stubs.
- **Store (`src/todo-store-read.mjs`, `src/todo-store-cache.mjs`):** Added optional `persistReceipts = true` to `readTodoStore` / `readTodoStoreStable` / `createTodoStoreCache`; `bin/lattice-dashboard.mjs` passes `{ persistReceipts: false }` so read-only dashboard probes never write `.lattice/generated/store-verified/receipts.json` or reset idle repo `mtime`.

## 0.132.0 — 2026-12-17

Cross-product tool-efficiency improvements (`C1-code`, `B12`, `D4`; zero Store schema bump, zero feature/gate removal, 100% compatible with `0.131.1` readers).

- **C1-code (`src/todo-status.mjs`):** When `openPlans` is provided (`session-context`), `cross_plan_findings.entries` now lists only findings whose owning plan (`owner_plan_key ?? ref.plan_key`) has open tasks, while keeping `cross_plan_findings.total` exact and adding `omitted_closed_count` when closed-plan findings are omitted. `todo status` remains unchanged.
- **B12 (`lattice todo note`, `src/todo-cli-flags.mjs`, `src/todo-cli-read.mjs`, `src/todo-cli.mjs`):** Supports repeatable `--message <text>` flags to append multiple ordered notes in one batch Store write (`appendTodoNotes`), returning `event` (last) plus additive `events` array. Single `--message` output is unchanged; combining multiple `--message` with `--supersedes` or `--input` is refused.
- **D4 (`lattice todo done --note`, `src/todo-store-write.mjs`, `src/todo-cli-mutate.mjs`, `src/todo-cause.mjs`):** Adds optional `--note <text>` to `todo done`, validating the note before writing the lifecycle journal and appending it only when `done` commits (returning additive `note_event`). Refused `done` writes zero notes; repeated `done` reports `['--note']` in `not_recorded` cleanly; `kind: "bug"` tasks refuse `原因:`/`止血:` lines in `--note` (`note_states_cause`) so `--note` never bypasses `todo cause` / `--message`.

## 0.131.1 — 2026-12-16

Emergency fix for `plan create --input <absolute-path>` with top-level `goal` persisting an invalid `authoring_ref` (`PLAN_BACKCHAIN_INVALID authoring_ref_invalid`).

- **Plan/lifecycle (`src/plan-backchain.mjs`):** `splitCreateGoal` now guards `authoring_ref` with `isTodoRef(authoringRef) ? authoringRef : 'plan-create.json'` (matching `src/plan-draft.mjs`), preventing absolute temp `--input` paths (such as BellTeam's `/tmp/lattice-input-*/input.json`) from breaking subsequent `todo show`, `todo start`, `todo predecessor add`, and `plan show` calls.
- **Self-healing read for `0.131.0` plans (`src/plan-backchain.mjs`):** `readPlanBackchainBinding` now normalizes digest-verified `0.131.0` bindings whose `authoring_ref` is an absolute path to `'plan-create.json'` on read (while keeping `validatePlanBackchain` and `plan backchain --input` strictly rejecting absolute paths).

## 0.131.0 — 2026-12-16

Plan authoring, audit, and payload hygiene fixes (Endless audit F5 / F7 / F8 / F9; zero Store schema bump, 100% compatible with `0.130.1` readers).

- **F5 (`src/plan-draft.mjs`):** `duplicate_result` in `plan backchain --draft` now skips `done` and `retired` task providers (matching `todo-chart-audit.mjs`), preventing completed tasks from lingering in `draft_findings`.
- **F7 (`src/todo-status.mjs`):** `cross_plan_findings` in `todo status` and `session-context` is now deduplicated by `(project_id, plan_key, task_id|phase_id, reason)` with `total` reflecting distinct findings.
- **F8 (`plan create`, `lattice.plan_create_input.v7`):** Accepts optional top-level `goal: { purpose, outcome, acceptance, required_task_ids? }` (also included in `plan create --template --json`), writing the standard backchain binding at creation so `plan show` exposes `goal` and `todo-chart-audit` does not emit spurious `goal_not_declared` notices.
- **F9 (`plan show` payload compaction):** `plan show` now emits compact `purpose_chains` (`{ task_id, line, additional_lines? }` instead of duplicating full `tasks[]` path objects) and strips the auto-appended `## 機能契約` goal footer from each `tasks[].design_memo` when top-level `goal` is present (`todo show` and `todo start` keep the full `design_memo` unchanged).

## 0.130.1 — 2026-12-14

Emergency fix for production `todo show`/`start`/`done` 60s timeout hang and leaked `/tmp/lattice-independence-observation-*` worktrees on join tasks.

- **CodeGraph (`src/sensor-join-briefing.mjs`, `src/sensor-touched.mjs`):** `inspectPredecessorWiring` no longer calls `withObservedTree` (which spawned 2 disposable `git worktree add` + full cold `lattice-sensor init` runs per non-HEAD predecessor commit). It now parses `git diff` and queries `sensor touched` (`onIndex: true`) and `resolveAnchors` directly against the existing maintained `.lattice/sensor/sensor.db` at `repoRoot` (< 100 ms, zero temp worktrees, and reflects current production callers).
- **Plan/lifecycle (`src/todo-join-briefing.mjs`):** `taskBriefings` returns `{}` immediately for `done` and `retired` tasks.

## 0.130.0 — 2026-12-14

Pre-edit root-cause declaration (`lattice todo cause`) and `task_kind` / `has_cause` / `cause_mode` projection for Ratchet lock integration (zero Store schema bump; 100% compatible with `0.129.0` readers).

- **Plan/lifecycle (`lattice todo cause`, `src/todo-cause.mjs`):** Added `lattice todo cause --plan <key> --task <id> (--cause <text> | --mitigation <text> --followup <plan/task>) [--json]` for `kind: "bug"` tasks, persisting canonical task notes (`原因: ...` / `止血: ... / 根治工程: ...`) through existing Store `appendTodoNote`. Refuses non-bug tasks (`NOT_A_BUG_TASK`), blank/placeholder text, flag mixing, and missing/closed/non-bug/self followups. Returns `lattice.todo_cause_result.v1`.
- **Additive lock-state projection:** Exposed `task_kind` (`"task" | "bug"`), `has_cause` (`boolean`), and `cause_mode` (`"cause" | "mitigation" | null`) on `todo start`, `todo done`, `todo retract`, `todo show`, and `session-context` (`turn.own[]`; normal `"task"` entries perform zero extra note reads).
- **Local & workflow CI ergonomics (landed since `0.129.0`):** Default local `npm test` / `npm run ci` to diff-scoped suites (`LATTICE_CI_FULL=1` opt-in, PR #394) and added `timeout-minutes` across all workflow jobs (PR #395).

## 0.129.0 — 2026-12-13

Per-task `purpose` & downstream `purpose_chain` (ADR 0208), fail-open join-point & goal-task briefing (`join_briefing` / `goal_briefing`), and PR CI scoping fixes. [ADR/DFD #388](https://github.com/kitepon/Lattice/pull/388) · [Store #389](https://github.com/kitepon/Lattice/pull/389) · [Plan #392](https://github.com/kitepon/Lattice/pull/392)

- **Store (`lattice.todo_plan.v10`, upgrade readers before writers):** Added required `purpose` key on `taskV10` (`null` only for carried legacy `v1`–`v9` tasks; non-blank string with `design_memo` bounds and no `NO_PLAN` escape token for new/edited tasks). Clearing a recorded `purpose` on revision is refused (`purpose_removed_on_revision`); downgrading `v10` to `v9` or older is refused (`purpose_schema_downgrade`). **Upgrade every host/seat reading a shared chart to `0.129.0` before writing any `v10` plan**, because older seats return `UNSUPPORTED_SCHEMA` when reading a `v10` plan.
- **Plan/lifecycle (`lattice.plan_create_input.v7`, `purpose_chain`):** `plan create` defaults to `v7` (producing `todo_plan.v10`). `plan create`, `plan backchain --draft`, and `plan revise` refuse blank, placeholder, or work-restating `purpose` (`PURPOSE_REQUIRED`, `purpose_placeholder_refused`, `purpose_restates_work`). `todo start`, `todo show`, `plan show`, and authoring outputs project `purpose_chain` (`{ path, line, additional_paths? }`) to goal tasks.
- **Display (Gantt/Dashboard v22):** Detail pane renders `目的（ゴールまでの繋がり）` above `設計メモ`/`終了条件` (legacy `v1`–`v9` tasks show `未登録`).
- **Fail-open Join-Point & Goal-Task Briefing (`join_briefing` / `goal_briefing`):** `todo start` and `todo show` emit `join_briefing` (guidance, `predecessor_ids`, and optional Sensor `wiring` highlighting `test_only_or_unwired` functions from predecessor commits via `src/sensor-join-briefing.mjs`) on tasks with `>= 2` predecessors; `todo start` emits `goal_briefing` on tasks with `0` successors. Strictly fail-open (advice only; never blocks `todo start` or `todo done`, omits `wiring` when repo/SHA/sensor index is unavailable).
- **CI scoping (`scripts/ci-scope.mjs`):** `docs/architecture/modules/*/module.json`, `docs/schemas/*.schema.json`, `package.json` `version`/`files`-only edits, and `test/support/*` helpers stay scoped instead of falling back to full 3-OS + `test:sensor` runs; `npm run build:sensor` is split out of `npm test`.

## 0.128.0 — 2026-12-13

Unified cross-chart materialized wait graph and deadlock detection (`lattice.wait_graph.v1`). [DFD #378](https://github.com/kitepon/Lattice/pull/378) · [Store #379](https://github.com/kitepon/Lattice/pull/379) · [Plan #382](https://github.com/kitepon/Lattice/pull/382)

- **Unified materialized wait graph (`$LATTICE_CHARTS_ROOT/.lattice-wait-graph.json`):** Updated incrementally on post-commit writes under a leaf lock (`.lattice-wait-graph.lock`) with token-equality swap (never overwrites a newer chart state; non-fatal skip on lock contention; standalone mode evaluates in memory without writing untracked files). Benchmarked at 200 charts × 12 tasks: 525 KiB index, 8 ms single-chart swap + global recompute.
- **`lattice todo waits [--plan <key>] [--task <id>] [--all-charts] [--json]`:** Lists open waits (readiness-backed), cross-chart deadlocks (Tarjan SCC with stable `id`, starved `affected_downstream`, and `{project_id, argv, display}` `remove_command`s), `broken_waits` (including `closed_unaudited`/`rejected` phase gates with open waiters and unreadable charts), and `unread_charts`.
- **O(1) `wait_alerts` & host pull port:** `session-context`, `todo status`, and write results surface compact `wait_alerts` from one lock-free index read when the current chart is in a deadlock or has a broken wait. `lattice charts list --json` and `lattice charts source --json` expose top-level `wait_alerts` (rebuilding only stale/missing slices) so hosts can notify lanes or coordinators once per deadlock `id`.

## 0.127.1 — 2026-12-13

- **Chart repo sync (`tmp_pack_*` leak fix):** `lattice chart repo sync` now sweeps stale `tmp_pack_*` partial pack files older than 10 minutes before fetching and enforces a 90-second `SIGTERM` fetch timeout so git cleans up partials before a host 120-second `SIGKILL`. [PR #375](https://github.com/kitepon/Lattice/pull/375)
- **Plan draft goal links:** `plan backchain --draft` now supports `{ "goal": true, "task_id": "..." }` for existing terminal tasks and `{ "goal": true, "task": {...}, "result": {...}, "after"?: [...] }` for new terminal tasks, and `unused_output` audit notices suggest the goal-link step. [PR #374](https://github.com/kitepon/Lattice/pull/374)
- **Test isolation & internal Store prep:** Disabled dashboard autostart in `test/todo-migration.test.mjs` (`LATTICE_DASHBOARD_AUTOSTART=0`) and added the internal `lattice.wait_graph.v1` Store persistence module (`src/todo-wait-graph-store.mjs`) ahead of the `0.128.0` wait-graph CLI. [PR #380](https://github.com/kitepon/Lattice/pull/380) · [PR #379](https://github.com/kitepon/Lattice/pull/379)

## 0.127.0 — 2026-12-13

Require explicit task `kind` (`"task"` or `"bug"`) on `plan create`, `plan revise`, and `plan backchain` inputs (CLI and JSON schemas `v4`/`v5`/`v6`). Omitted, empty, or `null` `kind` is now refused with a validation error naming `"task"` and `"bug"` instead of defaulting to `"task"`. Plans already stored on disk without `kind` continue to read and display without migration. [PR #376](https://github.com/kitepon/Lattice/pull/376)

## 0.126.0 — 2026-12-12

Recover a lost reply without repeating the write. When a host passes `LATTICE_OPERATION_ID` and `LATTICE_INVOCATION_ID` to a note, lifecycle, predecessor, `plan create` or `plan backchain` command, Lattice records the outcome once per operation. A repeat with the same input returns the recorded result without writing again; different input returns `collision`. `lattice todo operation show --json` reads `lattice.operation_receipt.v1` (committed, refused, noop or unknown) without writing, and the proof survives restart, revision and compaction. Charts reached through a symlinked path work the same. [Store #366](https://github.com/kitepon/Lattice/pull/366) · [#368](https://github.com/kitepon/Lattice/pull/368) · [Plan #367](https://github.com/kitepon/Lattice/pull/367) · [#370](https://github.com/kitepon/Lattice/pull/370)

`status.active_plans` lists every open plan, the same set the open chart view shows, instead of every registered plan cut to a fixed count. `session-context` adds `open_plans` with each open plan's open task count, startable and in-progress task IDs, uncut; its bounded `todo` lists no longer spend space on finished plans. [#371](https://github.com/kitepon/Lattice/pull/371) · [#372](https://github.com/kitepon/Lattice/pull/372)

## 0.125.0 — 2026-12-12

Mark a task with `kind: "bug"` in plan creation, revision or a backchain draft. Plan and task details, open charts and closed history preserve this classification. Omitting `kind`, setting it to `null` or choosing `"task"` keeps the existing task shape and digests. [PR #364](https://github.com/kitepon/Lattice/pull/364)

Upgrade every reader of a shared chart, including rollback installations, before writing the first bug task. Older versions reject plans containing the new field.

## 0.124.3 — 2026-12-12

Large charts can keep growing without hitting fixed collection counts in CodeGraph, runtime, display and plan validation. Store reads now accept larger plans, snapshots and manifests. Authoring input and journal event byte limits still apply.

[CodeGraph #358](https://github.com/kitepon/Lattice/pull/358) · [Runtime and display #359](https://github.com/kitepon/Lattice/pull/359) · [Store #360](https://github.com/kitepon/Lattice/pull/360) · [Plan #361](https://github.com/kitepon/Lattice/pull/361)

## 0.124.2 — 2026-12-12

Fix `plan create` failing permanently on charts that already hold 256 plans, and leftover plan files after a failed activation. [PR #355](https://github.com/kitepon/Lattice/pull/355) · [#356](https://github.com/kitepon/Lattice/pull/356)

- Plan: `validateTodoManifest` no longer caps manifest members or repositories at 256. Closed plans stay members, so a busy chart hit the cap and every `plan create` failed with `INTERNAL_FAILURE` "import activation manifest invalid". A chart of 257+ plans now activates the next plan.
- Store: when a single-plan create fails after the pre-activation rename but before the manifest is written (manifest validation or the new `manifest_built` protocol stage), the renamed `plans/<key>/v<n>` bytes and staging are removed, so a retry with the same key succeeds instead of returning `REVISION_CONFLICT` `revision_bytes_conflict`. The cross-plan path is unchanged.

## 0.124.1 — 2026-12-09

Fix detached MCP daemon startup contention false-alarm reporting and concurrent automatic runtime-error report 429s. [PR #352](https://github.com/kitepon/Lattice/pull/352) · [#353](https://github.com/kitepon/Lattice/pull/353)

- Runtime error reporting: `reportRuntimeErrors({ auto: true })` now acquires `acquireRuntimeLifecycleLock` on `runtime-errors-delivery.json.lock`, rechecks pacing under the lock, and writes `last_attempt_at` right before POST so concurrent CLI processes return `throttled` (`auto_report_in_progress`) instead of hitting BugHub's 1-req/min rate limit with HTTP 429. Manual `report` and `reporting verify` remain on-demand.
- Sensor MCP daemon: `Daemon.start()` now returns `{ skipped }` on expected contention (occupied writer lock, active rebuild, or lost lock election before binding) after cleaning up its own lockfile, and `MCPServer.startDaemonProcess()` exits 0 instead of throwing a false HIGH `LATTICE.MCP_SERVER_FAILED` report.

## 0.124.0 — 2026-12-08

Add `--host antigravity` and `--host grok` to `lattice hooks` (`install|status|uninstall|emit`) and wire `grok` hooks in `lattice setup`. [PR #345](https://github.com/kitepon/Lattice/pull/345)

- Hooks (`antigravity`): `install|status|uninstall` manage top-level group `"lattice"` / flat `PreInvocation` in `~/.gemini/config/hooks.json` while preserving other product groups; `emit --host antigravity` reads `conversationId`/`cwd` (`workspacePaths[0]`)/`lastUserInput`/`invocationNum`, gates on `invocationNum === 0`, and writes strict `PreInvocationHookResult` JSON (`{}` when silent).
- Hooks & setup (`grok`): `install|status|uninstall|emit` manage `~/.grok/hooks/lattice.json` (`GROK_HOME` respected) on `UserPromptSubmit` with Claude-style nested handlers, and `lattice setup --host grok` now wires hooks on POSIX (Windows stays `HOST_PLATFORM_UNSUPPORTED`). Note: `grok 1.0.106` currently discards stdout/`additionalContext` of allowing `UserPromptSubmit` hooks (no error/block); when `[compat.claude] hooks` is enabled and both hooks fire, existing `session_id × repo` `.claim`/`.shown` deduplication keeps sensor notices single-fire.

## 0.123.0 — 2026-12-08

Add `lattice todo update` to update a pending task's `title` and/or `design_memo` without retiring and recreating downstream chains. [PR #343](https://github.com/kitepon/Lattice/pull/343)

- Plan: `lattice todo update --plan <key> --task <id> [--title <text>] [--design-memo <text>] --reason <text> [--json]` updates a pending task in place via a light plan revision that carries other tasks, edges, connections, witness declarations, and in-progress actors.
- Works on both plain and backchain-bound plans while preserving the binding so subsequent `plan backchain --draft` calls remain valid. Refuses non-pending tasks (`todo_update_requires_pending`), empty/missing field changes (`todo_update_requires_field`), or missing `--reason`.

## 0.122.5 — 2026-12-08

Fix `.write.lock` self-contention when `plan backchain --draft` adds multiple steps declaring `owns`/`reads` in one call. [PR #341](https://github.com/kitepon/Lattice/pull/341)

- Plan: `plan backchain --draft` now runs `declareOnAdd` sequentially over newly added steps instead of `Promise.all`, preventing sibling tasks in the same call from colliding on `relations/<plan>/.write.lock` with `STORE_WRITE_CONFLICT` (`store_locked`).

## 0.122.4 — 2026-12-06

Expose each plan's original creator (`created_by`) on compact/open display reads so host phase-close (`audit_pending`) prompts target the plan creator rather than a worker who revised or started first. [PR #338](https://github.com/kitepon/Lattice/pull/338) · [#339](https://github.com/kitepon/Lattice/pull/339)

- Store: new `readTodoPlanCreatedBy({ repoRoot, member })` port returns `{ at, agent }` from the first version's `plan_genesis` (cached per plan under `.lattice/generated/store-plan-created-by/`), or `null` when v1 has no `plan_genesis` or the chain cannot reach v1.
- Display read (`todo display read --compact` / `--open`): each verified member in `store.members[]` now carries `created_by: { at, agent } | null` (kept whole by `--open`; `activity.first` and unverified raw members unchanged).

## 0.122.3 — 2026-12-06

Final phase-3 narrow-recheck fix (`SEC-163 v3`). [PR #336](https://github.com/kitepon/Lattice/pull/336)

- Public hub (`SEC-163 v3`): `POST /__lattice/hub/register` now returns `403 BRIDGE_HUB_REGISTER_SOURCE_NOT_ALLOWED` before reading the body when any forwarding header (`Forwarded`, `X-Forwarded-For`, `X-Real-IP`, `CF-Connecting-IP`) is present, unless `LATTICE_HUB_REGISTER_FROM=any`. Direct loopback and LAN bridges send none of these headers; operators taking registrations through a reverse proxy must set `LATTICE_HUB_REGISTER_FROM=any` and keep registration off the public side.
- Public hub: `Object.prototype` member names as `terminal_id` (e.g. `constructor`) are handled with `Object.hasOwn` instead of throwing HTTP 500.

## 0.122.2 — 2026-12-06

Security fixes from the comprehensive audit phase 3 (`SEC-163`–`SEC-169`), stale-reference chart display fix, and setup/bridge hardening. [PR #329](https://github.com/kitepon/Lattice/pull/329) · [#330](https://github.com/kitepon/Lattice/pull/330) · [#331](https://github.com/kitepon/Lattice/pull/331) · [#332](https://github.com/kitepon/Lattice/pull/332) · [#333](https://github.com/kitepon/Lattice/pull/333) · [#334](https://github.com/kitepon/Lattice/pull/334)

- Public hub (`SEC-163`): issues a per-terminal registration secret once at first registration (stored 0600 by the bridge) and requires it for every later registration, heartbeat and `adopt`; caps registry total/per-terminal/per-address entries (`429 BRIDGE_HUB_REGISTRY_FULL`); caches registry parse by file identity. Upgrade bridges before the hub.
- Public hub (`SEC-163`): `POST /__lattice/hub/register` now accepts only loopback source addresses by default (`403 BRIDGE_HUB_REGISTER_SOURCE_NOT_ALLOWED`). Operators accepting LAN or wider registrations set `LATTICE_HUB_REGISTER_FROM=private` or `any`.
- Dashboard and bridge (`SEC-164`, `SEC-168`): dashboard checks loopback `Host` (own port) and `Origin`; Windows `POST /__lattice/shutdown` requires a per-daemon 0600 secret; bridge forwards `GET`/`HEAD` only, denies `/__lattice/*` internal paths, drops non-`public-hub` `x-lattice-surface`, and compares the bridge health instance token in constant time; English view trim is linear; `.lattice-setup.lock` records owner pid and timestamp for stale recovery.
- Chart viewer: a verified chart with a stale `narrative_ref` renders as an unverified page with a banner instead of HTTP 500 raw JSON.
- Store (`SEC-169`): `--commit-store` transactions hold Store write locks through rollback/commit so concurrent plain writes wait instead of being restored away.
- Sensor (`SEC-165`, `SEC-166`, `SEC-167`): exclusive (`wx`) temp/probe/lock writes; indexing enforces realpath containment inside the project root by default (`LATTICE_SENSOR_FOLLOW_EXTERNAL_LINKS=1` opts in); MCP proxy checks socket owner uid before attaching and falls back to in-process mode otherwise.

## 0.122.1 — 2026-12-06

Fixes from the comprehensive audit's phase-2 usability re-check. [PR #326](https://github.com/kitepon/Lattice/pull/326)

- Public hub: when a project's terminal cannot be reached (504 connect/headers timeout, 502 refused), a browser gets the same branded page as an unknown or offline project, with a plain sentence and links back; API clients keep the JSON. Live streams that lose their terminal are still only closed.
- Public hub: notice pages follow `/en/` and `?lang=en` (English text, `lang="en"`, English links).

## 0.122.0 — 2026-12-06

Performance fixes from the comprehensive audit phase 2 (each measured before and after with the audit's method), and the phase-1 wording fix. [PR #309](https://github.com/kitepon/Lattice/pull/309) · [#310](https://github.com/kitepon/Lattice/pull/310) · [#311](https://github.com/kitepon/Lattice/pull/311) · [#312](https://github.com/kitepon/Lattice/pull/312) · [#313](https://github.com/kitepon/Lattice/pull/313) · [#314](https://github.com/kitepon/Lattice/pull/314) · [#315](https://github.com/kitepon/Lattice/pull/315) · [#316](https://github.com/kitepon/Lattice/pull/316) · [#317](https://github.com/kitepon/Lattice/pull/317) · [#318](https://github.com/kitepon/Lattice/pull/318) · [#319](https://github.com/kitepon/Lattice/pull/319) · [#320](https://github.com/kitepon/Lattice/pull/320) · [#321](https://github.com/kitepon/Lattice/pull/321) · [#322](https://github.com/kitepon/Lattice/pull/322) · [#323](https://github.com/kitepon/Lattice/pull/323) · [#324](https://github.com/kitepon/Lattice/pull/324)

- Chart viewer: one render shared by tabs that reload together, gzip pages, a hidden tab pauses live updates (「進捗: 一時停止」) and reloads on return if the chart moved; the live head is rebuilt only when its inputs move; render no longer rebuilds readiness per task (1,110 tasks: 1.48 s -> 0.28 s); layout no longer near-quadratic; note projection linear in notes (5,000 notes: 63 s -> 2.3 s).
- Public hub: a terminal that went away answers 504 after 3 s (connect) or 30 s (no headers) instead of hanging about 2 minutes; live streams are never cut.
- Plan revise writes history notes in one batch (200 titles: 18.1 s -> 1.0 s) through the new Store port `appendTodoNotes`; plan canonicalisation and tree projection are faster on large plans.
- Store: `--commit-store` no longer copies the store per write (400 MB: 1.7 s -> 0.13 s); cross-chart reads of long chains are faster.
- Runtime: the scripted driver polls less (CPU 5% -> 1.4%); lifecycle locks cache the own process identity and back off while waiting.
- Code graph: seam closure starts the sensor far fewer times (24 s -> 3.8 s); MCP cancellation answers queued calls at once; the sensor no longer relaunches itself per call.
- Dashboard: an idle dashboard no longer rewrites its record every second; the start notice prints after the write. CLI start loads gantt modules only when needed.
- Viewer, hub and README top use the user's words instead of internal terms (phase states, seam reasons, ready frontier); hub cards no longer show the terminal id.

## 0.121.0 — 2026-12-05

Usability fixes from the comprehensive audit phase 1, with the Owner's rulings on the findings that change the product. [PR #302](https://github.com/kitepon/Lattice/pull/302) · [PR #303](https://github.com/kitepon/Lattice/pull/303) · [PR #304](https://github.com/kitepon/Lattice/pull/304) · [PR #305](https://github.com/kitepon/Lattice/pull/305) · [PR #306](https://github.com/kitepon/Lattice/pull/306) · [PR #307](https://github.com/kitepon/Lattice/pull/307)

- README.ja.md has Install and Quick start sections that run `lattice setup`, states the supported Node range, and says the `--template` output needs each design memo before it can be created. README.md setup text is in English.
- When a command starts the dashboard, it says so in one line on stderr (what started, its URL, how to stop it); `todo dashboard ensure --json` carries it in `activity.notice`. New `lattice todo dashboard stop` stops the dashboard and its supervisor; the next chart write starts it again.
- The local viewer calls the chart 「工程表」 and no longer shows kitepon.dev text; the public hub keeps its wording by marking the requests it forwards (`x-lattice-surface: public-hub`). Update the hub before the terminals that publish to it.
- The chart viewer can be shown in English with `?lang=en`; the hub's English page links to it. The selected task is kept in the URL (`#task=<plan>/<task>`) and restored on reload.
- Hub: unknown addresses and projects return a branded page with links for browsers (JSON for API clients); phone-width toolbar wraps; touch targets are at least 44 px; contrast fixes; text at 200% keeps the chart usable. A project with no plan shows a first-step message, and an unregistered project is named after its folder.
- On Windows without WSL, the hook setup result gives the reason and where hooks work (WSL2, macOS, Linux).
- An audit finding always names whom to report to: the chart creator, else the agent that made the plan.
- `lattice status` no longer suggests `--parallel-frontier` to start ready work.
- `plan backchain --draft` can place a step before a task that a light edit added to a bound plan.

## 0.120.0 — 2026-12-05

A task that another chart waits on now writes the result into the waiting task at the moment it changes, so a waiting task never stays blocked because the target chart cannot be read, and its lane is told. [PR #298](https://github.com/kitepon/Lattice/pull/298) · [PR #299](https://github.com/kitepon/Lattice/pull/299) · [PR #300](https://github.com/kitepon/Lattice/pull/300) · [connection push](docs/architecture/dfd-connect.md) · [notices](docs/architecture/dfd-done-notice.md)

- When a task finishes, every task on any chart with a task 接続 to it gets the connection settled (evidence = the done event). When the task is retired, removed from its plan, changed (title, done condition, lane or split) or reopened, the connection is removed from each waiting task with the reason recorded (`target_retired`, `target_removed`, `target_content_changed`, `target_reopened`), so the waiting task can start even if nobody acts on the notice.
- The changing command's result lists `connections` (`applied`, `already`, `no_edge`, `failed` with reason) and returns one `connection_settled` or `connection_removed` notice per waiting task, plus its startable notice when it became startable. A locked, unwritable or unreadable waiting chart is reported as `failed` and never fails the command. Read-time judgment remains only as the fallback for connections no push ended.
- Host change: the host decides per waiting chart whether to deliver `connection_settled` / `connection_removed` notices to the lane at once (BellTeam: when the chart's 1-minute reminder is off).

## 0.119.1 — 2026-12-05

- `plan backchain --draft` with a goal creates the chart when it does not exist yet, as `plan create` does, so a new chart can start from the goal side through the seat tool. [PR #296](https://github.com/kitepon/Lattice/pull/296)

## 0.119.0 — 2026-12-05

Tasks join the goal chain when they are added, and the open part of every chart is audited on each write. [PR #293](https://github.com/kitepon/Lattice/pull/293) · [PR #294](https://github.com/kitepon/Lattice/pull/294) · [plan draft contract](docs/architecture/dfd-plan-draft.md) · [audit notices](docs/architecture/dfd-finding-handoff.md)

- `todo add` is retired and returns `INPUT_INVALID/todo_add_retired` with the draft route as `next_action`. Add tasks with `lattice plan backchain --template --plan <key> --json` and `--draft <file>`. A draft step keeps every former `todo add` field (lane, phase, design memo, done condition, reason, owns/reads, after, several before tasks), and its result lists the tasks already feeding each before task so a duplicate addition is visible.
- Every chart write audits the open trees only (trees with an unfinished task; closed trees stay in history). Findings `unused_output`, `duplicate_result` and `goal_not_declared` become notices of kind `audit_finding`, addressed only to the flagged task's lane, returned in the write result's `notices`, listed by `todo notice list` and acknowledged with `todo notice ack`. The summary asks the task owner to report to the chart owner. Startable notices now carry `kind: "startable"`. Findings are advisory and never block a write; nothing is deleted by the machine. Measured overhead on a synthetic chart of 4,600 tasks: 0-185 ms per write.
- Host change: the BellTeam notice relay must deliver `audit_finding` notices to the lane, not only to waiting Bots, and seats must add tasks through the draft.

## 0.118.1 — 2026-12-03

- The public hub removes terminal registrations at startup and during a 30-second sweep once 120 seconds have passed since the last heartbeat. A returning terminal restores its route through its next heartbeat. [PR #290](https://github.com/kitepon/Lattice/pull/290)
- A hub operator can set `LATTICE_HUB_READ_ONLY_HOSTS` to serve public charts and events on those hostnames while keeping publisher registration on the configured private hostname. [Hub data flow](https://github.com/kitepon/Lattice/blob/main/docs/architecture/dfd-bridge-persistence.md#public-and-publishing-hostnames)
- Document the five internal module owners and the BellTeam integration port. [PR #289](https://github.com/kitepon/Lattice/pull/289)

## 0.118.0 — 2026-12-01

Plan findings now tell the author which tasks to bring to the chart representative, why they were flagged, and what change to propose. [PR #287](https://github.com/kitepon/Lattice/pull/287) · [CLI contract](docs/architecture/dfd-finding-handoff.md)

- Draft preview and publication name the affected tasks. Ordinary plan edits return advice when they cut off work from the plan's goals. The representative is the recorded chart creator, with a lookup prompt when the identity is unavailable.
- `todo done` can point to a pending task with the same declared capability and acceptance as the completed task. The advisory includes evidence from the committed completion for comparing scope. Editing and completion remain available, and the author makes the handoff.

## 0.117.0 — 2026-12-01

Build a plan from the goal side, or start at the downstream end of an existing branch and add the predecessors it needs. [PR #285](https://github.com/kitepon/Lattice/pull/285), [plan draft contract](docs/architecture/dfd-plan-draft.md).

- `lattice plan backchain --template [--plan <key>]` shows the draft format. Pass the draft as `--input <file>` or `--draft <file>`, with optional `--dry-run` to inspect the changes before publishing. The same `--input` works for finished backchains and the seat's structured JSON input.
- Draft findings flag unused outputs, matching declared results, and referenced or missing observations. An existing join keeps the branch it still uses. Findings are advisory. `plan show` includes the recorded goal when one is available.

## 0.116.0 — 2026-11-28

大きな計画で工程を見る・始める・メモを読み書きする時間を、版の数に比例しないようにし、BugHub への故障報告を認証仲介の鍵で署名するようにした版（ルドミラ #281・#282、トーブ #283、計画 `lattice-pending-hidden-20261128`・`lattice-added-creator-20261128`・`lattice-bughub-es256-20261128`）。ホストへの変更：計画を作った時からある工程にも `added` に計画の作成者が入る（`null` は記録が読めない時だけ）。版を上げた後の最初の `todo show` と表示の読み出しは、大きな計画で一度だけ時間がかかる（bellteam-dev-added の写しで約26秒、その後は約1秒）。故障報告を送る端末は `runtime-errors reporting enable --key-id … -- <signer argv>` で署名者を設定するまで送らない（`signer_missing`）。

- Note context (w2, Ludmila #282): note targets resolve from a sparse lineage (only the task_migration moves that rename or remove a task) kept in the derived cache `.lattice/generated/store-note-lineage/<plan>.json` (written only for chains of 32+ versions; a miss re-reads, a failed write never fails the read). `appendNote` reads and projects once. Output byte-identical. bellteam-dev-added copy (4,204 versions): `todo show` 17 s / 1.6 GB -> 1.1 s / 0.31 GB warm; `todo note list --task` 19 s -> 1.2-2.1 s; `todo note --task` 26 s -> 1.3-1.5 s. First read after install pays one chain read per big plan.
- Display read (a1, Ludmila #281): a task that came with `plan create` gets `added` = the plan's first version `{at, agent}` (the plan creator); derived cache `lattice.todo_task_added_cache.v2` (old v1 caches are rebuilt). `activity.tasks[]` therefore lists every task (`changed_at` = add time when no journal event). bellteam copy: `--open` size unchanged (730,088 bytes), `--compact` +4.4 KB.
- Runtime error reports (e2, Tobe #283, ADR 0207): `runtime-errors report` signs `BugHub-ES256` through a configured signer command (`signer: {key_id, command, cwd}` in runtime-error-reporting.json, set by `reporting enable --key-id <id> [--signer-cwd <dir>] [--url <url>] -- <argv...>`); the input `<ts>\n<sha256 hex of body>` is fed from a file in the store folder; the 200 receipt must carry `sig_alg: ES256` and verify against BugHub's response key. The HMAC path and the product-credentials file are gone. A signer failure keeps the records and retries like a failed send. `status` reports `signer` and `key_id` instead of `credential`.

## 0.115.0 — 2026-11-28

接続先が終わる・取り下げられる・消える・再開した時に待ちをその場で判定し直し、待っている工程を一覧で返し、工程を足した人を表示の読み出しに載せた版（アリス #276・#278、ルドミラ #274・#277、計画 `lattice-connect-rejudge-20261128`。図は `dfd-connect.md`・`dfd-store-display-read.md`）。ホストへの変更：接続の `state` に `gone` が加わり、retired の相手は `settled` ではなく `gone/target_retired` と読める（待ちの判定は変わらない）。表示の読み出し `--compact`/`--open` の `activity.tasks[]` に `added` が加わる。版を上げた後の最初の表示の読み出しは、大きな計画で一度だけ数秒かかる（作り置きを作るため）。

- 接続 (n2, Alice): a 接続's state is `open|settled|gone` with `state_reason`. A target that is retired, or missing from a readable chart, or a schedule removed with `connect condition remove`, is `gone`; a missing target no longer blocks (as in-chart); an unreadable chart stays open and named. Task 接続 also carry `changed` (the target's latest event) and `target_content_digest` (sha256 of title, done condition, lane and split mark).
- `todo waiters [--plan] [--task] [--open]`, and `waiters` / `waiters_unread` in `todo show`, `todo display read` and the `done|retire|reopen` result: who waits on a task through 接続 from other charts and projects (read through the Store's outgoing-connections reader, no replay of the other charts).
- Display read (n3, Alice; Store reader `readTodoTaskAdded`, Ludmila): each `activity.tasks[]` entry of `todo display read --compact` / `--open` carries `added: {at, agent} | null` (who added the task by `todo add` or a revision; `null` when it came with `plan create`), and a task with an add record but no journal event is listed too; `todo show` carries `task.added`. The Store derives it from the version chain once per plan and keeps a derived cache (bellteam-dev-added: ~9 s on the first read after install, then 4-17 ms).
- K1/K2 chart tokens also move when a cross-chart 接続 at the chart's border changes (target done/retired/reopened/revised/renamed/gone; a waiter appears or goes). A chart with no cross-chart 接続 keeps its token.
## 0.114.4 — 2026-11-27

`todo dashboard ensure` が、古い記録のプロセス番号が別のユーザーに使われている時に落ちていた不具合を直した版（#271、BugHub `92b367ad`）。ホストへの変更：無し。

- Dashboard (スノーホワイト, BugHub `factory::mac-kite::lattice::92b367ad`, 計画 `lattice-bughub-dashboard-eperm-20261127`)：`todo dashboard ensure` が、古い画面の記録に残ったプロセス番号を確かめる時、その番号が別のユーザー（再起動後の root のプロセスなど）に使われていると `kill EPERM` で型の外へ落ちていた。別のユーザーのプロセスは自分の画面のものではないので、無いものとして扱う（`observeDashboardProcess`・登録簿の生存確認・記録の書きかけ掃除）。ホストへの変更：無し。

## 0.114.3 — 2026-11-26

BellTeam のコード工程表が止まったまま戻らなかった不具合を直した版（アリス #269、計画 `lattice-chart-edit-slow-20261126` の e5）。ホストへの変更：無し。止まっていた工程表は、この版の最初の sync で最新へ進む。

- `lattice chart repo sync` (K7, アリス, 計画 `lattice-chart-edit-slow-20261126` の e5)：自分の `checkout -B <branch> <tip>` が、index と work tree を書いたあと HEAD を動かす前に止まると、以後の sync が全部 `dirty` を返して動かなくなっていた（BellTeam のコード工程表が 11/23 から止まった原因）。HEAD が `accepted_tip` で、記録済みの `FETCH_HEAD` がその子孫で、index と work tree が `FETCH_HEAD` の木と同じ時だけ、それは編集ではなく止まった切り替えなので、最後まで済ませて通常どおり続ける。それ以外の tracked の変更は今までどおり `dirty` で、何も動かさない。ホストへの変更：無し。

## 0.114.2 — 2026-11-26

計画をまたぐつながりを、元の計画全体ではなく元の作業に結び付けた版（ルドミラ #267、ADR 0206、計画 `lattice-seat-cost-20261126` の s7）。ホストへの変更：読む席と BellTeam 本体を一緒にこの版へ上げる。古い CLI は新しいつながりを `binding_stale` の所見として見せる（割り当ては止めない）。

- Store：BellTeam の工程表の写しで、`bellteam-dev-added` に `todo add` するたびに `bellteam-dev` / `-3` へ 24 件書いていた記録が、初回の一度だけの変換（16 件）の後は 0 件になった。
- Store (s7, Ludmila, ADR 0206): a cross-plan edge into a plan of the same project is pinned to its source task (`expected_topology_digest` = digest of `{project_id, plan_key, task_id}`, no schema change), not to the source plan's whole topology. A revision that does not rename or remove the source task writes nothing into the owner chains (it used to write 2 events per edge on every revision: bellteam-dev / -3 hold 20,324 / 10,914 events for 7 / 5 edges). A renamed or removed task is repaired from the revision's own `task_migration` as before; existing topology-pinned edges stay readable and are converted once on their next repair; sealed events are not rewritten. Older CLIs read the chain but see a task pin as a `binding_stale` finding (never stops dispatch): upgrade the seats.

## 0.114.1 — 2026-11-26

工程表の読み取りで、確定済みの記録を毎回検証し直さなくした版（ルドミラ #264、計画 `lattice-seat-cost-20261126` の s5）。ホストへの変更：無し。形式も CLI も変えない。

- Store：BellTeam の工程表の写しで、`todo status` が 1.3 秒から 0.6 秒、`todo display read --open` が 1.8 秒から 0.55 秒になった（変わった直後の最初の読みは 2.7 秒から 1.2 秒）。検証済みの記録の印は `.lattice/generated/store-verified/receipts.json` に置く派生物で、無い・読めない・合わない時は今まで通り全部検証する。`todo verify` は使わない。
- Store (s5, Ludmila): a verified read (`todo status`, `todo display read`) no longer re-validates every sealed byte in every process. A derived file `.lattice/generated/store-verified/receipts.json` remembers which exact bytes (sha256 + mode + validator-code fingerprint) were already validated; a missing or mismatching file is a cache miss and the read validates in full. `display read` no longer reads and re-digests the whole checkpoint to compare its source (a small `last-verified.head.json` carries it), no longer deep-copies the view, and serializes the checkpoint once; `replay` no longer scans a genesis migration per task. No format or CLI change; `todo verify` is unchanged. bellteam copy: `todo status` 1.3 s -> 0.6 s, `display read --open` 1.8 s -> 0.55 s (1.2 s for the first read after a change, 2.7 s before).

## 0.114.0 — 2026-11-26

席ごとの負荷を下げた版（計画 `lattice-seat-cost-20261126`、2026-11-26 に BellTeam のコンテナが 20 GiB の上限に達した件）。ホストへの変更：`--open` の読取は `lattice.todo_display_open_result.v2` を読む。`lattice-mcp` の呼び方は変わらない。

- `lattice-mcp`（ネヴェ #261）：共有 daemon へ中継するだけの会話でも sensor 全体を読み込み、生存を見張る `node -e` を別に起こしていた。中継・daemon・直接のどれで動くかを軽い部品だけで決め、engine などはそのモードで要る時だけ読み込む。中継だけの会話は見張りの process を起こさない（daemon が起きずに会話の中で直接動く時は、今まで通り見張る。Windows は daemon につながるまでの間だけ見張る）。Linux の測定：一つの中継の会話が 91.7 MB と 43.3 MB の 2 process から、約 68 MB の 1 process になった。図は `docs/architecture/dfd-mcp-thin-proxy.md`。
- `lattice-mcp` の起動記録（ネヴェ #263）：記録は累積 64 枠で、枠は空かない。64 枠がすべて埋まっている時は、記録用の worker（約 12 MB）を起こさない。空きがあれば今まで通り記録する。中継の会話は約 59 MB になった。

ホスト向けに、`--open` の読取を軽くした（アリス、計画 `lattice-seat-cost-20261126` の C1）。ホストへの変更：`lattice.todo_display_open_result.v2` を読む。`next_ready` があれば `todo status` を別に呼ばなくてよい（無い古い版では今まで通り `todo status`）。

- `lattice todo display read --json --open` の schema を `lattice.todo_display_open_result.v2` にした。各 `store.members[]` は `revision`（終わった木も含む計画の全体）を持たない。検証済みの member（`tasks` がある）は `snapshot`（`tasks` と同じ状態）も持たない。検証できていない生の member は、これまで通り絞った `snapshot` を持つ。
- 新しい最上位の `next_ready`：`state` が `verified` の時は `todo status --json` の `next_ready` と同じ一覧を、同じ検証済みの読みから返す（Store の検証も process も一回で済む）。各要素は `todo status` と同じ `{plan_key, task_id, label, done_condition}`。それ以外の `state` は `null`。
- `state`、`store`、`verified_at`、`source`、`inconsistency`、`dropped_members`、`closed`、`external_tasks`、`connections`、`trees` は変えない。`--compact`（v1）と Lattice の gantt も変えない。
- 測定（合成した 2,901 工程の計画、`todo add` で改訂を一回足した後、`--open`）：1,955,562 バイト → 11,144 バイト。
- 試験：`next_ready` が `todo status` の `next_ready` と等しいこと（単独の計画、別の工程表の先行工程を待つ計画）。検証できていない読みでは `null` で、生の member が `snapshot` を残すこと。

## 0.113.2 — 2026-11-20

大きな計画を一回読むだけで数百 MB と数秒かかっていたのを減らした版（ルドミラ #259）。ホストへの変更：無し。形式は変えない。

- Store：一回の読みが、工程の改訂を重ねた計画（BellTeam の`bellteam-dev-added`、改訂 1,649 件）で 450〜560 MB と数秒かかっていた（m1、ルドミラ、フローラの a466）。調整方式の宣言が 975 改訂前にあると、読みが過去の改訂ぜんぶの`compact.json.gz`を開いていた。ホストへの変更：無し（形式は変えない）。改訂が、宣言を新しい版の記録へ一件だけ引き継ぐ（作者・時刻・理由はそのまま）ので、読みは新しい版だけで済む。古い改訂の記録は、三つの digest だけを覚えて、全体は覚えない。まだ宣言を持たない版は、`todo independence mode`で宣言し直すか、次の改訂で引き継がれるまで、今までどおり遡る。本番の複製で`session-context`が 454 MB・2.8 秒から 234 MB・0.9 秒になった。

## 0.113.1 — 2026-11-20

大きな計画に工程を足すと、project 全体の Store が読めなくなる障害を直した版（ルドミラ #257）。ホストへの変更：この版に上げる。止まった Store はファイルを直さずに読める。

- Store：`todo add`で作る改訂の最初の記録（genesis）が 1 MiB を超えると、書いた直後からその計画を含む project 全体が`STORE_CORRUPT`/`journal_segment_limit_exceeded`で読めなくなっていた。BellTeam の`bellteam-dev-added`（工程 1,383 件）で 2026-11-20 01:27 JST から全席の読み書きが止まった（g1、ルドミラ）。ホストへの変更：この版に上げる。書いた 1 件だけの genesis の記録は 8 MiB（`snapshotBytes`）まで読める。ほかの記録は従来どおり 1 MiB。次の記録を足すと、その genesis は単独で`journal/sealed/`へ封じられる。8 MiB を超える genesis は書く前に`STORE_WRITE_REFUSED`/`revision_genesis_exceeds_limit`で断る。止まった store は、ファイルを直さずこの版で読める。0.113.0 以前の CLI は、その版を読めないままなので、その計画を読む席は上げる。

## 0.113.0 — 2026-11-19

ホスト向けに、まだ終わっていない木だけを読む方法と、終わった木の工程をページで読む方法を足した版（アリス #255）。ホストへの変更：新しい読み取りを使う時だけ、呼び出しを替える。

- 0.112.0 の `--compact` でも、終わった工程は題名と設計メモが残るので、終わった木が増えるたびに大きくなる。BellTeam の画面の木・担当・件数は、まだ終わっていない木しか使わない。
- `lattice todo display read --json --open`（`lattice.todo_display_open_result.v1`）を足した。`--compact` を含み、工程ごとの一覧を、まだ終わっていない木（`trees` の `finished < total`）の工程だけに絞る。省いた分は `closed: {trees, tasks}` で数だけ返す。どの木が終わったかは、同じ結果の `trees` だけで決める。
- `lattice todo display history --json [--limit N] [--before <cursor>]`（`lattice.todo_display_history_result.v1`）を足した。終わった木の工程を、終わった時刻の新しい順に1ページ返す。既定は50件、最大500件。続きは `next_cursor` を `--before` に渡して読む。読めない cursor と正でない limit は `INVALID_ARGUMENTS`。
- 一つの工程は必ず一つの木に入る。終わった木は、工程の `todo reopen` か、新しい線でまだ終わっていない工程とつながると開き直る。木の名前（`tree_id`）は中で一番若い工程なので、二つの木がつながると変わることがある。
- 試験：`--open` には終わった木の工程が一つも無く、`closed` が `trees` と合うこと。`todo reopen` でその木が戻ること。history のページが、終わった工程を一度ずつ順に全部返し、limit を超えないこと。

## 0.112.0 — 2026-11-19

ホスト向けに、大きさが工程の数で決まる表示読み取りを足した版（アリス #253）。ホストへの変更：新しい読み取りを使う時だけ、呼び出しに `--compact` を足す。

- BellTeam の工程表の `lattice todo display read --json` が 17.5MB になり、BellTeam の画面の上限 16MiB を超えた。全部の計画の journal と plan_scoped の出来事（メモの本文・証拠・関数の申告）を丸ごと載せていて、出来事が増えるたびに大きくなっていた。
- `lattice todo display read --json --compact` を足した。schema は `lattice.todo_display_compact_result.v1`。外枠と state の決まりは今の読み取りと同じ。各計画の `journal` と `plan_scoped` の代わりに、次の二つを載せる。
  - `activity`：最初の出来事（時刻と担当）、最後の出来事の時刻、工程ごとの最後に動いた時刻と最後の着手（時刻と担当）
  - `cross_plan_dependencies`：今も生きている計画間の線
- 大きさは工程の数と生きた線の数で決まる。メモ・証拠・申告・繰り返しの出来事では大きくならない。
- `--compact` を付けない読み取りは変えていない。Lattice 自身のガントはこちらを使う。
- 試験：ホストが使う欄が全部、今の読み取りと同じ値になること。メモ・取り下げ・着手を5回重ねると、今の読み取りは 5KB を超えて大きくなり、`--compact` の方は 400 バイト未満しか増えないこと。

## 0.111.5 — 2026-11-18

picomatch を依存から外した版（CVE-2026-112366、BugHub CaseGroup::84a09cc7、ネヴェ #251）。ホストへの変更：無し。

- picomatch の 4.0.7 以下には ReDoS があり、直った版がまだ出ていない。0.111.3 では唯一の呼び出しに `noextglob:true` を付けて塞いでいたが、依存は残っていた。
- Cargo.toml の workspace members の照合（`sensor/src/resolution/frameworks/cargo-workspace.ts`）を、Cargo の書き方（`?`・`*`・`**`・`[...]`・`[!...]`）だけを扱う自前の照合に置き換えた。正規表現は作らず、照合の手間は名前の長さに比例する。波括弧と extglob は Cargo と同じく文字として扱う。
- picomatch を本体と sensor の依存から、`@types/picomatch` を sensor の開発用の依存から外した。`npm ls picomatch --omit=dev` は本体と sensor のどちらでも空。
- 試験：`crates/*`、`crates/**`、`**/deep`、`?`、`[...]`、`[!...]`、文字としての波括弧、`*a*a…c` と `+(*a)` がすぐ返ること。

## 0.111.4 — 2026-11-18

0.111.3 の続き：場所を指定して呼ぶ読み取り専用の分身でも、書き込めない索引を読める版（ネヴェ #249）。ホストへの変更：無し。

- 0.111.3 までの読み取り専用への切り替えは、サーバーを索引のフォルダの中で起こした時（既定のプロジェクト）だけだった。BellTeam の読み取り専用の分身には既定の索引が無く、いつも `projectPath` で呼ぶ。その場合は読み書きで開いてしまい、`PRAGMA journal_mode = WAL` が毎回「attempt to write a readonly database」で失敗した。
- 書き込めないプロジェクト（EPERM/EACCES/EROFS）を `projectPath` で指定された時は、`ToolHandler`（問い合わせ用のワーカーの中も）とエンジンのプロジェクト管理が `{ readOnly: true }` で開く。見張りと同期はしない。新しい拒否と再試行は足していない。
- 試験：本物の `serve --mcp` を索引の外で起こし、sensor.db 444・索引フォルダ 555 の索引を `projectPath` だけで呼ぶ。status と explore が答え、フォルダの中身は変わらない。macOS の CI では `sandbox-exec` の下でも動かす。

## 0.111.3 — 2026-11-18

0.111.2 の続き：macOS の書き込み禁止の下でも読める版（ネヴェ #247）。ホストへの変更：無し。

- 0.111.2 は Linux の書き込み禁止（SQLITE_READONLY）だけを読み替えていた。macOS の `sandbox-exec deny file-write*` では、読むだけの接続の最初の読みが SQLITE_CANTOPEN（「unable to open database file」）になり、mac-kite では読めなかった。主のエラー番号が 8 か 14 の時は、`immutable=1` で開き直す。それ以外（壊れ・使用中・ロック）はそのまま返す。開き直しも失敗したら、元のエラーを返す。
- 試験：macOS の CI で、本物の `serve --mcp` を `/usr/bin/sandbox-exec` の書き込み禁止の下で動かす。

## 0.111.2 — 2026-11-18

書き込めないプロジェクトでもコードの道具が読むだけで動く版（BugHub factory::mac-kite::lattice::aa4b23b3…、lattice-bughub-mac-kite-20261118、ネヴェ #245）。ホストへの変更：無し。

- 書き込みを断られるプロジェクト（読み取り専用のマウント、Aiterm の読み取り専用の分身が使う `sandbox-exec deny file-write*`）で、`lattice-mcp` は常駐プロセスを起こさず、その場で読むだけで答える。書き込みの鍵で EPERM/EACCES/EROFS を受けたら「書き手になれない」と扱い、`LATTICE.MCP_SERVER_FAILED`（mcp.start EPERM）を記録しない。それでも起きた常駐プロセスは一行書いて 0 で終わる。
- 読むだけの接続で、WAL の付属ファイルが無く作れない時は、`immutable=1` でファイルをそのまま読む（付属ファイルが無ければ動いている書き手はいない）。
- CVE-2026-112366（picomatch の ReDoS、直った版は未公開）：Lattice で picomatch を使う唯一の所、Cargo のワークスペースの member の展開で extglob を切った（`noextglob: true`）。Cargo の glob に extglob は無い。

## 0.111.1 — 2026-11-17

申告の結果が、その担当本人に言う版（ADR 0204 §7.4、d6、アリス #243）。ホストへの変更：無し（文の欄だけ）。ベヒモスの指摘：結果の読み方を共通の規則に書くと全ての席に毎回届き、欄の名前が変わると一日で古くなる。

- `declaration.new_names` の各項目に `text`：「<path>#<name>: not in the code, recorded as a new function; if you meant <近い名前>, declare again with that name」（近い名前は有る時だけ）。打ち間違いは、ここで本人が気づく。
- `todo add`（plan の `touches` も）で申告が書かれなかった時、`declaration.next_action` に `witness declare` と同じ次の手を出す。

## 0.111.0 — 2026-11-17

関数で申告しやすくし、要らない待ちを消す版（本番の使われ方の調べ、lattice-split-exit-20261117）。本番では、別の担当どうしで両方が書く重なり 18 か所すべてで片側がファイル丸ごとの申告で、関数の単位と段階 B に入力が無かった。ホストへの変更：有り（申告の行に `new_symbols`、関係の記録に行番号の無い関数名が入る。古い席はそれを読めないので、まだ無い名前を申告する前に全ての席を上げる）。

- 分割しない時の待ち（ADR 0205 §6、e2、アリス #239）。ホストへの変更：無し。`function-split decline` と不合格の verify は、先に着手した工程とあとの工程の間に、その分割の場所で両方が書く重なりがまだ開いている時だけ前工程を足す。作業中の担当が自分の変更を関数の外へ移して申告し直していれば、待ちは入らず、あとの工程はすぐ着手できる。本番 2026-11-17 10:58〜11:02 JST、split-d1ae57e86fc5 で約 2 分の要らない待ちがあった。分割工程の手順書に一文足した。
- まだ無い関数の名前（ADR 0204 §7.2、d2、アリス #240）。ホストへの変更：有り（上記）。引けない名前があっても申告の行を書く。引けない名前は新しく足す関数として `new_symbols` に残り、結果の `declaration.new_names` に近い名前と一緒に出る（打ち間違いはここで分かる）。新しい名前は、同じファイルの同じ新しい名前とファイル丸ごとの申告とだけ重なり、もとからある関数とは重ならない。申告した時にあった名前が後で引けなくなったら、今までどおりファイル丸ごとの扱い。コードの木が無い時と Resolve が答えない時も、行を書かずにあきらめるのをやめた。`todo done S` の書き換えは今までどおり厳しく、切り出しが main に無ければ断る。
- 申告の案内（ADR 0204 §7.1、d2、アリス #240）。ホストへの変更：無し。着手の断り（`enforced_witness_undeclared`）と知らせが示す申告の命令を `--owns <path>#<function>[,...] [--reads <path>#<function>,...]` の形にした。
- ファイル丸ごとの申告の知らせ（ADR 0204 §7.3、d4 アリス #240、d3 ネヴェ #241）。ホストへの変更：無し（追加の欄だけ）。`#` の無い申告は今までどおり受け付け、関数を持つファイルなら `declaration.whole_files: [{path, access, functions, candidates, text}]` に、競合扱いになる関数の数と、工程の題と設計メモから拾った関数の候補を出す。断りも確認も無い。数は申告の Resolve の同じ処理で数える（Resolve の `files: [path]` → `{path, functions}`）。

## 0.110.2 — 2026-11-17

工程を足す時の Store の検証を一回にする版。ホストへの変更：無し（形式は変えない）。本番の Store の写しで `todo add` 5.7 秒 → 4.3 秒（ルドミラ測定）。

- Store：一つの命令の中で、同じ journal と plan/revision の bytes を一回しか検証しない（w4、ルドミラ）。ホストへの変更：無し（形式は変えない）。`todo add` は Store を約 13 回読み、そのたびに全 journal と plan-scoped chain の segment、plan.json、revision.json の canonical 確認と契約検証をやり直していた。検証は bytes だけで決まるので、process の中で、通った bytes を（sha256 と ref と読みの強さで）覚え、二回目からは JSON の解析だけにする。bytes が変われば検証し直す。BellTeam の写しで `todo add` 5.7 秒→4.3 秒（アリスの w2 の測定の続き）。

## 0.110.1 — 2026-11-17

本番の書き込みが遅い問題の直し（lattice-bellteam-write-slow-20261116）。ホストへの変更：無し（形式は変えない）。段階 B（0.110.0）をまだ入れていない席は、この版で一度に上げる。

- センサーの観測：一回の集まりの問い合わせ（申告したファイルごとの `affected`）を順に一つずつではなく、少数ずつ同時に走らせる（w3、ネヴェ、#235）。結果の順と中身は変えない。本番の Store の写しで `todo add` 20.5 秒 → 6.5〜7.4 秒（アリス測定）。
- 受け入れ：写しでの測定はルドミラ（#234）とアリス（#235 の後）。
- Store：一回の書き込みが数十秒かかる問題（w1-store-write-slow、ルドミラ）。ホストへの変更：無し（読みが履歴を検証し直さなくなるだけ。形式は変えない）。BellTeam の写し（`bellteam-dev-added` の保持版 888、note 約 1400）で測ると、`todo note` 一回が 4.4 秒、`status` が 1.9 秒で、0.106.0 と 0.109.0 は同じだった（コードの退行ではなく、保持している過去版の数に比例して増える）。時間の主因は、読みのたびに全ての保持版の `compact.json.gz`（canonical 再確認と自己ダイジェスト）と plan-scoped chain（hash chain 全検証）を検証し直していたことで、ADR 0204 の k4（読みは履歴を再検証しない）が、この二つに届いていなかった。読みでは形（shape）だけを確かめ、`todo verify` と compaction の書き手は今までどおり全部確かめる。`compact.json.gz` の読みは同じ process 内で一回に束ね、note の移行は複製しない。写しで `todo note` 4.4 秒→2.0 秒、`status` 1.9 秒→0.9 秒（五回の中央値）。

## 0.110.0 — 2026-11-17

二つの担当が同じ関数を書くとき、あとから着手する側を止め、関数を分ける工程を Lattice が足す版（ADR 0205、段階 B、請求項 5・6）。作業中の担当が分けるか決め、分けるなら切り出しを書いて `todo function-split verify` で五つの条件を調べ、通れば `[skip ci]` 付きの PR で入れて `todo done S`。分けないなら `decline`（あとの工程は先に着手した工程の後工程になる）。ホストへの変更：有り（最初の分割を書く改訂で計画が v9 になり、古い席はその Store の全ての計画を読めなくなる。分割を書く前に全ての席を 0.110.0 に上げる）。

- 受け入れ（BellTeam の写し 2,784 ファイル、HOME 隔離、他に5工程が作業中）：重ならない着手 0.22 秒、分割を足す着手 0.28 秒、加わる着手 0.27 秒（予算は今の着手 + 2 秒）。分割工程の着手（切り出しの大きさつき）1.25 秒、decline 0.34 秒。読む側は分割の前後で session-context 0.11 秒、todo show 0.17→0.20 秒。札は作業中の工程を含むメンバー全員と S に出て、decline 後は消える。二担当・三担当・decline・検証の不合格・合格して main 後の書き換えは各担当の試験が確かめている。
- 実装：ルドミラ（#228 b2）、ネヴェ（#227 b3）、アリス（#230 b4、#231 b5、#232 b6）。契約：#226、#229。

- 関数分割の札（ADR 0205、b6、アリス）。ホストへの変更：無し（追加の欄だけ）。分割が終わっていない間、分割工程 S に「関数分割」、S のメンバー全員（着手中の工程も。状態は「作業中」のまま）に「分割待ち」の札を出す。`session-context` と `todo display read` の最上位の `labels: [{plan_key, task_id, label}]`、`todo show` の `labels`（S では `split_record` も）、ガントの索引と詳細の札。`todo status --json` の形は変えない。計画が既に持っている印だけから導くので、読むファイルは増えない。ガントの描画版は v21。
- 関数を分ける工程の検証・見送り・完了（ADR 0205、b5、アリス）。ホストへの変更：無し（新しい命令だけ）。`lattice todo function-split verify --plan <key> --task <S> --commit <sha> [--base <sha>] --map <task>=<path#function>,...` が、作業者の切り出しを五つの条件（振る舞い、テスト、新しい関数が引ける、同じ行を書く担当が残らない、並列の段数が減る）で調べ、結果を S に記録する。通れば PR（`[skip ci]` 付き）をマージして `todo done S`、通らなければ自動で「分けない」に再編する。`function-split decline --reason` も同じ再編：S を閉じ、先に着手していた工程を、まだ着手していない他の工程の前工程にし、各工程に理由を書く。`todo done S` は、検証が通った記録が無ければ断り、割り当てた各メンバーの宣言の関数を新しい関数に書き換えて衝突を判定し直す（新しい関数がまだ main に無ければ断る。マージして同期してからもう一度）。S の手順書に、検証の前提を二つ足した。
- 二つの担当が同じ関数を書くとき、あとから着手する側を止めて、関数を分ける工程を足す（ADR 0205、b4、アリス）。ホストへの変更：有り（最初の分割を書く改訂で計画が v9 になる。席を上げてから）。`todo start T` が、T の開いた関係に「T も書き、別の担当の着手中の工程 U も書く関数」を見つけると、U の担当の分割工程 S（`function_split` の印つき、S は U と T の前工程）を一回の改訂で足し、T は未着手のまま `lattice.todo_start_split_result.v1` を返す。その関数にすでに開いた S があれば T はそこに加わる。読み書き、同じ担当、`--override-reason`、conversation の計画は今までどおり。S の `todo start` は、メンバー、切り出しの大きさ（`cut_cost`）、やること（分割して verify、`[skip ci]` 付きの PR、または decline）を結果に載せる。S は enforced の関門 1〜3 を通らない。
- Store：関数を分ける工程の印と検証の記録（ADR 0205 b2、ルドミラ）。ホストへの変更：有り（新しい plan の版と記録の登録）。計画の工程に `function_split`（`lattice.todo_plan.v9`、無い時は `null`）を持てるようにし、`.lattice/todo/splits/<plan_key>/<task_id>.json` に検証の結果（`lattice.todo_split_record.v1`）を置く。`recordTodoSplit` / `readTodoSplit`（鍵は書く間だけ、読みは鍵なし）。最初の分割を書く改訂までは v8 のまま。古い席は v9 の計画を読むと `UNSUPPORTED_SCHEMA`（アップグレード案内）になり、**その Store の全ての計画が読めなくなる**（BellTeam の写しで確認）。分割を書く前に、全ての席を上げる。

## 0.109.0 — 2026-11-16

工程を足すときに、その工程が変える関数を一度だけ書けるようにし、Lattice がその場で他の未完了の工程と関数単位で比べて競合を記録する版（ADR 0204、段階 A）。同じファイルでも関数が違えば衝突せず、enforced でも両方着手できる。ホストへの変更：有り（`path#function` を `--reads` に書いた計画だけ witness set が v6 になり、0.109.0 より古い席はその計画を読めない。新しい `.lattice/todo/relations/`）。

- 記録された関数単位の衝突を、工程を始める人・読む人に見せる（ADR 0204、a5c）。関係がある計画だけで、`todo start` の結果の `advisory.relations`、`todo show` の `relations`（`{open: [{with, path, overlaps: [{self, other}]}], plan_relation_count, unresolved_count, head_sha}`）、`session-context` の `independence[].function_conflicts`（`{relation_count, unresolved_count, head_sha}`）に出る。読むのは計画ごとの小さな要約ファイル一つで、あるときだけその工程の関係をログから読む。センサーも git も使わず、記録が読めなければ `unreadable` と名指して先へ進む（断らない）。関係の無い計画の結果は変わらない。`todo status --json` は、他の製品が厳密に読む形なので変えない。ホストへの変更：無し（追加の欄だけ）。
- 関数を宣言した工程どうしは、同じファイルでも関数が違えば、独立性の判定で衝突にしない（ADR 0204、a5b）。`independence compile`（`witness declare` が毎回行うもの）は、宣言された関数の行範囲をコードグラフの Resolve で一度引き、所有パス・読み書き・書き込みの予測の資源を、関数が重なる（同じ関数、行範囲の重なり、片方が書き手）組だけに絞る。enforced の計画の `todo start` もこの結果を読むので、別の関数を触る二つの工程は両方着手できる。`path` だけの宣言はファイル全体を主張するので、これまでどおり衝突する。名前が引けないとき、Resolve が失敗したときは、これまでどおりファイル単位で判定する。ホストへの変更：無し。
- 工程を宣言すると、その工程と他の未完了の工程が同じ関数を触るかを、その場で判定して関係に残す（ADR 0204、a5）。`todo add --owns/--reads` と `witness declare`（`plan create/revise` の `touches` も同じ経路）で、宣言した工程の組だけを比べる。同じファイルでも関数が違えば衝突せず、同じ関数・行範囲が重なれば衝突、片方が書き手で片方が読み手でも衝突、読み同士は衝突しない。関数を付けない（`path` だけの）宣言はファイル全体を主張するので、そのファイルを書く工程とは常に重なる。重なりは `.lattice/todo/relations/<plan_key>/` に Store の `transactTodoRelations` で、witness の行と同じ一回の書き込みとして残り、結果の `declaration.conflicts`（`[{with, path, overlaps: [{self, other}]}]`）に出る。宣言は衝突で断らない。他の工程の関数の行範囲は、宣言した工程の関数と同じ Resolve の一回で引く。引けない名前はファイル全体の主張として扱い、数を `unresolved_count` に残す。`todo done` / `todo retire` は、関係があるときだけ空の更新を一回行って、終わった工程の関係を閉じる。ホストへの変更：無し（`todo_witness_set` の既知の最新を 6 に上げただけ）。今回やらないこと：独立性 compile（`independence compile`）は、まだ関数を見ずファイル単位で判定する。
- Store：関数単位の競合関係の記録（ADR 0204 a4、ルドミラ）。ホストへの変更：有り（新しい記録・witness の版の登録）。`.lattice/todo/relations/<plan_key>/{open/<task_id>.json,summary.json,log.jsonl}` に、機械が書く関係を持つ（開いている関係は工程ごとの小さなファイル `open/<task_id>.json`、履歴は追記だけの `log.jsonl` で、履歴は読み書きの経路で読まない。a4c：履歴が 64 MB に達すると記録が止まる問題が無い。`readTodoTaskRelations` が要約と一工程のファイルだけを読む）（工程の組とパスごとに開いた関係は一つ。同じ内容の再追記は何も起こさず、内容が変われば古い方を閉じて置き換える。完了・取り下げの工程の関係は Store が自分で閉じる）。版ごとではなく `plan_key` ごとなので、`todo add` の版が増えても写さない。`transactTodoRelations` が witness set・ログ・要約を一つの鍵の下で順に書くので、同時の二つの追加がお互いを見落とさない。status などが読むのは要約（開いている関係の数と新しい20件、未解決の数、`head_sha`）だけ。読み手の登録に `todo_relation_event`、`todo_relation_summary`、`todo_witness_set`（今は5）を足した：新しい版のファイルは `witness_set_invalid` ではなく「より新しい Lattice が要る」と断る。`relations/` は新しいディレクトリなので古い席は無視するが、witness set v6 は古い席が読めない。アリスの側が v6 を書くのは `read_anchors` を使う時だけ（別PR）。
- `lattice sensor init|sync`：git の作業木なら、先に `.lattice/` を `.git/info/exclude` へ足す。これまで、メンバーの clone で `sensor init` をすると 143 MB の `.lattice/` が未追跡で残り、`git add -A` で commit されかねなかった。`chart repo sync` が足していたのと同じ行で、二重には足さない。
- 工程を足すときに、その工程が変える関数を一度だけ宣言できる（ADR 0204、a3b）。`todo add --owns src/a.mjs#foo,src/b.mjs --reads src/c.mjs#bar` と `todo independence witness declare` の同じフラグ。`path#関数` は最初の `#` で分け、ファイルは今までどおり所有・読みの対象に入り、関数は `owns` 側が `concern_anchors`、`reads` 側が新しい `read_anchors` に入る。名前はコードグラフの Resolve（a3）で全部まとめて引き、1つでも解決できなければその工程の行は書かず、近い名前を添えて返す。コマンドは失敗させず（終了コード0）、`todo add` は工程を足したままにする。結果は `lattice.todo_task_add_result.v2` / `lattice.todo_witness_declare_result.v2` で、`declaration: {written, resolved, unresolved, malformed}` を持つ。種の無い `todo add` は、タイトルと設計メモにある識別子のうちグラフにある名前を `declaration.proposed` で提案する（記録はしない）。`read_anchors` を使う計画だけ witness set が `lattice.todo_witness_set.v6` になり、使わない計画は v5 のまま。コミットの無い Store（コードの木が無い）では関数は確かめられないので書かない。関数同士の衝突の比較と記録は a5、計画入力（`tasks[].touches`）は別の工程。ホストへの変更：有り（`read_anchors` を使う計画だけ witness set が v6 になり、この版より古い席はそれを読めない。使わない計画は変わらない）。実装：アリス。
- コードグラフの Touched（ADR 0204、a6）：コミットの範囲 `<from>..<to>` の差分のhunkを、変えた関数へ写す。`src/sensor-touched.mjs`（`touchedFunctions`）、センサーの `lattice-sensor touched`、公開の `lattice sensor touched <from> [<to>] --json`。hunkの新しい側の行が重なる、いちばん内側の関数を返す（`Bar.baz` の中の変更は `Bar` ではなく `Bar.baz`）。関数に入らない変更（import、トップ階層、消えた関数、改名、バイナリ、索引にないファイル）は捨てずに `unattributed` へ理由つきで返し、ファイル単位の変更として扱う。`<to>` がHEADで作業木がcleanなら維持された索引、そうでなければ `<to>` の使い捨てworktreeで新しく索引する（未commitの状態は見ない、拒否しない）。ホストへの変更：無し。実装：ネヴェ。

- コードグラフの Resolve（ADR 0204、a3）：`{path, symbol}` から、その関数の行範囲を引く。`src/sensor-resolve.mjs`（`parseAnchor`、`resolveAnchors`、`proposeSymbols`）と、センサーの `lattice-sensor resolve`（標準入出力は JSON）。完全一致だけで、近い別の名前へは解決しない。外れたら `unresolved` に同じファイルの近い名前と、同名の別ファイルの定義を添える。同じファイルに複数の定義（オーバーロード、別のクラスの同名メソッド）があれば全ての範囲を返し、別の定義のときは `ambiguous` で知らせる。タイトルと設計メモのコードらしい識別子から、グラフにある名前を提案する（記録はしない）。5件で約0.2秒。呼ぶのはアリスの宣言とcompileで、まだ呼び出し元は無い。ホストへの変更：無し。実装：ネヴェ。
- 実装：ネヴェ（#215 a2、#217 a3、#218 a6）、アリス（#219 a3b、#220 a3c、#221 a5、#222 a5b、#223 a5c）、ルドミラ（#216 a4、#224 a4c）。受け入れ：BellTeam の写しで `todo add` 1.9〜2.1 秒（関数あり）、判定 1.2 秒、読む側は計画ごとの要約と工程ごとの小さなファイルだけ。

## 0.108.0 — 2026-11-16

工程が9つ以上の計画と、計画の改訂のあとでも、競合の判定の記録が消えずに残るようにした版。判定の観測は、毎回索引を作り直さずに維持されている索引を使う。ホストへの変更：有り（`INDEPENDENCE_READY_UNDECLARED`の廃止、9件以上では`wave_plan`が null）。

- 宣言した工程が9つ以上でも `independence compile` / `witness declare` が通る。これまでは 9 つ目で `INDEPENDENCE_COMPILE_FAILED` / `NODE_LIMIT_EXCEEDED`（波の最小数を厳密に探す上限が 8）になり、記録が書かれず、enforced では全工程の着手が断られた。上限を超えたら波の計画（`wave_plan`）だけを省き（`outcome: compiled` で `wave_plan: null`）、衝突・先行・境界・判定は全て書く。衝突判定は変えない。実行系（`run start`）の上限 8 は変えない。
- 計画を改訂（`todo add`、`predecessor`、`plan revise` など）しても、宣言済みで変わらない工程の独立の記録が残る。これまでは改訂のたびに新しい版の記録が無くなり、enforced の計画では全工程の着手が断られ、`independence compile` も「readyの未宣言」を理由に拒んでいた。改訂のあと宣言を新しい版へ写して、宣言済みの行だけで再計算する（失敗しても改訂は戻さず、警告1行）。新しく足した宣言前の工程は、その工程だけが未知で、その工程だけが断られる。それを含む組は、宣言するまで独立と判定しない（ADR 0127 決定6のまま）。`INDEPENDENCE_READY_UNDECLARED` は無くなり、`witness declare` は宣言済みの行でいつも compile する（`waiting_for` は残る）。
- 独立の compile の観測が、維持されている索引を使うようにした（ADR 0204 の Observe、a2）。作業木が HEAD と同じ内容（`.lattice/` を除く）なら、その木の `.lattice/sensor` を増分 `sensor sync` して問い合わせる（索引が無い最初の1回だけ `sensor init`）。BellTeam 規模でこれまで毎回 約11秒かかった新規の全索引と使い捨て worktree が要らなくなる。未 commit の変更がある木は、これまでどおり HEAD の使い捨て worktree で新しく索引して観測し（拒否はしない）、未 commit の状態は観測しない。結果の形は変えない。ホストへの変更：無し。実装：ネヴェ。
- 実装：アリス（PR #210 g4、#212 g5）、ネヴェ（PR #215 a2）。

## 0.107.0 — 2026-11-16

コードを触らない工程を強制で止めず、閉じる時の証拠を CLI からも外し、コードの工程表で履歴がつながるようにした版。ホストへの変更：有り（`chart set --no-code-lane`、`done --evidence`と`phase accept|reject --evidence`は別名、門4の削除、`sensor init`が`.git/info/exclude`へ`.lattice/sensor/`を書く）。

- `lattice sensor init|sync`：git の作業木なら、先に `.lattice/sensor/`（索引）を `.git/info/exclude` へ足す。`.lattice/` 全体は除外しない（`.lattice/todo` を `git add` できなくなるため）。これまで、メンバーの clone で `sensor init` をすると 143 MB の `.lattice/` が未追跡で残り、`git add -A` で commit されかねなかった。`chart repo sync` が足していたのと同じ行で、二重には足さない。
- コードを触らない工程を enforced で止めない。ホストが `lattice chart set --no-code-lane <lane>[,<lane>...]`（空文字で解除）を工程表ごとに一度だけ設定すると、その lane の工程は着手の関門1〜3を受けない（宣言した空の境界として数え、衝突せず古くもならない）。コードの工程の関門は変わらない。Lattice は lane の名前を持たない。`chart set` の結果に `no_code_lanes` が加わる。
- 工程表の設定 `.lattice/chart.json` に、省略できる `no_code_lanes`（コードに触れない lane の並び、昇順・重複なし、既定は空）を足した。ホストへの変更：有り（工程表の設定の形）。Store は `readTodoChartMeta` に常に `no_code_lanes` を返し（欠けた旧ファイルは `[]`）、`writeTodoChartMeta` の patch で一覧ごと置き換える。空にするとキーごと消すので、一度も設定しない工程表の `chart.json` は今までと同じ形のまま。**設定した工程表だけ**、この版より古い席は `chart_meta_invalid` で読めない。その工程表を読む席を先に上げる。設定する CLI（`chart set --no-code-lane`）と、enforced の門1〜3で飛ばす処理は別PR（g3、アリス）。
- `lattice chart repo sync`：最初の取得だけ `--depth=1`、2回目からは深さを付けずに取る。これまでは毎回 `--depth=1` で、新しい先頭がそのたびに浅い根になり、前の先頭が祖先でなくなった。そのせいで enforced の門4が、マージ済みのコミットを「今の先頭でない」と断り、`todo structure input` は `baseline_not_ancestor` になっていた。fast-forward だけで動く点は変えない。
- 証拠をやめた（CLI と段の関門）。Git と PR が本当の証拠を持つので、Lattice は工程の管理だけにする。`todo done --message <text>` の文が閉じた記録になり、Store は `task.evidence.message` として持つ。`--message` が無ければ今までの既定の文。`todo done --evidence <file>` と `phase accept|reject --evidence <file>` は次のminorまでの別名で、fileの文を `--message` として読み、`lattice.todo_command_retired.v1` を stderr へ出し、blob は書かない。
- `phase accept` / `phase reject` は証拠も必須slotも求めず、任意の `--message` だけを取る（`--input` の判断記述子は廃止）。段の `required_evidence_slots` は plan と status の形に残るが、CLI は使わない（plan schema の版上げは別件）。`audit_pending` の次の一手は `accept [--message <text>]` と `reject --reason <text> [--message <text>]`。
- 外したもの：`todo evidence promote`、`todo evidence anchor`、ADR 0200 の門4（enforced の計画で done に URL か HEAD のコミットを書かせるもの）、`todo verify` の証拠の読み直し（`uncommitted_evidence` はこの版では常に空配列）、phase の結果と `phase status` の `decision_evidence_state`、拒否文の `ENFORCED_DONE_MESSAGE`。旧 event の証拠記述子は読める（移行しない）。
- Windows：計画の覚え書きの書き込みが、ファイル名の差し替えで一時的な `EPERM`（他のプロセスが一瞬開いている時）に当たると失敗していた。工程の記録と同じく、差し替えを数回やり直す。
- `sensor init|sync` の除外の行を書けなかった時、git が無い・git の作業木でない時を除いて、黙らずに `LATTICE_SENSOR_EXCLUDE_FAILED` の警告を一行出す。
- 実装：アリス（PR #204 k4b、#205 g1、#206 と #209 と g6 g2、#211 g3）、ルドミラ（PR #208 g3s、n3w）。

## 0.106.0 — 2026-11-15

読み書きのたびに証拠と過去の記録を確かめ直すのをやめた版。ホストへの変更：有り（閉じる時の記録の形・確かめの有無）。

- 読み書きのたびに、過去の証拠を一件ずつ git から読み直して照らし合わせ、記録のつながりや保存した状態も全部確かめ直していた。何も断らず、結果を使う者もいなかった（守るものは無い）。BellTeam の本番で`todo add`の 16 秒のうち 13 秒がこれだった。全部外した。残る確かめは、書き込みの鍵と先頭の一致（同時の書き込みが上書きし合わないため）、記録の形、新しい記録一件の適用だけ。
- 閉じる時の記録はただの文（`done`の`message`）になる。証拠を git に格納しない。本物の証拠は PR にある。古い記録は消さずにそのまま読める。`evidence_unverified`は v10 の形の中で常に false。
- 全体を確かめたい時だけ`lattice todo verify`を使う。
- 測った値：証拠付きの完了 600 件の工程表で、`todo add`は 12.6 秒→0.56 秒、`status`は 0.53 秒→0.28 秒。
- 0.105 以前の CLI は、新しい形の完了の記録を読めない。その工程表を読む席を 0.106.0 に上げる。
- 実装：ルドミラ（PR #202、ADR 0203）。
- 言葉：監査待ち→監査前（まだ監査していないPhase）。工程図の札、`todo status`などの案内文、文書の表記だけが変わる。JSON の欄名（`audit_pending`など）は変えない。

## 0.105.0 — 2026-11-15

計画の古い版を差分だけにして、保存の膨らみと書き込みの遅さを直した版。ホストへの変更：有り（古い版の保存の形・新しいコマンド`todo compact`）。

- 工程を一つ足すたびに、計画全体・改訂・状態・記録を丸ごと写した新しい版を作り、古い版を消さずに残していた。BellTeam の`bellteam-dev-added`では版が 612 個、475 MB になり（今の計画は 415,673 バイト）、古い版を読み直すぶん書き込みも遅くなっていた。
- 後継の版ができたら、古い版は後継との差分（`compact.json.gz`）と圧縮した記録だけを残す。計画・改訂・記録は 1 バイトも違わずに組み立て直せる（試験で突き合わせた）。最新の版は今までどおり丸ごと持つ。
- 今ある古い版は`lattice todo compact [--plan <key>] [--limit <n>] [--json]`でまとめる（既定は 1 回 40 版まで、続きは再実行）。差分が確かに保存され、読み戻しが一致するまで何も消さない。失敗した版は元のまま残る。
- 測った値：400 工程の計画を 61 版、64 MB が 1.9 MB に。60 回目の`todo add`は 5.5 秒が 1.4 秒に。
- 0.104 以前の CLI は、まとめた古い版を読めない（今の版は読める）。その工程表を読む席を 0.105.0 に上げてから`todo compact`を走らせる。`status`などの JSON の形は変わらない。
- 実装：ルドミラ（PR #199、ADR 0202）。報告：トロニー。

## 0.104.0 — 2026-11-15

前工程と「他条件に接続」を分け、ブロックの言葉を改めた版。ホストへの変更：有り（コマンド名・`status`の形・新しい記録の種類）。

- 前工程（同じ工程表の工程）は`todo predecessor add|remove --plan P --task T --after <plan>/<task> --reason`。同じ工程表の工程だけを受け付ける。他の工程表の工程や予定は`CONNECTION_INVALID`/`predecessor_target_not_same_chart`で断り、`todo connect condition add`を案内する。
- 他条件に接続（他の工程表の工程、BellTeam の予定）は`todo connect condition add|remove --to task:<project>/<plan>/<task>|schedule:<id> --reason`と`todo connect condition resolve --to schedule:<id> --message`。同じ工程表の工程は`condition_target_same_chart`で断り、`todo predecessor add`を案内する。開いた接続のある工程は着手候補から外れ、`todo start`は`connection_open`と`blocking_connections`で断る。済ませ方：工程なら相手の工程が終わった時、予定なら予定の側が`resolve`した時。追加・済ませ・外しは繰り返しても変わらず、`unchanged: true`と exit 0 を返す。
- 優先接続（着手できたらすぐ知らせてほしい印。旧`todo wait`）は`todo connect priority`。何も止めない。
- `todo wait`と`dependency connect|disconnect`は次の版まで別名として動き、成功した時に新しい名前を stderr へ出す（`lattice.todo_command_retired.v1`）。
- 工程ごとの接続は一つの一覧`connections`に入る（他条件に接続と優先接続）。`todo show`の`prerequisites.connections`、`status`/`session-context`（`lattice.todo_status_result.v10`：`active_set[].connections`・`connection_pending`）、`todo display read`。他の工程表の工程への接続は木の線に描かず、画面では工程の詳細の「接続」欄と工程の印だけに出す。
- 言葉：止め→ブロック。待ちは使わない（前工程・他条件に接続・優先接続のどれかに置き換えた）。`todo block`の案内は、前工程か接続を先に使い、ブロックは最後の手段だと伝える。
- 新しい記録の種類（`connection_added`/`connection_removed`/`connection_resolved`）は 0.103 以前では読めない。接続を書く前に、その工程表を読む席を 0.104.0 に上げる。
- 計画の工程・つながり・合流・段の件数の上限（工程 512 件など）を外した。BellTeam の`bellteam-dev-added`は工程 512 件で`todo add`が`bounded_collection_violation`で断られていた。計画のファイルの大きさの上限は残る。終わった工程も消さないので履歴は失わない。
- 開発の CI：同じ木を試験済みの緑の PR があれば、絞った試験でも main で試験し直さない（PR #192）。試験の絞り込みを、変えた関数の単位にした（PR #193）。MCP 起動の記録の試験を、2 秒の壁時計でなく順序で確かめるようにした（PR #194）。配布物には影響しない。
- 実装：ルドミラ（PR #195 接続の記録と判定、PR #197 件数の上限）、アリス（PR #196 コマンド・言葉・画面、PR #192・#193）、ルドミラ（PR #194）。

## 0.103.0 — 2026-11-15

工程の申し送りの束に、人の引き継ぎが載るようにした版。ホストへの変更：有り（`note_context`の中身だけ。JSON の形・拒否は変わらない）。

- 工程を始めた時や`todo show --task`で渡す申し送りの束は、その工程の申し送り、人が計画全体に宛てた申し送り、Lattice が自動で書いた変更の記録（`todo add`・`dependency connect|disconnect`・`plan revise`）のうちその工程の名前が出てくるものだけを載せる。ほかの工程についての自動の記録は束から外れ、`overflow_count`にも数えない。全部は今までどおり`note list --plan <key> --json`で読める。BellTeam の`bellteam-dev-added`では自動の記録546件が束を埋め、人の引き継ぎ961件が一件も載っていなかった。
- `plan_note_head_digest`は、束に計画全体の申し送りが一件も無くても値を持つことがある（自動の記録を外したため）。
- 既知の限界：自動の記録と同じ書き方で人が書いた計画全体の申し送りは、名前の出てくる工程の束にだけ載る。取り下げの記録は消えた工程を指すので、どの束にも載らない（一覧には残る）。
- 実装：アリス（PR #189）、Store 側の確認：ルドミラ。
- 計画全体の宣言の記録（plan-scoped）が 1MB に達すると、その計画への書き込み（`todo start`・`block`・`done`・付け直し）を全部`STORE_WRITE_REFUSED`/`plan_scoped_journal_segment_limit_exceeded`で断っていた。BellTeam の`bellteam-dev`で 2026-11-15 16:3x JST から書き込みが止まった。工程の記録と同じく、1MB で古い分を`journal/plan-scoped-sealed/`へ封じて新しいファイルへ移す。読む側は封じた分と今のファイルを順に読む。断るのは、一件で 1MB を超える記録（`plan_scoped_event_exceeds_segment`）と、取り込みの途中で封じが要る場合（`cross_plan_import_segment_full`、依存を外して取り込み後に`dependency connect`する）だけ。止まっていた付け直しは`todo start --rebind`で戻る。0.102 以前の CLI は封じた分を読めないので、その計画を読む席は 0.103.0 に上げる。実装：ルドミラ（PR #191）。

## 0.102.1 — 2026-11-15

工程の申し送りの束を直した版。ホストへの変更：無し（JSON の形・拒否は変わらない）。

- 計画全体への申し送りが512件を超えた計画では、どの工程でも`todo note --task`・`todo note list --task`・`todo show --task`が`NOTE_PROJECTION_INVALID`/`note_context_invalid`で止まり、`todo start`の`note_context`も読めなくなっていた（BellTeam の`bellteam-dev-added`、2026-11-15 14:55 JST、546件）。束は文字量の予算でしか削らず、検査は件数を512で切っていたためだ。束を作る時に件数でも512で切り、溢れた分は`overflow_count`に数える。全部は今までどおり`full_history_command`で読める。
- 計画全体への申し送りだけで512件に届く計画では、工程ごとの申し送りは束に入らず`overflow_count`に数えられる。
- 実装：ルドミラ（PR #187）。

## 0.102.0 — 2026-11-15

`lattice setup`の終了コードの版。ホストへの変更：有り（終了コードだけ。JSON の形は変わらない）。

- `lattice setup`と`lattice setup status`は、`partial`でも exit 0 を返す。exit 1 は`failed`の時だけ、用法違反は 2。`partial`は、壊れた機能が一つも無く、想定どおり使えない機能（Grok の製品 hook、Windows native の製品 hook）か利用者が止めた MCP があるだけの状態だ。これまでは exit 1 だったので、Grok を含む席の更新処理は毎回失敗と数えていた（Mac の agents-update、2026-11-15 02:00 JST）。JSON の`state: "partial"`と、各機能の`unsupported`・`disabled`は従来どおり出る。終了コードで`partial`を見分けていた呼び出し側は、JSON の`state`を読む。
- 実装：アリス（PR #185）。

## 0.101.1 — 2026-11-14

`lattice chart set`を名前なしで使えるようにした版（フローラの a102 の移し替え用）。ホストへの変更：有り（加算のみ。今の使い方は変わらない）。

- 名前と作った人（K4）：`lattice chart set [--name <名前>] [--created-by <id>]`。どちらか1つ以上が要る。`--created-by`だけなら名前に手を付けない（無い名前は無いまま）。作った人がもう記録されていれば上書きせず`unchanged: true`を返す。どちらも無ければ`CHART_NAME_INVALID`（`chart_set_flag_missing`）で、`field`と`next_action`を添えて断る。
- 実装：アリス（PR #183）。

## 0.101.0 — 2026-11-14

ホスト（BellTeam）が Lattice の中を直接見ずに済む、契約した窓口の版（クオ 2026-11-14：「プロダクト間の繋ぎはしっかりと図で定義しよう」）。ホストへの変更：有り（新しいコマンドの加算のみ。既存のコマンドと結果の形は変わらない）。契約は`docs/architecture/dfd-charts-read.md`（K1〜K8、フローラと合意）。

- 工程表の指定（K8）：`LATTICE_CHARTS_ROOT`と`LATTICE_PROJECT_ID`の両方があれば、どのコマンドも`<root>/<id>`の工程表で動く。ホストは道を組み立てず、作業場所も移さない。
- 工程表の作成（K5）：まだ無い工程表に`plan create`か`chart set`を打つと、Lattice がフォルダと git を作る。失敗したら、その回に作ったフォルダだけを消す。ほかのコマンドは`CHART_NOT_FOUND`、リンクやフォルダでない道は`CHART_PATH_INVALID`で断る。
- 一覧（K1）：`lattice charts list --json`は、全工程表の`project_id`・名前・作った人・作った時刻・変化の印（`source`）を1回の処理で返す。読めない工程表は`source: null`と所見で示し、ほかを止めない。
- 変化の印（K2）：`lattice charts source [--project <id>]... --json`は、選んだ工程表の印を1回の処理で返す。
- 名前と作った人（K4）：`lattice chart set --name <名前> [--created-by <id>]`。作った人は Store を作った席（`LATTICE_SEAT_ID`）が記録され、上書きされない。`--created-by`は、まだ記録が無い時だけ効く（既存の工程表の移し替え用）。
- コードの工程表（K7）：`lattice chart repo bind --url <url> --branch <branch>`と`lattice chart repo sync --json`。浅く取り込み、最後に受け入れた先頭からの早送りだけをし、巻き戻しや強制はしない。そのあと sensor を同期する。結果は current / synced / dirty / diverged / failed。
- 実装：アリス（PR #179、CLI）、ルドミラ（PR #177、Store）。

## 0.100.0 — 2026-11-14

工程の「木」と、その大きさを返す版。計画の改訂でつなぎが消える不具合と、大きな計画で書き込みが遅い不具合も直した。ホストへの変更：有り（`todo display read`に`trees`が加わる。加算のみ）。BellTeam は早めにこの版へ上げる。

- `todo display read`の結果に`trees: [{tree_id, tasks: [{plan_key, task_id}], total, finished}]`が加わる（クオ 2026-11-14：「木の大きさ（工程の数）については、それを返す機能はスノーホワイト達が作るべき」）。木は、この工程表の工程を、依存（計画の依存・joins・同じ工程表の計画またぎ）と親子でどちら向きにでもつないだまとまり。ほかの工程表の前工程は木に入れない。つながりの無い工程は1件の木。`total`は木の工程数、`finished`は終わった（done か retired）数。`tree_id`は木の中で一番小さい`plan_key/task_id`。形はフローラと合意（アリス、PR #173）。
- 計画の改訂（`todo add`、`plan revise`、計画の中の`todo dependency connect`を含む）のたびに、その計画へ入ってくるつなぎ（同じ工程表の別の計画から、またはほかの工程表から`dependency connect`で結んだ待ち）が消えていた不具合を直した。新しい版へ引き継ぐ。すでに消えたつなぎは戻らないので、待っている側がこの版に上げた後につなぎ直す（ルドミラ、PR #175）。
- 大きな計画で書き込みが遅かった不具合を直した。読むたびに、残っている古い版をすべて検査し直していた。そのうえ改訂のあとに、着手中の工程1件ごとにそれを繰り返していた。本番（206版、約220工程）では`todo add`1回に40秒かかっていた。古い版の検査結果を同じ処理の中で使い回し（ルドミラ、PR #180）、着手中の工程の付け替えを1回の読み込みで済ませる（アリス、PR #178）。データの移し替えは要らない。
- 工程表の名前・作った人・作った時刻を Lattice の Store が持つ下地（`.lattice/chart.json`）。使うコマンド（`lattice chart set`など）は次の版（ルドミラ、PR #177）。

## 0.99.0 — 2026-11-13

ほかの工程表の工程を待ち（前工程）に指定できる版。ホストへの変更：有り（`LATTICE_CHARTS_ROOT`を設定する。`todo display read`に`external_tasks`、`todo show`に`prerequisites`が加わる）。

- ほかの工程表（別のプロジェクト）の工程を、待ち（前工程）に指定できる（クオ 2026-11-13：「待ちには他の工程表の工程も指定できるようにしようぜ」）。`lattice todo dependency connect --from-project <id> --from-plan <key> --from-task <id> --to-plan <key> --to-task <id> --reason <text>`。ほかの工程表は、環境変数`LATTICE_CHARTS_ROOT`の下の`<project_id>/.lattice`から読むだけで、書かない。線は待つ側の工程表にだけ記録する。その工程が終わる（done か retired）までは着手できず、`todo status`の`next_ready`にも知らせにも出ない。終われば、待つ側に何も書かなくても、次に読んだ時に着手できる知らせが出る。ほかの工程表が読めない間は待ちのままで、`todo status`の`cross_plan_findings`が理由（`charts_root_unset`/`chart_unreadable`/`endpoint_missing`）を付けて名指しする。`--from-project`を付けなければ、今までと同じ。環境変数が無い時や知らないプロジェクトの時は、接続を断って何も書かない。ホストへの変更：有り。`todo display read`に`external_tasks`、`todo show`に`prerequisites`が加わる。着手の断りの`blocking_tasks`と知らせの`triggers`は、ほかの工程表の工程に`project_id`が付く。`cross_plan_findings`の`reason`に`charts_root_unset`と`chart_unreadable`が加わる。BellTeam は`LATTICE_CHARTS_ROOT`を設定する（アリス。Store の行はルドミラと合意）。

## 0.98.0 — 2026-11-13

`todo nudge`を取り除いた版。促しは BellTeam の Lattice モジュールへ引っ越し済み。ホストへの変更：有り（`lattice todo nudge`は`UNKNOWN_SUBCOMMAND`で断られる。ほかの JSON の形は同じ）。

- `lattice todo nudge`を取り除く（クオ 2026-11-12：「フローラが担当するモジュールに入れるべきものでLatticeから引っ越しするべき。」）。促しは BellTeam の Lattice モジュールへ引っ越し済みで、モジュールはもう`todo nudge`を呼ばない。ホストへの変更：`lattice todo nudge`は`UNKNOWN_SUBCOMMAND`で断られ、`lattice.todo_nudge_result.v1`は出なくなる。工程表の事実は`todo status --json`（`next_ready`）と`todo display read --json`から読む。着手できる知らせ（`todo notice`）と`todo blockers`はそのまま（アリス）。

## 0.97.1 — 2026-11-13

止め一覧が、止めた時刻と止めた者を改訂をまたいで返す版（フローラが 0.96.0 の本番確認で見つけた）。ホストへの変更：無し（JSON の形は同じで、`null`だった欄が埋まる）。

- 止めのあとに工程表が改訂されると、`todo blockers`が止めた時刻（`blocked_at`）と止めた者（`blocked_by`）を`null`で返していた（フローラが 0.96.0 の本番確認で見つけた）。止めの記録が前の版にあり、今の版には止めた状態だけが持ち越されていたため。これからは、止めたまま持ち越された工程について、前の版の記録までさかのぼって止めの記録を探す。本当に記録が無い時（取り込みなど）だけ`null`になる。読むだけで、何も書かない（アリス。Store の読み取り`readTodoCarriedBlocks`はルドミラと合意）。

## 0.97.0 — 2026-11-12

着手中の工程を誰でも未着手に戻せて、開き直した工程は未着手に戻る版（クオの依頼 2026-11-12）。ホストへの変更：`todo reopen`の結果の状態が`pending`になる。この版で書いた開き直しの記録は、古い Lattice では読めない（壊れてはいない。版を上げれば読める）。

- 着手の取り消し（`todo retract`）が、着手を記録した席以外からも打てるようになる（クオの依頼 2026-11-12：「着手を解除するコマンド（todo retract）は、着手を記録した席にしか打てない。この制限を解除すべき。」）。着手中の工程なら、誰でも理由付きで未着手に戻せる。打った者と理由は記録に残る。取り込み（historical_import）で着手中になった工程、古い開き直しで着手中になった工程、改訂で着手中のまま持ち越された工程も戻せる。ホストへの変更：`start_actor_mismatch`は出なくなる（アリス。Store の読み直しの規則はルドミラと合意）。
- 開き直し（`todo reopen`）は、完了した工程を未着手に戻す（クオ：「着手　完了　開き直し（未着手）　着手」）。やり直す時は`todo start`で着手が記録される。結果の`next_action`がその着手のコマンドを示す。決まった phase（v4 の計画）の中で開き直した工程も、そのまま着手できる。新しい開き直しの記録には`to_status: 'pending'`が付く。前の版が書いた開き直し（この欄が無いもの）は、今までどおり着手中として読む。ホストへの変更：開き直しの結果の`status`が`pending`になり、`started_by`の案内は無くなる。この版の記録（ほかの席からの取り消し、未着手への開き直し）は、前の版の Lattice では読めない。直すのではなく、Lattice を新しくする（アリス、ルドミラと合意）。

## 0.96.0 — 2026-11-12

止めのある工程を一覧にする版（クオの依頼 2026-11-12）。ホストへの変更：`lattice todo blockers --json`（`lattice.todo_blockers_result.v1`）が加わる。

- `lattice todo blockers --json`が加わる（クオの依頼 2026-11-12：「ブロッカー（止め）一覧は作ってくれ。それを見て俺が解除する。AIも解除できる。」）。工程表で止め（`todo block`）のある工程を全部返す。各工程には、題・担当・止めた理由の全文・止めた時刻（`blocked_at`）・止めた者（`blocked_by`、止めの記録のactor）・外すコマンド（`unblock_action`）が付く。`todo status`の`blocked`は理由を切り詰めるが、こちらは切らない。読むだけで、何も記録しない。工程表の無い場所では、断らずに空の一覧を返す。`todo unblock`は今までどおり誰の席からでも打てる。画面とクオが外す道は BellTeam（フローラ）が受け持つ。ホストへの変更：新しいコマンドと`lattice.todo_blockers_result.v1`（アリス）。

## 0.95.0 — 2026-11-12

着手できるのに未着手の工程を促すための一覧を出す版（クオの依頼 2026-11-12）。ホストへの変更：`lattice todo nudge --json`（`lattice.todo_nudge_result.v1`）が加わる。工程表の無い場所では、`todo display read`の`inconsistency`と`todo display source`の`diagnostics`が`STORE_UNINITIALIZED`になり、`display source`は失敗せず成功で答える。

- 工程表（`.lattice/todo`）が無い場所で、`todo display source --json`が`STORE_INCONSISTENT/artifact_missing`で失敗し、`todo display read --json`も`inconsistency`に`STORE_INCONSISTENT`を出していた（フローラが 0.94.0 の本番確認で見つけた）。0.94.0 の直しは画面用の読み取りに届いていなかった。目録を読む所を1か所にまとめ、どの読み取りも同じ分け方を通るようにした。`display read`は今までどおり成功で`state: unavailable`（有効な checkpoint があれば`last_verified`）を返し、`inconsistency`は`STORE_UNINITIALIZED/store_uninitialized`と作り方の`next_action`になる。`display source`は成功で`project_id: null`・`members: []`・`diagnostics: [{field: manifest, code: STORE_UNINITIALIZED}]`を返す。何も書かない。工程表はあるのに目録だけ欠けた時は、今までどおり`STORE_INCONSISTENT/artifact_missing`（ルドミラ、#161）。
- `lattice todo nudge --json`が加わる（クオの依頼 2026-11-12：Latticeが5分に一回くらい工程表を見て、仕事をしていない担当に発火を促し、発火しても動けないものには止めを促す。ほかの条件は付けない）。前の工程が終わっているのに未着手の工程（`todo status`の`next_ready`と同じ集まり）を担当ごとに返す。各工程には、着手のコマンド（`fire_actions`）、動けない時の止めのコマンド（`stop_action`）、担当へそのまま渡せる文（`prompt`）が付く。範囲の申告がまだの`enforced`の工程表では、申告のコマンドを先に置く。読むだけで、何も記録しない。工程表の無い場所では、断らずに空の一覧を返す。「Botが動いていないか」の判断と5分ごとの実行は BellTeam（フローラ）が受け持つ。ホストへの変更：新しいコマンドと`lattice.todo_nudge_result.v1`（アリス）。
- 範囲の申告（`todo independence witness declare`）の案内が、前の工程が終わっていない工程に「着手できる」と言っていた。案内どおり`todo start`を打つと`predecessor_unfinished`で断られる（統括が同じ日に2回見つけた）。これからは、着手できる工程にだけ`todo start`を示し、まだの工程には待っている前の工程（`計画/工程 (状態)`）か、受け入れ待ちのphaseを名指す。着手済みの工程には、着手は要らないと言う（アリス）。

## 0.94.0 — 2026-11-12

工程表がまだ無い場所を「壊れている」と言わない版（フローラが 0.93.0 の本番確認で見つけた）。ホストへの変更：工程表の無い場所では、`todo`の各コマンドが`STORE_INCONSISTENT`でなく`STORE_UNINITIALIZED`を返す。`todo evidence anchor`は成功で`lattice.todo_evidence_anchor_uninitialized.v1`を返す。

- 工程表（`.lattice/todo`）が無い場所で、`todo show`・`verify`・`start`・`notice`・`wait`などが`STORE_INCONSISTENT/artifact_missing`と答えていた。`status`は同じ場所を`uninitialized`と言う。「食い違っている」は、無いだけの工程表を直したり消したりする方へ誘う。これからは`STORE_UNINITIALIZED/store_uninitialized`と、作り方の`next_action`（`lattice plan create --template --json`）を返す。工程表はあるのに目録（manifest）だけが欠けた時は、今までどおり`STORE_INCONSISTENT/artifact_missing`。`todo evidence anchor`は、記録が無ければ守る証拠も無いので、`todo status`と同じく成功で答える（`anchored: []`、`missing: []`）。普通の書き込みは、今までどおり工程表の置き場を勝手に作らない（ルドミラ、#157）。

## 0.93.0 — 2026-11-12

`--message`で残した証拠を、git の掃除（gc）で消えないようにする版（BellTeam のコードの工程表で、fetch のあとの自動 gc が2週間より古い証拠を消しうると分かった）。ホストへの変更：Lattice が書く証拠ごとに`refs/lattice/evidence/<oid>`ができる。`lattice todo evidence anchor`が加わる（既存の工程表で1回打つ）。`todo verify`の項目に`anchored`が増える。

- Latticeが書く証拠（`todo done --message`・`phase accept|reject --message`、`--evidence`のfileを含む）を、gitの掃除で消えないようにする（フローラの指摘）。証拠を書く時に`refs/lattice/evidence/<oid>`の印を付ける。commitの無い置き場所でも付く。印はcommitではないので、`decision_evidence_state`・`todo verify`・完了の知らせは、今までどおり`uncommitted`と言う（到達の判定は`refs/lattice/evidence/*`を数えない。seamの印は今までどおり数える）。この版より前に書かれた証拠は、`lattice todo evidence anchor --json`で一度だけ印を付ける。何度打っても同じ結果になる。BellTeamでは、フローラが配備の時に工程表ごとに一度打つ。すでに掃除で消えた証拠は戻せないので、`missing`として名前を出す（verifyは今までどおり断る）。`todo verify`の`uncommitted_evidence`の各項目に`anchored`が付き、印の無い項目は`next_action`で`todo evidence anchor`を示す。ホストへの変更：`todo evidence anchor`が増え、verifyの項目に欄が1つ増える。新しく取り出したrepoは`refs/lattice/*`を取らないので、CIの判定は変わらない。

## 0.92.0 — 2026-11-12

手を止めて待っている担当には必ず知らせ、それ以外には「着手できる」を情報として知らせる版（クオ裁定 2026-11-12：知らせは命令にしない、判断させる。待っている者には必ず伝える）。ホストへの変更：`todo wait`が加わり、知らせに`waiting`・`waiting_digest`・`summary`・`acked_recipients`が増える。既読の記録が v2 になる（v1 も読める）。

- 手を止めて工程を待っている担当に、必ず知らせが届くようにする（クオ裁定 2026-11-12）。`lattice todo wait --plan <key> --task <id> [--reason <text>]`で「この工程が着手できるのを、手を止めて待っている」と記録し、`--cancel`で外す。その工程を着手・取り下げると、印は自然に消える。止められて、別の人が解いた時は残る。すでに着手できる工程や、終わった工程には何も書かず、`state`（`startable_now`／`not_pending`）で返す。印はその工程を始めさせず、何も止めない。知らせには`waiting`（誰が・いつから・理由）、`waiting_digest`、`summary`、`acked_recipients`が付く。`waiting`の付いた知らせは、待っている人の席を必ず起こして届ける。付いていない知らせは「着手できる」という情報で、着手するかは担当が決める。`next_action`は「着手するならこれ」の意味になる。既読の印は（notice_id, waiting_digest）ごとに付く。だから、既読のあとに誰かが待ち始めると、その知らせはまた未読になる。`acked_recipients`は、前の既読でもう伝えた相手を示す。印は既読の印と同じく、そのホストだけに置き、gitに入らない（`.lattice/todo/notices/wait-<hash>.json`）。既知の限界：ほかのホストの取り出しからは印が見えない。ファイルが消えると起こす印も消える（`todo wait`を打ち直せば戻る）。ホストへの変更：知らせと`notice list`の結果に欄が増える（`notice list`には`wait_unreadable`も増える）。既読の記録は`lattice.todo_notice_acks.v2`になり、一度v2で書かれたファイルは、古いLatticeでは読めない。

## 0.91.0 — 2026-11-12

commit の無い Store（BellTeam の MCP の store）で、`enforced`のplanの重い段階を監査して閉じられるようにする版。0.90.0 と合わせて、この置き場所でも`enforced`の工程表を最初から最後まで通せる。ホストへの変更：`phase accept|reject`に`--message`が増え、段階の状態と決定の結果に`decision_evidence_state`が増える。

- `todo phase accept`と`todo phase reject`が`--message <text>`を受け取る。Store の中にfileを置けない席（BellTeamのMCPなど）でも、`enforced`のplanの`heavy`な段階を監査して閉じられる。これまでは証拠をStore内のfileでしか渡せず、門5の抜け道（`phase review`→`phase accept`）に届かなかったので、その段階は閉じられなかった。文は`todo done --message`と同じ道で証拠になる（`.lattice/todo/evidence/<plan>/<phase>-<outcome>/<sha256>.md`。commitは要らない）。eventと記述子の形は変わらない。`--evidence`・`--input`とは同時に使えない。必須slotが複数の段階は、今までどおり`--input`を使う。監査がcommit済みの証拠に基づくかどうかは区別して見せる。`phase status`の各段階と`phase accept|reject|review|close-unaudited`の結果に`decision_evidence_state`（`committed`／`uncommitted`／`null`）が付き、`todo verify`の`uncommitted_evidence`はcommit前の判断の証拠を`phase_id`付きで載せる。既知の限界（門ではない）：commitの無いrootでは、文の証拠はどのrefからも届かないobjectなので、`git gc --prune`で消えることがある（`todo done --message`と同じ）。消えた証拠は、verifyで「無い」として断られる。ホストへの変更：これらの結果に欄が1つ増え、`uncommitted_evidence`の項目が`task_id`の代わりに`phase_id`を持つことがある。

## 0.90.0 — 2026-11-12

工程が着手できるようになったことを、待っている担当へ知らせる版（見張りに頼らない。クオ裁定 2026-11-12）。あわせて、commit の無い Store（BellTeam の MCP の store）でも`enforced`の工程に着手できるようにする。ホストへの変更：完了などの書き込みの結果に`notices`が増え、`todo notice list|ack`が加わる。`coverage`と案内codeに値が1つずつ増える。

- Storeのrepoにcommitが無い時（BellTeamのMCPのstoreなど）も、`todo independence witness declare`が通る。これまでは`git rev-parse HEAD`で`INDEPENDENCE_OBSERVATION_GIT_FAILED`になり、`enforced`のplanの工程が1つも着手できなかった。今は行を記録し、観測とcompileはしない。結果に`observation: "unavailable"`と、着手のコマンドを書いた`next_action`が付く。宣言した工程の`todo start`のadvisoryは`coverage: "declared_unobserved"`（案内`independence_declared_unobserved`、`self_unknowns`に`observation_unavailable`）で、門1を通る。「干渉しない」とは言わない。宣言していない工程は、今までどおり門1で断られる。commitのあるrepoの動きは変わらない。ホストへの変更：`coverage`と案内codeに値が1つずつ増える。
- 工程が着手できるようになったことを、待っている担当（lane）へ知らせる（見張りに頼らない。クオ裁定 2026-11-12）。`done`・`retire`・`unblock`・`phase accept`・`phase close-unaudited`・`dependency disconnect`の結果に`notices`が付く。その書き込みで着手できるようになった工程（別のplanからの依存も含む）と、担当・きっかけの記録・`next_action`が入る。知らせは工程表の記録から組み立てるので、会話やプロセスが消えても残る。未読の知らせは`lattice todo notice list [--lane <lane>] [--include-acked]`で読め（担当を省くと全担当）、届けたら`lattice todo notice ack --lane <lane> --notice <id>[,<id>...]`で印を付ける（閉じた知らせは`closed`で返し、断らない）。印はそのホストだけに置き、gitに入らない。Latticeは知らせるだけで、着手は決めない。ホストへの変更：これらの結果に欄が1つ増え、`todo notice`が増える。

## 0.89.0 — 2026-11-12

0.88.0 の受入で記録した、誤らせる所を2つ直す版。ホストへの変更：新しい Lattice が書いた記録を読んだ時の断りが`STORE_CORRUPT`から`UNSUPPORTED_SCHEMA`／`newer_lattice_value`に変わる（本当に壊れた記録は今までどおり`STORE_CORRUPT`）。

- `enforced`のplanでは、断った時の案内が勧める`lattice todo done`に、変更を名指す`--message "<PR URL or merged commit sha>"`を付ける。案内どおりに打つと、完了の門（門4）で断られていた。対象は、先行工程の完了、OSユーザー名での着手、開いている工程のreopen、着手の記録が無いretractの4つの案内。ほかのplanの案内は変わらない。
- 新しい Lattice が書いた値（知らない`coordination_mode`やevent kind、より新しいevent・plan・manifestのschema）に当たった読み手は、`STORE_CORRUPT`ではなく`UNSUPPORTED_SCHEMA`／`newer_lattice_value`で断る。detailに`pointer`・`value`・`reader_version`・`required_version`（`>読み手の版`）を載せ、`next_action`は「壊れていない。直したり消したりせず、この版より新しい Lattice へ上げる」と言う。digestが合わない記録はこれまでどおり`STORE_CORRUPT`。revision.jsonの`unsupported_revision_schema`にも同じ`next_action`が付く。ホストへの変更：この断りのcodeが変わる（この版より前の読み手は直せない）。

## 0.88.0 — 2026-11-12

飛ばされると困る手順を、宣言したplanでだけ「使わないと止まる」にする版（オーナー裁定、ADR 0200）。ホストへの変更：調整方式に`enforced`を足す。設計メモの欠け・空を断る（下の最後の項）。宣言しないplanの動きは変わらない（警告だけ）。

- `lattice todo independence mode --plan <key> --set enforced --reason <text>`で宣言する。witness調整に、次の5つの門が加わる。断る時は`TODO_TRANSITION_REFUSED`と抜け道の`next_action`を返し、何も書かない。
  1. `todo start`：その工程のwitness行が無い → `enforced_witness_undeclared`。抜け道は`todo independence witness declare`。
  2. `todo start`：進行中の工程と衝突し、`--override-reason`が無い → `enforced_conflict_with_active`。抜け道は`todo dependency connect`で順番にするか、理由を書いて着手（理由は記録に残る）。
  3. `todo start`：宣言の後にmainが宣言範囲の下で動いた → `enforced_witness_stale`。抜け道は宣言し直し（その場でcompileし直す）。
  4. `todo done`：`--evidence`も、`--message`中のhttp(s) URLもHEADに入ったcommitも無い → `enforced_done_reference_missing`。同じdoneの繰り返しは`unchanged`のまま。
  5. `todo phase close-unaudited`と`phase baseline`：gate_policyが`heavy`の段階 → `enforced_heavy_phase_unaudited`。抜け道は`phase review`→`phase accept`、または段階を`light`へ改訂。
     そのplanのheavyな段階では、`todo status`の`audit_pending`・`phase status`の案内・`lattice status`の`next_action`も`close-unaudited`を出さず、`phase review`→`accept`を示す。
- 1〜3はsensorがstoreのあるrepoを見るので、storeがそのコードの取り出しに置かれてから宣言する。
- `enforced`を記録したstoreは、0.88.0より古いLatticeでは全planが読めない（`STORE_CORRUPT`）。`witness`へ宣言し直しても戻らず、`plan revise`でだけ戻る。宣言する前に、そのstoreを読む全席を0.88.0以上にする。
- 設計メモを書かなかった工程を、`NO_PLAN`（無策の申告）として記録しなくなった。`plan create`・`plan revise`は欠けた／空の`design_memo`を`DESIGN_MEMO_REQUIRED`で断り、欄の位置（`/tasks/<i>/design_memo`）と`NO_PLAN`の促しを返す。`todo add`は`--design-memo`を名指しして断る。自分で書いた`NO_PLAN`はこれまでどおり通る。`plan create --template --json`の設計メモは空（`""`）になり、写しただけでは断られる（Latticeが自分で`NO_PLAN`を書く所は無い）。記録済みの設計メモは書き換えない。ホストへの変更：設計メモを省いた入力は、これまで通っていたが断られる（ADR 0181 8に戻す）。

## 0.87.0 — 2026-11-12

複数の席が1つのrepoを開発する時、各席が自分の工程の境界を自分で宣言するための版（BellTeam、トロニーの依頼）。ホストへの変更：コマンドを1つ足す。

- `lattice todo independence witness declare --plan <key> --task <id> [--owns <path>[,<path>...]] [--reads ...] [--writes ...]`は、1件のtaskのowns／reads／writesだけを宣言する。他のtaskの宣言はそのまま残す。宣言のないtaskを空の行として書くことはない（空の行は「何も触らない」という主張になるため）。readyのtaskが全部宣言済みならそのまま`independence compile`まで行い、まだなら`waiting_for`に未宣言のreadyを返す（未宣言は「未判定」のままで、「安全」にはしない）。結果は`lattice.todo_witness_declare_result.v1`。planに無いtaskは`task_not_found`、完了済み・retire済みのtaskは`witness_declare_task_finished`で、書く前に断る。
- `todo add`が他の書き込みと同じく`--json`を受け流す（0.86.0では`--json`を付けると断っていた）。

## 0.86.1 — 2026-11-12

BellTeamの本番（0.85.5）で見つかった、誤らせる所を直す修正版。ホストへの変更はない。

- `todo independence mode --set conversation`を宣言したplanには、`todo status`／`lattice status`の`parallel_candidates`がentryを出さない（ADR 0160 §2「witness系の督促を出さない」）。これまでは未判定のreadyと`independence compile`の次の一手を出し、会話で調整すると決めた統括が「対応すべき警告」と読んだ。witnessへ宣言し直せば、また出る。
- `todo phase status --plan <key> --json`が通る。他の読取と同じく`--json`は任意で、出力はどちらもJSON。これまでは`--json`を付けると`INVALID_ARGUMENTS`で断っていた。

## 0.86.0 — 2026-11-11

BellTeamの本番試用（フローラ／トロニー）で出た、工程表の書き換えの重さを直す版。ホストへの変更：コマンドを1つ足す。`plan show`の出力に欄を1つ足す。

- `lattice todo add --plan <key> --task <id> --title <text> [--phase <id>] [--lane <lane>] [--done-condition <text>] [--design-memo <text>] [--after <id>[,<id>...]] [--before <id>[,<id>...]] [--reason <text>]`は、planの全体を書かずにtaskを1件足す。`--after`の各taskの後、`--before`の各taskの前に置く。新しいplan_versionができ、他のtaskは状態もjournalもそのまま引き継ぐ（作業中のtaskは結び直される）。結果は`lattice.todo_task_add_result.v1`。既にあるtask idと、planに無い`--after`/`--before`は書く前に断る。
- 1件を閉じるのは既存の`lattice todo retire --plan <key> --task <id> --reason <text>`。planは変わらず、他のtaskはそのまま。
- `plan show <key> --json`の各taskに`design_memo`が載る。`plan show`だけで`plan revise`の入力を組み立てられる。
- `plan revise`が`--plan <key>`を受ける。入力にplan_keyが無ければ補い、違うplan_keyなら`plan_revise_plan_key_mismatch`で断る。

## 0.85.5 — 2026-11-11

複数の席が1つのstoreへ書く時と、CLIのJSONだけを読むホストのための版（BellTeamのLatticeモジュール）。ホストへの変更：同時に書いた席が断られず待つ。新しい読取コマンドを2つ足す。

- 書き込みのlockを別のprocessが持っている時、すぐ`STORE_WRITE_CONFLICT`／`NOTE_WRITE_CONFLICT`（`store_locked`）で断らず、最長30秒待って取り直す。抜けたばかりの持ち主の回収を複数の書き手が同時に名乗った時も、全員が断らず少し待って取り直す。これまでは2つの席が同時に10件ずつnoteを書くと12件中5件、並列のstartで10件中2件が断られていた（修正後は計152件で0件）。同じprocessの入れ子と、持ち主を識別できないlockは従来どおりすぐ断る。
- `lattice todo display read [--json]`は、dashboardと同じ表示用の読取を`lattice.todo_display_read_result.v1`で返す（`state`: verified／unverified／last_verified／unavailable）。storeが不整合でも断らず、状態として返す（exit 0）。
- `lattice todo display source [--json]`は、安い変更検知`lattice.todo_store_display_source.v1`を返す。ホストはこれを見比べ、変わった時だけ`display read`する。

## 0.85.4 — 2026-11-10

0.85.3の使い通しの点検で見つかった、誤らせる所を直す修正版。同じfileを持って書く2つの作業を、並列の判定が衝突として見る（これまでは見落として並列にしていた）。改訂後もwitness方式が引き継がれ、phaseの前提・reopen・retract・retire済みへのdoneが通れる次の一手を示す。ホストへの変更：`phase_gate_not_ready`の型は`STORE_INCONSISTENT`から`TODO_TRANSITION_REFUSED`。

- `plan create --input <file> --json`と`todo independence mode ... --json`は、`--json`を受け付けて結果を変えない（これまでは`flag_unknown`で断り、何も作らなかった）。`plan scope-review`は`--json`を付け忘れても断らない（a37）。
- `todo phase review`と`todo phase close-unaudited`をgate_readyでないPhaseへ打つと、`STORE_INCONSISTENT`でなく`TODO_TRANSITION_REFUSED/phase_gate_not_ready`で断り、`phase_status`と、その状態に合う次のコマンドを示す（a36）。監査中なら`phase accept … --evidence <file>`、まだ作業が残るなら`todo status --json`。ホストへの変更：この断りの型が変わる。
- 監査中（reviewing）の`audit_pending.next_commands`は、`accept … --evidence <file>`と`reject … --reason <text> --evidence <file>`を示す（必須slotが複数なら`accept … --input <file>`）。`phase status`はreviewingとrejectedのPhaseにも`guidance`を返し、gate_readyの案内の監査の道も`--evidence`にした。
- 別の席がstartした工程を`todo reopen`すると、結果に`started_by`（最後にstartした席）と、この席へ移す`lattice todo start … --rebind --reason <text>`を`next_action`で添える。工程は従来どおり最後にstartした席の`turn.own`に残る。
- 作業中の工程への`todo start`の断りは、持っている席を`started_by`で名指す。`LATTICE_SEAT_ID`を付ける前の自分の無名のstartなら、そう言い、席の契約の一度だけの直し方（`LATTICE_SEAT_ID`を外して`todo retract`、またはそこで`todo done`）を示す。別の席なら、移す`--rebind`のstartを示す。
- 同じfileを所有して書く2つの作業を、並列の判定が衝突として見る（a35、特許の主張4）。sensorの裏付けが無い`owns`は資源にならないのに、書き込みの重なりは「ownsの資源で扱う」として飛ばしていたため、`independence compile`が`conflict_count: 0`を返し、2つを同じ並列グループに入れて両方startさせていた。今はownsの資源が実際に両方を含む時だけ飛ばし、それ以外は衝突として直列にする。別々のfileは従来どおり並列。
- 調整方式の宣言は版でなく計画に属する（a35）。`plan revise`で作業を足しても、新しい版が自分で宣言していなければ、前の版の宣言を引き継いで読む（何も書き写さない）。
- witness setに無いready工程があるcompileの断り（`INDEPENDENCE_READY_UNDECLARED`）は、同じcompileではなく、足りない工程を名指してひな形→scaffold→compileの道を示す。`witness scaffold --template`は記録済みのwitness setの宣言（owns・reads・writes・unknowns・concern_anchors・capacity）を引き継ぎ、新しい工程だけを空で出す。
- reopenで開き直した作業には取り消すstartが無い。in-progressの工程のreopenの断りは、startで開いた時だけ`retract`を示し、それ以外は開いている理由（`opened_by`）と`done`を示す。`retract`の`authored_start_binding_missing`も理由と`done`を示す。`todo --help`に`retract`を載せた。
- retired の工程への`todo done`は「startせよ」でなく、retireは永久でstartもdoneもできないことと、まだ要る作業なら`plan revise`で新しい工程として足すことを示す。blockedなら`unblock`を示す。

## 0.85.3 — 2026-11-10

0.85.2の使い通しの点検で見つかった、席を止める所と誤らせる所を直す修正版。witness方式の入力の形が分かり、計画の改訂が作成と同じ形で書け、v5の計画で審査が通り、doneでない作業のreopenと打ち間違えた席の名前を名指す。

- `LATTICE_SEAT_ID`に不正な値（空でない）を設定した席は、従来どおり断らずに無名で動き、`session-context --json`の`seat_id_ignored`で捨てた値と規則を示す（a33）。空の値は解除とみなし、何も言わない。
- 席が書く計画の入力を、席の契約に合わせた（a31）。`plan scope-review`は`plan create --template`の既定のv5（schemaを省いた入力もv5として読む）を受け、`authoring_digest`と`review_digest`は省けば機械が計算する（書けば照合し、違えば期待値を返す）。`plan revise --input`は`plan create`と同じ形の計画をそのまま受け、継続方針は機械が算出する。`{"schema":"lattice.plan_revise_input.v1","desired":…,"continuity":[…]}`の包みも従来どおり受け、包みが違う時の断りと`plan revise --help`は両方の形を示す。現行planの無いplan_keyのreviseは、欄を足せと言わずに、keyを名指して`plan create`を案内する。席の契約の「席が書くもの」は、計画をplan_keyで名指し、目的・最終成果・受入は`plan backchain`の`goal`に書くと直した。`plan create`へ`goal`・`title`を書いた時の断りは、その書き場所を示す。
- witness方式を選んだ席が、入力の形をCLIだけで知れる（a32）。`lattice todo independence witness scaffold --schema --json`は席が書く下書き（`lattice.todo_witness_draft.v2`）の、`lattice todo independence compile --schema --json`はcompileが読むwitness set（`lattice.todo_witness_set.v5`）のJSON Schemaを返す。`lattice todo independence witness scaffold --template --plan <key>`は、まだdoneでもretiredでもない工程を並べた下書きのひな形を返す。
- witnessの断りは、存在しない`todo independence --schema --json`ではなく、ひな形・下書きの形・scaffoldを順に示す。下書きの断り（`WITNESS_DRAFT_INVALID`）は落ちた欄を`pointer`で、topの欠けたkeyを`missing_keys`で名指す。`independence compile`の`INVALID_TODO_WITNESS_SET`も`missing_keys`・`unexpected_keys`と`pointer`を返す。witness setが無い`witness migrate`も同じ道を示す。並列可否が未記録の案内（`independence_unrecorded`）の次の一手はひな形のコマンドになった。`independence mode`の引数の誤りは足りないflagを名指す。
- doneでない工程（作業中・未着手・blocked・retired）の`todo reopen`は、`STORE_INCONSISTENT/invalid_reopen_binding`ではなく`TODO_TRANSITION_REFUSED/invalid_reopen_transition`で断り、今の状態と「doneの工程だけ開き直せる」こと、その状態に合う次の一手（`done`/`retract`、`start`、`unblock`）を示す。

## 0.85.2 — 2026-11-10

0.85.1の使い通しの点検で、これまで通らなかった道に見つかった所を直す修正版。断りが原因の値・作業と通れる次のコマンドを名指しし、打ち間違いを`ok`で返さない。ホストへの変更：`plan_not_active`の型は`STORE_INCONSISTENT`から`PLAN_NOT_FOUND`、調整済みの計画のverifyの`next_action`は`null`から`"none"`、知らないコマンドは型のあるJSONをstderrへ返す（exit 2は同じ）。

- 知らないコマンドや引数は、素の文でなく`cli_error.v2`の`USAGE`（`next_action: lattice --help`、exit 2は同じ）で返す（a29）。
- `sensor init|sync`に無いpathを渡すと、`ok`でなく`LATTICE_SENSOR_PATH_MISSING`で名指す。`sensor diff`の`--subtree-a|b`が索引のどのfileにも当たらない時は、`LATTICE_SENSOR_DIFF_SUBTREE_EMPTY`で名指す。
- AIの設定フォルダが一つも無いHOMEの`setup`は、`HOST_NOT_PRESENT`に文と`lattice setup --host <...>`を添える。`hooks`の引数の付け忘れは、付け忘れた`--host`と完全なコマンドを示す。
- helpとusageで、付け忘れても補う`--json`を`[--json]`と書く（`status`・`session-context`・`sensor`）。
- 後続の工程がもう始まっている工程の`todo reopen`は、始まった後続（`started_successors`）を名指し、通る道`lattice todo reopen … --reason <text> --override-reason <text>`を示す（a28）。これまでは進行中の工程のための`todo split`を示していた。
- `todo phase accept|reject|reopen`・`evidence promote`・`independence compile`の引数の誤りは、足りないflag（`--evidence`・`--reason`・`--input`）とそれを足したコマンド全体を示す。`phase reopen`はflagの順を問わない。
- `todo show`・`todo note list`・`todo structure`は`--json`を付け忘れても同じJSONを返し、flagの順を問わない。そのコマンドに無いflag（`todo status --plan`など）は`pointer`で名指し、受けるflagと打てるコマンド（`lattice plan show <key> --json`など）を示す。`todo`だけ、または`todo dependency`・`phase`・`evidence`だけでは、`subcommand_missing`で使えるコマンドと例を示す。
- 既にある辺への`todo dependency connect`は、`DEPENDENCY_EXISTS`（exit 1）ではなく、done・block・retireの繰り返しと同じく何も書かずに`unchanged: true`で返し、その辺を名指す（`lattice.todo_dependency_unchanged_result.v1`）。無い辺の`disconnect`は従来どおり`DEPENDENCY_NOT_FOUND`で断る。
- planの断りが、原因の値や作業を名指し、通る次の一手を示すようにした（a27）。`plan create`は、既にあるplan_keyを名指す。同じplanの中で無いtaskを指す辺は`/hard_dependencies/<i>/to/task_id`と正しいid一覧を示す`INPUT_INVALID`で、循環は`dependency_cycle_in_input`と`cycle`（例 `t1 -> t3 -> t1`）で返す（Storeの`STORE_INCONSISTENT`・`DISPATCH_SHAPE_INVALID`は最後の砦として残る）。重複したidは`unsorted`ではなく`duplicate`になる。`plan_not_active`は、storeが壊れた意味の`STORE_INCONSISTENT`ではなく`PLAN_NOT_FOUND`で返る（todo・plan共通）。`plan backchain`は`authoring_ref`を読む前に形を見て、欠けた・壊れた`authoring_ref`を`/authoring_ref`で示し、`schema_invalid`に`problems`を載せる。`plan scope-review`の無いreviewは`input_missing`・`repo_root`・`--review`を示す。repoの外では`plan show`等が`git init`を案内し、`lattice status`の`next_action`は`git init`になる。`todo verify`の`reconciliation_guidance.next_action`はどのplanも`none`。`plan create`のschema（v4・v5）の説明文からNO_PLANの日本語の促しを外し（`design_memo`の欄には残る）、`todo start`・`todo show`はmemoが書かれていれば`design_memo.prompt`を`null`にする。`plan revise`・`plan backchain`のhelpは`[--json]`と書き、欠けたflagの文はplanとtodoで同じ仮置き（`<file>`・`<text>`・`<key>`・`<id>`）を使う。

## 0.85.1 — 2026-11-10

0.85.0の使い通しの点検で残った細かい所を直す修正版。案内と断りが実在するコマンド・足りない引数・捨てた値を名指しし、`--json`の付け忘れで断る所を減らす。

- `sensor diff` と、`--input` に値のある `plan revise`・`plan backchain` も、`--json` を付け忘れても同じ結果を返す（a24）。`--input` の付け忘れは従来どおり `--input` を名指しして断る。
- `setup` の結果で、hooksが `wired` でない時は `state: failed` のまま、`hooks status` の状態名を `code`（例 `HOOKS_NOT_WIRED`）で示す。
- 計画の案内の残りを直した（a22）。`plan create`のschema（v4・v5）は「全taskに設計メモが要る」ではなく、書かない・null・空なら`NO_PLAN`として記録すると書く（検査は変えない）。`plan --help`に`scope-review`を載せ、素の`plan scope-review`や欠けた引数は、使い方の1行ではなく欄と直し方を持つ`INVALID_ARGUMENTS`で返す。`todo --help`・`todo independence --help`に`independence mode`を載せ、`todo independence mode --help`が使い方を返す。全taskが終わり監査が未着手（`gate_ready`）の時、`lattice status`の`next_action`は`lattice todo phase close-unaudited --plan <key> --phase <id> --reason <text>`を示し、`todo done`の助言と`todo phase status`の案内は経緯の説明を外した1行になる。`todo verify`の`registered_unreconciled`は何もしなくてよい状態として、`--json`の`next_action`が`none`、1行表示が`nothing to do`になる。
- 残っていた断りも、足りない引数・捨てた値・正しい工程と次のコマンドを名指しする（a23）。`todo phase review`・`phase close-unaudited`・`split`・`note`の引数の誤りは、`pointer`に足りないflagを、`next_action`にそれを足したコマンド全体を載せる（`phase review|close-unaudited`はflagの順を問わない。`note`は`--message`か`--input`のどちらか一つ）。
- blockedの工程への`todo block --reason`、retiredの工程への`todo retire --reason`は、記録と違う理由なら`not_recorded: ['--reason']`と、残し方（`todo note`、blockなら`unblock`してから`block`し直す）を返す。`todo done`の`not_recorded`は、記録と同じ中身（同じ証拠・同じ文・同じtest result）を挙げない。
- `todo dependency`の`DEPENDENCY_EXISTS`・`dependency_self_reference`・`dependency_task_not_found`は、`--help`だけでなく、その辺や工程を名指して`lattice plan show <key> --json`を示す（`pointer`は`--to-task`/`--from-task`）。
- `todo note --input`と`todo done --test-result`は、plan入力と同じくrepo外の絶対pathも読む。証拠（`--evidence`）はrepo内のpathとgit blobで記録し他の席が検証するので、repo外は従来どおり断り、その理由と`--message`を示す。repo外を受けるpathが無い時の文は「repo内」と言わない。

## 0.85.0 — 2026-11-10

席の側から使い通した点検（0.84.2）で見つかった止まりを直す版。別の席の改訂で作業の持ち主が移らなくなり、最初の計画が一度で作れ、断りと案内が実在するコマンドを名指しする。

- `status`・`session-context`・`plan show <key>`・`sensor init|sync [path]` は、`--json` を付け忘れても同じ結果を返す。これまでは「unsupported command」や`USAGE`で断っていた。出力は元からJSONだけである。
- `setup status` は、Latticeが登録されていないAIを`MCP_REGISTRATION_DRIFT`（不一致）と呼ばず、`MCP_NOT_REGISTERED`として登録の`lattice setup --host <host>`を示す。
- `hooks status` は、そのAIの設定フォルダがHOMEに無い時、`unreadable`ではなく`host_absent`を返し、断られる`hooks install`を案内しない。
- 席の契約に、最初の計画の書き込みで席の工程表（dashboard）が起きることを書いた。
- 断る時は、足りない引数・原因の工程・次に打つコマンドを名指しする（a18）。`todo block`・`retire`・`reopen`・`retract`・`unblock`・`start`・`dependency connect|disconnect`の引数の誤りは、`pointer`に足りないflag（`--reason`など）を、`next_action`にそのflagを足したコマンド全体を載せる。`todo dependency`の引数の誤りは`UNKNOWN_SUBCOMMAND`ではなく`INVALID_ARGUMENTS`になり、flagの順は問わない。
- `todo start`の断りは、blockedなら`todo unblock`を、doneなら`todo reopen --reason`を示す。前の工程がまだpendingなら「先にそれをstartする」と示す（これまでは「doneを記録せよ」だった）。
- done済みの工程に`--message`などを付けてもう一度`todo done`すると、従来どおり何も書かず`unchanged: true`で返し、`not_recorded`で記録しなかったflagを、`next_action`で`todo note`か`todo reopen`を示す。
- 依存の循環を閉じる`dependency connect`は`STORE_INCONSISTENT/merged_cycle`ではなく`DEPENDENCY_CYCLE`で断り、`cycle`に閉じる道の工程を並べる。無い辺の`disconnect`は`DEPENDENCY_NOT_FOUND`になり、同じplanなら`dependency_not_found`と、その工程の今の前の工程（`predecessors`）を示す。
- 他の工程が依存している工程を`todo retire`すると、結果の`dependents`にその工程を載せ、もう待たないことを`next_action`で伝える。`plan show`の`depends_on_count`は、retiredの工程との辺を数えない。
- 別の席が`plan revise`・`todo dependency connect|disconnect`・`plan backchain`で計画を改訂しても、作業中の工程は始めた席の`turn.own`に残る（a16）。改訂後の版へ結び直すstartは、改訂した席でなく、運ぶ前のstartを記録した席の`actor`で記録する。
- 最初のplanを`plan create --template --json`の出力そのままで1回で作れる（a17）。`project_id`と`plan_version`は機械が決める欄になり、書かなければstoreのid（storeが無ければrepo root名）と`v1`で埋まる（`plan revise`の`desired`は現行planの値）。storeと違う`project_id`は`INPUT_INVALID/project_id_mismatch`（`/project_id`、期待値つき）で、Storeへ渡す前に断る。`--template`は`project_id`・`plan_version`を載せず、`plan_key`はrepo root名から導く。`--input`はrepo外の絶対pathも読める。計画のないrepoの`status`の`next_action`は実在する`lattice plan create --template --json`を指し、schemaの説明の`plan scope-review`も実際に打てる引数つきに直した。
- helpと案内が、実在するコマンドだけを名指すようにした（a19）。並列可否の案内の`next_action`は、`declare_coordination_mode`のような名前ではなく`lattice todo independence mode --plan <key> --set <witness|conversation> --reason <text>`などの実行できるコマンド（なければ`none`）で、`todo start`の助言・`todo status`・`session-context`・`independence`が同じ文を返す。`todo --help`から、すでに助言になった「未宣言・失効なら`todo start`は拒否する」の古い一文と、`migrate`の「plan createは空store初期化専用」、actorの値が不正なら拒否するという古い説明を直した。`todo dependency --help`は`connect`と`disconnect`の両方を示す。`todo verify`は`--json`が無ければ判定1行だけを返し（`--json`の中身は変えない）、`registered_unreconciled`の案内は席の経路の`lattice plan revise`を指す。

## 0.84.2 — 2026-11-09

計画がまだ無いrepoで初めての`todo status`が断らないようにし、WindowsでMCPの起動記録が止まる不具合を直す修正版。

- 計画がまだ無いrepoで`todo status`を打つと、`STORE_INCONSISTENT/artifact_missing`で断らず、exit 0で`lattice.todo_status_uninitialized.v1`（`plan_count: 0`と、計画の作り方`next_actions`）を返す。判定は`lattice status`と同じ`isUninitializedTodoStore`で、manifestの無いstoreに計画や他のデータが残っている時は従来どおり断る。gitの外で打った時の`REPO_UNRESOLVED`は、次の手に`--help`ではなく`git init`を示す。
- Windowsで、権限を確かめる道具（`whoami`・`icacls`）の出力をpipeで受けない。同じ瞬間に起きたsensorのdaemonがpipeを継ぐと、道具が終わっても10秒待って`store_unsafe`になり、MCPの起動記録が途中で止まっていた。`whoami`の出力は`icacls`と同じフォルダのfileで受ける（ADR 0194）。

## 0.84.1 — 2026-11-09

同じOSユーザーで動く席どうしを、席の名前で見分ける修正版。

- `LATTICE_SEAT_ID`を設定した席では、既定のactorの`agent`が席の名前になり、`session-context --json`の一番上に`seat_id`が出る。同じOSユーザーで動く席どうしでも、`turn.own`に他の席の工程が混ざらない（これまでは全員が`USER`の値になっていた）。`LATTICE_TODO_ACTOR_AGENT`は今までどおり優先する。`status --json`の形は変えない。
- 書き込みのたびに出る配送の行は、配送に失敗した時だけ出す。配送できた時（`hub_delivered`）と、hubを使わない席（`bridge_only`）では出さない。`todo dashboard ensure`の結果には今までどおり載る。

## 0.84.0 — 2026-11-08

Lattice単体の完成に向けた版。席がLatticeを使う時に、拒否で止まらず、止まる時は直し方が1回で分かることを中心にした。計画は1〜2回で作れ、ターンの始めは一度の読み取りで済み、終わった・外した工程は後続を止めない。

- 最初のplanを1〜2回で作れる（a11）。`plan create`は、定数・nullの欄（`schema`=v5、`lane`=main、`narrative_*`、`compile_binding`、`parent_task_id`、`done_condition`、`gate_policy`=heavy、`predecessor_phase_ids`、空の`hard_dependencies`/`joins`/`phase_accept_dependencies`、辺の`project_id`/`plan_key`）を書かなくてよく、`recorded_at`は時差（Zか±hh:mm）付きの実在するISO時刻なら受ける。断る時は独立な違反を`detail.problems`にすべて載せ、欄の過不足は`missing_keys`/`unexpected_keys`で示す。`plan create --template --json`が最小のv5入力を出し、`plan show`が`hard_dependencies`/`joins`/`phase_accept_dependencies`を載せる。既定のcreate入力と案内（`next_action`）はv4からv5になった。
- `todo dependency connect|disconnect`は、同一plan内の辺ならplan本体を軽い改訂で書き換える（a14）。plan_versionが変わり、結果は`lattice.todo_dependency_revision_result.v1`、理由はplanの履歴noteに残る。これまで、planが持つ辺を`disconnect`すると`cross_plan_dependency_not_found`で断られ、`plan revise`の全入力が要った。台帳に積んだ同一plan辺の除去、plan跨ぎの接続・除去は従来どおり。軽量改訂で表せないplan（create v1〜v3由来・源泉束縛・compile_binding付き）は従来どおり台帳へ積む。台帳に同じ同一plan辺が生きていれば、connectは従来どおり`cross_plan_dependency_duplicate`で断る。辺が無い時の断りには`next_action`（`lattice plan show <plan> --json`）が付く。
- 工程表（gantt）の描画は、工程数・依存数の上限超え、依存の循環、独立性の投影のずれ、図に描けない依存、説明文の量、ページの大きさ、壊れた表示設定（presentation）で断らない。描ける所を描き、何を省いたかを図の上の注記に出す（u03 D-gantt）。注記のcodeは従来の拒否のcodeと同じ。
- `todo start`は、守るもののない理由で止まらない（u03）。独立性記録があって工程が未宣言・失効でも`INDEPENDENCE_UNVERIFIED`で拒否せず、`advisory.guidance`で示す。記録が読めない・HEADを解決できない時は記録なしと同じ助言で通し、警告`LATTICE_START_INDEPENDENCE_UNUSABLE`を出す。壊れた`backchain.json`は`feature_context`を付けない結果（v5）と警告`LATTICE_START_BACKCHAIN_UNUSABLE`になる。readyでない工程への`--parallel-frontier`は無視する。不正な`LATTICE_TODO_ACTOR_*`は未設定と同じに扱う。
- `todo retire`は進行中の工程も外せる。外す前に、その着手に結び付いた未受理intakeを`task_retired`として解放して記録する。
- 受入済み・監査なしで閉じたphaseの工程も`todo reopen`できる。phaseの記録はそのまま残し、再開結果の`advisory`と`todo phase status`の`acceptance_stale`で、受入が古くなったことを示す。
- `todo done`は`--evidence`と`--message`の両方、どちらも無し、を受ける。両方ならmessageへevidence fileの場所とdigestを添え、無しなら「証拠の指定なしで完了した。」を証拠として記録する。
- `todo status`は件数・大きさの上限で拒否せず切り詰める。版9（`lattice.todo_status_result.v9`）になり、`truncated: [{list, total, shown}]`で切った所を示す。
- `lattice hooks install`を入れ直しても、Latticeの項目はその位置で置き換わり、他の製品のhookの位置と並びは変わらない。これまでは自分の項目を消して末尾へ足していたため、位置でhookの承認を覚えるCodexで、他の製品の承認がずれた。
- bridgeを設定していない（または止めている）席では、書き込みのたびにstderrへ出ていた配送の行（`local_only` / `bridge_unconfigured`）を出さない。配送しないのは席の選択で、失敗ではない。`todo dashboard ensure`の結果には今までどおり載る。配送の失敗（`failed`）は今までどおり出す。
- `LATTICE_SEAT_ID`（または`LATTICE_CONFIG_DIR`）を設定した席では、CLIが使う工程表の常駐の台帳も席の置き場（`<席の置き場>/dashboard`）に置く。これまでCLIだけが共有の`~/.lattice/dashboard`を見ていて、bridgeの見る席の置き場と食い違い、同じHOMEを分け合う席はHOMEを差し替えるしかなかった。何も設定しない席は今までどおり`~/.lattice/dashboard`。
- 拒否はどれも、直す欄（`detail.pointer`）、規則（`detail.rule`）、直し方（`detail.next_action`）を1回で返す（a5）。`next_action`は、置き換え用の記号ではなく、実際の値（動かすid、足す・外すkey、打つ`lattice todo start/show`のコマンド）を名指す。状態の拒否は`pointer: null`。他の欄、code、終了コードは変わらない。
- 同じ`task_id`で中身の違う工程が2つある時は、「並べ替えろ」ではなく、そのidが中身の違う形で2回あると言う。
- `lattice session-context --json`は版2（`lattice.session_context.v2`）になり、ターンの始めに一度で読める`turn {actor, startable, own, warning?}`を返す（a3）。`startable`は今着手できる工程、`own`はこの席が着手した進行中・blockの工程（開始時刻、blockの理由、完了条件付き）。storeが無い・読めない時も拒否せず、空の一覧と警告を返す。`status --json`は`project_status.v1`のままで、進行中の仕事がある時は`next_action`で`session-context`を名指す。Latticeは記録して見せるだけで、次の工程を選ばない。
- 順序・状態による拒否は、codeが`TODO_TRANSITION_REFUSED`になり、止めている工程・phase（`blocking_tasks` / `blocking_phases`）と状態を返す。`next_action`は最初に止めている工程かphaseを名指す（a12）。何も食い違っていないのに`STORE_INCONSISTENT`を返さない（`STORE_INCONSISTENT`は記録の履歴の食い違いだけ）。
- 同じ状態への`todo start`（同じagentの着手）・`done`・`block`・`unblock`は、拒否せず`unchanged: true`で成功し、何も記録しない。別の席が進行中の工程への着手は今までどおり断る（a12）。
- `todo verify`は版4（`lattice.todo_verify_result.v4`）になり、まだcommitしていない証拠を`uncommitted_evidence`に挙げて成功する。消えた・変わった証拠は今までどおり断る（a12）。
- 退役した（完了せずに外した）先行工程は、後続を止めない（a13）。着手判定、`todo status`、gantt、Storeの再生のどれでも、`done`と`retired`を「終わった」として扱う。**席は先に0.84.0へ上げること**: 古い版は、退役した先行工程の後に記録された着手を読めずに断る。
- sensorのMCP: 常駐プロセスの本人確認で、挨拶を待つ時間を1秒から5秒にした。負荷の高い機械では、起動直後の常駐プロセスが挨拶を返すまで数秒かかり、動いている常駐プロセスを「本人でない」と見誤って`lattice sensor index`と`daemon stop`が断られていた。相手がいない・違う挨拶が返った時は、今までどおりすぐに答える。

## 0.83.0 — 2026-11-08

Latticeが作った「止まるだけで何も守らない拒否」を外す見直し（u03）と、工程表が一部の不整合で全体ごと見えなくなる停止の修理を中心にした版。

- 工程表（公開・手元のgantt）は、Storeが不整合でも全体を500にしない。表示用の読み取り（`readTodoStoreForDisplay`）は、確認済み・未確認・最後に確認できた版・読めない、のどれかを示して描く。表示は何も書かないので、拒否しない。
- ganttの「次に着手できる」は、`todo status`・`todo start`と同じ判定（`createTodoReadiness`）から描く。完了せずに退役したtaskの後続を、着手可能と描かない。
- 計画をまたぐ依存で、相手の工程が消えた・接続が古い版に結ばれたまま（`endpoint_missing` / `binding_stale`）でも、着手判定を止めない。`todo status`は版8（`lattice.todo_status_result.v8`）になり、`cross_plan_findings {total, entries}`で見つかった問題を示す（本文は先頭32件、件数は全数）。Storeは後継版へ接続を結び直し、壊れた修理は隔離して報告する。`dependency disconnect`の`tolerateStaleBindings`は無くなる。
- taskごとの完了条件（`done_condition`）を、計画を書く人が書ける（`lattice.plan_create_input.v5`、`lattice.todo_plan.v8`）。Latticeは記録して見せるだけで、評価も完了の記録もしない。
- 計画の改訂は、taskの状態に関わらず行える。引き継いだtaskは、記述・接続・工程が変わっても状態を保つ。`todo retire`は未着手・blocked・doneから使え、既に退役済みなら`unchanged: true`で成功する。
- Storeの読み取りは、時計の逆行・未来の時刻で拒否しない（順序は連番とhash鎖）。CRLFでcheckoutされた記録は、読む時にメモリ上で戻す。構造の鮮度による開始の門（structure lifecycle gate）は外し、鮮度は表示に残す。ロックは持ち主の識別が取れなくても弱い持ち主として扱い、10分を超えて放置された他者・旧版のロックは自動で回収する。
- `todo`の書き込みコマンドは、どこに`--json`を付けても失敗しない（出力は元からJSON）。
- dashboardのlifecycle記録・登録簿（`projects.json`）、hubの端末登録簿（`terminals.json`）が壊れていても止まらない。壊れたfileは`.invalid`として脇へ移し、警告を出して残りを読む。hubの非公開一覧（`public-visibility.json`）が壊れた時は、何も隠さないのではなく公開一覧を空にする。
- bridgeのsupervisorが同じ設定で2つ起きた時、pidfileに載っていない方が自分で終わる（3秒ごとに確かめる）。0.82.0で、片方が3秒ごとにbridgeを起こし直し続けていた。
- sensorのMCP: 同じprojectの2つ目の直接セッションは終了せず、読み取り専用で動く。監視が劣化している間の古い答えは、拒否せず注記（`structuredContent.freshness`）を付けて返す。`lattice-mcp`は知らない引数を警告して無視する。
- runtimeの止まり方を、自分で抜けられる形へ直す（u03）。lifecycle / pull / start-binding のlockは完成したbytesだけを一時fileからhard linkで公開し、古い版が残した空・破損lockは10秒後に自動で回収する。hard linkの無いfilesystemでは従来の排他作成へ戻る。別schemaのlockは新しい版の持ち主とみなし、回収しない。
- `todo retract`は`.lattice/runs/`の迷いentryで止まらず、撤回するstartに結び付いた未受理intakeを自動で解放して記録する（止まった席は再認証できれば再開してからdetach）。読めないrunは警告`LATTICE_RETRACT_RUNS_SKIPPED`で示す。
- `run close`は未完了でも拒否しない。pull runは残りのintakeを解放して`released_task_ids`を、legacy/managed runは`abandoned_todo_ids`を記録して閉じる。managed runは残ったworkerを止め、作業木は残す。`RUN_NOT_COMPLETE`はcloseから出なくなる。
- managed runの`run close`/`run abandon`が止めたworkerの作業木を自分で回復する。その木に入れたworkerとprocess groupが全員いなくなったと確かめられた時だけ、残った`index.lock`を判定した同じinodeに限って消す（生きている・再認証できない持ち主のlockは残す）。最後のcheckpoint以後に書かれたpathは`worker_processes_terminated.kept_worktrees`に記録し、closeもabandonも失敗させない。
- managed runtimeは、exec後の実行imageを観測できない時もpre-exec検証で起動する（観測できて食い違う時は従来どおり止める）。
- 後発競合のholdは影響群（affected closureと、finding pathに触れるTODO）だけに掛ける。carry-over witnessを作れないだけの無関係TODOは止めずに続け、そのorigin receiptは`hold_decided`の継続集合で受理する。
- 試験とCIだけの変更: PRのCIは、変更が届く範囲（import でつながる試験と、変わった試験）だけを走らせる。mainへの統合・tag・手動実行は全部を走らせる。bridge試験は固定portをやめて空きportを使う。

## 0.82.0 — 2026-11-08

昨夜（11/7 23:26）計画の改訂で工程記録が整合しなくなり、公開の工程表が500になった件の修理を中心に、席へ早く配るための版。

- 計画の改訂（`plan revise`）は、望む全体像と、旧taskごとの継続方針（carry / reset / retire）だけで行える。先行版・版digest・移行は機械が導き、証拠と旧版は残す。
- 改訂で、計画をまたぐ依存（journalに記録した接続）が古い版のtopologyに結ばれたまま残る不具合を直す。Storeは改訂の公開前に、引き継げない接続を断る（`binding_stale`を公開後に残さない）。既に公開済みの後継版の接続を結び直す公開API（`rebindTodoCrossPlanDependencies`）と、Planの引き継ぎ判定（`validateBindingCarry`、`src/plan-revise.mjs`）を加える。公開後の読み取りが失敗しても、改訂が確定したことを報告する。
- 工程の注記（note）の全履歴を、求めた時だけ返す（`includeHistory:true`）。既定の返り値は変えない。
- Windowsで、使い回されたPIDの別プロセスを、書き込みロックの持ち主と取り違えて回復しない不具合を直す。開始時刻はハンドル無しで読み、存在の確認を先に行う。
- Linuxほか（launchdもStartup folderも無いOS）のbridge常駐を製品に入れる。`bridge setup/reconfigure`は`<席のroot>/bridge-linux/`にsupervisorのdescriptorとpidfileを置き、`lattice-bridge-supervisor.mjs`を切り離して起こす。`todo dashboard ensure`の配送回復がmacOSのlaunchctlを探して非ゼロで終わる停止を無くす。起動・ログイン時の自動起動は持たない（箱の再起動後はsetupが`bridge reconfigure`を再実行する）。
- 試験とCIだけの変更: sensor試験の常駐プロセスの本人確認付き片付け、CIの全手順実行、PRの古いCIの自動取り消し、macOS CIの工場Node。

## 0.81.0 — 2026-11-07

- 席は`LATTICE_SEAT_ID`で自分を名乗れる。機械が`seat_id`を導き、席の表示・配信状態（bridge設定、dashboard登録簿、receipt）を`~/.lattice/seats/<seat_id>`へ分ける（`LATTICE_CONFIG_DIR`が優先）。bridge設定の端末識別と既定actor hostも席ごとになる。未設定・不正な値は無名の席になり、何も止めない。
- runtimeの多段epoch storeで、heartbeatの追記直後に再開の照合が確定済みの起動記録を拒否する競合を直す。確定した起動の前置き（prefix）が鎖に残っていれば受け入れ、hold / commit / resume の制御は変えない。
- Storeに段階改訂v5（`lattice.phase_todo_revision.v5`、backchainなしのv7 desired plan）の読み手と書き手を登録する。既存の改訂key・版digest・carry検査・v4 backchainの扱いは変えない。taskのcarry projectionは`todo-store-view.mjs`へ移し、`todo-store.mjs`は同じ関数を再exportする。
- `plan create`は現在のv4入力で、既存Storeにも同じprojectの新planを追加できる。
  既存keyの上書きや暗黙revisionは行わず、phaseと任意backchainを保持する。
- `lattice.project_status.v1`のfield形を維持し、`can_create_plan`はready/active_runでもtrueを返す。
  hooks/Peertable等の消費者は初回初期化専用のflagとして扱わない。next_actionの優先順とkeyは維持する。
- 入力の依存・join等の並び順違反に、失敗したfield/indexと規則を表示する。
  `plan create`/`todo migrate`の既存error codeは維持し、配列の自動並び替えは行わない。

## 0.80.0 — 2026-11-07

全体改修の途中版。終わるまで待たず、席の挙動が変わるたびに小さく版上げして実際の使い心地を測る方針に切り替えた最初の版。runtime層（run/adapter/supervisor）のコードに変更はない。

- 配布binから到達しない研究実装（rc1〜rc4、boundary/control/treatment compiler、bounded-seam、seam-transform、二つのexecutor）約2万行とその試験を削除する。製品の挙動は変えない。
- 工程記録（store）の書き込みロック・note lockが、持ち主の端末とPIDの消滅を見て自分で回復する。中断した工程の公開（publication）は再開時に前へ進める。確定済みの書き込みはロック解放や他者の回復を経ても保たれる。
- 既存の工程記録へ通常の計画を足せる口（authored plan membership）を公開APIとして出し、計画の検証診断と著述の契約を共有する。初期化の一時的なroot競合と、Windowsの既知のbootstrap競合を、既存の宛先に触れず分類して回復する。
- Windowsでreceipt公開の一時失敗を再試行する。試験の片付けはhandle解放を待って再試行する。
- 文書: 製品の機能図・ライフサイクル図、特許請求項との対応表、席の契約（AIが言うこと・機械が導くこと）。

## 0.79.5 — 2026-10-29

以下の受入済み修理をまとめる版の候補。b61の元原因・回復、旧dashboard runの実終了、元のWindowsアクセス違反との同因は未確定のまま保持する。今回の版更新自体にruntimeの追加変更はない。

- dashboardのstore読取りで、root/manifestの不在、アクセス/I/O失敗、manifest不正、参照artifact欠落を区別して親journalへ記録する。登録・store・配信集合・health JSONの形式は保つ。
- setupの設定置換でumaskにかかわらず既存modeを保持し、同時にmodeを変更された設定は上書きしない。
- macOSの製品CIでjob専有Nodeを使い、共有Homebrewの所有者・modeを変更せずLaunchAgentの安全条件を満たす。
- 通常MCP起動のwrapper版・sensor版、run/PID/birth、実direct/proxy経路とinitialize受信・応答の実write完了を、本文を含まない有限の私有receiptへ記録する。記録I/Oと権限検査はworkerへ分離し、失敗や累積64枠の満杯では記録を省いて起動を続ける。短命な起動は欠測し得る。client受信・tool成功・exit/signalは保証しない。

## 0.79.4 — 2026-10-26

版の更新だけで、旧集約記載b61や元のWindowsアクセス違反が解消したとは判定しない。b61の元原因・回復は未確定のまま保持する。今回の候補は以下の受入済み修理を配布するための版更新で、runtimeの追加変更はない。

- MCPの同時起動で、daemonの起動保護期限内にproxyが先にdegraded modeへ移る不整合を修理する。生存する同版の起動所有者だけを元の固定期限まで待ち、実helloの照合と単一daemonへの合流を維持する。

- Nodeのcppgc wrapper/Realm寿命修理を含むruntimeをWindowsとLinuxの製品CI内で使用する。既知の影響版（24.2〜24.21、26.0〜26.9）はsensor/MCP共通の起動前判定で修正版への更新を案内し、packageのruntime契約も揃える。ホストのNodeは入れ替えない。元Windowsアクセス違反との同因は引き続き確認中。
- dashboardの通常起動に小さいsupervisorを接続し、実終了・段階・所有終了要求を有限receiptへ保存する。監督消失はunknownで保持し、次ensureの二重起動を防ぐ。WindowsのDWORD終了値も保持する。
- dashboardのrun/ensure記録の公開処理を共通化し、Windowsの一時的な置換拒否を有限時間待つ。解除されなければ旧記録と元errorを保持して失敗を返す。
- 配信確認のcatchで落ちていた許可済みsubreasonを段階とともに残し、bridge statusで最後のdashboard終了を読めるようにする。


- bridgeの停止要求の発行とdaemonの自律終了を同じ停止遷移で順序付け、既にdisabledの設定でも停止receiptを失わないようにする。並行要求は同じnonceへ合流し、終了処理の失敗は非0で返す。

## 0.79.3 — 2026-10-25

### 修正

- 索引処理のparse workerを終了するとき、初期化と処理の完了を待ち、終了メッセージから自然に終了させる。poolの破棄は再利用中のworkerも回収し、実際の終了まで待つ。異常時の強制回収は維持する。Windowsで観測したnativeヒープ破損の書込み元と、元のアクセス違反との同因は引き続き調査している。
- MCPの親消失試験は、serverの初期化応答で起動完了を確認してから親を終了させる。起動が遅い場合にも同じ終了契約を検査し、試験で起動したprocessの終了を確認する。接続初期化を待つ別の試験にも有限の待機と段階ごとの失敗情報を加える。
- 商用ライセンスの連絡先を現在の窓口へ更新する。

0.79.2で加えたMCP起動段階の分類と配布版の記録を含む。版の更新だけで過去のMCP起動失敗が解消したとは判定しない。

## 0.79.2 — 2026-10-23

### 修正

- MCP起動例外の発生版が常に`0.0.0`になっていた。配布packageの版を記録し、内蔵serverの読込・生成・起動のどこで例外が起きたかを固定の分類で区別する。既存の故障記録と未解決状態は保持する。この診断改善だけで過去のMCP起動失敗が直ったとは判定しない。

## 0.79.1 — 2026-10-23

### 修正

- 文書検査がrepo内の別Git worktreeへ再帰して、その隔離treeの履歴リンクを製品文書の欠落として報告していた。子checkoutの`.git`を検出して走査から外し、現在のrepoの文書だけを検査する。

## 0.79.0 — 2026-10-23

### 追加: 最終成果から機能を逆算する工程作成

- `lattice plan backchain --input <file> --json`を追加。操作AIが最終成果から必要な機能を逆算して宣言し、Latticeが各工程の必要・提供機能、提供元、後続への依存を検査して工程を登録する。提供元がまだ分からない機能は理由と次の問いを残せる。
- 機能契約をplan versionへ束縛し、`todo show`と`todo start`へ全体目的、受入条件、必要・提供機能、後続の利用を同梱する。旧planの応答は維持する。
- ゴール変更を同じ入口で後継plan versionへ反映する。追加・退役・再実行・理由付きcarryを扱い、無関係な完了結果を保持する。作業中ToDoの着手束縛は新versionへ結び直し、同じ入力の再実行で版を増やさない。
- Claude・Codex・Cursorの対応hookは「Latticeで工程作って」という依頼に逆算の正規入口を示す。Lattice内部からAIは起動しない。

### 修正

- 隔離checkoutの`npm test`が内蔵sensorのbuild不在で大量に失敗していた。製品test入口がsensor依存の導入とbuildを先に行う。GitHub CIと公開workflowの重複した事前buildは外し、同じ正規入口で検査する。
- WindowsのHub設定テストが無関係な固定ポートの競合で失敗するのを直し、空きポートを実bindで選ぶ。
- 製品testがCPU数だけsuiteを並行実行し、各suiteの子processでmacOS runnerが過負荷となっていた。同時suiteを最大4本にして、競合介入・故障報告の時間競合を抑える。3対象suiteの4並列実測で成功を確認した。

## 0.78.1 — 2026-10-12

### 修正: projectごとのページが、記録された端末名をそのまま出していた（ADR 0198）

- 0.78.0は、これから書く記録とhubの公開一覧からOSのhost名を外したが、projectごとのページの作業記録の欄
  （「来歴…記録者 端末名/agent」）は、過去の記録に書かれた端末名をそのまま出していた。ページはhubを通って
  誰にでも配信される。
- ページは、端末の公開label（`terminal-` と16進12桁）の形の名前だけをそのまま出す。それ以外の名前は、
  OSのhost名も席が付けた名前も、同じ名前に同じ番号を振った「端末1」「端末2」に置き換える。
- 手元のdashboardと静的な `todo gantt` の出力も同じ表示になる。元の名前は記録そのもので読める。
- 記録の本体は変えない。`agent` はそのまま出す。作業記録の本文は対象外。

## 0.78.0 — 2026-10-12

### OSのhost名をjournalと公開landingへ出さない（ADR 0197）

- `LATTICE_TODO_ACTOR_HOST` の無いTodo操作は、OSのhost名を `actor.host` へ書いていた。journalは
  repositoryへcommitされるので、公開repositoryでは持ち主の名前を含むhost名が誰でも読めた。
- 端末がhubへ送る `display_name` もOSのhost名で、hubは公開landing（HTMLとJSON）へそのまま出していた。
- どちらも、端末ごとの乱数の識別子から一方向に導いたlabel（`terminal-` と16進12桁）に替える。同じ端末は
  journalでも公開landingでも同じlabelになり、端末の区別は残る。識別子は
  `~/.lattice/bridge-hub-terminal.json`（bridge-hubの識別子と同じfile）で、無ければ最初の操作が作る。
  読めず作れない端末のhostは `host` になる。
- hubは、端末の自己申告の名前を公開一覧へ出さない。公開の名前は、`public-visibility.json` の新しい任意の
  キー `terminal_display_names`（labelをキーにした対応表）に書いた名前、無ければlabelになる。古い版の
  端末がhost名を送ってきても、公開landingには出ない。
- 明示の `LATTICE_TODO_ACTOR_HOST` は今までどおり優先する。過去のjournalは変わらない。
- 注意: 旧い既定のhostで行った `todo start` を、新しい既定のhostでは `todo retract` できない
  （`start_actor_mismatch`）。retractする時だけ `LATTICE_TODO_ACTOR_HOST` に旧い値を渡す。
- 名乗りの無い操作の `agent` は、今もOSの利用者名から作る（今回の対象外）。

## 0.77.0 — 2026-10-07

### 漏れた通信の失敗を内部故障と分け、重大度を落ちた面で決める（ADR 0196）

- CLIのtyped契約の外へ漏れた例外は、原因を見ずに `LATTICE.CLI_INTERNAL_FAILED`・`high` で記録していた。
  通信の失敗（接続の切断、時間切れ）が漏れた時も、内部故障の `high` になっていた。
- 漏れた通信の失敗は、`LATTICE.CLI_TRANSPORT_UNHANDLED` として別に記録する。製品が通信の失敗を型つきで
  返せなかった、という対処不良の記録である。観測したcodeは `safe_context.cause_code` に載る
  （`fetch failed` のように、codeを `cause` の側に持つ例外からも拾う）。
- その重大度は落ちた面で決める。何も書き換えないと確かめた面（`run.list`・`todo.status`・`todo.verify`）は
  `warn`、書き換える面と確かめていない面は `high`。
- 取消（`AbortError`）は記録しない。
- `todo` は、漏れた `fetch failed` を `CONTRACT_VIOLATION`（呼び出し側の契約違反）と答えていた。
  `INTERNAL_FAILURE` と答え、記録に乗せる。
- 処理している通信の失敗（hubへの配達、BugHubへの送信、heartbeat）と取消を記録しない動きは、変わらない。
- 通信でない内部故障とMCPの起動失敗は `high` のまま。送る項目は増えない。

## 0.76.0 — 2026-10-03

### 修正: 故障や解決の直後の送信が、受け口に断られていた（ADR 0195）

- 0.74.0・0.75.0では、報告の `observed_at` を秒へ切り捨てて作っていた。BugHubは、記録の時刻が
  `observed_at` より後の報告を断る。記録と同じ1秒の中で送ると `observed_at` が記録より前になり、
  422 `invalid_report` で断られた。自動送信は記録の直後に走るので、ほとんどの場合これに当たっていた。
- 断られた報告は、最大1時間遅れて送り直されていた。記録は失われていない。
- `observed_at` を、送る時刻と、載せる記録の時刻のうち最も後の時刻にした。直後の送信が最初の1回で届く。

### 送信の経路を確かめる `reporting verify`

- `lattice runtime-errors reporting verify --json` を足した。記録を載せない空の報告を1通送り、合鍵・署名・
  受け口までの経路・受領の署名を確かめる。確かめられた時だけ `verified`・exit 0。
- storeの記録と受領の印には触れない。受け口は受領を記録するだけで、issueも通知も動かさない。
- 送信を有効にしていない端末と、合鍵の無い端末では、networkへ触れない。
- 受け口は端末×製品ごとに1分に1回まで受ける。`report` と続けて打つ時は1分空ける。

## 0.75.0 — 2026-10-03

### runtime errorの収集と送信がWindowsで動く（ADR 0194）

- Windowsでは、Latticeの故障を1件も記録できなかった（0.73.0からは `collection: "unsupported"` と答えていた）。
  storeを本人だけが触れる形で置けると確かめる方法が無かったためである。Windowsでも記録し、送れるようにした。
- 確かめ方: `icacls` でDACLを読み、本人・SYSTEM・Administratorsへの許可だけで出来ている時だけ使う。
  それ以外は、POSIXと同じく `store_unsafe` で止める。
- 置き場（Windows）:
  - store: `%LOCALAPPDATA%\Lattice\runtime-errors\`。このフォルダは継承を切って本人・SYSTEM・Administrators
    だけに絞る。他のaccountが触れる形で中身があるフォルダは、絞らずに止める。
  - 送信の設定: `%LOCALAPPDATA%\Lattice\runtime-error-reporting.json`
  - 合鍵: `%LOCALAPPDATA%\bughub\product-credentials\lattice.json`。他のaccountが読める形なら
    `credential_unsafe`（理由 `acl_not_owner_only`）で、送らない。
- Windowsで収集を有効にするのは `lattice runtime-errors reporting enable --json` である。有効にするまでは
  `collection: "disabled"` を返す。`unsupported` は、macOS・Linux・Windows以外のOSの答えとして残る。
- macOS・Linuxの動きは変わらない。
- 所有者は確かめない（`icacls` は所有者を返さない）。理由と範囲はADR 0194に書いた。

## 0.74.0 — 2026-10-03

### runtime errorの送信をLattice自身が持つ（ADR 0193）

- Latticeが、未受領のruntime error記録をBugHubの製品報告の受け口へ自分で送る。これまでは工場
  （dotagents）のreportが運んでいた。
- **既定では通信しない。** 送るのは、端末で `lattice runtime-errors reporting enable --json` を打ち、
  BugHubの持ち主が合鍵のfile（`~/.config/bughub/product-credentials/lattice.json`）を置いた端末だけ。
  どちらかが欠ければnetworkへ触れない。設定を変えていない端末の動きは今までと同じ。
- 新しいcommand:
  - `lattice runtime-errors reporting <status|enable|disable> --json`
  - `lattice runtime-errors report --json`（未受領の分を今送る。受領まで済むか、送るものが無ければexit 0）
- 秘密は通信に載せず、送るバイト列と時刻へのHMAC-SHA256署名だけを付ける。受領済みにするのは、
  署名つきの200が返った時だけ。届いたか分からない時は未受領のまま残し、後から送り直す。
- 送る時機: 故障を記録した直後と、以後のCLI実行（`hooks` を除く）の終わりに、切り離した子processで送る。
  CLIの応答は待たせない。1分に1回まで、同じ中身の送り直しは1時間に1回まで。
- 送信を有効にした端末では、工場の設定が無くても収集が有効になる。
- `LATTICE_RUNTIME_ERROR_REPORTING=0` は、既定の置き場の送信設定を読まない（試験と自動化の口）。
- Windowsは収集に対応しないので、送信も `unsupported` と答える。

## 0.73.0 — 2026-10-03

### runtime errorの収集: 対応しないOSは `unsupported` と答える

- Windowsでは、`lattice runtime-errors snapshot`／`diagnostics` が `collection: "disabled"` を返していた。
  設定が有効でも同じ答えで、「設定で止めている」のか「このOSでは収集できない」のかを区別できなかった。
  Windowsでは `collection: "unsupported"` を返す。`status` は `not_applicable`、`cursor` は0、記録は空、
  `diagnostics` のキーは今までと同じ。
- 収集そのものは変わらない。Windowsではstoreの所有者と権限をPOSIXの形で確かめられないので、記録を作らない。
- 受け側の前提: dotagents `49709de` 以降（`unsupported` を受け入れる）。

## 0.72.1 — 2026-10-03

### 修正

- `factory-reporter.json` の `host.profile` が `linux` の端末で、runtime errorの収集が無効になっていた
  （`lattice runtime-errors diagnostics` が `collection: disabled`）。Latticeが受ける語の一覧に `linux` が無く、
  設定全体を無効とみなしていた。工場のLinux workstation（rabbit）では、故障が1件も記録されていなかった。
  dotagentsの契約と同じ5語（`server`・`mac`・`linux`・`wsl`・`windows-native`）を受ける。
- 変わらないこと: Windowsでは収集しない。storeの所有者と権限をPOSIXの形で確かめられないので、
  書き込みを `store_unsafe` で止めている。設定の置き場（`%LOCALAPPDATA%\dotagents\factory-reporter\config.json`）も
  読まない。`windows-native` の語は受けるが、記録は作られない。

## 0.72.0 — 2026-10-03

### runtime error記録: 落ちた面と例外の分類（`safe_context`）

- BugHubの `LATTICE.CLI_INTERNAL_FAILED`（mac-kite、26回）は、どのcommandで落ちたかが記録に無く、
  原因を確定できないまま閉じた。新しい記録は固定語彙の分類 `safe_context` を持つ。
  - `command_kind`: 落ちたCLIの面（`run.list`・`todo.start` 等、Latticeが持つ一覧の語だけ。無ければ `other`）。
  - `error_kind`: 例外の種類（`Error`・`TypeError`・`RangeError`・`SyntaxError`・`ReferenceError`・
    `AggregateError`・`SystemError`、それ以外は `other`）。
  - `cause_code`: Nodeが付けるerror code（`ENOENT`・`ERR_MODULE_NOT_FOUND` 等。無ければ `none`）。
  - 3つは必ずそろえる。message本文・path・引数の値・stackは載せない。
- fingerprintは、分類つきの記録では
  `sha256(product \0 component \0 error_code \0 message_template \0 command_kind \0 error_kind \0 cause_code)`。
  原因が違えば別の記録（BugHubでは別のissue）になる。分類を持たない旧記録は前の式のまま残り、
  新しい発生は旧記録へ加算されない。
- `todo` のcommandがtyped契約の外で落ちた時（`INTERNAL_FAILURE`）も、run系と同じ
  `LATTICE.CLI_INTERNAL_FAILED` として記録する。これまでは記録されなかった。
- 受け側の前提: dotagents `898c6e1` 以降（`safe_context` を受け入れ、同じ式でfingerprintを照合する）と、
  BugHubの lattice 許可キー（`command_kind`・`error_kind`・`cause_code`）。

## 0.71.2 — 2026-10-03

### 修正

- `todo dashboard ensure` が、登録簿のlock待ち切れ（`DASHBOARD_REGISTRY_BUSY`）やdaemonの無応答
  （`DASHBOARD_DAEMON_UNRESPONSIVE`）などを `INTERNAL_FAILURE` とstackの抜粋で返していた。
  登録簿とdaemonの故障はcodeと `detail`（`reason`・`next_action`）を持つtyped errorとして返す。
  再実行で解ける種類は `next_action` に `lattice todo dashboard ensure --json` を示す。
- 登録簿のJSONが壊れている時のmessageから、localの絶対pathを外した。

## 0.71.1 — 2026-10-03

### 修正

- 作業ディレクトリが消えた場所（閉じたworktreeに残ったshell等）から実行すると、run系などのcommandが
  `INTERNAL_FAILURE` を返し、内部故障（`LATTICE.CLI_INTERNAL_FAILED`）として記録されていた。
  todo・status などは Node の生のstackで落ちていた。どれも `lattice.cli_error.v2` の
  `CWD_UNAVAILABLE`（exit 1）で返し、内部故障としては記録しないようにした。
  cwdを読まない `runtime-errors`・`bridge`・`hooks`・`setup`・`factory-diagnostics` はそのまま動く。

## 0.71.0 — 2026-09-30

### sensor: 上流 CodeGraph の追従（49c11fc..7639c78、368コミット）

- 上流の抽出・解決・explore・MCPの改良を取り込んだ（fix 191、feat 56、perf 3）。主なもの:
  名前解決の精度向上、Expo Routerの画面遷移（`navigates` 辺）、生成ファイルの内容判定、
  索引の書き手ロック（二重writerの防止）、sub-projectの自動採用、explore の予算配分の改良、
  定義ごとにまとめる `callers`/`callees`、存在しない記号を近い名前へ黙って置き換えない（候補を提示）。
- 索引は開いた時点で段階的に更新される。DBスキーマは15、抽出版（EXTRACTION_VERSION）は28へ上がる。
  手動の再索引は要らない。
- Latticeの契約は保つ: 状態の置き場は `.lattice/sensor` に固定、install/uninstall/upgrade は拒否、
  `callers`/`callees --exact-path` と各要素の `edgeKind`/`valueRef`/`valueWrite`、実行モードの申告（ADR 0049）。
  決着の理由は `sensor/UPSTREAM.json` に記録した。

### 修正

- 索引の合成段階が、Latticeの辺の列（confidence・resolved_by）を持たない一時表を使い、
  SQLの列数不一致で失敗していたのを直した。
- C/C++で、関数形マクロと同名の呼び出しを「値の読み取り」として数えていたのを直した（wasm・nativeとも）。
- 未解決参照の読み出し順が索引の選び方で変わり、手順表示の順が揺れていたのを、挿入順に固定した。
- Lattice本体が、sensorの「記号が無い」に候補の提示が付いた形も「無い」と読むようにした。
- sensorがgitの一覧経由で `.lattice/`（Latticeの状態置き場）の中のファイルを索引し、変更として数えていたのを直した。
  runが置くscriptが「追加」と数えられ、実行中の再compileが索引を古いと判定して、findingの記録を拒んでいた。
- Windowsで、viewerのtrailの置き場のパスに `\` が混じり、保存が拒否されていたのを直した。

## 0.70.0 — 2026-09-30

### 追加

- `todo phase accept --evidence <file>` と `todo phase reject --reason <text> --evidence <file>` を追加した。
  commit済みの監査fileから、reviewのevent digest・証拠記述子・必須evidence slotをLatticeが組み立てる。
  これまでは記述子（blob oid・sha256）と自己digestを手で書くしかなく、監査を閉じられなかった。
  必須slotが複数あるPhaseは、1つの証拠を流用せず `--input` を案内する。

### 修正

- `phase accept|reject --input` の形が合わない時、期待する形と `--evidence` の案内をerrorへ載せる。

## 0.69.5 — 2026-09-26

### 修正

- 旧evidence blobやimport sourceが消失しても、未検証の表示を残して通常のToDo操作を続けられるようにした。
  新しく記録する証拠は書込み前に検証し、`todo verify`は未検証を報告する。
- 複数taskの旧証拠が不達でも、`evidence promote`で順に再束縛できるようにした。

## 0.69.4 — 2026-09-25

### 修正

- 工場向けruntime errorスナップショットに、製品が保存済みの最終発生版を載せる。
  BugHubが現在の導入版と発生版を区別できるようにする。

## 0.69.3 — 2026-09-22

### 修正

- 完了サイン（intake accept）が、その工程だけの予定外の書き込みを競合として拒んでいたのを直す。
  自分の範囲が増えた分は `added_paths` として記録し、サインは出す。他の工程のファイルと重なる衝突は、これまでどおり止める。

## 0.69.2 — 2026-09-22

### 修正

- DHCPで端末のIPが同一subnet内を移動した時、bridgeの実際の待受と稼働記録・health・生存確認を
  一致させる。正常な中継を故障と誤認して再設定を繰り返す状態を解消し、Hub登録も移動に追従する。
  起動時と稼働中のどちらも、設定IPの手書き更新や手動の停止・再設定を不要にする。

## 0.69.1 — 2026-09-21

### 修正

- dashboard daemonのhealthが応答しない時、終了済みdaemonのPIDを無関係なprocessが再利用していても
  生存中と誤認して`DASHBOARD_DAEMON_UNRESPONSIVE`で停止する不具合を修正。
  OSが観測するprocess開始時刻をdescriptorの記録時刻と照合し、再利用PIDはsignalせず正規の
  `todo dashboard ensure`によるspawn復旧へ進める。macOS・Linuxの`ps`開始時刻とWindowsの
  PowerShell UTC ticksを同じepoch時刻へ正規化する。

## 0.69.0 — 2026-09-10

### 追加

- `lattice setup`でClaude・Codex・Grok・CursorのMCP登録と対応する製品hookの準備を一括実行する。
  設定の読戻しと実MCPの接続確認まで行い、`lattice setup status`で機能別に診断できる。
- 初回・再実行・更新で既存の追加引数、環境変数、他製品の登録、設定コメントを保持する。
  JSONCとTOMLの構文を解析し、変更前の設定を保存して対象項目だけ更新する。
- Windowsの製品hookとGrokの製品hookは機能別のtypedな未対応として返す。
  対応するMCP登録は続行し、未対応が残る結果は非0で返す。

### 修正

- ClaudeとCodexの設定先指定をMCP登録と既存hook installerで共通化する。

## 0.68.3 — 2026-09-06

### 修正

- 配信一覧の一時ファイルをディスクへ同期してから置き換える。停電前に内容の確定を要求しない共通保存処理を修正。
- Windowsの再設定で、再起動前の終了済みPIDが残っていると復旧できない不具合を修正。
  英語のtaskkillメッセージによる判定を撤去し、プロセスの存在を確認する。

## 0.68.2 — 2026-09-06

### 修正

- 最長依存経路に含まれる工程を退役させると、工程表全体がHTTP 500になる不具合を修正。
  経路計算と描画を同じ正規化済み工程集合から導出する。別途渡していた経路入力と重複照合を撤去し、
  退役した工程へのフェーズ依存も着手判定から除外する。Windows・macOS・Linux共通の修正。

## 0.68.1 — 2026-09-05

### 変更

- npm公開をGitHub ActionsのTrusted Publishingへ移す。mainの製品検査後にOIDCで公開し、
  毎回の本人認証と長期有効なnpm tokenを公開手順から外す。

### 修正

- dashboardのMarkdown表示に必要な3ライブラリを配布時の依存へ移す。global install後に
  `unified`を読み込めずdashboardが起動しない不具合を修正した。
  公開前にnpm配布物だけを導入してdashboard入口の読込を確認する。

## 0.68.0 — 2026-09-05

### 修正

- 工程登録が成功しても公開配信の欠落が見えなかった。`status`とToDo保存操作は、既存の工程結果を
  保持し、stderrの`lattice.dashboard_delivery.v1`で端末内のみ・hub配信成功・配信失敗を返す。
- 設定済みbridgeの常駐欠落・実行体のずれを工程入口で復旧する。公開先の設定自体が失われている場合は
  未設定を明示し、公開先を推測して有効化しない。
- hub付き`bridge setup`／`reconfigure`はdashboard起動と、hubの登録・一覧掲載・工程HTMLの中継までを
  確認する。配信できない時は設定保存を成功報告の代わりにせず、設定を保持したまま非0を返す。
- 配信確認は全OS共通とし、常駐の復旧には各OSの既存入口を使う。版だけのずれは既存の自動更新に任せる。
  bridgeのstdoutは既存のv4を維持し、配信結果はstderrへ返す。
- Windowsで文書検査が`spawnSync npm.cmd EINVAL`となる呼出しを、npmが渡す公式JS入口の直接実行へ修正した。
- npm 12で変わった`npm pack --json`のobject形式を文書検査が読めず停止する不具合を修正した。
  npm 11の配列形式も引き続き扱い、不正な応答は検査エラーにする。
- Windowsで工程ファイルの並行読取中にatomic renameが一時的な`EPERM`で失敗する現象を修正した。
  同じ差し替え操作を短く待って再実行し、恒久的な拒否は元のエラーで返す。
- Windowsのprocess観測2か所をPowerShell 7の`pwsh.exe`へ揃えた。旧`powershell.exe`がPATHにない環境でも
  process identityを取得できる。MacとLinuxの観測経路は変更しない。
- hub用端末IDの同時生成で書込み途中のJSONを読み得た。完成済みファイルを既存IDを上書きせず公開し、
  競合した呼出しは同じIDを読む。全OS共通の初回生成処理を修正した。

## 0.67.6 — 2026-08-30

### 変更

- 完了、撤回、置換済みの文書を`docs/archive/`へ移し、固定参照が残る旧pathだけを
  履歴参照stubとして維持する。現行文書は`docs/README.md`から辿り、archive／evidenceを
  通常の作業文脈へ混ぜない。
- 製品所有の文書gateをCIへ追加した。全製品Markdownの相対link、現行文書の索引、履歴stub、
  npm tarball内Markdownの相対link／image閉包を検査し、Markdownだけの変更でも実行する。
- Windows nativeの製品CI commandをPowerShell 7へ統一し、Git Bashへの依存を撤去した。
- npm tarballに同梱されない文書や画像へのREADMEリンクを、製品repositoryの正規URLへ揃えた。

### 修正

- ADR 0189で撤去済みのgitignore対象観測を旧integration testと計画文書が要求し続け、
  全CI環境を赤にしていた。ignored fileをruntime diffへ混ぜない現行契約へ期待値と説明を揃えた。
- evidence／import source blobの1件上限を子processの`maxBuffer`打切りへ暗黙依存していたため、
  Linuxでは読み取りtimingやbatch件数により上限超過blobが検証済みへ昇格することがあった。
  取得後の実byte数で上限を判定し、OSやNodeのprocess buffer挙動に依存せず未検証として扱う。

## 0.64.4 — 2026-08-25

### 修正

- source inventoryの行digestがcheckout後の行末CRを意味差として扱い、LFで作ったplanを
  Windows CRLF checkoutで`todo verify`すると`source_digest_mismatch`になっていた。
  source line境界だけでLF／CRLFを同一内容として照合し、本文差分は従来どおり拒否する。
  source cutoverとreceiptも同じ照合契約を使い、実ファイルへは元のEOLを保持する。

## 0.64.3 — 2026-08-25

### 修正

- 0.64.2の`repair-eol`はCRLF artifactをLFへ戻した後、unrelated dirty fileを持つrepoでは
  `git add --refresh`がstat cacheを揃えず、store全体を内容差分ゼロの`M`表示で残して失敗していた。
  staged entry（blob＋mode）＝HEADを先に実証した対象だけ`git update-index --refresh`へ渡し、CRLFが既に消えた
  0.64.2の部分実行状態もcommand再実行だけで回復する。利用者のdirty／staged内容は変更しない。
- 全product suiteをCPU並列するharness内で、複数のintegration fixtureがsensor parse workerをさらに
  最大8本ずつprewarmし、Windowsの子processを`0xC0000005`で落としていた。製品runtimeは変えず、
  product test childだけsingle-workerへ固定した。sensor自身の並列契約は独立`test:sensor` gateが維持する。

## 0.64.2 — 2026-08-25

### 修正

- `.lattice/.gitattributes`導入前に作られたToDo storeが、Windowsの`core.autocrlf=true` checkoutで
  CRLF化され、`lattice status --json`を原因不明の`STORE_INCONSISTENT`で停止させていた。
  CRLF artifactは原因pathと`lattice todo repair-eol --json`を案内する。修復commandはCR除去後の
  byte列が同じpathのHEAD blobと完全一致するfileだけをatomicにLFへ戻し、`* -text`保護を追加する。
  実編集・staged変更・非純粋な破損・untracked artifactは変更せず、store rootからartifactまでの
  symlink／junctionも拒否してrepo外を辿らない。Git indexのstat cacheは内容をstageしない
  `git add --refresh`で対象pathだけ更新し、内容差分ゼロの大量変更表示を残さない（ADR 0185）。
- Windowsでsensor testを全並列実行した時、所有handleをclose済みでもSQLite fixture directoryの削除が
  一時的な`EPERM`を返し、750msのcleanup上限を超えてCIを不安定化させていた。Node標準のEPERM線形backoffを
  2.75秒上限へ合わせ、runtimeへ再試行を足さずtest harnessの外部filesystem境界だけを安定化した。

## 0.64.1 — 2026-08-24

### 修正

- native Windowsで`hooks install|uninstall|emit`がtyped
  `HOST_PLATFORM_UNSUPPORTED`を返す一方、`hooks status`だけが
  `lattice.hooks_status_result.v1 / state=unreadable`を返していた不整合を修正した。
  native Windowsの全hooks commandは`lattice.hooks_error.v1 / HOST_PLATFORM_UNSUPPORTED`、
  exit 1で揃い、設定やstateへ触れない。

## 0.64.0 — 2026-08-24

### 追加

- `lattice hooks` に `--host cursor` を足した。設定先は `~/.cursor/hooks.json` の
  `beforeSubmitPrompt` で、Throughline / Caveat と同じ flat `{command, timeout: 5}` を
  冪等マージする。Claude / Codex の入れ子 `UserPromptSubmit` は変えない。
  emit は Cursor の `conversation_id` / `workspace_roots` を読み、
  `{"additional_context": ...}` を返す。工場の sessionStart hook は残す。

## 0.63.10 — 2026-08-24

### 変更

- 挙動不変の内部リファクタ（harness用語統一campaignのOS層分離規約）: 14ファイルへ複製されていた
  win32ガード付きdirectory fsync実装を新設`src/fs-dir-sync.mjs`の`fsyncDirectory()`へ一本化した
  （名前付きローカル関数9件＋inline 6件）。共通実装はPOSIXで`O_DIRECTORY`を併用し、directory以外を
  fail-loudにする（全呼び出し箇所はdirectoryだけを渡すため成功経路は不変）。公開API・schema・CLIは不変。

## 0.63.9 — 2026-08-23

### 修正

- `lattice.todo_extraction.v3/v4`の公開schemaはlocal dependencyにも任意の`reason`を許す一方、
  migration runtimeだけが`reason`付きlocal edgeを`hard_dependencies_invalid`として拒否していた。
  schemaどおり受理し、cross-plan edgeでは従来どおり非空`reason`を必須とする。

## 0.63.8 — 2026-08-23

### 修正

- `todo done`／`todo evidence promote`がevidence fileのworktree bytesをclean filterなしで
  `hash-object`していた。WindowsのCRLF worktreeではcommitがLF blobへ正規化されるため、
  descriptorだけがrefsから到達不能なCRLF blobを指し続け、commit後も`todo verify`を
  `evidence_unverified`で停止させた。evidence pathを指定してGitのclean filterを通し、
  descriptorのdigestも正規化後のblob bytesから作る。`--message`はblobだけでなく
  content-addressed evidence fileをstore内へ保存し、`--commit-store`の同一commitへ含める。

## 0.63.7 — 2026-08-23

### 修正

- `todo verify`がauthored doneや完了時刻ありのimported doneを`evidence_unverified`と判定しても、
  `todo evidence promote`がhistorical unknown done専用だったため正規に修復できなかった。
  最新doneへ監査可能な追記eventを束縛し、完了時刻とimported属性を維持したまま証拠を再束縛する。
  対象taskの過去不達だけを置換対象にし、新しい証拠と他taskはhard検証を維持する。修復後の通常
  mutationと、promote済みimported doneのrevision carryも旧証拠へ逆戻りせず成立する（ADR 0183）。
- MCP child試験の後始末が即SIGKILLしてWindowsでcwd／SQLite handle解放を遅らせていたため、
  stdin EOFによる正常終了を待ち、応答しないchildだけをbounded SIGKILLする。

## 0.63.6 — 2026-08-22

### 修正

- 0.63.5 が直した宣言境界の照合に、runtime-diff-observer 側の複製述語 `coveredBy` が
  残っており、accept 直叩き経路（detectCheckpointFindings）では同じ誤 hold を踏み直した。
  被覆判定を `coveredBy` 1本へ統合し、decision-verifier は import して使う。

## 0.63.5 — 2026-08-22

### 修正

- 宣言境界の照合（`declaredWriteCovers` / `pathTouches`）が、末尾 `/` 付きの宣言だけを
  ディレクトリ prefix として扱っていた。witness の writes は `templates` のような素の
  ディレクトリ名を普通に持つため、境界内で作った配下ファイルが全部 `undeclared_write` と
  誤判定され、`run intake accept` のたびに runtime_conflict hold → worker SIGSTOP で
  卓が凍った（2026-08-22 実測: 連続2 task で被弾）。宣言は `<dir>/` 境界での prefix
  照合に正し、`templatesX` のような同名 prefix の別 path は従来どおり検出する。

## 0.63.4 — 2026-08-22

### 変更

- OS process 観測（/bin/ps・PowerShell・/proc）を `runtime-os-observation.mjs` へ集約し、
  locale 固定・trim・書式の規約を1モジュールの所有にした（挙動不変。観測規約の
  部分適用による再発を防ぐ構造対処）。

### 修正

- process identity のOS観測（`/bin/ps` の `lstart=` / `command=` / `pgid=` の全8箇所）が
  observer の locale に依存していた。非ASCII argv のエスケープ有無は LC_CTYPE で変わる
  ため、席fileの記録者（C 相当）と `LC_CTYPE=UTF-8` の席から打った `run intake attach` で
  digest が割れ、`WORKER_IDENTITY_MISMATCH` が必発だった（2026-08-22 に円卓運用で実測・
  再現済み）。lstart の日付書式も LC_TIME で変わり同型の割れ方をする（原理を実測で確認。
  今回の実障害の原因は argv 側）。観測 process の環境を `LC_ALL=C` へ固定した。
  既知の限界: Linux の `LC_ALL=C` は非ASCII バイトを `?` へ非可逆に潰すため、非ASCII
  部分だけが違う argv の識別力が Linux では落ちる（観測者間の一致は保たれる）。
- attach 済み worker への signal 前再認証が argv digest と pgid（どちらも process 自身が
  書き換えられる可変量）まで照合していた。TUI worker がプロセスタイトルを書き換えると
  生きている正当な worker へ signal できなくなり、detach / release / hold の全経路が
  恒久停止し得る構造だった（コード上の確認。実測の発生記録は無い）。再認証を不変量
  （pid + lstart）だけに絞る。無関係な process へ signal を送らない安全性は lstart 照合で
  変わらず保たれる。
- attach 済み worker が終了（または pid 再利用）した後の detach が、死んだ process の
  resume を要求して `WORKER_IDENTITY_MISMATCH` で恒久に失敗した。不在（ESRCH）と
  pid 再利用は「配達先なし」として signal を skip し、detach を通す。worker_stopped /
  worker_resumed イベントは実際に signal が配達された時だけ刻む。
- `observeManagedProcessStartIdentity` が観測失敗時に原因を握りつぶし、対象 pid だけを
  返していた。sandbox 内から `ps` が失敗した時に「存在しない pid を渡した」ように読め、
  誤診を誘発した。失敗した観測コマンドの stderr / message を detail に載せる。

## 0.63.1 — 2026-08-22

### 修正

- file を取る引数（`todo note --input` / `todo done --evidence` など）に本文をそのまま渡すと
  `INPUT_UNREADABLE / input_missing` だけを返し、file を取ることも `--message` があることも
  案内しなかった。渡された値が本文に見える時は `--message <text>` を、path に見える時は
  repo 内の存在する path を案内する。`--message` を持たない入口では存在しない flag を案内しない。
- repo 外の path を渡した時の `input_path_outside_repo` に、repo 内へ写してから渡すことと
  `repo_root` を添える。どちらも回避策を探す前に次の一手が読める。
- `plan create` の入力違反が `pointer: "/"` と `validation: failed` しか返さず、
  「報告された pointer を直せ」と言いながらどこが違うか指していなかった。原因は
  巨大な `||` 連鎖と `catch { return false }` が理由を捨てていたこと。tasks・phases・
  actor・整列・phase_id 参照の違反を、落ちた最初の一件として pointer 付きで名指しする。
- `plan create --schema --json` が `input_digest` の算出方法と `gate_policy` の性質を
  書いていなかった。`input_digest` は空文字を置けば CLI が算出して埋めること、
  `gate_policy` は製品が分岐しない自由ラベルであることを schema の description に載せ、
  整列要求（JSON Schema では表現できない）も tasks・phases の description に書く。
- `plan create` の usage 違反が、受け取った引数を返さず固定文言 `plan create` を返していた。
  `plan create --input`（値の欠落）でも何を打って弾かれたか読めなかった。他 surface と同じ
  「受け取った引数をそのまま返す」契約へ戻す。0.63.0 の `npm run ci` はこれで赤かった。
## 0.63.0 — 2026-08-21

### 変更

- 記録があるのに対象工程が未宣言・失効なら `todo start` は `INDEPENDENCE_UNVERIFIED` で拒否する。
  競合の同時起動は助言のまま。記録が無い plan の start は従来どおり助言だけ（ADR 0182）。
- `independence compile` は `next_ready` が witness に無いとき `INDEPENDENCE_READY_UNDECLARED` で拒否する。

## 0.62.3 — 2026-08-20

### 修正

- hold 中の未 accept intake に worker が残っていると、同じ席の次の intake へ
  `WORKER_ALREADY_ATTACHED` で attach できなかった。hold の古い binding は
  次の attach で外す。granted な未 accept 同士は従来どおり拒否する。

## 0.62.2 — 2026-08-20

### 修正

- `intake accept` 後も、accepted task だけが相手の `runtime_conflict` hold が残っていた。
  残 findings が空なら hold を解き worker を resume する。

## 0.62.1 — 2026-08-20

### 修正

- `intake accept` が `runtime_conflict` hold 中の task を観測モデルから外し、
  nodes が空になって `pull observation planを構成できない` で止まっていた。
  accept 対象は hold 中でも観測集合へ残す。

## 0.62.0 — 2026-08-20

### 変更

- authoring入口は下書きを受理する（ADR 0181）。pretty-print・digest未計算・repo内絶対pathは
  機械が直す。flagの順は契約ではない。actor欠落はdefaultする。
  `todo done`はtaskを閉じ、dashboard／structure realization／証拠本文で止めない。
  `--evidence`はdescriptorでも本文でもよく、`--message`は本文からblobを書く。
  `concern_anchors.within`はownsまたはwrites。seam-proposal compileはdirty worktreeを拒否しない。
  空の設計メモは拒否したまま。`NO_PLAN`は明示申告だけ受理する。

## 0.61.3 — 2026-08-20

### 修正

- pull の checkpoint が gitignore 済みの `obj/` / `bin/` / `node_modules` 等を
  展開し、`dotnet test` の生成物を `undeclared_write` として `RUNTIME_CONFLICT_HOLD`
  にしていた。ignored なコンパイラ出力は観測から外し、ignored なソース相当は残す。
- `runtime_conflict` hold 中の `intake accept` は即 `TASK_HELD` せず、checkpoint を
  撮り直す。findings が空なら hold を解いて accept する。

## 0.61.2 — 2026-08-20

### 修正

- pull の attach worker へ `SIGSTOP`/`SIGCONT` を送ると Windows で `WORKER_SIGNAL_FAILED`
  （`kill EINVAL`）になり `intake accept` が完了しなかった。Windows に job control は無いので
  カーネル停止はせず、hold／resume は store の記録だけにする。`SIGTERM`/`SIGKILL` は送る。

## 0.61.1 — 2026-08-20

### 修正

- pull `intake attach` が Windows で `/bin/ps` を spawn して `ENOENT` になっていた。
  Win32_Process で pid / CommandLine / CreationDate を観測し、process group は pid 自身とする。
  started_identity は peertable 0.4.11 と同じ ISO（`/Date(ms)/` を含む）。

## 0.61.0 — 2026-08-20

### 変更

- 往復強制のdispatch gateを廃止した（ADR 0180）。複数readyのplain `todo start`、
  直列理由の正規表現審査、`--serial-confirmed`／`--serialization-reviewed`による再実行条件は
  門ではない。`dispatch_frontier`と`dispatch_shape`は案内・観測として残る。
  旧flagは互換のため受理する。`--parallel-frontier`が用法誤りになるのは対象がreadyでないときだけ。

## 0.60.8 — 2026-08-19

### 修正

- pull `intake accept` の done 束縛が intake actor と同一の done event だけを見ていた。
  監査担当が `todo done` したあとに実装席が accept できなかった。
  accept の実行者は従来どおり intake actor。done 記録者は同一 plan version の
  literal done であれば別 actor でよい。

## 0.60.7 — 2026-08-19

### 修正

- `lattice bridge reconfigure`が`BRIDGE_LAUNCHCTL_BOOTSTRAP_FAILED`を返すのに
  processは起きている状態を直した。`launchctl bootout`のexit 0はunload受付だけで、
  `print`がまだ0のあいだに`bootstrap`するとlaunchdが`5 Input/output error`を返す。
  labelがdomainから消える（`print` 113）まで待ってから載せる。失敗時はlaunchctlの
  exit codeとstderrを`detail`へ残す。

## 0.60.6 — 2026-08-19

### 変更

- 公開dashboardの鮮度窓を2時間から1週間へ伸ばした。`TODO_DASHBOARD_STALE_MS`。
  last_seen が1週間以内、または active run／監査待ちがある project を配信する。
  heartbeat の90秒 TTL と、ADR 0165 の「配信実体だけを名乗る」は変えていない。

## 0.60.5 — 2026-08-15

### 修正

- store読みのevidence blob・import source検証を、objectごとのgit子起動からstore読み単位の
  `cat-file --batch`一括prefetchへ集約した。evidenceが育ったstoreの`lattice status`が
  Windows実測で6.5秒→1.6秒（git起動96回→23回）。改版genesisの`state_migration`搬送evidenceも
  収集対象に含め、status JSONは修理前後でbyte一致（挙動不変）。

## 0.60.4 — 2026-08-13

### 修正

- native Windows非対応のPOSIX hooks suiteをWindows CIで実行せず、それ以外のWindows製品試験が完走するようにした。

## 0.60.3 — 2026-08-13

### 修正

- bridge heartbeat試験が旧の依存注入名を使い、開発端末の常駐dashboardに依存していた問題を修正した。

## 0.60.2 — 2026-08-13

### 修正

- Node 22の`node:sqlite`警告抑止を子process再起動から読込時の対象警告filterへ変更し、
  daemonの信号処理とCLI実行速度を維持した。

## 0.60.1 — 2026-08-13

### 修正

- Node 22で`node:sqlite`の`ExperimentalWarning`がCLIのJSON出力に混入する問題を修正した。
  `node:sqlite`を読み込む前に警告抑止付きでCLI全体を再起動する。

## 0.60.0 — 2026-08-13

### 新機能

- `lattice todo migrate`で、既存planのtaskを別planの先行条件へ接続できるようにした。
  `lattice.todo_extraction.v4`は新規taskを伴わない接続だけの入力も受理し、同じ入力の再実行と
  crash後の復旧を一つのtransactionとして完了する。
- ToDo構造artifactが壊れた時、`todo status`と`todo verify`が破損箇所をtypedに示し、
  元のplanned structure入力から同一内容を復旧できるようにした。

### 修正

- companion接続の並行復旧で、先行processのcrash後に複数processが同じ復旧mutexを奪い合う競合を修正した。
- `lattice.todo_extraction.v4`の公開schemaをnpm配布物へ含めた。

## 0.59.1 — 2026-08-13

### 修正

- Outcome compilerがオーナーの作業仕様と受入条件を保存し、要求外の製品目的を工程へ追加しない契約を復元。
  完成済み工程表を全件照合する`lattice plan scope-review`を追加した。
- runtime executor packetからLattice独自の禁止操作を撤去。`forbidden_operations`は互換fieldとして空配列を返し、
  操作権限をhostとオーナー依頼へ委ねる。

## 0.59.0 — 2026-08-13

### 新機能

- `lattice todo done`へ任意の`--test-result <markdown-file>`を追加。作業者の最終試験結果を
  evidenceと同じdone eventへ保存し、後工程は`lattice todo show --json`の`state.test_result`から読める。
- 未記録の既存ToDoは`test_result: null`として読み、旧journalと旧snapshotのbytesを維持する。
  結果を持つsnapshotは`v3`（Phaseなし）／`v4`（Phase付き）となり、revision carryとreopenにも対応する。

## 0.58.4 — 2026-08-12

### 新機能

- 構造付き工程の完了記録を機械化。実装が計画どおりなら`todo structure realize ... --planned`、
  差異がある場合は実体構造transformだけを`--realized <file>`で渡せば、identity、現在HEAD、commit、
  sequence、previous／supersedes、actor、時刻、digestをLatticeが生成する。
- `--commit`省略時はHEADを使用し、複数commitの工程は反復指定できる。既存のfull realization
  `--input`は移送・再生用の互換入口として維持する。commit／anchor検証とdone／finalization gateは変更しない。

## 0.58.3 — 2026-08-12

### 新機能

- 構造機能が有効なplanの`lattice todo start`が、対象taskのcanonical planned構造、structure set identity、
  compile freshness、realizationの次操作を`structure_context`として直接返すようにした。着手するAIは
  別コマンドやsource file探索なしにinput／operation／output／contract／code anchorを受け取れる。
- start mutation resultを`lattice.todo_mutation_result.v5`へ更新。構造機能未適用planは従来どおり着手でき、
  `structure_context.status=not_enabled`を明示する。graph対象taskのrealization-before-doneと、plan終端の
  fresh consistent finalization gateは変更しない。

## 0.58.2 — 2026-08-12

### 修正

- 既存planへの途中適用で、`structure input --dry-run`が未完了taskだけを正しく要求した後に、
  `structure compile`が完了済みtaskまで再要求して`STRUCTURE_COVERAGE_MISSING`にする不一致を修正。
  compileへplan全taskの状態を渡し、topology-onlyな完了済みtaskだけをcoverage対象外とする。
  pending／in-progress／blocked taskの漏れと未登録taskは従来どおり拒否する。

## 0.58.1 — 2026-08-12

### 修正

- ToDo構造compileが管理worktreeの未コミット変更で停止しないよう、現在のHEADからcleanな一時観測scopeを
  作り、SensorとGit来歴をそこで収集するよう修正。管理中の未コミットcodeを権威sourceへ混ぜない。
- planned `after_task` anchorを実装前のpostconditionとして扱い、進行中taskへrealizationを先取り要求する
  循環を解消。task完了後のfinalizationでは同じanchorを実際のpostconditionとして検査する。

## 0.58.0 — 2026-08-12

### 新機能

- code planだけが明示的に有効化できるToDo構造グラフ検査を追加。task間のdataflow、code anchor、
  external contract、commit provenanceを既存Lattice Sensor graphと結合し、`consistent`／
  `inconsistent`／`unknown`を証拠付きで返す。
- planned structure、append-only realization、全task完了後のfinalizationを公開CLIとJSON Schemaへ追加。
  有効化済みplanではfresh realizationをtask完了条件、fresh consistent finalizationを終端受理条件にする。
- dashboardへ工程依存図とは独立した「構造検査」面を追加。planned／realized／effective差分、finding、
  freshness、task／data／code／external／commit nodeを保存artifactだけから表示する。

### 互換性

- 構造検査はplan単位のopt-inであり、未適用planの既存lifecycle、dispatch、dashboard表示は変更しない。

### 依存更新

- Lattice Sensorの本番依存`picomatch`を4.0.5へ更新し、4.0.3までのReDoS脆弱性を解消。

## 0.57.3 — 2026-08-11

### 修正

- carry判定で削除対象taskに接続する辺だけを除外し、非削除辺の変更は従来どおり拒否するよう修正（ADR 0167）。join残差・空join・phase v3のacquire_phaseを含む受入回帰を追加。

## 0.57.2 — 2026-08-11

### 修正

- **常駐設定が半端に壊れると、直すためのcommandがその状態に拒否されて詰む欠陥を直した（ADR 0166）。**
  Windowsの常駐はStartup folderのlauncherと`%LOCALAPPDATA%`のdescriptorの2つで表され、
  片方だけが残った状態で`lattice bridge reconfigure`——**その状態を直すために存在するcommand**——が
  `BRIDGE_STARTUP_FOLDER_STATE_INVALID`で停止した。snapshotが「片方だけ在る」をthrowで拒否しており、
  それはsetup／reconfigure／disableが必ず最初に通る一点だったためである。復旧できたのは、人が
  Startup folderのfileを手で削除してからreconfigureを打ち直した時だった。

  異常の検出は読み手（status）が行い、両fileの唯一の書き手であるinstallが上書きで畳む形へ変えた。
  snapshotは分裂をthrowせず事実として返し、rollbackは分裂を忠実に戻すだけで起動しない
  （操作前に無かった健全さを発明しない）。同型のthrowはmacOS側（launchdにloadされているのにplistが無い）
  にもあったので、両platformを揃えて直した。
- **分裂状態は`lattice bridge status`が名指しする。** `persistence.error`へ
  `BRIDGE_PERSISTENCE_STATE_SPLIT`が入り、既存の`remedy`がそのまま`reconfigure`を出す。
  **0.57.2以降、手でfileを消す必要は無い。**
- **hub heartbeatの重複抑止が毎周期リセットされ、同じ結果をstderrへ書き続けていたのを直した。**
  指紋を捨てる代入を判定より前に置いていたため比較相手が毎回nullになり、実測で1端末が6秒間に23行、
  同一内容のpartial結果を書いていた（hub側で1件だけ拒否されている定常状態は解消しないので延々と続く）。
  指紋を捨てるのは健全な状態へ戻った時だけにした。stderrの消費者が居ない常駐
  （WindowsのStartup launcher、macOSのLaunchAgent）では、この書込みが積み上がること自体が
  常駐を不安定にする。

## 0.57.1 — 2026-08-11

### 修正

- **端末を2時間触らないだけで、公開面から全projectが消える欠陥を直した。** `lattice.kitepon.dev`の
  公開一覧が全projectオフラインになった。中身は生きていた——dashboard daemonは3件を配信中、
  bridgeもLISTENして応答し、hub自身も200を返していた。それでも端末ごと消えた。

  「この端末が公開しているproject」を2箇所が別々の基準で数えていたのが原因である。配信する側
  （`readVisibleTodoDashboardProjects`）は「2時間以内 **または** active run有り」で数え、hubへ
  名乗る側（`readActiveTodoDashboardProjects`）は「2時間以内だけ」で数えていた。`last_seen_at`は
  store書込みのCLIを叩いた時にしか更新されないので、一晩触らなければ全件が2時間を超え、
  heartbeatは`skipped_no_projects`として送信ごと省く。hubは90秒のTTLでofflineへ落とす。
  配信できるのに名乗らないという消え方なので、外からは障害と区別がつかない。

  heartbeatが名乗る集合を、配信しているdashboard daemon自身の`/__lattice/health`が返す
  `project_ids`にした。配信の実体を唯一の情報源にし、名乗る側が二次的に数え直さない（ADR 0165）。
  `TODO_DASHBOARD_STALE_MS`（2時間）は登録簿の掃除にだけ使い、公開面の露出判定へは使わない。
- **「daemonが居ない」と「0件を配信している」を混ぜないようにした。** descriptor不在・health無応答・
  descriptorとhealthのpid／port不一致は`skipped_no_dashboard`、配信0件は`skipped_no_projects`として
  `lattice bridge status`の`runtime.last_heartbeat`まで届く。前者は配線の故障、後者は正常な静止で、
  運用者が取る手が違う。

## 0.57.0 — 2026-08-10

独立した2件の欠陥報告への対応。どちらも**失敗が沈黙し、正規APIに復旧経路が無い**という
同じ性質を持っていた。

### 修正

- **解けないholdに入ったshared pull runが、退役も席の解放もできなくなる欠陥を直した。**
  扉が3つとも閉まっていた——`run close`は未受理intakeが残ると`RUN_NOT_COMPLETE`、
  `run intake release`はworker attach済みで`INTAKE_WORKER_ATTACHED`、`run abandon`は
  legacy専用で`RUN_MODE_MISMATCH`。しかもreleaseのnext_actionは「detachできる正規経路」を
  名指ししていたのに、その操作は存在しなかった。席はSIGSTOPで凍ったまま残った。
  `lattice run intake detach`を新設し、detach → release → close の経路を開通させた。
  authorizationはactorではなくprocess identity（lstart/argv/pgidの再認証）にしている——
  復旧するのは凍った席ではなく別のoperatorであり、席自身のidentityを要求すると
  「凍った席だけが自分を解放できる」という同じ罠に戻るため。
- **hub登録でproject_id衝突が1件あると、その端末の全projectが一括で拒否される欠陥を直した。**
  heartbeatはactive project全件を1 requestで送るため、同じrepoを複数マシンにcloneしている
  環境では、片方で`lattice status`を1回叩いただけでその端末の無関係な全projectが2時間
  登録できなくなった。衝突を所有端末の生死で二分する——offline（TTL超え）なら主張してきた
  端末へ差し替え、onlineならそのidだけ弾いて残りを受理する。無条件に新しい方へ渡すと
  両端末が生きている間30秒ごとに配信元が入れ替わるため、生死で分けている。
  結果schemaは`lattice.bridge_hub_registration_result.v2`（`rejected`と
  `reclaimed_from_offline`を追加）。
- **hubの拒否が完全に沈黙していたのを直した。** 拒否はdaemonのstderrへ出るだけで、bridgeの
  LaunchAgentは`StandardErrorPath`を持たない。利用者に見えるのは「新規projectが公開工程表に
  いつまでも出ない」だけだった。`lattice bridge status`の`runtime.last_heartbeat`から
  state・時刻・拒否されたproject_idが読めるようにし、拒否があれば`remedy`も出す。
- **読み取り目的のtodo commandがproject所有を主張しないようにした。** activeであることは
  localな都合ではなく、hubが公開dashboardの配信元を決める根拠である。cloneを1回覗いた
  `todo status`がその主張をして、本当に配信している端末と衝突していた。判定をdenylistから
  allowlistへ反転し、storeを書くcommandだけがactive化する。

### 新機能

- `run intake intervention`が、席がSIGSTOPで止まっている時に`recovery`へ脱出コマンドを返す。
  これまで返していたのは「holdの解き方」だけで、holdが解けない場合の出口は示していなかった。

## 0.56.0 — 2026-08-10

### 新機能

- **hubの公開面（`lattice.kitepon.dev`）を製品紹介ページへ作り替えた（ADR 0164）。** これまでの
  公開一覧は端末ホスト名を主見出しにしたリンク集で、ルートサイトから「工程表で見る」で入ってきた
  人にLatticeが何なのかを何も伝えていなかった。ヒーロー（製品コピー＋公開/特許出願済み）、
  仕組み3カードとインラインSVG図、ライブ工程一覧、GitHub/kitepon.devへのCTAを持つ1ページにし、
  一覧はそのページの一部として残した——**この一覧自体が動作デモである**という位置づけを明示した。
  意匠はkitepon.devのブランド正典（Discovery Orange・Motion Cobalt・Paper）へ合わせ、
  矢印グリフとlink装飾を廃し、外部fontも外部画像も読まない（CSPは`default-src 'none'`のまま）。
- **`/`と`/projects/`が同じlandingを返すようになった。** `/`→`/projects/`の301は廃止した。
  ルートサイトの2導線（バナーとAbout）が別々のpathを指していても同じ製品面へ着地する。
- **英語面を`/en/`・`/en/projects/`として追加した。** ルートサイトと同じパス分離方式。
  `Accept-Language`による自動振り分けはしない（`/`の応答が非決定的になり、受入curlと
  byte比較testが壊れるため）。`/en`は`/en/`へ、`/en/projects/<id>`は`/projects/<id>`へ301する。
- **公開一覧の可視性と表示名をhub運用者の裁量にした。** hub runtime dirの
  `public-visibility.json`（`lattice.bridge_hub_public_visibility.v1`）で、公開一覧から外す
  project／terminalと、project_idに対する表示名を宣言する。リクエスト毎に読むのでhubの再起動は要らない。
  **一覧から隠すことは非公開化ではない**——`/projects/<id>/`の中継は生かしたままにする（smoke testの
  自己アクセスと運用者の直URLを殺さないため）。壊れたファイルは黙って無フィルタにせず
  `BRIDGE_HUB_VISIBILITY_FILE_INVALID`で500にする。端末登録protocolは変更していない。
- **一覧カードの主従を入れ替えた。** 主見出しがproject（表示名があればそれ）、従がホスト名。
  これまでは`os.hostname()`が主見出しで、公開面に`KaitonoMacBook-Air.local`のような端末名が並んでいた。

### 修正

- **公開ページから`noindex, nofollow`を撤去した（ADR 0164）。** 紹介を目的とするサイトが
  検索を拒否しているのは矛盾である、というオーナー裁定。hub landingと各端末の工程ページの両方が対象。
- `todo migrate`の鮮度検査が、object数の多いrepositoryで必ず
  `source_reachability_unreadable`になっていた。`git rev-list --objects --all`の出力がNode既定の
  maxBuffer 1 MiBを超え、ENOBUFSが握られて「読めない」へ変換されていた（本repoの実測は1.06 MB）。
  隣接する`git show`と同じくmaxBufferを明示する。

## 0.55.1 — 2026-08-10

### 修正

- **`docs/bridge-setup.md`（配布物に含まれる）へ、`reconfigure`直後に`runtime.state`が
  一時的に`unattested`を返しうることを追記した。** identity確認requestは400msで打ち切られるため
  daemonの起動直後と競合する。0.55.0の実機配備で実測した。知らないと誤った警報になる。
- CI（ubuntu／macos／windowsのos matrix）をmacOSで赤くしていたtestの欠陥を2件直した。どちらも
  testだけの問題で、testは配布物に含まれないため製品の挙動は変わらない。
  - hubの明示listen address検証が`127.0.0.2`固定だった。Linuxは`127.0.0.0/8`全体がloopbackへ
    応答するがmacOSの`lo0`は`127.0.0.1`しか持たずEADDRNOTAVAILになる。実在するnon-internal IPv4を
    選ぶよう変更し、platform skipもos分岐も持たせていない。
  - managed runtime daemonのtest 9件が毎回`cancelledByParent`になっていた。SIGTERMを握り潰す子の
    exitを待つ最終awaitで、`detached`+`unref`した子のhandleがevent loopを生かさないため、
    reapが外から殺した後に'exit'が届く前へ入るとloopが空になりprocessごと降りていた。これらは
    macOS専用のtestなので、CIで実際に走る唯一の面が常に落ちていたことになる。待つ間だけ`ref()`へ戻す。

## 0.55.0 — 2026-08-10

### 修正

- **bridgeの常駐設定がNode更新で沈黙死する欠陥を直した（ADR 0163）。** LaunchAgent plistと
  WindowsのStartup launcherへ、版付きのNode実体path（homebrewの`Cellar/node/<version>/bin/node`）を
  焼き込んでいた。`process.execPath`はlibuvが既にrealpath解決するため、`/opt/homebrew/bin/node`
  経由で起動しても版付きpathになる。`brew upgrade node`で旧versionのディレクトリが消えると
  launchdの実行対象が消滅し、KeepAliveが起動できないprocessを回し続ける。エラー面が無いため、
  症状は「公開viewerから端末が消えた」だけだった（2026-08-08・2026-08-10に2度被弾）。
  同じbinaryを指すとrealpathで検証できた安定alias（`/opt/homebrew/bin/node`、nvm-windowsなら
  `C:\Program Files\nodejs\node.exe`）を焼くよう変更した。実体binaryの所有者・mode検査は従来どおり。
  shim方式（asdf・volta）は検証が一致しないので版付きpathのままとし、その場合の防御は下記statusが持つ。
  **既存の常駐設定は自動移行しない。更新後に各端末で`lattice bridge reconfigure --json`を1回打つ。**

### 新機能

- **`lattice bridge status`が常駐設定と実走processの乖離を報告するようになった。**
  結果schemaは`lattice.bridge_cli_result.v4`（v3からの差分は下記4フィールドの追加）。
  - `persistence` — 常駐設定が実際に起動する対象（Node実体・bridge script）と、その実在。
    読めなかった場合は`unreadable`とtyped codeで返し、正常へ丸めない。
  - `runtime` — 応答しているprocess自身が名乗る識別（pid・Lattice版・Node実体・Node版・bridge
    script）。attested health応答にだけ載せ、無認証の可用性probeへは出さない。
  - `runtime_drift` — `bridge_path`（別treeのcodeが走っている）／`node_path`（realpath比較）／
    `version`（npm更新後の版持ち）。
  - `remedy` — 自己解消しない状態にだけ`lattice bridge reconfigure --json`を出す。版差だけの時は
    daemonが自ら降りて新codeで起動し直すので出さない。
- **`setup`／`reconfigure`が開発treeからの常駐化を警告するようになった。** node_modules配下でない
  実体を常駐させると、npm更新を追従せずtreeを動かせば二度と起動しない。結果の`warnings`へ
  `BRIDGE_PERSISTED_FROM_DEVELOPMENT_TREE`を入れる（拒否はしない）。

## 0.54.0 — 2026-08-10

### 新機能

- **Mac側bridgeがhub登録へ自動移行するようになった。** 旧ssh逆トンネル構成
  （`LATTICE_BRIDGE_REGISTRAR_*`）を検出したdaemonが、registrar応答から得た
  hub_urlを使ってLAN address + hub登録へ自ら切り替え、旧逆トンネルLaunchAgentを
  退役させる。運用者は`npm install`で更新するだけでよく、手動reconfigureや
  launchctl bootoutは復旧用fallbackへ格下げされた（bh1のADR 0162契約——address
  は接続元導出のみ——には触れない）。
- daemonの版持ち対策を追加した。起動中のdaemonがon-disk package.jsonとの版差分を
  検出すると自ら終了し、supervising機構（launchd KeepAlive／Windows常駐
  supervisor）が新versionのcodeで再起動する。

### 修正

- **公開URLの玄関（root `/`）が404していた欠陥を直した。** hubが`/projects/*`
  しかrouteを持たず、公開URLの直接アクセスがBRIDGE_HUB_ROUTE_NOT_FOUNDに
  なっていた。`/`を`/projects/`へ301 redirectする。
- **`readTodoStoreStable`が恒久的なstore不整合を汎用STORE_BUSYへ丸めていた
  欠陥を直した。** 書込中の一時的な不整合と恒久的な不整合を区別せず同じ
  リトライ扱いにしていたため、後者でも本来のSTORE_INCONSISTENT reasonが
  失われ、復旧に必要な情報が読めなくなっていた。
- **dashboard daemonのstore cacheをstat fingerprintからcontent digest方式へ
  変更した。** mtime粒度の粗いfilesystem（WSL/DrvFs等）では、近接して書かれた
  異なる内容のmanifestが同じstat fingerprintに丸まりcache hitと誤判定され
  得る欠陥があった。manifest.jsonの実byteをsha256で比較する方式に変更した。

## 0.53.1 — 2026-08-10

### 新機能

- **Windows端末のbridge常駐機構を追加した。** Task SchedulerのONLOGONトリガーは非elevated
  では作成できないため、昇格不要なStartup folderへNode製supervisor（`bin/lattice-bridge-supervisor.mjs`、
  spawn→exit待ち→再spawn）を組み合わせて実現した。`lattice bridge setup`は
  `process.platform`でmacOSのLaunchAgentとWindowsのStartup folderを自動的に切り替える。
- registrar応答（`lattice.bridge_registration.v2`）から`hub_url`を抽出する
  `deriveBridgeHubUrlFromRegistration`を追加した。

### 修正

- **hubの`/projects/`合成一覧ページの意匠を旧公開landingへ揃えた。** hub導入（0.53.0）で
  この一覧が無style・裸テキストへ退行していた。旧公開面（LIVE DEVELOPMENT・カード型一覧・
  kitepon.dev/GitHub誘導）と同じ意匠を再現し、online/offlineを既存の色語彙で表示する。
- **Windowsでbridge configの読み戻し時0600権限bit検証が常に失敗しbridgeが起動できない
  欠陥を修理した。** `src/bridge-config.mjs`・`src/bridge-daemon.mjs`・`src/bridge-server.mjs`の
  読み戻しガードにcross-platform欠陥3件があり、Windows実機検証で発見した。

## 0.53.0 — 2026-08-10

### 新機能

- **公開工程表の多端末化へ向けたbridge hub（bh1〜bh5段階①）を追加した。** 現行の
  `Cloudflare Tunnel → Caddy → ssh逆トンネル → Macのloopback bridge`という1端末固定構成を、
  `Cloudflare Tunnel → Caddy → hub（複数端末を集約する新コンポーネント）→ 各端末のbridge`へ
  置き換えるための土台。
  - 端末→hub登録プロトコル契約（登録・heartbeat・失効・project_id衝突）を純粋関数として
    `src/bridge-hub-protocol.mjs`へ固定した（ADR 0162）。
  - hub HTTPサーバー本体`src/bridge-hub-server.mjs`: 端末登録簿・合成`/projects/`一覧・
    project別逆プロキシ（SSE安全なstreaming中継）・Host allow-list検査。
  - 端末側`lattice bridge`へhub登録・heartbeatを追加（`src/bridge-hub-heartbeat.mjs`、
    `bridge setup/reconfigure --hub <URL>|none`）。hub到達不能は端末自身のdashboard配信を
    止めない（fail-open）。
  - hub + 疑似端末2台の統合test（複数端末混在時のonline/offline投影・SSE再接続・
    process停止時の502劣化）でPhase gate「hub単体」を閉じた。
  - hub常駐用のsystemd起動entry point`bin/lattice-hub.mjs`を追加（環境変数のみで設定、
    listen addressをDocker Caddyのgateway向けに注入可能）。
  - 192.168.1.2への実配備・Caddy差替・逆トンネル退役（多端末実証）は本releaseの後続作業。

### 修正

- **`readEvidenceBlob`のcache key構築に混入していた生NULバイトをescapeした。** 0.52.4の
  git起動集約（f3b3b5c）でcache keyの区切り文字が誤って生U+0000バイトのままsourceへ入り、
  構文検査のNULバイト検出・`git diff`のbinary誤判定・`grep`のfile skipを引き起こしていた。
  生成される文字列はbyte単位で同一のためruntime挙動は不変。

## 0.52.4 — 2026-08-10

### 修正

- **Windowsでgit子起動が可視コンソールを雪崩式に開く問題を根治した。** GUI起点のprocessから
  spawnされたconsoleアプリはWindowsで新しいコンソールセッションを作り、既定ターミナルが
  Windows Terminalだと毎回可視ウィンドウが開く（gantt serve --scope allで40枚/分・ホスト操作不能の
  実害）。製品経路のgit起動を新設の共通入口`src/git-process.mjs`へ集約し、`windowsHide: true`を
  全経路（todo-store・todo-cli・project-cli・runtime-cli）に焼き込んだ。
- **object 1個ごとのgit子起動をやめ、`cat-file --batch`のまとめ読みへ置き換えた。**
  pinned source検証はcommit型検査+blob読みの3起動が1起動に、evidence検証は型検査+blob読みの
  2起動が1起動になり、blobは内容アドレス不変を利用したprocess内キャッシュで再読ゼロ
  （gantt serveのstore再読で同じevidenceを毎回読み直さない）。起動コスト削減で走査も速くなる。
  retiredなrc*リサーチ資産（不変replay）は対象外。

## 0.52.3 — 2026-08-10

### 修正

- **store生成時にEOL保護を消費者repoへ同梱するようにした。** 0.52.1の`.gitattributes -text`は
  Lattice自身のrepoしか守っておらず、storeを作った先のrepoはWindows autocrlf checkoutで
  store全滅の危険が残っていた。plan create／todo migrateのstore bootstrapが
  `.lattice/.gitattributes`（`* -text`）を生成する。既存の同名fileは上書きしない。
  既存storeのrepoには手動で同内容を敷くこと。
- **`status --json`の`project.root`をOS nativeパスへ正規化した。** gitがWindowsでも
  forward slashを返すため、`store.absolute_path`と区切りが食い違っていた。
  runtime-cliと同じ`path.resolve`規律に揃え、末尾空白などnewline以外は改変しない。

### テスト

- POSIX exec意味論（shebang shim）とWindowsが許さないパス（末尾空白dir）に依存する2 fixtureへ
  理由付きwin32 skipを与え、Windowsでproduct testが判定可能になった。

## 0.52.2 — 2026-08-10

### 診断・観測

- **`--evidence`入力の失敗に、期待するJSON記述子の形と作り方を同梱した。** 記述子でないファイル
  （証拠本体のMarkdown等）を渡した`json_parse_failed`と、schema不一致の`INVALID_EVIDENCE`の両方で、
  `detail.expected`に形（evidence_id／repo_id／path／git_blob_oid／content_digest／media_type／
  anchor_digest）と手順（commit後に`git rev-parse HEAD:<path>`でblob oid、blob bytesのsha256）を返す。
  可否判定は不変で、診断だけを追加した（ADR 0130の案内規律）。

### 修正

- **product test runnerがWindowsで動かなかったのを直した。** `URL.pathname`由来のrepo root解決が
  `C:\C:\...`を作っていたため、`fileURLToPath`での変換に置き換えた。POSIXでは同一パスに解決される。

## 0.52.1 — 2026-08-09

### 修正

- **Windowsで`plan create`が必ず失敗するfsyncバグを直した。** directory fsyncがWindowsでは
  `EPERM`／`EISDIR`になるため許容し、file fsyncの規律は維持した。
- **git同期したstoreが改行変換で壊れるのを防いだ。** Lattice repo自身に`.lattice/** -text`の
  `.gitattributes`を敷いた（消費者repoへの同梱は0.52.3で対応）。あわせてrelease gateを塞いでいた
  `.mjs`の見かけdirty（EOL差分）を全OS LF固定で解消した。

## 0.52.0 — 2026-08-09

### 追加

- **開発中に発見した別plan間の依存を、その場で工程へ接続できるようにした。**
  `todo dependency connect --from-plan ... --from-task ... --to-plan ... --to-task ... --reason ...`で
  task参照とtopology digestを固定し、重複・stale参照・cycle・完了済み端点はtyped errorで拒否する。
  接続後はconsumerを直ちにready／frontierから外し、active席数と公開Ganttのplan跨ぎ線・待機表示へ
  同じ依存を反映する。producer完了後はconsumerが再び実行可能になり、live工程表も追従する。
- **宣言scopeが膨張したtaskへ、分割検討を公開CLIから案内する。**
  `todo independence compile`の結果を`lattice.todo_independence_compile_result.v2`へ上げ、
  `scope_expansion_recommendations`を追加した。`todo start`の`advisory`にも同じtask固有の推薦を載せる。
  recommendationは助言であって開始gateではなく、膨張が無いtaskと未判定taskでは空配列になる。

### 文書

- **Peertableによる実消費を製品契約へ追記した。** 従来の4面を、境界付きready／着手助言、claim後の
  実行設備と介入、結果／証跡／着地の束縛、監査状態と公開観測へ束ね直し、任意`external_pane`は
  identity書込例外として記録した。新しい面やPeertable固有コードの追加ではなく、実戦投入で確認した
  既存の汎用面と所有境界の記録である。

## 0.51.0 — 2026-08-09

### 追加

- **席がclaim済みtaskを持ち込むpull型managed runを追加した。** intake、process attach、lease／hold、
  accept、close、receipt単位のlandingを公開し、隔離worktreeの実変更を宣言境界と突き合わせる。
  task選択・席選定・worker起動は行わず、AIが選んだ作業へ設備と介入だけを供給する。
- **親taskの内側へ子taskの依存工程図を描くようにした。** `parent_task_id`を持つ子のDAGを再帰的な
  nested panelとして表示し、親なしplanのlayout／SVGは従来とbyte-identicalに保つ。
- **`todo split`でactive plan revisionを原子的に切り替えられるようにした。** 元taskをresidualとして残し、
  successor taskと依存線、witness宣言を新revisionへ移す。途中失敗は旧active revisionを不変に保つ。
- **ToDo store mutationをGit commitまで原子的に着地する`--commit-store`を追加した。** 共有lock内で
  mutationとstore 3path限定commitを閉じ、cleanup失敗時も元の原因またはcommit receiptを失わない。
- **開始済みtaskの明示撤回を追加した。** start actor本人だけが未doneのstartをretractでき、履歴を
  append-only eventとして残す。

### 診断・観測

- runtime storeの将来schemaを期待versionと更新手順を含むtyped errorとして診断し、前景driverの
  待機状態を別processから観測できるようにした。
- independence artifactをv5へ上げ、scope expansionと線資源を境界compilerから実行時検証へ伝播する。

## 0.50.1 — 2026-08-08

### 修正

- **公開工程表が接続の沈黙を検出して復帰するようにした。** SSEは最新の`head_digest`を積んだ
  名前付き`event: ping`を25秒ごとに送り、ブラウザは62.5秒受信が途絶した接続を12.5秒周期の
  watchdogで張り直す。接続が生きたまま更新通知だけを取りこぼした場合も、心拍のhead差分から
  再読み込みする。描画部品`renderTodoGanttHtml`と自己完結契約は変えず、配信層だけで閉じている。

## 0.50.0 — 2026-08-08

### 追加

- **projectごとに外部ペインを1枚差せるようにした。** `.lattice/project.json`の任意欄
  `external_pane { title, url, probe_url }`を読み、設定があるprojectの公開工程表の右ペインへ、
  タブ（`title`を表示・「概要」の左）とiframeを**配信層だけで**注入する。既定タブは生存probeが
  非空の一覧を返した時だけ外部ペインになり、probeの失敗・非200・空一覧はすべて概要へ落ちる。
  欄が無いprojectは従来どおり概要だけで、タブもCSP追記も出ない。**Latticeは差された先が何の
  サービスかを知らない**——題名・埋め込み先URL・生存probe URLの3つだけを受け取る。設定は配信の
  たびに読むので、差すのも外すのもdaemon再起動なしに反映される。常設dashboardだけでなく
  `lattice todo gantt serve`でも同じタブが出るので、手元で確かめられる。描画部品`renderTodoGanttHtml`は
  不変で、自己完結契約（外部参照ゼロ）も保たれる。CSPへは設定があるprojectだけ`frame-src`と
  `connect-src`が加わる。`external_pane`が壊れている時は`PROJECT_IDENTITY_INVALID`で落とし、
  黙って無視しない。

### 破壊的変更（host統合者向け）

- **note本文の公開面除外を廃止した。** `renderPublicTodoGanttForProject` export と
  `renderTodoGanttForProject`の`includeNotes`オプションを削除し、工程表HTMLを描くすべての面が
  append-only作業記録を載せる。ADR 0153 Decision 2は「そこへ通す面が生えるまで入口を残す」と
  していたが、実際に生えた面（repo外から読む工程表）に対するオーナー裁定は**記録込みが正**だった。
  使われないまま残った入口は、次に面を作る者へ誤った既定を教えるので消す。
  `includeNotes`を渡していた呼び出しはオプションごと外せばよい（既定の挙動が同じになる）。
  note artifactは従来どおりgit trackedであり、秘密をnoteへ書かない運用規律は変わらない。

## 0.49.0 — 2026-08-08

### 追加

- **`lattice todo dashboard remove <project_id> --json`。** dashboard登録簿から1件を明示的に外す。
  結果は`lattice.todo_dashboard_remove_result.v1`（`project_id`・`removed`・`result_digest`）。
  該当が無い時は`PROJECT_NOT_REGISTERED`で拒否し、暗黙の成功にしない。**対象projectのrepoが
  既に消えていても叩ける**——repoRoot解決・store読取・dashboard daemon起動を経由しないためで、
  「消したいrepoがもう無いから消せない」を作らない。結果とerrorへlocal絶対pathは載せない。

### 修正

- **dashboard登録簿の自己掃除。** activity登録のたびに、repo_rootのdirectoryが既に消えている
  entryを落とす。登録は全sessionが必ず通る一点であり、掃除を人のコマンドに預けると誰も叩かず
  死んだ登録が永久に積み上がる（実測: 消滅済みtmp rootを指す登録が6件残っていた）。
  判定はdirectoryの存在だけで、`.lattice`の有無は見ない——storeを持たないだけの生きたrepoを
  消さないため。`registerTodoDashboardActivity`の戻り値へ`pruned`（除去したproject_idの配列）が
  加わる（登録簿のbytesには書かない）。

## 0.48.0 — 2026-08-08

### 破壊的変更（host統合者向け）

- **`lattice todo status --json`のwire schemaを`lattice.todo_status_result.v5`から`v6`へ上げた
  （ADR 0160）。** 上位キーへ`plan_notes`・`coordination`・`parallel_candidates`がこの順で加わる
  （`audit_pending`と`member_heads`の間）。上位キーはexact 12キーになる。
  **exact key検証をしている消費者は追従が必要**で、追従前は`version_mismatch`として拒否される。
  「知っているkeyだけを読む」消費者は影響を受けない。`lattice session-context --json`の
  `todo`フィールドも同じくv6になる。
- **noteのwire schemaを上げた。** `todo_note_event.v2`（plan scope）・`todo_note_context.v2`
  （`scope`とplan chainのhead digest）・`todo_note_append_result.v2`・`todo_note_list_result.v2`。
  plan単位noteは**task noteと別のchain file**（`plan-active.jsonl`）へ積むので、旧CLIは存在に
  気づかず従来どおり動く。**ただし旧CLIではplan単位noteが届かない**——`todo start`の`note_context`は
  v1のままで、plan scopeのentryを持たない。

### 互換性（storeは壊れない）

**plan単位noteも調整方式の宣言も、旧CLIのstore読みを壊さない。** どちらも専用のchain file
（`plan-active.jsonl`・`plan-scoped.jsonl`）へ積み、既存のlifecycle journalとtask note chainのbyteを
1つも動かさないためである。0.47.0のCLIで宣言済みstoreを読んでも`todo status`／`lattice status`／
`todo verify`／`todo start`は従来どおり通る（実測）。**ただし旧CLIからは、plan noteも調整方式の宣言も
存在ごと見えない**——壊れないことと届くことは別で、この欠落は版が上がるまで解けない。

### 追加

- **plan単位note**（`lattice todo note --plan <key>`。`--task`を省略するとplan scope）。
  taskに属さない工程の義務——順序制約、一度きりの観測、運用条件——の置き場である。
  そのplanの全taskの`todo start`／`todo show`の`note_context`へ`scope: 'plan'`で届く。
- **`todo status`の`plan_notes`欄。** まだ誰も着手していない工程の義務を、次アクション面が出す。
  entryは`{plan_key, plan_note_head_digest, count, latest, next_commands}`で、**note本文は載せない**
  （consumer capture limitを踏まないため。中身は`next_commands`が指す`note list`が持つ）。
- **調整方式の宣言**（`lattice todo independence mode --plan <key> --set witness|conversation
  --reason <text>`）。witness検証で並列するか会話で調整するかをplan単位で選び、eventのactorが
  「誰が選んだか」の帰属になる。`todo status`の`coordination`欄は宣言済みのplanだけを列挙する。
  `todo migrate`の結果は未宣言planへ宣言commandを案内する。
- **`todo status`の`parallel_candidates`欄。** readyかつ独立性が未判定の組を並列候補として提示し、
  「この組を判定するには」の次コマンドまで案内する。判定済みの組は結果（並列可／直列化が要る対）を
  返す。**新しい判定ロジックは足していない**——既存のindependence投影を候補視点で並べ直すだけである。

### 不変（Protected behavior・ADR 0160）

- **未判定はdispatchを塞がない。** independence記録の有無も、宣言された競合も、
  `next_ready`／`active_set`／`dispatch_frontier`（`frontier_digest`を含む）を変えない。
  plan noteの有無・件数も同様に変えない。

## 0.47.0 — 2026-08-08

### 破壊的変更（host統合者向け）

- **`lattice todo status --json`のwire schemaを`lattice.todo_status_result.v4`から`v5`へ上げた
  （ADR 0159）。** 上位キーへ`audit_pending`が加わる（`blocked`と`member_heads`の間）。
  **exact key検証をしている消費者は追従が必要**で、追従前は`version_mismatch`として拒否される。
  「知っているkeyだけを読む」消費者は影響を受けない。`lattice session-context --json`の
  `todo`フィールドも同じくv5になる。

### 追加

- **監査待ちPhaseを次アクション面へ表出した（ADR 0159）。** 終端監査gateはADR 0147/0148で
  実装済みだったが、AIが「次は何をするか」を問い合わせる面が監査待ちを一切返しておらず、
  全taskがdoneになると`lattice status`が`no_ready_task`＝残作業なしと答えていた。機械がそう答える
  以上、AIは正しくそれを信じて完了報告する。これを直す。
  - `todo status`の`audit_pending`欄が、監査待ち（`gate_ready`／`reviewing`／`rejected`）のPhaseを
    `{plan_key, phase_id, phase_status, implicit, required_evidence_slots, next_commands}`で列挙する。
    `accepted`／`closed_unaudited`は出さない。
  - `lattice status`の`next_action.reason`が`no_ready_task`ではなく`audit_pending`になり、
    読み取り専用の`todo phase status --plan <key>`を案内する。`state`は`ready`のまま変わらない
    （`project_status.v1`のbumpは無い）。優先順位は`active_run`＞`next_ready`＞`audit_pending`＞なし。
  - 工程図／dashboardのヘッダへ監査待ちの札が出る。
  - `next_ready`・`dispatch_frontier`・`frontier_digest`は監査状態で動かない。dispatchは変えていない。

## 0.46.2 — 2026-08-04

### 修正

- **Claude CodeのhookがHomebrew更新後に起動不能になる欠陥を直した。** hook installerが
  `process.execPath`をそのまま永続化し、`/opt/homebrew/Cellar/node/<version>/bin/node`という
  更新時に削除される版付きパスを`~/.claude/settings.json`へ書いていた。同じNode実体を指すことを
  確認できる場合だけ`/opt/homebrew/bin/node`または`/usr/local/bin/node`へ正規化し、別実体なら
  元の実行パスを維持する。これによりNodeのpatch更新で`UserPromptSubmit` hookが壊れない。

## 0.46.1 — 2026-08-04

### ドキュメント

- **dashboard daemonの生死管理を保証として明文化した。** 公開契約とREADMEは「版数が食い違えば
  置き換える」までしか書いておらず、descriptorから外れたdaemonが観測不能になる面が抜けていた。
  0.46.0でその面を塞いだので、契約として書く——生死をdescriptor 1枚に依存させない、同一runtime dirへ
  配信daemonを2本残さない、descriptorだけを失った場合は2本目を建てず引き取る、signalはその場で
  再認証を通った相手だけへ送る、停止に応じない孤児は`DASHBOARD_ORPHAN_STOP_FAILED`で報せる。
  コードの変更はない。

## 0.46.0 — 2026-08-03

### 修正

- **dashboard daemonが観測不能なまま生き残る欠陥を直した（ADR 0157）。** 生死を持つのは
  `daemon.json`（descriptor）1枚だけで、引き継ぎはそこに書かれたpidしか認証しない。
  したがってdescriptorから一度外れたdaemonは、生きていても二度と誰にも観測されない。
  v0.45.1のinstall直後に実際に起きた——旧daemonへSIGTERMを送る前に起動側が死に、
  旧daemonが取り残された（実測: dashboard 2本が同時稼働）。
  daemonごとの記録`daemons/<pid>.json`をdaemon自身に書かせ、全daemonが必ず通る起動時に
  死んだ記録を掃除し、descriptorが指さない生存daemonを再認証のうえ停止する。
  descriptorだけが失われた場合は2本目を建てず、登録簿の生存daemonを引き取る。
  signalを送るのは、その場で再認証を通った相手だけとする（応答しないpidへ送れば、
  pid再利用で無関係のprocessを殺しうる）。停止に応じない孤児は
  `DASHBOARD_ORPHAN_STOP_FAILED`で報せ、黙って諦めない。
  なお、**この修正より前に取り残されている孤児は記録を持たないので発見できない。**
  防ぐのは以後の発生であり、過去の孤児の遡及救済ではない。

## 0.45.1 — 2026-08-03

### 修正

- **daemon登録簿が無限に育つ漏れを止めた。** 死んだ記録を落とす掃除は`listDaemons`が
  持っていたが、それを呼ぶのは人が`daemon list`／`stop`を叩いた時だけで、daemonの
  ライフサイクルからは一度も呼ばれていなかった。記録はproject rootごとに1ファイルで、
  integration testの一時repoはそれぞれ別rootなので、test 1回ごとに記録が増え、
  一時ディレクトリが消えても記録だけが残る。実測で978件・うち死亡967件・最古17日前。
  全daemonが必ず通る「登録」の時点で掃除するようにしたので、登録簿は「生きているdaemon＋
  前回登録以降に死んだ分」までしか育たない。誰の操作にも依存しない。

## 0.45.0 — 2026-08-03

### 追加

- **`lattice sensor diff <rootA> <rootB> --json` を新設した（ADR 0156）。** 2つのtreeの構造グラフを
  突き合わせ、node・辺・fileの差分を機械列挙する。upstream追従で「54コミットでどのsymbolのグラフが
  変わったか」を人のgrepで数えていた面を置き換える。突き合わせは行番号を含まない自然キー
  （`kind|path|qualified_name|name`）で行い、辺も端点を自然キーへ解決してから比べる——node idは
  行番号を含むので、idで比べると数行のズレが差分を埋め尽くす。行だけの移動は`moved`へ落ちる。
  `--subtree-a/-b`と`--map-a/-b`が2つのtreeの階層と改名を吸収する（`sensor/UPSTREAM.json`の
  `path_map`をそのまま写せる）。実装はLattice本体側にあり、`sensor/`は変更していない。
- **差分が信じられない条件を、差分と一緒に返す。** 両側のschema versionの違い、同じfileが違う
  extraction versionで抽出されている件数、抽出errorを記録したfileの件数を`comparability`が
  `degraded`として名指しする。比較から外した辺（端点がsubtree外・index不整合）は`excluded`へ
  種別ごとに、明細を切った量は`truncation`へ出る。件数summaryは切らない。
  必要な列を欠く古いindex、写像が2つのfileを同じpathへ潰す指定、片側の未索引は、いずれも
  typed errorで止まる——勝手に索引せず、片方を黙って捨てない。

### 修正

- **古いengineが新しいindexを書き戻す欠陥を修正した。** 抽出版のheal判定が「版が違えば
  再抽出」（`!=`）だったため、healが双方向になっていた。結果、upgrade前のコードを抱えた
  常駐processが、`sync`で揃えたindexを自分の古い版へ書き戻し続け、indexが永久に収束しない。
  判定を「自分より古い時だけ」（`<`）へ直し、内容未変更かつ新しい版で書かれた行は触らない。
  global stampも、自分より新しい行が残っている間は進めない（進めると、起きていない
  downgradeを宣言して実態を隠す）。この欠陥は新設した`lattice sensor diff`が
  `comparability: degraded`を出したことで見つかった。
- **`lattice sensor status`が「engineがindexより古い」を報告するようになった。** 逆向き
  （indexがengineより古い）は前から再indexを勧めていたが、こちら向きは無言だった。
  無言だと、収束しないindexの理由が誰にも見えない。JSONは`index.engineBehindIndexFiles`で、
  boundary compilerが読むstatus契約（`src/sensor-adapter.mjs`）の必須欄でもある——欄が
  欠けたstatusはreadyへ丸めず未解決として扱う。
- **一括改名で取り残された索引pathの参照を直した。** `sensor/scripts/dump-graph.mjs`は
  存在しない`.lattice-sensor/lattice-sensor.db`を開こうとし、kernel parityの走査は
  `.lattice`を除外できず、agent-eval一式は「索引が無い」と誤判定して全部止まっていた。
  正本は`.lattice/sensor/sensor.db`である。
- **効かないenv varに頼っていたtestを直した。** `LATTICE_SENSOR_DIR`はどこからも読まれて
  いないのに、integration testが索引の隔離に使っていた（隔離は実際にはworktreeが担っていた）。
  それを事実として書いていたコメントも訂正した。

## 0.44.0 — 2026-08-03

### 変更

- **sensorをupstream（吸収元）の54コミット分へ追従させた（04ab45c→49c11fc）。** 抽出・解決の
  改善——availableParallelismベースのworker数、adaptive resolver pool、staleファイル警告、
  watchdogログのタイムスタンプ化、macOS署名キャッシュ起因のSIGKILL回避（kernelビルド）など——を
  取り込んだ。EXTRACTION_VERSIONは26へ（両側が独立に25を名乗っていたため、初めて一意な値になる）。
  既存indexは次回syncで増分再抽出される。
- **native kernelが7言語から20言語になった。** upstreamの12言語port（C/C++・C#・Dart・Kotlin・
  Lua/Luau・PHP・R・Ruby・Rust・Scala・Swift）を取り込み、Lattice独自の索引——装飾込み開始行、
  import束縛metadata、動的import/require、spawn系invokes辺、value-ref書き込み区別——を全言語へ
  追従させた。kernel parity 13ファイル・143テストでnative＝wasmの一致を固定。ABIはv3
  （upstreamのv2とレイアウトが異なるため番号を跨いで進めた。loaderは版違いをwasmへ落とす）。
- **解決済みimport辺のmetadataからbinding/importedNameが消えていた欠落を修正。** upstreamの
  keyset読取（バッチ解決が実際に使う読取）がLatticeのv10列より古く、mapperが2列を写して
  いなかった。書込み側・他の全読取は正しく、読み手の1箇所だけが落としていた。
- **upstream追従が仕組みになった。** `sensor/UPSTREAM.json`（同期点・path写像・衝突方針の正本）、
  `npm run upstream:sync`（3-way merge、実行bit保存、symlink/削除は報告で停止、`--mark-synced`で
  手動解決を完了宣言）、`npm run upstream:check`（週次Actionsでも実行。新しいkernel言語・
  extractorを名指しで報告し、force-push検知で誤報を止める）。hermetic test 10経路で固定。

## 0.43.0 — 2026-08-03

### 修正

- **native kernelがwasm側の索引契約へ追従していなかった穴を埋めた（ADR 0154）。** 7月末から8月初めに
  TypeScript側へ入った5つの索引が、Rust側へ一度も書かれていなかった——装飾込みの開始行
  （`extentStartLine`、schema v11）、import束縛の形（`bindingForm`）と元の名前（`importedName`）、
  動的`import()`／`require()`のspecifier定数畳み込み、child_process spawn系の`invokes`辺。
  この状態でnativeを使うと、装飾やimportの形や動的依存が欠けたグラフになる。native kernelは
  開発機にだけ置かれ配布物には載らないため、npmから入れた利用者の索引結果は元から正しい。
- **`kernel-tsjs-parity`の26件が常時赤で、gateとして機能していなかった。** 上の欠落はその赤に
  紛れていた。赤を無視しない運用へ戻すため、native側へ5つすべてを実装して`npm run ci`をgreenにした。

### 変更

- **kernel ABIを1から2へ上げた。** ref rowを40→48 bytesへ広げ、node rowと同じ`extraJson`の逃げ道を
  足した。import束縛の形をrefへ載せるための拡張で、Rust側とTypeScript側のlayout・decodeを同時に
  更新している。loaderは知らない版を拒んでwasmへ落ちるので、古いprebuildが混ざっても結果は壊れない。

## 0.42.1 — 2026-08-02

### 変更

- **作業記録の時刻を閲覧者の現地時刻で表示するようにした。** HTMLを生成する側は閲覧者の地域を
  知らないので、`<time datetime>`へUTCを保持したまま、ブラウザ側のcontrollerが`toLocaleString`で
  差し替える。title属性にもUTC原文を残し、scriptが動かない環境では埋め込んだUTCがそのまま読める。

## 0.42.0 — 2026-08-02

### 変更

- **loopbackの工程表が作業記録を表示するようにした（ADR 0153）。** `todo gantt serve`と常駐dashboardは
  作業者本人が読むloopback面なので、append-only noteをbounded contextのまま右ペインへ描く。ADR 0149
  Decision 8の除外は、repo外へHTMLを出す公開配信面だけに残る。除外入口は将来のために維持する。
  表示の有無ではなく配線を守るため、実サーバを起こしてHTMLを取得するtestで固定した。
- **並列可否を完了工程以外では必ず述べるようにした。** 独立性の記録が無いplanでは欄ごと消えており、
  消えた欄が「競合なし」と読まれていた。記録が無い・失効・旧versionの時は「未検査」とその理由、
  判定へ進むcompile commandを示す。着手済の工程は自分が塞いでいる着手候補を、まだ候補でない工程は
  判定前であることを述べる。
- **前提工程・後続工程へ相手の状態を添えた。** 未着手／作業中／完了／ブロック中を相手ごとにstoreから
  引いて表示する。選択中の工程の状態を流用しない。

## 0.41.1 — 2026-08-02

### 変更

- **`run start`の事前拒否gateを全面撤回した（オーナー裁定）。** 境界は予測であって制約ではない
  （ADR 0144）。競合は実行時処置面（ADR 0138・0143〜0146）が所有し、入口での事前拒否は製品哲学と
  矛盾する。0.41.0で入れたgateを取り消す。撤回は公開済み0.41.0を超える版で出す。

## 0.41.0 — 2026-08-02

### 変更

- **`run start`へTODO plan束縛と検証済み並列グループのgateを追加した。**
  0.41.1で全面撤回済み。この版を使わない。

## 0.40.1 — 2026-08-01

### 修正

- **note投影を非参照スタブrevisionに対して堅牢化した。** 移行中断が残すplan.json欠落・manifest非参照の
  ディレクトリを、note／start／show／note list／Gantt文脈の共通loaderがスキップする。参照先の破損は
  従来どおりfail closed、origin-version検査も維持する。dotagents factory-masterの実被弾を再現し、
  focused 6例で固定した。

## 0.40.0 — 2026-08-01

### 変更

- **Claude CodeとCodexへsensor気づかせhookを安全に配線できるようにした。**
  `lattice hooks install|status|uninstall|emit --host <claude|codex>`を追加し、絶対argvのreceipt完全一致だけを
  Lattice所有entryとして扱う。foreign entryとmetadataを保持し、Codexのtimeout keyは`timeout`を使う。
- **端末設定の更新をcrash・競合・復元失敗へ耐えるtransactionにした。** 0600 backup、pending→committed
  receipt、preimageとinodeの再検証、no-clobber commit、fsync、read-back、復元を実装した。
  commit後の復元失敗ではbackupとdisplaced preimageを保持し、手動復旧pathをtyped errorへ返す。
- **通知をPOSIX owner／mode検証済みstateとsession×repoの7日窓へ閉じた。** git repoに`.lattice/sensor/`がある時だけ
  Claudeのplain INFOまたはCodexの`hookSpecificOutput`を出し、`LATTICE_HOOKS=off`ではstateを作らない。
  CLI・transaction・通知・実shell往復を46件のhermetic testで固定した。

## 0.39.3 — 2026-08-01

### 修正

- **revision公開schemaとruntime validatorの`acquire_phase`契約を一致させた。**
  `todo revise`、`revise-set`、`revise-phase`が配布する3つのJSON Schemaへruntime受理値を列挙し、
  AIがschemaを正しく読んだ時だけこの正規policyを生成できない状態を解消した。3面の一致を回帰試験で固定した。
- **初回activate完了後にsocket応答だけを失った同一requestを二重実行しない。**
  restart pointerが無い初回daemonでは、durable ledgerのexact completed responseを返す。
  5.5秒遅延回帰の環境値も対象processだけへ閉じ、並行suiteへ漏らさない。

## 0.39.2 — 2026-08-01

### 修正

- **通常revisionへ互換入力された`acquire_phase`でも、既存設計メモの黙った置換を拒否する。**
  `carry`と同じ意味論比較に既存`design_memo`を含め、本文を変える場合は
  `carry_reconciled_metadata`の明示とjournal記録を必須にした。独立終端再監査が見つけた
  v0.39.1の残存経路であり、回帰試験を追加してpatch releaseした。
- **長い初回activateの同一request再照会を二重実行しない。** 5秒のsocket timeout後も
  durable ledgerの`in_progress`を`unknown`として待ち、同じdaemonへ二重activateして
  `RUN_BUSY`にする負荷時競合を解消した。5.5秒の決定的回帰で固定した。

## 0.39.1 — 2026-08-01

### 修正

- **全ToDoがdoneでも、終端監査が未受理のplanとprojectを動的工程表へ残す。** 明示Phaseと暗黙
  `terminal-audit`の`gate_ready`／`reviewing`／`rejected`をderived stateから表示し、TTL切れでも
  dashboard一覧から消さない。畳んだ工程は同じページの件数バッジから展開する。
- **AIが失敗から自力復旧できるCLI診断へ揃えた。** `PROJECT_ROOT_CONFLICT`は
  `todo dashboard adopt`を保持し、plan createとmigrateは設計メモのtype／blank／too_large／controlを
  本文非露出のpointer付きで返す。`dashboard adopt`と`gantt serve`の個別helpもsurface gateへ加えた。
- **静的Gantt退役を副作用なしにした。** 廃止コマンドはdashboardを起動せず動的viewerだけを案内し、
  `gantt serve`の不正portは`STATIC_GANTT_RETIRED`へ誤分類せず`INVALID_ARGUMENTS`で拒否する。
- **設計メモ改訂のstate carryを明示契約化した。** legacy taskへの初回memo追加は通常carryできる。
  既存memoの変更は通常carryで拒否し、`carry_reconciled_metadata`を明示した時だけpolicyをjournalへ残して
  lifecycleを保持する。単体・Phase・revision setの全入口でmemo無しschemaへの後退を拒否する。
- **migrate dry-runと移行参照をfail closedにした。** 循環時のnull参照を除き、topologyとstore／I/O障害を
  分離した。登録taskから除外taskへのparent／dependency／join参照はcompile前に位置付きで拒否する。
- 実daemon integration testの後始末を共通fixture helperへ統一し、停止中workerも起こして
  SIGTERMからSIGKILLへ上げ、fixture配下の孤児processがゼロであることを各test終了時に検証する。
- schema、製品契約、現行extraction文書を16,384文字・UTF-8 16,384 bytes、v3、`NO_PLAN`、
  動的viewer一本化へ統一した。誤って受理した旧終端監査証拠は撤回済みとして保持する。

## 0.39.0 — 2026-08-01

### 変更

- **新しいToDoへ初期設計メモを必須化した。** `plan create`、`todo migrate`、通常／Phase revisionの
  各authoring契約が非空Markdownの`design_memo`を受理し、空欄やファイル参照だけの本文を拒否する。
  本当に方針が無い場合だけ正確なsentinel `NO_PLAN`を許可し、authoring guidanceは
  「あなたがこのToDoに対して、何も考えていないならば、設計メモに `NO_PLAN` と書いてください」と問い返す。
- **通常詳細と着手結果へ初期設計メモを自動同梱した。** `todo show`と成功する`todo start`は
  append-only noteとは別に、ToDo本体へ束縛された設計メモを返す。revision後もtask migrationに従って運ぶ。
- **ローカル／公開の動的工程表右ペインへ設計メモを表示した。** 公開面から除くのは作業開始後の
  append-only note本文だけであり、初期設計メモは公開viewerでも読める。Markdownは既存の安全なrendererで描画する。
- **静的工程表生成を退役させた。** `todo gantt`、`todo gantt status`、`--out`は
  `STATIC_GANTT_RETIRED`で動的dashboardを案内する。project別HTMLやsidecarの生成・再生成は不要である。
- **AI authoringをfail closedかつ診断可能にした。** 最新schema、`todo migrate --dry-run`、bounded diagnostics、
  typed argument error、Phase guidance、reconciliation自己記述、`todo verify` v3を揃えた。
- **dashboard registryのproject root競合を自動上書きしなくした。** 同じproject IDの別rootは
  `PROJECT_ROOT_CONFLICT`で拒否し、明示actorを伴う`todo dashboard adopt`だけが配信元を切り替える。
- **native sensorでも小文字の共有値をseam閉包へ含めるようにした。** `counter`や`cache`を大文字名だけの
  gateで落としていたnative TS/JS／Go／Python／Java経路をWASM契約へ揃え、変換後の切断参照誤検出を防ぐ。

### アップグレード注意

新規authoringへ旧schemaを送ると拒否される。既存storeの読取互換は維持する。新規planは
`lattice plan create --schema-version 4 --json`、既存資料からの移行は
`lattice todo migrate --schema --json`で最新契約を取得し、各ToDoへ`design_memo`または正確な`NO_PLAN`を入れる。
個別HTMLを再生成せず、動的dashboardを使う。

## 0.38.1 — 2026-08-01

### 変更

- **valueRefのread/write判定をGo／Python／Javaへ広げた。** 代入、複合代入、member／subscript mutation、
  updateを`metadata.write`へ出し、先にreadして後でwriteするscopeもwriteを失わない。
- **WASMとnative kernelのmirrorを同じfixtureで固定した。** TS/JSを含むRust kernel 4実装も
  write metadataを出し、Go／Python／JavaのWASM結果とbyte-equivalentにする。
- **Pythonのmember assignmentをlocal shadowと誤認しないようにした。** `CONFIG["x"] = ...`は
  bindingの再宣言ではなく値のmutationとして残す。
- **native kernelのwire contract driftを修復した。** `EDGE_KINDS`へ既存の`invokes`をappendし、
  ビルド済みkernelがloaderの契約検査で全拒否される状態を解消した。
- `seam profile`の`confidence.write_distinction`は対応範囲を
  `ts-js-arkts-go-python-java-all-routes`として申告する。その他のvalueRef対応言語は引き続き
  `metadata.write`未配線であり、absenceをread-onlyとは扱わない。

## 0.38.0 — 2026-08-01

### 変更

- **ToDoへ作業記憶を追記できるようにした。** 方針、調査結果、採用／棄却理由、注意、未解決事項を
  task-scopedなappend-only note chainへ保存する。lifecycle journal／snapshotとは分離し、note追記が
  工程状態を変えない。
- **別の読取commandを要求せず、通常詳細と着手結果へnoteを自動同梱する。** `todo show`と成功する
  `todo start`が、最新bounded note群、元plan version／元task、訂正状態、head digest、overflow、
  全履歴commandを`note_context`として返す。note chain破損時は空へ丸めず、`todo start`はevent追記前に止まる。
- **plan revisionを跨いだ来歴を保つ。** `task_migration`だけを根拠に旧版noteを現行ToDoへ投影し、
  removed taskはarchived束として読める。raw task IDの偶然の一致では継承しない。
- **ローカルGantt右ペインへ「作業記録」を追加した。** Markdownは安全に描画し、来歴・overflow・読取不能も
  区別する。公開serve／常設dashboardは共通public rendererでnote本文を除外する。
- **CLI発見面を揃えた。** `lattice todo --help`と個別helpから`todo show`、note追記、`note list`へ到達できる。

### 導入時の注意

`npm install -g`は既に動いているLaunchAgentを載せ替えない。global install後はbridgeを再起動し、
ローカルbridgeと公開dashboardの双方をsmokeする。

```bash
launchctl kickstart -k "gui/$(id -u)/dev.kitepon.lattice.bridge"
```

## 0.37.0 — 2026-07-30

### アップグレード注意（0.36.0 / 0.36.1 から上げる場合は必ず読む）

0.36.0 で入れた終端監査 gate は、**過去に終わった工程まで「監査待ち」にしてしまう欠陥**を
持っていた。アップグレードすると、phase を持たない完了済み plan が工程図で畳まれなくなり、
過去の完了分が図に残る（実測: Lattice 自身が 23 plan／104 ToDo）。0.37.0 はこれを直す。

**過去は監査できない。監査対象のコードが既に変化しているからである。** それでも監査を要求すると、
今のコードを見て「問題がある」と言い出す（実際には後の意図的な変更である）か、中身を見ずに
`accept` を押すかのどちらかを誘発する。どちらも gate が原因の事故になる。

対処は次のどちらかを、plan ごとに選ぶ。

```bash
# 1) 今から監査する（コードが生きている最近の工程はこちら）
lattice todo phase review --plan <key> --phase terminal-audit --reason <text>
lattice todo phase accept --plan <key> --phase terminal-audit --input <file>

# 2) 監査しないまま閉じる（対象が変化してしまった歴史はこちら）
lattice todo phase close-unaudited --plan <key> --phase terminal-audit --reason <text>

# 2 を一括で（除外を指定できる。監査したい plan は --except で残す）
lattice todo phase baseline --reason <text> --except <残したい plan_key>
```

### 変更

- **第3の終端状態 `closed_unaudited` を足した**（[ADR 0148](docs/adr/0148-history-closes-unaudited-not-audited.md)）。
  「監査なしで閉じた」ことを理由つきで journal へ記録する。**`accepted` へ絶対に化けない**——
  `phase_accept_dependencies`（Phase 受理を必要とする ToDo）は `accepted` の厳密一致だけで解錠され、
  `closed_unaudited` では解錠されない。前提は `gate_ready`（所属 ToDo が全て done）で、
  `phase_reopen` でやり直せる。工程図では畳むので監査待ちの札が外れる。
- **一括入口 `todo phase baseline`**。現在 `gate_ready` かつ phase event を一度も持たない Phase を
  まとめて宣言する。除外・対象外（既に accepted 等）・失敗を区別して返す。**自動実行はしない**——
  どれを監査し、どれを歴史として畳むかは人／AI が決め、装置は宣言を受け取って記録するだけである。
  時間ベースの推定（「N 日以上前だから免除」）も入れない。
- **札が出た理由を画面で言う**。`todo done` の advisory と `todo phase status` の guidance へ、
  何が起きたか（0.36.0 で終端監査の要求が過去の完了分にも及んだ）と、上記2択のコマンドを載せる。
  原因を説明しない gate は、原因を隠すのと同じである。

## 0.36.1 — 2026-07-30

- **配布漏れを直した**。`package.json`の`files`はschemaを個別列挙するため、0.36.0で追加した4件
  （`todo_revision.v2`／`todo_revision_set.v3`／`phase_todo_revision.v3`／`todo_extraction.v2`）が
  配布物へ入らず、global installでは`todo revise-phase --schema --json`等が
  `INTERNAL_FAILURE`になっていた（公開後smokeで検出）。4件を列挙し、**CLIが読むschemaと配布
  リストの一致を強制するtestを足した**（列挙を1件抜くと落ちることを確認済み）——repo内では
  通るのに配布物では落ちる種類の欠陥は、機械で塞がないと再発する。

## 0.36.0 — 2026-07-30

- **重監査を飛ばせなくした**（[ADR 0147](docs/adr/0147-audit-is-on-by-default.md)）。
  phaseを持たないplanは終端に重監査が要る。予約Phase `terminal-audit`を暗黙に1つ持たせ、
  全task doneは`gate_ready`（＝監査待ち）であって完走ではない扱いにする。既存のPhase gate機構
  （review → evidence束縛accept／evidence slot／journal event）をそのまま再利用し、新しい状態機械も
  event型も増やしていない。**閉じたことにさせないteethはgantt live scopeに置く**——監査未了planの
  ToDoは畳まない（完走扱いで図から消えるのが「閉じた」の可視表現だからである）。実測: 本repoの
  同一storeに対し、旧版が154件を完走済みとして畳むのに対し50件へ減り、差の104件が監査待ちとして
  図に残った（本repo自身の23 campaignが終端監査を通っていなかった事実の可視化）。
  作成は拒否せず通知に留める——`todo migrate`／`plan create`の結果と、最後のpending taskが
  doneになったときのadvisoryへ`terminal_audit_required`を載せる。
  **終端監査はToDoのdispatch可否へ影響しない**（ADR 0062の不変を継承。next_ready・active_set・
  dispatch_frontierが暗黙Phaseの状態遷移でバイト同一であることをtestで固定）。
- **doneを保ったままPhaseを獲得できるようにした**。全taskがdoneのplanへ後からPhaseを被せる経路が
  無かった（carryは`phase_id`を意味論比較へ含めるため獲得を拒否し、`reset_pending`はdoneを消す）。
  `state_policy: acquire_phase`を足し、**未割当→割当の向きだけ**を許す。既にphaseを持つtaskの
  付け替えは拒否し、`carry`の意味論比較そのものは緩めていない。
- **authoring CLIの発見可能性を4件直した**（2026-07-29の実運用で踏んだ不足）。
  `plan create --schema --json`の既定を最新v3へ（`--schema-version 1`は互換で継続）。
  `todo revise`／`revise-set`／`revise-phase`／`migrate`へ`--schema --json`を追加し、実際に受理する
  最新契約のJSON Schemaを返す（storeを読まない）。スキーマ違反の`detail`へ`violation_reason`と
  `violation_path`を載せる（ソート違反は`/tasks/1`のようにindexまで名指しする——実運用で最も
  時間を溶かした箇所）。`lattice plan show <key> --json`を新設し、`todo bindings`の空配列を
  「planが空」と誤読する事故を塞ぐ。
- journal eventのschema列は、v1 genesisのjournalへ`phase_*` eventだけをv3 tailとして混在許可した。
  既存eventのbytesとdigest計算は変えず、v3のtask eventは従来どおり拒否する。これが無いと
  phase無しplanへphase eventを一切追加できない。

## 0.35.0 — 2026-07-29

- **公開工程表の未知URLを、ブラウザではLatticeのブランド404として返すようにした。**
  `Accept`が`text/html`を含むrequestには、`kitepon.dev / Lattice`の帰属、一覧と
  kitepon.devへの戻り先、`noindex, nofollow`を持つHTML 404を返す。API利用者などHTMLを
  要求しないclientには、従来の`lattice.todo_gantt_http_error.v1` JSON 404を維持する。
  見た目の改善で機械契約を黙って変えず、content negotiationで両立させた。
- **直列dispatchの申告を一度突き返し、並列を再検討させるようにした。** readyが複数ある時、
  `--override-reason`に理由を書けばそのまま直列で通っていた。実運用で「単一セッションだから
  逐次実行」という、並列にできない根拠になっていない理由で直列化する事例が出たため、既定
  （`all_ready_parallel_by_default`）を規則ではなく機構で守る。直列の申告には
  `PARALLEL_DISPATCH_RECONSIDER`を返し、同じ理由に`--serial-confirmed`を付けた再実行だけを
  受理する。**足止めは一度だけで、再実行すれば直列で進む。** さらに、理由がworker数・
  セッション構成・作業者の都合を述べただけの場合は`PARALLEL_DISPATCH_INVALID`で拒否し、
  `--serial-confirmed`があっても通さない——実行主体が1つしか無いことは並列にできない理由では
  ないため。同一fileへの書込衝突など実際の干渉を書けば再確認を経て通る。
  エラーには`default_policy`と`ready_task_ids`を載せ、既定が全ready同時dispatchであることを
  その場で読めるようにした。
- **計画時点でも、ほぼ一直線な依存グラフを突き返すようにした。** 着手時（`todo start`）だけを
  締めても、planそのものが直列に組まれていれば並列は生まれない。`plan create`と`todo migrate`が
  `dispatch_shape`（`task_count`／`critical_path_length`／`max_frontier_width`／
  `serialization_ratio`）を計算して結果へ載せ、`serialization_ratio`が閾値0.5を超えたら
  `PARALLEL_DISPATCH_RECONSIDER`で一度突き返す。再考した上でなお直列でよいなら
  `--serialization-reviewed`を付けて再実行する。**6 task未満のplanは対象外**——
  3〜5 taskの一直線を突き返しても再考の余地がないため。
  判定はstore書込みの**前**に行うので、拒否された時にstoreへは何も書かれない。
  - 副作用: 循環・自己辺を含む入力は、これまで`initializeAuthoredTodoStore`／`appendImportedPlan`
    内部の`validateMergedGraph`が`STORE_INCONSISTENT`（`merged_cycle`／`self_edge`）で拒否していたが、
    gateがstore書込み前に動くため`DISPATCH_SHAPE_INVALID`で止まるようになった。拒否される点は
    変わらないが、エラーコードが変わる。
  - `serialization_ratio`は固定小数4桁の**文字列**で返す。`todoSelfDigest`のcanonical化が
    safe integer以外の数値を拒否するため、digest対象へ埋め込める形にした。
- **`lattice todo --help`に`migrate`を追加した。** 既存storeへplanを追加する唯一の入口なのに
  Read/Write commandsのどちらにも載っておらず、`plan create`が空store初期化専用であることも
  ヘルプからは読めなかった（`plan create`は既存storeで`store_already_exists`を返す）。

## 0.34.2 — 2026-07-29

- 公開工程表の詳細画面にも`kitepon.dev / Lattice`のブランドヘッダーと一覧へ戻る導線を追加した。
  検索除外metadataを揃え、工程図・工程データ・CLI生成artifactは変更していない。

## 0.34.1 — 2026-07-29

- 公開工程表のトップを`kitepon.dev / Lattice`のブランド接点として整えた。公開面の役割、
  `kitepon.dev`とGitHubへの導線、検索除外metadataを追加し、表示名とproject IDが同じ場合の
  重複表示を解消した。工程データと各projectの工程表は変更していない。

## 0.34.0 — 2026-07-29

- **抽出器の進化をsyncが自動で拾い、staleな抽出を増分healするようにした**（schema v12）。
  filesの各行に、それを書いた抽出器の`extraction_version`を記録し、syncの「変更なし」判定を
  content_hash一致**かつ**版数一致にした。抽出器が進化したら、内容不変のfileも通常の増分経路で
  再抽出される。statusのpending changesも版数staleを数え、全fileが現行版へ達したsyncは
  global stampを自動前進させて`reindexRecommended`を消す——従来は「手動full再indexの推奨」
  止まりで、推奨は誰も実行しない。2026-07-28の実被弾（旧daemonのwatcher更新でtimestampは
  新鮮・意味論は古いDBが恒久化し、束縛・装飾行が「無い」という偽の観測として読まれ続けた）の
  再発防止であり、migrationのDEFAULT 0により導入それ自体が既存indexを初回syncで全快させる。
  実measured: 本repo 678 fileの全快が約9秒。
- **EXTRACTION_VERSIONを25へ遡及bump**。0.33.0の抽出変更（valueRef write区別・名前filter
  緩和・import束縛metadata・装飾込みextent・Rust attribute収集）はいずれも同一textへの
  抽出出力を変えるが、bumpされていなかった。

## 0.33.0 — 2026-07-28

- **変換の検証へ、切断参照の網を張った**（[ADR 0145](docs/adr/0145-the-verification-net-is-a-gate-not-a-cage.md)）。
  移した先のcodeが残余面のsymbol（module変数・非公開関数）へ束縛なしで言及していれば、
  `behavior_equivalent:severed_reference:<file>:<name>`で不認定にする。moduleの読み込みは
  通るのでfocused testが当該経路を通らない限り露見しない——**壊れた変換が「同等」の記録つきで
  採用される穴**を受入の一点で塞ぐ。網は成果物だけを見るので、装置の変換でもAIの変換でも
  同じにかかる。過程は監視せず、失敗は採点されない。

  当初はsensorの`unresolved_refs`の集合差分を予定していたが、**bare参照の切断はそこに記録
  されないことを実測で確認し**、fresh indexのsymbol一覧（新設`lattice-sensor file-nodes`）と
  本文言及の突き合わせへ組み替えた。
- **書き換えの土台をsensorの実データへ置き換えた**（sc-013）。ESM変換のimport面は
  `file-nodes`の新出力`imports`（文の行範囲）と`import_bindings`（AST由来の束縛
  default/named/namespace＋別名）を行番号で束ねて受け取り、export状態はnodeの
  `isExported`（AST事実）で判定する。書き換え経路から正規表現のimport再解析と
  export判定を撤去した（`scanImportStatements`はprofile投影専用として残る）。
  観測が無い・束縛の帰属が曖昧・importが先頭block外のときはtyped理由で不認定し、
  正規表現へfallbackしない。確実の門へ第9条件「import面の観測確定」を追加。
  切断参照の網のimport束縛判定も、生成textの再解析からworktree fresh indexの
  AST観測へ替えた。sensor側: builtin等のresolution失敗で`failed`へparkされた
  import束縛が読めるよう、status非依存の`getImportBindingRefsByFile`を追加
  （束縛は抽出事実でありresolution状態と無関係）。
- **確実の門を正典化した**（[ADR 0146](docs/adr/0146-the-certainty-gate-classifies-handoff.md)）。
  機械変換の前提8条件を `SEAM_GATE_PRECONDITIONS` として一覧化し、拒否理由を
  `fix_declaration`（宣言を直せば機械で通りうる）と `hand_to_ai`（機械の変換能力の外）へ
  分類して `runtime_seam_resolution.v2` の `gate` で返す。未知の理由は確実側へ丸めず
  安全側の手渡しにする。新しい拒否条件は増えていない——既存の fail-closed 挙動の読める面。
- **装飾込みの開始行が取れるようになった**（`extentStartLine`、sensor schema v11）。
  extent は宣言だけを指し、Python の `@decorator` や Rust の `#[derive]` は外の行にある——
  宣言行だけで切り出すと装飾が残余面へ取り残され、挙動が黙って変わる。`startLine` は
  node identity に参加するので動かさず、広い開始行を別 field で持つ。`file-nodes` と
  seam 変換の切り出し（`readSymbolExtents`）が使う。Rust の `attribute_item` は
  兄弟走査の停止条件に含まれておらず struct の `#[derive]` が一度も拾えていなかったので、
  extent 計算に含めた（依存辺の意味論は変えない）。
- **import 束縛の形が resolved edge の metadata に残るようになった**（sensor schema v10）。
  default / named / namespace の区別と、alias が改名した時の source 側の名前
  （`import { renamed as alias }` → `importedName: 'renamed'`）を、抽出器が既に持っていた
  AST 知識から搬送する。従来は3分岐で認識した直後に同じ形へ潰しており、書き換え側は
  import 文の text を正規表現で再解析していた。搬送は unresolved_refs の新カラム
  （`binding_form`/`imported_name`、migration v10）→ 解決 → edge metadata。
- **value-ref 辺の名前フィルタを緩めた。** 従来は大文字か `_` を含む名前だけを辺の対象に
  していたので、全小文字の module 変数（`counter`, `cache`）への参照が辺にならず、
  切断コストの内訳が「共有なし」と偽陰性を返しえた。長さ3以上だけを残して緩和。
  実測（本 repo・667 file）: valueRef 辺 2630→2862（+8.8%）、全辺 +0.35%、
  index 時間・DB サイズは差なし。3文字未満の名前は引き続き辺にせず、confidence が
  `names-under-3-chars-invisible-in-edges` として申告する。
- **module 値への参照が read/write を区別するようになった（TS/JS）。** 再束縛
  （`X = v`）・member mutation（`X.n += 1`）・update（`X++`）を write として
  `references` 辺の metadata に立て、CLI は `valueWrite` で返す。読んだ後に書く形
  （`const n = X; X = n + 1`）も write に数える——最初の読みが後の書きを隠さない。
  共有の重さは「読むだけ／片方が書く／両方書く」でほぼ決まるので、切断コストの内訳
  （`shared_state.written_by`）が誰が書くかまで数えられるようになった。

  **配線は TS/JS 族の wasm 経路だけ**である。kernel 経路（Rust、この host では未 build）は
  未配線で、その索引では書き込みが読みに見える——profile の confidence が
  `ts-js-wasm-pipeline-only` として申告する。kernel と他言語のミラーは Rust toolchain を
  前提に別課題（sc-007）。
- **sensor の callers/callees が辺種別を返すようになった**（`edgeKind`・`valueRef`）。
  traversal は元から `references` 辺を通しており、module 値への参照は結果に混ざって返って
  いたが、JSON が node 情報だけを吐いて辺種別を捨てていた——「この隣接は関数呼び出しか、
  module 値の参照か」を切断コストの内訳が区別するために出す。併せて Lattice 側の
  callers/callees 照会へ `--limit 200` を明示した。CLI 既定の20件では fanout の大きい関数で
  参照が黙って切られる（実測: `explainRunRequest` の callees は23件で、3件が窓の外だった）。

  **破壊的変更**: callees/callers を含む sensor receipt の digest が変わる。host-local の
  independence 記録・seam 提案は再 compile で再生成される（どちらも gitignore 済みの投影）。
- **親・兄弟ディレクトリへ移す変換の import 指定子を直した。** 行き先が元 file の配下で
  ない時に `./<repo相対path>` という解決不能な specifier を生成していた。segment 単位で
  共通 prefix を外し `../` で組み立てる。
- **export面の比較がJS/TS限定であることを明示した。** ESM構文を正規表現で読む検査であり、
  他言語では実質空になる。黙って「検証済み」と言わない。

- **破壊的変更: 予測超過を表すfindingの種別名を改めた。** `scope_violation` →
  `undeclared_write`、`io_scope_warning` → `io_undeclared_write_warning`。
  宣言境界は計画時の**予測**であってworkerを閉じ込める制約ではないので、超えたことは違反では
  ない。code が「違反」と言っていると誤解を再生産する——実際、この改名を起票する過程で
  「違反側の宣言を直す」と書いてしまった。旧名を持つfindingは検証を通らない。

  改名は**製品のfinding種別だけ**である。同じ`scope_violation`という文字列がRC1/RC2の変換拒否
  理由とRC3 campaignの条件名にもあるが、どちらも別空間なので旧名のまま残る。前者は
  `research/campaigns/`の成果物へ、後者はRC3 manifestのdirectory名として凍結されている。
- **請求項8が実runで通った。** 実行時に観測した競合に対して、双方停止→変換→双方再開が
  実daemon・実repository・実sensorで1本に繋がった
  （[受入](test/integration/hold-transform-resume.integration.mjs)）。請求項7との違いは
  再開の形である——請求項7は片方を繋ぎ直し、請求項8は**双方が新しい面を所有して同じ波で動く**。

  そこへ届くまでに、直列に並んだ4つの欠陥を直した。どれも契約もコードもgreenなtestも揃って
  いたが、**一度も実行されていなかった**。1つでも残っていれば実runでは成立しない。

  | 欠陥 | 影響 |
  |---|---|
  | seam splitが再導出digestでfindingを縛っていた | 再計画がfinding recordを読めない |
  | 再計画の比較起点が翻訳前のpredecessorだった | 実行時競合のsplitが永久に不一致 |
  | 所有の導出が`owns`（宣言された面）を数えていなかった | **path競合を切るsplitが原理的に検証不能** |
  | supervisorが`actor`へ文字列を渡していた | phase revisionを一度もcommitできない |
- **実行時にしか現れない形の競合が、請求項8へ届くようになった。** 実行時のpath競合は片方が
  その資源を所有していないから起きるが、変換の宣言（`concern_anchors`）は自分の所有内にしか
  書けない。宣言が原理的に書けず、**変換の中身は動くのに実運転からそこへ行けなかった**。
  観測された実態へ宣言を合わせる翻訳段を入れ、そこから先は既存の請求項7／8へ渡す。
  合わせた内容は`lattice.runtime_seam_resolution.v2`の`reconciled`に残る。

  宣言は裏取りと対で広げる。所有だけ足すと`sensor_unbound`でcompileが非dispatchableへ落ち、
  競合が投影されないので変換の便益が測れない。裏取りに使えるqueryがrunに無ければ広げずに
  理由を返す——証明できない宣言を作らない。
- **請求項8を試せる場面が運転側から見えるようになった。** `routeConflictTreatment`が
  `intentional_serial`を返すのは「変換が不可能」ではなく**事前宣言が無いだけ**であり、
  実行時に見つかった競合は既定だけ見ると請求項8への道が無いように見えた。
  `severability`と`transform_attemptable`を返し、`run status`の`treatment_advice`
  （`lattice.runtime_status_projection.v2`）として出す。拒否ではなく助言である。

  装置が言うのは「切れる種類の資源か」までとする。path／symbolは面を分けられるが、共有state／
  外部effectは分けても同じ資源に触り続ける。**実際の難しさは変換を試して五条件で測る**——
  試すかどうかは費用のかかる判断なので装置が決めない。
- **affected test driftの比較単位をTODOにした。** 束縛ごとに宣言全体とexact比較していたので、
  **affectedの異なる2 pathを所有するTODOは原理的に成立しなかった**——実行時に所有が広がった
  宣言を受け取れない。全affected束縛の観測の**和**と比較する。1面しか持たないTODOでは
  結果が変わらず、緩みも入らない（余分な宣言も足りない宣言もdriftのまま）。
- **単独の予測超過ではrunを止めなくなった。** 誰の領分とも重なっていない宣言外の書き込みは
  競合ではなく、予測が実態より狭かったという情報である。記録は残る。実際にぶつかった
  （他の走行中TODOの宣言scopeへ書いた）時だけholdへ運ぶ。

  `conflict`操作も1者しか名指していないfindingを`FINDING_NOT_A_CONFLICT`で拒否する。
  **hostが投げれば処置できないfreezeを作れた**——処置は2つとも2者を要求するので、
  legalなrecompileが作れないまま止まる。区別しているのは書き込みの善し悪しではなく
  当事者の数である（[ADR 0144](docs/adr/0144-prediction-excess-is-not-a-conflict.md)。
  ADR 0044の「offender＋affected closure hold」を覆す）。
- **請求項7が実runで通った。** 早期警報→probe→finding→conflict→freeze→静止証明→hold→
  後継epochへのrebind→再開まで、走行中のworkerに対して1本で繋がった
  （[ADR 0143](docs/adr/0143-io-sentinel-is-an-early-warning-not-a-finding.md)）。
- **path競合の直列化資源を、係争pathから導出するようにした。** `routeConflictTreatment`は
  path競合を直列化レーンへ振るのに、handlerがfindingの`resource_id`との一致を要求し、
  path findingのそれは必ずnullだった——実行時に観測されるpath競合は再計画できなかった。

## 0.32.0 — 2026-07-28

- **早期警報からholdまでが実runで通った。** 書き込み観測→probe→finding→conflict→freeze→
  静止証明→holdが、走行中のworkerに対して1本で繋がった
  （[ADR 0143](docs/adr/0143-io-sentinel-is-an-early-warning-not-a-finding.md)・
  [実測](docs/evidence/2026-07-28-io-sentinel-live-run.md)）。

  | 段 | dispatchからの経過 |
  |---|---|
  | 実在警報 | 137 ms |
  | intake freeze | 662 ms |
  | hold | 663 ms |
  | （従来）worker完了まで | 8,000 ms |

  従来値は**workerの実行時間そのもの**であり、装置が決められない値だった。長い作業ほど差が開く。
- **workerを別processへ出した**（`adapter_dispatch_response.v2`）。holdの静止証明は「名指しされた
  processが実際に停止していること」を要求するが、executorがcontroller自身のprocessだと、止めれば
  応答できず止めなければ証明できない——構成として証明不能だった。`detached`で独立process groupへ
  置き、barrierでSIGSTOPして止まった木を読む。**装置はprocessを止めない**——止めるのはexecutorの
  責務で、Latticeが行うのは検証だけである。
- **escalationをepoch駆動の安全点で捌くようにした。** 駆動側はrun eventsをメモリに抱えたまま
  awaitをまたぐので、横から追記すると次の全体置換で消える。lockを取れるようにするだけでは、
  静かに記録を失う方向へ壊れる。
- この配線で、当該経路のholdが一度も実行されていなかったために露出していなかった不整合を5件
  直した（artifact digestの取り違え、barrierが完走を待っていた、`process_children`欠落、
  attestationの形違い2件）。

## 0.31.0 — 2026-07-28

- **実行時競合の早期警報が、実runで初めて発火した**
  （[ADR 0143](docs/adr/0143-io-sentinel-is-an-early-warning-not-a-finding.md)・
  [受入証拠](docs/evidence/2026-07-28-io-sentinel-live-run.md)）。
  実daemon・実worktree・実gitで、宣言scope外への書き込みを**走行中に**観測し、probeが実在と
  裁定するところまで通る。一時fileには`transient`と裁定し、書いて消したもので全workerを止めない。
- **probeは実装以来一度も動いていなかった。** `captureWorktreeDiff`をimportせずに呼んでおり、
  観測失敗を丸めるための`.catch(() => null)`が`ReferenceError`ごと握り潰していた。返る値は常に
  「観測できなかった」という**正常系の値**で、syntax checkもlintも1080件のtestも緑だった。
  握り潰す範囲が広すぎると、壊れていることが正常系と区別できなくなる。
- **workerをTODOごとの実worktreeへ分離し、非同期に走らせるようにした。** 以前は全TODOのbindingが
  同じrepo rootを指し、dispatchの中で作業が終わっていた。前者では書き込みの帰属をrootから
  決められず、後者では走行中のTODOが1つも存在しないので、実行時の観測が原理的に成立しなかった。
  結果として、runはユーザーのtreeを直接書き換えなくなった。
- **probeのcheckpointをreceipt裁定のbinding基準から外した。** probeはexecutorの申告境界ではないので、
  混ぜると走行中に書き続けた正当なreceiptが`checkpoint_mismatch`で落ちる。
- **まだ通っていないこと:** 警報からholdまでは実runで通っていない。`run activate`がepoch全体を
  lifecycle lockを握ったまま同期駆動するため、escalationがlockを取れる頃にはworkerが完了している。
  検出遅延の実測も未了である。切り離しは次の工程が持つ。

## 0.30.1 — 2026-07-28

- **npmのauthorを設定した。** 未設定だったので、公開面に作者が出ていなかった。
  name側に丸括弧を使わない——npmのlegacy author parserが丸括弧をURL記法として
  再解釈し、明示したURLを潰す（aiterm-mcpがv0.20.1で被弾した既知の罠）。
- 0.29.0以前のMIT表示へ、deprecateで訂正を載せた。公開済みversionのmetadataは
  書き換えられないので、非破壊で訂正を届けられる唯一の手段である。

## 0.30.0 — 2026-07-28

- **npmのlicense表記を訂正した。** 0.29.0までの公開版はpackage.jsonが`MIT`のままで、registryは
  この製品をMITとして配っていた。本体のlicenseは`PolyForm-Noncommercial-1.0.0`（非商用は無償、
  商用は別途許諾）である。**既にMIT版を取得した利用者は、そのコピーについてMITの許諾を持ち続ける**
  ——後からの公開で取り消せる性質のものではない。止められるのは以降の取得だけである。
  同梱する`sensor/`はupstream由来のMITのままで、これは変更しない（第三者コードは再ライセンス
  できず、帰属表示の保持義務がある）。
- **workerをTODOごとの実worktreeへ分離した。** 管理daemonのdispatchは全TODOのbindingへ同じ
  repo rootを入れており、書き込みの帰属をrootから決められなかった。supervisorがdispatchの前に
  worktreeを切って監視を張る。結果として、runはユーザーのtreeを直接書き換えなくなった。
- **実行時競合の早期警報を、警報からholdまで繋いだ**（I/O sentinel）。書き込み観測→probeで
  実在確認→既存の`finding_record`→`conflict`→`hold`をdaemon自身が発行する。新しい停止経路は
  作らないので、findingの再導出もepoch束縛も既存handlerがそのまま行う。
- **帰属が立たない構成では警報を出さない。** rootを共有して走っているTODOは監視しない——
  1件の書き込みが両方のwatcherへ配られ、無実のTODOへ「他人のscopeへ書いた」と主張してしまう。
- **probeのcheckpointをreceipt裁定のbinding基準から外した。** probeはexecutorの申告境界では
  ないので、混ぜると走行中に書き続けた正当なreceiptが`checkpoint_mismatch`で落ちる。

## 0.29.0 — 2026-07-27

- **宣言道具が創作境界に対応した**（`lattice.todo_witness_draft.v2`）。ADR 0136の`creates: true`は
  `run_request`と`witness_set`にあったが、**下書き契約に無かった**ため、新規fileを作るToDoの宣言を
  `witness scaffold`で作れなかった。新module・新doc・新testの追加は実開発ToDoのかなりの割合を
  占めるので、道具が使える範囲が実際の作業から外れていた。`owns`の1件を
  `{ "path": "...", "creates": true }`と書けるようにした。
- **自動導出にはしない。** 観測から機械的に創作境界と読むと、pathのtypoが「必ず止まるエラー」から
  「黙って通る創作境界」へ変わる。宣言する欄を足し、道具は**宣言が実態と合っているか**を確かめる
  側を持つ——fresh absentであること、blast radiusが空であること、front endが要求する形
  （`changedFiles`が対象1件）であること。
- **観測の三値を保つようにした。** 不存在は「観測できていない」ではなく「不在と観測できた」で
  あり、fsのlstat結果である。混ぜると創作境界を宣言したToDoが未観測側へ落ちる。
- 不在なのに創作を宣言していないpathへ、`path_absent_declare_creates`で**次の一手を返す**。
  以前は`affected_tests_unobserved`——観測できていないと言っていたが、実際には観測できていた。

## 0.28.0 — 2026-07-27

**Latticeが自分の閉じ作業をLatticeで組んだ版。** 実際に使ったことで、使わなければ出なかった
欠陥が7件出た。うち3件は、それが直るまで**変換が一度も受理されない**ものだった。

- **symbol範囲の取得が既定limitで打ち切られていた。** witness evidenceの共通経路がsensor CLIの
  既定`--limit 10`で名前を引くため、同名symbolが多いprojectでは対象fileの定義が窓の外へ落ちる。
  実測で`GIT_SHA1`は17 fileにあり、**実在するsymbolを「範囲なし」と誤報して正当な変換を棄却して
  いた**。専用経路で明示limitを渡し、打ち切りは`symbol_lookup_truncated`として区別する。
- **隔離worktreeにbuild成果物（`sensor/dist`）が無く**、同梱sensorを起動するfocused testが全部
  ENOENTで落ちていた。`focused_tests_passed`が原理的に満たせない状態だった。存在する時だけmountする。
- **残余面が移動した公開symbolを再exportしていなかった。** 原pathをimportしている全fileが壊れ、
  外部挙動同等性が原理的に満たせなかった。移動先を指すexport文を残余面へ足す。
- **案内の不具合も直した。** verifierの失敗がどのtestのなぜか返らない、入力契約違反が期待する形を
  言わない（`schema_invalid`だけ）、cleanliness拒否が汚染pathを言わない——いずれも「動かない理由を
  追う手段が無い」不具合である。
- **未決25件をすべて裁定した**（ADR 0142）。既に裁定済みなのに印が無いもの7件、いま裁定できるのに
  保留していたもの6件、実データ待ち7件。`npm run check:open-questions`が、発火条件も移譲先も
  裁定先も持たない未決を落とす。
- **seam refの寿命と変換の連鎖**を決めた。refは自動では消さない（受理された変換の実体を辿れる唯一の
  資源である）。同じcandidateへの2回目は、前の変換を含むbaseの上でのみ確定できる。
- **未配線moduleを研究成果物として裁定した。** `npm run check:reachability`が入口から辿れる集合を
  機械的に出し、辿れないものは理由つき宣言だけ通す。製品79 module・研究33 module。
  `boundary-compiler.mjs`など、名前は中核に見えるが製品経路から一度も呼ばれていない5本が出た。

## 0.27.0 — 2026-07-27

- **実行時変換レーンに本番の入口を作った**（`lattice run seam resolve --run <ref> --finding <digest>
  --input <request.json>`）。変換の中身は動くのに、実運転からそこへ行く道が無かった——実運転側が使う
  `routeConflictTreatment`は事前宣言済みtreatmentがpathを覆う時しか`seam_transform`を返さないので、
  **予期しなかった競合は変換にかからず直列へ退化していた**。壊れて止まらず緑のまま進むので、
  欠落が表に出なかった。
- 入力へ書くのは、係争fileの中で各TODOが触るsymbol、新しい面の名前、task migrationのdigestだけ。
  どれもAIが既に持っている情報であり、Latticeは推定しない。実CLI・実sensor・実repositoryで、
  事前宣言のない競合が変換され、返った`successor_base_sha`へworktreeを張ると宣言した面が実在し、
  canonical branchとHEADは動いていないことまで通した。
- **`mode: 'seam_split'`の再計画で、後継baseが本当に変換を含むかを検証する。** これまでは変換を
  含まないbaseを指していても通った。baseが前進し旧baseの子孫であること、splitが消えると述べた
  競合辺が後継planに実際に無いこと、新たに所有すると述べた資源がcreationとして宣言されていない
  ことを見て、満たさなければ`SEAM_SPLIT_UNPROVEN`で止める。
- **CLI表面の機能確認gateを足した**（`npm run check:cli-surface`）。出荷54コマンドについて、
  `--help`が本文を返すかと、CLI入口を通るtestが実際にそのコマンドを走らせているかを見る。初回は
  **未収載10件・未確認5件**。`run activate`／`conflict`／`hold`／`recompile`／`reprocess`／
  `finding record`／`seam resolve`、`todo migrate`、`status`、`session-context`は存在するのに
  使い方を知る手段が無かった。`runtime-errors resolve`／`reopen`／`compact`、`todo bindings`、
  `bridge register`は一度もCLIから走らせていなかった。すべて埋めて54/54 green。
- **sourceの生NULバイトを拒む。** `seam-apply.mjs`と`seam-commit.mjs`が区切り文字として生の
  NULバイトを含み、`git diff`が`Binary files differ`、`grep`がfileを黙ってskipする状態でcommitされて
  いた（実際に到達可能性の監査が誤った結論を出した）。escapeへ直し、`check-syntax`でgateする。
- `recompileNextEpochPlan`の`successorBaseSha`を除去した。管理runtimeでは後継planを実repositoryから
  compileし`repo HEAD`との一致を要求するので、baseを決めるのは後継requestであり、この引数は
  呼び出し元もtestもゼロの死んだ引数だった。

## 0.26.0 — 2026-07-27

- **実行時変換の再開先を実在させた**（ADR 0141）。実行時のseam_transformレーンは、競合を観測し
  隔離worktreeで変換し五条件を通して`runtime_seam_split`を組むところまで動いていたが、その成果を
  **どこにも着地させず**、後継planの`base_sha`も前進させていなかった。splitが「このTODOは
  `src/page-left.mjs`を所有する」と宣言するのに、再開したworkerのworktreeにそのfileが無かった。
- `commitSeamTransform`が、使い捨てworktreeをbaseへ張り、変換後のfileをdetached HEADでcommitし、
  `refs/lattice/seam/<id>`へ繋ぐ。**canonical branchは動かない。** refはGC対策であって、
  branch名前空間へは出さない。変換で1 byteも変わらなければ確定しない。
- `recompileNextEpochPlan`が任意の`successorBaseSha`を受け、後継planのbaseだけを前進させる。
  carry-over側のrebind packetは触らない——content digest不変が要件であり、継続している作業は
  自分のworktreeで走り続けているため。
- **確定できないなら採用しない。** 確定手段が無ければ`committer_absent`、確定に失敗すれば
  `transform_not_committed`で意図的直列へ送る。「変換した」と言いながら再開できない状態を作らない。
- **syntax gateの穴を塞いだ。** `npm run check`は`package.json`へfile名を手で並べる形で、実測で
  src配下108本のうち**53本が未収載**だった。`scripts/check-syntax.mjs`でdirectoryを走査する形へ
  変え、62本 → 119本。fileを足せばgateが自動で広がる。

## 0.25.0 — 2026-07-27

- **宣言を書く道具を足した**（`lattice todo independence witness scaffold --plan <key> --input <draft>`）。
  下書き（`lattice.todo_witness_draft.v1`）に書くのは**何を所有し係争資源の中で何を触るか**だけで、
  道具が供給するのは**AIには作れないもの**——`affected_tests`のfresh観測、`sensor_query_set`と
  `sensor_provenance`の配線、canonical bytesと自己digest——に限る。**推定はしない。**
- この3つは実際の摩擦である。手書きだと`affected_tests`は観測とbinding単位でexact比較されて外れ、
  非canonicalなbytesは独立性判定を通ってseam提案でだけ落ち、観測を取るために使い捨てscriptを書く
  ことになる。実際、このrepoの手書き宣言を道具で再生成したら、**同日追加した2件のtestが
  `affected_tests`から抜け落ちていた**——手書きは既に陳腐化していた。
- 観測できていないpathを空配列へ丸めない。複数pathを所有する宣言は、`affected_tests`が
  binding単位でexact比較される以上いまの契約で表現できないので**書けたことにしない**。
  明示unknownは書き手の欄なので道具が発明も削除もしない。

## 0.24.0 — 2026-07-27

- **再計画で解けていない競合を、非収束としてfail closedにするようにした。** 過去epochのconflictを
  再seedしないguardは在ったが、**新しく観測された同じ競合は毎epoch seedされる**ため、原因が続く限り
  「hold→再計画→再開→また同じ競合」が繰り返せた。epoch上限も無かった。誤帰属でも、scope違反を
  繰り返すworkerでも、変換で解けない競合でも同じことが起きる。
- 性質は**安全性ではなく進行性**である。誤って並列化することはなく常に止める側へ倒れるが、
  進まないまま同じ処置を試み続け、外からは「働いているが進んでいない」状態に見えた。
  請求項10は対象作業群だけを停止して再計画すると述べるが、その再計画が収束する保証は述べていない。
- 判定の鍵は種別・資源・関与task対で、`plan_epoch`で数えるので**同一epoch内の複数回観測は
  繰り返しと数えない**——再計画を1回挟んだ上で再び現れたことだけを繰り返しとする。既定の閾値は3。
- **直列化で誤魔化さない。** 誤帰属が原因なら直列化しても解けず、解けないことを解けたように
  見せることになる。解けていないことをtypedに述べて止める。

## 0.23.0 — 2026-07-27

- **worktree外への書き込みを、検査した範囲として記録するようにした**
  （[ADR 0140](docs/adr/0140-canonical-write-observation-is-recorded-not-assumed.md)）。
  実行時の観測はworktree内しか見ておらず、**実hostのprocessを駆動するmanaged supervisorだけは
  本repositoryの不変検査も無かった**。findingが空であることが「範囲外への書き込みが無かった」と
  読めてしまう状態だった。
- observation bindingが`canonical_root`とその指紋を**対で**渡した場合、観測時に取り直して
  一致しなければfail closedにする。対を要求するのは、片方だけを受けると照合せずに「検査した」と
  読める記録が作れるからである。渡されていなければ記録は`null`＝**未検査**であり、無変更の主張では
  ない。判定していないものを競合が無いと読ませない規律（ADR 0127）を、観測の空白へも適用した。
- 指紋はHEAD・作業ツリー状態（untracked／ignoredを含む）・全refを畳む。gitignore対象を見落とすと
  ignore経由で外から触れてしまう。

worktree外の一般的な書き込み（`/tmp`、home、ネットワーク）は引き続き観測できない。これは速度の
問題ではなく、checkpoint間隔を詰めても永久に見えない。塞ぐならI/O検知かprocess sandboxであり、
実dispatchの所有者はhostなので後者はhostの持ち物である。

## 0.22.0 — 2026-07-27

**実行時に観測した競合を、その場の変換で解消できるようになった。** これまでは事前宣言された
処置が競合pathを覆う場合だけ`seam_transform`レーンへ送り、無ければすべて意図的直列へ倒していた。

- 実行時競合のfindingから変換候補を導出し、隔離worktreeで五条件を通し、再計画が読む
  `lattice.runtime_seam_split.v1`を組む経路を足した。実git repository・実sensorで、
  workerが自分のscope外かつ他者のscope内へ書いた事実をdiff観測から検出し、変換して
  splitを組むところまでを1本で通している（[実行記録](docs/evidence/2026-07-27-xf-003-runtime-transform-loop.md)）。
- 静的側と実行時側で変換の芯を共有し、入力の口だけを分けた。実行時は提案artifactが無いので
  **観測したfindingそのものを出所として縛る**。所有面の名前は与えられなければ候補を作らない——
  製品が名前を発明しない線は実行時でも同じである。
- **実行時だからといって条件を緩めない。** 五条件のうち1つでも欠けたら意図的直列へ送り、欠けた
  条件を残す。緩めると外部挙動を変えうる変更が便益の証明なしに実行中のrunへ入る。
- **自分の隔離worktree内のcommitを許した**（[ADR 0139](docs/adr/0139-worktree-local-commit-is-permitted.md)）。
  commitを一律禁止していたため進行中の成果が未commitのままworktreeにしか存在せず、
  再計画がその変更を含まないsourceに対して行われていた。observerはHEADが`base`の子孫であることを
  確かめ、`base..HEAD`の範囲も観測へ入れる——**commit済みの変更は`git status`へ出ないので、
  範囲を加えないとcommitした瞬間に変更が観測から消える**。checkpoint diffへ`head_sha`を足し、
  生み出した木そのものを記録へ縛れるようにした。
- 隔離の保証は緩めていない。禁じる対象が「HEADが動くこと」から「HEADが`base`の子孫から外れること」
  （reset・branch切替・rebase）へ変わっただけである。

## 0.21.2 — 2026-07-27

- 変換適用時の再indexが、配布物内の自分自身でなく対象project配下の`bin/lattice.mjs`を
  起動しようとしていた。**Lattice自身のrepositoryでしか動かない**欠陥で、消費側projectでは
  `sensor_fresh`が必ず落ちる。実機smokeで見つけた。

## 0.21.1 — 2026-07-27

- 隔離runnerで、mountのために作った親ディレクトリがgit statusへ1エントリで報告されると
  変更として弾かれる欠陥を直した。親ごと除外すると中身に現れた別の変更まで隠れるので、
  展開して子を同じ規律で見る。`.lattice/`全体をgitignoreしているprojectで踏む。

## 0.21.0 — 2026-07-27

**Latticeが初めて、競合を提案でなく実際の変換で解消した。** これまでは「こう切れば競合が
消える」と提案するだけで、提案surfaceはディスク上に存在せず、artifact自身が
`hypothetical_new_surfaces`とラベルしていた。

- **記録済みseam提案を隔離worktreeで適用し、五条件で採否を決める入口**を足した
  （`lattice todo seam-proposal apply --plan <key>`、[ADR 0137](docs/adr/0137-real-transform-acceptance-contract.md)・
  [ADR 0138](docs/adr/0138-transform-acceptance-five-conditions.md)）。五条件は外部挙動同等性・
  focused test通過・再index・重複解消（**対象競合の消滅とplan全体の競合対が増えないこと**）・
  **実行段階数または最長経路の改善**。1つでも欠けたら棄却であり、欠けた条件を名指しする。
- **採用された変換を本ツリーへ着地させる入口**を足した（`seam-proposal land --plan <key> --names <file>`）。
  着地は記録された採用結果を信用せず、五条件をもう一度全部回してから書き込む。
  surface名は呼び出し側が与える——**名前を付けるのは判断なので製品が発明しない**。
- 適用可能な候補は**所有・共有・残余の三面**をすべて挙げる。宣言symbolを移すだけでは、
  誰も宣言していない依存先が宙に浮き、原fileと新fileが循環importになり、原pathに何が残るかが
  決まらない。依存は「所有→共有」「残余→所有」の一方向に固定し、共有面から所有面へ辺が入る
  候補は棄却する。
- 依存の推移閉包で、**calleeを照会していないsymbolを「calleeが無い」と同一視しない**ようにした。
  同一視すると閉包が黙って浅くなり、移動先で参照だけが宙に浮く——構文は通るので実行するまで
  壊れたと分からない。実データで踏んだ欠陥である。
- 隔離runnerが**mountを所有する**ようにした。verifierへ依存を渡す手段が無く、呼び出し側が
  symlinkを張るとallowed path外の変更として弾かれていた。gitignore対象も含めてsnapshotを取る
  規律は緩めず、runnerが自分で張ったentryだけを外す。`src`／`test`へのmountは拒否する。
- 計画段階の限界と、解決不能問題へ突入しない規律を規約へ書いた。静的側で完全な分断は
  原理的に得られず、埋め合わせは実行段階の境界検知が持つ。**二段構えが設計であって、
  静的側の不備ではない。**

**実測**（[実行記録](https://github.com/kitepon/Lattice/blob/3cf648edf5ee13df9cd1d7a434ef0a00ac953bff/docs/evidence/2026-07-27-rt-005-closed-loop-accepted.md)・
[着地](https://github.com/kitepon/Lattice/blob/3cf648edf5ee13df9cd1d7a434ef0a00ac953bff/docs/evidence/2026-07-27-rt-006-landed.md)・[競合消滅](docs/evidence/2026-07-27-rt-007-version-barrier.md)）:
このrepoの実conflictで`src/todo-gantt-html.mjs`（626行）が四面へ分かれ、五条件をすべて満たして
着地した。再indexして再compileすると**競合は1件から0件へ**、提案対象そのものが消えた。

## 0.20.1 — 2026-07-27

- 0.20.0で基底run request契約を`lattice.run_request.v2`へ上げたが、その名前は
  [ADR 0064](docs/adr/0064-runtime-hold-public-bridge.md)のepoch後継request——
  `predecessor_request_digest`と`task_migration_digest`を持つ別shape——が既に使っていた。
  同じ名前が2つの意味を持ち、どちらのvalidatorへ聞くかで通る形が変わる状態だったので、
  基底契約を`lattice.run_request.v3`へ改番した。
- 併せて、後継requestの本体検査をv1固定から基底契約へ向け直した。v1固定のままだと、
  創作境界を持つ宣言が再計画を跨げない。

## 0.20.0 — 2026-07-27

- **新規fileだけを作るToDoが並列可否の判定対象になった**
  （`owns[].creates`、[ADR 0136](docs/adr/0136-declared-creation-boundary.md)）。
  まだ存在しないpathの`owns`は`path_state: absent`という決定的な観測——索引の推測ではなく
  fsのlstat結果——を持ちながら判定対象外へ落ちており、新module・新doc・新test追加という
  実開発ToDoのかなりの割合が並列可否を持てなかった。実測では、同じfileを書く2 ToDoと
  新規fileを作る1 ToDoのplanが`conflict_count: 1 / unknown_count: 0`でcompileし、
  実conflictを保ったまま新規fileのToDoが並列グループへ入る。
- 観測から自動導出はしない。**宣言があるpathだけ**を裏付けありとして扱う。機械的に読むと
  pathのtypoが「必ず止まるエラー」から「黙って通る創作境界」へ変わるためで、宣言していない
  absent pathは従来どおり止まる。宣言と観測がずれる側も全部fail closedにした——既に在るpathへの
  創作宣言は`creates_path_present`、fs観測が証拠に無ければ`creates_unverified`。
- `lattice.todo_witness_set` v3・`lattice.run_request` v3・`lattice.boundary_manifest` v3へ
  版を上げた。差分は`owns[].creates`だけで、旧版はすべて読み口として受理する。既存の宣言・
  request・run storeは書き換えを要求されない。
- `BOOTSTRAP_OWNERSHIP_SEAM`の案内が、空seam fileの先行commitより先に`creates`宣言を挙げる
  ようになった。機械が止めた瞬間に最小の解決法から知らせる。

## 0.19.0 — 2026-07-27

- **判定が途中で止まった記録を、無関係な工程の「検証済み並列」として読まなくなった**。
  compileが`BOUNDARY_UNKNOWN`で止まるとpairwise verdictが1つも作られず記録の`conflicts`が
  空になるが、投影はその空をそのまま「ぶつかる記録が無い＝独立」と読んでいた。実測では、
  同じfileを書く2 ToDoが正しく直列と出ていた状態へ**新規fileを作るToDoを1件足すだけで**、
  競合が消えて2 ToDoが検証済み並列として提示され、案内も`independence_verified`を返していた。
  **判定が失われるだけでなく反転する**——不在を証拠へ読み替える、最も危険な向きの誤りである。
  記録全体がverdictを持たない時は、covered readyを全件`plan_verdicts_absent`として未検査へ落とす。
- 案内へ`independence_verdicts_absent`を足した。「干渉しない」ではなく「まだ判定していない」を
  述べ、次の一歩に`resolve_unknowns_then_recompile`を返す。
- ADR 0132のOpen questions 2〜4を再裁定した（[ADR 0135](docs/adr/0135-readjudicating-seam-proposal-open-questions.md)）。
  複数候補のv2は保留を維持しつつ発火条件を明文化、`verification` digestは同型問題を所有する
  実変換campaignへ移し、新規fileだけを作るToDoは判定対象にすると決めた——ただし自動導出でなく
  宣言とする。観測から機械的に創作境界と読むと、pathのtypoが「必ず止まるエラー」から
  「黙って通る創作境界」へ変わるためである。

## 0.18.0 — 2026-07-27

- **同名symbolの曖昧さをreceiptへ残し、宣言した資源で絞れる**ようにした
  （`lattice.seam_proposal.v2`の`candidate_paths`、[ADR 0134](docs/adr/0134-ambiguous-symbol-receipt-narrowed-by-declared-resource.md)）。
  これまでreceiptは`resolved_path`を単数しか持てず、同じ名前が複数fileにあると解決結果は
  `unknown`へ潰れていた。潰れた先に候補が残らないので、宣言の`within`で絞れば一意に決まる
  場合でも絞る材料が記録に無かった。`ambiguous`のreceiptは候補を2つ以上持ち単数pathを持たない、
  という排他を契約が強制する——決まった事実と決まらなかった事実を同じ形にしない。
- graph操作（`callers`／`callees`／`impact`）の曖昧さは従来どおり`unknown`へ潰す。展開の起点が
  一意でなければ観測の意味が定まらないためで、操作ごとに問いが違うから扱いも違う。
- **正直な宣言のまま`seam_candidate`が出るようになった**（[実行記録](docs/evidence/2026-07-27-honest-declaration-first-candidate.md)）。
  0.16.0の初回実行は、機械が解決できない1 symbolを宣言から落とした探りの宣言でしか候補が
  出なかった。宣言を実態からずらして候補を作るのは「宣言の誠実さが判定の上限」という前提を
  壊す行為なので、そこは限界として記録してあった。今回それが解けている。
- 旧`lattice.seam_proposal.v1`の記録は移行しない。independence記録とsensorから再生成できる
  host localの記録であり、古い記録は`recompile_seam_proposal_or_remove_stale_record`で落ちる。

## 0.17.0 — 2026-07-27

- **`concern_anchors`を宣言手順の単一正本へ載せた**（`lattice todo --help`）。0.16.0で欄を足したのに、
  宣言できる欄を挙げる唯一の面へ足していなかった。誰が書く欄か・何を書くか・並列可否の判定には
  写らないことの3つを述べる。ADR 0130の履行漏れの修理である。
- **束縛できなかったseam提案が、種別と次の一歩を述べるようになった**。これまで投影の`guidance`は
  記録の鮮度しか述べず、`concern_anchor_unresolved`や`semantic_owner_binding_missing`が載っていても
  「記録は現在と一致している」で終わっていた——**一番必要な瞬間に機械が黙る**状態だった。
  重なった時は直す対象が一意に決まる方（壊れた宣言）を、決まらない方（宣言が無い）より先に述べる。
- 投影の契約が、案内codeを規則正本へ引き直して照合するようになった。shapeだけを見ていた頃は、
  載っているunknownと噛み合わない案内でも通っていた。

## 0.16.0 — 2026-07-27

- **係争資源の中で自分が触るsymbolをToDoごとに宣言できる**ようにした
  （`lattice.todo_witness_set.v2`の`concern_anchors`、[ADR 0133](docs/adr/0133-concern-anchor-binding.md)）。
  これまで係争中のfileしか宣言していないToDoは固有anchorを持たず、切断候補を束縛できなかった。
  宣言は並列可否の**判定へ写らない**——判定入力へ合成する時点で落とすので、宣言が誤っていても
  conflictを作ることも消すこともできず、効くのは切断候補の束縛だけである。`concern_anchors`を
  持たない`lattice.todo_witness_set.v1`の宣言はそのまま受理する。
- 宣言symbolをsensorのexact一致・資源内包含・task間排他で検証し、破れた宣言は候補にせず
  kindの異なるtyped unknownで返すようにした。解決失敗・資源外・重複を潰さず区別する。
- **pathのconflictでは宣言そのものを切断候補にする**ようにした（`declared_partition`）。pathの競合には
  分割するcall graphが無いが、宣言は所有者ごとのsymbol分割そのものを与える。componentの全taskが
  同じpath内でsymbolを名指しした時だけ候補にし、片側の宣言から他方の担当を補完しない。
- これにより、このrepoの実conflictで**初めて`seam_candidate`が出た**（残余conflict 0、
  [実行記録](docs/evidence/2026-07-27-concern-declaration-first-candidate.md)）。同名symbolが複数fileに
  ある場合は名前だけで解決できず`concern_anchor_unresolved`で止まる限界も併せて記録している。

## 0.15.0 — 2026-07-26

- **切断候補をread-onlyで提案する面**を追加した（`lattice todo seam-proposal compile` と
  `lattice todo seam-proposal`、[ADR 0132](docs/adr/0132-seam-proposal-read-only-surface.md)）。
  これまでconflictは「symbol／path起因なら切断しうる」と分類するだけで、**どこで切るかの情報を
  製品は持っていなかった**。conflict componentを単位に、変更前後のsurfaceとその所有者、提案後の
  残余conflict、sensor証拠、未知を1つのversioned artifactへ記録する。生成はclean worktreeと
  実sensorを要求し、読み出しはsensorを引かない。
- **conflictが争っている実体を記録へ残す**ようにした（`lattice.todo_independence.v3`）。v2の
  conflictは`{task_ids, resource_id, kind}`だけで、`resource_id`は`own-path-<hash>`の合成IDだった。
  **どのsymbol・どのpathが衝突したのか復元できず**、提案生成の入力が存在しなかった。targetは
  conflictへ直書きせず`conflict_resources`辞書へ一度だけ持たせる（conflict最大4,096件×target最大
  4,096 byteに対し保存上限は1 MiB）。
- 既知の旧契約で書かれた独立性記録を`superseded`として再compileへ案内し、**壊れた記録とは区別する**
  ようにした。旧記録が残ったままでも工程表表示とsession-context案内は落ちない。planの改訂と契約の
  陳腐化に別の次の一歩を返す。
- 工程表へseam提案を表示するようにした。実データではほとんどのcomponentが「情報が足りない」に
  なるため、**なぜ提案できないか**（typed unknownのkindと対象ToDo）まで読める見せ方にした。
  争っている資源はhash IDでなくexact targetで出る。
- ToDoへの割り当てをcaller／callee／impactのedgeから導出しない規律を固定した。witnessのtask固有
  anchorが束縛できない場合は`unknown_requires_evidence`を返す。1候補の失敗を`intentional_serial`へ
  昇格させない——探索の不完備は「切れない」ではない。
- 公開契約が独立性artifactを`v1`と記載していたdriftを実装（`v3`）へ揃えた。

## 0.14.0 — 2026-07-26

- **session開始時の現在地を1プロセス・1回のstore読みで返す**入口を追加した
  （`lattice session-context --json`、[ADR 0131](docs/adr/0131-session-context-single-store-read.md)）。
  `lattice status`と`lattice todo status`は同じ`readTodoStore`を別プロセスで二重に払っており、
  hostのSessionStartは両方を呼ぶ。storeが育ったprojectでは実行枠（実測6秒）を超え、
  **現在地の案内が毎回捨てられていた**。実測でdotagents（store 9.7MB／218ファイル）が
  6.5秒から3.2秒へ落ちる。`status`フィールドは`project_status.v1`、`todo`フィールドは
  `todo_status_result.v4`をそのまま埋めるので、hostは既存の検証器を再利用できる。
  既存2面は不変で、これはその合成である。dashboard活動を登録しない読み取り専用面とした。
- **着手候補が無いときに「検証済み」と読める出力**を直した。ready集合が空だと未検査taskの一覧も
  空になり、「未検査が1件も無い」が空虚に真となって、記録が古くても検証済みと答えていた
  （0.13.0のsmokeで露見）。述べる対象が無いことを独立の案内codeにした。
- 独立性投影の消費者へexact key検証を要求しないことを公開契約へ明記した。
  知っているkeyだけを読んでよく、Latticeは既存keyの意味を変えるときだけschema版を上げる。

## 0.13.0 — 2026-07-26

依存線の不在は「順序制約が申告されていない」ことしか意味せず、書き込み境界が干渉しないことは
意味しない。この2つを区別できず、工程表の横並びと`dispatch_frontier`が無申告をそのまま並列可と
提示していた。並列作業可能性を判定・記録・伝達する面を新設した。

**この版から0.12線のpatch運用を離れminorを使う。** `lattice.todo_mutation_result`をv1からv2へ
置換しており、6つのmutationコマンド全部のwireが変わる。v1を読む既存hostは更新が必要になる。
0.12線では公開result schemaの置換をpatchで出していたが（`todo_gantt_artifact` v1→v2、
`bridge_cli_result` v1→v2）、今回は新しい公開CLI面3つと合わせて変更量が大きく、
patchのまま出すと利用側が破壊的変更に気づけない。

- **並列可能性の判定と記録**を追加した（[ADR 0127](docs/adr/0127-todo-independence-projection.md)）。
  `lattice todo independence compile --plan <key> --input <witness_set>`が、ToDoごとの宣言境界
  （`lattice.todo_witness_set.v1`）と実sensor観測から並列可否を判定し、plan versionディレクトリへ
  `lattice.todo_independence.v2`として記録する。`lattice todo independence [--plan <key>] --json`は
  ready frontierを検証済み並列グループ・要直列の組・未検査へ分けて返し、**参照時にsensorを引かない**。
  判定は`(plan_version, topology_digest, base_sha)`へ束縛し、dirty worktreeでは記録しない。
  記録はwitness setから再生成できるhost localの投影として扱い、git追跡するのは入力の宣言だけとする。
- **conflictの切断可能性**を分類するようにした（[ADR 0128](docs/adr/0128-todo-independence-operational-wiring.md)）。
  symbol／path起因の衝突は`code_seam`（コードの分割で並列化しうる）、state／effect共有は`serial`
  （分割では切り離せない）。判定の元になるresource kindはcompile時にartifactへ焼き込む——
  宣言由来のstate resource idは任意文字列で、後から復元できないため。
- **着手時に助言を返す**ようにした。`lattice todo start`の結果が`lattice.todo_mutation_result.v2`となり、
  `advisory`で進行中ToDoとの競合・切断可能性・未検査の内訳を機械可読で返す。従来のgateは
  active taskが1件も無い初回にしか発火せず、**すでに誰かが走っている状態での着手**——最も競合
  しやすい場面——が素通りだった。助言であって拒否ではなく、ready frontier dispatch契約は変えない。
- **記録の鮮度をtask単位の事実として扱う**ようにした。従来は宣言境界と無関係なcommitでも全taskの
  記録が一斉に失効し、運用が進むほど「常に未検査」へ漸近していた。`base_sha..HEAD`のdiffと宣言境界を
  突き合わせ、交差したtaskだけを未検査へ落とす。diffを確定できない場合（rebase等）は全taskを落とす。
- **plan改訂後の宣言移行**に`lattice todo independence witness migrate --plan <key>`を追加した。
  revisionのtask migrationでtask_idを写す。写像だけを担い、宣言内容が改訂後も妥当かは主張しない。
- **工程表で独立性を示す**ようにした（[ADR 0129](docs/adr/0129-gantt-independence-presentation.md)）。
  カード内のバッジ（∥ 独立検証済／⛓ 要直列／? 未検査）と右ペインの内訳。記録があるplanでは
  「ready frontierは全件同時dispatchが既定」という無条件の断定をやめる。カード寸法と配線には
  触れないのでADR 0068の非交差gateへ影響しない。conflictを線で描くのは配線モデルに定義が無いため
  行わない。renderer版数を`v17`へ上げた。live配信の更新検知へ独立性を混ぜ、再compileが画面へ届くようにした。
- **読み方を製品自身が配る**ようにした（[ADR 0130](docs/adr/0130-lattice-describes-its-own-parallelism-surface.md)）。
  状況から`{code, message, next_action}`を引く案内の単一正本を持ち、advisory・投影・CLI helpが
  そこから引く。MCP server instructionsへ「依存線の不在は独立の証拠ではない／判定はCLI面で読める」
  節を足した。MCPへtoolは足していない——案内は構造を変えないが、toolは構造を変えるため。
- 吸収前CodeGraphの残骸（`.codegraph/`）を掃除した。索引は`.lattice/sensor/`へ移っている。

## 0.12.34 — 2026-07-26

- 0.12.31〜0.12.33で入れた配線変更を文書へ追従させた。依存線がカードとカードの間を通ること、真下へ
  繋ぐ線が一直線であること、依存を持たないToDoのブロックが接続済みToDoの上に来ることを、
  [ADR 0068](docs/adr/0068-gantt-routes-run-between-the-columns.md)として確定し、公開契約と表示仕様へ反映した。
  ADR 0066 Decision 7（edgeを持つToDoを段の先頭行に残す）は、それ自体が誤読事故の機構だったため置き換えた。
- dashboard daemonの入れ替えを公開契約へ書いた。publishとinstallを終えた版が、古いdaemonの生存を理由に
  配信面へ届かないままになることを許さない。待ち時間を固定秒数で打ち切らないことと、その帰結
  （登録project数に比例して`lattice status`の応答が伸びる）をREADMEへ明記した。
- 実daemonを起動するtestの後片付け規律を`AGENTS.md`へ規約化し、取り残しを掃除する
  `scripts/reap-orphan-test-daemons.mjs`をREADMEの開発節から辿れるようにした。

## 0.12.33 — 2026-07-26

- 依存の線がカードの下を通って隠れ、別の依存として読める欠陥を修理した（2026-07-25の実被害
  `fm-0640`の真因）。依存を持たない独立ToDoは同じ段の接続済みカードの**下**の行へ折り返していたが、
  接続済みカードの取り付け線は段全体の下にある帯まで垂直に降りるため、同じ列に落ちた独立カードを
  貫いていた。隠れた線の残り半分が「その独立ToDoから出た矢印」に見え、存在しない工程順を伝えていた。
- 独立ToDoのブロックを接続済み行の**上**へ移した。独立ToDoは辺を持たない以上、入辺も持たないので
  必ず最初の段に入る。最初の段へは何も到着しないため、上に置けば貫く線が構造的に存在しなくなる。
  実測で貫通はdotagentsの実store（218辺）663→0、bingo（139辺）2→0。
- 全経路×全カードの矩形非交差testから既知欠陥の除外を外し、例外なしで固定した。

## 0.12.32 — 2026-07-26

- publish済みの新しいcodeへdashboard daemonを入れ替えられず、公開面が古いまま取り残される欠陥を修理した。
  daemonはdescriptorを書く前に登録済み全projectのstoreを読むため、起動時間はproject数とstore規模に
  比例する（実測: 8 projectで約51秒）。入れ替え側の待ち時間は4秒固定だったので、実機では必ず競り負け、
  `DASHBOARD_DAEMON_UNAVAILABLE`で失敗して古いdaemonが残り続けていた。install済みのcodeと配信中の
  codeが恒久的に食い違う。
- 待ち方を、固定秒数の見積りから「spawnした子が生きている間は待ち、死んだら即座に諦める」へ変えた。
  `startupTimeoutMs`は無反応な子に対するbackstopという位置付けに変え、既定を120秒へ広げた。
  死んだreplacementを猶予いっぱい待たないことと、遅い子を待ち切ることを回帰testで固定した。

## 0.12.31 — 2026-07-26

- 工程図で段を跳ぶ依存線が、図全体の右端の外にある回廊まで走ってから縦移動して戻る配線をやめた。
  隣り合うカード同士の1 hopが図の全幅を往復する線として描かれ、どの線がどこへ繋がるか追えなかった。
  カードは全段で同じ列グリッドに載るため列と列の間はどの段でもカードが無い。段跳びの縦移動を、
  両端のカードの間にある列境界のうち最も空いているものへ通す。ギャップ幅は通行量に応じて広げ、
  通行の無い境界は従来の24pxのままにする。右側回廊は撤去した。
  bingo実store（scope all・139辺）で総配線長 981,896→303,596、幅 7044→5988、
  カード右端より外へ出る線分 222→0。
- 真下の工程へ繋ぐ線が一直線にならず、12pxずれた2本の縦線と短い横棒に見えていた欠陥を修理した。
  同じ列の隣接段を繋ぐ辺は出発と到着が同じ取り付け位置集合を奪い合っていた。両端の縦線は帯の中で
  1点で接するだけなので、この形の辺には枠を1つだけ確保して双方が参照する。
- 全経路×全カードの矩形非交差を回帰testで固定した。併せて、線がカードに隠れる既知欠陥
  （`docs/ui-review-backlog.md`）の原因記録を実測で訂正した。真因は段跳び経路ではなく、
  カード下端から帯へ降りるport stubがwave 0の独立ToDoを貫くことだった。こちらは未消化。

## 0.12.30 — 2026-07-26

- 配布文書`docs/bridge-setup.md`へ、LANへbindせずloopbackだけをssh逆トンネルで公開する構成を追記した。
  reverse proxy hostへsshで到達できる場合、bridge hostのaddressはreverse proxyのどこにも現れなくなるため、
  lease変更への追従も自己登録も不要になる。sshdの`GatewayPorts`、Docker container から見たloopbackの
  別物性、host firewallのINPUT DROPという実測3条件を併記した。
- 設定例から実配備のLAN addressと公開hostnameを外し、例示値へ揃えた。

## 0.12.29 — 2026-07-26

- 稼働中のbridgeが、DHCPのlease変更で待受アドレスを失っても気付かない欠陥を修理した。
  待受アドレスの解決はbridge起動時にしか走らず、reconcileは設定のfingerprintだけを見ていたため、
  設定が変わらないまま生きたsocketが死んだアドレスへ取り残され、公開siteが502を返し続けていた。
  プロセスは健康なのでprocess supervisorは再起動せず、新しいbindingが生まれないので
  reverse proxyへの自己登録も走らなかった。
- reconcileの各passで実効アドレスを解決し直し、活きたbindingがその位置から外れた時だけ
  張り直すようにした。静穏時は同値になるため、bindingの作り直しも再登録も起きない。
- listen IPがDHCPで動く場合の再bind規則とregistrar配線を`docs/bridge-setup.md`へ記載した。

## 0.12.28 — 2026-07-26

- manifest v2 storeへsuccessor revisionを適用した時、memberの
  `active_revision_digest`がpredecessorを指したまま残り、直後のreadが
  `manifest_revision_binding_mismatch`で停止する欠陥を修理した。
- manifest v2への通常revision適用後に新revision digestへ追従することを回帰testで固定した。

## 0.12.27 — 2026-07-25

- manifest v2へhistorical importで新規planを追加する際、memberの`active_revision_digest`を
  plan digestへ結合するようにした。従来はdescriptorから必須fieldが欠落し、
  `lattice todo migrate`が`import activation manifest invalid`で停止していた。
- manifest v2 storeへの追加と再読込を回帰testで固定した。

## 0.12.20 — 2026-07-25

- 右ペイン「全工程」のplan並びを、動いているplanが上、完走したplanが下になるようにした。従来はstoreのmember順で並べていたため両者が混ざり、実storeでは9plan中ただ1つの稼働中planが4番目に埋もれていた。動いているplanは最終活動の新しい順、完走planは古い順で並べ、plan内のToDo順は登録順のまま保つ。
- gantt renderer versionを`v16`にした。

## 0.12.19 — 2026-07-25

- 右ペインtoolbarのラベルを「元Markdown全文」から「全工程一覧」へ直した。2026-07-19のUI意味訂正で中身はstore由来の全工程一覧と裁定されているのに、ラベルだけが旧意味を指し、元Markdown本文の再表示を期待させていた。
- 未使用のMarkdown描画を削除した。renderer v7で右ペインからnarrative documentが外れた際に描画処理だけが残り、以後どこからも読まれないまま、dashboardがstore変更のたびに実行して捨てていた。narrative自体はanchor検証に必要なので読み込みと集約prose上限は維持する。
- 到達不能になったsection単位の上限変換経路も削除した。集約上限`TODO_GANTT_PROSE_MAX_BYTES`は従来どおりfail closedで効く。
- gantt renderer versionを`v15`にした。

## 0.12.18 — 2026-07-25

- 工程図の表示規約を[ADR 0066](docs/adr/0066-gantt-live-scope-drops-finished-work.md)として正典化した。ADR 0053の折畳み前提を採らず、既定表示は完走した工程を図から除き代わりの箱も置かない、という現行実装の決定を根拠つきで記録する。
- 公開契約・README・design仕様・CLI helpを現行の表示規約へ揃えた。CLI helpの「完走した枝を畳む」はまとめnodeを置いていた時代の文言だったので「図から除く（一覧には残る）」へ直した。
- design仕様の右ペイン節を実装どおり（概要・選択工程・全工程の3面）に書き直し、toolbarの「元Markdown全文」boxが全工程一覧を開くというラベルと実体の不一致、および出力へ載らないMarkdown描画を未裁定として明示した。

## 0.12.17 — 2026-07-25

- 段間隔を段ごとの実需で決めるようにした。従来は図全体で最も混雑した配線帯の幅を全段へ一律適用しており、実storeでは第0段の下を通る52本のedgeが要求する636pxが、edge 1本しか通らない47段にもそのまま適用されて、段間隔704pxのうち箱は68px＝縦の90%が空白だった。
- 依存を持たないToDoを段の中で折り返して格子に並べるようにした。前提を持たないToDoは全て第0段へ入るため、依存宣言の少ないstoreでは数百件が横一列に並んでいた（実storeでは781件中567件が依存edgeを1本も持たない）。edgeを持つnodeは経路計算の前提を保つため段の先頭行に残す。
- 実測（dotagents全工程）: 幅 182656 → 14784px、高さ 36004 → 8028px。面積で1/55。
- gantt renderer versionを`v14`にした。

## 0.12.16 — 2026-07-25

- 図から外した工程の件数バッジを、そのまま展開の入口にした。押すと全工程を描いた図へ切り替わり、もう一度押すと戻る。展開図は同じページへ同梱する（生成物はfile://でも開くため、問い合わせ先のあるlive dashboardを前提にできない）。実storeで+1.2MB、render +40ms。外した工程が無い場合は同梱もbuttonも出さない。
- gantt renderer versionを`v13`にした。

## 0.12.15 — 2026-07-25

- 概要パネルの決着済みPhase（accepted・rejected）を閉じたdetailsへまとめ、進行中のPhaseだけを展開するようにした。従来は状態に関係なく全件を展開しており、実storeでは10件すべてが受理済み、つまり進行中が1つも無いのに縦を占領していた。
- gantt renderer versionを`v12`にした。

## 0.12.14 — 2026-07-25

- 完走した工程を図から外し、代わりのまとめnodeも置かないようにした。畳み込みnodeは1個につき1列を占めるため、完走したplanが9つあれば9列が履歴のためだけに残り、図が生きた工程の何倍もの幅に伸びていた。nodeを除くだけでは閉路が生まれないので、縮約に必要だった粒度探索・閉路検査・合成node生成をすべて削除した。
- 上部のlane見出し帯を、図が描いているlaneだけに絞った。全plan全laneのchipを並べていたため、実storeでは82個のchipがSVGを11764pxへ広げ、graph本体1644pxの7倍を空列で占めていた。chipの件数は従来どおり外す前の全ToDoを数える（描画node 606→14、lane chip 82→8、SVG幅 11764→1684px）。
- 外した工程の情報は凡例・右ペイン「全工程」・各工程の詳細が持つ。詳細の前提・後続は外す前の依存から表示する。
- gantt renderer versionを`v11`にした。

## 0.12.13 — 2026-07-25

- 完走した枝の畳み込み粒度をplan単位へ粗くした。連結成分で束ねる従来の粒度は、完了ToDoが互いに依存を宣言していないstoreでは1件1nodeへ空振りし、実storeでは767件が592個の畳み込みnodeになって箱の数がほぼ減らなかった。粗い順にplan、plan+kept段数、plan+waveを試し、縮約が非閉路になる最初の粒度を採る（767件 → 9node、描画node 606 → 23）。
- 畳み込みnodeをクリックで開けるようにした。従来は合成nodeに詳細パネルが無く、図のnodeも一覧の畳み込み済み工程も選択が無反応で、生成済みの詳細パネルへ到達する経路が存在しなかった。畳み込みnodeは構成工程を並べ、各工程からは代表している畳み込みnodeへ戻れる。
- 畳まれた工程の前提・後続を縮約前の依存から表示するようにした。従来はunit内部edgeが捨てられた後のグラフを読んでいたため、依存があるのに「登録済みの前提工程はありません」と表示していた。
- 古い版を配信し続けるdashboard daemonを自動で置換するようにした。daemonは起動時に読み込んだコードを配信し続けるため、新版をinstallしても公開面が古いままになる（実際に公開工程表が9時間前のrendererを返し続けた）。health payloadへ起動時の版数を載せ、`lattice status`が通るたびに版差を検知して入れ替える。
- gantt renderer versionを`v10`にした。

## 0.12.12 — 2026-07-25

- `bridge status`が到達性を報告するようにした。設定したlisten addressがホストに存在するか（`listen_state`）、実際に接続を受け付けるか（`reachable`）を別々に返す。従来は`enabled: true`とだけ答え、公開surfaceが落ちていても健全に見えていた。
- bridgeが同一subnet内の現アドレスへ自動で再bindするようにした。別network・loopbackは自動採用せず、代替が無ければ`BRIDGE_LISTEN_ADDRESS_ABSENT`でtypedに失敗する。
- 新しいbindingを張るたびにreverse proxy hostへupstreamを自己登録するようにした（`lattice bridge register`で手動実行も可能）。`ssh <host> <script> <port>`の固定形だけを実行し、アドレスは送らずremote側がssh送信元から決めるため、呼び出し側は自分自身しか登録できない。`LATTICE_BRIDGE_REGISTRAR_SSH_HOST`と`LATTICE_BRIDGE_REGISTRAR_SCRIPT`の両方が設定された時だけ動く。
- registrar設定をLaunchAgent plistへ引き継ぐようにした。launchdはshell環境を継承しないため、これが無いとdaemonの自己登録が永久に発火しない。

## 0.12.11 — 2026-07-25

- 依存工程図が既定で完走した枝を畳むようにした。生きた工程とその直接の前提工程は必ず展開したまま残し、全件を描くには `todo gantt --scope all` を使う。総数・lane集計・最長依存鎖・ready frontierは畳み込み前の全工程で数える。
- `todo gantt` artifact descriptorを`v2`にしてscopeを記録し、`todo gantt status`がscope違いの生成物を陳腐化と誤判定しないようにした。
- revisionでcarryされた完了時刻不明のimported ToDoへ`evidence promote`できるようにした。reopenと同じくplan_genesisのstate migrationへ束縛する。
- publish前検査がuntrackedファイルも拒否するようにした。従来はtrackedのdirtyしか見ておらず、未commitのファイルが公開tarballへ混入しうる状態だった。ignore済みは従来どおり対象外。

## 0.12.10 — 2026-07-25

- revisionでcarryされた完了ToDoを`todo reopen`できるようにした。後継journalにdoneイベントが無い場合でも、完了を運んだ`plan_genesis`のstate migrationへ束縛する。doneでないtaskのreopenは従来どおり拒否する。
- `todo status --json | head`のように結果を部分的に読んでも、未処理EPIPEでstack traceを出してexit 1になることをやめ、静かにexit 0で終えるようにした。EPIPE以外のstream errorは従来どおり失敗として落とす。

## 0.12.9 — 2026-07-25

- Phaseを持たない先行planからのcarryを、typed `REVISION_INVALID`で拒否するようにした。
- `phase_todo_revision.v1`/`v2`の適用でmanifestの`active_revision_digest`を追従させ、revision後にstoreを読めなくなる欠陥を直した。
- 新規plan authoringの入口の記述を実装どおりに書き直した。
- publish対象commitが既定ブランチの祖先であることを`prepublishOnly`の機械gateで強制するようにした。

## 0.12.8 — 2026-07-23

- Phase v3の後続revisionで、既存active sourceを同じ`source_cutover_batch`の明示操作により新しいarchiveへ移転できるようにした。
- cutover操作・旧ref/digest・移転先inventoryが一致しないsource消失は、従来どおり`predecessor_source_silently_dropped`で拒否する。

## 0.12.7 — 2026-07-23

- 巨大工程図のrender中にhealth応答が500msを超えても、生存中dashboardを死亡扱いして新daemonを孤児化しないようにした。
- dashboardはmanifest file identityが変わらない間のstable store readを再利用し、active projectの毎秒再読みと重複renderによるCPU・メモリの自己増幅を防いだ。
- public bridgeのloopback attestationはPID・port一致を維持したまま、正常なbusy health応答を待てる上限へ更新した。

## 0.12.4 — 2026-07-22

- `run abandon --reason`で日本語・空白・句読点を含む監査可能な説明を受理し、表示を偽装するUnicode制御文字・前後空白・256文字超過をCLIとmanaged control wireの共通validatorでmutation前に拒否するようにした。
- `BOUNDARY_UNKNOWN`へ元witnessを残し、fresh path不存在だけを`BOOTSTRAP_OWNERSHIP_SEAM`、既存path・symbol・未束縛ownershipを`ACQUIRE_OWNERSHIP_EVIDENCE`へ分けて安全な次手を機械可読化した。

## 0.12.3 — 2026-07-22

- activeな`phase_todo_revision.v1/v2`でも履歴上の有効source inventoryを解決し、`todo verify`がsource driftを検出して実件数を返すようにした。
- `phase_todo_revision.v3`適用時はinventory差分より先にpredecessor source実体を検証し、物理driftを`predecessor_source_silently_dropped`へ誤分類しないようにした。
- product suiteの並列数を4へ固定し、sensorのMCP初期化test cleanupへbounded retryを追加して、full gateの資源競合を安定化した。

## 0.12.2 — 2026-07-22

- unpublish済みの0.12.1と同一機能を、再利用可能な新versionとしてprivate registryへ再公開した。
- `publishConfig.access`を`restricted`へ固定し、以後のnpm publishが意図せずpublicへ戻らないようにした。

## 0.12.1 — 2026-07-22

- crash後にstale daemon descriptorだけが残ったbridge再構成を`not_running`へ収束させ、停止receipt timeoutで公開経路を復旧できない問題を修正した。
- actor環境のないsession開始時の`lattice status --json`でもactive projectをdashboardへ登録し、既存セッションのprojectが一覧から欠落する問題を修正した。
- 親環境の`FORCE_COLOR`がCLI JSON-only testへNode警告を混入させないよう、子process環境を明示的に隔離した。

## 0.12.0 — 2026-07-22

- actor付きの通常TODO activityからactive projectを自動登録し、一つのloopback dashboardでproject一覧、project固有工程図、SSE更新を提供するようにした。
- Ganttの依存線を専用channelへ直交routingし、box回避、join connector、交差bridgeを追加した。
- 明示IP bindとHost allowlistを持つopt-in network bridge、daemon自動復旧、reverse proxy向けの配備手順を追加した。
- managed runtimeに保存済み競合のfreeze、全running barrier、successor再compile、epoch再bindを追加し、AIShellの実fixtureで競合回収をend-to-end検証した。
- bundled sensorのaffected結果へ`Tests/`配下および`*Tests.swift`のSwift testを含め、既存の`e2e/`分類も維持した。

## 0.11.3 — 2026-07-21

- TODO mutationのactor解決失敗へrequired／missing／invalid環境キーと正規次操作を追加した。
- OS由来identityへのfallbackとstore変更は行わず、callerが設定不備を機械判定して同じ操作を再試行できるようにした。

## 0.11.2 — 2026-07-21

- bundled sensor失敗時にexit code、signal、bounded stderrを保持し、未初期化をtyped errorへ分類した。
- 未初期化syncへ同一pathの正規`lattice sensor init`次操作を返し、silent initやfallbackを追加せず根因を公開した。

## 0.11.1 — 2026-07-21

- 公開subcommandの`--help`／`help`入口を追加し、`todo reopen`等の正規optionをstore非依存で確認可能にした。
- namespace helpと同じclosed surfaceからusageを返し、未知subcommandは従来どおりusage違反で拒否する。

## 0.10.0 — 2026-07-21

- `todo status` v4へ全readyを同時dispatchする`dispatch_frontier`契約を追加した。
- readyが複数の最初の`todo start`に並列開始宣言または意図的直列化理由を必須化した。
- Ganttのready表示を「依存候補」から「同時dispatch推奨」へ更新した。
- Phase監査境界・監査回数・ToDo DAGは変更せず、Phase groupingによる暗黙直列化を再導入しない。

## 0.9.1 — 2026-07-21

- PhaseをToDoの直列化groupから重監査境界へ分離し、通常ToDoはDAGだけで並列readyを判定するv5契約へ更新した。
- Phase受理が本当に必要なToDoだけを閉じる`phase_accept_dependencies`と、v3 authoring schemaを追加した。
- fresh projectのtyped discoveryがv3 authoring schemaと生成commandを`next_action`で返すよう更新した。
- live GanttをSSEで自動更新し、静的Ganttのdigest付き`current / stale / missing`検証を維持した。
- runtime、project state、設定、環境変数、MCP tool名をLattice Sensorへ完全切替し、旧製品dataを入力・移行元・fallbackとして読まない契約を固定した。
- 新規AIShell cloneで48 files／797 nodes／2078 edgesを構築し、`DevelopmentRuntimeService`のdepth 3 impactが74 nodes／107 edgesになることを現行sensorだけで確認した。
- 製品testと退役済みartifact replayを分離し、公開判定が現行runtime surfaceだけを評価するようにした。

## 0.9.0 — 2026-07-21

- first-class Phase controlを追加し、ToDo完了時の軽量確認とPhase境界の重監査を分離した。
- `todo phase status/review/accept/reject/reopen`、Phase state migration、Decision evidenceを追加した。
- `todo revise-set` v3でPhase revision同士、およびPhase revisionと通常revisionのcross-plan atomic activationに対応した。
- `todo status/verify --json`の互換aliasを復旧し、cross-plan start/done/reopenの判定をmerged storeへ統一した。
- loopback-onlyのlive Ganttを追加し、静的Ganttには`current / stale / missing`を判定するdigest付きstatus面を追加した。
- bounded seamの隔離transform契約を追加し、許可locus外の変更をfail closedにした。
- 外部の旧上流runtime・旧cache/dataへの依存を廃止し、配布物内のLattice sensorだけを正式runtimeとした。
- Phase revisionの全6 durability境界と、通常／Phase混在revision setのcrash retryを検証した。

## 0.8.0 — 2026-07-20

- project-local run storeと`run list/resume/close/abandon`を正式化した。
- runtime/control timestampをcanonical UTC millisecondsへstrict化した。

## 0.7.3 — 2026-07-20

- private Lattice sensor runtimeを配布物へ固定し、公開`codegraph` binを除去した。

## 0.7.0 — 2026-07-20

- 旧上流由来実装をLattice所有sensorへ吸収し、公開入口を`lattice sensor`へ切り替えた。

## 0.6.4 — 2026-07-19

- `readTodoStore`のpinned source検証を1回のread内でcommit・blob単位にmemoizeし、同じsourceを持つhistorical import taskごとの重複`git cat-file`を除去した。
- 653 active tasks / 7 plansのdotagents実storeで`lattice todo status`を8.41秒から0.29秒へ短縮し、Claude/Codex SessionStart hookの内部5秒timeout内へ戻した。

## 0.6.3 — 2026-07-19

- source verifierで`0a. [x]`や`6A. [ ]`など数字＋英字付き番号のcheckboxを正規TODOとして認識するようにした。
- dotagents inventoryとLattice reviseのcheckbox認識を揃え、migrate後のanchor校正が`source_item_not_todo`で停止する不一致を解消した。

## 0.6.2 — 2026-07-19

- `carry_reconciled_metadata`を追加し、実行意味と依存を変えずにsource provenanceと親子関係だけを校正できるようにした。
- metadata校正時も既存task state・evidenceを保存し、title・lane・compile binding・dependency・join変更はfail closedで拒否する。

## 0.6.1 — 2026-07-19

- NPM pack前にsensorを必ずbuildし、gitignoreされた古い`dist`が公開物へ混入する経路を塞いだ。
- `0.6.0`の公開物でNode.js 26を誤って遮断した生成物を、source契約どおりNode.js 25だけを拒否する生成物へ更新した。

## 0.6.0 — 2026-07-19

- `lattice todo revise`で、active planを直接書き換えずsuccessor revisionを原子的に発行できるようにした。
- `lattice.todo_plan.v3`、`lattice.todo_event.v2`、
  `lattice.todo_revision.v1`を追加し、task stateのcarry・reset・removedを
  機械検証する。
- source inventoryとreconciliation digestをrevisionへ固定し、source drift、
  stale predecessor、異なるretry bytesをfail closedにした。
- `lattice todo status`と`lattice todo verify`へrevision・reconciliation状態を
  公開した。
- removed taskのpredecessor journalとevidenceを不変保存し、crash recoveryとexact retryを検証した。
- Node.js 26を正式サポートし、既知の非互換があるNode.js 25だけを拒否するようにした。

## 0.5.0 — 2026-07-18

- 依存工程図renderer v7と、active taskの未達依存を示すstatus v2を追加した。
