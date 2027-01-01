# DFD: Safe Helper Executable Resolution (`SEC-272`)

Status: Target & Active Contract (Stage-5 Security `SEC-272` recheck 1 complete sweep; `2026-12-21`)

## 1. Purpose & Named Protection

- **`SEC-272` (High — Privilege/Code-Execution Protection on Windows):** On Windows, launching a bare executable name (`'git'`, `'pwsh.exe'`, `'cmd'`, `'npm'`, etc.) via `child_process` (`execFileSync`/`spawnSync`/`spawn`/`execFile` or local wrappers such as `run()` / `execFileAsync()`) searches the child's working directory (`cwd`) before `PATH`, so an executable planted in an untrusted repository runs with the user's rights. Every Lattice and Sensor product path MUST resolve helper executables to an absolute path from **absolute `PATH` entries only** (or `%ComSpec%` / `%SystemRoot%\System32\cmd.exe` for `cmd.exe`), skipping empty, relative, `.`, and Windows drive-relative (`C:foo`) entries, and NEVER falling back to a bare executable name.

## 2. Data-Flow Diagram (`SEC-272`)

```mermaid
flowchart LR
  Caller["All Lattice & Sensor product callers<br/>(direct child_process, run(), execFileAsync)"] --> Entry["Shared resolver<br/>src/git-process.mjs | sensor/src/git-process.ts"]
  Env["env.PATH / env.Path (or ComSpec / SystemRoot for cmd.exe)"] --> Resolve["resolveExecutableFromPath(name, opts)<br/>resolveGitExecutable(opts)"]
  Resolve -->|"abs dir only; skip '', '.', relative, C:foo; regular file check;<br/>win32 .exe/.com only for non-shell execFile/spawn"| Cached["Cached absolute executable path"]
  Cached --> Exec["execFileSync / spawnSync / spawn / execFile<br/>(absPath, args, { windowsHide: true, ... })"]
  Resolve -->|"no absolute executable found"| Fail["Throw ENOENT error<br/>(never fall back to bare name)"]
```

## 3. Contracted Ports & Ownership

| Module / Owner | Entry & Callers | Public Contract |
|---|---|---|
| `runtime` (`Tove`) | `src/git-process.mjs` (`resolveExecutableFromPath`, `resolveGitExecutable`, `gitSync`, `gitSpawnSync`, `gitSpawn`); `src/runtime-kept-worktree.mjs`; `src/runtime-diff-observer.mjs` (6); `src/runtime-pull-intake.mjs` (9); `src/runtime-scripted-worktree.mjs` (3); `src/runtime-managed-supervisor.mjs` (1); `src/runtime-scripted-adapter-controller.mjs` (1); `src/runtime-os-observation.mjs` (2 `pwsh.exe`; MachineGuid is read with `System32\reg.exe`); `src/runtime-windows-process.mjs` (`pwsh.exe`) | `resolveExecutableFromPath(name, options?)` caches by `(platform, name, pathValue)` on success only; skips empty, `.`, relative, and Windows drive-relative (`C:foo`) entries; strips quotes and reads `Path` case-insensitively on `win32`; checks regular file (`statSync(p).isFile()` + POSIX `X_OK`); on `win32` limits non-shell candidate extensions to `.exe` and `.com` (preventing `EINVAL` on `.cmd`/`.bat`); throws `Error` with `code = 'ENOENT'` (preserving `"spawn <name> ENOENT: ..."`), never falling back to a bare name. `resolveGitExecutable(options?)` delegates to `resolveExecutableFromPath('git', options)`. Static guard test in `test/git-process.test.mjs` scans all `src/`, `bin/`, `sensor/src/` files outside `git-process.{mjs,ts}` and `windows-owner-only.mjs` with zero allowlist. |
| `display-distribution` (`Tove`) | `src/hooks-cli.mjs:940`; `src/dashboard-process-control.mjs` (2 `pwsh.exe`); `src/bridge-startup-folder.mjs` (`taskkill.exe`, `wscript.exe` via `%SystemRoot%\System32`); `src/bridge-registrar.mjs` (`ssh`) | Default `spawnImpl`/`runner`/`execute` paths resolve executables absolutely; `hooks-cli.mjs` stays fail-open with zero new prompts or refusals. |
| `plan` (`Alice`) | `src/todo-join-briefing.mjs:43`, `src/chart-cli.mjs` (6) | All `git` calls routed through `src/git-process.mjs` (`gitSync` / `resolveGitExecutable`). |
| `store` (`Ludmila`) | `src/todo-store-git-transaction.mjs:43` | Routes `execFileAsync('git', ...)` through `resolveGitExecutable({ env })` from `src/git-process.mjs` with `windowsHide: true`. |
| `codegraph` & `sensor` (`Neve`) | `src/isolation-runner.mjs` (11), `src/function-split-verify.mjs` (1), `src/seam-commit-shared.mjs` (1), `src/seam-commit-transform.mjs` (1), `src/sensor-cli.mjs:148` (1); `sensor/src/git-process.ts` (all 20 sensor `git` sites + `.exe`/`.com` win32 limit + `resolveExecutableFromPath` / `resolveCmdExecutable` / `resolveNpmExecutable`); `sensor/src/ui-server/open-browser.ts` (`cmd.exe` from `ComSpec` / `%SystemRoot%\System32\cmd.exe`); `sensor/src/installer/index.ts:121`, `sensor/src/installer/targets/antigravity.ts:123` (`latticeSensor`), `sensor/src/upgrade/remove-binary.ts` (`npm`) | All Lattice codegraph `git` calls use `resolveGitExecutable` from `src/git-process.mjs`; all sensor `git`, `cmd.exe`, `npm`, and `latticeSensor` lookups use absolute resolution with zero bare-name fallback. |

## 4. State / Failure Table (`resolveExecutableFromPath`)

| State / Input | Event / Condition | Next State / Output |
|---|---|---|
| Cache hit for `(platform, name, pathVal)` | Resolver called | Returns cached absolute path (zero extra `statSync`). |
| Cache miss; `PATH` contains `""`, `"."`, `"./bin"`, `"relative/dir"`, `"C:rel"` | Iterating `PATH` segments | Skipped unconditionally; `cwd/<name>` is never probed or executed. |
| Cache miss; absolute `PATH` dir contains regular executable (`<name>.exe`/`.com` on win32; `<name>` + `X_OK` on POSIX) | `statSync(candidate).isFile()` | Cached and returned as absolute path. |
| Cache miss; no absolute `PATH` dir contains executable | Loop finishes with no match | Throws `Error` (`code: 'ENOENT'`); NOT cached; self-exits immediately when `PATH` is fixed or caller supplies valid `env.PATH`. |
