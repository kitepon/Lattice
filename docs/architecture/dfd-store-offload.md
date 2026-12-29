# Offload port for archived plans

Status: DESIGN, awaiting Eternity's audit (plan `store-offload-port-20261230`). Nothing here is implemented.
Owners: Store, files and state (Ludmilla `bot-d93014d1`); Plan, commands and answers (Alice `bot-97f2d937`).
Consumer: BellTeam data retention (Molly `bot-39be7047`), through the CLI only.

A host may delete old finished plans, or keep them somewhere else. Lattice stays the only writer of its Store: it lists,
exports, removes and takes back one archived plan. It knows no thresholds, NAS or cloud service, runs none of this by
itself, and works the same when nobody calls it. Builds on the [archive of finished trees](dfd-store-archive.md).

## Commands

The unit is one archived plan: `archive/plans/<key>/` with `archive/notes/<key>/`.

| Command | Result | Rule |
|---|---|---|
| `todo archive list [--before <time>] [--json]` | per plan: `plan_key`, `bytes`, `finished_at`, `task_count` | only plans in state `archived`; `--before` compares `finished_at`. Reads sizes, not contents |
| `todo archive export --plan <key> --to <dir> [--json]` | `{files, bytes, digest}` | `<dir>` must be empty or new. Copies the files and writes `export.json`. The Store is not changed |
| `todo archive remove --plan <key> --digest <digest> [--json]` | `removed`, `gone` or `changed` | the copy is kept elsewhere: state `offloaded`. `changed` when the plan no longer has this digest; nothing is removed |
| `todo archive remove --plan <key> --delete --before <time> [--json]` | `removed`, `gone` or `changed` | no copy: state `deleted`. `changed` when the plan did not finish before `<time>` |
| `todo archive restore --plan <key> --from <dir> [--json]` | `restored` or `present` | `<dir>` is an export of this plan with the digest recorded at removal; anything else is refused and nothing changes |

`todo archive` alone keeps its meaning. These map one to one to BellTeam's owner port (`list`, `export`, `remove`,
`restore`); its item id is the chart and the plan key. A plan key is never reused, so the id stays valid.

**Digest.** sha256 of the canonical JSON list of `{path, bytes, sha256}`, sorted by path, for every file of the unit
except `archive.json`. `export.json` holds that list, the digest, the project id and the plan key. A later compaction
changes the files, so an older export answers `changed` and the host exports again.

## What stays

`archive/plans/<key>/archive.json` stays in place of the plan. Its schema becomes `lattice.todo_archive_plan.v2`:

- `state`: `offloaded` or `deleted`;
- `removed`: time, digest (null when deleted without one), file count and bytes;
- `index_entry`: the plan's own entry of `index.json`.

`index_entry` is what makes removal safe. Today a lost index is rebuilt from the plan folders, and a missing folder
would drop out of it; connections to that plan would then read as gone. With the entry kept, the rebuild gives the same
index without the plan's files. The plan key also stays taken. `index.json` and `summary.json` do not change.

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
  Stub -- rebuild --> Index[("archive index")]
  Index --> Conn["connections, history list"]
```

## State table (per plan)

Remove: 1. `pending.json` names the plan; 2. `archive.json` v2 is written, which is the commit point; 3. the other files
and the notes folder are deleted; 4. `pending.json` is dropped. Restore: 1. check `<dir>` against `removed.digest`;
2. copy the files in, each written atomically; 3. `archive.json` v1 `archived` is written, the commit point.

| State \ event | export | remove with digest | remove --delete | restore | crash during the step | write aimed at the plan |
|---|---|---|---|---|---|---|
| working | refused, not archived | refused, not archived | refused, not archived | `present` | - | as today |
| archived | archived | match: offloaded; else `changed`, archived | finished before `<time>`: deleted; else `changed`, archived | `present` | remove before its commit point: archived, all files there | `PLAN_ARCHIVED` |
| offloaded | refused, stored elsewhere | `gone`, offloaded | deleted (state only) | digest matches: archived; else refused, offloaded | remove after its commit point: offloaded, and the next Store lock holder deletes the rest. Restore before its commit point: offloaded, and the next restore copies again | `PLAN_ARCHIVED` |
| deleted | refused, deleted | `gone`, deleted | `gone`, deleted | refused, deleted | as offloaded, for remove | `PLAN_ARCHIVED` |

`pending.json` is the existing recovery record. A lock holder that finds a plan in state `offloaded` or `deleted` there
deletes what is left of its files; a plan in state `archived` is left as it is. Restore finishes any pending removal
first, because it takes the lock, so a removal can never delete restored files. A full disk or a copy error during
restore leaves the plan offloaded and the export untouched.

Deleting an offloaded plan is for a host that dropped its copy. Restoring after `deleted` is refused because no digest
vouches for the files.

## Readers

| Reader | While offloaded or deleted |
|---|---|
| connections, `plan create` with the key, history list | unchanged: from the index |
| `display history` details | the index row (title, state, times) with `stored: "elsewhere"` or `"deleted"` |
| `todo show`, `plan show`, `note list` | typed answer `PLAN_STORED_ELSEWHERE` or `PLAN_DELETED`; the first names `todo archive restore` |
| Runtime intake of a bound archived plan | the same typed answer; the run is closed or the plan restored |
| `todo verify --archive` | checks the plans that are there, counts the others in `archived_not_here` |
| daily commands, `status`, `session-context` | never read the archive, as today |

A reader without the lock that loses a file under it reads `archive.json` again and answers by its state.

## Named protections

- Data loss: with a digest, nothing is removed unless the Store still holds exactly the bytes that were exported. The
  host verifies its own copy before it calls remove.
- Data loss: `--delete` needs an explicit time, checked again under the lock against the plan's own finish time.
- Overwriting: restore writes only where the plan is offloaded; an archived or working plan answers `present`.
- Wrong target: an export of another project, plan or digest is refused.

Each refusal ends with the next call; none of them blocks other commands.

## Compatibility

Lattice 0.138 answers a v2 `archive.json` with its "newer version" refusal. That touches commands naming that plan, and a
write only when the index is missing and must be rebuilt. Every seat therefore takes the new version before a host
calls remove. Charts under Git keep removed files in their history: committing the removal is the user's choice, and
`--commit-store` is not offered for these commands.

## Acceptance

- On a copy of the live charts, one plan with notes and many versions: export, remove, restore; `todo show`,
  `note list`, `display history` and `todo verify --archive` give the same output before and after.
- While it is away: connections and the history list are unchanged, also after `index.json` is deleted and rebuilt.
- A process killed after every step of remove and restore ends in a state of the table, with no file lost before the
  commit point.
- A compaction between export and remove answers `changed`.
- A chart where none of these commands ran has the same files as before.
