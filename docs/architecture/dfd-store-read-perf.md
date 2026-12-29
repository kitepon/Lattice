# Store Read Performance & Per-Command Store Reuse

Status: IMPLEMENTED (Store half); AUDITED (Eternity `CONDITIONAL_PASS`, SW-1..SW-4 incorporated; plan `bug-lattice-read-perf-01371-20261229`, target release `@quolu/lattice@0.137.1`).
Owners: Store (`src/todo-store-*.mjs`, `src/todo-verified-receipts.mjs`) — Ludmilla (`bot-d93014d1`); Plan/lifecycle CLI (`src/todo-cli*.mjs`, `src/todo-wait-graph.mjs`, `src/todo-function-split.mjs`) — Alice (`bot-97f2d937`); Coordinator & benchmark acceptance — Snow White (`bot-fc291ae4`).

## Primary Evidence (Root Cause)

Enikk (`bot-28823ede`) profiled `@quolu/lattice@0.137.0` on exact copies of the live `bellteam` chart (810 plans, 9,564 tasks, 23 open plans):

- `todo done`: **31,951 ms** (810 plans; 9 full `readTodoStoreView` passes in one process = 26,989 ms CPU) vs **579 ms** (23 open plans only) — 55x difference.
- `todo note`: **3,066 ms** (1 pass) vs **254 ms**; `todo show`: **3,617–4,352 ms** vs **235–263 ms**; `session-context`: **4,882 ms** vs **309 ms**; `charts source`: **2,094 ms** vs **271 ms**.

Code trace (`src/todo-store-read.mjs`, `src/todo-store-journal.mjs`, `src/todo-verified-receipts.mjs`, `src/todo-cli*.mjs`) confirms four compounding causes:

1. **Per-command repeated Store reads (Plan CLI)**: One write (`todo done`) calls `readTodoStore` / `readTodoStoreReadOnly` 7–9 times in one process (`openNoticeView` before, `mutateUnlessUnchanged`, `checkDoneNote`, `splitDoneGate`, `mutate` external tasks, `appendTodoEvent` locked read, `causeFields`, `withNotices` after, `updateWaitGraphAfterCommit`, `withWaiters`).
2. **`acceptedKeys` LRU thrashing (Store)**: `TODO_RECEIPTS` (`src/todo-verified-receipts.mjs`) caps `MAX_KEYS = 1024`, whereas 810 plans touch ~3,500–4,000 artifacts (`plan.json`, `journal`, `revision.json`, `snapshot.json`, `plan-scoped`). Every pass evicts its own keys, causing 0% receipt hit rate, full schema re-validation on every file, and rewriting `receipts.json` every command.
3. **Unnecessary snapshot canonicalization & serial I/O (Store)**: `readSnapshotArtifact` defaults to `canonical: true` even when `verifyHistory` is `false`, running `canonicalizeTodoArtifact` on all 810 snapshots every read; `readTodoStoreView` loops serially over `manifest.members` and calls `realpath(repoRoot)` on every artifact (~4,000+ redundant syscalls/pass).
4. **Full re-parse & replay of unchanged closed plans every process (Store)**: Every cold CLI invocation re-reads, hashes, JSON-parses, replays, and projects phases for all 787 finished, immutable plans, scaling linearly forever with chart history.

## Contracted Ports & Boundaries

No public CLI schema, exit code, Store canonical on-disk format, or Store facade export name changes.

| Module (Owner) | Owned Files | Public / Internal Contract |
|---|---|---|
| `store` (Ludmilla, `bot-d93014d1`) | `src/todo-store-read.mjs`, `src/todo-store-journal.mjs`, `src/todo-verified-receipts.mjs`, `src/todo-store-write.mjs` (plus optional internal helper `src/todo-store-read-cache.mjs` if needed, listed in `docs/architecture/modules/store/module.json`) | Keeps `readTodoStore`, `readTodoStoreView`, `readTodoStoreLocked`, `readTodoStoreStable`, `readTodoStoreReadOnly` signatures and `lattice.todo_store_read.v1` return shape identical. Owns the in-process member memo and the derived cross-process closed-member cache under `.lattice/generated/store-read-cache/`. |
| `plan` (Alice, `bot-97f2d937`) | `src/todo-cli.mjs`, `src/todo-cli-mutate.mjs`, `src/todo-cli-notices.mjs`, `src/todo-cli-waiters.mjs`, `src/todo-wait-graph.mjs`, `src/todo-function-split.mjs`, `src/todo-cli-start.mjs` | Consumes Store only through `readTodoStore` / `readTodoStoreReadOnly`. Passes already-read `store` across pre-write helpers and across post-write helpers within one CLI invocation; never crosses the write boundary with a pre-write `store`. |

