# DFD — bridge persistence across OS adapters (t08, 2026-11-07)

Scope: how `lattice bridge setup|reconfigure|disable|status` and the delivery
recovery inside `lattice todo dashboard ensure` reach the OS persistence entry,
and what each adapter owns. The claimed product logic (plan/impact/runtime) is
not touched; this is the display-and-delivery seam of
[function-map.md](function-map.md) row "Dashboard + network".

## Selection (bridge-cli.mjs `platformLaunchAgent`)

| `process.platform` | Adapter module | Persistence entry | Supervision after start |
|---|---|---|---|
| `darwin` | `bridge-launch-agent.mjs` | LaunchAgent plist `dev.kitepon.lattice.bridge` (launchctl bootstrap) | launchd KeepAlive |
| `win32` | `bridge-startup-folder.mjs` | `%APPDATA%\…\Startup\LatticeBridge.vbs` + descriptor/pidfile under `%LOCALAPPDATA%\Lattice\bridge-startup` | `bin/lattice-bridge-supervisor.mjs` (restart loop) |
| anything else (Linux containers, BSD) | `bridge-detached-supervisor.mjs` | `<seat root>/bridge-linux/descriptor.json` + `supervisor.pid` (`<seat root>` = `bridgeConfigPaths(env).root`, per seat since t07) | `bin/lattice-bridge-supervisor.mjs`, spawned detached by the installer; no login/boot entry |

The adapter is the only code that touches its OS tool. Before t08 the fallback
branch was the macOS adapter, so every Linux `dashboard ensure` probed
`/bin/launchctl`, raised `BRIDGE_LAUNCHCTL_UNAVAILABLE` inside delivery recovery
and exited non-zero although the lifecycle write had already succeeded.

## Flows

