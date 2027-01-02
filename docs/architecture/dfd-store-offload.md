# Offload port for archived plans

Status: AUDITED design (Eternity, CONDITIONAL_PASS @e5ba76b0; conditions O1-O7 are folded in; plan `store-offload-port-20261230`). Store ports are implemented
(`src/todo-store-offload.mjs`; records and recovery in `src/todo-store-archive.mjs`); checks of the Store half are in `test/todo-store-offload.test.mjs`.
Owners: Store, files and state (Ludmilla `bot-d93014d1`); Plan, commands and answers (Alice `bot-97f2d937`).
Consumer: BellTeam data retention (Molly `bot-39be7047`), through the CLI only.

A host may delete old finished plans, or keep them somewhere else. Lattice stays the only writer of its Store: it lists,
exports, removes and takes back one archived plan. It knows no thresholds, NAS or cloud service, runs none of this by
itself, and works the same when nobody calls it. Builds on the [archive of finished trees](dfd-store-archive.md).

## Commands

The unit is one archived plan: `archive/plans/<key>/` with `archive/notes/<key>/`. The chart is chosen as for every
command: a host sets `LATTICE_CHARTS_ROOT` and `LATTICE_PROJECT_ID` and gets the ids from `lattice charts list --json`;
a person runs the command inside the project.

| Command | Result | Rule |
|---|---|---|
| `todo archive list [--before <time>] [--json]` | per plan: `plan_key`, `bytes`, `finished_at`, `task_count`, `in_git` | only plans in state `archived`; `--before` compares the later of `finished_at` and `restored_at`. Reads sizes, not contents |
| `todo archive export --plan <key> --to <dir> [--json]` | `{files, bytes, digest}` | `<dir>` must be empty or new. Copies the files and writes `export.json` last, so its presence means a complete export. The Store is not changed |
| `todo archive remove --plan <key> --digest <digest> [--json]` | `removed`, `gone` or `changed` | the copy is kept elsewhere: state `offloaded`. `changed` when the plan no longer has this digest; nothing is removed |
| `todo archive remove --plan <key> --delete --before <time> [--json]` | `removed`, `gone` or `changed` | no copy: state `deleted`. `changed` when the later of `finished_at` and `restored_at` is not before `<time>` |
| `todo archive restore --plan <key> --from <dir> [--json]` | `restored` or `present` | `<dir>` is an export of this plan with the digest recorded at removal; anything else is refused and nothing changes |

`todo archive` alone keeps its meaning. These map one to one to BellTeam's owner port (`list`, `export`, `remove`,
`restore`); its item id is the chart and the plan key. A plan key is never reused, so the id stays valid.

**Digest.** sha256 of the canonical JSON list of `{path, bytes, sha256}`, sorted by path, for every file of the unit
except `archive.json`. `path` starts with `plan/` (relative to `archive/plans/<key>/`) or `notes/` (relative to
`archive/notes/<key>/`). `export.json` holds that list, the digest, the project id and the plan key. Export hashes the
bytes it wrote into `<dir>`, never the Store's files separately, so the digest always vouches for the copy. Remove with a digest
reads the unit once before the locks, only to bring it into the file cache, and hashes it again under the locks: that
second read alone decides the answer, and writes wait for it, not for the first read from disk. `--delete` compares no
digest and takes only the files' sizes. Export takes no lock: a compaction during or after it makes the two
differ, remove answers `changed`, and the host exports again. An export that finds a listed file gone while the plan is
still `archived` empties `<dir>` and starts over, three times at most, then exits with `ARCHIVE_EXPORT_UNSTABLE`.

## What stays

`archive/plans/<key>/archive.json` stays in place of the plan. Its schema becomes `lattice.todo_archive_plan.v2`:

- `project_id`, `plan_key`, `descriptor` and `group`, as in v1: the export leaves `archive.json` out, so restore needs them here;
- `state`: `archived`, `offloaded` or `deleted`;
- `index_entry`: the plan's own entry of `index.json`, pinned;
- `removed`: time, digest (null when deleted without one), file count and bytes; null while `archived`;
- `restored_at`: time of the last restore, or null. A restored plan counts as fresh from then on, so the next daily run
  of a host does not take it away again.

