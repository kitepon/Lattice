import { access, lstat, mkdir, open, readFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runHooksCli, resolveStableNodePath } from './hooks-cli.mjs';
import { SETUP_HOSTS, hostPaths } from './setup-hosts.mjs';
import { mcpEntry, parseSetupConfig, readSetupFile, updateMcpConfig, writeSetupFile, setupError } from './setup-config.mjs';
import { probeSetupMcp } from './setup-mcp-probe.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const usage = 'lattice setup [status] [--host claude|codex|grok|cursor|all] [--json]';
// F17: say why and where hooks do work; MCP is unaffected and registered on Windows native as usual.
const WINDOWS_HOOKS_UNSUPPORTED = Object.freeze({ state: 'unsupported', code: 'HOST_PLATFORM_UNSUPPORTED',
  reason: 'posix_only', supported_platforms: Object.freeze(['wsl2', 'macos', 'linux']),
  message: 'Windows nativeでは製品hookを使えません。製品hookはPOSIXのshellで動く作りで、Windows native版はありません。'
    + 'WSL2・macOS・Linuxでは使えます。LatticeのMCPとCLIはWindows nativeでも使えます。' });
const typed = (error) => ({ state: 'failed', code: error.code ?? 'SETUP_FAILED', message: error.message });

async function hookResult(host, options, statusOnly) {
  if (host === 'grok') return { state: 'unsupported', code: 'HOST_FEATURE_UNSUPPORTED', message: 'Grokの製品hookは未対応です' };
  if (options.platform === 'win32') return WINDOWS_HOOKS_UNSUPPORTED;
  const invoke = async (command) => {
    let output = '';
    const exit = await runHooksCli({ argv: [command, '--host', host], env: options.env,
      platform: options.platform, source: options.hookSource, stdout: { write: (text) => { output += text; } } });
    return { exit, result: JSON.parse(output) };
  };
  if (!statusOnly) {
    const installed = await invoke('install');
    if (installed.exit !== 0) return { ...installed.result, state: 'failed' };
  }
  const status = await invoke('status');
  if (status.exit === 0 && status.result.state === 'wired') return { ...status.result, state: 'verified' };
  // Keep setup's verified/failed, and name the hooks status state as the code (as MCP does).
  return { ...status.result, state: 'failed', code: `HOOKS_${String(status.result.state ?? 'failed').toUpperCase()}` };
}

async function configureHost(host, options, statusOnly) {
  const paths = hostPaths(host, options.env);
  const result = { host, mcp: null, hooks: null };
  try {
    const before = await readSetupFile(paths.mcp);
    const existing = mcpEntry(before.text, paths.format);
    const previousArgs = existing?.args ?? [];
    if (!Array.isArray(previousArgs) || previousArgs.some((arg) => typeof arg !== 'string')) {
      throw setupError('CONFIG_INVALID', 'MCP引数は文字列配列である必要があります');
    }
    // 配布入口を交換し、利用者が指定した --path 等の引数は保持する。
    const hasScript = /(?:^|[\\/])lattice-mcp\.mjs$/u.test(previousArgs[0] ?? '');
    const preservedArgs = hasScript ? previousArgs.slice(1) : previousArgs;
    const desired = { command: await resolveStableNodePath(options.execPath, { platform: options.platform }),
      args: [options.mcpBin, ...preservedArgs] };
    await access(options.mcpBin);
    let action = 'unchanged';
    if (!statusOnly) action = await writeSetupFile(paths.mcp, before, updateMcpConfig(before.text, paths.format, desired));
    const saved = (await readSetupFile(paths.mcp)).text;
    const entry = mcpEntry(saved, paths.format);
    if (!entry && statusOnly) throw setupError('MCP_NOT_REGISTERED', `LatticeのMCPは未登録です。lattice setup --host ${host} で登録します`);
    if (!entry || entry.command !== desired.command || JSON.stringify(entry.args) !== JSON.stringify(desired.args)) {
      throw setupError('MCP_REGISTRATION_DRIFT', 'MCP登録が現在のLattice実行体と一致しません');
    }
    const disabledNames = host === 'grok' ? parseSetupConfig(saved, paths.format).value.disabled_mcp_servers : [];
    if (entry.enabled === false || entry.disabled === true || (Array.isArray(disabledNames) && disabledNames.includes('lattice'))) {
      result.mcp = { state: 'disabled', code: 'USER_DISABLED', config_path: paths.mcp, action };
    } else {
      result.mcp = { ...await options.probe(entry, { env: options.env }), config_path: paths.mcp, action };
    }
  } catch (error) { result.mcp = { ...typed(error), config_path: paths.mcp }; }
  try {
    if (!statusOnly && host !== 'grok' && options.platform !== 'win32') await mkdir(paths.directory, { recursive: true });
    result.hooks = await hookResult(host, options, statusOnly);
  } catch (error) { result.hooks = typed(error); }
  return result;
}

