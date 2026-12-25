import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';

const PS_TIMEOUT_MS = 2_000;
const POWERSHELL_TIMEOUT_MS = 10_000;

/** The process group in front of a process's terminal. */
const readForegroundGroup = async (pid) => {
  if (process.platform === 'linux') {
    const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
    // Counted from after the command name, which may hold spaces and brackets.
    return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[5]);
  }
  const { stdout } = await promisify(execFile)('ps', ['-o', 'tpgid=', '-p', String(pid)], { timeout: PS_TIMEOUT_MS });
  return Number(stdout.trim());
};

/** Windows has no foreground group, but it knows which process started which. */
const countChildren = async (pid) => {
  const query = `@(Get-CimInstance Win32_Process -Filter 'ParentProcessId=${pid}' -ErrorAction Stop).Count`;
  const { stdout } = await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', query], { timeout: POWERSHELL_TIMEOUT_MS, windowsHide: true });
  return Number.parseInt(stdout, 10);
};

/**
 * Whether a shell is in front of its terminal, which it is not while a command
 * runs there. Null when that cannot be told. On Windows only Command Prompt is
 * asked: it shows its prompt with every line of a batch file, so the prompt
 * alone does not mean that it is done.
 */
export const isShellInFront = async (pid, shellId) => {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    if (process.platform === 'win32') {
      const children = shellId === 'cmd' ? await countChildren(pid) : NaN;
      return Number.isNaN(children) ? null : children === 0;
    }
    const group = await readForegroundGroup(pid);
    return group > 0 ? group === pid : null;
  } catch {
    return null;
  }
};
