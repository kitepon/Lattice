# Dashboard start notice and stop (F6)

Owner ruling 2026-12-05 (comprehensive audit F6, option a): the dashboard keeps starting as before; a command that
starts it says so in one line, and `lattice todo dashboard stop --json` stops it. Owner: Snow White (display and
distribution). Lifecycle, records and signalling rules stay those of [ADR 0157](../adr/0157-dashboard-daemons-are-discoverable-by-record.md);
see the Dashboard row of the [function map](function-map.md).

## Data flow

| Step | Input → output | Failure / automatic exit |
|---|---|---|
| Start | chart write hook after the write (`ensureActiveProjectDashboard`, F20) or `lattice status` (`runProjectStatus`) → `ensureTodoDashboardActivity({…, stderr})` → `ensureTodoDashboardDaemon` | Unchanged: reuse/adopt returns the descriptor; only the spawn path returns it with `started: true`. |
| Notice | `started: true` → one stderr line `lattice.dashboard_started.v1` `{started:[dashboard supervisor, dashboard daemon], pid, url, stop, message}`; the activity carries it as `notice` (`todo dashboard ensure` prints it in `activity.notice`) | stdout keeps its one JSON result. Reuse prints nothing. A dashboard failure still never fails the write (ADR 0181). |
| Stop | `todo dashboard stop --json` (no repo, before the dispatch pre-hook) → `stopTodoDashboardDaemon` under the startup lock: descriptor + per-pid records → `stopStrayDaemon` (attested only: HTTP shutdown, then SIGTERM, then SIGKILL) → remove records and descriptor → wait until the stopped daemons' lifecycle runs are no longer `active` (supervisor exits when its child closes) | Result `lattice.todo_dashboard_stop_result.v1` `{stopped, daemon_pids, supervisor_pids_running, unresponsive_pids, message}`. A live pid that does not answer as ours is listed, never signalled (pid reuse). No runtime directory = nothing running. |
| Restart | next chart write or `lattice status` | Same Start path; nothing remembers the stop. |
