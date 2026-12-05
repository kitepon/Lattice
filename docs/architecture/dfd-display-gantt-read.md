# Gantt display: verified, unverified, last-verified and unavailable rendering

Status: display half implemented in `src/todo-gantt-display.mjs` (tolerant projection, banner and
empty state, head token, per-project memo/reader) and wired by
`createTodoGanttDisplayServing` in `src/todo-cli.mjs` into both serving paths; it consumes the
Store's `readTodoStoreForDisplay` / `readTodoStoreDisplaySource` exports of `src/todo-store.mjs`
directly. Connected to the [Store display read](dfd-store-display-read.md).
Delta 2026-11-08 (guards.remove-unnamed): `unverified` added; `unavailable` only when nothing is readable.
Delta 2026-11-08 (u03 D-gantt, guards.remove-unnamed): the render path itself never refuses on scale,
cycle, independence drift, invalid edge, embedded prose, page size or an invalid presentation file; it
draws what it can and attaches notices (see "Render notices").
Implementation starts after the PR55/56 merge and the bounded shared-Store recovery,
and after Leviathan reviews this row together with the Store row.
Owner: Snow White (display: gantt HTML, SSE, public dashboard daemon, banner and
empty state). Store owns the read, the checkpoint and the typed inconsistency.

## Problem this removes

Since 2026-11-07 23:26 JST the public roadmap has returned HTTP 500
`STORE_INCONSISTENT` for the whole page. One stale cross-plan connection pair
makes the strict read throw, and `finishRequestFailure` turns any thrown read into
500. A read-only view stops as a whole because of a write-side consistency fault.

## Current call sites (all change together)

