// The user's login-shell (or Windows registry) environment for the in-process
// server. Finder-launched apps on macOS inherit a minimal PATH (no
// /opt/homebrew, mise, asdf, etc.), and the server and its subprocesses inherit
// process.env directly.

import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { clearAppImageArgv0FromProcessEnv } from '@pi-chamber/web/server/lib/inherited-env.js';
import { mergePathValues, pathLooksUserConfigured } from '@pi-chamber/web/server/lib/server/path-utils.js';

const SHELL_ENV_TIMEOUT_MS = 5_000;
const isWindows = process.platform === 'win32';

const probeShellEnv = (shell, mode) => {
  const result = spawnSync(shell, [mode, '-c', 'env -0'], {
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: SHELL_ENV_TIMEOUT_MS,
  });
  if (result.error || result.status !== 0) return null;
  const pairs = result.stdout.toString('utf8').split('\0').flatMap((line) => {
    const separator = line.indexOf('=');
    return separator > 0 ? [[line.slice(0, separator), line.slice(separator + 1)]] : [];
  });
  return pairs.length > 0 ? Object.fromEntries(pairs) : null;
};

export const queryWindowsRegistryValue = (key, name) => {
  const result = spawnSync('reg.exe', ['query', key, '/v', name], { encoding: 'utf8', windowsHide: true });
  if (result.error || result.status !== 0) return '';
  const line = result.stdout
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .find((entry) => entry.toLowerCase().startsWith(name.toLowerCase()));
  return line?.match(/^\S+\s+REG_\S+\s+(.+)$/)?.[1]?.trim() || '';
};

const readWindowsEnv = () => {
  const home = os.homedir();
  const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
  const searchPath = [
    queryWindowsRegistryValue('HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment', 'Path'),
    queryWindowsRegistryValue('HKCU\\Environment', 'Path'),
    process.env.PATH,
    path.join(home, '.bun', 'bin'),
    path.join(home, '.local', 'bin'),
    path.join(localAppData, 'Programs', 'Microsoft VS Code', 'bin'),
    path.join(localAppData, 'Programs', 'Cursor', 'resources', 'app', 'bin'),
    path.join(appData, 'npm'),
  ];
  return {
    PATH: searchPath
      .filter(Boolean)
      .map((entry) => entry.replace(/%([^%]+)%/g, (_match, name) => process.env[name] || ''))
      .join(path.delimiter),
  };
};

const readShellEnv = () => {
  if (isWindows) return readWindowsEnv();
  const shell = process.env.SHELL || '/bin/sh';
  // Nushell has no `-c 'env -0'`.
  if (path.basename(shell).toLowerCase() === 'nu') return null;
  return probeShellEnv(shell, '-il') || probeShellEnv(shell, '-l');
};

let inherited = false;

/** Merge the login-shell environment into this process, once. */
export const inheritUserShellEnv = () => {
  if (inherited) return;
  inherited = true;
  // Clear before probing/merging so login-shell snapshots and children never
  // inherit the AppImage path as argv[0] via zsh's ARGV0 parameter.
  clearAppImageArgv0FromProcessEnv();

  const { PATH: shellPath, ARGV0: _argv0, ...shellEnv } = readShellEnv() || {};
  for (const [key, value] of Object.entries(shellEnv)) process.env[key] ??= value;

  const currentPath = process.env.PATH || '';
  if (shellPath && (isWindows || !pathLooksUserConfigured(currentPath, os.homedir(), path.delimiter))) {
    process.env.PATH = mergePathValues(shellPath, currentPath, path.delimiter);
  }
};
