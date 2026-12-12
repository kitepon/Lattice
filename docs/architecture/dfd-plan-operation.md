# L20 public Plan CLI and receipt lookup

The public entry in `bin/lattice.mjs` sends scoped calls to `plan-operation-cli.mjs` before ordinary dispatch.
`plan-operation.mjs` carries the winning handle and resolved text through the async call tree. [Function map](function-map.md) assigns Plan the CLI and
[Store](dfd-store-operation.md) all durable operation state and proof.
The external parent owns occurrence identity, dispatch fencing and reconciliation.

## Entry and data flow

1. Authorized child → existing Plan CLI in the original project as owner.
   Retain caller checks, linked-card restrictions and ordinary argument validation.
   Only real L20 writes carry both isolated environment values
   `LATTICE_OPERATION_ID` (opaque UUID) and `LATTICE_INVOCATION_ID` (nonempty
   original invocation). Neither grants access. For writes, both absent
   means ordinary dispatch. Reject a partial write pair before dispatch.
   The independent read in step 5 is exempt from the write pair rule.
   Never propagate them to dry runs, templates, maintenance, seats, L21 or
   descendants. Reject malformed context and out-of-scope use before
   dispatch. Link observation stays external. Retired verbs stay retired.
2. Resolve atomicCommit first. For scoped Git mode including `--commit-store`
   return `OPERATION_COMMIT_STORE_UNSUPPORTED` before admission, notice reads,
   Git wrapper or writes. Leave any old binding alone. Derive scope
   {repoRoot, projectId, actor, operationId} from existing trusted project
   resolution and stable principal owner, independent of host/session. Check
   project consistency without bootstrap or repair. After addressed chart entry
   (including creation), use the physical chart directory for admission, dispatch
   and lookup. Before admission it must match the Git top level. A missing chart
   has no physical directory: lookup passes its requested path to Store for an
   unknown receipt without creating it. Keep chart directory validation and
   resolve input once in memory.
3. Plan → Store.admitTodoOperation(scope,{invocationId,fingerprint}) before
   side effects or mutable-state decisions. Null handle → output receipt only,
   never call the action. Winner → validate current state, select the route,
   freeze requirements below, then pass the same handle through nested calls
   without readmission. Each Store publication takes operation
   {handle,requiredEffects,effectId}, serialized. No Plan evidence files.
4. After writes settle call Store.finishTodoOperation(handle,outcome) once.
   Preserve first-call status and exit semantics subject to scoped redaction. Evidence
   failure cannot undo a publication or justify resubmission. No argv, input
   paths, decision or answer text, response copies or raw errors in operation
   evidence, diagnostics or notices about evidence failures.
   On scoped history failure, project only the typed error code and verified
   revision coordinates (revision_applied, revision_digest, plan_version).
   Strip pending_history_notes, pending_history_note_commands, raw cause and
   retry guidance before formatting stdout, stderr, logs or notices. Never
   echo bodies or suggest rerunning a write. Observe the original key only.
   Unscoped diagnostics stay unchanged.
5. Run exactly `todo operation show --json` in the same authenticated project.
   Of the two identity variables, require only `LATTICE_OPERATION_ID` in the
   isolated environment. Reject a missing or invalid UUID or a supplied
   `LATTICE_INVOCATION_ID`. No ID in argv, no fingerprint or actor argument.
   Route before normal Store initialization, locks, notice reads,
   dashboard, repair and action dispatch. Call only Store.readTodoOperation(scope).
   Return one JSON receipt on stdout (exit 0 for an observation including
   unknown). Invalid scope or syntax uses ordinary typed failure without
   disclosing another binding. A transport failure gives no evidence.

## Fingerprint v1

