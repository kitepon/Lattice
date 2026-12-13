# Data flow: plan authoring and input diagnosis

Canonical w1/w5 contract for initial/additional authoring and validation.
[Function map](function-map.md) owns the composed boundaries.

Implementation status: Store API/recovery is supplied by PR39. This Plan diff
connects plain create and backchain addition to that API, projects uninitialized
layout and valid-store authoring capability, and exposes pointer/rule diagnostics.

## Store implementation boundary

The Store API supplies the transaction below; its accepted Store checks are
reused. Plan owns the caller projection and diagnostics described afterward.
No v5 revision artifact is introduced by this change.

| Store function / state | Reads and transition | Publication / refusal and exit |
|---|---|---|
| `appendAuthoredTodoPlan` | Require exact authored inputs and g5 writer; shared membership transaction acquires the existing identified lock, replays a fresh store, checks project and absent key, builds ordinary genesis and validates the merged graph. | No historical import, migration state, cross-plan event injection or initialization option. Existing key uses `plan_key_already_exists`; project mismatch uses `STORE_WRITE_CONFLICT/project_id_mismatch{expected,actual}`. Correct /project_id or submit a new key. |
| Shared membership publication | Reuse the imported-member transaction's staging, captured manifest digest CAS, member descriptor and final manifest publication. Authored preparation supplies only plan/genesis/snapshot/optional backchain. | Existing members, repositories and manifest schema are preserved. `staging_fsynced` → `manifest_cas_matched` → `pre_activation_renamed` → `manifest_activated`; return a fresh locked Store read. If the final manifest fails validation (e.g. the 256-member limit) or `manifest_built` fails before it is written, the renamed plan bytes and staging are removed so a retry with the same key starts clean. |
| Unpublished membership files (authored and imported) | Enumerate staging and destination directory identities and bytes before reuse for both input kinds. Only the exact expected plan/journal/snapshot/backchain files or their empty parent directories are accepted. | An identical retry can finish pre-manifest publication. A different file, symlink or unknown entry is preserved and refuses with existing `REVISION_CONFLICT/revision_bytes_conflict` and next_action naming the path; restore expected unpublished bytes or use another key/version. No new public code/reason is needed. Published membership always refuses duplicate input. |
| `isUninitializedTodoStore` | Read-only: absent real Store root, or a real root containing only `.write.lock`, `.write.lock.*.tmp`, `.write.lock.recovery/`, `.cross-plan-recovery/`, and optional `notes/` containing only those same reserved entries, means uninitialized. Claim containers must contain only empty claim directories. Any note chain is data. Any manifest, member or other data means false; unsafe parent/root is never followed. | Advisory classification performs no recovery or deletion. A transient-only directory can still contain a live or unidentified owner; the initializer makes the authoritative decision under the lock. |
| Initial transient-root recovery | Capture real root identity; acquire the existing todo lock without creating a parent; collect only identity-proven dead temporaries and empty recovery claims. Recheck the same root and reserved-only layout while locked. Do the same for reserved-only notes residue. Release; recheck identity and emptiness; rmdir only those empty directories. A new lock between release and rmdir yields ENOTEMPTY → store_locked/retry. If a competing initializer removed the root first, re-evaluate the absent-root path; its final publication still wins through directory rename and the loser gets store_bootstrap_raced. | Live/foreign/unidentified owners remain `store_locked` or `lock_owner_unidentified` until their heartbeat is older than LOCK_STALE_MS (Store u03 N2), then the lock is recovered. Unremoved residue gets a manual next_action naming the root; no recursive residue deletion. Retry after owner exit or confirmed manual clearing. A replaced root containing data/manifest refuses `store_bootstrap_raced`; a replaced transient-only root refuses `authoring_activation_path_changed`. |
| Initial directory publication | After residue removal acquire identified todo and note locks in the private staged directory and keep it across the existing directory rename and verification/rollback. Both locks move with the directory; the shared primitive resolves its release path from rename state and the original real directory identity. | Other todo/note writers cannot append between publication and a failed initializer's rollback. Release the matching owner at its current path; no replacement owner or replaced directory is followed. Cleanup preserves a competing published store and its parent attributes. Existing `store_bootstrap_raced` covers a competing publication. Ordinary Store mutations require an existing parent and never mkdir a missing Store root; only the legacy g4 initializer explicitly creates it. A missing root gives `STORE_UNINITIALIZED/store_uninitialized` (see [No Store yet](#no-store-yet-is-uninitialized-not-inconsistent-anchor-uninit-2026-11-12)). New stores publish an empty notes/ directory; readers still see no chain. Fresh private stage locks never enter recovery-claim election; their configured claim paths are inside the moved stage. A contender whose temporary/parent disappears during open or link gets store_locked with retry-after-initialization/recovery next_action, including rollback races. |
| Windows authored directory publication collision (Snow White contract) | Authored initialization only; legacy g4 bootstrapImportedPlan is excluded. Only the final private-stage → Store-root rename catch may classify EPERM. After that error first prove the private stage still exists as the original real directory inode (rename did not move it). Then lstat the destination without following a symlink and read its canonical manifest; a real unchanged destination with a readable complete manifest proves competing publication. | Complete destination → existing STORE_WRITE_CONFLICT/store_bootstrap_raced. Existing incomplete/unsafe destination → STORE_WRITE_CONFLICT/bootstrap_destination_incomplete (reason authorized by Snow White), with original EPERM retained as cause. The next initial invocation reclassifies that destination: transient-only residue uses existing recovery automatically; member/unknown data stays store_already_exists, with manual restore guidance only for unknown/unsafe data. Absent/unobservable destination or changed stage → original EPERM; the author retries the same initial operation after the OS reader/permission condition clears, without any destination clearing. Protect existing bytes: no destination deletion/overwrite, unconditional absorption or retry. No new retry is added. Lock/fsync/cleanup EPERM is outside this mapping. |
| Note mutation | Require a real published Store root and manifest before creating the immediate notes directory; acquire its lock with createParent:false. | Existing NOTE_WRITE_CONFLICT/note_store_locked and next_action to initialize/retry; no missing Store ancestor is mkdir'd. |
| Legacy g4 bootstrap import (`bootstrapImportedPlan`) | initializeIfMissing remains a migration provenance path (ADR 0058 decision 7), outside authored initial publication. | Transient-only pre-existing roots are not deleted by this path; keep STORE_INCONSISTENT/artifact_missing with a manual recovery next_action. Fully absent root still uses its existing staged import bootstrap. |
| Legacy g4 initializeTodoStore | Retains its explicit createParent and direct artifact writes; this is not Plan create. | Pre-manifest member data remains data and classification is false. Restore/finish the same legacy initialization from its original inputs; never clear that root as transient residue. No legacy initializer transaction rewrite is included here. |
| `buildTodoPlan` | In the existing failed boolean-validation branch call the common `explainTodoPlan`. | Keep TypeError/message; attach reason→violation_kind, path→pointer and only present expected/actual JSON values. No independent Plan rule implementation. |