| Caller | Today | After |
|---|---|---|
| `bin/lattice-dashboard.mjs` registry `render` / `readHead` (public daemon) | `readCachedStore` (process-local `createTodoStoreCache`, manifest-only identity) | `readTodoStoreForDisplay({repoRoot})` |
| `src/todo-cli.mjs` `serveGantt` startup, `render` / `readHead` (local live gantt) | `readTodoStoreStable` (startup also read strictly for `project_id` and plan keys) | `readTodoStoreForDisplay({repoRoot})`; startup takes `project_id` / plan keys from the display result (`unavailable`: the repository's registered `.lattice/project.json` id, else a fixed route id) and starts in every state |
| `src/todo-gantt-live.mjs` request/SSE handling | thrown read → 500 / SSE `lattice-error` and stream closed | consumes the typed result; no 500 for a typed Store display result |

`renderTodoGanttForProject`, `ganttLiveHeadDigest` and the other one-shot CLI
renders keep their strict reads; only the two serving paths above change.

## Data flow

| Step | Input → output | Failure / automatic exit |
|---|---|---|
| Read | `readTodoStoreForDisplay` → `{state, store, verified_at, source, inconsistency, dropped_members}` | Store-owned; no recovery and no writes from the display. |
| Precedence (one rule) | see the state table below | The Store returns exactly one state; the display never re-orders it. |
| `verified` | `store` → existing `renderTodoGanttForProject({readModel: store})` | Page is identical to today. |
| `unverified` | current manifest members read raw by the Store's public reader (no lock, recovery, writer or validation; shape `{project_id, manifest, members:[{descriptor, plan, snapshot}]}`, no schema guarantee; `plan` is the member's raw plan file and is `null` when unreadable, with a Store `dropped_members` entry `{plan_key, plan_ref, code, reason}`) → display-owned tolerant projection into the renderer's read model: task states and phase states from `snapshot`; titles, lanes, phases and `hard_dependencies`/`joins` edges from `plan` when present (an edge with an unknown endpoint, a self edge or a cycle-closing edge is dropped and named; `plan:null` falls back to task ids in one lane without edges). A member, task, phase or edge that cannot be projected is dropped and named, like a Store `dropped_members` entry; its neighbours still render, never a 500. Banner and empty state name only `plan_key`, `code` and the reason slug, never `plan_ref` / `snapshot_ref` → renderer with every current-file overlay omitted, plus a banner: "未検証の現在の状態を表示中。計画は整合していない: `code` / `reason`", the fixed list of omitted overlays, and each dropped member named | Shows what the Owner needs to judge remaining work while the store is inconsistent. Never stamps `verified_at`, never feeds the checkpoint. Overlays are omitted because computing them can reach strict Store validation. |
| `last_verified` | checkpoint `store` only → renderer with every current-file overlay unconditionally omitted, plus a banner at the top: "最後に確認できた状態（verified_at）を表示中。現在の計画は整合していない: `code` / `reason`" and the fixed list of omitted overlays | Overlays (presentation, independence frontier, seam proposals, notes, structures, narratives) read current files and would render plausibly against an older store, so none is computed: no overlay I/O while degraded, including in the head token. |
| `unavailable` | zero members readable and no checkpoint → HTTP 200 HTML empty state naming `code` / `reason`, no gantt | Not a guard: nothing is refused, there is nothing to show. No 500. Self-exit: the next poll that can read any member bytes returns `unverified` (or `verified`), and SSE reloads the page. |
| Public diagnostic | `inconsistency` → banner and empty state | Show only `code` and the `detail.reason` slug; other detail fields never leave the server. In `unverified` and `last_verified` the page and diagnostic never claim validation. |
| `verified` render fault | A `verified` read model whose page body cannot be drawn (a task's `narrative_ref` file or line is gone: `narrative_missing`, `narrative_line_missing` and the other typed narrative reasons; Store verification does not read them) | The typed `TodoStoreError` becomes the page's `inconsistency` and the page is drawn as `unverified` (overlays omitted, so no narrative is read) with the banner plus a one-line hint to run `lattice todo verify`; HTTP 200, never the raw `lattice.todo_gantt_http_error.v1` JSON. An untyped error still fails the request. Live head is unchanged (the state stays `verified` in `displayHeadDigest`; the page re-renders when the Store source or an overlay input moves). |
| Change detection | `readTodoStoreDisplaySource({repoRoot})` (same fields as `source`, unverified, never displayed) → compare with the token observed at the last full-read attempt, memoized per project next to its result (not the result's `source`, which in last_verified is the checkpoint's and in unavailable is null). The raw read of `unverified` is the same full read on the same memo/ceiling path: an inconsistent store with an unchanged token reuses the memoized `unverified` result and adds no read loop | Equal → reuse the memoized result, degraded or not; different, first observation, or token recovery after a failure → full `readTodoStoreForDisplay`. A token change during an attempt invalidates the memo for the next poll. A probe failure falls back to one full read; a persisting identical failure must not loop full reads every 500 ms. A full revalidation at least every ~30 s lets same-head repairs exit on their own. In-flight reads and the memo are shared per project. Ships in the same unit as the daemon switch. |
| Head token | digest of `source` + `state` + `inconsistency.code`, plus the existing overlay digests only in `verified` | A plan-scoped-only append moves `source` and reloads connected pages (today's `ganttLiveHeadDigest` binds only `manifest_digest`). A state change also reloads them via the existing SSE path. |
| SSE | `state` events carry the token; `lattice-error` is kept only for faults outside the typed display result | The stream no longer closes on a typed inconsistency. |
| Real server faults | renderer bug, I/O fault outside the Store result, a thrown (untyped) Store read | Still 500 with the existing `lattice.todo_gantt_http_error.v1`. A thrown read is memoized under the observed source token like a probe failure: an unchanged token with a persisting fault does not re-run a full read every poll; the ~30 s revalidation still applies. |


### Served surface and language (F7, F2, F14)

Owner rulings 2026-12-05 (comprehensive audit F7/F2/F14). One rendered page; `todo-gantt-live.mjs` decides per request
who is reading and in which language. Nothing here reads or writes the Store.

| Step | Input → output | Failure / automatic exit |
|---|---|---|
| Surface | request header `x-lattice-surface` → `hub` only when it is `public-hub`; `bridge-hub-server.mjs` sets it on every request it relays (a browser's own value is overwritten) | Absent or other value = the user's own viewer. A wrong value only changes wording; it protects nothing, so it is not checked further. |
| Language | query `lang` → `english` only when it is `en` | Default Japanese. The EN hub landing links `/projects/<id>/?lang=en`; `/en/projects/<id>/…` 301s to `/projects/<id>/…?lang=en` (other query kept); `/` with one project redirects keeping `?lang=en`. |
| Header | `brandHeader({english, hub})` (no language switch: English is reached only through `?lang=en`) → local: `Lattice` + 工程表/Chart, back `/projects/` (`?lang=en`); hub: kitepon.dev link + 公開工程表/Public chart, back `/projects/` or `/en/` | Local never carries 公開 or kitepon.dev (F7). |
| List and 404 | `dashboardHtml(projects, english)`, `notFoundHtml(code, path, surface)` | The list page is loopback-only (the hub serves its own landing). 404 keeps its status; kitepon.dev only when `hub`. |
| English | page → `englishGanttHtml` (`todo-gantt-english.mjs`): each text node and attribute value replaced by a whole-value phrase or pattern; `<html lang>` → `en`; live-status strings in the controller script | The embedded JSON data and styles are untouched; an author's text stays unless it is exactly a viewer phrase. A phrase without an entry stays Japanese (recorded shortcut). |
| Selected task (F14) | controller `select` → `history.replaceState(…'#task=<plan>/<task>')`; overview/Escape removes it; on load `#task=` selects the matching detail | Live reloads (`location.reload()`) and shared links keep the hash, so the same task opens again. An unknown task id leaves the overview. |

### Serving cost (performance audit 2026-12-05: F1, F6, F14)

Nothing here changes what a page shows for a given chart state; only how often it is computed and how it travels.

| Step | Input → output | Failure / automatic exit |
|---|---|---|
| Shared render (F1) | page requests for one project while its `render` runs → that one render; `liveHtml` (surface, language) still runs per request | A shared render can predate a request by at most one render. The page carries the head it was drawn from, so the SSE `state` comparison reloads it if the chart moved meanwhile. A failed render fails every request that shared it (500 as before); the next request renders again. |
| Shared head (F1/F6) | the poll and every new SSE connection of one project share one in-flight `readHead` | Same value each caller would have read; nothing is kept after the call settles. |
| Compression (F1) | `Accept-Encoding` names gzip (not `q=0`) → page body gzip-compressed (about 1/20) with `content-encoding: gzip`; every page response carries `vary: accept-encoding` | SSE, health, list and errors are not compressed. The hub and the bridge relay the header unchanged. |
| Hidden tab (F6) | `visibilitychange` to hidden → the controller closes its `EventSource` (badge 進捗: 一時停止); visible → reconnect, and the first `state` reloads the page if the head moved | A project with no open stream is not polled. The watchdog does not reconnect a hidden tab. |
| Overlay head (F6, visible tab) | `createGanttOverlayHead` (one per serving = repoRoot): key = the Store read model object + `ganttOverlayFingerprint` → reuse the last `ganttLiveHeadDigest` while the key is equal; otherwise rebuild it. The fingerprint is the ino/size/mtime/ctime of every other overlay input: per plan `notes/<plan>/**` (task chain active + sealed), `structure/<plan>.json`, and in every `plans/<plan>/<version>/` the `independence.json`, `seam-proposal.json` and `structure/**`; plus HEAD read from `.git` (`HEAD`, the ref it names, `packed-refs`; git dirs from one `rev-parse --absolute-git-dir --git-common-dir`). A plan whose note signature is unchanged reuses its note-head binding. Within one computation all overlays share one async `git rev-parse HEAD`; `changedPathsSince` runs async too | Note appends and artifact writes do not move the Store source token (it is manifest + plan digest + journal heads), so the read model alone would miss them: the fingerprint covers them, and HEAD moves (ADR 0129 Decision 6). The fingerprint is taken before the rebuild, so a change during it rebuilds again next poll. A full rebuild without any reuse runs at least every `GANTT_DISPLAY_REVALIDATE_MS` (30 s), which also re-resolves the git dirs. Errors are not cached. The structure overlay still reads HEAD with sync git, only when the head is rebuilt. |
| Layout (F14) | `assignWaves` drains a FIFO (a wave is the longest path from a source, independent of order); `orderLayers` keeps one position map current; gap/port positions are looked up in index maps; crossing bridges hoist their y-range end | Output is byte-identical (layout digests unchanged). Bridges stay proportional to the crossings drawn. |

The page's 接続 list (`renderTodoGanttForProject`) comes from one `listAllTodoConnections(store)` call (Plan:
one readiness build for every task, same entries and order as the former per-task `listTodoConnections`).

### Render notices (u03 D-gantt)

Reading is not writing, so nothing is protected by refusing a drawing. Each former refusal now
draws and adds one `{code, message, detail}` notice under its old code; the notices are
`layout.notices` (layout, present only when non-empty) plus the renderer's own, shown as one visible banner (same look as the
state banner) at the top of the diagram legend, and also returned as `rendered.notices`.

| Former refusal (code) | Now |
|---|---|
| `TODO_SCALE_EXCEEDED` tasks > 2000 | first 2000 in task-ref order drawn; the rest and their edges dropped; notice counts and limit |
| `TODO_SCALE_EXCEEDED` edges > 8000 | first 8000 in edge-key order drawn; notice counts and limit |
| `TODO_LAYOUT_CYCLE` | of the tasks the topological pass cannot reach, those that only hang below a cycle are peeled off; the remaining cycle tasks are taken in ref order and each edge among them pointing back is left out, so every later step sees a DAG; notice lists the cycle tasks and the cut edges |
| `TODO_LAYOUT_INDEPENDENCE_DRIFT` | the task is left unmarked; notice lists it |
| `TODO_LAYOUT_INVALID_INPUT` for an edge (endpoint missing, self edge, not a task ref, malformed join) | the edge is skipped; notice lists it. A malformed read-model or member shape still refuses: there is nothing to draw |
| `TODO_SCALE_EXCEEDED` embedded prose > 8 MiB | the overflowing design memo / done condition is replaced by an "omitted" text, narrative bytes are not counted (never rendered), overflowing notes are left out; notice counts them |
| `TODO_SCALE_EXCEEDED` page > 24 MiB | re-render without embedded prose; if still over, serve it with the notice |
| `PRESENTATION_INVALID` (render use only) | the file is ignored, defaults used, notice carries the reason. No write path stores presentation through this module, so nothing else changes |

Self-exit: the next render of a corrected input draws no notice.

### State precedence (one ordered rule)

| Order | Store condition | State shown | Banner says |
|---|---|---|---|
| 1 | strict read succeeds | `verified` | nothing (page as today) |
| 2 | strict read fails, at least one current member readable raw | `unverified` (current raw), even if a checkpoint exists | "未検証の現在の状態", `code` / `reason`, dropped members |
| 3 | strict read fails, no current member readable, checkpoint exists | `last_verified` | "最後に確認できた状態（verified_at）", `code` / `reason` |
| 4 | strict read fails, nothing readable, no checkpoint | `unavailable` | empty state with `code` / `reason` |

Current raw outranks the checkpoint: the Owner reads the page to judge the current
plan, and an older verified page would hide work already recorded. A member whose
snapshot is unreadable or unparsable is dropped and named; the other members still render.

The display never writes the checkpoint, never labels `last_verified` as current,
and never authorizes a mutation from a display result.

## Coach review

Leviathan, 2026-11-08 (/srv/bellteam/bots/bot-c859d9f1/docs/reviews/lattice-store-display-read-review-20261107.md):
boundary accepted; R1 (no overlays in last_verified), R3 (source token + memo + ~30 s
revalidation) and R4 (head token binds source) are applied above. The memo compares against the token observed at the full read; display row closed. R2 (publish the
checkpoint only when `source` changes), the token export and the `verified_at`
stamped at observation start belong to the Store row.

## Changed-range checks (implementation only)

Typed `STORE_INCONSISTENT` with readable members → 200 `unverified` page (banner, no `verified_at`, checkpoint untouched) even when a checkpoint exists; one unparsable member → only that member dropped and named; a member that parses as JSON but has a malformed or missing task/phase field → only that member (or task/phase) dropped and named, page 200; no readable member with a checkpoint → 200 `last_verified` page with its `verified_at`; nothing readable and no checkpoint → 200 empty state; strict success
after either → the token changes and SSE triggers a reload; `last_verified` → no
overlay output and the fixed omitted list shown; a plan-scoped-only append → the head
token changes; equal source token → no full read until the ~30 s revalidation, including while degraded (last_verified or unavailable with an unchanged token); a persisting probe failure → no 500 ms full-read loop; the
public diagnostic carries only `code` and the reason slug; a renderer fault → 500 as today; one-shot CLI
gantt still fails strictly on the Store read (not on rendering). Render notices: over-limit tasks/edges, a cycle, drifted independence, a bad edge, over-budget prose, an over-sized page and an invalid presentation each give a 200 drawing plus a notice and no throw. Prior gantt suites are not repeated.
