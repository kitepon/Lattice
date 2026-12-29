# Store: superseded versions keep only their difference

Owner: Store (b10-plan-copy-per-add, Ludmila, 2026-11-15; reported by Trony from production, [ADR 0202](../adr/0202-superseded-plan-versions-keep-a-difference.md)).
Product bug: `todo add` / `plan revise` left a full `plan.json`, a `revision.json` that repeats the same plan, a `snapshot.json`
and a journal in a new version directory every time. `bellteam-dev-added`: 612 versions, 475 MB, for a 415 KB plan.
No lifecycle, event, manifest or plan schema changes. [Function map](function-map.md) lists the functions.

## Data flow

```text
successor write (applyTodoRevision / applyPhaseTodoRevision / ... / createSuccessorTodoPlan)
  manifest switched to version N+1 (full: plan.json, revision.json, snapshot.json, journal)   <- unchanged format, old readers read it
  withLock tail (repairAfter writers, lock held):
    for each member: compactSupersededVersions(member)               hook: direct predecessor N only
      N already holds compact.json.gz and no plan.json -> stop        (one stat)
      read N fully (readRetainedVersion), buildVersionCompact(N, anchor = N+1)
         patch = diffJson(plan N+1 -> plan N); applyJsonPatch must give plan N exactly, else null (nothing changes)
      write N/compact.json.gz (atomic)  ->  rm N/{plan,revision,snapshot}.json  ->  journal/active.jsonl -> active.jsonl.gz
    any failure is swallowed: the version keeps its full files and the next write retries

lattice todo compact [--plan <key>] [--limit <n>]                    sweep: working and archived plans, bounded
  predecessor chain, newest first, then the journal pack of every compacted version
  (see "Sealed segments and archived plans")
```

## What a compacted version keeps

