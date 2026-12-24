import * as childProcess from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

// Linux reports process start times in USER_HZ ticks, 100 a second on every
// architecture Node runs on.
const USER_HZ = 100;
// A record made before its pid's process started is stale, with this much
// room for wall-clock adjustments between the two readings.
const RECORD_SLACK_MS = 5_000;
const PS_TIMEOUT_MS = 2_000;
// Windows PowerShell cold start can exceed 2 s on loaded hosts.
const WIN32_PS_TIMEOUT_MS = 5_000;
// Windows FILETIME ticks (100 ns intervals) between 1601-01-01 and 1970-01-01 UTC.
const WIN32_EPOCH_OFFSET_TICKS = 116_444_736_000_000_000n;
const WIN32_TICKS_PER_MS = 10_000n;
// How long "still the recorded process" is reused on Windows, where every
// lookup starts PowerShell and a caller waiting on a lock asks many times a
// second.
const WIN32_TRUST_MS = 5_000;
// This process's wall-clock start, taken once when the module loads: later
// readings of the wall clock could have been stepped since.
const OWN_START_WALL_MS = Date.now() - process.uptime() * 1_000;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const readText = async (file) => {
  try {
    return await readFile(file, 'utf8');
  } catch {
    return null;
  }
};

/**
 * The state (field 3) and start time (field 22, clock ticks since boot) in
 * the text of `/proc/<pid>/stat`, or null. Field 2, the command name, sits in
 * parentheses and may hold spaces or ')', so fields are counted from after
 * the last ')'.
 */
export const parseProcessStat = (text) => {
  if (typeof text !== 'string') return null;
  const close = text.lastIndexOf(')');
  if (close < 0) return null;
  const fields = text.slice(close + 2).split(' ');
  const [state] = fields;
  const ticks = fields[19];
  if (typeof state !== 'string' || state.length === 0) return null;
  if (typeof ticks !== 'string' || !/^\d+$/.test(ticks)) return null;
  return { state, ticks };
};

/**
 * The state and start of a `ps -o stat=,lstart=` line printed with
 * `LC_ALL=C TZ=UTC` (`S    Thu Dec 10 00:25:44 2026`), or null. The start
 * is in whole seconds.
 */
export const parsePsLine = (line) => {
  const match = /^(\S+)\s+\w{3}\s+(\w{3})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})$/.exec(String(line ?? '').trim());
  if (!match) return null;
  const month = MONTHS.indexOf(match[2]);
  if (month < 0) return null;
  const [, state, , day, hours, minutes, seconds, year] = match;
  const startedAtMs = Date.UTC(Number(year), month, Number(day), Number(hours), Number(minutes), Number(seconds));
  return Number.isFinite(startedAtMs) ? { state, startedAtMs } : null;
};

let ownTicks = null;

// A pid's wall-clock start, from how many ticks after this process it
// started. Both tick counts come from the same kernel clock; the boot time
// in /proc/stat is not used, since a container's /proc may show its own
// (lxcfs) while the ticks count from the host's boot.
const linuxStartedAtMs = async (ticks) => {
  if (ownTicks === null) ownTicks = parseProcessStat(await readText(`/proc/${process.pid}/stat`))?.ticks ?? null;
  if (ownTicks === null) return null;
  // A clock step since this process started moves every estimate by the same
  // amount; past the slack, no estimate is better than a wrong one.
  if (Math.abs(Date.now() - process.uptime() * 1_000 - OWN_START_WALL_MS) > RECORD_SLACK_MS) return null;
  return OWN_START_WALL_MS + (Number(ticks) - Number(ownTicks)) * (1_000 / USER_HZ);
};

const readLinuxStart = async (pid) => {
  const stat = parseProcessStat(await readText(`/proc/${pid}/stat`));
  if (!stat) return null;
  if (stat.state === 'Z' || stat.state === 'X') return { gone: true };
  // The boot id tells a process from one that started at the same tick
  // after a reboot. Processes sharing a /proc read the same boot id; one
  // that cannot read it records the ticks alone (see isSameStart).
  const bootId = (await readText('/proc/sys/kernel/random/boot_id'))?.trim();
  return {
    id: bootId ? `${stat.ticks}@${bootId}` : stat.ticks,
    startedAtMs: await linuxStartedAtMs(stat.ticks),
  };
};

/**
 * Reads process starts on macOS through `ps`. A sandbox may refuse to run it
 * (nono's Seatbelt profile does, and spawn then throws at once): the start is
 * unknown, and `ps` is not tried again in this process.
 */