## Authoring input and diagnosis (w1/w5)

| Step / owner | Input and reads | Decision / output | Failure / recovery |
|---|---|---|---|
| Plan: create input | Current `lattice.plan_create_input.v4`, author actor/time/digest, full desired task/phase graph | Canonical input and a genesis plan; initial store or an additional plan in the same project | Invalid input returns existing INPUT_INVALID / plan_create_schema_invalid plus the shared validator's pointer and rule. Author corrects that field and resubmits; no store write occurs. |
| Plan: common plan validator | Plan schema, task/phase shapes, parent graph, strict collection ordering, topology/self digest | The same boolean validity for all existing readers; diagnostic entry returns the first failing pointer/rule. Create keeps existing task/phase authoring diagnostics; migrate keeps extraction-specific diagnostics and propagates common plan failures. | Invalid order identifies the failing collection index and ascending-unique key. Derived-plan migration failures remain INVALID_TODO_EXTRACTION / schema_invalid, never TypeError → CONTRACT_VIOLATION. No auto-sort silently changes authored input. |
| Store: initial or additional membership | Valid plan/genesis, g5 writer and optional featureChain; existing manifest and every current member re-read under recoverable lock for addition | Initial creation retains atomic directory publication. `appendAuthoredTodoPlan` returns the fresh read after ordinary genesis/replay and manifest-last publication. Existing members/repositories/manifest version remain intact; the member and repository counts have no cap (a chart of 257+ plans still activates; the old `members.length <= 256` check in `validateTodoManifest` protected nothing and made `plan create` fail permanently on a busy chart); result selects the requested plan, not the first member. No historical import or state carry. Store builder forwards common plan diagnostic details without changing its TypeError/message. | Project mismatch or existing plan key refuses publication to protect existing state; a new matching project/key can be submitted. A live pre-manifest owner returns STORE_WRITE_CONFLICT / store_locked; retry after owner exit. No overwrite/revision semantics are added to create. |
| Plan: status / successor | Valid store, current membership and task state | `can_create_plan` is true for an uninitialized or valid store; ordinary next-action priority still reflects active/ready work. Create returns its existing result schema. Migration remains the provenance-bearing import path. | Invalid store still requires the existing repair action before authoring. |

