import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';

const PS_TIMEOUT_MS = 2_000;

/** The process group in front of a process's terminal, or null where that cannot be told. */
const readForegroundGroup = async (pid) => {
  if (process.platform === 'linux') {
    const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
    // Counted from after the command name, which may hold spaces and brackets.
    return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[5]);
  }
  if (process.platform === 'win32') return null;
  const { stdout } = await promisify(execFile)('ps', ['-o', 'tpgid=', '-p', String(pid)], { timeout: PS_TIMEOUT_MS });
  return Number(stdout.trim());
};

/** Whether a shell is in front of its terminal, which it is not while a command runs there. Null when that cannot be told. */
export const isShellInFront = async (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const group = await readForegroundGroup(pid).catch(() => null);
  return Number.isInteger(group) && group > 0 ? group === pid : null;
};