| File | Content | Rebuild |
|---|---|---|
| `compact.json.gz` | `lattice.todo_version_compact.v1`: plan_key/version/digest, predecessor digest and version, topology digest, anchor (the successor) version and digest, `plan_patch` (successor plan -> this plan), `revision` (this version's revision without the `desired_plan` it repeats; null for a genesis version), `compact_digest`; canonical JSON, gzip | `reconstructPlan(record, anchorPlan)` equals the original canonical plan (checked against `plan_digest`/`plan_version` and `validateTodoPlan`); `reconstructRevision(record, plan)` equals the original revision |
| `journal/active.jsonl.gz`, `journal/sealed/<segment>.gz` | the version's journal segments, same bytes | `readSegmentBytes` falls back to them when the plain file is absent |
| removed: `plan.json`, `revision.json`, `snapshot.json` | repeated plan, repeated plan, derived cache | plan/revision from the record; snapshot is replay output (`snapshot --rebuild`) and was only ever read for the active version |

Immutable content does not change: the event hash chain, `plan-scoped.jsonl` and its sealed segments, notes, evidence, `backchain.json`,
revision ids (the version directory name and `plan_version` stay; other records keep pointing at them).

## Readers (all in Store or the note store, read-only)

| Reader | Before | Now |
|---|---|---|
| `retainedPlanVersion` (coordination inheritance, carried blocks, cross-plan rebind lookup) | parse and validate each retained `plan.json` | identity (3 digests) from the record when compacted |
| `readRetainedVersion(repoRoot, base, version, activePlan)` (exported) | n/a | full `{plan, revision}` from its own files or by walking `anchor_plan_version` to the active plan |
| cross-plan rebind predecessor read, `predecessorSourceInventory` | `plan.json` / scan of every version directory | `readRetainedVersion`; the inventory walks the revision bindings instead of parsing every version |
| `readVersionMigration` (`todo-note-store`, was `readNoteMigrations`) | `plan.json` + `revision.json` of each version | the record's `revision.task_migration` (reduced to the entries that change a task) and `predecessor_plan_version`; only the head's chain is read, and only back to the cached head of the note lineage ([notes](dfd-store-notes.md#note-target-lineage-w2-impl-2026-11-28)) |
| `readJournal` | `journal/active.jsonl` | also `active.jsonl.gz` when the plain file is absent |

A read pays this per retained version, per process (`bellteam-dev-added`: 888 versions in a day, one `todo note` took 4.4 s, `status` 1.9 s, on a copy of the production Store).
w1-store-write-slow follows the k4 rule (a read no longer re-verifies history; `todo verify` does) on the two history reads k4 had left:

| Read | Before | Now |
|---|---|---|
| `readVersionCompact(dir, max, {verify})` | every read: gunzip, parse, canonical re-serialization, `compact_digest` self digest | `verify: false` (`retainedPlanVersion`, `readVersionMigration`): gunzip, parse, shape check. Default `verify: true` (the compaction writers' `readRetainedVersion`): unchanged. The record is not memoized (m1, below): each caller memoizes the small value it derives |
| `readPlanScopedJournal(repoRoot, ref, {verify})` | every read: per-event canonical re-check and the whole hash chain | `verify: false` (the member's chain on a read, the inherited-coordination walk): sealed-segment digest, per-event schema and event self digest, kind check. `verifyHistory: true` (`todo verify`) restores the canonical re-check and the hash chain |
| `readVersionMigration` | one `structuredClone` of every version's task migration per call | w2: the memo holds the moves that change a task, not the whole migration (the old shared array of 3,321 entries per version was 1.6 GB on bellteam-dev-added); the note lineage cache means a read normally reads no retained version |

w4 (same day): one command reads the Store about a dozen times (`todo add`: 16 `manifest.json` reads). `parseJournalSegment` and `parseCanonicalJsonLine` remember, per process, the bytes they accepted, keyed by sha256 of the bytes, the ref (artifacts) and the mode; a repeat read of the same bytes only runs `JSON.parse`, so callers still get fresh objects. Changed bytes miss the key and are validated again; a failure is never remembered; a strict (`verifyHistory`) read is not satisfied by a read-mode entry.

Still per retained version on a read that misses the caches: one `lstat` (memo identity) and one gunzip + parse of `compact.json.gz` (w2: the note lineage is cached under `.lattice/generated/store-note-lineage/`, so a note read normally touches no retained version). Nothing else walks history.

m1-read-skips-retained-revisions (2026-11-20, Flora a466: module CLI children 450-560 MB each on bellteam, 1,649 retained versions of `bellteam-dev-added`). Measured on a copy of the production Store: one `session-context` opened 1,795 `compact.json.gz` and 979 `plan-scoped.jsonl`, because the inherited-coordination walk (`inheritedTodoCoordination`) reached a declaration made 975 revisions back and scanned every version for each predecessor digest. Two changes, no format change:

| Step | Before | Now |
|---|---|---|
| `readVersionCompact` | memoized the whole record per version (a revision's per-task migration: the RSS grew with the revision count) | not memoized. `retainedPlanVersion` memoizes only the three digests by file identity; `readVersionMigration` memoizes only its moves |
| `carriedPlanScopedChain` (every revision writer) | carried live cross-plan edges and open schedule connections | also carries the predecessor's effective coordination (its own declaration, else the inherited one) as one `coordination_mode` event with the original actor, time and reason, so the new version's own chain holds it and the walk ends at the version itself ([phase revision flow](dfd-store-phase-revision.md)) |

A plan whose version has no declaration in its own chain still walks its lineage once per read (an undeclared plan, or a version written before this release): exit = declare the mode once (`todo independence mode`) or the next revision carries it. On the production copy: `session-context` 454 MB / 2.8 s to 234 MB / 0.9 s (the two undeclared plans, 84 and 62 versions, remain).

Unchanged: the active version, `manifest.json`, `status`/`session-context`/`display read` shapes, every event schema.

## Failure and exit

- Round trip not exact, retained version unreadable, anchor mismatch: the walk stops, the version keeps its full files, the plan's entry says
  `stopped` and `next_version`; nothing is deleted before `compact.json.gz` is durable. Exit: fix the cause and rerun with `--plan`; no guard blocks a write.
- A corrupt `compact.json.gz`: readers skip the version as unreadable (same as an unreadable `plan.json`); the sweep reports
  `compact_record_invalid` on that plan and goes on.
- Old CLIs (before this change) read the active version unchanged. They see a compacted version's plan as missing, so coordination
  inheritance from, and cross-plan rebinding through, a compacted older version degrade as for any unreadable version. Roll the release
  out to every seat before running `todo compact` on a shared chart.
- The sweep takes the Store lock per write; `--limit` (default 40 versions per call) bounds a call. Rerun while `more` is true.

## Sealed segments and archived plans (archived-plan-compact-20261230)

Status: IMPLEMENTED; audited (Eternity, CONDITIONAL_PASS on 681ea75c; conditions C1-C4 and L1-L2 are folded in below, ruled by Snow White). Owner: Store (Ludmilla).
### Measured (live charts, 2026-12-30 00:36 JST, read-only)

`bellteam-dev-added`, archived, 5,272 MB (the next plan is 71 MB):

| Files of superseded versions | Size | In this step |
|---|---|---|
| `journal/sealed/*.jsonl`, 2,445 files, all distinct | 4,494 MB | **yes** |
| `journal/plan-scoped.jsonl` | 293 MB | no |
| `journal/active.jsonl.gz` | 257 MB | already packed |
| `independence.json` | 128 MB | no |
| `compact.json.gz` | 83 MB | already compacted |

The plan files are already compacted, so reaching archived plans alone saves almost nothing. The cause is that
`packRetainedJournal` packs only `journal/active.jsonl`: a revision genesis larger than 1 MiB is sealed by the version's first later
event and stays plain for ever. Five sampled segments gzip to 22.9%, so the estimate is about 1.0 GB left and 3.5 GB saved (5 of 2,445
files; `r1-release-and-measure` measures the real number).

`plan-scoped.jsonl` and `independence.json` have their own readers and cache keys, so packing them is not the same step. It is the next
candidate (at the same ratio about 0.3 GB) if the measured result is not enough.

### Function

| Function | Input -> output | State owner |
|---|---|---|
| pack a version's journal | a fully compacted version directory -> `journal/active.jsonl.gz`, `journal/sealed/<same name>.gz` | the version directory; Store lock for the swap only |
| `compactSupersededVersions` (hook) | member -> compacts and packs **only the direct predecessor it has just compacted** | caller's lock |
| `compactTodoVersions` (`todo compact [--plan] [--limit]`) | working plans, then archived plans -> chain compaction, then the pack step over all compacted versions -> `{plans: [...], more}` | Store lock per working plan read and per version write |
| journal readers | a segment name -> the plain bytes, from `X` or `X.gz` | read only |

### Data flow

```mermaid
flowchart TD
  Hook["successor write (lock tail)"] --> One["direct predecessor only: record, remove originals, pack its journal"]
  Cmd["todo compact"] --> List["short lock (repairs a cut-short archive move): manifest members, then archive/plans/*"]
  List --> Read1["per plan: active plan + version folders (working plan: one short lock, manifest re-read; left the manifest -> not this call)"]
  Read1 --> Need{"a version with plan.json that is not marked skipped?"}
  Need -- yes --> Chain["chain walk WITHOUT the lock; lock only to write one record and remove its originals"]
  Need -- no --> Pack
  Chain --> Skip["unreached or uncompactable versions -> skip mark"]
  Skip --> Pack["per version dir holding compact.json.gz and no plan.json: read and gzip without the lock; lock to swap one segment or remove leftovers"]
  Pack --> Out["result {plans, more}"]
  One --> Disk[("plans/ or archive/plans/ &lt;key&gt;/&lt;version&gt;/")]
  Chain --> Disk
  Pack --> Disk
  Read["retained-journal readers"] -- "X, else X.gz" --> Disk
```

### Which plans and versions the sweep walks

| Plan | Walked | Active version read from |
|---|---|---|
| in the manifest | yes, as today | the loaded member |
| in `archive/plans/<key>/` (named by `--plan` or all) | yes | `archive.json` descriptor: that `plan.json` and `revision.json` only, no journal replay |
| out of the manifest, folder still in `plans/` (rename refused) | not this call | the lock holder that completes the rename makes it an archived plan |

- The active version of any plan is never touched, archived or not.
- The chain walk runs only when some other version directory has a `plan.json` without a skip mark, and ends as soon as all of them are
  reached. Rebuilding the anchors of thousands of compacted versions takes tens of seconds, so it never runs under the lock: superseded
  versions do not change, and each write takes the lock and first checks that its source file is still there (an archive move renames the
  folder, another compaction removes the source).
- A version the walk cannot compact (`outside_chain`, `version_unreadable`, `round_trip_mismatch`, `compact_anchor_mismatch`,
  `compact_record_invalid`, and every version behind it) is marked in the derived
  `.lattice/generated/store-compact-skip/<plan_key>.json`, so later calls report it without walking again. `--plan <key>` ignores the marks
  and retries. A lost mark only costs one more walk. Write failures are not marked.
- The pack step needs no chain or anchor: `compact.json.gz` without `plan.json` proves that the version is superseded and compacted. A
  directory without that record (a successor still being written, an unreadable version) is left alone.

### Packing one segment

1. Without the lock: read plain `X`, normalize checkout EOL, check `sha256 == digest in the name` (sealed only), gzip level 9, and check
   that `gunzip` gives the bytes read back. A mismatch keeps `X`, reports `stopped: 'segment_digest_mismatch'` (or
   `segment_gzip_mismatch`) for that version and goes on with the next.
2. With the lock, if `X` is still there: `atomicWrite(X.gz)` (durable before it returns).
3. `rm X`, fsync the directory.

The name, and so the digest, range and link checks, stay those of the plain bytes. Unpacking gives the sealed bytes exactly.

### Readers

| Reader of a superseded version | Change |
|---|---|
| `readSealedSegments` (lifecycle `sealed/` only) | accepts `X.jsonl` and `X.jsonl.gz`, one segment per `X`: plain first, else gzip; a plain file gone between list and read falls back to `.gz`; skips `atomicWrite` temp names (`.*.tmp`) |
| `readJournal` active segment | same rule: plain gone between look and read -> `.gz` |
| `readRetainedFirstEvent` (added-by, plan-created-at, plan-created-by) | same name rule, temp names skipped; the same plain-else-`.gz` rule for a sealed first segment and for the active one |
| carried blocks, rebind predecessor walk, operation receipt check | go through `readJournal`, no change of their own |

### Locks and limits

- Only the Store lock. It is taken once to list the plans, once per working plan to read its manifest member, active plan and version
  folders together (a revision landing during the sweep is therefore neither a missing active plan nor a superseded folder), and then once per
  version write or segment swap, so one hold does not grow with the number of versions. Archived plans are read without it: nothing publishes
  a version into them. An archive move holds the same lock; a folder it moved is found missing by the check before the write, and a chain walk
  that fails on a plan whose folder is gone stops without a skip mark. Notes are not touched, so no notes lock.
- A failure belongs to its plan: an unreadable `archive.json`, `plan.json` or compact record, or a refused write or remove
  (`io_error`), is reported in that plan's entry and the sweep goes on. Only the Store lock itself failing ends the command.
- `--limit` (default 40) counts versions that were compacted or packed, **per call over all plans** (today the code applies it per plan,
  which with hundreds of archived plans does not bound the lock time). `more: true` means the limit ended the call; rerun until it is false.
  A version that cannot be done (`stopped` other than `limit`) does not set `more`, so the loop ends.
- Each plan entry gains `packed` (versions whose journal was packed) and, for an archived plan, `archived: true`. An archived plan with
  nothing done and nothing stopped is not listed.
- Measured on synthetic segments (40 of 1.8 MB, local disk, idle): 2.0 s per call, longest lock hold 4 ms.
- Measured on a copy of the live charts (2026-12-30 JST, 251 charts, 2,994 archived plans; copy deleted after measurement): total `7,473,785,136` -> `3,643,134,501` bytes (saved `3,830,650,635` bytes / `51.3%`); `bellteam` `6,367,788,681` -> `2,907,640,159` bytes (saved `3,460,148,522` bytes / `54.3%`); `bellteam-dev-added` `5,271,672,703` -> `1,825,509,429` bytes (saved `3,446,163,274` bytes / `65.4%`; `2,444` `journal/sealed/*.jsonl.gz` = `1,053.8 MB`, `1` active-version `.jsonl` untouched). Zero `stopped` entries and 0 read diffs (active-version bytes and `readTodoArchivedPlan` across all `2,994` archived plans; `todo display history` content excluding `verified_at`/`repository_identity` and `todo verify --archive` 251/251 pass across all `251` charts; `todo show` and `todo note list` across `245` sampled archived plans including all `55` changed plans). Fresh `bellteam` sweep (`--limit 40`, final `2,906,772,786` bytes): `64` calls in `193.16 s` (`107` compacted, `2,442` packed); per-call wall time min `1,140 ms`, median `2,540 ms`, p95 `5,014 ms`, max `21,379 ms`; Store lock hold (`2,829` holds) min `0 ms`, median `2 ms`, p95 `17 ms`, max `506 ms`.

### State x event: one superseded version directory

States: **O** outside the chain (has `plan.json`, no version on the chain points to it). **A** active version. **F** full (`plan.json`, no record). **R** record written, `plan.json` still there. **C** compacted, a
journal segment (active or sealed) still plain and no `.gz` of it. **D** compacted, a segment present both plain and `.gz` (perhaps a temp
file). **P** packed. **U** cannot be done (version unreadable, round trip not exact, segment digest mismatch).

| State | successor write (hook) | `todo compact` | crash, then restart | limit reached | read (any reader) | plan archived (move) |
|---|---|---|---|---|---|---|
| A | A becomes F, then handled as F | A (never touched) | A | A | plain | A, moved by rename |
| F | only the direct predecessor: R, C, D, P (or U) | R, C, D, P (or U) | before the record is durable: F; after: R | F, `more` | plain | F, then as F under `archive/` |
| R | direct predecessor: C, D, P | C, D, P | R or C; the next hook or sweep goes on | R, `more` | own files | R, same |
| C | stays C (older than the predecessor) | D, P (or U on mismatch) | during the gzip write: C plus a temp file; after it: D | C, `more` | plain | C, same |
| D | stays D | P: gzip rewritten from the plain file, temp removed | D until a sweep | D, `more` | plain | D, same |
| P | P | P (not counted) | P | P | `.gz` | P, same |
| O | O (the hook does not look) | O, never touched, reported `outside_chain` once per call, then skip-marked | O | O | own files | O, same |
| U | U, nothing deleted | U, reported in `stopped`; leaves U when the cause is fixed | U | U | as before | U, same |

A write or remove refused by the file system leaves the state reached so far (F, R, C or D), is reported as `io_error` on its plan, and the
next sweep goes on from there. A packed or half-packed version never goes back to F, and no state blocks a write: every failure in the hook is swallowed as today, and the
next `todo compact` retries. A reader that runs without the lock sees `X` or a durable `X.gz` at every point.

### Compatibility and rollout

- One release holds the reader and the writer. The hook packs the predecessor as soon as a new CLI writes a successor.
- A CLI before this release reads every active version unchanged (active segments are never packed). It refuses a packed sealed segment
  (`sealed_segment_name_invalid`): for lineages that pass such a version, added-by, created-at, created-by, the reason of a carried block
  and a rebind through it read as unknown (those walks catch the error), and an operation receipt of such an old version fails to check.
  As in ADR 0202, release to every seat before running `todo compact` on a shared chart. Rolling back degrades the same way; nothing is lost.
- `--commit-store`: `todo compact` has no such flag today and gains none.

### Checks

`test/todo-store-archive-compact.test.mjs`:

- A version with a sealed oversize genesis: hook and sweep pack it; unpacked bytes equal the originals; added-by, created-at and carried
  blocks read the same before and after.
- Archived plan: `todo compact` compacts and packs it; `todo show`, `display history` and `todo verify --archive` read the same; the
  active version's files are byte-identical.
- Cut short after each step (temp file only, plain and `.gz`): readers succeed, the next sweep finishes.
- Digest mismatch keeps the plain file and is reported; `--limit` counts over all plans and `more` ends.
- On a copy of the live charts: every archived plan reads the same before and after; saved size and time per call recorded.

## Checks

`test/todo-version-compact.test.mjs`: patch round trip, record digest/anchor refusals, hook compaction after four `todo add`, byte-exact plan,
revision and journal rebuild, a note carried through compacted revisions, legacy-store sweep, bounded sweep, cut-short compaction.
