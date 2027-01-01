# Runtime: hold, commit, recompile and resume

Owner: Lattice Runtime. Read with the [function map](function-map.md) and
[manual start flow](dfd-todo-start.md). Baseline source:
`5bb40eba2988695ea7b7e91bc83632a7803c5801` (0.79.5).
This document records current connections and the proposed recovery/service
boundary for t11. Target rows are not implementation evidence. The
[u03 guard self-exit](#u03-guard-self-exit-implemented) section is implemented
and supersedes older rows where it names them.

## Public contract and state ownership

The device includes the operating AI. Workers/host perform source edits and Git
commits; Runtime observes, binds, stops and authorizes execution. A runtime epoch
pointer commit, a central write-gate commit, a TODO done event and a source Git
commit are four different operations. None substitutes for another.

| State or interface | Sole writer / decision owner | Consumers and exclusion |
|---|---|---|
| Run requests, executor packets, findings, run event chain and epoch bundles under `.lattice/runs/<id>/` | Runtime: front-end/engine, diff observer, multi-epoch store and daemon orchestration | Controllers and CLI consume bound values. TODO Store format and Plan lifecycle meaning stay with their owners. |
| Control events, controller registrations, process/attempt bindings, staged/armed leases and central write gate | Runtime supervisor through control/gate stores | A controller acknowledges its own process state; supervisor independently observes it before granting writes. CLI projections grant no lease. |
| Source commits and accepted transform artifact | Operating AI/worker through Git; seam service performs verified isolated transformation and its commit | Runtime consumes actual tree, checkpoint HEAD and bound transformation result. Runtime does not synthesize source changes or replace a commit with an acknowledgement. |
| TODO plan revision and migration | Plan's `validatePhaseTodoRevision` validates; Store's `applyPhaseTodoRevision` / `createTodoStoreWriter` publish | Daemon bootstrap (composition root) imports those functions and injects `validatePhaseRevision` / `commitPhaseRevision` into `runManagedSupervisorDaemon`. Runtime invokes them with the existing actor record; it does not supply the implementations or edit journal/manifest bytes. |
| Run/adapter exclusion locks | Runtime lock wrapper; shared lock/OS observation is infrastructure | No lock grants task readiness or source-write authorization. Store's todo/note locks are outside this scope. |
| Runtime start-binding exclusion inside Store tree | Runtime owns the meaning of `.lattice/todo/.start-binding.lock` and its transient recovery state | Snow White ruling: retain this exact path in this version, so old/new binaries cannot acquire independent locks. Store owns durable Git path selection and any exclusion correction; retaining the path does not repair the current selection defect below. |
| CLI JSON and shipped bins | Runtime supplies command results; surface formats them | Keep `lattice`, `lattice-mcp`, `lattice-scripted-adapter`, `lattice-work-order-adapter` and current result schemas. |

## Current managed flow and claim-preservation contract

The numbered rows are the runtime data-flow diagram. Claims 7–10 refer to the
owner-supplied excerpt of JP 2026-178950, received 2026-11-07; this is an
engineering trace, with no legal conclusion. Snow White owns the product-wide
claim map. Evidence below names source paths, not newly passed tests.

| ID / owner | Input and read | Decision / output | Persistence and failure / exit |
|---|---|---|---|
| R1 Observe / Runtime | Actual worktree, base SHA, task manifests and current attempt bindings; `captureWorktreeDiff`, `detectCheckpointFindings`, `classifyObservedDiff` | Checkpoint with changed resources, HEAD and digest; compare actual range with predicted own range and other running tasks' ranges **[9]** | Include committed `base..HEAD`, tracked modifications and untracked non-ignored files. A descendant commit is allowed; reset/branch/rebase outside base ancestry is rejected. Worker self-report does not replace observation. |
| R2 Current classification / Runtime | R1 checkpoint and current relevant tasks | Own-range excess is recorded as `undeclared_write` / `prediction_excess`; overlap with another task becomes a pair finding. Resource/state/effect/line witnesses can also produce findings. | Current managed `conflict` rejects fewer than two tasks with `FINDING_NOT_A_CONFLICT`. Single excess is recorded without the singleton hold/replan path. This current behavior does not meet the claim-9/10 target below (Snow White ruling, 2026-11-07). |
| R3 Bind finding and freeze intake / Runtime | Valid finding bound to current run/epoch | Persist `conflict_found` and `intake_frozen` with frozen prefix. Select affected closure from finding task IDs, plan and manifests. **[7,8,10]** | `run conflict` / daemon control validates finding digest and epoch. New dispatch pauses; unrelated running attempts keep their binding and writes. Stale finding does not authorize a new stop. |
| R4 Quiesce selected attempts / Runtime supervisor + controllers | R3 closure, controller registration, packet/lease and frozen event digest | `holdConflict` → `barrierSelected`; direct process observation plus quiescence acknowledgements; append final checkpoints, `hold_decided` and carry witnesses. **[7,8,10]** | Hold receipt is emitted only after requested quiescence. Closure-external running work always continues with its origin binding; a carry witness is recorded when provable and is never a reason to enlarge the hold (u03 C43). Restart/startup/shutdown and unreconstructable process recovery retain their explicit whole-run barrier. |
| R5a Current serial treatment / operating AI + Runtime | R4 finding, `intentional_serial` treatment and current source | `routeConflictTreatment`, serial resource/finding binding and frontier decisions select serialized execution. Current resume uses complete prepare/rebind acknowledgements and central gate commit. | Current `finalizeRecompileActivation` / `isActiveSupervisorGateCommitted` do not require observing the winner's source Git commit before resuming the stopped work. Finding/epoch checks are not source-commit evidence. This is an implementation gap against target R5aT **[7]**, not verified claim-7 completion. |
| R5b Limited seam treatment / seam service, invoked by Runtime | R4 finding, AI-authored concern symbols/path names, task migration and treatment | Stop the related pair; `resolveRuntimeSeam` → `applySeamConflict` → isolated transformation, behavior verification and `commitSeamTransform`; re-observe the transformed source. Limit transformation to elements needed to remove the conflict. **[8]** | Bound accepted transformation and successor base must contain the real change. `verifySeamSplitSuccessor` checks ownership/edge deltas and transformed source, not declarations alone. Failed verification leaves the affected work held for corrected treatment; it is not reported as resumed. |
| R6 Compile affected successor / Runtime consumes Plan + seam public services | Frozen prefix, hold decision, R5 treatment, successor request/base, accepted checkpoints and task migration | Fresh compile; new plan reference/epoch and packets for affected successor work; invalidate held contexts/partial patches/boundary evidence. Continue-set retains origin context/packet/process. **[8,10]** | `recompileNextEpochPlan` calculates invalidation/diff; daemon validates the fresh compiled successor, treatment and migration before staging. Whole plan envelope/version may be republished; only the affected work is stopped/replanned/redispatched. |
| R7 Stage / Runtime with injected Plan/Store callbacks | R6 validated bundle, revision, queue prefix and transaction identity | `stageSuccessorEpoch`; bound pending transaction; publish receipt-bound recompile event batch | Events cannot claim activation yet. Injected `validatePhaseRevision` calls Plan's `validatePhaseTodoRevision`; injected `commitPhaseRevision` calls Store's `applyPhaseTodoRevision` with `createTodoStoreWriter`. Bootstrap supplies both; Runtime invokes them. Replayed event batches match their saved base prefix and transaction. |
| R8 Commit epoch / Runtime | All required successor controller prepare/rebind acknowledgements and validated stage | `commitStagedSuccessorEpoch` publishes successor pointer; controllers observe pointer and return ready acknowledgements | Staged lease is write-disabled. Pointer publication alone cannot resume writes. Persist `epoch-activation-transaction.json` at prepared/pointer-committed boundaries. |
| R9 Commit write authorization / Runtime supervisor | R8 pointer, activation digest, registrations, all ready/release acknowledgements | Persist release barrier, arm staged leases, independently verify all release evidence, atomically commit central gate + control events | `commitWriteGate` is the write-authorization point. Before it, no staged worker may write. Bound recovery completes the same transaction rather than accepting partial release. |
| R10 Resume and accept / Runtime | R9 gate evidence, plan diff and attempt-bound receipt | Append run `intake_resumed`; dispatch affected successor packets; accept source results against their authorized attempt. **[7,8,10]** | Unrelated running attempts keep origin binding; their valid origin receipts can be accepted in a later epoch. Invalidated affected attempts cannot submit stale results. `run resume` reads/project status and does not reauthorize managed writes. |

### Required target paths: t12 implementation handoff

Snow White's technical ruling (2026-11-07) requires these changes in
`t12-runtime-recovery`. This is an implementation obligation, not a description
of working baseline behavior or a legal conclusion.

| Target ID | Input / detection | Stop, transformation and replan | Gate / exit and claim element |
|---|---|---|---|
| R2T **[9: detection, both alternatives]** | R1 actual range exceeds the task's impact range **OR** overlaps another running task's impact range | Both are named runtime-conflict detections. Keep actual resource ranges and task/attempt bindings in the finding. A singleton excess is not rejected for lacking a second task. | Route singleton excess to R3T/R6T; route actual pair conflict to R4/R5aT or R5b. Explicitly replaces current R2's record-only/pair-required split. |
| R3T **[10: group of one or more]** | R2T singleton finding for task A, actual resources and current attempt | Target group is `{A}`. Stop only A and observe its final checkpoint. The existing run-level intake freeze temporarily delays new dispatch; it stops no unrelated running attempt, whose origin binding and writes continue. | Enter R6T. Do not use claim-7/8 pair treatments or invent another task. If subsequent observation discovers a real overlap, identify its actual affected group and use the pair path. |
| R6T **[10: new plan for that group]** | R3T singleton checkpoint, revised task scope/work specification and observed excess resources | Generate a fresh plan for A and reconcile its manifest/context against the actual source; invalidate and redispatch only A. Use a dedicated singleton scope-reconciliation treatment contract, not an `intentional_serial`/`seam_split` request which requires two tasks. | Bound successor staging, pointer/gate commit and attempt-bound resume use R7–R10. Update the versioned treatment/request schema with this path in t12; do not silently add a mode to an old exact schema. |
| R5aT **[7: stop → source commit → resolve → resume]** | Pair finding and selected loser A / winner B; source checkpoint and origin attempt bindings | Keep A stopped while B completes and commits its change to Git. Observe B's changed HEAD, its descendant relation and committed checkpoint against B's origin packet/worktree. Re-observe/reconcile the shared resource and generate the resolved affected successor. | The serial treatment must bind the observed committed checkpoint/HEAD, and Runtime must validate that evidence before authorizing A. Prepare/rebind acknowledgement plus gate commit cannot bypass this source-commit-and-resolution gate. Source commit remains the operating AI/worker's action. |
| R5bT **[8: stop both → limited refactor → resume both]** | Pair finding whose conflict can be removed by a bounded seam transformation | R4 stops the related pair; R5b transforms only required source elements, verifies behavior and commits the real transform; R6 regenerates affected tasks. | R7–R10 require the accepted transformation in successor base before both affected successors resume. Preserve the baseline limited-transform path while repairing its connections. |

R5aT's winner must be able to commit while the loser remains stopped. If the
existing common barrier first quiesces both, only the winner may be reauthorized
for that step; a shared gate must not accidentally release the loser. Commit
observation must cover the source change being accepted, not merely an unrelated
HEAD advance. t12 must demonstrate the complete ordering with a real Git commit.

These are public behavior changes in t12: managed `conflict` narrows the existing
`FINDING_NOT_A_CONFLICT` refusal by accepting singleton excess, so its release
notes must name that change. Redirecting pull `acceptFindings` / `ownScopeGrowth`
from record-only acceptance to R3T/R6T changes the relevant part of
[ADR 0158](../adr/0158-planned-boundaries-are-predictions-and-runtime-recovery-is-target-scoped.md).
t12 must ship an ADR 0158 addendum with the new behavior; preserve the historical
decision and identify which rule is superseded.

### Claim paths and source-commit obligation

| Excerpt requirement | Named path in the DFD | Required before/after observation for a later code change |
|---|---|---|
| 7: detect pair conflict → stop one → other commits to VCS → resolve → restart one | Current R5a lacks the source-commit gate; target R1/R2T → R4 → R5aT → R6–R10 | t12 must add commit-observation-and-resolution before loser resume. Complete prepare/rebind + gate evidence alone does not satisfy this target. |
| 8: stop both → refactor only necessary source elements → resolve → restart both | R1–R4 → R5b → R6–R10 | Both affected bindings stop, changed elements and behavior comparison belong to the accepted transformation, successor base contains it, both successors resume. |
| 9: actual range exceeds own impact OR overlaps another running impact; excerpt: 「実行時競合を検出する」 | Current R1/R2 differs; target R1 → R2T | Snow White rules both alternatives are runtime-conflict detection. Record-only singleton excess with a pair-required refusal is not the target. This ruling changes no code in t11. |
| 10: affected group consists of 「一以上の作業」; stop only that group and generate its new plan | Pair: R3/R4/R6/R10; singleton target: R3T/R6T/R7–R10 | Group `{A}` is allowed and required for singleton excess. Unrelated process/context/origin packet stays unchanged and its receipt remains acceptable. Global numbering does not widen the stopped group. |

R5a records the current gap; R5aT is a required implementation change. The
baseline does not contain a Runtime-owned Git-commit command, a source-commit
resume gate or a fixture demonstrating the complete claim-7 ordering. Existing
`receipt_accepted` alone does not prove all source bytes are committed. Preserve
the ability to commit and observe `base..HEAD`, then add the explicit gate and
the real source-commit/held-worker trace in t12.

### Run state transitions

| State | Named protection and transition | Self-exit / next action |
|---|---|---|
| Running | Observed pair conflict protects concurrent source/state writes: R1–R3 → frozen intake | Selected hold and R5 treatment; unrelated running work continues. |
| Affected attempts held | Prevent conflicting writes and stale result acceptance: R4 → serial R5a or limited refactor R5b | Corrected treatment + freshly compiled affected successor, R6. No request to remove the conflict check. |
| Singleton excess held (target) | R2T/R3T detects own-range excess **[9]** and stops only `{A}` **[10]** | R6T generates a new plan for A; R7–R10 resume A after matching source/plan/attempt evidence. Other running tasks continue. |
| Serial loser held (target) | A remains stopped while B commits its source change **[7]** | R5aT verifies B's committed checkpoint and conflict resolution before A's write gate can open. |
| Replanning non-convergent | Current `detectNonConvergentConflicts` / `NON_CONVERGENT_EPOCH_THRESHOLD=3` throws when the same conflict recurs across three epochs | Return the typed failure with the repeated finding/group; operating AI changes the treatment, then reprocesses/recompiles. Do not retry the identical treatment indefinitely or widen the group. |
| Successor staged | Prevent premature source writes and mismatched plan results: R7 → R8 | Complete matching controller prepare/rebind evidence; saved stage resumes after interruption. |
| Pointer committed, gate disabled | Prevent partial-controller activation: R8 → R9 | Gather bound ready/release evidence and commit the same gate; recover from activation transaction and event receipts. |
| Gate committed | R9 → R10 | Publish missing run resume evidence idempotently and redispatch affected successors. |
| Treatment/recovery evidence incomplete | Protect known source/attempt/transaction binding; retain bytes and typed reason | Correct the named treatment/evidence or restore recorded input, then `run reprocess` / bound control replay. No age-based release or fabricated success. |

## Lock inventory: current implementation

| Lock / callers | Current ownership publication | Current recovery / limitation |
|---|---|---|
| `<run>/.lifecycle.lock`: managed daemon operations and activation | `acquireRuntimeLifecycleLock`: complete canonical v1 owner record (PID/start identity, nonce digest, operation/request/time, lock digest) written to a private temporary and hard-linked into place (u03 L1) | Complete dead/reused PID owner is reclaimed after identity observation. Unidentified (empty/torn/invalid) bytes left by pre-u03 binaries are recovered automatically after the 10 s grace (u03 L2). |
| `<run>/.pull-intake.lock`, `.lattice/todo/.start-binding.lock`: pull mutations/start binding | Same lifecycle-lock implementation, explicit lock path | Same publication/recovery. Start-binding file protects Runtime's plan-start/attempt binding; it grants no ownership over TODO Store semantics. |
| `<run>/.cli-lifecycle.lock`: `runClose`, `runAbandon`, `runActivate` through `withLifecycleLock` | `acquireRuntimeLifecycleLock` with this explicit path, run-scoped digest, `cli-lifecycle` operation and fresh request ID; same complete v1 temporary + hard-link publication as L1 (X3) | Same dead/reused-owner and unidentified-byte recovery as L2; no wait for a live owner (`RUN_BUSY`). Await the digest-checked `release()` in finally on action success or failure. The managed daemon's `.lifecycle.lock` remains a separate scope. |
| `.lattice/runtime/adapter-registry/.registry.lock`: registry writer | Exclusive create, then PID line | Normal release removes; no process-start identity/dead-owner recovery. Existing error is `ADAPTER_REGISTRY_BUSY`. |
| Common Git directory `lattice-todo-store-commit.lock`: `todo-store-git-transaction.mjs:commitTodoStoreMutation` | Store calls Runtime's `acquireRuntimeLifecycleLock` with `lockPath/sessionNonceDigest/operation/requestId/timeoutMs`; it catches `RuntimeLifecycleLockError` and later awaits the returned `release()` | Store agrees in principle to unchanged arguments, awaited helper-finally completion and error code/string-detail compatibility. This explicit Git common-dir path stays fixed across worktrees. Runtime does not edit this Store caller. |

`.lattice/todo/.start-binding.lock` and old lifecycle recovery `.stale` files
currently match neither `.gitignore`'s `.write.lock*`/cross-plan entries nor
`todo-store-git-transaction`'s explicit exclusion pathspecs. That is a source
selection defect: Runtime transient state can enter a durable store commit.
The target must cover the lock, temporary and recovery paths together. This
version retains the old path (Snow White ruling); Store owns the separate Git
selection/ignore correction, coordinated by the supervisor. A future relocation
requires an explicitly approved fixed-order compatibility bridge: acquire old
then new, release new then old, with old-path transients still excluded by Store.
An old-path absence check cannot prevent split exclusion. Existing old-path
ownership exits only by release, identified dead-owner recovery or the legacy
manual-confirmation path; do not delete it as a migration step.

## Proposed lock recovery state transitions

The u03 section below implements atomic publication and automatic exit for the
lifecycle-lock family inside `runtime-lifecycle-lock.mjs`, keeping v1 bytes. The
wrapper over `withStoreLock` below stays a held t12 proposal; its
legacy/empty/torn manual-confirmation row is superseded by u03 L2 for this
family. This target table is the contract for later implementation, not a completed
repair. The selected proposal uses `store-lock.mjs:withStoreLock` unchanged:
exclusive atomically linked bytes have exactly `{pid, process_start, host}`.
Runtime adapts the callback lifetime to its existing acquire/`release()` handle
and error/wait contract: the helper callback holds a promise until Runtime's
`release()` resolves it, and `release()` awaits the helper's complete `finally`
cleanup. Process death leaves the identified owner for existing helper recovery.
Operation, request ID, acquired time and nonce stay in
the Runtime handle's v1 metadata, never in shared lock bytes. No new sidecar is
needed. Retain `validateRuntimeLifecycleLockArtifact` for that v1 metadata and
legacy reader compatibility; it no longer validates newly published lock bytes.
Remove Runtime's rename-to-`.stale` recovery implementation. Complete on-disk v1
artifacts, PID-only files and torn files are all unidentified to the new helper;
they follow the explicit legacy/manual-confirmation transition below. No silent
new-envelope validation by an old v1 validator is allowed.

**Agreed boundary (Store principles + Snow White ruling, 2026-11-07):** preserve
the Store caller's acquire arguments, explicit common-dir lock path,
`RuntimeLifecycleLockError` code/string `detail` and awaited `release()` contract, so
`commitTodoStoreMutation` needs no Store-file edit for this integration. The
wrapper retains bounded wait; no `StoreLockError` escapes. Shared helper remains
responsible for atomic ownership and dead-owner recovery, including its raw OS
identity/host/recovery-claim rules. Use the Store inode-release guarantee after
its PR39 integration in the supervisor's order; no Runtime implementation/test
result is implied by Store's agreement.
Runtime owns any wrapper adaptation; Store owns its helper and durable Git
selection. Do not change the helper API or Store caller unilaterally.

`releaseRuntimeLifecycleLock({lockPath, ownerDigest})` remains exported. Runtime
resolves the matching live acquire handle by canonical lock path and the v1
metadata digest, and verifies the captured shared owner bytes plus file identity
before asking the helper to release. A missing lock, missing/mismatched handle or
replaced owner/file yields `RUN_LOCK_OWNER_MISMATCH`, including when the helper
would otherwise silently preserve it. Unwind the callback/helper lifetime even
on that error, await its `finally`, preserve a replacement owner and report the
Runtime error. Successful handle `release()` remains idempotent; the exported
release function retains its missing-owner refusal. The metadata validator does
not parse the new shared lock bytes. t12 must test both entry points and their
error transport; helper cleanup must not turn a refused release into success.

| State / protected asset | Observation and action | Transition / self-exit |
|---|---|---|
| Free | Observe this process's PID, process-start identity and OS host/PID domain (own identity is observed once per process and reused; an injected observer is always called) | Prepare a complete private record; no shared lock is owned yet. Identity observation failure publishes nothing; restored observer allows retry. |
| Preparing | Sync complete owner record before exclusive atomic publication; initializing identity also names any temporary/recovery claim | Publish once → owned. A crash leaves only an identified temporary; next acquirer proves that owner dead and removes it. No empty shared-lock window. |
| Owned, live local owner | Same start identity is observed, including the initializer/recovery claimant | Preserve owner and return existing busy code or existing bounded wait (retry interval doubles from `retryIntervalMs` to 250 ms with jitter; L1/L2/L3 rules are unchanged). Owner releases → free; owner death → recoverable. Never reclaim by elapsed time. |
| Owner observation unavailable | Observer fails/returns absent while the PID exists, or identity/domain cannot be established | Preserve bytes, return typed busy/invalid reason. A retry observes again; successful owner release exits normally. Observation failure is not proof of death. |
| Recoverable, proven-dead local owner | PID absent or complete process-start identity differs; exclusive identified recovery claim, then reread exact lock identity before any removal | Reclaim only that owner → free → fresh acquisition and state reread. A live replacement stays intact; multiple live recovery claimants preserve each other and exit busy, then a sole retry can recover. |
| Recovery claimant died | Claim name/record identifies its PID/start/domain even before claim body initialization | Next contender proves the claimant dead, removes only its claim and retries. Recovery never creates a second anonymous permanent lock. |
| Releasing own lock | Runtime checks live handle metadata digest and captured shared owner/file identity before delegating; helper cleanup is awaited | Matching owner → free. Missing/replaced ownership → `RUN_LOCK_OWNER_MISMATCH`, never silent success; preserve another owner. Only an already successful handle's repeated `release()` is idempotent. |
| Legacy v1/empty/PID-only/torn owner | New helper cannot prove a complete local identified owner; protect concurrent state from overwrite | Keep bytes with the existing typed conflict plus public `detail.reason=lock_owner_unidentified` and manual `next_action`. Preserve Runtime's code/string-detail API and project additive structured CLI detail at its boundary. Operator confirms no writer before clearing. No automatic format conversion or assignment of the current host to legacy bytes. |
| Foreign domain | Local OS cannot identify another host/namespace's owner | Preserve bytes and name recorded domain/path. Release on that domain, or operator confirmation there permits clearing only the abandoned artifact. |
| Atomic publication unavailable | Filesystem cannot publish a complete ownership record atomically | Publish no empty substitute. Existing wrapper error plus path/cause; retry on a supported filesystem exits this state. |

The protected asset is exclusive mutation of a named run/registry/start binding.
Reacquiring a dead lock is not sufficient to resume a worker: reread the run and
complete R7–R10 from authoritative transaction evidence first. Tests which
previously assumed v1 metadata was identical to on-disk lock bytes must instead
check the two explicit contracts and legacy behavior separately in t12.

## Lock owner identity observation

`runtime-os-observation.mjs` reads the two OS facts a Store lock owner record carries. On
Windows the host value is MachineGuid read by `System32\reg.exe`, not PowerShell.

### Identity function diagram

```mermaid
flowchart LR
  Lock["store-lock.withStoreLock"] --> Host["observeProcessHostIdentityRaw"]
  Lock --> Start["observeStartIdentityRaw(pid)"]
  Host -->|linux| Proc["boot_id + pid namespace"]
  Host -->|darwin| Sysctl["sysctl kern.bootsessionuuid"]
  Host -->|win32| Guid["observeWindowsMachineGuid (reg.exe)"]
  Start -->|linux, darwin| Ps["ps lstart"]
  Start -->|win32| Pwsh["pwsh.exe StartTime ticks"]
```

### Identity data flow

```mermaid
flowchart LR
  Registry[("HKLM Cryptography MachineGuid (64-bit view)")] -->|"reg.exe query, REG_SZ data"| Value["host value (unchanged string)"]
  Value -->|"hash, platform prefix"| Record[("lock owner record host")]
```

### Identity states

```mermaid
stateDiagram-v2
  [*] --> Unread
  Unread --> Held: value read (kept for the process)
  Unread --> Weak: read fails or empty (weak owner, lock still taken)
  Weak --> Unread: next lock reads again
```

## Pull execution mode

The scripted managed driver (`driveScriptedManagedEpoch`) observes each running worker, then waits 20 ms doubling to 100 ms while nothing progressed and returns to 20 ms on a terminal worker or a drained escalation (audit F12); escalation is still handled only right after `replaceEventsAtomically`, so its delay is at most the 100 ms cap.

R1–R10 above describe the managed daemon path. Pull execution is another current
implementation of runtime observation/hold/resume, not an exemption from claims
7–10. Its state is not a managed write gate or an epoch-activation transaction.

| Pull step / current source | Current data and state transition | Target obligation / separate recovery |
|---|---|---|
| P1 `boundaryVerdict` / intake | Current Plan version, independence artifact and start binding → readiness/version-drift hold | A version-drift hold requires a fresh valid Plan/start binding. It is not evidence that a source conflict was resolved. Preserve this distinction. |
| P2 observation and `acceptPullTask` | Actual checkpoints + manifests → findings; blocking findings → `intervention_changed` with hold and attached worker `SIGSTOP` | Apply R2T's two detection alternatives. Singleton own-scope growth currently passes through `acceptFindings`; target singleton stop/replan is R3T/R6T, with group `{A}`. |
| P3 `remainingRuntimeConflictFindings` / acceptance | Accepted source task removes its related findings; empty remaining findings → intervention cleared and attached worker `SIGCONT` | Empty remaining findings alone must not bypass R5aT's committed-source/resolution evidence on a serial pair. Share the target decision contract with managed execution, retaining pull's own event/signal transport. |
| P4 resume observation | PID/start/worker binding and intervention changes are Runtime state | Keep process identity and own-origin receipt binding; t12 compares pull and managed behavior at the shared target contracts without pretending their durable state formats are identical. |
| P2a bound plan lookup (accept, re-intake of an intaked task) | Working store → the bound plan; when it left the working store, `readTodoArchivedPlan` | Archiving must not lose an acceptance: the plan is read, never written ([archive](dfd-store-archive.md)). Neither has it → `PLAN_NOT_ACTIVE`. An archived plan is not re-judged: re-intake returns the recorded intake; a held intake's exit is `run close`. |
| P5 retract/close cleanup (u03 C11/C18) | Plan `todo retract` → `withStartRetractionGuard`; `run close` on a pull run | Unaccepted intakes are released and recorded instead of refusing; see u03 R1/R2. |

## u03 guard self-exit (implemented)

Snow White's u03 sweep (plan `lattice-usability-20261108`, ruling table in the
supervisor's `guard-sweep-u03.md`) and the Owner criteria: a guard stays only
when it names a protected asset and the system leaves it by itself; claim
elements stay. Kept unchanged: C7/C15 planning-conflict hold, C16, C19, C21,
C22, C29, C42 and C35b (a schedule the verifier rejects is not executed).

| Row / owner | Before | After (data flow and state) | Protection and self-exit |
|---|---|---|---|
| L1 lifecycle-lock publication (C1, X2) / Runtime | `open(O_EXCL)` then write: a crash between create and write left an empty or torn shared lock; readers required `nlink === 1` | Free → Preparing: canonical v1 artifact is written and fsynced to `<lock>.<pid>.<uuid>.tmp` in the same directory → `link(tmp, lock)` (EEXIST = contended) → unlink tmp, fsync directory → Owned. The shared path receives only complete v1 bytes. A reader accepts the transient `nlink` 2 window. The next acquirer removes temporaries whose PID no longer exists. Fallback: when the filesystem refuses hard links (`EPERM`/`ENOTSUP`/`EOPNOTSUPP`/`EXDEV`/`ENOSYS`), publish as before with exclusive create + write; L2 recovers that path's crash window. | Exclusive mutation of the named run/pull/start-binding/Store-commit scope. v1 schema, Store caller arguments, `RuntimeLifecycleLockError` codes/string detail and awaited `release()` are unchanged. Live identified owners are never reclaimed. A pre-u03 binary may report `RUN_LOCK_INVALID` during the `nlink` 2 window; it clears when the owner removes its temporary. |
| L2 unidentified lock bytes (C1, X2) / Runtime | Unparsable bytes → `RUN_BUSY` forever; invalid/non-canonical → `RUN_LOCK_INVALID` forever | Unidentified = a regular file whose bytes are empty, torn or unparsable, or that parse with the v1 schema but fail v1 validation/canonical bytes. Record the judged `{dev, ino, size, mtime}`. Younger than 10 s (mtime) → busy, using the caller's existing wait or `RUN_BUSY`. Older → rename to a private quarantine name; when the quarantined entry is the judged one, unlink it → Free → retry. When it is not (a release + fresh acquire raced the stat→rename window), link it back to the lock path and unlink only the quarantine name; on EEXIST report `RUN_LOCK_INVALID` naming the preserved quarantine file (residual of that window). Parsed records with a different or missing schema are identified-but-unsupported (a newer binary's owner): `RUN_LOCK_INVALID`, never reclaimed by age; they exit when that owner releases. | Only pre-u03 binaries (or storage loss) produce unidentified bytes. Time is the only signal because the bytes name no owner; an entry that was not judged is never unlinked. Symlinks and non-regular entries still fail `RUN_LOCK_INVALID` (wrong target). Shortcut until every seat runs u03: a pre-u03 writer stalled more than 10 s between create and write loses its lock while still believing it holds it. Recovering a lock does not authorize writes: R7–R10 still reread authoritative evidence. |
| L3 CLI lifecycle wrapper (X3) / Runtime | `withLifecycleLock` created an empty exclusive file, so a killed CLI left `RUN_BUSY` forever | `runClose` / `runAbandon` / `runActivate` → acquire the existing `.cli-lifecycle.lock` path through L1/L2 → action → awaited owner-digest release in finally. A dead/reused identified owner is recovered immediately; legacy empty/torn files exit after L2's 10 s grace on the next invocation. Fresh unidentified bytes or a live owner return the existing `RUN_BUSY`; a later invocation recovers after age/death or acquires after release. | Protects concurrent CLI lifecycle mutations of one run. No new lock path, caller, timeout, background retry or event schema. Unsupported schema and unsafe file entries retain L2's explicit protection and exit. All shared error types already pass through `runRuntimeCli`'s typed transport. |
| X1 retract scan / Runtime | Any stray entry, unknown name, legacy or malformed run under `.lattice/runs/` → `INVALID_RUN_STORE`, retract refused | Scan only identifier-named directories that read as valid pull runs; skip every other entry without error. Directory runs that cannot be read are named in a process warning `LATTICE_RETRACT_RUNS_SKIPPED` (stderr), because they may still hold an intake for this start. | Nothing is written to skipped entries. Plan's retract result schema is unchanged. |
| R1 retract releases bound intake (C11) / Runtime, called by Plan | Unaccepted intake bound to the start digest → `ACTIVE_PULL_INTAKE`; manual detach + release | Under the start-binding lock, for each matching unaccepted intake: take that run's pull lock (bounded 5 s wait; intake takes pull then binding lock with zero wait, so no deadlock), reread, then the shared release step: an attached stopped worker is re-authenticated and sent `SIGCONT` (`worker_resumed`), `worker_detached {reason, pid, resumed, signal}`, then `intake_released` with `reason: start_retracted` and the start digest. Then Plan appends `start_retracted`. Release first: a failed Plan append leaves an in-progress start that can be intaken again. | Each step is recorded in the run's pull event chain with the acting actor when present. Signalling follows C25: a worker that cannot be re-authenticated is not signalled and `signal: unavailable` is recorded (`worker_gone` when its start identity changed). |
| R2 run close abandons remaining work (C18) / Runtime | Pull, legacy and managed `run close` with unaccepted intakes/TODOs → `RUN_NOT_COMPLETE` (ADR 0060) | Pull: every unaccepted intake goes through the R1 release step with `reason: run_closed`, then `run_closed {accepted_task_ids, released_task_ids}`; result adds `released_task_ids`. Legacy/managed: `run_closed {accepted, abandoned_todo_ids}` via `closeRunAbandoningRemaining`; no `outcome: abandoned`, so it stays distinct from explicit abandon and a repeated close is idempotent. Managed close of an incomplete run also terminates the run's dispatched worker processes and keeps worktrees. Termination uses the existing reaper: only processes whose recorded start identity is re-observed get `SIGKILL` (it ends a SIGSTOPped worker too); alive but unobservable PIDs are not signalled and are recorded as `signal_unavailable_pids` in `worker_processes_terminated`. Result adds `abandoned_todo_ids`. Complete runs produce the same bytes as before. | Worktrees are the run's product and are not removed by close (explicit `run abandon` keeps its removal). Abandoned TODO IDs and terminated/unsignalled PIDs are recorded. Supersedes ADR 0060's `RUN_NOT_COMPLETE` for close. |
| R2k kept worktree after worker termination (C18 follow-up) / Runtime | A worker SIGKILLed by close/abandon (or already dead) could leave its tree's Git `index.lock`, so the next Git write there failed with "index.lock: File exists", and nothing said which files the killed worker may have left half-written | After the reaper, `recoverKeptWorktrees` takes every TODO whose last `executor_dispatched` has no later `executor_terminal` (the work this close/abandon ended) and groups those bindings by `worktree_path`. (1) Owner: the lock's owner is every process Runtime put in that 1:1 tree. It is dead only when, for each binding, the recorded start identity is no longer observed (absent, zombie or reused PID) and its process group has no non-zombie member (`ps -g`), polled up to 2 s after the SIGKILL per tree, processing trees sequentially. A live owner, an alive-but-unobservable PID or a binding without a process group keeps the lock (`owner_live`/`owner_unproven`). An absent lock costs no wait. (2) Dead owner: the lock at `git rev-parse --git-path index.lock` is removed by the lifecycle lock's judged-entry step (`removeJudgedEntry`: lstat → rename to quarantine → same {dev,ino,size,mtime} → unlink, else put back = `replaced`). (3) The tree is re-observed with `captureWorktreeDiff`; `unobserved_paths` lists paths in the current diff or checkpoint whose {change, content_digest} differs from that TODO's last `checkpoint_observed` after the dispatch (every changed path when there is none). `index_lock` is one of `absent`, `removed`, `replaced`, `conflict_kept` (the put-back met a new lock; both kept), `owner_live`, `owner_unproven` or `unknown` (lock recovery could not be observed or completed; includes Git path, rename and lstat errors). Each tree becomes one `kept_worktrees` entry `{todo_ids, worktree_path, index_lock, unobserved_paths}` or `{todo_ids, worktree_path, index_lock, observation_error}` in `worker_processes_terminated`, which is now appended when any PID or tree is recorded. Abandon records before it removes the trees. | Protects the index from a live writer: only a proven-dead owner set loses its lock, and only the judged inode. Residual: a process outside the run (operator Git) holding that lock at that instant; the tree lives under the gitignored run store, and a newer lock inode is put back. Half-written content is reported, never repaired or removed; close keeps the tree as it is. Only put-back EEXIST reports `conflict_kept`; other recovery errors report `unknown` plus `observation_error`. Recovery and observation errors are recorded and never fail close/abandon. A surviving group member, including a non-Git watcher/daemon, keeps `owner_live`; the receipt is the hand-off and Lattice does not retry after that member exits. Win32 has no `ps -g`, so its lock stays as `owner_unproven` and is named in the receipt for the next user. |
| R2m failed controller start (audit F21) / Runtime | When the adapter handshake fails (socket never appears, identity mismatch), only the controller pid got one SIGTERM, so a SIGTERM-ignoring controller stayed behind | `activateManagedSupervisorController` fails with the same typed error and reply as before; after the reply (300 ms later) the controller's process group gets the `disposeController` sequence SIGTERM → bounded wait (2 s) → SIGKILL. Stopping before the reply would end the daemon before it answers (`RUN_OUTCOME_UNKNOWN`). | Only the group this daemon spawned detached is signalled. |
| C25 unobservable controller image / Runtime supervisor | Post-exec image path unobservable (win32 or observation failure) → `ADAPTER_BINARY_IDENTITY_MISMATCH`, managed runtime refused | Process-start identity uses PR61's handle-free observation. Post-exec image: observed mismatch still refuses; unobservable continues on the pre-exec path/digest verification. | Wrong-binary protection holds whenever the OS can show the image. Retract/close cleanup and the reaper do not signal a process they cannot re-authenticate. |
| C43 scoped hold (claim 10) / Runtime producer + verifier | Closure-external running TODO whose carry witness cannot be built → held with `carry_over_unprovable` | Hold set = affected closure plus closure-external running TODOs whose declared writes or frozen observed paths touch the finding paths (`finding_scope_overlap`; they are in the affected group by observation). Every other running TODO continues. A witness and its `carry_over_witnessed` event are recorded when provable; failures are returned as diagnostics. Receipts: origin binding across epochs needs `hold_decided.continue_set` membership, not a witness. A frozen-prefix pending receipt is accepted when this epoch's witness binds it, or when there is no witness for this epoch and the TODO is in this epoch's continue_set; a witness that does not bind it still rejects (`unbound_receipt`/`witness_unproven`). Rebind packets exist only for TODOs witnessed in this epoch. | Relies on two conditions: (1) the affected closure already contains the finding tasks' conflict partners, downstream precedence dependents and same-resource tasks (`affectedClosure`/`computeAffectedClosure`), so nothing outside it consumes changed inputs; (2) continue_set tasks stay under R1/R2 observation after the hold, so a continued task that writes into the affected range raises a new finding by the normal path. Membership skips only the witness, not observation or the dispatch/packet/base origin-binding checks. Restart exit for an unwitnessed carry (no rebind packet): `hold_decided` is durable in the run event chain, so a restarted runtime reconstructs continue_set from bytes and still accepts the origin-bound receipt. Producer and verifier compute the same sets independently; the self-check stays. |