| Step / function | Input and reader | Output / failure | Persistence owner |
|---|---|---|---|
| `runBridgeCli setup/reconfigure` → `configureBridge` | argv listen/hub/dashboard; `bridge.json` | new config (`updated_at`), operation lock | bridge-config |
| `launchAgent.snapshot({env})` | adapter state files (plist / launcher+descriptor / descriptor) | `{installed, split, …Content}`; fs errors typed | adapter (read only) |
| `launchAgent.install({config, previousListen, env})` | config, resolved node/bridge/supervisor executables, registrar env | starts the bridge under supervision; waits for `bridge-daemon.json` + `/__lattice/bridge-health` carrying the new `instanceToken`; timeout → `BRIDGE_*_START_FAILED`; rollback via `restore(snapshot)` | adapter writes its entry; bridge daemon writes `bridge-daemon.json` |
| `runBridgeCli disable` → `launchAgent.disable({snapshot, listen})` | snapshot, witnessed listen | attempts authenticated supervision + bridge stop, removes entry; `{removed, stopped}` separates entry removal from confirmed termination (Linux: skipped/unconfirmed stop → `stopped:false`); rollback via `restore` | adapter |
| `runBridgeCli status` / `bridgeDiagnostics` → `bridgePersistence` | `snapshot` + `describe` | `{state: installed/not_installed/unreadable, node_path, node_exists, bridge_path, bridge_exists, loaded}`; any string-coded error → `unreadable`, never thrown | none |
| `todo dashboard ensure` → `ensureProjectDashboardDelivery` → `recoverConfiguredBridge` → `bridgeDiagnostics`; missing/broken persistence or runtime → `runBridgeCli reconfigure` → `configureBridge` → `launchAgent.install`; then `verifyBridgeHubDelivery` | `bridge.json`, adapter snapshot, runtime identity, hub heartbeat | `lattice.dashboard_delivery.v1` receipt: `hub_delivered` / `local_only` / `failed(reason)`; CLI exit follows the receipt | bridge-config rewrites `bridge.json`; adapter rewrites its entry and starts supervision; on a write, dashboard-delivery writes the receipt on stderr only when it is `failed`: `local_only` / `bridge_only` (the seat's choice) and `hub_delivered` (nothing to act on) stay silent; `todo dashboard ensure` still returns every receipt in stdout `activity.delivery`, and `bridge setup/reconfigure` keep printing their own confirmation |

## Linux adapter (`bridge-detached-supervisor.mjs`)

| Operation | Sequence | Files under `<seat root>/bridge-linux/` |
|---|---|---|
| snapshot | mkdir 0700; read `descriptor.json` as UTF-8 (`optionalFile`: ENOENT → null; other fs errors propagate; no strict-file or size validation) | read |
| describe | parse descriptor → `{node_path, node_exists, bridge_path, bridge_exists}` | read |
| install | resolve node/bridge/supervisor executables → read pidfile identity → observe process birth → SIGTERM only on exact identity match → observe exit/changed birth or an unobservable outcome ≤10 s → write descriptor atomically (0600; schema `lattice.bridge_supervisor_descriptor.v1` + `nodePath`) → await launch (`spawn(node, [supervisor, descriptor], {detached, stdio: ignore})`, then `unref`) → `waitForBridgeStartupReady` | write `descriptor.json`; supervisor writes `supervisor.pid` (Linux: JSON `{pid,birth}`, birth = `linux:<boot_id>:<starttime>`; Windows keeps its numeric pidfile) |
| disable | attempt authenticated supervisor stop → rm descriptor + pidfile → `{removed: snapshot.installed, stopped: confirmedTermination}`; no signal or unobservable outcome → `stopped:false` | remove |
| restore | attempt identified supervisor stop → if snapshot installed: rewrite descriptor, await launch again, optionally await readiness for rollback config | rewrite |

Supervisor loop (`bin/lattice-bridge-supervisor.mjs`, all OSes): write own identity to the
pidfile → spawn bridge → on exit wait 3 s and respawn. Every 3 s it re-reads the pidfile;
another identity there means a second launch on the same descriptor took ownership, so this
supervisor stops its bridge and exits (self-exit for a duplicate launch). A missing pidfile
changes nothing.

Shared helper ownership: `bridge-startup-folder.mjs` is the canonical owner of
`supervisorDescriptor` (descriptor schema, forwarded registrar/config environment)
and `waitForBridgeStartupReady` (5 s token-authenticated health wait). Linux imports
these two functions; its `optionalFile`, `atomicFile`, executable validation and
`stopRunning` remain local. Windows alone uses its local `strictFile`/64 KiB check.
Linux startup timeout is `BRIDGE_DETACHED_SUPERVISOR_START_FAILED`; rollback readiness
uses `BRIDGE_DETACHED_SUPERVISOR_ROLLBACK_FAILED`.

Identity protection prevents a stale pidfile from signaling a reused PID. Stop-state
transitions: valid saved identity + same observed birth → signal → observed identity
is absent or has a known different birth → confirm termination, await socket stop → remove pidfile → continue install/disable/restore; missing, malformed,
legacy numeric, unknown-birth or mismatched identity → no signal → remove pidfile →
continue with stop outcome false. An unavailable process observation before signaling
also takes the no-signal transition. After signaling, a null observation means known
absence and a nonempty different birth means the authenticated process has exited;
only these confirmed outcomes return true. A null birth or observer error means
unobservable, clears the pidfile and continues with stop outcome false, without
asserting termination. `disable` propagates that outcome as `stopped`; `removed`
continues to describe entry removal.
A matching supervisor that does not exit within 10 s produces
`BRIDGE_DETACHED_SUPERVISOR_STOP_FAILED`; install/CLI rollback retains its existing
error handling. The writer records identity before spawning the bridge. Non-Windows
fallback hosts use the same observer's native birth value; Windows's numeric writer
and taskkill reader are unchanged.

A dead legacy numeric record is discarded and the next install starts a fresh
identity-aware supervisor. A live legacy supervisor cannot be authenticated from
its numeric record and is neither adopted nor stopped; its owner must retire it
through an authenticated mechanism before upgrading, or both supervisors may
remain running. Clearing its pidfile does not prove that process has exited.

shortcut: no boot/login persistence on Linux (containers restart the seat's
`setup.sh`, which re-runs `bridge reconfigure`); upgrade to a `systemd --user`
unit when a Linux seat runs on a host with a user session manager.

Bridge relay (SEC-164): the bridge relays `GET` and `HEAD` only (405 otherwise), answers 404 for every `/__lattice/` path except its own `/__lattice/bridge-health`, compares the instance token in constant time, and forwards `x-lattice-surface` only as the hub's `public-hub` mark (any other client value is dropped).

Setup lock: `.lattice-setup.lock` records `{pid, created_at}`; a lock whose owner process is gone, or an ownerless one older than 10 minutes, is removed by the next setup, so a killed setup cannot block later ones.

## Public hub terminal registry

The hub daemon (`bin/lattice-hub.mjs`) owns one active `terminals.json` under
`LATTICE_HUB_RUNTIME_DIR` or `~/.lattice/hub`. When `LATTICE_HUB_RUNTIME_DIR` is set (non-empty),
it must be an absolute path; a relative path fails startup with `LATTICE_HUB_RUNTIME_DIR_INVALID`
(protecting against reading the wrong directory and exposing hidden projects by missing
`public-visibility.json`; self-exit: pass an absolute path or unset it and restart). `bin/lattice-hub.mjs`
prints the active `runtime_dir` on startup. The disk format and the
[registration protocol](../adr/0162-bridge-hub-registration-protocol.md) stay compatible.

| Flow | Input and output | State owner |
|---|---|---|
| Bridge heartbeat → hub registration → `applyBridgeHubRegistration` | Complete list of served projects, terminal fields and the socket peer address → accepted routes | The hub updates `terminals.json` atomically under its registry mutex. |
| Bridge heartbeat → hub registration → terminal secret (SEC-163) | `x-lattice-terminal-secret` header; the hub's `terminal-secrets.json` (0600, SHA-256 digests only) | Only `ENOENT` is treated as an empty secret store `{}`. A corrupt/malformed JSON or invalid-schema `terminal-secrets.json` is quarantined (bounded to 3 copies, matching `terminals.json` quarantine) with stderr warning `LATTICE_BRIDGE_HUB_SECRETS_QUARANTINED`, then read as `{}` (self-exit: hub recovers while alerting operator). A non-`ENOENT` I/O or permission read error throws `BRIDGE_HUB_TERMINAL_SECRETS_UNREADABLE` without overwriting existing digests (protecting against identity takeover and overwriting existing state; self-exit: operator fixes permissions/I/O and the next registration succeeds without restart). First registration of a terminal id, or an entry that predates secrets (trust on first use), issues a secret once in the 200 body (`terminal_secret`); the bridge stores it 0600 in its `bridge-hub-terminal.json` and never records or prints it. Every later registration for that id must present it: missing → 401 `BRIDGE_HUB_TERMINAL_SECRET_REQUIRED`, wrong → 403 `..._INVALID`, nothing written. | An id held by another terminal moves only when the caller also presents that owner's secret (`x-lattice-adopt-secrets`: `{terminal_id: secret}`), on `adopt` or once the owner is offline; otherwise it is reported in `rejected` until the expiry sweep removes the entry. Self-exit: a bridge refused (401/403) for 150 s (hub TTL 90 s + sweep 30 s + margin) writes a new terminal id and no secret and registers as a new terminal; the hub drops secrets of terminals with no entries, and expired entries are removed before each registration is judged. |
| Bridge heartbeat → hub registration → caps (SEC-163) | Registry size and the socket peer address | At most 4096 entries, 256 terminals and 16 terminals per source address; a new terminal beyond a limit gets 429 `BRIDGE_HUB_REGISTRY_FULL` and nothing is written; a terminal already registered may keep refreshing. The default store caches the parsed registry by file identity (ino, size, mtime), so public GETs do not re-parse an unchanged file. | Room returns when entries expire (120 s after the last heartbeat). |
| Visitor → hub project proxy → terminal bridge | Hub reads a live route and uses its address and port as the upstream socket destination, including after a hub restart. At 90 seconds without a heartbeat the route is shown offline and the proxy reports 503. Within those 90 seconds a terminal that slept or moved answers 504 `BRIDGE_HUB_UPSTREAM_CONNECT_TIMEOUT` after 3 s without a TCP connection, or `BRIDGE_HUB_UPSTREAM_HEADERS_TIMEOUT` after 30 s connected without response headers (F2, performance audit 2026-12-05; it used to wait for the OS SYN timeout, ~130 s); a refused connection answers 502 `BRIDGE_HUB_UPSTREAM_REFUSED`. These 502/504 answers follow the browser page rule of the next row but one. Once headers arrive nothing is timed out, so the SSE `/events` stream stays open however long it is silent, and an upstream failure after that only drops the connection; no page is written into the stream. | The same registry supplies the route. The visitor request does not write it. Self-exit: each timer belongs to one request and is cleared by its headers, error or close. |
| Hub start → registry cleanup → subsequent sweeps | At startup and every heartbeat interval (30 seconds), remove rows whose last heartbeat was at least 120 seconds ago. The extra 30 seconds allows one heartbeat interval of offline status. A row normally leaves the file within 150 seconds of its last heartbeat, even with no visitors or registrations. | Cleanup shares the heartbeat mutex across read, filter and atomic write. Error emits a warning and retries on the next sweep. Shutdown cancels the timer and lets a running cleanup finish. |
| Visitor → unknown hub route, unknown project, offline project, or unreachable terminal | `Accept` containing `text/html` receives the branded hub page (`renderBridgeHubNotice`, `noindex`) with a way back to the public list and `https://kitepon.dev/`; any other client keeps the `lattice.bridge_hub_http_error.v1` JSON. The page is English (`lang="en"`, links `/en/projects/` and `https://kitepon.dev/en`) when the path is under `/en/` or the query has `lang=en` (so `/en/projects/<id>/`, which moves to `?lang=en`, stays English), else Japanese (`/projects/`, `https://kitepon.dev/`). The status (404 / 503 / 502 / 504) does not change. | None: a read-only response; the registry is not written. |
| Expired project → ordinary heartbeat | An expired route is unknown (404) until a bridge advertises the project again. | The ordinary heartbeat restores its route without operator action. |

### Registration source address

`POST /__lattice/hub/register` is accepted only from loopback (the hub's own machine) by
default; any other source address gets 403 `BRIDGE_HUB_REGISTER_SOURCE_NOT_ALLOWED` before the
body is read, so nothing is written. `LATTICE_HUB_REGISTER_FROM` widens it: `private`
(loopback, RFC 1918, link-local, 100.64.0.0/10, IPv6 ULA/link-local) or `any`. Any other value
stops the hub at start (`LATTICE_HUB_REGISTER_FROM_INVALID`). The source is the socket address;
a header is never trusted to prove a caller is local. A same-host reverse proxy or tunnel makes
outside callers look like loopback, so unless the setting is `any` a request carrying
`Forwarded`, `X-Forwarded-For`, `X-Real-IP` or `CF-Connecting-IP` gets the same 403 before the body is
read. Bridges register directly and send none of these. A hub that must take registrations through
a proxy has to set `any` and keep the registration path off the proxy's public side. Operators whose seats register over a LAN must set `private` (or `any`) when
upgrading. State: none; the setting is read once at start.

### Public and publishing hostnames

`bin/lattice-hub.mjs` passes the optional comma-separated
`LATTICE_HUB_READ_ONLY_HOSTS` setting to `startBridgeHubServer`. The
hub normalizes it the same way it normalizes `LATTICE_HUB_ALLOWED_HOSTS`.
Unconfigured hubs keep their existing publishing hostnames. In the public
demo deployment, the edge proxy preserves the public Host header and the
publishing hostname is reachable over the local network.

| Entry | Request flow | State and recovery |
|---|---|---|
| Public hostname | GET landing, project chart and events reach the read paths. The terminal registration path is absent. Other methods receive 405 with `Allow: GET` before the handler reads or proxies the request. | Prevents unauthenticated Internet traffic from replacing routes in the registry or invoking writes through an upstream. Viewers use the same GET URLs. |
| Publishing hostname | Ordinary registration and heartbeat reach the existing handler, but only from a permitted source address (next paragraph). | The heartbeat writes the registry. A bridge that posts to a public hostname uses the configured local hub address to register. |

Allowed-host count and project ids per hub registration have no cap (were 32 and 256). The hub's registry caps (4096 entries, 256 terminals,
16 per address) stay: they protect the registry file from unauthenticated registration floods and leave by TTL expiry.
