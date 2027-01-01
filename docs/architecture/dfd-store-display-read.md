# Store display read: current raw data, verified checkpoint and typed inconsistency

Status: IMPLEMENTED in the joint display unit (plan lattice-usability-20261108,
task u01-display-never-stops) together with Snow White's display row
([dfd-display-gantt-read.md](dfd-display-gantt-read.md)). Leviathan closed this
Store row (6b94f0ac) and the connected pair (d1930e65) before code.
Owner: Store. Consumer/banner/empty-state rendering: display owner. The canonical
[function map](function-map.md) composes this contract; operational lifecycle
reads, writes, validation and recovery retain the [strict flow](dfd-todo-start.md).

## Implementation binding

All of this row lives in `src/todo-store.mjs` (it needs the private strict view
reader, path containment and atomic writer; no new module or public helper).

| Name | Kind | Contract |
|---|---|---|
| `readTodoStoreForDisplay({repoRoot, now?})` | public export | the envelope below; `now` only fixes replay/observation time in tests |
| `readTodoStoreDisplaySource({repoRoot})` | public export | the `source` object below, metadata only; throws typed `STORE_INCONSISTENT` only when the manifest of an existing Store cannot be read, parsed or enumerated; no Store yet returns the empty source of [No Store yet](#no-store-yet-display-uninit-2026-11-12) |
| `readTodoOutgoingConnections({repoRoot})` | public export (n2-store-outgoing, 2026-11-28, for [接続 re-judge and waiters](dfd-connect.md#re-judge-on-a-target-change-and-waiters-n1-2026-11-28)) | `{project_id, edges:[{from, to, reason, event_digest, connected_at, resolution}]}` (`resolution` null or the Store-written end, s1: [Task 接続 resolution](dfd-todo-connections.md#task-接続-resolution-s1-2026-12-05); the filter also reads `connection_resolved` / `connection_removed`): the live cross-project `cross_plan_dependency` edges of the chart (`from.project_id !== project_id`, tombstones applied, order of `projectTodoCrossPlanDependencies`), read from the manifest and each member's plan-scoped chain only (`verify:false`; no lifecycle replay, snapshot, phase or graph validation), inside the same stable-read retry. l-chain-parse (2026-12-06): every line is still parsed as JSON and its kind checked (an unknown kind, a non-JSON line, a sealed segment whose name, digest, range or link is wrong are refused as before), but only the events this reader uses (`cross_plan_dependency`, `cross_plan_dependency_removed`, `connection_resolved`, `connection_removed`) are shape-validated; an event of another known kind with a broken shape is left to the chart's own full read, which still refuses it. A segment read this way is not recorded as validated, so a later full read still checks it. On a chain of 30,000 events (16 MB): cold read 446 ms to 110 ms; `todo show` over 37 charts 751 to 430 ms, `charts source` 609 to 257 ms. No write anywhere, no new file. No Store yet: `{project_id: null, edges: []}`. A corrupt chain or manifest throws the typed `STORE_*` error (a caller names it unread, never "no edges"). The filtered events are memoized per process by the identity of the active chain file and the sealed directory. Read-only; no on-disk change. |
| `applyTodoConnectionChanges({repoRoot, changes})` | public export (s1-connect-store-write, 2026-12-05, called by Plan/lifecycle a1) | Writes `connection_resolved` / `connection_removed` for a task 接続 into the WAITING chart's plan-scoped chain under that chart's lock; idempotent; per-change `applied\|already\|no_edge\|failed`, never throws. Full contract: [Task 接続 resolution](dfd-todo-connections.md#task-接続-resolution-s1-2026-12-05). |
| `readTodoTaskAdded({repoRoot, member})` | public export (n3-store-task-added, 2026-11-28, for the `added` of [compact display read](#cheap-change-detection-connection) and `todo show`) | `Map<task_id, {at, agent}>` for the member's active plan: `at` = `recorded_at` and `agent` = `actor.agent` (null when absent) of the `plan_genesis` of the revision that introduced the task; a task that came with plan create gets the first version's `plan_genesis` (its creator, a1, 2026-11-28). A task is new in a version when it is not a `to_task_id` of that genesis's `task_migration`; a carried one follows `to_task_id` to `from_task_id` into the predecessor (two from ids onto one: the first wins). One walk back along `predecessor_plan_digest` resolves every task; each retained genesis is read shape-only (its first journal line, without `state_migration`). The walk ends at the first version (no `predecessor_plan_digest`), whose genesis names every task still unresolved, so the entry is missing only when a version is unreadable (the unresolved tasks stay without an entry); the function never throws. Derived cache `.lattice/generated/store-task-added/<plan_key>.json` (`{schema: 'lattice.todo_task_added_cache.v2', plan_key, head_plan_digest, tasks: {id: [at, agent] \| null}, cache_digest}`; v1 files, which held nulls for plan-create tasks, are a miss and are rebuilt; written atomically only after a walk that reached the first version, never truth: absent, unreadable, wrong plan or bad digest is a miss that walks, and a failed write never fails the read): a head equal to the cached one costs no retained-version read, a head one revision later stops at the cached head after its own genesis (already in memory). Measured on bellteam-dev-added (3,198 tasks, 3,474 versions): cold walk 9 s, cached head 4 ms, one revision later 17 ms. No on-disk change to the Store. |
| `readTodoPlanCreatedBy({repoRoot, member})` | public export (s1-plan-created-by, 2026-12-06, for the plan creator that [compact display read](#cheap-change-detection-connection) exposes as `created_by`) | `{at, agent} \| null`: `at` = `recorded_at` and `agent` = `actor.agent` (null when absent) of the first version's `plan_genesis`, the plan's creator. The walk goes back along `predecessor_plan_digest` over the retained geneses (shape-only, as `readTodoTaskAdded`); it returns `null` when v1 has no `plan_genesis` (genesis-less: its first event is a worker's) or a version is unreadable, never a worker's `start` or a later revision's `plan_genesis`. The creator never changes, so the derived cache `.lattice/generated/store-plan-created-by/<plan_key>.json` (`{schema: 'lattice.todo_plan_created_by_cache.v1', plan_key, created_by: [at, agent], cache_digest}`) holds a found answer only and needs no head; absent, unreadable, wrong plan or bad digest is a miss that walks, and a failed write never fails the read. Never throws. No on-disk change to the Store. |
| `readTodoPlanCreatedAt({repoRoot, member, persist = true})` and the member field `plan_created_at` | public export + `readTodoStore*` member field (s2-plan-created-at, 2026-12-19; Plan's `goal_created_at` and every oldest-goal consumer read `member.plan_created_at`, never the current version's journal) | ISO string or `null`: the plan creation time, **immutable across plan versions** (`plan revise`, `plan backchain`, `todo add`, phase revision only append later versions). Rule: the earliest `recorded_at` among the current version's journal events and the first event (`plan_genesis`, or for a genesis-less v1 its first event) of every retained predecessor reached along `predecessor_plan_digest`. Existing plans recover from what the Store still holds, no schema change: a complete walk (v1 reached) is the creation time and is cached in `.lattice/generated/store-plan-created-at/<plan_key>.json` (`{schema:'lattice.todo_plan_created_at_cache.v1', plan_key, created_at, cache_digest}`; a miss walks again; not written when the read has `persistReceipts:false`); a chain that cannot reach v1 (missing/unreadable version) gives the oldest time reached and is not cached; `null` only when no dated event is held. Distinct from `readTodoPlanCreatedBy`, which never falls back to a worker's first event. Never throws. |
| `lattice todo display read [--json]` | CLI (host surface, 2026-11-11 BellTeam module) | `{schema:'lattice.todo_display_read_result.v1', ...readTodoStoreForDisplay}`; every state exits 0 (an inconsistency is a state, never a refusal); outside a git repository the usual `REPO_UNRESOLVED` refusal. Hosts that must not import `src/` read this. Plan adds `external_tasks` ([xchart](dfd-plan-revise.md#cross-chart-dependency-xchart-2026-11-13)) and `trees` ([task trees](dfd-display-trees.md)) beside the envelope. |
| `lattice todo display read [--json] --compact` | CLI (host surface, 2026-11-19, bounded read) | `{schema:'lattice.todo_display_compact_result.v1', ...}`: the same envelope and state rules as `display read` (state, verified_at, source, inconsistency, dropped_members, external_tasks, trees, connections, labels when present); trees, labels and connections are computed from the full view first. Each `store.members[]` keeps `descriptor`, `plan`, `tasks` / `snapshot`, `revision`, `phases`, `coordination` and replaces `journal` and `plan_scoped` (`compactDisplayStore`, `src/todo-store-view.mjs`, pure) with `created_by: {at, agent}\|null` (the plan's creator, `readTodoPlanCreatedBy`; `null` when unknown; `activity.first` is unchanged and is not the creator) and `activity: {first: {at, agent}\|null, last_at, tasks: [{task_id, changed_at, started: {at, agent, session}\|null, added: {at, agent}\|null}]}` (`started` = the last `start` whose `start_mode` is not `historical_import` (`rebind` counts), `session` = that event's `actor.session` or `null`; a task has an entry when it has a journal event **or an add record** (n3); `added` = who added the task and when, below) and `cross_plan_dependencies: [{event_digest, from, to}]` (live only: a `cross_plan_dependency_removed` in any member's chain drops its target). A member the unverified raw read gives (no journal) is returned as it is. Size grows with tasks and live edges, never with notes, evidence, declarations or repeated events. The full read is unchanged (the Lattice gantt reads it); the checkpoint still stores the full view. |
| `lattice todo display read [--json] --open` | CLI (host surface, 2026-11-19, open read) | `{schema:'lattice.todo_display_open_result.v2', ...}` (2026-11-26, C1 of plan lattice-seat-cost-20261126): `--open` implies `--compact` (flags in any order); the compact result of every plan of the working store, with no per-task filter (Owner, 2026-12-29: finished trees leave the working store for the [archive](dfd-store-archive.md), which does the narrowing). `trees` and `connections` are whole; `external_tasks` only those a connection refers to. New top-level `closed: {trees, tasks}`: the finished trees among `trees`. v2 drops what no host reads: each `store.members[]` loses `revision` (the whole desired plan, closed trees included; unverified raw members have none), and a member read verified (it has `tasks`) loses `snapshot` (its task states are `tasks`); an unverified raw member keeps its `snapshot`. New top-level `next_ready`: state `verified` → the list `lattice todo status --json` returns as `next_ready` (`projectTodoStatus` in output mode over the verified view plus the `external_tasks` this read already holds, `displayRead` in `src/todo-cli.mjs`; no second Store verification, no second process); any other state (`unverified`, `last_verified`, `unavailable`) → `null`. Every other v1 field is unchanged; `--compact` (still v1, no `next_ready`) and the local gantt are unchanged. Flow: `readTodoStoreForDisplay` (one verified read) → `displayRead` { `trees`/`connections`/`external_tasks`; `projectTodoStatus(view + external_tasks).next_ready` } → `openDisplayResult` (pure: count closed trees, drop `revision`/`snapshot`, carry `next_ready`). |
| `lattice todo display history [--json] [--limit N] [--before <cursor>]` | CLI (host surface, 2026-11-19, closed history) | `{schema:'lattice.todo_display_history_result.v1', state, verified_at, source, inconsistency, dropped_members, closed: {trees, tasks}, tasks: [{tree_id, plan_key, task_id, title, lane, phase_id, parent_task_id, design_memo, done_condition, status, done_at, finished_at, activity: {changed_at, started}}], next_cursor}`: the same envelope and state rules as `display read`; only tasks of closed trees (`finished >= total`, `closedDisplayHistory`, `src/todo-store-view.mjs`, pure, over the full view and `projectTodoTrees`). Order: `finished_at` newest first (none last), then `plan_key`, `task_id` ascending; `finished_at` = `done_at` of a done task, else the task's latest journal event. `--limit` default 50, clamped to 500; `--before` takes a previous `next_cursor` (opaque `h1.<base64url>`) and returns the tasks after it; `next_cursor` is null on the last page; a cursor that does not parse (or a limit that is not a positive integer) is `INVALID_ARGUMENTS`. A page never holds more than the limit. |
| `lattice todo display source [--json]` | CLI (host surface) | the `source` object as printed by `readTodoStoreDisplaySource`; its only refusal is the probe's typed `STORE_INCONSISTENT` (exit 1) for an unenumerable manifest of an existing Store; no Store yet exits 0. A host polls this and runs `display read` only when it changes. |
| `readStoreStableWith(options, reader)` | private | the existing bounded publication-window retry loop, extracted unchanged; `readTodoStoreStable` uses it with `readTodoStore`, the display with the non-recovering `readTodoStoreView` |
| `displayStoreView(store)` | private | serializable view (no deep copy since s5; the strict read is private to the call and holds JSON data only): `schema:'lattice.todo_store_read.v1'`, `project_id`, `manifest`, `members:[{descriptor, plan, revision, journal:{events}, plan_scoped:{ref, events}, snapshot, tasks, phases, coordination, snapshot_stale}]` — the existing read model minus `journal.segments`, `journal.activeBytes`, `plan_scoped.activeBytes`, so existing renderers accept it unchanged |
| `observeDisplaySource(repoRoot)` | private | raw manifest + per-member raw metadata; shared by the probe and the unverified result |
| `readDisplayCheckpoint` / `publishDisplayCheckpoint` | private | checkpoint validation and atomic publication; the store is serialized once (the digest covers the same text without `checkpoint_digest`, the file adds it last) |
| `displayCheckpointHeadMatches` / `publishDisplayCheckpointHead` | private | s5: the head file beside the checkpoint, see [Re-read cost](#re-read-cost-verified-read-receipts-and-the-checkpoint-head-s5-2026-11-26) |
| `AcceptedKeys` (`src/todo-verified-receipts.mjs`) | private to Store | s5: the bounded, derived, cross-process memory of validated bytes behind `acceptedSegments` / `acceptedArtifacts`, see the same section |

### No Store yet (display-uninit, 2026-11-12)

Found in the 0.94.0 production check: on a project with no Store, `display source`
exited 1 `STORE_INCONSISTENT/artifact_missing` and `display read` returned
`unavailable` with that inconsistency, while `todo show` says `STORE_UNINITIALIZED`.
Both now use the [No Store yet](dfd-plan-create.md#no-store-yet-is-uninitialized-not-inconsistent-anchor-uninit-2026-11-12)
classification (`isUninitializedTodoStore`): the strict read (`readStoreStableWith`)
and `readRawManifest` raise `STORE_UNINITIALIZED/store_uninitialized {ref:.lattice/todo,
next_action:'lattice plan create --template --json'}` instead of `artifact_missing`.

| Entry | No Store yet | Store present, manifest absent |
|---|---|---|
| `display read` | exit 0, the existing 4th state: `state:'unavailable'` (or `last_verified` when a valid attributable checkpoint remains), `inconsistency:{code:'STORE_UNINITIALIZED', detail:{reason:'store_uninitialized', ref:'.lattice/todo', next_action}}` | unchanged: `inconsistency` `STORE_INCONSISTENT/artifact_missing` |
| `display source` | exit 0, the source of an empty project: `project_id:null, manifest_digest:null, members:[], diagnostics:[{plan_key:null, field:'manifest', code:'STORE_UNINITIALIZED', reason:'store_uninitialized'}]` | unchanged: exit 1 `STORE_INCONSISTENT/artifact_missing` |

The local gantt page for this state (`emptyStateHtml`, `src/todo-gantt-display.mjs`) says that no plan exists yet and shows the Store's `next_action` as the first step, instead of the code/reason as a fault; the code/reason stay on the page in small print. With no project id registered, `startTodoGanttDisplayLive` names the route after the repository directory (`unregisteredProjectId`), and uses `unregistered-project` only when the directory name cannot be a project id.

Why source answers instead of refusing: read keeps "a state, never a refusal", so the
probe reports the same observation the same way it reports any unreadable field
(null plus one diagnostic). The token is stable while nothing exists and changes when
`plan create` publishes a manifest, so the poller full-reads once and then waits for
that change. No state is added and nothing is written: no `.lattice` directory or
checkpoint is created for a project that has none.

`source` (`schema:'lattice.todo_store_display_source.v1'`):
`{schema, repository_identity, project_id, manifest_digest, members:[{plan_key,
active_plan_version, plan_digest, topology_digest, lifecycle_head, plan_scoped_head}],
diagnostics:[{plan_key, field, code, reason}]}`; members sorted by plan_key.
`repository_identity` is the sha256 of the canonical (realpath) repository root,
so no host path is published. Verified source is taken from the validated store
(`diagnostics:[]`); observed source reads raw `manifest.json`, each member's raw
`plan.json` `plan_digest`, and the last line of `journal/active.jsonl` and of
`plan-scoped.jsonl` (`event_digest`; absent plan-scoped file = null, no diagnostic).
An unreadable field is null plus one `diagnostics` entry; it never fails the probe.
An untyped fault on a member field is recorded the same way with
`STORE_READ_FAULT`/`unexpected_error` (see below). Only an unenumerable manifest
fails the probe, with typed `STORE_INCONSISTENT`.

Checkpoint file (`schema:'lattice.todo_store_display_checkpoint.v1'`):
`{schema, verified_at, source, store, checkpoint_digest}`; `checkpoint_digest` is the
sha256 of the JSON text of the same object without that field. Valid = bounded
size (64 MiB), regular non-symlink file at its own realpath, exact keys, strict
timestamp, matching digest, `source.repository_identity` equal to the current
repository, and `source.project_id` = `store.project_id`. Whenever a current raw
manifest `project_id` is readable it must equal that too. When none is readable
(unreadable manifest or non-string `project_id`; `project_id` has no other source),
repository identity plus the other checks attribute the checkpoint: it lives in
this repository's own `.lattice` (one store per repository). An
invalid checkpoint counts as absent; it is never deleted or rewritten by a read.
Publication creates `.lattice/generated/store-display/` only under a real,
non-symlink `.lattice`, refuses symlinked or aliased directories, then uses the
existing temp+fsync+rename writer. A publication failure is reported with
`process.emitWarning` code `LATTICE_STORE_DISPLAY_CHECKPOINT_PUBLICATION_FAILED`
and does not change the verified result.

Raw member reads use the existing `.lattice/todo` containment/alias check and the
snapshot size limit, then UTF-8 + `JSON.parse` only. A raw member is
`{descriptor, plan, snapshot}`: `plan` is the member's `plan_ref` file read by the
same raw rules (plans are immutable per version, so it adds no consistency claim);
display uses its titles/lanes/edges when present. A member whose snapshot is
unreadable is dropped as `{plan_key, snapshot_ref, code, reason}`; a readable
snapshot with an unreadable plan keeps the member with `plan:null` and names only
the plan as `{plan_key, plan_ref, code, reason}`. Non-string fields become null.
Every strict-attempt failure degrades; nothing thrown by the strict read reaches the
caller. A `TodoStoreError` keeps its `{code, detail}`; any other error becomes
`{code:'STORE_READ_FAULT', detail:{reason:'unexpected_error'}}`, and the original
error (with stack) goes server-side only through `process.emitWarning` code
`LATTICE_STORE_DISPLAY_READ_FAULT`. The same rule applies on the raw path: an
untyped error on the raw manifest counts as an unreadable manifest, and one on a
member drops that member (or nulls its plan / source field) with
`STORE_READ_FAULT`/`unexpected_error`. Public results never carry the stack.

## Public function and result

Store export: `readTodoStoreForDisplay({repoRoot})`. It accepts no writer
capability, forWrite option or stale-binding flag and never invokes recovery or
publishes canonical Store files. It returns:

`{state:verified|unverified|last_verified|unavailable,store,verified_at,source,inconsistency,dropped_members}`

Store returns exactly one state in this order; display never reorders it:

1. Strict success returns `verified`, the complete current verified view.
2. Strict failure and at least one current member snapshot readable as raw JSON
   returns `unverified`, even when a valid checkpoint exists.
3. No current member snapshot readable, but a valid attributable checkpoint
   exists, returns `last_verified`.
4. Neither current member data nor a valid checkpoint is readable: `unavailable`.

`verified_at` is the strict observation-start timestamp for verified, the original
checkpoint timestamp for last_verified, and null for unverified/unavailable.
`inconsistency` is null on strict success; otherwise it preserves the original
current `{code,detail:{reason,...}}`. `dropped_members` is an array naming each
unreadable/unparsable current member by plan_key, snapshot_ref and typed
code/reason; unverified omits only those members, preserving readable neighbors.
It is empty when no current member was dropped. Checkpoint selection never turns
unreadable members into fictitious current members.

The unverified `store` is a state-discriminated raw display value:
`{project_id,manifest,members:[{descriptor,plan,snapshot}]}`. Values come from the
current manifest and parsed member plan/snapshot JSON, not replay or a merged graph.
Consumers read raw snapshot tasks/phases where present and tolerate absent or
malformed fields; Store does not synthesize Plan meaning or assert schema,
bindings, digest, status or readiness validity. It is never passed to operational
Store APIs. Unavailable has store/verified_at null. A last_verified store retains
the complete verified view shape described below.

For unverified, `source` is the currently observed repository/project/manifest
and per-member source/head metadata, including plan-scoped heads; never the
checkpoint source. Observe metadata for all enumerated members, including dropped
members, with null plus a diagnostic for unreadable fields. These are hints,
not verified bindings. A plan-scoped append while inconsistent changes the current
source and therefore display's source + state + inconsistency.code head token.
Last_verified keeps the checkpoint source; unavailable has source:null. Observed tokens remain separate from
checkpoint source as specified in the cheap connection below.

## Verified checkpoint identity and serialization

The single derived checkpoint is project-local:
`.lattice/generated/store-display/last-verified.json`. It is outside authoritative
todo membership and must never be read by a writer, verifier, dispatcher or
recovery path. Store owns path safety, schema/digest validation and atomic
publication; the display consumer does not write this artifact.

The checkpoint wraps one complete serializable Store display view, verified_at,
source bindings and a self digest. Data fields are manifest/project identity and
all active members' descriptors, plans, revisions, projected tasks/phases,
coordination, lifecycle events, plan-scoped events and derived snapshot data.
Implementation-only file bytes (activeBytes/segment bytes), lock capabilities and
process caches are excluded. Relative artifact refs may remain data. The same
read-only data shape is used on verified and last_verified results; the display
row must consume these documented fields rather than internal byte buffers.
Do not independently re-project Plan meaning inside this Store serializer.

`source` binds the canonical repository identity and project_id, manifest_digest,
and for each sorted plan_key the active version, plan/topology digests, lifecycle
head and plan-scoped head (null for an empty chain). The cache stores a repository
identity digest, not an absolute host path for publication. Repository identity
must match before a retained checkpoint is attributed to the request; a readable
current project_id must also match. A mismatch prevents use of that checkpoint;
current raw data is still attempted. A copied checkpoint is never accepted for another
repository/project. Source tokens identify the observed version; they do not
claim that a prior view is the latest current state.

Plan-scoped appends do not alter manifest_digest. A manifest-only cache hit cannot
justify verified freshness; every successful current result must validate the
complete strict raw view and its source heads. A checkpoint is persisted only
after that validation, as one unit, and only when its source differs from the
source in the retained valid checkpoint (absence/invalidity counts as no matching
source). Unchanged source preserves checkpoint bytes and its timestamp; the
current verified response may carry the new observation timestamp. Never assemble
a checkpoint from individually cached current member snapshots. Stamp verified_at
at observation start, not completion: daemon/local readers can race, and an older
source may publish last. The next strict success observes the source difference
and republishes it; no stronger source-version ordering is claimed.

## Re-read cost: verified-read receipts and the checkpoint head (s5, 2026-11-26)

Harm (bellteam copy, 2026-11-26): one verified read cost 1.3 s (`todo status`) to 1.8-2.1 s (`display read --open`) at ~170% CPU in
a fresh process every time, and BellTeam reads again after every change of a busy chart. Profile: per-event validation of sealed
bytes (29.4k plan-scoped events + a 2.1 MB genesis, each re-hashed) 0.53 s; reading and re-digesting the 37.8 MB checkpoint only to
compare its source 0.25 s; the display deep copy 0.19 s; plan/revision/snapshot parse 0.23 s; `replay` 0.12 s (a scan of the genesis
migration per task, quadratic). Contract: a read after a change costs in proportion to the bytes that changed; nothing is shown
verified that this code did not validate over these exact bytes.

| Step / owner | Input and decision | Output / failure and automatic exit |
|---|---|---|
| Store, receipts attach (start of `readTodoStoreView`, not for `todo verify`) | Read `.lattice/generated/store-verified/receipts.json` once per process: schema, fingerprint of the validator code (package version + the Store implementation modules listed in [dfd-store-read-perf.md](dfd-store-read-perf.md)), `keys_digest`, at most 16,384 keys of 512 bytes, file at most 4 MiB, regular non-symlink | Valid: its keys join the in-process sets. Missing, unreadable, oversized, wrong fingerprint or digest, wrong shape: **a cache miss**; the read validates in full as before. Never a failure, never a stop. |
| Store, parse (`parseJournalSegment`, `parseCanonicalJsonLine`) | The key is the sha256 of the bytes just read (plus mode and, for artifacts, the ref) | Hit: JSON is parsed and the canonical/schema/self-digest checks are skipped. Miss: validated, then the key is added. Changed bytes have another key, so they are always validated. Failures are never remembered. |
| Store, receipts persist (end of a successful `readTodoStoreView`) | Only when a key was added | Write the most recent 16,384 keys with temp + rename, no fsync, only under a real non-symlink `.lattice/generated`; any failure is ignored (the next read validates and tries again). Derived: no writer, verifier or recovery reads it for anything but this skip. |
| Store, checkpoint head (`readTodoStoreForDisplay`) | `last-verified.head.json` = `{schema, source_digest, size, mtime_ms}`: the source the checkpoint holds and its file identity | Head matches the fresh source and the checkpoint file still has that size and mtime: nothing is read or written. No head, another source, or another writer touched the file: compare the checkpoint as before, republish only if its source differs, then write the head. |

`todo verify` (`verifyHistory`) neither loads nor writes receipts. A receipt file proves no more than the in-process memory did
(w4): validation is a pure function of the bytes and the code; the new part is that the memory survives the process. Hashing every
byte stays in the read, so a flipped bit is still found. After the change the remaining per-read cost is reading, hashing and
parsing the files, replay, and the projections; the checkpoint rewrite (37.8 MB on bellteam: one serialization, digest, write with
fsync) happens only when the source changed.

The head also answers "another source": when it still describes the checkpoint file on disk but names a different source
digest, the checkpoint is replaced without being read back. Only a head that does not describe the file (absent,
damaged, or the file changed by another writer) makes the read open and compare the checkpoint.

## Current raw-member read

The raw path belongs to public `readTodoStoreForDisplay`, in the same export
family as `readTodoStoreDisplaySource`; consumers never reach Store internals.
After strict failure it reads the current manifest and each listed snapshot
independently. It uses bounded filesystem reads, JSON parsing and existing path
containment/alias checks to prevent secret exposure or wrong-target reads. These
I/O protections do not invoke Store schema/digest/replay/merged-graph validation.
There is no lock, recovery, writer, canonical publication or strict-validation
side effect on this raw path. Never use readTodoStore's recovering entry here.

"Current members" means only entries enumerable from the manifest read for this
attempt. If that manifest is unreadable, unparsable or cannot enumerate members,
no current members can be selected; retain the manifest diagnostic and proceed
to checkpoint selection. Do not scan directories, use checkpoint membership as
current, or invent a last-readable-manifest cache. A bad member alone is dropped
and named, not a reason to discard readable members. Here "readable" means a
snapshot whose bytes can be read and parsed as JSON, not semantic validity.

Unverified never writes/replaces the checkpoint, never stamps verified_at and
never becomes verification evidence. Missing current data is an observation,
not a refusal or a latched state. On the next poll that reads current member
bytes, last_verified/unavailable changes to unverified (or verified if strict
read succeeds) without manual action. Raw reads use the same full-read memo and
about30-second revalidation ceiling as the connected display row; unchanged
source reuses the result, including unverified, and adds no extra read loop.
The bounded revalidation retries manifest and member reads even after same-head
readability repairs, with no manual unlock or unbounded memo retention.

## Cheap change-detection connection

Store also exports `readTodoStoreDisplaySource({repoRoot})`, returning
the same source fields as the full result (repository/project identity, manifest
digest, sorted member version/plan/topology digests and lifecycle/plan-scoped
heads). It reads only source/head metadata, with path/format safety, without
chain replay, hash verification, graph validation, snapshots or recovery. These
values are unverified observations used only as invalidation hints. The display
never publishes them, labels freshness from them or supplies them to a writer.
If the source cannot be read/parsed, the probe fails and display obtains the
actual typed result from the full display reader.

The poller memoizes the token observed for the last full-read attempt separately
from result.source: last_verified returns an older checkpoint source and
unverified returns current observed source; unavailable returns null. Comparing polls to either would cause full reads every
500 ms during degradation. An unchanged observed token reuses the typed result,
including unverified and other degraded results. Initial/change/probe-failure observations trigger a
full read; persistent unchanged probe failure must not become a 500-ms full-read
loop. A bounded full revalidation ceiling of about30 seconds applies even when
heads do not change, providing exit for same-head repairs or missed hints. If the
probe recovers, trigger the full read again. A change during a full-read attempt
leaves the memo invalidated for the next poll. Share in-flight/memo work per
project across clients.

Checkpoint publication still depends on the fully validated result source, not
on the probe. This cheap export ships in the same unit as the daemon switch;
shipping a full graph read per daemon poll until a later optimization is not
within this contract. Expected work is source/head metadata per active member
rather than full history/graph verification; no benchmark is claimed by this
design. Display's live head must bind verified source + state + inconsistency
code; that rendering/notification digest remains display-owned.

## A read that meets a write

### Publication-window functions

```mermaid
flowchart LR
  display["readTodoStoreForDisplay"] --> stable["readStoreStableWith (acceptTail)"]
  readonly["readTodoStoreReadOnly"] --> stable
  stable --> view["readTodoStoreView / readMember"]
  locked["readTodoStoreLocked (recovery)"] --> view
  append["appendTodoEvent"] --> journal["journal, then snapshot, then manifest"]
```

### Publication-window data flow

```mermaid
flowchart TD
  manifest[("manifest head H")] --> judge{"journal tail = H?"}
  journal[("journal")] --> judge
  judge -->|yes| verified["verified member"]
  judge -->|"no, H is inside the journal, non-writing read"| tail["verified through the tail, not memoized, nothing written"]
  judge -->|"no, H is inside the journal, locked recovery"| move["move manifest head and write it"]
  judge -->|"H not in the journal"| fault["manifest_journal_head_mismatch"]
```

### Publication-window states

```mermaid
stateDiagram-v2
  [*] --> published : manifest head = journal tail
  published --> ahead : event appended to the journal
  ahead --> published : manifest published by the writer
  ahead --> published : writer crashed, next locked writer recovers
```

## Function/data flow and recovery transitions

| Step / owner | Input and decision | Output / failure and automatic exit |
|---|---|---|
| Store strict display read | Resolve requested repository; use a stable raw read with existing identity/hash/replay/full merged-graph checks and named publication-window retry bounds | No canonical writes, lock reclaim or recovery. A typed current failure goes to current raw-member selection, then checkpoint selection; strict validation is never waived. |
| Store strict read, write being published | A writer appends the lifecycle event to the journal before it publishes the manifest. A non-writing read (display, `readTodoStoreReadOnly`) accepts a manifest head the journal holds and reads through to the journal tail; the event is committed once it is in the journal | Verified, with the newer events and the on-disk `manifest_digest`; nothing written, no lock, the member is not memoized or cached. A crash between journal and manifest reads the same way until the next locked writer moves the manifest. A head the journal does not hold stays `manifest_journal_head_mismatch`. |
| Store checkpoint publication | Serialize the complete verified view and bound source metadata; validate the checkpoint; atomically publish only if source differs from the retained valid checkpoint | Return verified and inconsistency:null. No intermediate or partial checkpoint may replace the previous one. |
| Checkpoint write failure | Current view already passed strict validation | Preserve current verified result and prior checkpoint bytes; report a typed checkpoint-publication diagnostic through existing reporting. Do not turn a healthy current read into HTTP500. The next strict success retries derived publication. |
| Any strict read failure (typed, or untyped as STORE_READ_FAULT) | Public display reader attempts current manifest member snapshots raw, without Store validation, lock, recovery or writer | At least one readable member returns unverified with current observed source, original inconsistency and named dropped_members, even if a checkpoint exists; verified_at is null and checkpoint bytes are untouched. |
| No current member readable (including unreadable manifest) | Read retained checkpoint and validate schema/self digest/repository identity, plus project identity when a current project_id is readable | Valid checkpoint returns last_verified with its original verified_at/source plus the current typed inconsistency. No checkpoint yields unavailable; store/verified_at null and diagnostics retained. |
| Missing/invalid/unsafe/wrong-target checkpoint | Do not attribute wrong-target data to the request or overwrite existing bytes | Current raw data still wins when readable. Otherwise return unavailable as the present observation; next poll retries current raw reads and leaves automatically when member bytes become readable. |
| Subsequent strict success | Full current graph and source bindings validate again | unverified/last_verified/unavailable → verified, refresh checkpoint and clear current inconsistency automatically. No manual unlock or canonical recovery is required by this display state. |
| Display connection / Snow White | Consume exactly the Store-selected state, store, verified_at, source, inconsistency and dropped_members | Display owns unverified/current diagnostic and last_verified banners, no-data diagnostics, public diagnostic selection and HTTP/SSE behavior. It must not convert a typed Store display result into HTTP500 or authorize mutations from it. |

There is currently no durable globally verified checkpoint. Before the first
successful strict read, the reader cannot promise a pre-incident historical view.
Until strict success seeds one, readable current snapshots are shown as unverified,
not fabricated as a historically verified checkpoint.

## Changed-range verification

Cover complete verified publication and unchanged-source no-write; the exact
four-state precedence, including raw current data before an existing checkpoint;
unverified never publishing checkpoint/stamping verified_at; per-member
unreadable/unparsable drops preserving readable neighbors; unreadable manifest
meaning no enumerable current members (last_verified via repository identity with a
checkpoint, unavailable without, typed STORE_INCONSISTENT from the probe); an
untyped strict-read error degrading instead of throwing; zero readable members with/without a
checkpoint; next full-read poll leaving last_verified/unavailable when member bytes become
readable, including same-head repairs within the bounded revalidation ceiling; current source plan-scoped head changes while inconsistent;
plan-scoped-only head change; checkpoint persistence across restart; absent,
corrupt and wrong-target checkpoint; publication failure retaining current view
and previous bytes; next strict success clearing the diagnostic; zero canonical
mutations/recovery on this entry; and strict writer/reader behavior unchanged.
Store tests (`test/todo-store-display-read.test.mjs`) cover this row and the cheap
token/no-recovery contract. Display tests cover the connected renderer row,
including degraded+unchanged observed token memoization and bounded full
revalidation. DFD, function map, implementation and checks ship in one diff.

## Who added a task (`added`, n3, 2026-11-28)

Plan lattice-connect-rejudge-20261128, task n3 (Alice). Owner ruling via Tronie/Delta: the Bot that **added** an Owner-lane task files the Approval Box request, so a host must read who added each task. Contract (named by Snow White, told to Flora):
every entry of a member's `activity.tasks[]` in `todo display read --compact` and `--open` carries `added: {at, agent} | null`; `todo show` carries the same fact as `task.added`.

| Step | Owner | Input | Output | Failure |
|---|---|---|---|---|
| `readTodoTaskAdded({repoRoot, member})` | Store (Ludmila; the Store contract row above owns it: the walk along `predecessor_plan_digest`, the derived cache under `.lattice/generated/store-task-added/`, its failure rules) | the member's active plan | `Map<task_id, {at, agent}>`; a task that came with the first version carries that version's `plan_genesis` (the plan creator); no entry only when a version is unreadable | never throws; the first read after deploy pays the cold walk once per plan (c3 warm-up), later reads are one genesis |
| `readTodoPlanCreatedBy({repoRoot, member})` | Store (Ludmila; the Store contract row above owns it) | the member's active plan | `{at, agent}` of the first version's `plan_genesis`, or `null` | never throws; `null` when v1 has no `plan_genesis` or the chain cannot reach v1; consumers (Plan's compact/open read `created_by`, BellTeam's phase-close nudge) never fall back to a worker's first event |
| `displayRead` (todo-cli) | Plan/lifecycle | the verified view's members | reads the map per member (and `readTodoPlanCreatedBy` per member, s1/p1) and passes `addedByPlan` and `createdByPlan` to `compactDisplayStore(store, {addedByPlan, createdByPlan})`, which sets each verified member's `created_by` (kept whole by `openDisplayResult`); an unverified raw member (no journal) is left as it is, no `added` | a failed read is the empty map (`added: null`), never a refusal of the display |
| `compactDisplayStore` / `journalActivity` (pure) | Plan/lifecycle | journal events, the member's `added` map, the plan's task list | every task with a journal event **or** an add record gets an entry `{task_id, changed_at, started, added}` (`started` skips `historical_import` starts); a task with an add record and no event has `changed_at = added.at`, `started: null`; `added` is the map's value or `null` | none (pure) |
| `openDisplayResult` | Plan/lifecycle | as before | passes `activity` through; `added` rides unchanged | none |
| `todo show` (`todoDetail`) | Plan/lifecycle | the same map for the shown task | `task.added` = the value or `null` | a failed read is `null` |

`added: null` means the read could not name the adder (an unreadable retained version); a task that came with plan create carries the plan creator (the first version's `plan_genesis` actor, a1). `activity.first` is **not** the adder: it is the first event of the **current** plan version, which after a `todo add` is the adder of that revision (Flora checked this on 0.115.0, 2026-11-28); a host reads `added.agent` only. The closed-tree history
(`closedDisplayHistory`) is unchanged. `changed_at` of a no-event task is its add time, so the entry sorts with other changes; `activity.last_at` still means the last journal event.

Verification: a `todo add` by agent X shows `added.agent = X` in the compact and the open read and in `todo show`, also after two later revisions (carry); a plan-create task shows its creator; a task added with no later event is listed in `activity.tasks`; a rename by revision keeps the record; notes written later do not change the result.