The pinned entry is what makes removal safe. Today a lost index is rebuilt from the plan folders, so a plan without its
files would drop out of it and connections to it would read as gone. The entries of linked plans also depend on each
other: `tree_id` is computed over the whole group, so rebuilding one plan alone could change it, and with it the closed
totals. Therefore the first removal in a group pins the current entry into the `archive.json` of **every** plan of the
group (v2, still `archived`, files intact). A rebuild uses a pinned entry wherever there is one. Pins are taken from a
valid index; if it is missing, it is rebuilt first, while all files of the group are still there. A rebuild covers the
keys in `pending.json` too, whose folders may still be in `plans/`. The plan key stays
taken. `index.json` and `summary.json` do not change.

**Command forms.** `<time>` is ISO 8601 with an offset. `--to` and `--from` take any directory, also an absolute path
outside the repository. `list` and `export` are reads in the CLI's write classification; `remove` and `restore` are
writes. Results: `lattice.todo_archive_list_result.v1`, `lattice.todo_archive_export_result.v1`,
`lattice.todo_archive_remove_result.v1`, `lattice.todo_archive_restore_result.v1`. `removed`, `gone`, `changed`,
`restored` and `present` exit 0. `gone` and
`PLAN_STORED_ELSEWHERE` carry the removal's digest and time, so a host that exported twice knows which copy counts. A
refusal exits nonzero with one of these codes and changes nothing:

| Code | When |
|---|---|
| `PLAN_NOT_ARCHIVED` | the plan is in the working store, or its move to the archive is not finished |
| `PLAN_NOT_FOUND` | no plan with this key, working or archived |
| `PLAN_STORED_ELSEWHERE`, `PLAN_DELETED` | the plan's files are not here |
| `ARCHIVE_EXPORT_TARGET_NOT_EMPTY` | `--to` holds files |
| `ARCHIVE_EXPORT_UNSTABLE` | the plan's files kept changing during the export; try again later |
| `ARCHIVE_RESTORE_MISMATCH` | `--from` is not an export of this project, plan and digest; `detail` says which |
| `ARCHIVE_FILES_BUSY` | restore cannot clear a leftover file; `detail` names it. Exit: close the program that holds it and run restore again |

## Ports

Store publishes these from `src/todo-store.mjs`; Plan uses them for the commands and the answers below.

| Port | Contract |
|---|---|
| `listTodoArchivedPlans`, `exportTodoArchivedPlan`, `removeTodoArchivedPlan`, `restoreTodoArchivedPlan` | the four commands, with the results and codes above |
| `readTodoArchivedPlan` | as today for a plan that is here; for state `offloaded` or `deleted` it throws `TodoStoreError` `PLAN_STORED_ELSEWHERE` or `PLAN_DELETED`, never null: null means "not archived" and would be shown as `plan_not_active` |
| `readTodoArchiveIndex`, `readTodoArchiveSummary`, `assertTodoPlanNotArchived` | unchanged; the index does not say where a plan's files are |

Inputs, result objects, error `detail` and the `export.json` / `archive.json` v2 shapes are fixed in
[`src/todo-store-offload.mjs`](../../src/todo-store-offload.mjs). The ports return no `schema` or `project_id`
(Plan adds them), and `--commit-store` stays in the CLI.

## Data flow

```mermaid
flowchart LR
  Host["host: BellTeam mover, or a person"] --> CLI["Plan: todo archive list / export / remove / restore"]
  CLI --> Store["Store: archive ports, Store lock then notes lock for remove and restore"]
  Store --> Plans[("archive/plans/&lt;key&gt; and archive/notes/&lt;key&gt;")]
  Store --> Stub[("archive.json: state, removed, index_entry")]
  Store -- export --> Dir[("directory given by the host")]
  Dir -- restore --> Store
  Host <--> Dest[("NAS or cloud: host only")]
  Store --> Rem[("archive/removing.json: removals to finish")]
  Stub -- rebuild --> Index[("archive index")]
  Index --> Conn["connections, history list"]
```

## State table (per plan)

**Remove**, under the Store lock, then the notes lock: 1. check the digest or the time; 2. pin the group's entries;
3. add the key to `archive/removing.json`; 4. write `archive.json` with `offloaded` or `deleted`, the commit point;
5. delete everything else of the unit; 6. take the key out of `removing.json`.