## Data-Flow Diagram

### Part 1: Store Read Path (`readTodoStoreView`)

```mermaid
flowchart TD
  Caller["Caller (CLI / Runtime / Display / Verify)"] --> ReadEntry["readTodoStore / readTodoStoreLocked / readTodoStoreReadOnly"]
  ReadEntry --> View["readTodoStoreView(options)"]
  View --> RootCheck["1. Resolve canonicalRepoRoot once; check cutover barrier & cross-plan import recovery; read manifest.json"]
  RootCheck --> VerifyBranch{"verifyHistory === true?"}
  VerifyBranch -- "Yes (todo verify)" --> FullPath["Bypass all caches: readArtifact(canonical:true), readJournal(verify:true), readSnapshotArtifact(canonical:true), replay, projectPhaseStates"]
  VerifyBranch -- "No (normal / forWrite)" --> LoadCaches["Attach acceptedKeys (MAX_KEYS=16384) & load derived closed-member cache (.lattice/generated/store-read-cache/closed.json.gz) if not yet loaded"]
  LoadCaches --> MemberLoop["Bounded parallel over manifest.members (concurrency 16)"]
  MemberLoop --> StatCheck["Compute member identity: descriptor tuple + lstat(plan, journal, sealed dir, snapshot, plan_scoped, plan_scoped_sealed dir)"]
  StatCheck --> InProcHit{"In-process member memo hit?\n(and mode compatible: write>=read)"}
  InProcHit -- "Yes" --> ReuseMember["Reuse validated member object (0 disk reads, 0 parse, 0 replay)"]
  InProcHit -- "No" --> DerivedHit{"Cross-process closed-member cache hit?\n(fingerprint + descriptor + all lstat identities match, write_verified=true, snapshot_stale=false)"}
  DerivedHit -- "Yes" --> HydrateClosed["Hydrate closed member from derived cache (0 artifact reads, 0 parse, 0 replay)"]
  DerivedHit -- "No" --> FastRead["Fast read: canonical:false on plan/revision/snapshot, acceptedKeys skip re-validation, replay (with structural verifiers if forWrite), projectPhaseStates, plan_scoped, plan_created_at"]
  FastRead --> PopulateMemo["Store in in-process member memo (if !recovery && !snapshot_stale); mark closed candidate for derived cache if closed && write_verified && size<=256KiB"]
  HydrateClosed --> PopulateMemo
  ReuseMember --> MergeGraph["validateMergedGraph(loaded, projectTodoCrossPlanDependencies(loaded))"]
  PopulateMemo --> MergeGraph
  FullPath --> MergeGraph
  MergeGraph --> PersistCheck{"persistReceipts !== false\nand dirty?"}
  PersistCheck -- "Yes" --> PersistDerived["Best-effort atomicWrite receipts.json & closed.json.gz under realpath-checked .lattice/generated/"]
  PersistCheck -- "No" --> ReturnView["Return lattice.todo_store_read.v1"]
  PersistDerived --> ReturnView
```

#### Store Invalidation & Correctness Invariants

