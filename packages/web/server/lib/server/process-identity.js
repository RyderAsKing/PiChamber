import * as childProcess from 'node:child_process';
import { readFile } from 'node:fs/promises';

// Linux reports process start times in USER_HZ ticks, 100 a second on every
// architecture Node runs on.
const USER_HZ = 100;
// A record made before its pid's process started is stale, with this much
// room for wall-clock adjustments between the two readings.
const RECORD_SLACK_MS = 5_000;
const PS_TIMEOUT_MS = 2_000;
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

// This process's own start never changes, and every lock and lease records
// it, so it is read once.
let ownStart = null;

/**
 * Which process holds a pid now, as far as this platform can tell:
 *
 * - null: unknown (Windows, `/proc` hidden, the pid gone between reads);
 * - `{ gone: true }`: a zombie, finished but not yet reaped;
 * - `{ id, startedAtMs }`: `id` names the process, `startedAtMs` is its
 *   wall-clock start, or null. On Linux the id is the start tick and the
 *   host's boot id (`<ticks>@<boot id>`); on macOS it is the start second
 *   from `ps`, so a pid reused within the same second is not told apart.
 *
 * A pid can be handed to a later process, and in a container that is the
 * rule rather than the exception: a new pid namespace numbers from 1 on every
 * start. A pid plus this id names one process.
 */
export const readProcessStart = async (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (pid === process.pid && ownStart) return ownStart;
  let start = null;
  if (process.platform === 'linux') start = await readLinuxStart(pid);
  else if (process.platform === 'darwin') start = await readDarwinStart(pid);
  if (pid === process.pid && start?.id) ownStart = start;
  return start;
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
 */
export const isRecordedProcess = async ({ pid, startId, recordedAt }, { readStart = readProcessStart } = {}) => {
  const current = await readStart(pid);
  if (current === null) return true;
  if (current.gone) return false;
  if (typeof startId === 'string' && startId.length > 0) return isSameStart(startId, current.id);
  const recorded = typeof recordedAt === 'number' ? recordedAt : Date.parse(recordedAt);
  if (!Number.isFinite(recorded) || !Number.isFinite(current.startedAtMs)) return true;
  return current.startedAtMs <= recorded + RECORD_SLACK_MS;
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
