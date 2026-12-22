import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { getRunDir, readJsonObject } from './cli-paths.js';

/** The two files `serve` leaves behind for a server: its pid, and its settings. */
function getRunFiles(port) {
  const base = path.join(getRunDir(), `pichamber-${port}`);
  return { pidFilePath: `${base}.pid`, instanceFilePath: `${base}.json` };
}

function readPidFile(pidFilePath) {
  try {
    const pid = parseInt(fs.readFileSync(pidFilePath, 'utf8'), 10);
    return Number.isFinite(pid) ? pid : null;
  } catch {
    return null;
  }
}

/** The settings a server was started with, or null when they were not stored. */
const readRunSettings = (port) => readJsonObject(getRunFiles(port).instanceFilePath);

/** Never holds the plain-text password: see cli-instance-auth.js. A file that cannot be written is only a warning. */
function writeRunFiles(port, pid, { host, launchMode, uiPasswordVerifier, cliToken, apiOnly, publicUrl, profileKey }, notify) {
  const { pidFilePath, instanceFilePath } = getRunFiles(port);
  const settings = {
    port,
    host,
    launchMode,
    hasUiPassword: Boolean(uiPasswordVerifier),
    uiPasswordVerifier: uiPasswordVerifier || undefined,
    cliToken,
    apiOnly,
    publicUrl: publicUrl || undefined,
    profileKey: profileKey || undefined,
    startedAt: Date.now(),
  };
  const write = (filePath, content, code, name) => {
    try {
      fs.writeFileSync(filePath, content, { mode: 0o600 });
    } catch (error) {
      notify({ level: 'warning', code, message: `Could not write ${name} file: ${error.message}` });
    }
  };
  write(pidFilePath, String(pid), 'PID_FILE_WRITE_FAILED', 'PID');
  write(instanceFilePath, JSON.stringify(settings, null, 2), 'INSTANCE_FILE_WRITE_FAILED', 'instance');
}

function removeRunFiles({ pidFilePath, instanceFilePath }) {
  for (const filePath of [pidFilePath, instanceFilePath]) {
    try {
      fs.rmSync(filePath, { force: true });
    } catch {
      // A leftover file is checked again before it is believed.
    }
  }
}

/** Whether any process has this pid. A pid read from a file may since belong to another program: see getServerProcessState. */
function isProcessRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** The command line of a running process, or null where it cannot be read, as on Windows. */
function readProcessCmdline(pid) {
  try {
    if (process.platform === 'linux') {
      return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ').trim();
    }
    if (process.platform === 'darwin') {
      const { stdout } = spawnSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8', timeout: 3000, windowsHide: true });
      return stdout?.trim() || null;
    }
  } catch {
    // Unreadable, so unknown.
  }
  return null;
}

/**
 * Whether a command line is PiChamber's: the `pichamber` program itself, or
 * Node or Bun with one of our entry files as its script.
 *
 * The name anywhere else is not enough. A stale pid must never let the CLI
 * stop `/bin/sh -c "echo pichamber"` or `node unrelated.js pichamber`.
 */
function isPiChamberCmdline(cmdline) {
  const [program, script = ''] = (cmdline?.match(/"[^"]*"|'[^']*'|\S+/g) ?? [])
    .map((token) => token.replace(/^["']+|["']+$/g, '').replace(/[\\/]+/g, '/'));
  const name = program?.split('/').pop() ?? '';
  if (/^pichamber(?:\.cmd|\.exe)?$/i.test(name)) return true;
  return /^(?:node|bun)(?:\.exe)?$/i.test(name)
    && /(?:^|\/)(?:@pi-chamber|PiChamber\/packages)\/web\/(?:bin\/cli\.js|server\/index\.js)$/i.test(script);
}

/**
 * What a recorded pid is now: `matched` (a PiChamber process), `mismatched`
 * (another program that got the pid after a crash), `dead`, or `unknown`
 * where a command line cannot be read.
 */
function getServerProcessState(pid) {
  if (pid <= 0 || !isProcessRunning(pid)) return 'dead';
  const cmdline = readProcessCmdline(pid);
  if (cmdline === null) return 'unknown';
  return isPiChamberCmdline(cmdline) ? 'matched' : 'mismatched';
}

async function waitForProcessExit(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (isProcessRunning(pid)) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  return true;
}

/** Ends a process, first politely and then by force. False while it still runs. */
async function terminateProcessTree(pid, { gracefulMs = 2500, forceMs = 3000 } = {}) {
  if (!pid || pid <= 0) return true;
  const signal = (name) => {
    try {
      process.kill(pid, name);
    } catch {
      // Already gone.
    }
  };
  const taskkill = (timeout, ...flags) => spawnSync('taskkill', ['/pid', String(pid), ...flags, '/t'], { stdio: 'ignore', timeout, windowsHide: true });

  signal('SIGTERM');
  if (process.platform === 'win32') {
    if (await waitForProcessExit(pid, 800)) return true;
    taskkill(3000);
    if (await waitForProcessExit(pid, gracefulMs)) return true;
    taskkill(5000, '/f');
  } else {
    if (await waitForProcessExit(pid, gracefulMs)) return true;
    signal('SIGKILL');
  }
  return waitForProcessExit(pid, forceMs);
}

export {
  getRunFiles,
  readPidFile,
  readRunSettings,
  writeRunFiles,
  removeRunFiles,
  isProcessRunning,
  isPiChamberCmdline,
  getServerProcessState,
  waitForProcessExit,
  terminateProcessTree,
};