1. **Member identity tuple** (used for both in-process member memo and cross-process closed-member cache; SW-3):
   - `validator_fingerprint`: `sha256(packageJson.version + real Store implementation modules)`: `todo-contracts.mjs`, `todo-revision.mjs`, `todo-store-read.mjs`, `todo-store-journal.mjs`, `todo-store-replay.mjs`, `todo-store-evidence.mjs`, `todo-store-retained.mjs`, plus any new read-cache module (Issue #350 split `todo-store.mjs` into re-exports, so `VALIDATOR_MODULES` in `src/todo-verified-receipts.mjs` must hash the real implementation files). Any code change invalidates every derived entry automatically.
   - `descriptor_key`: `plan_key`, `active_plan_version`, `plan_ref`, `journal_ref`, `snapshot_ref`, `topology_digest`, `journal_head_digest`, `active_revision_digest ?? null`.
   - `file_identities` (`lstat({ bigint: true })` → `dev:ino:size:mtimeNs:ctimeNs`, or `-` for `ENOENT`):
     - `plan_ref`
     - `revision.json` (`path.posix.join(path.posix.dirname(descriptor.plan_ref), 'revision.json')`, `'-'` when absent — required for `v2`/`v4` genesis plans and `manifest.v1`)
     - `journal_ref` (and `journal_ref + '.gz'` if absent) + `sealed/` directory identity, and when `sealed/` exists (not `ENOENT`), sorted segment file `lstat` identities inside `sealed/`
     - `snapshot_ref`
     - `plan_scoped` active file (`plan-scoped.jsonl`) + `plan-scoped-sealed/` directory identity, and when `plan-scoped-sealed/` exists (not `ENOENT`), sorted segment file `lstat` identities inside `plan-scoped-sealed/`
   - Any external modification, deletion, in-place edit of a sealed segment, crash-recovery tail advance (`manifest_journal_head_mismatch`), `plan_scoped` append (new `cross_plan_dependency` or coordination mode), or `snapshot.json` tamper changes at least one identity and causes an immediate cache miss → normal full read & recovery.
2. **Closed-member eligibility, buffer safety, and live descriptor binding** (`.lattice/generated/store-read-cache/closed.json.gz`; SW-1 & SW-2):
   - A member is **closed** iff every task in `member.tasks` has status `'done'` or `'retired'`, every declared phase is `accepted` or `closed_unaudited`, and `member.snapshot_stale === false`. A phaseless plan declares no phase: its implicit `terminal-audit` (`gate_ready` until audited) does not keep it out, and a later audit event changes the journal identity.
   - Only closed members whose replay passed `structuralEvidenceVerifier` and `structuralImportSourceVerifier` (validated with them when populating the cache, tagged `write_verified: true`) are persisted in the closed-member cache. This guarantees `readTodoStoreLocked({ forWrite: true })` can safely reuse closed cached members without weakening write-time structural checks.
   - **SW-1 (`plan_scoped.activeBytes` & `journal` buffers on write paths)**:
     - On a hydrated closed member, set `plan_scoped.activeBytes = Buffer.alloc(0)` **ONLY** when `plan-scoped.jsonl` was `ENOENT` (`'-'`) and `plan-scoped-sealed/` is absent; otherwise leave `plan_scoped.activeBytes = undefined` (never fake `Buffer.alloc(0)` for existing files, which would truncate history on write).
     - Provide a Store internal helper (e.g. `ensurePlanScopedBuffers(repoRoot, member)`) that re-reads `member.plan_scoped = await readPlanScopedJournal(repoRoot, member.descriptor.journal_ref, { verify: false })` whenever `member.plan_scoped.activeBytes === undefined`, and call it before staging/writing `plan_scoped` on ANY member in `appendPlanScopedEvent`, `repairCrossPlanBindings`, `applyTodoConnectionChanges`, and `src/todo-store-import.mjs`.
     - Pass `bypassCachePlanKeys` (so full `journal.segments` and `journal.activeBytes` are loaded from disk) for target plan(s) in `appendTodoEvent`, `applyTodoRevision`, `applyTodoRevisionSet`, `applyPhaseTodoRevision`, and `src/todo-store-import.mjs`.
   - **SW-2 (Live `manifest.members[i]` descriptor rebinding & mutation isolation)**:
     - `appendTodoEvent` mutates `member.descriptor.journal_head_digest` relying on `member.descriptor === store.manifest.members[i]`. On BOTH in-process member memo hits and cross-process derived cache hits, return a fresh member envelope bound to the current `manifest.members[i]` `descriptor` (`{ ...cached, descriptor, plan_scoped: { ...cached.plan_scoped, events: [...cached.plan_scoped.events] } }`), and never store a mutated member object back into the memo without fresh file-identity verification.
   - **Size & memory bounds** (protects memory/disk only; exceeding cap = cache miss, never refusal):
     - Per-member serialized size cap: `256 KiB` (oversized closed members like `bellteam-dev-added` are skipped from the derived file and read via the fast `acceptedKeys` + `canonical: false` path).
     - Total derived cache file cap: `16 MiB` uncompressed (`4 MiB` gzipped); only a larger entry gives way to a new one (age-based eviction would rewrite the file on every read of a chart over the cap).
     - `acceptedKeys` (`src/todo-verified-receipts.mjs`): `MAX_KEYS = 16_384`, `MAX_FILE_BYTES = 4 * 1024 * 1024`.
     - In-process member memo LRU cap: `2_048` entries; invalidated for `repoRoot` on any Store write in that process.
3. **Read-only & `persistReceipts: false` guarantee**:
   - When `options.persistReceipts === false` (dashboard, dormant repo monitors), neither `receipts.json` nor `closed.json.gz` is written (read-only consultation only).
   - Cache publication uses `ensureGeneratedDirectory` (realpath + non-symlink containment) and `atomicWrite`. Any I/O error on cache read or write is ignored (fail-open; never fails the Store read).
4. **`readSnapshotArtifact` `canonical` option**:
   - `readSnapshotArtifact(repoRoot, ref, { canonical = true } = {})`: `readTodoStoreView` passes `{ canonical: verifyHistory }`, so normal reads skip `canonicalizeTodoArtifact(snapshot)` while `todo verify` keeps strict canonical verification.

### Part 2: Plan CLI Single-Command Store Reuse

```mermaid
flowchart LR
  CLI["runTodoCli (todo-cli.mjs)"] --> Before["Pre-write: openNoticeView(repoRoot, env)\n(1 read -> before.store)"]
  Before --> Action["action(repoRoot, { store: before?.store ?? null })"]
  Action --> PreHelpers["mutateUnlessUnchanged / checkDoneNote / splitDoneGate / mutate(external) / retireTask / startTask\n(reuse pre-write store; read only if null)"]
  PreHelpers --> Write["appendTodoEvent / Store write under .write.lock\n(fresh locked read inside Store)"]
  Write --> PostMutate["mutate post-write: 1 read max\n(shared by purposeChain & causeFields)"]
  PostMutate --> Notices["withNotices(repoRoot, written, before, env)\n(1 post-write read -> after.store)"]
  Notices --> WaitGraph["updateWaitGraphAfterCommit({ ..., store: after.store })\n(reuses after.store for own chart)"]
  Notices --> Waiters["withWaiters(repoRoot, noticed, env, { store: after.store })\n(reuses after.store)"]
```

#### Plan CLI Freshness Invariants (SW-4)

- **Never cross the write boundary**: `before.store` is strictly pre-write and MUST ONLY be passed to pre-write checks (`unchangedTransition`, `checkDoneNote`, `splitDoneGate`, `readTodoExternalTasks`, `retireTask` pre-check, `startTask` pre-checks).
- **Wait-token ordering (`withNotices -> updateWaitGraphAfterCommit`, SW-4a)**: In `withNotices`, capture `const token = await observeChartWaitToken({ repoRoot })` **BEFORE** calling `openNoticeView(repoRoot, env)`, and pass `{ store: after.store, token }` into `updateWaitGraphAfterCommit` for the own chart slice (so `swapWaitGraphChartSlice` never stamps an older `after.store` slice with a newer concurrent write's token). `touchedProjectIds` on other charts still observe their own token and read those other charts.
- **Post-write reads always observe the committed state (SW-4b)**: After `appendTodoEvent` returns, `mutate` reads at most once for `purposeChain` + `causeFields` (and passes that post-write `store` into `withJoinBriefing` inside `startTask` so `todo start` does not perform a duplicate post-write read), and `withNotices` reads `after = await openNoticeView(repoRoot, env)` once and passes `after.store` into `updateWaitGraphAfterCommit` and into `withWaiters`.
- **Fallback when `before` is null**: If `changesChart(argv)` is false or `openNoticeView` failed (`before === null`), each helper falls back to `await readTodoStore({ repoRoot })` as before. `--commit-store` passes no pre-write store to the action either, because it waits for the write locks first and the helpers must read under them.
- **Unchanged no-op**: If `unchangedTransition` returns early (no write occurred), `withNotices` still runs its normal path safely (and Store's in-process memo serves it in ~1ms).

## State-Transition Table (Derived Closed-Member Cache)

| Current State | Event | Next State | Action / Guarantee |
|---|---|---|---|
| `Cold` | `readTodoStoreView(verifyHistory:true)` | `Cold` | Bypass all caches; full strict verification |
| `Cold` | `readTodoStoreView(normal/forWrite)` + valid cache file | `Loaded` | Parse gzipped cache; check `validator_fingerprint` (mismatch → empty map) |
| `Cold` | `readTodoStoreView(normal/forWrite)` + missing/corrupt/oversized/symlink cache file | `Loaded` (empty) | Fail-open: treat as cache miss, read normally |
| `Loaded` | Member `descriptor` + all `lstat` identities match & not in `bypassCachePlanKeys` | `CacheHit` | Hydrate member without file reads/parse/replay |
| `Loaded` | Any identity mismatch, open member, or in `bypassCachePlanKeys` | `CacheMiss` | Fast read (`acceptedKeys` + `canonical:false`), replay, update in-process memo; stage closed eligible member if `size<=256KiB` |
| `Loaded` | End of `readTodoStoreView` + dirty + `persistReceipts !== false` | `Persisted` | Best-effort `atomicWrite` under realpath-checked `.lattice/generated/store-read-cache/`; write error ignored (fail-open) |
| `Loaded` | End of `readTodoStoreView` + (`!dirty` or `persistReceipts === false`) | `Loaded` | No disk write |
| Any | Store write commits (`appendTodoEvent`, revision, plan-scoped append, etc.) | `Invalidated` | Clear/evict `repoRoot` in-process member memo; next read observes fresh `manifest.json` + `lstat` identities |

## Amendment 2026-12-29: live write cost after 0.137.1

Status: PROPOSED (plan `bug-lattice-live-write-cpu-20261229`). Where this section differs from the text above, this section wins once audited; the implementing change folds it into the sections above.

### Evidence (copy of the live `bellteam` chart: 821 plans, 794 closed; BellTeam module env; CPU profile and per-read trace)

| Command | Wall alone | Wall with 8 concurrent readers | CPU-s alone -> with readers |
|---|---|---|---|
| `todo start` | 6.9-10.3 s | 12.8 s | 9.2 -> 13.6 |
| `todo retract` | 6.4 s | 19.9 s | 8.8 -> 18.4 |
| `todo done` | 9.5 s | not measured | 12.2 |
| `witness declare` | 6.5 s | not measured | 8.7 |
| `todo note` | 1.7-2.1 s | 3.3 s | 3.0 -> 3.9 |

1. Closed members serialize to 67 MB (16 MB of it is `revision`, whose `desired_plan` repeats `plan`). Under the 16 MiB total cap only 613 of 794 fit, so 208 members (181 closed, 27 open) are read in full by every process, and the 181 are stringified in each pass only to be rejected.
2. Every own write drops the whole in-process memo, so the post-write read repeats the same 208 full reads (about 0.9 s).
3. `readTodoExternalTasks` reads every chart named by any external edge. The live chart has 172 edges to 27 charts, but only 3 edges (1 chart) lead to an unfinished task. Each chart is read twice (stable read), 54 reads per view, 1.1-1.7 s.
4. One command builds the readiness graph 6-9 times and the status graph and notices 2-3 times; the wait-graph update parses its 6 MB index twice (0.6-1.0 s).

Control: caps widened and the memo kept, nothing else changed: `note` 1.72 -> 0.96 s, `retract` 6.4 -> 4.2 s. The 0.137.1 benchmark missed all four: its synthetic plans were small, had no revisions and no external edges.

### Changes

| Id | Owner | Change | Kept invariant |
|---|---|---|---|
| L1 | Store | Closed-cache caps: member 16 MiB, total 128 MiB uncompressed, file 32 MiB. An entry omits `revision.desired_plan` when it equals `plan` and hydration restores it. Lines stay as bytes and are decoded only on a hit. A member over a cap leaves a small `too large` entry (plan key, identity), so an unchanged one is not serialized again. | Identity check, fingerprint, fail-open and size bounds as above. A cap is a miss, never a refusal. `verifyHistory` bypasses everything. |
| L2 | Store | A write drops only the memo entries of the plans it wrote; a write that cannot name them drops all, as today. | Every memo hit already re-observes the member identity (descriptor plus `lstat` of every file), so another process's write still misses. The target of a write is still read through `bypassCachePlanKeys`. |
| L3 | Plan | A readiness view reads only the charts of external edges whose waiting (`to`) task is unfinished. A command that shows one task's prerequisites also reads the charts of that task. `todo verify` and the chart audit keep reading all edges. | A finished task has no readiness to compute. After `reopen` the post-write view sees the task unfinished and reads its charts. An unread edge is never reported as missing or unreadable. |
| L4 | Plan | One command computes readiness, status graph and notices once per Store view and passes them on (join briefing, notices, push, wait slice). The wait-graph update answers alerts from the index it just wrote. | SW-4: nothing computed before the write is used after it. The index swap stays under the leaf lock. |

### Data flow of one write

```mermaid
flowchart LR
  Pre["pre-write view (1 Store read)"] --> ExtA["external charts of unfinished edges only (L3)"] --> ProjA["readiness + status + notices, once (L4)"]
  ProjA --> W["locked write; target plan read in full"]
  W --> Evict["drop memo of written plans only (L2)"]
  Evict --> Post["post-write view: unchanged members from memo after identity check"]
  Post --> ProjB["readiness + status + notices, once (L4)"] --> Push["push to waiters"] --> WG["wait graph: swap own slice, answer from the written index"]
```

### State table (deltas)

| State | Event | Next | Guarantee |
|---|---|---|---|
| `Loaded` | closed member over a cap | `Loaded` + `too large` entry | Read in full, not serialized again until its identity changes |
| `Loaded` | `too large` entry with another identity | `CacheMiss` | Judged again from the start |
| Memo filled | own write names its plans | those entries dropped | The others are served only after an identity match |
| Memo filled | own write cannot name its plans | memo empty | As 0.137.1 |
| any | process ends or restarts | `Cold` | The cache file is derived; deleting it costs one slow read |

### Acceptance (on a copy of the live store, never a synthetic one)

- `start`, `done`, `retract`, `declare` and `note` each finish under 5 s wall with 8 concurrent readers (`charts source` x2, `charts list` x2, `todo display read` x2, `session-context`, `todo show`).
- Results equal 0.137.1 on the same copy apart from times, event digests and result digests.

## Guards Check (`SECTION guards`)

- **Zero new refusals or stops**: Every cache check, size cap, fingerprint check, or I/O error fails open to the existing full Store read.
- **Named protections preserved**:
  - Path containment & non-symlink checks on `.lattice/generated/store-read-cache/` prevent wrong-target write / symlink traversal.
  - `verifyHistory: true` bypass preserves `todo verify` integrity verification.
  - `lstat` + `descriptor` + `validator_fingerprint` validation prevents stale reads across concurrent writers or code upgrades.
  - Memory/file caps (`16,384` receipt keys, `256 KiB`/member, `16 MiB` cache, `2,048` in-process LRU) prevent unbounded resource exhaustion with self-exit (eviction → cache miss).

## Verification Plan

1. **Store unit tests (Ludmilla)**:
   - Cache hit on unchanged closed plans (zero `readFile` on closed plan artifacts after warm-up).
   - Cache invalidation on: external `journal` append, `plan_scoped` append (new cross-plan edge / coordination), `snapshot.json` deletion/corruption, `manifest` revision, `validator_fingerprint` change.
   - `verifyHistory: true` (`todo verify`) detects tampered bytes even when warm cache exists.
   - `forWrite: true` + `reopen` on a closed plan succeeds with full buffers (`bypassCachePlanKeys`).
   - `persistReceipts: false` never creates or modifies cache files.
   - `acceptedKeys` holds > 3,500 keys without thrashing.
2. **Plan CLI unit tests (Alice)**:
   - Instrumented `todo done` / `todo start` / `todo retract` verifies pre-write and post-write store reuse without stale post-write reads (notices, wait graph, waiters, causeFields all reflect the committed write).
   - Fallback when `before === null` behaves identically.
3. **Coordinator end-to-end 810-plan A/B benchmark (Snow White)**:
   - Isolated 810-plan (23 open, 9,564 tasks) chart: compare `0.137.0` vs integrated branch for `todo done`, `todo start`, `todo note`, `todo show`, `session-context`, `charts source`. Target: `< 5 s` (aim `< 1 s`) per write.
   - 1 PR + 3-OS native CI (Linux / macOS / Windows) green before merge and `@quolu/lattice@0.137.1` npm publish.