export const createDarwinStartReader = (execFileImpl = (...args) => childProcess.execFile(...args)) => {
  let refused = false;
  return (pid) => new Promise((resolveStart) => {
    if (refused) {
      resolveStart(null);
      return;
    }
    const done = (error, stdout) => {
      if (error?.code === 'EPERM' || error?.code === 'EACCES') refused = true;
      const parsed = error ? null : parsePsLine(stdout);
      if (!parsed) {
        resolveStart(null);
        return;
      }
      if (parsed.state.startsWith('Z')) {
        resolveStart({ gone: true });
        return;
      }
      resolveStart({ id: `darwin-${parsed.startedAtMs / 1_000}`, startedAtMs: parsed.startedAtMs });
    };
    try {
      execFileImpl(
        '/bin/ps',
        ['-o', 'stat=,lstart=', '-p', String(pid)],
        { timeout: PS_TIMEOUT_MS, env: { PATH: '/usr/bin:/bin', LC_ALL: 'C', TZ: 'UTC' } },
        done,
      );
    } catch (error) {
      done(error);
    }
  });
};

const readDarwinStart = createDarwinStartReader();

/**
 * Parses the stdout of the Windows process start probe: either `gone` (when
 * the process has exited) or a 64-bit UTC FILETIME integer (100 ns ticks since
 * 1601-01-01 UTC). Returns `{ gone: true }`, `{ id, startedAtMs }`, or null.
 */
export const parseWin32Start = (output) => {
  const trimmed = String(output ?? '').trim();
  if (!trimmed) return null;
  if (trimmed === 'gone') return { gone: true };
  if (!/^\d+$/.test(trimmed)) return null;
  let ticks;
  try {
    ticks = BigInt(trimmed);
  } catch {
    return null;
  }
  if (ticks < WIN32_EPOCH_OFFSET_TICKS) return null;
  const startedAtMs = Number((ticks - WIN32_EPOCH_OFFSET_TICKS) / WIN32_TICKS_PER_MS);
  if (!Number.isSafeInteger(startedAtMs) || startedAtMs < 0) return null;
  return { id: `win32-${trimmed}`, startedAtMs };
};

const resolveWindowsPowerShell = (env = process.env) => {
  const systemRoot = typeof env?.SystemRoot === 'string' && env.SystemRoot.trim().length > 0
    ? env.SystemRoot.trim()
    : (typeof env?.windir === 'string' && env.windir.trim().length > 0 ? env.windir.trim() : '');
  return systemRoot
    ? path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    : 'powershell.exe';
};

/**
 * Reads a process's UTC FILETIME creation timestamp on Windows through a
 * hidden PowerShell invocation (`windowsHide: true`, no console flash). If
 * spawning PowerShell is refused or unavailable, the start is unknown and
 * PowerShell is not tried again in this process.
 */
export const createWin32StartReader = (
  execFileImpl = (...args) => childProcess.execFile(...args),
  { executable = resolveWindowsPowerShell(), isPidPresent } = {},
) => {
  let refused = false;
  return (pid) => new Promise((resolveStart) => {
    if (refused || !Number.isInteger(pid) || pid <= 0) {
      resolveStart(null);
      return;
    }
    if (typeof isPidPresent === 'function' && !isPidPresent(pid)) {
      resolveStart(null);
      return;
    }
    const done = (error, stdout) => {
      if (error?.code === 'ENOENT' || error?.code === 'EPERM' || error?.code === 'EACCES') {
        refused = true;
      }
      resolveStart(error ? null : parseWin32Start(stdout));
    };
    const script = `try { $p = [System.Diagnostics.Process]::GetProcessById(${pid}); if ($p.HasExited) { 'gone' } else { $p.StartTime.ToUniversalTime().ToFileTimeUtc() } } catch { '' }`;
    try {
      execFileImpl(
        executable,
        ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', script],
        { timeout: WIN32_PS_TIMEOUT_MS, windowsHide: true },
        done,
      );
    } catch (error) {
      done(error);
    }
  });
};

const isOsPidPresent = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
};

const readWin32Start = createWin32StartReader(undefined, { isPidPresent: isOsPidPresent });

const readPlatformStart = async (pid) => {
  if (process.platform === 'linux') return readLinuxStart(pid);
  if (process.platform === 'darwin') return readDarwinStart(pid);
  if (process.platform === 'win32') return readWin32Start(pid);
  return null;
};