Alice's in-progress retire (Plan u12) connects here: Runtime retirement
reconciliation keyed by plan/task/start digest reuses the R1 release step and
checks retired state before intake refresh/resume. That connection is a later
Runtime change, coordinated with Plan; this section does not ship it.

## Proposed supervisor service boundary

Current cycle: `runtime-cli → runtime-managed-supervisor → (daemon bootstrap
dynamic import) runtime-cli.runManagedSupervisorDaemon`; lifecycle lock's default
observer also imports the supervisor. The daemon bootstrap currently wires Plan
validation (`validatePhaseTodoRevision`) and Store commit
(`applyPhaseTodoRevision` / `createTodoStoreWriter`) callbacks.

Current upward connections which the service move must account for:

| Current import | Target direction / owner |
|---|---|
| Plan `todo-cli` → Runtime `runtime-pull-intake.withStartRetractionGuard` | Composition root supplies Runtime's atomic guard callback to the Plan retraction entry. Runtime holds its binding lock across `action`; a stale read-only fact cannot replace this atomic contract. Plan still owns whether its event is semantically valid. |
| `todo-independence` → `runtime-front-end` | Runtime passes observed/compiled facts through the public seam/Plan interface. Independence consumes those values, not Runtime state or a CLI implementation. |
| `todo-independence-contracts` → `runtime-contracts` | Keep the versioned pure value validators as an explicit public contract dependency; do not pull orchestration/daemon I/O through them. A neutral-contract extraction is a separate coordinated change, not an incidental service-move deletion. |
| Store `todo-store-git-transaction` → `runtime-lifecycle-lock` / `runtime-contracts.selfDigest` | Preserve the agreed Runtime lock wrapper, explicit Git common-dir path and pure digest contract for the Store caller. Store owns any later caller move. Runtime cannot change this caller's import by ownership inference. |
| `runtime-lifecycle-lock` → supervisor's `observeManagedProcessStartIdentity` | Target lock wrapper uses shared lock/platform infrastructure, which observes through `runtime-os-observation` only. Lock acquisition must not import the managed supervisor or CLI. |

