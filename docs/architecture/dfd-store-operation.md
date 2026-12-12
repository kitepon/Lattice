# Store operation evidence (L20)

Contract for [Plan](dfd-plan-operation.md). This extends
[Store](modules/store/module.json) publication, with no change to lifecycle
policy, existing responses or unscoped artifact schemas.

## Functions and data flow

Waiting-chart resolution → appendPlanScopedEvent without operation context →
ordinary chain publication. Bootstrap checks the shared .lattice parent before
operations lookup and reports STORE_INCONSISTENT / unsafe_lattice_root
for a non-directory, without staging a write.

Authorized Plan → admitTodoOperation(scope, binding) → winner only → Plan
validation and effect selection → existing Store writers with operation
context → finishTodoOperation → Plan. Independent observation:
Plan → readTodoOperation(scope) → receipt. All three are async Store exports.

* scope = {repoRoot, projectId, actor, operationId}. Resolve the stable project
  and authenticated owner in Plan, check the Store project when present.
  Actor is the stable principal string, independent of host and session.
  Operation UUID and invocation ID confer no authority.
* binding = {invocationId, fingerprint}. Plan supplies the original nonempty
  invocation ID and v1 SHA-256 of canonical resolved semantics. Plan owns
  verb, ordered targets, input resolution, vectors and the effect matrix.
  Admit before any side effect. Return {handle, receipt}. Only the winner
  gets a process-local opaque handle, never reconstructed from IDs.
* Every participating write receives an additional option operation =
  {handle, requiredEffects, effectId}. Freeze the complete ordered list before
  the first publication. Each entry = {id, kind, action, targets}, unique id,
  primary first, then one per separately published effect. Targets are ordered
  identifiers with roles, including both edge ends and final decision task
  where applicable. Validate against actual write inputs. Reject divergent
  lists, unknown IDs and reuse before writing. Serialize calls on the handle.
  For appendTodoNotes replace effectId with effectIds aligned to input
  indices, one unique ID per note. A batch is not one atomic effect.
  Return existing writer results. Keep the original caller's success or error.
* finishTodoOperation(handle, outcome) consumes the handle after all writes
  settle. Outcomes committed, refused, noop or incomplete. Return the durable
  receipt. No caller assertion can supply proof. A failure to finish cannot
  erase an effect. Duplicate admission returns a null handle and observation
  only, even with another invocation ID.
* readTodoOperation(scope) returns {schema: "lattice.operation_receipt.v1",
  projectId, actor, operationId, invocationId, fingerprint, status, reference,
  requiredEffects, completedEffects}. Completed entries are {id, reference}
  in required order. Top-level reference is the verified primary or null.
  Missing binding means null invocationId and fingerprint, absent sets are [].
  No foreign lookup, initialization, lock creation, repair, notices or replay.
  Use strict read-only artifact readers, bypass repairing Store reads.
  Diagnostics and evidence contain no argv, answer, decision body, response,
  temporary input path or raw exception.

## Git transaction boundary

Plan checks the resolved atomicCommit mode before admission, notice reads
or action dispatch. A scoped L20 mutation combined with --commit-store
returns a typed unsupported combination without creating a binding,
entering commitTodoStoreMutation or writing anything. Store accepts no
operation context inside that wrapper. An existing binding stays unchanged.
Ordinary unscoped Git calls retain their current backup, commit and rollback
behavior. The wrapper saves only .lattice/todo and can restore it after
action succeeds when index finalization fails. Its inner writes therefore
cannot serve as L20 proof.

Serialize scoped publications and ordinary Git backup-through-finalization
(including restore) on the same project transaction lock, outside the
replaceable root, before domain locks. Settle outstanding scoped slots before
taking a Git backup. Thus an unrelated rollback cannot erase an intervening
scoped write. Observation during an unstable restore returns unknown.

## Public projection

Every receipt returned by admit, finish or read uses the public schema.
The following durable states remain internal. Project in_flight, incomplete,
missing, expired, unavailable, mismatched or unverifiable proof to unknown.
Preserve verified completed entries and the verified primary even for unknown.
Expose only the original verified invocationId and fingerprint or null.
A conflicting admission returns collision without changing subsequent reads.
Keep terminal refused and successful noop distinct. Only a verified primary
and exact coverage of the nonempty frozen required set permit committed.

## Durable transitions

Store owns a canonical self-digested v1 record per SHA-256 of the canonical
JSON tuple [projectId, actor, operationId] under .lattice/operations/ outside
the replaceable todo root. Verify tuple, schema, digest and effect membership
on every read. Retain with project data across restart, backup and compaction. Exclude locks and temporaries. No TTL or key reuse.
Register readers and durable path selection before enabling scoped writers.
All writers sharing that root must participate in pending recovery first.

| From / input | Linearization and result |
| --- | --- |
| Absent + admit | Exclusive atomic installation of a fully synced binding, never replace on conflict. Winner in_flight. Losers read the installed record. |
| Bound + admit | Equal fingerprint returns original status and identity. Different fingerprint returns collision with original binding intact. Neither path calls a writer. |
| Winner + first write | Persist immutable requirements, validate prospective effect under its ordinary lock, prepare proof below. |
| Published subset | incomplete with exact completed entries, even after exception or process death. No inferred success from the primary alone. |
| Nonempty complete set | committed as soon as every proof verifies, including a lost finish call. |
| No publication | Only an exclusive winner with no pending write and no outstanding capability may terminally seal refused (definitive rejection) or noop (direct successful no change). Serialize sealing with writes and recheck the seal before preparing. An exception or abandoned admission remains incomplete or in_flight. |
| Absent read / unsupported, corrupt, conflicting or unstable evidence | missing / unavailable. Never infer refusal or allow another dispatch from missing proof. Preserve valid binding fields, omit unverifiable references. Expired evidence, if encountered, is unknown. |