SHA-256 of UTF-8 bytes of the canonical array
`[1,projectId,actor,action,targets,args,input]`. Emit `v1:` plus 64 lowercase
hex digits. No BOM, whitespace or trailing newline. Recursively sort object
keys by unsigned UTF-16 code units, encode keys and primitive values with
ECMAScript JSON.stringify, concatenate object pairs with colon and entries
with comma inside braces or brackets. Preserve array order, string code units
and explicit nulls. No Unicode normalization. Use parsed JSON values, never
nonfinite numbers. Hash the exact same resolved values consumed by dispatch.

* action is the lowercase public command with single spaces. targets is an
  ordered array of {role,planKey,taskId}, taskId null for role plan. Use
  role task for single-task verbs, successor then predecessor for edges
  (resolve --after to the local plan/task), plan then each authored task in
  input order for create. Project is common to all targets.
* For backchain always start with the authored plan. Append role final
  only for an authored final.task.task_id. Then append role task for each
  steps[].task.task_id in input order, preserving duplicates. Existing and
  unknown result steps contribute no task entry. All step fields including
  before, after and unlink remain in input. An existing plan rejects final:
  revision and unchanged drafts without task entries target the plan alone.
  Never infer a final or add targets from current state, even after publication.
* args contains supplied semantic flags under their exact names without
  leading dashes, parsed strings or true for switches. Include message,
  reason, override-reason, parallel-frontier and serialization-reviewed
  where accepted. Omit absent flags, selectors already in targets, --json
  and input transport. input is the entire parsed authoring object including
  nested fields before generated defaults, or null for task commands.
  Never hash temporary paths, IDs of transport/operation, wall time,
  derived routes, current versions or generated metadata.
* Test vectors below are literal preimages followed by expected fingerprints.
  The authoring fragment tests encoding independently of domain validation.
  Reordering keys or relocating a file preserves the digest. Reversing
  endpoints, changing a message or editing final.task changes it.

```text
[1,"p","owner","todo note",[{"planKey":"a","role":"task","taskId":"t"}],{"message":"雪"},null]
v1:7c985a2a168788dbb2e4fc1267aa68c0fa56b3ec054b19c1e8ebd658a08f45d7
[1,"p","owner","todo predecessor add",[{"planKey":"a","role":"successor","taskId":"t"},{"planKey":"b","role":"predecessor","taskId":"u"}],{"reason":"r"},null]
v1:55f3ab5e73914d0aa3f6ccc1240a4159e1e7fbf1403aa19261c6bb4a38d63807
[1,"p","owner","plan backchain",[{"planKey":"approval-k-x","role":"plan","taskId":null},{"planKey":"approval-k-x","role":"final","taskId":"decide"}],{},{"final":{"task":{"lane":"approval-box","task_id":"decide"}},"plan_key":"approval-k-x","steps":[]}]
v1:6cafb14f764c9cae232037ca1b42d93bda31ea06ca7c4e6d40e5938977decd27
```

## Required effects and typed references

Freeze one ordered array of {id,kind,action,targets} from the prospective
transition before the first write. The first effect is primary. Use id
primary for the direct publication. Follow-ups have zero-based decimal
indices per group in writer input order. Keep action and ordered targets of
the root command on the direct effect. Use the follow-up action below and
its actual plan/task targets for each subsequent effect. No inferred success
from a similar later write. Validate the frozen list against writer inputs
and predecessor state under Store locks. Drift cannot shrink the list.

Each reference includes kind, action, targets, planKey and planVersion
(strings except the target array). Additional fields by kind:

| kind | Store proof fields |
| --- | --- |
| note | scope (plan or task), taskId for task scope, integer sequence and event_digest |
| event | integer sequence and event_digest for the exact journal event |
| plan | plan_digest and revision_digest when present, selected member including final decision task where applicable |
| witness | taskId and artifact_digest of the exact declaration replacement |

Digests are original Store digest strings. Edge references always retain both
roles, including tombstones resolved against their removed event. A version
alone cannot identify an edge. The public predecessor contract needs both
the ledger and revision forms below.

