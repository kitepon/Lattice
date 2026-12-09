/**
 * LatticeSensor MCP Server
 *
 * Model Context Protocol server that exposes LatticeSensor functionality
 * as tools for AI assistants like Claude.
 *
 * @module mcp
 *
 * @example
 * ```typescript
 * import { MCPServer } from 'lattice sensor';
 *
 * const server = new MCPServer('/path/to/project');
 * await server.start();
 * ```
 *
 * Runtime modes (decided in {@link MCPServer.start}):
 *
 * - **Direct** — one process serves one MCP client over stdio. The pre-#411
 *   behavior; used when the user opts out (`LATTICE_SENSOR_NO_DAEMON=1`), no
 *   `.lattice/sensor/` is reachable, or the daemon machinery fails for any reason.
 * - **Proxy** — what an MCP host actually talks to when sharing is on: a thin
 *   stdio↔socket pipe to the shared daemon. The proxy carries the #277 PPID
 *   watchdog, so a SIGKILL'd host reaps its proxy promptly. It loads neither the
 *   engine nor the tool handlers (and runs no liveness-watchdog process) unless
 *   the daemon never comes up and it falls back in-process. See {@link ./proxy.ts}.
 * - **Daemon** — a *detached* background process (its own session/process
 *   group) that serves N proxies over a Unix-domain socket / named pipe,
 *   sharing one LatticeSensor + watcher + SQLite handle. Spawned on demand; never a
 *   child of any host, so it survives individual sessions and is reaped by
 *   client-refcount + idle timeout. See {@link ./daemon.ts} and issue #411.
 *
 * The detached-daemon + always-proxy split is the fix for the review finding
 * that the original in-process daemon (a) was the first host's child, so closing
 * that terminal severed every other client, and (b) disabled the PPID watchdog,
 * regressing #277 (orphaned daemons on host SIGKILL).
 *
 * The mode is decided here with light modules only; engine, session, transport
 * and daemon are `import()`ed inside the mode that needs them, so a proxy
 * session (one per seat) stays near the cost of a bare Node process.
 */

import * as fs from 'fs';
import * as path from 'path';
import { spawn, StdioOptions } from 'child_process';
import { resolveServerRoot, getLatticeSensorDir, DATABASE_FILENAME } from '../directory';
// Heavy modules (engine, session, transport, daemon: ~140 modules, ~50 MB) are
// imported inside the mode that needs them, never here: a session that only
// proxies to the shared daemon must stay a thin pipe. Type-only imports erase.
import type { MCPEngine } from './engine';
import type { MCPSession, MCPStartupReceipt } from './session';
import type { Daemon } from './daemon';
import { clearStaleDaemonArtifacts, isProcessAlive } from './daemon-registry';
import { connectWithHello, runLocalHandshakeProxy, DaemonSocketOutcome } from './proxy';
import {
  readWriterLock,
  assertNoRebuild,
  releaseWriterLock,
  tryAcquireWriterLock,
  cannotWrite,
  projectWritable,
  ProjectNotWritableError,
} from './writer-lock';
import {
  canProbeDaemonIdentity,
  DAEMON_STARTUP_GRACE_MS,
  daemonStartupDeadline,
  decodeLockInfo,
  getDaemonPidPath,
  getDaemonSocketCandidates,
  probeDaemonIdentity,
} from './daemon-paths';
import { getTelemetry } from '../telemetry';
import { LatticeSensorPackageVersion } from './version';
import { EARLY_PPID } from './early-ppid';
import { supervisionLostReason, parsePpidPollMs, parseHostPpid } from './ppid-watchdog';
import { installMainThreadWatchdog, WatchdogHandle } from './liveness-watchdog';
import { armStartupHandshakeTimeout } from './startup-handshake';
import { treatStdinFailureAsShutdown } from './stdin-teardown';
import { HOST_PPID_ENV } from '../extraction/wasm-runtime-flags';

/** Default worker cap for a direct (single-client) session; see MCPEngineOptions.queryPoolDefaultMax (#1465). */
const DIRECT_QUERY_POOL_MAX = 2;

/**
 * Env var that marks a process as the *detached daemon* itself (set by
 * {@link spawnDetachedDaemon} when it re-invokes the CLI). Without it a
 * `serve --mcp` invocation is a launcher that connects-or-spawns; with it, the
 * process IS the daemon and must never try to spawn another (infinite spawn).
 */