## Atomic effect proof and recovery

Use a write-ahead proof per publication domain. The commit predicate is
**durable intent AND the exact authoritative postimage**, or its verified
immutable completion in the operation record. There is no second independent
receipt write required for visibility.

1. Under the domain lock, settle its previous pending slot before any writer
   (including ordinary writes, repair, rotation and compaction) can replace
   the authority. Use the Todo lock for events, manifests and witness
   replacements, the notes lock for notes. Route today's unlocked
   writeTodoWitnessSet through this discipline, reusing held locks. For first
   creation use the project transaction lock and staged root, with the intent
   outside that root. Use the same manifest slot for bootstrap and later Todo writers. Settle it under the initial Todo lock before
   any successor can change the initial manifest. Preserve project → relations (when used) → Todo →
   notes order. Never hold a lock over a Plan callback that reacquires it.
2. Compute exact before/after SHA-256 of the publication file (absence is
   distinct), chain coordinates, reference and binding digest. Equal bytes
   cannot prove a new mutation. Atomically sync a pending slot containing
   these facts and effect IDs before the final rename. Use Store atomic
   file and directory sync at each boundary. Recheck ownership, original
   binding, unsealed state and predecessor immediately before publication.
3. Publish the ordinary authoritative bytes. While still locked, verify the
   postimage and chain, fold the reference into the operation record by
   atomic replacement, then clear the slot. An already folded identical
   entry is idempotent. Distinct operations have separate records. A handle
   cannot advance to another domain with an unsettled write.
4. After interruption the next locked writer folds an exact postimage first.
   An exact preimage proves no publication once the prior writer is fenced.
   Mark incomplete and retire that slot before another identical write.
   Never execute missing effects. On neither match preserve evidence and
   report unavailable for that authority until its validated bytes recover.
   Observation computes the same predicate without writing. Read record,
   relevant slots and authorities, then recheck slots and record digests.
   A changed sample yields unavailable. Never credit another operation's slot.
   A folded proof survives subsequent legitimate replacement.

| Effect / existing flow | Authority and reference in addition to action and targets |
| --- | --- |
| appendTodoNote(s), [notes](dfd-store-notes.md) | Active chain replacement containing the exact note. Include planKey, planVersion, scope, taskId if scoped, sequence and event_digest. Verify through sealed segments too. A card can remain byte-identical. |
| appendTodoEvent, [lifecycle](dfd-todo-start.md), predecessor and rebind | Active journal replacement, before snapshot refresh. Include planKey, planVersion, sequence and event_digest. Verify the original journal even if a later event reverses the edge. |
| [Create](dfd-plan-create.md), [revision](dfd-plan-revise.md) and backchain | Initial root activation or manifest CAS selecting the member. Include planKey, planVersion, plan_digest and revision_digest when present. Staged or renamed member files alone prove nothing. Verify the selected lineage and final decision task. |
| [Declaration](dfd-witness-declare.md) | Witness replacement. Bind plan, task, version and exact artifact digest. Preserve the folded proof before the next replacement. |

For each scope in appendTodoNotes, prepare and fold separately for each
physical active-file replacement. A pre-rotation flush credits only buffered
indices, sealing existing bytes credits none, the new active file credits
the rotating note, and the final flush credits only its remaining indices.
Bind each index to its own sequence and digest. Failure between scopes or
flushes leaves all other indices unproved. Reconstruct from durable proofs
even when the process never returned durable_indices.

[Compaction](dfd-store-version-compact.md) first settles pending journal and
manifest proofs. Verify historical versions via retained successor anchors,
compact differences and plain or gzip journals. Keep original logical digests
and coordinates across representation changes. A missing or invalid required
chain cannot yield committed. Derived snapshots and current task state never
substitute for historical proof.

## Delivery checks

Race equal and conflicting admissions across processes. Kill the winner
before and after each authority rename and after folding before slot removal.
Observe twice after restart with unchanged files. Exercise an identical later
ordinary write after a preimage crash, unchanged-card note rotation, event
reversal, compacted revision, replaced declaration, and backchain interrupted
between primary, history, individual rebinds and declarations. Expect only
verified effects, no duplicate mutations and no terminal refusal after a
publication. Check sealed refusal, noop, foreign scope and corrupt proof.

Reject scoped Git mode before admission and verify zero effects and no new
receipt. Inject ordinary Git index failure after action, observe during and
after rollback, and race a scoped writer against restore. No rolled-back
write may appear committed. Interrupt note batches at each rotation and
scope boundary. Check public unknown with exactly the proven indices and
original binding until full coverage, plus distinct collision and noop.

## Storage layout and lock entry points

The Store facade in todo-store.mjs exports the three calls above. Scoped writer entries take
the project transaction lock at .lattice/.operation.lock before domain locks.
The Git wrapper adds it first to holdStoreLocks and settles both slots before
saving. Its callback cannot enter a scoped writer. The staged root uses the
project lock for admission to publication, including competing initializers
when operations exist. For scoped bootstrap the rename is irreversible:
a later verification failure leaves the published root for recovery.
The ordinary unscoped bootstrap retains its verification rollback.

The operations directory contains one checksummed JSON file per key and
todo.pending.json and notes.pending.json. Each slot binds the required IDs,
preimage, postimage and relative authority path to the original record.
Store domain lock entry settles that slot, including unscoped replacement.
Read-only verification follows the selected member's predecessor chain to
the original version and checks the corresponding journal, ledger, note
or plan digest. Witness replacements retain their original artifact digest
in the folded record. No projection cache participates in verification.
