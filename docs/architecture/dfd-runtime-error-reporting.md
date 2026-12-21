# Runtime error reporting: signed send and verified receipt

Owner: Lattice Runtime (`src/runtime-error-reporting.mjs`, config reader in `src/runtime-errors.mjs`, CLI entry in
`bin/lattice.mjs`). Decision: [ADR 0207](../adr/0207-runtime-error-report-signed-by-signer-command.md), on the base
of [ADR 0193](../adr/0193-product-owned-runtime-error-reporting.md). Part of the *Error reporting + infrastructure* row
of the [function map](function-map.md). Reporting owns the config, the error store, and its delivery state and lock.
BugHub and the auth module are reached through their public contracts (HTTP intake, the configured signer argv), never through their files.

## Functions and state ownership

| Function / owner | Inputs and callers | Output / owned state | Failure handling |
|---|---|---|---|
| `readRuntimeErrorReportingConfig` / `runtime-errors.mjs` | Every reporting function; `runtimeErrorReportingEnabled` is its `enabled` | `{enabled, signer, url, url_invalid}` or `null` from `runtime-error-reporting.json`; the file is written only by `setRuntimeErrorReporting` | No file, wrong schema, symlink or unreadable: `null` (not enabled). A `signer` of the wrong shape reads as absent; a non-empty malformed `url` is distinguished from an absent/empty `url` (`url_invalid: true`) so Stage 1 returns `invalid_url` instead of collapsing to `not_configured`. `LATTICE_RUNTIME_ERROR_REPORTING=0` skips the default location. |
| `setRuntimeErrorReporting(enabled, options, {signer, url})` / reporting module; called by `reporting enable\|disable` | CLI flags `--key-id --signer-cwd --url -- argv` | Atomic write of the config; keeps the current signer/url when none is given | `invalid_signer` / `invalid_url` throw before any write; a bad flag set is a usage error (exit 2). |
| `reportRuntimeErrors`, `verifyRuntimeErrorReporting` / reporting module; called by `report`, the detached `report --auto` child and `reporting verify` | Config, store snapshot of pending records (verify: empty arrays), delivery state | One `result` (outcome, reason, http status, counts); delivery state `runtime-errors-delivery.json`; store ack | Every outcome below is returned, none throws; no outcome ends reporting for good. |
| `claimAutoReport` / reporting module | Detached auto child after the pending snapshot and initial pacing check | Owner-only `runtime-errors-delivery.json.lock`, using the Runtime lifecycle lock | Rechecks pacing under the lock. A live owner returns `throttled auto_report_in_progress`. |
| `sendReport` / reporting module | Config, snapshot | Report body (7 fields), signature, one POST, verified receipt | Returns an outcome; never writes the ack itself. |
| `signWithSigner` / reporting module | `signer` argv/cwd, `<ts>\n<sha256 hex>` | 64-byte r||s or an outcome | Input file in the store's owner-only folder, removed on every exit; 30 s timeout kills the signer. |
| Signer command / auth module caller (main-server: `auth sign` with a fixed cwd; other hosts: ssh forced command) | stdin = the input file | stdout = base64 r||s or 64 raw bytes; exit code | Not owned by Lattice; Lattice only reads exit code and stdout. |
| `receiptSignatureValid` / reporting module | `report_id`, `received_at`, reply `sig`, BugHub response public key (constant in the module, injectable in tests) | boolean | Any malformed input is `false`. |
| `runtimeErrorAutoReportDue` / reporting module; called by the CLI before it spawns the child | Config, store diagnostics, delivery state | boolean (requires enabled, signer, and a valid configured URL) | Any error or missing/invalid URL: `false`. Runs no signer. |
| `acknowledgeRuntimeErrors` / store (`runtime-errors.mjs`) | Called only after a verified receipt | `acknowledged_through` | A failed ack is `unconfirmed ack_not_recorded`; the next send repeats the total. |

## Data flow of one send

| Stage | Producer → consumer | Fields / transform | Persistence |
|---|---|---|---|
| 1 Gate | CLI → `reportRuntimeErrors` / `verifyRuntimeErrorReporting` | enabled? supported OS? signer set? valid `url` configured (no default intake URL)? | None. Without a signer: `signer_missing`; without a URL: `not_configured`; with a malformed URL: `invalid_url` — no signer process, no network, no `runtime-errors-delivery.json` write (fixing `--url` self-exits immediately without 1h cooldown). |
| 2 Pending and claim | store → reporting | `runtimeErrorsSnapshot(acknowledged_through, 256)` | Empty: `nothing_pending`. `--auto` checks pacing, acquires the delivery lock, then rechecks pacing with fresh delivery state. |
| 3 Body | reporting | 7-field report, `observed_at` = max(now, record times); over 512 KiB: `rejected report_too_large` | None. |
| 4 Signing input | reporting → file | `<ts>\n<sha256 hex of body bytes>` | Temporary file in the store folder, removed after the run. |
| 5 Sign | signer → reporting | exit 0: r||s; exit 1: `signer_refused`; other / timeout / malformed: `signer_failed` | None. The signer's stdout is read up to 1 KiB and never recorded. |
| 6 Send | reporting → BugHub intake | `Authorization: BugHub-ES256 key_id, ts, sig`; body bytes | Auto records `last_attempt_at` with a null outcome before the POST. Claim write fails: `store_unavailable`, no POST. No answer: `unconfirmed`. |
| 7 Receipt | BugHub → reporting | 200 + `accepted` + same `report_id` + `sig_alg` `ES256` + valid `sig`; else `unconfirmed` (200) or `rejected`/`unconfirmed` (other status) | None. |
| 8 Ack and pacing | reporting → store, delivery state | ack `next`; `last_attempt_at`, `last_outcome`, `attempted_through` | Written for every attempt that reached stage 4 or later, success or not. |

## States and exits

The auto child holds the delivery lock through the result and releases it on exit. Runtime lifecycle recovery reclaims a dead owner or an aged incomplete lock on a subsequent attempt. If the owner dies after recording the pre-POST timestamp, that timestamp paces auto retries for one minute. Only a completed unsuccessful attempt activates the same-report one-hour cooldown. Manual `report` and `reporting verify` bypass both the lock and the auto pacing check.

| Outcome | Means | Records | Next |
|---|---|---|---|
| `delivered` | verified receipt, ack written | acked | none pending |
| `nothing_pending`, `disabled`, `unsupported`, `signer_missing`, `not_configured`, `invalid_url`, `store_unavailable` | nothing was sent | unchanged | `signer_missing`: `reporting enable --key-id`; `not_configured` / `invalid_url`: `reporting enable --url <valid-url>` (immediate self-exit, no cooldown); others: environment |
| `throttled` | delivery lock held by another auto attempt or pacing (1/min, same failed report 1/h) | unchanged | after release and the applicable interval |
| `signer_refused`, `signer_failed` | not signed, not sent | pending | pacing retries it like a failed send; the total sent later may be larger |
| `rejected` | BugHub answered 4xx (or the report is too large) | pending | pacing; the operator reads `reason` |
| `unconfirmed` | no answer, 5xx, or a receipt that does not verify | pending | pacing; BugHub does not count the same total twice |

## Limits (Owner ruling 2026-12-12)

The local error store has no record cap (it was 256 and threw `store_overflow`, losing reports); records are deduplicated by fingerprint
and expire by retention. `runtimeErrorsSnapshot` has no default limit. One report still carries at most 256 records (BugHub per-request
intake); the rest go in the next report.
