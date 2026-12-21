# Dashboard start notice and stop (F6)

Owner ruling 2026-12-05 (comprehensive audit F6, option a): the dashboard keeps starting as before; a command that
starts it says so in one line, and `lattice todo dashboard stop --json` stops it. Owner: Tove (display and
distribution). Lifecycle, records and signalling rules stay those of [ADR 0157](../adr/0157-dashboard-daemons-are-discoverable-by-record.md);
see the Dashboard row of the [function map](function-map.md).

## Data flow

| Step | Input → output | Failure / automatic exit |
|---|---|---|
| Start | chart write hook after the write (`ensureActiveProjectDashboard`, F20) or `lattice status` (`runProjectStatus`) → `ensureTodoDashboardActivity({…, stderr})` → `ensureTodoDashboardDaemon` | Unchanged: reuse/adopt returns the descriptor; only the spawn path returns it with `started: true`. |
| Notice | `started: true` → one stderr line `lattice.dashboard_started.v1` `{started:[dashboard supervisor, dashboard daemon], pid, url, stop, message}`; the activity carries it as `notice` (`todo dashboard ensure` prints it in `activity.notice`) | stdout keeps its one JSON result. Reuse prints nothing. A dashboard failure still never fails the write (ADR 0181). |
| Stop | `todo dashboard stop --json` (no repo, before the dispatch pre-hook) → `stopTodoDashboardDaemon` under the startup lock: descriptor + per-pid records → `stopStrayDaemon` (attested only: HTTP shutdown, then SIGTERM, then SIGKILL) → remove records and descriptor → wait until the stopped daemons' lifecycle runs are no longer `active` (supervisor exits when its child closes) | Result `lattice.todo_dashboard_stop_result.v1` `{stopped, daemon_pids, supervisor_pids_running, unresponsive_pids, message}`. A live pid that does not answer as ours is listed, never signalled (pid reuse). No runtime directory = nothing running. |
| Shutdown over HTTP (SEC-164) | `POST /__lattice/shutdown` (Windows background dashboard daemon only) with header `x-lattice-shutdown-secret` | The background dashboard daemon writes a per-daemon secret (0600, `daemons/<pid>.shutdown-secret`, removed with its record) and accepts a stop only with it (403 otherwise); the stop commands read it from there. Interactive `lattice todo gantt serve` never registers `onShutdown` (`onShutdown: null`) and stops via `SIGINT`/`SIGTERM`/process exit, so no unauthenticated HTTP shutdown endpoint is exposed. | Read-time check, no stored state; the secret dies with the daemon. |
| Port override (`LATTICE_DASHBOARD_PORT`) | env `LATTICE_DASHBOARD_PORT` | Valid integer `0..65535` binds that port (`0` = OS-assigned ephemeral port); unset or `""` uses the silent default (`0` in daemon, `DEFAULT_PORT` in registry). Any non-empty invalid value emits one stderr warning `LATTICE_DASHBOARD_PORT_INVALID` naming the invalid value and actual fallback port (`0` in daemon, `DEFAULT_PORT` in registry), without blocking `lattice status` autostart. | Warning only; autostart continues on the fallback port. |
| Dashboard request guard (SEC-164) | `Host`, `Origin` | Answers only a `Host` of `127.0.0.1`/`localhost`/`[::1]` with the daemon's own port, and an `Origin`, if present, that is loopback (403 `DASHBOARD_REQUEST_FORBIDDEN`). A request the hub relays (`x-lattice-surface: public-hub`) is exempt from the Origin check; its Host is already the bridge's upstream. | Read-time check, no stored state. |
| Restart | next chart write or `lattice status` | Same Start path; nothing remembers the stop. |