Focused validation: initial/additional authoring including phases and backchain,
unchanged existing membership, duplicate/project mismatch refusal, status/session
consistency, and malformed/unsorted graph pointers on create/migrate. Ship these
tables and implementation together, with Leviathan review and exact-commit
three-OS CI. Historical replay, readiness predicates and storage format stay in
their existing contracts.

`runPlanBackchain` also routes its existing additional-plan creation through
`appendAuthoredTodoPlan` with a g5 writer and featureChain. It uses ordinary
authored genesis, preserving its existing add-result/feature-context projection;
G4 migration remains historical import only. Both create callers select the
requested plan_key from returned members.

Plain create routes by published manifest presence: absent/ENOTDIR goes to the
initializer, present goes to append. This preserves the initializer's existing
unsafe-parent error; a false discovery classification alone does not mean a
valid Store. `isUninitializedTodoStore` remains the read-only discovery service; `lattice status`
and `lattice todo status` both use it, so an uninitialized Store reads as zero plans
with the create commands as next actions, never as `artifact_missing`.
Both Store transactions perform the authoritative layout/identity/race checks.

### No Store yet is uninitialized, not inconsistent (anchor-uninit, 2026-11-12; the anchor command is gone)

Found in the 0.93.0 production check: every todo
command that reads or locks the Store, answered `STORE_INCONSISTENT/artifact_missing`
(ref manifest) on a project whose `status` says `uninitialized`. "Inconsistent"
invites repair or deletion of a Store that does not exist yet.