/** A lock records its owner and time, so a setup that was killed cannot block later ones forever. */
const SETUP_LOCK_MAX_AGE_MS = 10 * 60_000;

async function setupLockIsStale(lockPath) {
  let owner = null;
  try { owner = JSON.parse(await readFile(lockPath, 'utf8')); } catch (error) {
    if (error?.code === 'ENOENT') return false;
  }
  const age = Date.now() - Date.parse(owner?.created_at ?? '');
  if (Number.isSafeInteger(owner?.pid) && owner.pid > 0) {
    try { process.kill(owner.pid, 0); } catch (error) { if (error?.code === 'ESRCH') return true; }
  }
  // An unreadable or ownerless file (a setup killed between create and write) falls back to its age.
  const info = await lstat(lockPath).catch(() => null);
  const written = Number.isFinite(age) ? age : (info === null ? 0 : Date.now() - info.mtimeMs);
  return written > SETUP_LOCK_MAX_AGE_MS;
}

async function acquireSetupLock(lockPath) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let lock;
    try { lock = await open(lockPath, 'wx', 0o600); } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (attempt === 0 && await setupLockIsStale(lockPath)) { await unlink(lockPath).catch(() => {}); continue; }
      throw setupError('SETUP_BUSY', '同じAI設定へのLattice setupが実行中です');
    }
    await lock.writeFile(`${JSON.stringify({ pid: process.pid, created_at: new Date().toISOString() })}\n`);
    return lock;
  }
  throw setupError('SETUP_BUSY', '同じAI設定へのLattice setupが実行中です');
}

export async function runSetupCli({ argv, stdout, env = process.env, platform = process.platform,
  execPath = process.execPath, mcpBin = path.join(root, 'bin/lattice-mcp.mjs'),
  hookSource = { execPath, binPath: path.join(root, 'bin/lattice.mjs') }, probe = probeSetupMcp }) {
  let statusOnly = false;
  let selection;
  const args = [...argv];
  if (args[0] === 'status') { statusOnly = true; args.shift(); }
  if (args.at(-1) === '--json') args.pop();
  if (args.length === 2 && args[0] === '--host' && [...SETUP_HOSTS, 'all'].includes(args[1])) selection = args[1];
  else if (args.length !== 0) {
    stdout.write(`${JSON.stringify({ schema: 'lattice.setup_error.v1', code: 'USAGE', message: usage })}\n`);
    return 2;
  }
  let hosts = selection && selection !== 'all' ? [selection] : SETUP_HOSTS;
  if (!selection) {
    const detected = [];
    for (const host of hosts) {
      const paths = hostPaths(host, env);
      try { await access(paths.directory); detected.push(host); } catch (error) {
        if (error.code !== 'ENOENT') { detected.push(host); continue; }
        if (host === 'claude') {
          try { if ((await readSetupFile(paths.mcp)).exists) detected.push(host); }
          catch { detected.push(host); }
        }
      }
    }
    hosts = detected;
  }
  const options = { env, platform, execPath, mcpBin, hookSource, probe };
  const results = [];
  for (const host of hosts) {
    const paths = hostPaths(host, env);
    let lock;
    const lockPath = path.join(paths.directory, '.lattice-setup.lock');
    try {
      if (!statusOnly) {
        await mkdir(paths.directory, { recursive: true });
        if (!(await lstat(paths.directory)).isDirectory()) throw setupError('CONFIG_PATH_UNSUPPORTED', 'AI設定directoryが通常directoryではありません');
        lock = await acquireSetupLock(lockPath);
      }
      results.push(await configureHost(host, options, statusOnly));
    } catch (error) { results.push({ host, mcp: typed(error), hooks: typed(error) }); }
    finally { if (lock) { await lock.close(); await unlink(lockPath); } }
  }
  const features = results.flatMap((host) => [host.mcp, host.hooks]);
  const state = !hosts.length || features.some((feature) => feature.state === 'failed') ? 'failed'
    : features.every((feature) => feature.state === 'verified') ? 'ready' : 'partial';
  stdout.write(`${JSON.stringify({ schema: 'lattice.setup_result.v1', operation: statusOnly ? 'status' : 'setup',
    platform, state, ...(hosts.length ? {} : { code: 'HOST_NOT_PRESENT',
      message: 'このHOMEにはAIの設定フォルダがありません',
      next_action: 'lattice setup --host <claude|codex|grok|cursor>' }), hosts: results })}\n`);
  // partial = designed-unsupported or user-disabled only; nothing failed, so callers must not count it as failure.
  return state === 'failed' ? 1 : 0;
}