Target: CLI and daemon bootstrap both call a Runtime orchestration service;
that service calls supervisor/controllers, event/epoch stores and pure runtime
decisions. Supervisor does not import CLI. The existing platform observer is
shared infrastructure. Bootstrap supplies Plan/Store callbacks once at the
composition root. Move the existing daemon behavior, callback signatures,
identity/error handling and recovery ordering together; introduce no host-specific
dependency or second orchestrator. Public bins and standalone execution remain.

## Verification boundary

For this documentation change: source/contract trace, local Markdown checks,
Leviathan's diagram review and exact-candidate CI. Normal Markdown-only CI runs
documentation checks and skips the product matrix. Where three-OS acceptance is
required, use the existing manual full-CI entry at the candidate commit; do not
describe a skipped matrix as three-OS evidence. This draft claims no runtime test
execution.

For the subsequent code change, select only touched rows:

- X3: CLI lifecycle recovery coverage in `test/runtime-landing-cli.test.mjs`
  (aged empty/torn bytes, fresh bytes and live ownership kept, dead owner recovery,
  release after both action outcomes); existing L1/L2 helper results are adopted,
  not rerun solely for this caller migration.
- u03: `test/runtime-lifecycle-lock.test.mjs` (atomic publication, dead
  temporary, unidentified-lock grace/recovery, concurrent exclusion,
  unknown-schema lock kept, inode-mismatch restore, no-hard-link fallback),
  `test/runtime-pull-intake-cli.test.mjs` (stray entry + retract auto-release,
  stopped worker resumed/detached/released on close),
  `test/runtime-landing-cli.test.mjs` (legacy close abandon),
  `test/runtime-conflict-cli.test.mjs` (managed incomplete close; macOS daemon;
  R2k: real worker SIGKILLed by abandon, its stale `index.lock` removed and the
  `kept_worktrees` entry recorded), `test/runtime-kept-worktree.test.mjs`
  (R2k on Linux/macOS: real SIGSTOPped worker keeps the lock as `owner_live`,
  after SIGKILL the judged lock is removed and unobserved paths are listed
  against the last checkpoint, including checkpoint paths reverted to base;
  a terminal TODO is untouched; unreadable trees and non-put-back recovery
  errors are recorded as `unknown` plus `observation_error`, not raised; the
  judged-inode put-back stays covered by the lifecycle-lock inode-mismatch test),
  `test/rc3-hold-recompile.test.mjs` / `test/rc3-runtime-characterization.test.mjs`
  (scoped hold; unwitnessed carry receipt accepted after reread).