const DAEMON_INTERNAL_ENV = 'LATTICE_SENSOR_DAEMON_INTERNAL';

/**
 * Retries for the detached daemon arbitrating the O_EXCL lock against a racing
 * sibling. Tiny — the lock resolves on the first round in practice; the retries
 * only cover clearing a genuinely stale (dead-pid) lockfile.
 */
const TAKEOVER_MAX_RETRIES = 5;
const TAKEOVER_RETRY_DELAY_MS = 100;

/**
 * A fallback that serves reads without a watcher or a writer lock (#1963).
 * Say so on stderr: otherwise a session that quietly stopped syncing looks
 * the same as a healthy one in the logs.
 */
async function readOnlyFallback(holder: string): Promise<MCPEngine> {
  process.stderr.write(`[LatticeSensor MCP] Serving reads in-process without auto-sync: ${holder}.\n`);
  const { MCPEngine } = await import('./engine');
  return new MCPEngine({ readOnly: true });
}

/**
 * Create an in-process fallback only when it cannot conflict with a live
 * legacy daemon. Plain-PID locks cannot prove daemon identity, but they still
 * prove that a process owns the legacy writer slot.
 */
async function makeFallbackEngine(root: string): Promise<MCPEngine> {
  assertNoRebuild(root);
  let existing: ReturnType<typeof decodeLockInfo> = null;
  try {
    existing = decodeLockInfo(fs.readFileSync(getDaemonPidPath(root), 'utf8'));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') {
      throw new Error(`The daemon lock could not be read (${code ?? 'unknown error'}); refusing an in-process fallback.`);
    }
  }
  if (
    existing &&
    isProcessAlive(existing.pid) &&
    !canProbeDaemonIdentity(existing)
  ) {
    throw new Error(
      `Cannot start an in-process fallback while live legacy daemon pid ${existing.pid} holds the project lock.`
    );
  }
  const writer = readWriterLock(root);
  if (writer && writer.pid > 0 && isProcessAlive(writer.pid)) {
    // Another process owns updates. A fallback may still serve read-only WAL
    // queries without claiming a second writer or starting a watcher (#1963).
    return await readOnlyFallback(`writer lock held by PID ${writer.pid} (${writer.mode} mode)`);
  }
  if (existing && isProcessAlive(existing.pid)) {
    return await readOnlyFallback(`live daemon PID ${existing.pid} holds the project lock`);
  }
  const { MCPEngine } = await import('./engine');
  return new MCPEngine({ writerLockRoot: root, queryPool: true, queryPoolDefaultMax: DIRECT_QUERY_POOL_MAX });
}

/** Initial socket polling budget. A positively observed live same-version
 * startup owner may receive the remainder of its original shared startup grace
 * below; absent, expired, or untrusted owners do not extend this budget. Only a
 * verified hello establishes readiness. */
// Fine polling attaches promptly without renewing the owner's fixed deadline.
const DAEMON_CONNECT_MAX_RETRIES = 240;
const DAEMON_CONNECT_RETRY_DELAY_MS = 25;

function observeStartupLock(root: string): ReturnType<typeof decodeLockInfo> {
  try { return decodeLockInfo(fs.readFileSync(getDaemonPidPath(root), 'utf8')); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return null;
    const safeCode = typeof code === 'string' && /^[A-Z0-9_]{1,40}$/.test(code) ? code : 'UNKNOWN';
    process.stderr.write(`[LatticeSensor MCP] Startup owner observation failed (${safeCode}).\n`);
    throw error;
  }
}

/** Whether `LATTICE_SENSOR_NO_DAEMON` was set to a truthy value. */
function daemonOptOutSet(): boolean {
  const raw = process.env.LATTICE_SENSOR_NO_DAEMON;
  if (!raw) return false;
  return raw !== '0' && raw.toLowerCase() !== 'false';
}

/** Whether this process was spawned to BE the detached daemon. */
function daemonInternalSet(): boolean {
  const raw = process.env[DAEMON_INTERNAL_ENV];
  return !!raw && raw !== '0' && raw.toLowerCase() !== 'false';
}

/**
 * ADR 0049 Decision 5①④: map the prose reason `startDirect` already carried
 * (used for the LATTICE_SENSOR_MCP_DEBUG log line) onto the enumerated
 * machine-readable reason lattice_sensor_status reports. Falls back to the
 * generic 'no-daemon' for any reason string not in the enumerated list
 * (defensive — every current caller passes one of the three below).
 */