**Restore**: 1. without a lock, compare the project, the plan key and the digest of the list in `export.json` with
`archive.json`; until they match, the paths in it are untrusted and nothing is written; 2. copy exactly the listed paths
into a folder of its own, `.lattice/restoring/<key>/<random>/`, check each hash, and sync files and folders; 3. under both
locks, check the state again, clear leftovers of the unit, rename the staged entries into place and sync; 4. write
`archive.json` v2 `archived` with `restored_at`, the commit point; 5. clear the plan's staging folders, still under the
locks. The copy can be gigabytes, so it must not hold up other writes; the exception is `--commit-store` ([Git](#compatibility)). Staging is on the same file system but outside
`.lattice/todo`, so a `--commit-store` write never commits it. Two restores of one plan do not share a folder: the first
to commit clears the others, which then answer `present`.

| State \ event | export | remove with digest | remove --delete | restore | crash during the step | write aimed at the plan |
|---|---|---|---|---|---|---|
| working | refused, not archived | refused, not archived | refused, not archived | `present` | - | as today |
| moving (left the manifest, rename not finished) | refused, not archived | refused, not archived | refused, not archived | `present` | the next Store lock holder finishes the move | `PLAN_ARCHIVED` |
| archived | archived | match: offloaded; else `changed`, archived | finished, and last restored, before `<time>`: deleted; else `changed`, archived | `present` | remove before its commit point: archived, all files there; restore: not applicable | `PLAN_ARCHIVED` |
| offloaded | refused, stored elsewhere | `gone`, offloaded | finished before `<time>` by `index_entry.finished_at`: deleted, and any files left are deleted; else `changed`, offloaded | digest matches: archived; else refused, offloaded | remove after its commit point: offloaded, and the next Store lock holder deletes the rest. Restore before its commit point: offloaded; the next restore that reaches its commit clears the leftovers and every staging folder of the plan under the locks, never earlier, so a restore still running is not cut off | `PLAN_ARCHIVED` |
| deleted | refused, deleted | `gone`, deleted | `gone`, deleted | refused, deleted | as offloaded, for remove | `PLAN_ARCHIVED` |

`removing.json` is a new file, not `pending.json`: 0.138 reads the record of every key in `pending.json` on each write and
would refuse the v2 one, and its recovery sets every such record to `archived`. **Recovery of `pending.json` in the new version** promotes only state `moving` to `archived`; `offloaded` and `deleted` are
never changed by it. `pending.json` keeps a whole batch while one plan of it is stuck, plans already moved included, so
today's rule (everything not `archived` becomes `archived`) would undo a removal. A new batch merges its keys into
`pending.json` instead of replacing them.

Writers merge keys into `removing.json`
and never replace the list. An unreadable `removing.json` counts as empty: no state depends on it, and leftovers cost only
disk until `remove --delete` or restore clears them.

| Key in `removing.json`, at the next Store lock | Next | Command that holds the lock |
|---|---|---|
| state `archived` (crash before the commit point, or restored since) | key taken out, files kept | goes on |
| state `offloaded` or `deleted` | files deleted, then key taken out | goes on |
| the same, but a file cannot be deleted (`EPERM`, `EACCES`, `EBUSY`, `ENOTEMPTY`; an open file on Windows) | key stays, tried again at the next lock | goes on; never fails for it |

A restore holds the locks, so a pending removal is settled before it renames anything in: a removal can never delete
restored files. A key that cannot be settled yet makes that restore answer `ARCHIVE_FILES_BUSY`; the plan stays offloaded.
A full disk or a copy error leaves the plan offloaded and the export untouched. Compaction of archived plans touches
only state `archived`.

Deleting an offloaded plan is for a host that dropped its copy. Restoring after `deleted` is refused because no digest
vouches for the files.

## Readers

| Reader | While offloaded or deleted |
|---|---|
| existing connections, `plan create` with the key, history list | unchanged: from the index |
| a new connection from any chart that names a task of the plan | the typed answer; it needs the plan's topology digest and cycle walk, which the index does not hold. The `.catch(() => null)` in `dependencyConnectExternal` must let the two codes through |
| `display history` details | the index row (title, state, times) with `stored: "elsewhere"` or `"deleted"` |
| `todo show`, `plan show`, `note list` | typed answer `PLAN_STORED_ELSEWHERE` or `PLAN_DELETED`; the first names `todo archive restore`. A missing notes folder reads as "no notes", so after reading notes these readers read `archive.json` again and answer by its state: a removal in between never shows a plan without its notes |
| Runtime intake of a bound archived plan | the same typed answer, also for a re-intake, which returned the recorded intake while the plan was here. Exit: release the unaccepted intake, then close the run; or restore the plan (offloaded only) |
| `todo verify --archive` | checks the plans that are there and counts the two codes in `archived_not_here`; `verify --plan <key>` on such a plan returns the typed code; `archived_unchecked` without `--archive` still counts every archived plan |
| daily commands, `status`, `session-context` | never read the archive, as today |

A reader without the lock that loses a file under it reads `archive.json` again and answers by its state.

## Named protections

- Data loss: with a digest, nothing is removed unless the Store still holds exactly the bytes that were exported. The
  host verifies its own copy before it calls remove.
- Data loss: `--delete` needs an explicit time, checked again under the lock against the plan's own
  finish and restore times, for an offloaded plan too.
- Overwriting: restore writes only where the plan is offloaded; an archived or working plan answers `present`.
- Wrong target: an export of another project, plan or digest is refused before anything is written.

Each refusal ends with the next call; none of them blocks other commands.

## Compatibility

Lattice 0.138 answers a v2 `archive.json` with its "newer version" refusal. That touches commands naming that plan or a
plan of its group, and a write only when the index is missing and must be rebuilt. It ignores `removing.json`. Every seat
therefore takes the new version before a host calls remove.

**Git.** Lattice commits Store files only when a command is given `--commit-store`; `git init` of a hosted chart commits
nothing. A person can also commit them. Removal does not rewrite history, so a committed plan stays in Git: its space
is not freed and its content is not gone. `in_git` in `list` and `remove` is true when any commit of the chart's
repository holds a file of the plan, under its archived or its earlier path. `bytes` counts the working files only. A
host must not call such a plan deleted; it says that a copy remains in the chart's Git history. `remove` and `restore`
take `--commit-store` like `todo archive`: without it, a chart whose Store is committed would be left dirty and refuse
every later `--commit-store` command. On a repo-bound chart (`readTodoChartMeta().repo !== null`), Git holds the bound
product repository rather than the host-managed Store, so `in_git` is always `false` and `--commit-store` is refused up
front with `STORE_COMMIT_REPO_BOUND`
([K7 sync never touches `.lattice/`](dfd-charts-read.md#k7-sync-never-touches-lattice-chart-repo-sync-lattice-guard-2027-01-02)).

`restore --commit-store` holds every Store lock for the whole copy and the `git add` after it: the transaction holds them
from its clean check to the end of a rollback, so that a rollback cannot undo another writer's work. Copying before the
transaction would not end the wait, because `git add` still reads and compresses the whole plan under the locks. Other
writes of the chart wait, and are refused after 30 s (`LOCK_WAIT_MS`) without changing anything; run them again later.
To keep a large restore from holding them up, run it without `--commit-store` and commit `.lattice/todo` with Git afterwards.

## Acceptance

- On a copy of the live charts, one plan with notes and many versions: export, remove, restore; `todo show`,
  `note list`, `display history` and `todo verify --archive` give the same output before and after.
- While it is away: connections and the history list are unchanged, also after `index.json` is deleted and rebuilt.
- Two linked plans, one removed: `index.json` and `summary.json` rebuilt from nothing equal the ones before.
- 0.138 runs start and done on a chart with an interrupted removal.
- A file that cannot be deleted during recovery does not fail the write that runs it.
- Remove holds the locks under 15 s for the largest live plan (5,272 MB before compaction) on the live disk with a cold
  cache; other writers give up after 30 s (`LOCK_WAIT_MS`). Eternity measured about 4 s with the files in memory.
- A batch with one stuck plan: remove another plan of it, then write; it stays `offloaded` and can be restored.
- The same batch with `index.json` deleted: the rebuilt index holds the stuck plan too.
- A chart that commits its Store: remove and restore with `--commit-store`, and a `--commit-store` write during a restore,
  leave a clean tree without staged files.
- A restored old plan is not listed by `--before` until the period has passed again.
- An `export.json` with a path outside the unit, or of another plan, writes nothing.
- A process killed after every step of remove and restore ends in a state of the table, with no file lost before the
  commit point.
- A removal between reading a plan and reading its notes gives the typed answer, never empty notes.
- A compaction during export, or between export and remove, answers `changed`.
- A plan committed with `--commit-store` is listed with `in_git: true`; one never committed with `false`.
- A chart where none of these commands ran has the same files as before.