/**
 * Reads this process's own start once: it never changes, and every lock and
 * lease records it. Callers asking at the same time share one lookup. A
 * failed lookup is tried again next time, unless `retry` is off (Windows,
 * where each try may cost a PowerShell timeout; records then go without a
 * start id and are judged by when they were made).
 */
export const createOwnStartReader = (readStart, { retry = process.platform !== 'win32' } = {}) => {
  let pending = null;
  return async () => {
    pending ??= readStart(process.pid);
    const start = await pending;
    if (!start?.id && retry) pending = null;
    return start;
  };
};

const readOwnStart = createOwnStartReader(readPlatformStart);

/**
 * Which process holds a pid now, as far as this platform can tell:
 *
 * - null: unknown (`/proc` hidden, access denied on another user's/elevated
 *   Windows process, or the pid gone between reads);
 * - `{ gone: true }`: a zombie or exited Windows process handle, finished but
 *   not yet reaped;
 * - `{ id, startedAtMs }`: `id` names the process, `startedAtMs` is its
 *   wall-clock start, or null. On Linux the id is the start tick and the
 *   host's boot id (`<ticks>@<boot id>`); on macOS it is the start second
 *   from `ps`, so a pid reused within the same second is not told apart; on
 *   Windows it is the 100 ns UTC FILETIME (`win32-<ticks>`).
 *
 * A pid can be handed to a later process, and in a container (or on Windows
 * across restarts) that is common. A pid plus this id names one process.
 */
export const readProcessStart = async (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  return pid === process.pid ? readOwnStart() : readPlatformStart(pid);
};

const splitStartId = (id) => {
  const separator = id.indexOf('@');
  return separator < 0 ? { start: id, boot: null } : { start: id.slice(0, separator), boot: id.slice(separator + 1) };
};

// Two start ids name the same process when their starts match and, where
// both carry one, their boot ids do. A process that could not read the boot
// id (a sandbox may not be granted it) records its start alone, and another
// process reading the boot id must still see it as the same process.
const isSameStart = (recorded, current) => {
  const a = splitStartId(recorded);
  const b = splitStartId(current);
  return a.start === b.start && (a.boot === null || b.boot === null || a.boot === b.boot);
};

const judgeRecord = async ({ pid, startId, recordedAt }, readStart) => {
  const current = await readStart(pid);
  if (current === null) return true;
  if (current.gone) return false;
  if (typeof startId === 'string' && startId.length > 0) return isSameStart(startId, current.id);
  const recorded = typeof recordedAt === 'number' ? recordedAt : Date.parse(recordedAt);
  if (!Number.isFinite(recorded) || !Number.isFinite(current.startedAtMs)) return true;
  return current.startedAtMs <= recorded + RECORD_SLACK_MS;
};

// Records found to hold, by record, until when.
const trustedRecords = new Map();

/**
 * Whether a pid that answers still belongs to the process a lock, lease, or
 * state record names. Records naming this very process may need more: a
 * caller that knows which of its own records are live should decide those.
 *
 * A record with a start id holds only while the pid's process has that id.
 * One without (written by an older build, or where no id could be read) is
 * stale once the pid's process started after `recordedAt`; with no
 * `recordedAt` it is judged by pid. A zombie holds nothing; a pid whose
 * process cannot be read is trusted.
 *
 * On Windows a record that holds is trusted for `trustMs` without another
 * lookup. Callers check that the pid answers first, so an owner that exits is
 * still seen at once; a pid reused in that time is noticed late, which only
 * delays taking over the record. A record found stale is never remembered:
 * its pid could since belong to a new, live owner.
 */
export const isRecordedProcess = async (record, {
  readStart = readProcessStart,
  trustMs = process.platform === 'win32' && readStart === readProcessStart ? WIN32_TRUST_MS : 0,
  now = Date.now,
} = {}) => {
  if (trustMs <= 0) return judgeRecord(record, readStart);
  const key = JSON.stringify([record.pid, record.startId, record.recordedAt]);
  for (const [known, until] of trustedRecords) {
    if (until <= now()) trustedRecords.delete(known);
  }
  if (trustedRecords.has(key)) return true;
  const holds = await judgeRecord(record, readStart);
  if (holds) trustedRecords.set(key, now() + trustMs);
  return holds;
};

/**
 * A set shared by every copy of a module in this process, so a module loaded
 * twice still sees the records the other copy holds.
 */
export const processWideSet = (name) => {
  const key = Symbol.for(`pichamber.${name}`);
  if (!(globalThis[key] instanceof Set)) globalThis[key] = new Set();
  return globalThis[key];
};
