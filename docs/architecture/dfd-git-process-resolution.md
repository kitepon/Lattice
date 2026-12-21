# DFD: Safe `git` Executable Resolution & Pinned CI/Release Node Runtime

Status: Target & Active Contract (Stage-5 Security `SEC-272`, `SEC-271`; `2026-12-21`)

## 1. Purpose & Named Protection

- **`SEC-272` (High — Privilege/Code-Execution Protection on Windows):** On Windows, launching bare `'git'` via `child_process` (`execFileSync`/`spawnSync`/`spawn`/`execFile`) searches the child's working directory (`cwd`) before `PATH`, so a `git.exe` planted in an untrusted repository runs with the user's rights. Every Lattice and Sensor product path MUST resolve `git` to an absolute executable path from **absolute `PATH` entries only**, skipping empty, relative, and `.` entries, and NEVER falling back to bare `'git'`.
- **`SEC-271` (Low — Release/CI Runtime Security):** `.github/workflows/publish.yml`, `.github/workflows/product-full-ci.yml`, `scripts/ci-linux-node-runtime.sh`, and `scripts/ci-windows-node-runtime.ps1` pin Node `24.24.0` (2026-12-07, latest Node 24 security release, addressing CVE-2026-143943 / CVE-2026-144276) with official `nodejs.org/dist/v24.24.0/SHASUMS256.txt` SHA-256 digests.

## 2. Data-Flow Diagram (`SEC-272`)

```mermaid
flowchart LR
  Caller["Lattice / Sensor callers (28 sites)"] --> Entry["Shared git entry<br/>src/git-process.mjs | sensor/src/git-process.ts"]
  Env["env.PATH / env.Path (+ env.PATHEXT on win32)"] --> Resolve["resolveGitExecutable(env)"]
  Resolve -->|"abs dir only; skip '', '.', relative; regular file check"| Cached["Cached absolute git path (keyed by PATH/PATHEXT)"]
  Cached --> Exec["execFileSync / spawnSync / spawn / execFile<br/>(absGitPath, args, { windowsHide: true, ... })"]
  Resolve -->|"no absolute git found"| Fail["Throw ENOENT error<br/>(never fall back to bare 'git')"]
```

## 3. Contracted Ports & Ownership

| Module / Owner | Entry & Callers | Public Contract |
|---|---|---|
| `runtime` (`Tove`) | `src/git-process.mjs` (`resolveGitExecutable`, `gitSync`, `gitSpawnSync`, `gitSpawn`); `src/runtime-kept-worktree.mjs` | `resolveGitExecutable(options?)` caches by `(platform, pathValue, pathExtValue)`; parses `PATH` (or case-insensitive `Path` on Windows) splitting on `path.delimiter`; skips empty, `.`, and non-`path.isAbsolute(dir)` entries (also rejecting drive-relative Windows paths like `C:foo`); checks candidate executable names (`git.exe`, `git.cmd`, `git.bat`, `git.com` / `PATHEXT` on `win32`; `git` on POSIX) for existing regular file (`statSync(p).isFile()` + POSIX `X_OK`); returns absolute path or throws `Error` with `code = 'ENOENT'`. `gitSync`/`gitSpawnSync`/`gitSpawn` always invoke the resolved absolute path with `windowsHide: true`. |
| `display-distribution` (`Tove`) | `src/hooks-cli.mjs:940` | Default `spawnImpl` resolves `git` via `resolveGitExecutable({ env })` (or `gitSpawn`) instead of bare `'git'`; injected test `spawnImpl` continues to work. |
| `plan` (`Alice`) | `src/todo-join-briefing.mjs:43`, `src/chart-cli.mjs` (6 sites) | Route all `git` invocations through `src/git-process.mjs` (`gitSync` / `resolveGitExecutable`) instead of bare `'git'`. |
| `sensor` (`Neve`) | Shared helper in `sensor/src/` + 13 callers (`extraction/index.ts` x8, `sync/git-hooks.ts` x2, `sync/worktree.ts` x2, `ui-server/api/trails.ts` x1) | Exact same `resolveGitExecutable` rule (absolute `PATH` entries only, skip empty/relative/`.`, regular file check, never fall back to bare `'git'`, `windowsHide: true`), rebuilt into `sensor/dist/`. |

## 4. State / Failure Table (`resolveGitExecutable`)

| State / Input | Event / Condition | Next State / Output |
|---|---|---|
| Cache hit for `(platform, pathVal, pathextVal)` | `resolveGitExecutable` called | Returns cached absolute path (zero extra `statSync`). |
| Cache miss; `PATH` contains `""`, `"."`, `"./bin"`, `"relative/dir"` | Iterating `PATH` segments | Skipped unconditionally; `cwd/git.exe` is never probed or executed. |
| Cache miss; absolute `PATH` dir contains regular executable `git` (`git.exe` on win32) | `statSync(candidate).isFile()` (+ `accessSync(X_OK)` on POSIX) | Cached and returned as absolute path. |
| Cache miss; no absolute `PATH` dir contains `git` | Loop finishes with no match | Throws `Error` (`code: 'ENOENT'`); NOT cached as valid; self-exits immediately when `PATH` is fixed or caller supplies valid `env.PATH`. |