- Lock states: `test/runtime-lifecycle-lock.test.mjs`, adapter registry and pull
  callers; crash during publication/claim/release, dead/reused/live PID, observer
  failure, replacement owner and concurrent recovery. Preserve typed errors.
- R1–R10: existing `test/runtime-hold-public-contract.test.mjs`,
  `test/rc3-hold-recompile.test.mjs`,
  `test/integration/hold-resume.integration.mjs`,
  `test/integration/hold-transform-resume.integration.mjs` and pull observation
  coverage as affected; include the real source-commit ordering for R5a.
- Service move: daemon launch/control, request replay and interrupted activation;
  compare events/results before and after with the same bound inputs. Do not
  replace independent producer/verifier checks with the same implementation.
- Fixture time limits describe the fixture's work and cleanup. A working long-lived
  worker remains observed by the durable supervisor; an arbitrary worker deadline
  must not become a controller fault. Use existing fixture process cleanup and
  prove no fixture-owned processes remain.

The code-change candidate additionally needs focused checks, exact-commit full
three-OS CI, diagrams in the same diff, closed diagram review and behavior
comparison for touched claim-bearing paths. A documentation CI result does not
prove execution or cross-platform daemon behavior.

## Limits on growing state (Owner ruling 2026-12-12)

Count caps on state that only grows protected nothing and broke healthy stores for good, so none remain in Runtime:
control journal events, request ledger entries, gate-store journal, task-migration entries, adapter registry entries,
adapter argv, controller-protocol lists (digests, unmet, running bindings), driver-state `waiting_on`, multi-epoch finding lists,
run-request collections and plan nodes, changed files per diff checkpoint, git output buffers (`maxBuffer: Infinity`).
Kept, each with a one-line comment naming its protection: byte caps on external input files/documents (memory), the tracked-file
byte cap in the diff observer (memory), path length 4096 (PATH_MAX), canonicalization depth 32 (stack overflow on a nested external artifact).
`src/artifact-contracts.mjs` (Runtime's; CodeGraph seam files use its `digestArtifact`) no longer caps collection size, node count, string or
canonical bytes, so ledger digests, event payloads and run-request digests follow the unbounded stores above.
