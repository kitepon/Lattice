import { execFile } from 'node:child_process';
import { readFile, readlink, realpath } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { resolveExecutableFromPath } from './git-process.mjs';

const execFileAsync = promisify(execFile);
const pwsh = () => resolveExecutableFromPath('pwsh.exe', { env: osObservationEnvironment() });
const WINDOWS_UNIX_EPOCH_TICKS = 621_355_968_000_000_000n;
const WINDOWS_TICKS_PER_MILLISECOND = 10_000n;

// OS観測はobserverのlocaleへ依存させない。psのlstart書式（LC_TIME）と非ASCII argvの
// エスケープ有無（LC_CTYPE）はlocaleで変わり、同じprocessでも観測者ごとにidentity digestが
// 割れる（2026-08-22 実測: 席fileと席自身の観測でWORKER_IDENTITY_MISMATCH）。
//
// 既知の限界: Linuxの`LC_ALL=C`は非ASCIIバイトを`?`へ非可逆に潰すため、非ASCII部分だけが
// 違うargvの識別力はLinuxでは落ちる（観測者間の一致は保たれる——潰れた`?`は誰が観測しても
// 同じ`?`になるので、locale不一致によるdigest分裂は防げる）。darwinの`ps`はvisエスケープで
// 非ASCIIを可逆に表現するため、この劣化は起きない。
export function osObservationEnvironment() { return { ...process.env, LC_ALL: 'C' }; }

/** Host/PID domain for local ownership checks; never a hostname or public actor. */
export async function observeProcessHostIdentityRaw() {
  if (process.platform === 'linux') {
    const [boot, namespace] = await Promise.all([
      readFile('/proc/sys/kernel/random/boot_id', 'utf8'), readlink('/proc/self/ns/pid'),
    ]);
    return `${boot.trim()}:${namespace}`;
  }
  if (process.platform === 'win32') return observeWindowsMachineGuid();
  const { stdout } = await execFileAsync('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'], { encoding: 'utf8', env: osObservationEnvironment() });
  return stdout.trim();
}

// reg.exe, not PowerShell: every lock-taking process reads this, and security products can hold each PowerShell start for seconds.
async function observeWindowsMachineGuid() {
  const reg = path.win32.join(process.env.SystemRoot || process.env.SYSTEMROOT || 'C:\\Windows', 'System32', 'reg.exe');
  const { stdout } = await execFileAsync(reg,
    ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid', '/reg:64'],
    { encoding: 'utf8', env: osObservationEnvironment(), windowsHide: true });
  return /^\s*MachineGuid\s+REG_SZ\s+(.*?)\s*$/mu.exec(stdout)?.[1] ?? '';
}

/** processのstart identity（darwin/linuxはps lstart、win32はPowerShell StartTime Ticks）の生文字列を返す。 */
export async function observeStartIdentityRaw(pid) {
  const executable = process.platform === 'win32' ? pwsh() : '/bin/ps';
  const args = process.platform === 'win32'
    ? ['-NoProfile', '-NonInteractive', '-Command',
      `[System.Diagnostics.Process]::GetProcessById(${pid}).StartTime.ToUniversalTime().Ticks`]
    : ['-o', 'lstart=', '-p', String(pid)];
  try {
    const { stdout } = await execFileAsync(executable, args, { encoding: 'utf8', env: osObservationEnvironment() });
    return stdout.trim();
  } catch (error) {
    // Another account's process denies its handle; its PID may be a reused dead owner's.
    if (process.platform === 'win32') return observeStartIdentitySnapshotRaw(pid);
    throw error;
  }
}