| Where | Observed layout | Answer |
|---|---|---|
| `readTodoStoreView` manifest read (`readArtifact … missing: true`) | manifest absent and `isUninitializedTodoStore` true (no root, or only reserved lock/tmp residue) | `STORE_UNINITIALIZED/store_uninitialized {ref: .lattice/todo, next_action: lattice plan create --template --json}` |
| same | manifest absent, anything else present (members, note chain, unknown data) | unchanged `STORE_INCONSISTENT/artifact_missing {ref: manifest}` |
| `withLock` (ordinary writes, `initialize` false) | `.lattice` or `.lattice/todo` absent | `STORE_UNINITIALIZED/store_uninitialized` (same detail); still never mkdirs the root |
| `prepareAuthoredStoreRoot` cleanup | root vanished while held | `store_uninitialized` joins `store_locked`/`artifact_missing` as "already gone" |
| `readStoreStableWith` (`readTodoStoreStable` and the strict display read) manifest reads | same two layouts | same two answers, through the shared `readManifest` (display-uninit, 2026-11-12: these reads skipped `readTodoStoreView`'s classification) |
| Store display read / source (`readRawManifest`) | same two layouts | see [Store display DFD, No Store yet](dfd-store-display-read.md#no-store-yet-display-uninit-2026-11-12): read `unavailable` with that `inconsistency`, source exit 0 with a manifest diagnostic |

`status` answers an empty project with a success (zero plans plus the create commands). show/verify/start/notice ask about a plan,
task or record that cannot exist yet, so they refuse with the typed
`STORE_UNINITIALIZED` and the same create next_action. The legacy g4 bootstrap
(`appendImportedPlan` with residue) keeps its own `artifact_missing` manual-recovery
refusal below. Test: `test/todo-store-uninitialized.test.mjs`.

## Compatibility and identity

`lattice.project_status.v1` keeps its JSON fields and next_action key sets.
The meaning of can_create_plan expands to true for ready/active_run as well as
uninitialized; invalid remains false. `validateProjectStatus` changes its
ready/active_run requirement from false to true in the same diff. Ready/active_run next_action keeps its
existing work priority and command/reason shape; no authoring schema keys are
added there. Document this capability expansion for hooks/Peertable consumers
in the public contract, ADR 0058 supplement and release notes.

A store is uninitialized when its manifest and plan members are absent; an empty
directory containing only host-local lock/tmp residue is not a published store.
Store owns residue handling and identity/race checks before initial directory
rename activation (ADR 0058 decision 6). Store supplies the read-only
`isUninitializedTodoStore({repoRoot})` layout classification; Plan does not
duplicate its rules. Store checks layout, real identity and owner liveness,
reclaims only proven-dead known transients, then uses rmdir on the same empty
directory before stage rename. It preserves unknown files, members, manifest,
symlinks, live owners and unidentifiable legacy locks. A later initial operation
retries after the live owner exits; ordinary append does not create a missing
store root. Unexpected data or unsafe paths
retain the existing typed invalid state; existing published data is preserved.
Initial × initial creation keeps store_bootstrap_raced. Addition requires a
published manifest and uses the shared lock, so it cannot take the pre-manifest
initial path. CLI discovery is advisory; Store makes the authoritative checks.

Append authoring reuses lock → fresh forWrite read → absent key → staging outside
membership → manifest publication from the membership transaction. It does not
reuse initializeIfMissing, crossPlanDependencies, historical start/done,
narrativeAnchorSources, historical_import genesis or g4 writer.

## Diagnostic pointer spaces

`explainTodoPlan(plan)` is the single rule source; valid input returns null, and
`validateTodoPlan(value)` is exactly `explainTodoPlan(value) === null`. Failures
return reason/path and optional expected/actual; diagnostic objects are allocated
only on failure. Store buildTodoPlan retains TypeError/message and forwards the
diagnostic in error.detail, mapping reason → violation_kind and path → pointer:
`{violation_kind, pointer, expected?, actual?}`. expected/actual are omitted when
absent and are JSON values when present. Create/migrate keep these public keys.
Create's public detail retains its existing expected/actual fallback values
(`{schema}` / `{message}`); optional omission above describes Store's TypeError
detail and derived migration propagation.
Create input graph paths match plan paths for tasks/hard_dependencies/joins/
phases/phase_accept_dependencies. Computed predecessor/topology/plan digests are
not author fields; failures there are reported as derived-plan diagnostics.
Migrate retains explainTodoExtraction for input/provenance/ordering errors. A
subsequent derived-plan failure reports pointer_space=todo_plan plus task_id when
the path refers to a task; it never claims a filtered plan index is an extraction
index.
ADR 0181 canonicalization covers formatting/BOM/CRLF/digest/path normalization.
Create input arrays are sorted by the machine-completed create input step below
(u03p); other authoring artifacts are not sorted.

## Machine-completed create input (u03p, 2026-11-08)

Seat contract (boundaries.md): the AI writes intent; the machine derives facts.
Before validation, `plan create` and `plan revise` (its `desired`) complete every
`lattice.plan_create_input.v1`–`v5` object with `completeCreateInput(value, {env, now, projectId, planVersion})`
in `todo-authoring-input.mjs` (pure apart from the injected env/clock):

| Field | Completion | Row |
|---|---|---|
| `actor` | absent or null → the seat actor from `LATTICE_TODO_ACTOR_*` / host / user, the same resolver todo write commands use (`resolveTodoActor`, moved from todo-cli, with the u03s A57 rule: a set but non-identifier value is treated like an unset one, no refusal) | A81 |
| `recorded_at` | absent or null → the current time, strict ISO-8601 UTC milliseconds | A81 |
| `input_digest` | always recomputed (existing repairAuthoringArtifact); a supplied wrong value is replaced, not refused | A81 |
| `tasks`, `phases`, `hard_dependencies`, `joins`, `phase_accept_dependencies`, nested id lists | sorted into the validator's canonical order and exact duplicates dropped, for every create schema (v1–v5); entries with the same key but different content still refuse | A81s |
| `tasks[].design_memo` (v4/v5) | not filled: absent, null or blank refuses `DESIGN_MEMO_REQUIRED` at `/tasks/<i>/design_memo` of the file written (`/desired/...` inside a `plan_revise_input`) with the `NO_PLAN` prompt; only a written `NO_PLAN` records "no plan" (ADR 0181 8). `todo add` names `--design-memo`. The `--template` memos are blank, so nothing Lattice prints becomes a NO_PLAN nobody wrote. Already recorded memos are unchanged | A80, memo-no-fabrication (2026-11-12; the a11 fill that wrote `NO_PLAN` from absence is removed) |
| `phases[].required_evidence_slots` (v2–v5) | absent, null or empty → `["acceptance"]` (`DEFAULT_EVIDENCE_SLOT`): the phase asks for one acceptance evidence | a4 (2026-11-08) |
| `schema` v1–v3 | accepted again (`plan_create_schema_retired` removed); they build the older plan schemas they always built | A79 |

Refusals that remain: values the author wrote that are unreadable or name
nothing (identifier format, unknown phase reference, same key with different
content, graph cycles), each with pointer/rule/next_action.
`plan create --schema` and `docs/schemas/lattice.plan_create_input.v5.schema.json`
no longer list `actor`, `recorded_at`, `input_digest` or `design_memo` as required.

## First plan in one or two tries (a11, 2026-11-08)

Seat walkthrough: a 5-task plan took 13 `plan create` attempts. The author writes
intent (ids, titles, phases, edges); every key whose value is constant or
null is the machine's. Extends the u03p table above, same function
(`completeCreateInput`), same callers (`plan create`, `plan revise` desired):

| Field | Completion |
|---|---|
| `schema` | absent or null → `lattice.plan_create_input.v5` (the current create input) |
| `recorded_at` | an ISO-8601 date-time with an explicit zone (`Z` or `±hh:mm`) whose written fields survive the parse → its UTC `toISOString()` (milliseconds, `Z`); a rolled-over date (`2026-02-30`), a string without a zone (host-local, differs per host) or any other string stays as written and refuses at `/recorded_at` |
| `hard_dependencies`, `joins`, `phase_accept_dependencies` (v3–v5) | absent or null → `[]` |
| `tasks[].narrative_anchor`, `compile_binding`, `parent_task_id`, `narrative_ref` | absent → `null` |
| `tasks[].lane` | absent or null → `main` (no product branch reads the lane name) |
| `tasks[].done_condition` (v5) | absent → `null` (no condition written) |
| `phases[].gate_policy` | absent or null → `heavy` (display name only, schema note) |
| `phases[].predecessor_phase_ids` | absent or null → `[]` |
| edge refs: `hard_dependencies[].from/to`, `joins[].after[]/before`, `phase_accept_dependencies[].from/to` | absent `project_id`/`plan_key` → the input's own; an author only writes `task_id`/`phase_id` for an in-plan edge |

### Identity derived by the machine (a17, 2026-11-10)

Seat walkthrough 0.84.2: a first plan still took several attempts because
`project_id`/`plan_version` were required and the template invented them.
Both are machine facts (seat contract), so they leave the author's input:

| Field | Completion / refusal |
|---|---|
| `project_id` | absent or null → `runPlanCreate` passes the store's `project_id` when a manifest exists (read with `readTodoStore`), else the git repo root directory name as a todo identifier (lower-case, invalid runs → `-`, edge symbols trimmed, fallback `project`). Written but different from the store's → `INPUT_INVALID` / `project_id_mismatch` at `/project_id` with `expected` (store id), `actual`, next_action "omit it or set it to the store id", raised before Store is called (Store's own `STORE_WRITE_CONFLICT` check stays as the backstop) |
| `plan_version` | absent or null → `v1` for create; `plan revise` passes the active plan's version (the successor version is machine-computed anyway) |
| `plan revise` `desired.project_id` | same fill (`member.plan.project_id`); a different value refuses `plan_revise_identity_mismatch` at `/desired/project_id` with expected/actual; `plan_key` mismatch is unchanged |
| `--input <file>` location | `readAuthoringJsonFile` only reads JSON content, so an absolute path outside the repo is accepted (`resolveAuthoringInputPath` option `allowOutsideRepo`, `inputRef` = the absolute path). `todo note --input` and `--evidence` need repo files (git blobs) and keep the outside-repo refusal |
| `--template` | no `project_id`/`plan_version`; `plan_key` = repo root name as an identifier inside a git repo, `main` outside one |
| fresh-repo `status` / `session-context` | `next_action.command` = `lattice plan create --template --json` (a real command; `input_schema`/`schema_command` keys unchanged, status v1 is frozen) |
| schema text | `plan_create_input.v5` no longer requires `project_id`/`plan_version`; the scope-review pointer is the full argv `lattice plan scope-review --plan-input <file> --review <scope-review.json> --json` |
| design memo text (a22, memo-no-fabrication) | v4/v5 schema description says every task carries a design memo and that an omitted, null or blank one is refused at its pointer; `design_memo` is in the v4/v5 task `required` list |
| `plan scope-review` arguments (a22) | listed in `plan --help`; `--schema --json` returns the review schema; any other argv goes through `matchFlagCommand` (`--plan-input`, `--review` required, `--json` required) and a mismatch returns typed `INVALID_ARGUMENTS`/`plan_arguments_invalid` (`planArgumentFailure`, exit 2) instead of the plain usage line |
| duplicate ids (a27) | an id equal to its neighbour in `/tasks`, `/phases` or a phase id list is `violation_kind: duplicate` (the machine already sorts, so only duplicates remain); a real order problem stays `unsorted` |
| graph input (a27) | before `buildTodoPlan`, `describeCreateInputViolations` checks same-plan edge endpoints of `hard_dependencies` and `joins` (`unknown_reference` at `/hard_dependencies/<i>/<from\|to>/task_id` naming the missing task and the valid ids) and cycles among the plan's own tasks (`dependency_cycle_in_input` with `cycle: [task ids]`); both are `INPUT_INVALID`, so Store's `STORE_INCONSISTENT/dangling_dependency` and `DISPATCH_SHAPE_INVALID` stay backstops only |
| existing plan_key (a27) | `runPlanCreate` adds `plan_key` to Store's `STORE_WRITE_CONFLICT/plan_key_already_exists` detail, so the refusal names the key |
| `plan scope-review` unreadable review (a27) | a missing `--plan-input`/`--review` file is `INPUT_UNREADABLE/input_missing` with `input_ref` and `repo_root`; the CLI passes its flags, so next_action names the flag (`--review`) |
| `plan backchain` shape (a27) | `backchainShapeProblems` runs before `authoring_ref` is read: a missing or invalid `authoring_ref` is `PLAN_BACKCHAIN_INVALID/schema_invalid` at `/authoring_ref`, not `input_ref_invalid` on `--input`; `schema_invalid` carries `problems` (key shape with `missing_keys`/`unexpected_keys`, const, identifiers, ref) and the first problem's pointer |
| schema text (a27) | the v4/v5 top-level description no longer carries the Japanese `NO_PLAN` prompt (it stays on `tasks[].design_memo`) |
| `plan scope-review` input (a31) | the plan input may be create v4 or v5 (a missing schema reads as v5) or extraction v3/v4; `authoring_digest` is computed from the plan input's content (`todoSelfDigest`), and a written `input_digest`/`extraction_digest` must match it (`authoring_digest_mismatch` with `expected`); the review's `authoring_digest` and `review_digest` may be omitted and are filled by the machine (`completeReview`), a written one must match (`expected` on mismatch) |
| `goal`/`title` at create (a31) | still refused as unexpected keys at `/`; the repair adds that a plan is named by plan_key and that purpose, final outcome and acceptance go in `goal` of `plan backchain` (seat contract row) |

Edge direction (schema text and `--template`): `from` is the prerequisite,
`to` starts after `from` is done.

All problems at once: `validatePlanCreateInput` collects every independent
violation (top-level keys, schema, identifiers, actor, timestamp, each task's
keys/identifiers/design memo/done condition/phase reference, each phase's
keys/identifiers) before the graph build. The refusal keeps its code, reason
and the first violation's `violation_kind`/`pointer`/`expected`/`actual`
(guidance unchanged) and adds `problems`: every violation, grouped as top-level
keys and values, design memos, done conditions, non-authorable keys, then each
task, each phase and unknown phase references. The first violation keeps the
existing priority (design memo, done condition, then the rest).
A key-shape violation names `missing_keys` and `unexpected_keys`. The graph
build (cycles, unknown edge targets) runs only when no shape problem was found
and reports its one violation as before.

`lattice plan create --template --json`: deterministic, exit 0, no store or
repository read. Prints a minimal v5 input (two phases, three tasks, one edge,
only author-written keys) that `plan create` accepts after the author renames
ids and titles and writes each task's `design_memo`. The template's memos are
blank (`""`), never `NO_PLAN`: Lattice does not write NO_PLAN itself, so a verbatim
copy is refused with `DESIGN_MEMO_REQUIRED` and the prompt (Owner ruling
2026-11-12, memo-no-fabrication).

`plan show` (`lattice.plan_show_result.v1`, additive) adds
`hard_dependencies`, `joins` and `phase_accept_dependencies` exactly as the
plan stores them.

Guidance pointers move to v5: `CURRENT_CREATE_INPUT_SCHEMA`, status
`next_action.schema_command` and refusal `next_action` name
`lattice plan create --schema-version 5 --json`; `plan create --schema --json`
defaults to v5. Accepted schemas and builders are unchanged (v1–v4 still
accepted; backchain `authoring_ref` and scope-review keep their own input gates;
a backchain `authoring_ref` without `schema` now reads as v5 through the same
completion, and its gate decides as before).

Failure/recovery: everything still refused is a value the author wrote (an
unreadable id, a phase or edge naming nothing, same key with different content,
a cycle); the author fixes every listed pointer and resubmits. No store write
happens on refusal.

## Refusal guidance (u05, 2026-11-08)

Every refusal printed by `lattice plan create|revise|backchain` and
`lattice todo revise|revise-set|revise-phase|migrate|done` (and every other
todo command that shares the two printers) states, in one `lattice.cli_error.v2`
`detail`, the three keys of the seat contract (boundaries.md, error shape):

| key | value |
|---|---|
| `pointer` | Where to change: the existing pointer; else `violation_path` (`''` is the RFC 6901 document root and stays `''`); else the input pointer registered for the rule; the failing `--<flag>` for an argument refusal of `todo done` and `plan create|revise|backchain`; `null` otherwise (a store/plan state refusal, or another todo command's argument refusal, whose `next_action` is its `--help`). Always present. |
| `rule` | Which rule refused: an existing `rule`, else `violation_kind`, else `violation_reason`, else `reason`, else `message`. |
| `next_action` | How to fix: one concrete sentence naming the value, order, key, flag or state step (built from the rule and the existing `expected`/`actual`/`cause`/`task_id` values), or a runnable `lattice ...` command. An existing concrete `next_action` is kept; a placeholder token (`^[a-z_]+$`, e.g. `correct_the_reported_pointer_then_rerun_plan_create`) is replaced by the registered repair. |

Flow: refusal site (Plan or Store, unchanged) → `todo-cli` `typedFailure` /
`typedArgumentFailure` or `project-cli` `projectCliFailure` →
`cli-refusal-guidance.mjs` `withRefusalGuidance(error, context)` (pure,
Plan-owned; `context` = command and the `--plan`/`--task` values the CLI
parsed) → stderr. Other detail keys, codes and exit codes are unchanged. A rule
without a registered repair keeps its existing `next_action`, else gets the
command's `--help`. `todo-cli` keeps a TypeError's `detail` on
`CONTRACT_VIOLATION` (it was dropped). `todo done` argument refusals name the
failing flag, and `plan create|revise|backchain` argument refusals (missing
`--input`/`--json`, unknown flag, switch given a value) print the same
`lattice.cli_error.v2` (`INVALID_ARGUMENTS`, `plan_arguments_invalid`, the received
`arguments`) through `project-cli` `planArgumentFailure` instead of the plain usage
line; exit code 2 is unchanged. Both use `explainFlagCommand` with the command's
own flag spec. Store refusal sites are not edited; their guidance is derived
at the printer from the keys they already carry. Bridge, runtime and sensor
printers are outside this flow.

## Authored done condition (u12, agreed 2026-11-08)

Owner ruling 2026-11-08: each task's author defines its own done condition; Lattice
records and shows the text, never evaluates it, never chooses/assigns work and never
records done. Snow White approved name, scope and display; Ludmila owns and writes
the Store rows (branch ludmilla/u12-store, merged into this PR).

| Step / owner | Input and reads | Decision / output | Failure / recovery |
|---|---|---|---|
| Plan: create/add input | `lattice.plan_create_input.v5` = v4 plus per-task `done_condition` (string or null; `design_memo` text rule with null allowed). v1–v4 inputs and their outputs are unchanged. | v5 builds `lattice.todo_plan.v8`; v4 still builds v7. Plan builders that derive a successor (plan-backchain, project-cli phase builders, todo-split) emit v8 when the predecessor is v8. | Invalid text → INPUT_INVALID at `/tasks/<i>/done_condition`; author corrects and resubmits. |
| Plan: create/revise `touches` (a3c, ADR 0204 §6) | `lattice.plan_create_input.v6` = v5 plus per-task `touches {owns[], reads[]}` (`path` or `path#function`); never the default (`plan create --schema-version 6 --json` prints it). | `splitTouches` (todo-declaration) turns the input into the v5 one before completion and validation, so the stored plan and its digest are the v5 ones; after the plan is written `declareTouches` (todo-cli) declares each task's row through `declareOnAdd` (Resolve → `concern_anchors` / `read_anchors`); the result carries `declarations.<task_id>` (only when a task has touches; `plan revise --dry-run` declares nothing). | Bad `touches` shape → INPUT_INVALID `plan_create_touches_invalid` at `/tasks/<i>/touches`; a name that does not resolve → `declarations.<id>.written: false` with the nearest names, the create/revise stays done; fix the names and run `witness declare`. v5 input with `touches` → the usual unknown-key refusal. |
| Plan: authoring normalizer (u03, v5 input only) | v5 input sets whose order carries no authored meaning: `hard_dependencies`, `joins` (by id), each `joins[].after`, `phase_accept_dependencies`, `phases` (by phase_id), `phases[].predecessor_phase_ids`, `phases[].required_evidence_slots` | Sorted into the canonical order the plan validator already requires and exact duplicates dropped, before validation. `tasks` and every other list are never reordered. Stored plans are already canonical, so digests are unchanged: a sorted equal desired plan stays `plan_revise_unchanged`. | Non-identical entries with the same key (two joins with one id, two phases with one id) still refuse at their pointer. v1–v4 keep `unsorted_or_duplicate_collection`. |
| Store: plan v8 contract (Ludmila) | `lattice.todo_plan.v8` = v7 + task `done_condition` (string or null, always present) | Validator/explain, isPhase/isDecoupledPhase, rank 5; no regression v8→v7 on every revision route (`REVISION_INVALID/done_condition_schema_downgrade`); phase_todo_revision v3 desired v5/v7/v8, v4 and v5 desired v7/v8. | Old readers reject v8 (UNSUPPORTED_SCHEMA); every shared-store member CLI runs the release before the first v8 write. |
| Plan: projections | v7/v8 task | `todo show`/`todo next` task object, `plan show`, `status --json` ready-task entries (the shared `computeReadyFrontier` entries, so `todo migrate` `connected_frontier` too) and the MCP seat task object carry `done_condition` (v7 → null). Hard-coded v5/v7 lists in todo-status and project-cli use the store-view helpers so v8 is included. | Projection only; readiness and lifecycle unchanged. |
| Display: Gantt detail (Snow White reviews; in this PR by her ruling) | `task.done_condition`, including the unverified-state raw member through Snow's tolerant `plan` projection (u01) | Detail shows a `終了条件` section (escaped plain text) after the design memo; null or non-string shows nothing; the prose byte budget counts it. Gantt schema lists (gantt-html-shared, gantt-layout) include v8. | Display-only. |
| Plan & Store: authored task `kind` (Owner decisions 2026-12-12, 2026-12-13) | `plan_create_input.v4`/`v5`/`v6` and `plan_revise_input.v1` **required** `tasks[].kind` (`'task' \| 'bug'`); omitted or `null` has no default. The `--template` output states `kind: 'task'` on every task | `validatePlanCreateInput` refuses a missing/`null` kind (`required_missing`) or another value (`enum_mismatch`) at `/tasks/<i>/kind` with a next_action naming `"task"`/`"bug"`. After validation `dropDefaultTaskKinds` normalizes `'task'` to canonical omitted (existing `todo_plan.v7`/`v8`/`v9` digests unchanged) and `kind: 'bug'` stays on bug tasks (`taskV6`/`v8`/`v9`). Stored plans keep reading without `kind` (omitted = task): readers, `todo-store-view` and projections are untouched; internal revisions built from a stored plan (`desiredFromPlan`, split hold task) state `kind` explicitly (`task.kind ?? 'task'`). Projected on bug tasks in `plan show`, `todo show`, `todo display read --open`, and `todo display history`; `authoredSurface` logs `changed: kind` on toggle. | Missing/invalid `kind` → `INPUT_INVALID` (`required_missing`/`enum_mismatch`) at `/tasks/<i>/kind` naming `['task', 'bug']`. |

Patent: authoring and projection are outside claims 1–12; no claimed mechanism
(impact estimation, overlap resolution, parallel hold/commit/resume, runtime
conflict detection and targeted replanning) is touched.

## Purpose authoring gate (ADR 0208, p2)

`lattice.plan_create_input.v7` is v6 plus a required `purpose` per task (first key, before `title`) and builds `lattice.todo_plan.v10`; it is the default when `schema` is absent. `validatePlanCreateInput` runs `explainPurpose` (`src/todo-purpose-chain.mjs`): empty → `PURPOSE_REQUIRED`; `NO_PLAN` or a `<…>` placeholder → `purpose_placeholder_refused`; a restatement of `title`/`design_memo` → `purpose_restates_work`, each at `/tasks/<i>/purpose` with a Japanese `prompt`. v1–v6 inputs still create legacy plans. The result and `plan show` carry `purpose_chains` (every root down to its goal task), derived read-only from the plan's edges; full contract in `dfd-purpose-chain.md`.
