import { readFileSync } from 'node:fs';

// Linux reports process start times in USER_HZ ticks, 100 a second on every
// architecture Node runs on.
const USER_HZ = 100;
// A record made before its pid's process started is stale, with this much
// room for wall-clock adjustments between the two readings.
const RECORD_SLACK_MS = 5_000;
// This process's wall-clock start, taken once when the module loads: later
// readings of the wall clock could have been stepped since.
const OWN_START_WALL_MS = Date.now() - process.uptime() * 1_000;

const readText = (file) => {
  try {
    return readFileSync(file, 'utf8');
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

let ownTicks = null;

// A pid's wall-clock start, from how many ticks after this process it
// started. Both tick counts come from the same kernel clock; the boot time
// in /proc/stat is not used, since a container's /proc may show its own
// (lxcfs) while the ticks count from the host's boot.
const startedAtMs = (ticks) => {
  if (ownTicks === null) ownTicks = parseProcessStat(readText(`/proc/${process.pid}/stat`))?.ticks ?? null;
  if (ownTicks === null) return null;
  // A clock step since this process started moves every estimate by the same
  // amount; past the slack, no estimate is better than a wrong one.
  if (Math.abs(Date.now() - process.uptime() * 1_000 - OWN_START_WALL_MS) > RECORD_SLACK_MS) return null;
  return OWN_START_WALL_MS + (Number(ticks) - Number(ownTicks)) * (1_000 / USER_HZ);
};

/**
 * Which process holds a pid now, as far as this platform can tell:
 *
 * - null: unknown (off Linux, `/proc` hidden, the pid gone between reads);
 * - `{ gone: true }`: a zombie, finished but not yet reaped;
 * - `{ id, startedAtMs }`: `id` names the process (the host's boot id and the
 *   start tick), `startedAtMs` is its wall-clock start, or null.
 *
 * A pid can be handed to a later process, and in a container that is the
 * rule rather than the exception: a new pid namespace numbers from 1 on every
 * start. A pid plus this id names one process.
 */
export const readProcessStart = (pid) => {
  if (process.platform !== 'linux' || !Number.isInteger(pid) || pid <= 0) return null;
  const stat = parseProcessStat(readText(`/proc/${pid}/stat`));
  if (!stat) return null;
  if (stat.state === 'Z' || stat.state === 'X') return { gone: true };
  const bootId = readText('/proc/sys/kernel/random/boot_id')?.trim();
  return {
    id: bootId ? `${bootId}:${stat.ticks}` : stat.ticks,
    startedAtMs: startedAtMs(stat.ticks),
  };
};

const splitStartId = (id) => {
  const separator = id.lastIndexOf(':');
  return separator < 0 ? { boot: null, ticks: id } : { boot: id.slice(0, separator), ticks: id.slice(separator + 1) };
};

// Two start ids name the same process when their ticks match and, where both
// carry one, their boot ids do. A process that could not read the boot id
// (a sandbox may not be granted it) records ticks alone, and another process
// reading the boot id must still see it as the same process.
const isSameStart = (recorded, current) => {
  const a = splitStartId(recorded);
  const b = splitStartId(current);
  return a.ticks === b.ticks && (a.boot === null || b.boot === null || a.boot === b.boot);
};

/**
 * Whether a pid that answers still belongs to the process a lock or lease
 * record names. Records naming this very process are not judged here: the
 * caller knows which of its own records are live.
 *
 * A record with a start id holds only while the pid's process has that id.
 * One without (written by an older build, or where no id could be read) is
 * stale once the pid's process started after the record was made. A zombie
 * holds nothing; a pid whose process cannot be read is trusted.
 */
export const isRecordedProcess = ({ pid, startId, recordedAt }, { readStart = readProcessStart } = {}) => {
  const current = readStart(pid);
  if (current === null) return true;
  if (current.gone) return false;
  if (typeof startId === 'string' && startId.length > 0) return isSameStart(startId, current.id);
  const recorded = Date.parse(recordedAt);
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