// SYSTEM_PROCESS_INFORMATION: CreateTime at 32, UniqueProcessId at 80 (64-bit) / 68 (32-bit).
const WINDOWS_PROCESS_SNAPSHOT = `
using System; using System.Runtime.InteropServices;
public static class LatticeProcessSnapshot {
  [DllImport("ntdll.dll")] static extern int NtQuerySystemInformation(int c, IntPtr b, int l, out int r);
  public static long CreateTime(long pid) {
    for (int length = 1 << 20; ; length *= 2) {
      IntPtr buffer = Marshal.AllocHGlobal(length);
      try {
        int needed; int status = NtQuerySystemInformation(5, buffer, length, out needed);
        if (status == unchecked((int)0xC0000004)) continue;
        if (status != 0) throw new InvalidOperationException("NtQuerySystemInformation " + status);
        for (IntPtr entry = buffer; ; ) {
          if (Marshal.ReadIntPtr(entry, IntPtr.Size == 8 ? 80 : 68).ToInt64() == pid) return Marshal.ReadInt64(entry, 32);
          int next = Marshal.ReadInt32(entry); if (next == 0) break; entry = IntPtr.Add(entry, next);
        }
        throw new ArgumentException("process not running: " + pid);
      } finally { Marshal.FreeHGlobal(buffer); }
    }
  }
}`;

/** win32: handle-free start identity, identical to StartTime UTC ticks (both are the kernel CreateTime). */
export async function observeStartIdentitySnapshotRaw(pid) {
  const script = `$ErrorActionPreference='Stop'; Add-Type -TypeDefinition '${WINDOWS_PROCESS_SNAPSHOT}'; `
    + `[DateTime]::FromFileTimeUtc([LatticeProcessSnapshot]::CreateTime(${Number(pid)})).Ticks`;
  // EncodedCommand keeps the C# quotes out of Windows command-line quoting.
  const { stdout } = await execFileAsync(pwsh(), ['-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from(script, 'utf16le').toString('base64')], { encoding: 'utf8', env: osObservationEnvironment() });
  return stdout.trim();
}

/** OS固有のstart identityをUnix epoch millisecondsへ正規化する。raw identityの契約は変えない。 */
export function processStartIdentityEpochMs(value) {
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  const parsed = Date.parse(raw);
  if (Number.isFinite(parsed)) return parsed;
  if (!/^[0-9]+$/u.test(raw)) return null;
  const epochMs = (BigInt(raw) - WINDOWS_UNIX_EPOCH_TICKS) / WINDOWS_TICKS_PER_MILLISECOND;
  if (epochMs < BigInt(Number.MIN_SAFE_INTEGER) || epochMs > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return Number(epochMs);
}

/** processのstart identityをOS差のないUnix epoch millisecondsで返す。解釈不能ならnull。 */
export async function observeStartIdentityEpochMs(pid) {
  return processStartIdentityEpochMs(await observeStartIdentityRaw(pid));
}

/** processのargv（`ps -o command=`）の生文字列を返す。 */
export async function observeArgv(pid) {
  const { stdout } = await execFileAsync('/bin/ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8', env: osObservationEnvironment() });
  return stdout.trim();
}

/** processのprocess group id（`ps -o pgid=`）の生文字列を返す。 */
export async function observePgid(pid) {
  const { stdout } = await execFileAsync('/bin/ps', ['-o', 'pgid=', '-p', String(pid)], { encoding: 'utf8', env: osObservationEnvironment() });
  return stdout.trim();
}

/** 全processの`pid=,ppid=,pgid=,state=,lstart=`スナップショットの生stdoutを返す。 */
export async function observePsSnapshot() {
  const { stdout } = await execFileAsync('/bin/ps', [
    '-axo', 'pid=,ppid=,pgid=,state=,lstart=',
  ], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, env: osObservationEnvironment() });
  return stdout;
}

/**
 * 実行中processの実行imageのcanonical pathを観測する。linuxは`/proc/<pid>/exe`、
 * darwinは`ps -o comm=`の結果をrealpathで正規化する。
 */
export async function observeExecutablePath(pid) {
  if (process.platform === 'linux') {
    return realpath(`/proc/${pid}/exe`);
  }
  const { stdout } = await execFileAsync('/bin/ps', ['-o', 'comm=', '-p', String(pid)], { encoding: 'utf8', env: osObservationEnvironment() });
  return realpath(stdout.trim());
}