| Public action and selected path | Required publications in order |
| --- | --- |
| todo note | One note even when the card projection is unchanged. |
| todo start, todo done, todo retire, todo retract | One event respectively start, done, retire, start_retracted on the task. Runtime guards retain their own contract. |
| todo start selecting a split hold | Plan revision for the hold plus H,R,D below as applicable. A pending split result is no proof of a start event. Reconcile the requested state separately. |
| todo predecessor add / todo predecessor remove via ledger | One event cross_plan_dependency / cross_plan_dependency_removed on the ledger owner. Includes same-plan ledger fallback. |
| todo predecessor add / todo predecessor remove via plan body | Primary plan revision carries both roles (successor then predecessor). Require H including the explicit edge history note with scope plan, sequence and event_digest, no taskId on the note reference (plan target has taskId null). Then R,D as applicable. |
| plan create on empty or existing chart | One plan activation or member selection, then D for authored touches. |
| plan backchain creating or adding | One plan activation or member selection with final target. Nested create shares the operation and includes any D it schedules. |
| plan backchain revising | One plan selection, H for added tasks with reasons, R for carried work, D for seeded declarations. |
| plan backchain unchanged | No plan publication. If rebinds are due, R alone with the first rebind as primary (retain its indexed id). Never claim a new decision plan. With no writes use noop. |

* H: history:i, note, action history. For light revisions take generated
  history then extra notes. For backchain filter added tasks by non-null
  reason in draft order. Target the actual plan or scoped task. Pass
  `effectIds[i]` for `notes[i]` to appendTodoNotes instead of effectId.
  Never renumber after filtering into physical scopes, rotation or failure.
* R: rebind:i, event, action rebind. In successor task order include every
  carried in-progress task lacking a non-import start on that version.
  Preserve its carried start actor without changing the operation principal.
* D: declaration:i, witness, action declare. One per requested row in
  authored touches or added-task order with explicit owns or reads, including
  empty declarations. Exclude proposal-only calls. A refused or missing
  required row cannot be dropped even if ordinary output reports success.

The matrix describes writer branches, including recovery-sensitive paths.
It grants no additional caller permissions. The external final-only draft
keeps empty steps and observations. See [create](dfd-plan-create.md),
[revision](dfd-plan-revise.md), [lifecycle](dfd-todo-start.md),
[notes](dfd-store-notes.md) and [declarations](dfd-witness-declare.md).

## State transitions and observation

Return Store's lattice.operation_receipt.v1 unchanged: projectId, actor,
operationId, invocationId, fingerprint, status, reference, requiredEffects,
completedEffects and schema. Completed entries are {id,reference} in required
order. The top reference is the verified primary or null. Missing sets are
empty arrays. Preserve verified original identity or null for unavailable
fields. Never substitute the invocation of a duplicate.

| Input or durable observation | Result |
| --- | --- |
| First admission → exclusive winner | In flight projects to unknown. Winner alone can write. |
| Bound key → equal fingerprint / changed fingerprint | Original observation / collision with original identity. Neither mutates. Later lookup sees original status. |
| Definitive rejection / successful unchanged without publication | Finish refused / noop only when Store excludes later publication. Neither proves application. |
| Exception, uncertain write or partial coverage | Finish incomplete if possible. Public unknown retains every verified entry. |
| Nonempty exact verified coverage with verified primary | Finish committed. Store can prove committed even after a lost finish. |
| Missing, expired, unstable, mismatched or unverifiable proof | Unknown with only verified fields. Never infer refusal, retry or replay. |

Interrupted backchain example: freeze [primary,history:0,history:1,rebind:0,
declaration:0]. Before selection expect unknown with no reference. After
selection and one note flush expect unknown with the plan reference and
only primary and history:0 completed. After both notes and rebind, a lost
declaration still leaves unknown. After verified witness replacement all
five prove committed even if the reply was lost. On restart and compaction
observe the same key twice without writes. Require stable original identity
and logical coordinates. The consumer checks the original invocation,
fingerprint, action, exact targets, task and edge reconciliation before
application. No repair by observation.