function mapDirectReason(reason: string): string {
  switch (reason) {
    case 'LATTICE_SENSOR_NO_DAEMON set':
      return 'opt-out';
    case 'no .lattice/sensor/ root found':
      return 'no-root-index';
    case 'proxy path threw':
      return 'proxy-setup-failed';
    default:
      return 'no-daemon';
  }
}

/**
 * Prefix every `process.stderr.write` chunk with an ISO-8601 timestamp. Called
 * once, only when this process becomes the detached daemon — whose stderr is
 * appended to `.lattice/sensor/daemon.log`. Before #1431 no log line carried a
 * timestamp, so watchdog kills and restarts could be counted but never placed
 * in time. (The watchdog child writes its kill notice through its own
 * inherited fd 2, bypassing this wrapper — it stamps that line itself.)
 */
export function timestampStderrLines(): void {
  const orig = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    return (orig as (...args: unknown[]) => boolean)(stampLogChunk(chunk), ...rest);
  }) as typeof process.stderr.write;
}

/** Prepend `[<ISO-8601>] ` to a log chunk; unknown chunk types pass through. */
export function stampLogChunk(chunk: string | Uint8Array): string | Uint8Array {
  try {
    const stamp = `[${new Date().toISOString()}] `;
    if (typeof chunk === 'string') return stamp + chunk;
    if (Buffer.isBuffer(chunk)) return Buffer.concat([Buffer.from(stamp), chunk]);
  } catch { /* stamping is best-effort; never block the write */ }
  return chunk;
}

/**
 * Watchdog `progressPaths` for a server keyed on `root`'s index: the SQLite DB
 * + its WAL. With these, the #850 liveness watchdog only kills on heartbeat
 * silence when the DB files are NOT advancing — the same slow-disk deferral
 * the CLI `index`/`init` path got in #1231. Without it, one >timeout
 * synchronous statement on a big DB (multi-GB index behind Windows Defender)
 * SIGKILLs a perfectly healthy daemon — and a daemon SIGKILL'd at the end of
 * nearly every session is what ratcheted the WAL leak in #1431. A true wedge
 * still dies: a wedged loop writes nothing, so the files stay still.
 */
export function watchdogProgressPaths(root: string | null): { progressPaths?: string[] } {
  if (!root) return {};
  const dbPath = path.join(getLatticeSensorDir(root), DATABASE_FILENAME);
  return { progressPaths: [dbPath, `${dbPath}-wal`] };
}

/**
 * Resolve the project root the daemon machinery should key on. Returns
 * `null` when no `.lattice/sensor/` is reachable from the candidate path — in
 * that case the caller must run in direct mode, since the daemon lockfile
 * and socket both live under `.lattice/sensor/`.
 *
 * Uses the same resolution as the engine (#1606): up-walk first, then the
 * bounded workspace down-scan that adopts a SINGLE indexed sub-project. A
 * workspace root above one indexed child therefore gets the shared daemon
 * (one watcher, one writer, keyed on the child) instead of a direct-mode
 * server per host.
 *
 * The result is canonicalized with `realpathSync` so every client converges on
 * the same socket/lock path regardless of how it expressed the path: a client
 * launched with cwd under a symlink (e.g. macOS `/var` → `/private/var`, where
 * spawned `process.cwd()` is already realpath'd) and one that passed a
 * symlinked `rootUri` would otherwise hash to different sockets and silently
 * fail to share the daemon.
 */
function resolveDaemonRoot(explicitPath: string | null): string | null {
  const candidate = explicitPath ?? process.cwd();
  const root = resolveServerRoot(candidate).root;
  if (!root) return null;
  try { return fs.realpathSync(root); } catch { return root; }
}

/**
 * Spawn the shared daemon as a fully detached background process: its own
 * session/process group (so a SIGHUP/SIGINT to the launcher's terminal can't
 * reach it) with stdio decoupled from the launcher (logs to
 * `.lattice/sensor/daemon.log`). Re-invokes the *same* CLI faithfully across dev and
 * bundled launches by reusing `process.argv[0]` (the right node), the current
 * `process.execArgv` (carries `--liftoff-only`, so the daemon never re-execs)
 * and `process.argv[1]` (this script). The spawned process self-arbitrates the
 * O_EXCL lock, so racing launchers may each spawn one — losers exit and every
 * launcher proxies through the single winner.
 */
