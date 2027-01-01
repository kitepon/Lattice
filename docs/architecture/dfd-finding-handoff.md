# Data flow: edit advisory and who to tell (finding-handoff-authoring, 2026-12-01)

Status: implementation contract for Plan/lifecycle (Alice), from the Owner's follow-up on
`lattice-plan-quality-20261201`. Builds on [dfd-plan-draft](dfd-plan-draft.md); owners in [function-map](function-map.md).

Purpose: when an edit leaves work that nothing needs, the author who made the edit gets, in the ordinary result, the finding and an explicit
advisory request to tell the chart representative which task, why it was flagged and the proposed change. Lattice sends nothing, asks for no
approval and waits for no answer; the author decides whether and how to tell.

| Owner / step | Input / read | Output / decision | Failure / recovery |
|---|---|---|---|
| Plan: `cutOffByEdit(before, after)` (`plan-edit-advice.mjs`) | The plan before and after the edit (hard edges, joins and phase accepts inside the plan) | The tasks that served a goal before (a goal = a task nothing waits for) and serve none after: the span the edit cut off. New tasks and unrelated purposes are not judged; a task a join still waits on stays served. | Pure function; nothing is read from outside the two plans. |
| Plan: `planEditAdvice` | Result above, member task states | `lattice.plan_edit_advice.v1` `{advisory: true, plan_key, findings[], handoff}`; each finding is `unused_output` `{task_id, task_state, candidate: 'retirement', cause: 'cut_off_by_edit'}`; retired tasks are skipped; null when nothing was cut off (then the result has no `advice`). | Never throws into the edit: the write is already committed or previewed. |
| Plan: `findingHandoff` | Findings, Store `readTodoChartMeta({repoRoot}).created_by` | `lattice.finding_handoff.v1` `{request: 'advisory', delivery: 'none', recipient: {role: 'chart_representative', created_by, source, lookup}, items[{task_id, finding, why, proposed_change, task_state?}], ask}`. A `duplicate_result` finding (kept as authored, now with `task_ids`) yields one item per provider task, named by its task id with the result ids in `why`; a duplicate whose results come only from observations or open questions has no task to change and yields no item. Only `unused_output`, `duplicate_result`, `planned_provider_has_observation` and `completed_result_matches_planned` are handed off; `observation_unresolved`/`observation_noted` (missing or unread evidence) never are, so missing evidence alone is never a retirement candidate. | A missing, empty or unreadable chart meta gives `created_by: null` and `lookup` naming `lattice charts list --json` `charts[].created_by` (or asking who created the chart); the advisory is still returned. |
| Store (unchanged owner of the identity) | `.lattice/chart.json` | K4 `readTodoChartMeta({repoRoot}).created_by` is the single owner source of the chart representative; K1 `charts list --json` `charts[].created_by` exposes the same value to hosts; BellTeam routes to the creator. Plan reads it, never writes it. | See [dfd-charts-read](dfd-charts-read.md). |
| Plan: where the advisory is returned | Ordinary public edits | `plan revise` (`advice` on the result, dry-run included), `todo predecessor add|remove` and `todo dependency connect|disconnect` inside the plan (`advice` on their results), `todo revise` and `todo revise-phase` (`advice` on the receipt, `result_digest` recomputed), `plan backchain --input` revising a plan (`advice`), `plan backchain --draft` preview and publish (`draft_findings` plus `finding_handoff`, null when no finding is handed off). `todo done` returns `advice` (`trigger: 'done'`, `completed_task`) on its normal result; a progress-time edit (`start`, `note`, retire) needs no preview and is not assessed. |
| Plan: `completionAdvice` (`todo done`, inside `mutate`) | What the completing write committed and the Store returned from it: the plan of that version, the task states of that snapshot, the recorded `message` and `test_result` (bounded text) and the event digest; the backchain binding of that version. No chart read is added, evidence-free completion skips the advisory, and a concurrent edit cannot change which version is described (`advice.plan_version` = the result's `plan_version`) | With recorded evidence and a feature chain: each live task providing a result with the identical capability and acceptance as one the completed task provides → `completed_result_matches_planned` `{task_id, completed_task, feature_id, evidence: {event_digest, message, test_result}}` (the accepted record, not a presence flag); another acceptance or scope is a different result and is not flagged; an evidence file or message alone is never taken as equivalence (the proposal says to compare scope); no evidence given or no chain = no candidate. (A predecessor left unfinished cannot be assessed: `done` refuses while one is, so that case does not arise.) Completion, its state and recorded evidence are written first and untouched; `result_digest` covers the added field. A message or file text is never used as proof of equivalence: only the identical declared capability and acceptance flag a task, and the proposal asks to compare scope. | An advisory failure is swallowed: completion is never refused or delayed by it. | Persistence, exit status, readiness and the normal result fields are unchanged; the new fields are additive. |

Boundaries kept: no message, DM or approval request is made by Lattice; the draft and ordinary edit contracts are as in
[dfd-plan-draft](dfd-plan-draft.md) and [dfd-plan-revise](dfd-plan-revise.md); cross-plan edges are outside the span.


## Open-tree audit as notices (i2, Owner 2026-12-05, Snow White's contract)

Purpose: the cleanup of dead ends no longer depends on someone editing the right span. On every write that changes a plan or a task, Plan audits
only the open trees (the same open/closed split as `display read --open`: a tree of `projectTodoTrees` with `finished < total`; closed
trees stay in history and are never audited) and turns each finding into one notice for the flagged task's lane. Advisory only: it never blocks a
write, readiness or completion, the machine deletes nothing, Lattice sends no message. One delivery route: the existing notice contract
([dfd-done-notice](dfd-done-notice.md)): returned in `notices` of the write, listed by `todo notice list`, acknowledged by `todo notice ack`;
BellTeam's relay forwards it like a startable notice.

| Owner / step | Input / read | Output / decision | Failure / recovery |
|---|---|---|---|
| Plan: `projectAuditNotices({repoRoot, store})` (`todo-chart-audit.mjs`; reads each open plan's backchain binding file) | Store view, `projectTodoTrees` (open trees), per plan with an open task: `readPlanBackchainBinding`, in-plan hard edges, joins, phase accepts, cross-plan edges, task states and lanes, `readTodoChartMeta().created_by` | Findings over unfinished tasks of open trees: `unused_output` (a plan bound to a goal: the task is not reached from the goal results' provider tasks through the plan's own edges, joins and phase accepts; a light edit does not rewrite the chain, so the plan's edges are the truth), `duplicate_result` (in-plan predecessors of one task whose chain results have the identical capability and acceptance; each lists the others in `related_task_ids`), `goal_not_declared` (a plan with no recorded goal: the task is the end of an open tree: nothing in the plan, no join and no cross-plan edge waits for it). For a terminal unused output, the proposal includes the [goal link step](dfd-plan-draft.md#link-a-terminal-result-to-the-goal). A task with no lane has no recipient and gets no notice. | An unreadable binding reads as no goal for that plan; nothing is refused. |
| Plan: the notice | One finding | `lattice.todo_notice` shape of the startable notice plus `kind: "audit_finding"`, `finding`, `why`, `proposed_change` (English; the wording of the finding handoff), `related_task_ids`, `chart_owner` (K4 `created_by`; with none recorded, the agent that made the plan (its genesis actor), so the finding never names nobody; null only when neither is known and the summary then says how to record a creator; named so the task owner knows whom to report to, never a recipient), `waiting: []`, `waiting_digest` = the no-waiters digest, `triggers: []`, one-line `summary` ("<plan>/<task> 「<title>」: <why>. Proposed: <proposed_change>. Report this to the chart owner <chart_owner>."), `next_action` (the command of the proposal). `lane` = the flagged task's lane = the only recipient. `notice_id` = sha256 of canonical `["audit_finding", plan_key, task_id, finding, []]`: one per task and finding while it stands, whatever its siblings do and across plan versions; `why`, `summary` and `related_task_ids` follow the current siblings (a task in two sibling groups gets one notice naming both). A `duplicate_result` notice says the declared result and acceptance are identical, that nothing is to be done if each task covers a different part, and that one is retired only if they are the same work (the same wording as the draft handoff). Startable notices gain `kind: "startable"`; a notice without `kind` is startable. | — |
| Plan: where it appears | `openNoticeView` = startable notices + audit notices | `notice list [--lane L]` (unacked by default), `notice ack --lane L --notice id` (key = notice_id + no-waiters digest, recipients [lane]; no Store format change), and `notices` of the result of every write that changes a plan or a task (`done`, `retire`, `start`, `retract`, `reopen`, `block`, `unblock`, phase writes, `revise*`, `split`, `predecessor`, `dependency`, `plan create|revise`, `plan backchain` publish): the notices open after the write and not before it. `connect priority` still looks only at startable notices. | A projection failure after a committed write gives `notices: null` + `notices_unavailable`; `notice list` recovers. |
| Close | the finding no longer holds | The notice is simply not listed (task linked to a goal, retired, finished, tree closed). An acked finding stays quiet while it stands. | — |

Cost: two reads of the Store view per write (before and after, as the release notices already do) plus one small binding-file read per plan with an
open task; measured on a copy of the bellteam chart in the PR.

## One audit notice per task and finding

### Function

```mermaid
flowchart LR
  Audit["auditFindings (one entry per sibling group)"] --> Merge["projectAuditNotices merges by plan, task and finding"]
  Merge --> Id["notice_id: plan, task, finding (no siblings)"]
  Merge --> Text["why and related_task_ids follow the current siblings"]
```

### Data flow

```mermaid
flowchart LR
  Chain["identical declared capability and acceptance"] --> Findings["findings"]
  Findings --> Notice["one notice per task and finding"]
  Notice --> Lane["the task's lane"]
  Lane -- "notice ack" --> Ack["ack by notice_id"]
```

### State

| State | Event | Next State |
|---|---|---|
| none | the finding starts to hold | open |
| open | the lane acks it | acked |
| open | a sibling is done, retired or added | open (same notice_id) |
| acked | a sibling is done, retired or added | acked |
| open or acked | the finding no longer holds | none |