function spawnDetachedDaemon(root: string): void {
  const scriptPath = process.argv[1];
  if (!scriptPath) {
    // No resolvable CLI entry point to re-invoke — let the caller fall back to
    // direct mode rather than spawn something broken.
    throw new Error('cannot resolve CLI script path to spawn the daemon');
  }

  let logFd: number | null = null;
  let stdio: StdioOptions = 'ignore';
  try {
    logFd = fs.openSync(path.join(getLatticeSensorDir(root), 'daemon.log'), 'a');
    stdio = ['ignore', logFd, logFd];
  } catch {
    stdio = 'ignore'; // no log file — discard daemon output rather than fail
  }
  try {
    // The daemon has no host: scrub the threaded host pid so it can't leak
    // into the daemon's env (and from there into anything the daemon spawns),
    // where a long-dead session's host pid would trigger spurious shutdowns.
    const env: NodeJS.ProcessEnv = { ...process.env, [DAEMON_INTERNAL_ENV]: '1' };
    delete env[HOST_PPID_ENV];
    const child = spawn(
      process.execPath,
      [...process.execArgv, scriptPath, 'serve', '--mcp', '--path', root],
      {
        detached: true,
        stdio,
        windowsHide: true,
        env,
      },
    );
    child.unref();
  } finally {
    // The child holds its own dup of the log fd now; the launcher doesn't need it.
    if (logFd !== null) {
      try { fs.closeSync(logFd); } catch { /* ignore */ }
    }
  }
}

/**
 * MCP Server for LatticeSensor
 *
 * Implements the Model Context Protocol to expose LatticeSensor
 * functionality as tools that can be called by AI assistants.
 *
 * Backwards-compatible constructor and `start()` signature with the
 * pre-issue-#411 implementation: callers continue to do
 * `new MCPServer(path).start()`. Internally we now pick from direct / proxy /
 * daemon at start time.
 */
export class MCPServer {
  private projectPath: string | null;
  // Direct-mode-only state. In daemon mode the per-connection sessions live
  // inside the Daemon class; in proxy mode there is no session at all.
  private session: MCPSession | null = null;
  private engine: MCPEngine | null = null;
  private daemon: Daemon | null = null;
  private ppidWatchdog: ReturnType<typeof setInterval> | null = null;
  // Worker-thread liveness watchdog (#850). Long-lived modes only; SIGKILLs the
  // process if the main thread wedges in a non-yielding sync loop.
  private livenessWatchdog: WatchdogHandle | null = null;
  // PPID watchdog baseline — from the CLI entry's earliest-possible capture
  // (early-ppid.ts). Capturing here (construction) already lost the race when
  // the launcher was killed during module loading (#1185).
  private originalPpid: number = EARLY_PPID;
  private hostPpid: number | null = parseHostPpid(process.env[HOST_PPID_ENV]);
  // Idempotency guard for stop().
  private stopped = false;
  private mode: 'unstarted' | 'direct' | 'proxy' | 'daemon' = 'unstarted';
  /** Project root whose writer.pid we hold in direct mode (#1740); released on stop. */
  private writerLockRoot: string | null = null;

  constructor(projectPath?: string, private startupReceipt?: MCPStartupReceipt) {
    this.projectPath = projectPath || null;
  }

  /**
   * Start the MCP server.
   *
   * Decision order:
   *   1. `LATTICE_SENSOR_NO_DAEMON=1` → direct mode (unchanged pre-#411 behavior).
   *   2. `LATTICE_SENSOR_DAEMON_INTERNAL=1` → we ARE the detached daemon; listen.
   *   3. No `.lattice/sensor/` reachable → direct mode (the daemon's lockfile and
   *      socket both live under `.lattice/sensor/`).
   *   4. Otherwise connect to (or spawn) the shared daemon and proxy to it.
   *
   * On any unexpected failure in step 4 we transparently fall back to direct
   * mode — a misbehaving daemon must never block a session from starting.
   */
  async start(): Promise<void> {
    // ADR 0049 Decision 3(c): a package.json read failure resolves to the
    // "0.0.0-unknown" sentinel (see version.ts) — historically a silent
    // fallback that always mismatches the daemon hello handshake. Under the
    // Lattice product-identity contract that's a build defect, not a
    // degraded-but-working state: fail loudly at MCP server startup instead
    // of shipping a server that can never rendezvous with its own daemon.
    if (LatticeSensorPackageVersion === '0.0.0-unknown') {
      process.stderr.write(
        '[Lattice sensor] Fatal: could not read package.json to resolve the running ' +
        'version (got the "0.0.0-unknown" sentinel). This indicates a broken or ' +
        'incomplete install — refusing to start rather than silently mismatching every ' +
        'daemon handshake.\n'
      );
      process.exit(1);
    }

    // Long-lived process (direct / proxy / daemon alike): flush buffered
    // telemetry opportunistically. Fire-and-forget + unref'd — adds nothing
    // to the handshake path and never keeps the process alive. (Telemetry is
    // permanently disabled for Lattice — see src/telemetry/index.ts — so this
    // is a no-op left in place for structural parity with upstream.)
    getTelemetry().startInterval();

    // ADR 0049 Decision 4: upstream's background update-check against GitHub
    // (`checkForUpdateInBackground`) is removed from the MCP startup path —
    // the MCP surface must not perform any outbound network call, and an
    // upstream self-upgrade would silently overwrite Lattice's own fork
    // improvements. Lattice's own release channel owns updates.

    // The detached daemon process itself. Checked before the opt-out so the
    // daemon honors the same env it was spawned with (it never sets NO_DAEMON).
    if (daemonInternalSet()) {
      return this.startDaemonProcess();
    }

    // Direct mode if the user opted out. Setting the env var is sufficient to
    // get the pre-#411 single-process behavior.
    if (daemonOptOutSet()) {
      return this.startDirect('LATTICE_SENSOR_NO_DAEMON set');
    }

    const root = resolveDaemonRoot(this.projectPath);
    if (!root) {
      // No initialized project found — daemon mode has nowhere to put its
      // socket. The fresh-checkout / outside-project case; behave as before.
      return this.startDirect('no .lattice/sensor/ root found');
    }

    try {
      // Answer the MCP handshake LOCALLY (instant tool registration — no waiting
      // ~600ms for the daemon to spawn+bind, which produced the cold-start race)
      // and forward tool CALLS to the shared daemon, connected in the background.
      // Runs until the host disconnects; the proxy installs its own watchdog and
      // falls back to an in-process engine if the daemon never comes up.
      this.mode = 'proxy';
      this.startupReceipt?.setMode('proxy', LatticeSensorPackageVersion);
      await this.runProxyWithLocalHandshake(root);
      return;
    } catch (err) {
      // Belt-and-braces: a throw during proxy SETUP (before the client was served)
      // is still safe to recover from with a direct-mode session.
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[LatticeSensor MCP] Proxy path failed (${msg}); falling back to direct mode.\n`);
      return this.startDirect('proxy path threw');
    }
  }

  /**
   * Stop the server. In daemon mode this triggers graceful shutdown of every
   * connected session; in direct mode it mirrors the pre-#411 behavior (close
   * cg, exit). Proxy mode never routes through here — the proxy exits itself.
   */
  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    if (this.ppidWatchdog) {
      clearInterval(this.ppidWatchdog);
      this.ppidWatchdog = null;
    }
    if (this.livenessWatchdog) {
      this.livenessWatchdog.stop();
      this.livenessWatchdog = null;
    }
    if (this.daemon) {
      void this.daemon.stop('stop()');
      // Daemon.stop calls process.exit; nothing else to do.
      return;
    }
    if (this.session) {
      this.session.stop();
      this.session = null;
    }
    if (this.engine) {
      await this.engine.stop();
      this.engine = null;
    }
    if (this.writerLockRoot) {
      releaseWriterLock(this.writerLockRoot);
      this.writerLockRoot = null;
    }
    process.exit(0);
  }

  /** Single-process stdio MCP session — the pre-issue-#411 code path. */
  private async startDirect(reason: string): Promise<void> {
    this.startupReceipt?.setMode('direct', LatticeSensorPackageVersion);
    if (reason && process.env.LATTICE_SENSOR_MCP_DEBUG) {
      process.stderr.write(`[LatticeSensor MCP] Direct mode: ${reason}.\n`);
    }

    // #1740: direct mode is single-writer-per-project; daemon mode multiplexes
    // clients. A second direct session does not exit (u03 sweep E4): the
    // single-writer protection is kept by serving it read-only.
    const writerRoot = resolveDaemonRoot(this.projectPath);
    const { MCPEngine } = await import('./engine');
    const { MCPSession } = await import('./session');
    const { StdioTransport } = await import('./transport');
    let engine: MCPEngine | null = null;
    if (writerRoot) {
      assertNoRebuild(writerRoot);
      const writer = tryAcquireWriterLock(writerRoot, 'direct');
      if (writer.kind === 'taken') {
        const who = writer.existing && writer.existing.pid > 0
          ? `PID ${writer.existing.pid} (${writer.existing.mode || 'unknown'} mode)`
          : 'another process';
        engine = await readOnlyFallback(writer.unwritable
          ? `project folder cannot be written (${writer.unwritable}); this session is read-only`
          : `writer lock held by ${who}; this session is read-only`);
      } else {
        this.writerLockRoot = writerRoot;
      }
    }

    this.engine = engine ?? new MCPEngine({ queryPool: true, queryPoolDefaultMax: DIRECT_QUERY_POOL_MAX });
    // ADR 0049 Decision 5④: record the machine-readable direct-mode reason so
    // lattice_sensor_status can report it without relying on stderr prose.
    this.engine.setExecutionMode('direct', mapDirectReason(reason));
    const transport = new StdioTransport({ exitOnClose: false, onClose: () => { void this.stop(); } });
    this.session = new MCPSession(transport, this.engine, {
      explicitProjectPath: this.projectPath,
      startupReceipt: this.startupReceipt,
    });

    if (this.projectPath) {
      // Background init so the initialize response stays fast (#172).
      void this.engine.ensureInitialized(this.projectPath);
    }

    this.session.start();

    // Detect parent-process death — same logic as pre-refactor. When stdin
    // closes the transport drains the engine through stop(), but
    // SIGKILL of the parent doesn't reliably close stdin on Linux (#277).
    // Also treat a stdin `'error'` (a socket-backed stdin can fail with
    // ECONNRESET/hangup instead of a clean close) as shutdown, and destroy the
    // stream so a hung fd can't busy-spin the event loop (#799).
    treatStdinFailureAsShutdown(() => this.stop());
    // Backstop for a launch abandoned during startup (#1185): launcher killed
    // before EARLY_PPID could see it + host holding our pipes open. A server
    // that never receives a byte of MCP traffic isn't serving anyone. Armed
    // after session.start() attached the real stdin consumer.
    armStartupHandshakeTimeout(() => {
      process.stderr.write(
        '[LatticeSensor MCP] No MCP traffic since startup; assuming an abandoned launch and shutting down (#1185). ' +
        'Tune with LATTICE_SENSOR_STARTUP_HANDSHAKE_TIMEOUT_MS (0 disables).\n'
      );
      this.stop();
    });

    this.mode = 'direct';
    this.installSignalHandlers();
    this.installPpidWatchdog();
    this.livenessWatchdog = installMainThreadWatchdog(watchdogProgressPaths(resolveDaemonRoot(this.projectPath)));
  }

  /**
   * Run as the detached shared daemon (process spawned with
   * `LATTICE_SENSOR_DAEMON_INTERNAL=1`). Arbitrate the O_EXCL lock, then either
   * become the daemon (bind the socket, serve forever) or — if a live daemon
   * already holds the lock — exit so we don't leak a redundant process.
   *
   * No PPID watchdog and no stdin handlers: the daemon is detached on purpose
   * and reaps itself via client-refcount + idle timeout (see {@link Daemon}).
   */
  private async startDaemonProcess(): Promise<void> {
    const { Daemon, clearStaleDaemonLock, tryAcquireDaemonLock } = await import('./daemon');
    // In daemon mode stderr IS `.lattice/sensor/daemon.log`; stamp every line so
    // kills/restarts can be placed in time (#1431 — the log was undatable).
    timestampStderrLines();
    const root = resolveDaemonRoot(this.projectPath) ?? this.projectPath ?? process.cwd();
    // A project that cannot be written has no daemon: its sessions serve reads in-process. Not a failure.
    const notWritable = (errno: string): never => {
      process.stderr.write(`[LatticeSensor daemon] The project folder cannot be written (${errno}); not starting a daemon, sessions serve it read-only; exiting.\n`);
      process.exit(0);
    };
    for (let attempt = 0; attempt < TAKEOVER_MAX_RETRIES; attempt++) {
      let lock: ReturnType<typeof tryAcquireDaemonLock>;
      try {
        lock = tryAcquireDaemonLock(root);
      } catch (err) {
        const errno = cannotWrite(err);
        if (errno) return notWritable(errno);
        throw err;
      }

      if (lock.kind === 'acquired') {
        const daemon = new Daemon(root);
        try {
          const startup = await daemon.start();
          if ('skipped' in startup) {
            process.stderr.write(`[LatticeSensor daemon] ${startup.skipped}\n`);
            process.exit(0);
          }
        } catch (err) {
          if (err instanceof ProjectNotWritableError) return notWritable(err.errno);
          throw err;
        }
        this.daemon = daemon;
        this.mode = 'daemon';
        // The detached daemon has no PPID watchdog or stdin lifeline, so a
        // wedged main thread would pin a core forever (#850). The liveness
        // watchdog is its only recovery path.
        this.livenessWatchdog = installMainThreadWatchdog(watchdogProgressPaths(root));
        return; // the net.Server keeps the process alive
      }

      // Taken. If the holder is alive, another daemon already serves (or is
      // binding) — we're redundant; exit cleanly so the launcher proxies to it.
      const existing = lock.existing;
      let disprovedLiveIdentity = false;
      if (existing && existing.pid > 0 && isProcessAlive(existing.pid)) {
        // Give a newly-elected daemon time to bind, then require its socket hello
        // to match the lock PID/version. PID existence alone accepts an unrelated
        // process after OS PID reuse and permanently wedges startup (#1553).
        const stillStarting = daemonStartupDeadline(existing) !== null;
        // Legacy plain-PID locks have no socket identity to test. Preserve those
        // live holders: an inconclusive probe is not permission to create a
        // second writer.
        if (
          !canProbeDaemonIdentity(existing) ||
          stillStarting ||
          await probeDaemonIdentity(existing)
        ) {
          process.stderr.write(
            `[LatticeSensor daemon] Another daemon (pid ${existing.pid}) already holds the lock; exiting.\n`
          );
          process.exit(0);
        }
        disprovedLiveIdentity = true;
      }

      // The holder is dead, the record is unreadable, or a completed socket
      // hello disproved a live PID's identity. Revalidate the exact record and
      // retry the acquire only after cleanup succeeds safely.
      if (disprovedLiveIdentity) {
        // Re-probe and claim writer.pid before cleanup. A daemon that is merely
        // delayed already owns that writer lock, and a paired live-PID record is
        // ambiguous under the legacy lock format, so both cases fail closed.
        await clearStaleDaemonArtifacts(root);
      } else if (lock.lockContents !== null) {
        clearStaleDaemonLock(lock.pidPath, existing?.pid, {
          expectedLockContents: lock.lockContents,
        });
      }
      await sleep(TAKEOVER_RETRY_DELAY_MS);
    }

    process.stderr.write('[LatticeSensor daemon] Could not acquire the daemon lock; exiting.\n');
    process.exit(0);
  }

  /**
   * Proxy mode (the common case). Serve the MCP handshake LOCALLY for instant
   * tool registration, forwarding tool calls to the shared daemon — which is
   * connected in the background (probed, then spawned + polled if absent) so the
   * handshake never waits ~600ms on it. Runs until the host disconnects; the
   * proxy falls back to an in-process engine if the daemon never binds, so this
   * never wedges a session.
   */
  private async runProxyWithLocalHandshake(root: string): Promise<void> {
    // The daemon may relocate its socket past an in-project filesystem that can't
    // host one (ExFAT/FAT volumes, WSL2 DrvFs; #997) to the deterministic tmpdir
    // fallback. We don't read the bound path from the lockfile — both sides walk
    // the SAME ordered candidate list, so we converge on whichever the daemon
    // bound with zero coordination. The in-project candidate is tried first, so a
    // normal repo pays nothing extra (it connects on the very first probe).
    const candidates = getDaemonSocketCandidates(root);
    const connectAnyCandidate = async (): Promise<Awaited<ReturnType<typeof connectWithHello>>> => {
      for (const candidate of candidates) {
        const s = await connectWithHello(candidate);
        // A wrong-version (same-product) daemon, or a different product
        // entirely, IS up — both definitive; propagate so the caller serves
        // in-process (or fails closed) instead of spawning + polling for 6s.
        // Don't keep probing fallbacks past either.
        if (s === 'version-mismatch' || s === 'foreign-product') return s;
        if (s) return s;
      }
      return null;
    };
    const connectOutcome = async (): Promise<DaemonSocketOutcome | null> => {
      const socket = await connectAnyCandidate();
      if (socket === 'foreign-product') return 'foreign-product';
      if (socket === 'version-mismatch') return { fallbackReason: 'version-skew' };
      return socket;
    };
    const getDaemonSocket = async (): Promise<DaemonSocketOutcome> => {
      // Fast path: a daemon may already be listening (on either candidate).
      const probe = await connectOutcome();
      // ADR 0049 Decision 5③: a different product's daemon — propagate
      // verbatim so the local-handshake proxy fails the session closed
      // instead of silently falling back to direct mode.
      if (probe) return probe;
      // A project that refuses writes cannot host a daemon: serve this session in-process (read-only) at once.
      if (!projectWritable(root)) return { fallbackReason: 'no-daemon' };
      // None reachable — spawn one (detached) and poll for its bind.
      spawnDetachedDaemon(root);
      for (let attempt = 0; attempt < DAEMON_CONNECT_MAX_RETRIES; attempt++) {
        await sleep(DAEMON_CONNECT_RETRY_DELAY_MS);
        const s = await connectOutcome();
        if (s) return s;
      }
      // An elected same-version owner may still be inside the very grace window
      // in which competing candidates are required to leave it alone. Do not
      // permanently degrade its clients before that owner's original deadline.
      const owner = observeStartupLock(root);
      const startupDeadline = owner?.version === LatticeSensorPackageVersion
        && canProbeDaemonIdentity(owner) && isProcessAlive(owner.pid) ? daemonStartupDeadline(owner) : null;
      if (owner && startupDeadline !== null) {
        const monotonicDeadline = performance.now() + Math.max(0, startupDeadline - Date.now());
        const maxAttempts = Math.ceil(DAEMON_STARTUP_GRACE_MS / DAEMON_CONNECT_RETRY_DELAY_MS);
        for (let attempt = 0; attempt < maxAttempts && Date.now() < startupDeadline
          && performance.now() < monotonicDeadline; attempt++) {
          await sleep(Math.min(DAEMON_CONNECT_RETRY_DELAY_MS, Math.max(1, monotonicDeadline - performance.now())));
          const socket = await connectOutcome();
          if (socket) return socket;
          const current = observeStartupLock(root);
          // A temporarily missing record neither revokes nor renews the fixed
          // observed wait. It never proves readiness; only the hello above does.
          if (!isProcessAlive(owner.pid) || (current !== null && (current.pid !== owner.pid
            || current.startedAt !== owner.startedAt || current.version !== owner.version))) break;
        }
      }
      return { fallbackReason: 'no-daemon' }; // never bound — the proxy serves this session in-process
    };
    await runLocalHandshakeProxy({ getDaemonSocket, makeEngine: () => makeFallbackEngine(root), root, startupReceipt: this.startupReceipt });
  }

  /** Standard SIGINT/SIGTERM handlers that route to our `stop()` (direct mode). */
  private installSignalHandlers(): void {
    process.on('SIGINT', () => this.stop());
    process.on('SIGTERM', () => this.stop());
  }

  /**
   * PPID watchdog (#277) — direct mode only. Daemon mode is detached on purpose
   * and reaps via idle timeout; proxy mode installs its own watchdog inside
   * {@link runProxy}. So this only ever runs for an in-process direct session.
   */
  private installPpidWatchdog(): void {
    if (this.mode !== 'direct') return;
    const pollMs = parsePpidPollMs(process.env.LATTICE_SENSOR_PPID_POLL_MS);
    if (pollMs <= 0) return;
    this.ppidWatchdog = setInterval(() => {
      const reason = supervisionLostReason({
        originalPpid: this.originalPpid,
        currentPpid: process.ppid,
        hostPpid: this.hostPpid,
        isAlive: isProcessAlive,
      });
      if (reason) {
        process.stderr.write(
          `[LatticeSensor MCP] Parent process exited (${reason}); shutting down.\n`
        );
        this.stop();
      }
    }, pollMs);
    this.ppidWatchdog.unref();
  }
}

function sleep(ms: number): Promise<void> {
  // Deliberately NOT unref'd. During the daemon connect/takeover retry loop we
  // may be between processes — no socket bound yet, no transport, no listener
  // pinning the event loop. An unref'd timer would let Node drain the loop and
  // exit silently before we get a chance to try again.
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

// The transport, tool handler and Daemon are no longer re-exported here: this
// module is the thin launcher (the bin imports it directly) and a re-export
// would load them all. Import them from './transport', './tools', './daemon'.
export { LatticeSensorPackageVersion } from './version';
