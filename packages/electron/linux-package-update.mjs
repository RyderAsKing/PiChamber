import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/** Per package type, the managers that can install it, best first, with their arguments. */
const PACKAGE_MANAGERS = {
  deb: {
    dpkg: ['-i'],
    apt: ['install', '-y', '--allow-unauthenticated', '--allow-downgrades', '--allow-change-held-packages'],
  },
  rpm: {
    zypper: ['--non-interactive', '--no-refresh', 'install', '--allow-unsigned-rpm', '-f'],
    dnf: ['install', '--nogpgcheck', '-y'],
    yum: ['install', '--nogpgcheck', '-y'],
    rpm: ['-Uvh', '--replacepkgs', '--replacefiles', '--nodeps'],
  },
  pacman: {
    pacman: ['-U', '--noconfirm'],
  },
};

const UPDATE_MESSAGE = 'PiChamber would like to update';

/**
 * electron-updater escapes Linux installer paths for its shell-based updater.
 * The asynchronous runner below passes arguments directly, so restore the
 * original path before spawning the package manager.
 */
export const unescapeUpdaterInstallerPath = (value) => value.replace(/\\([\s\S])/g, '$1');

const defaultCommandExists = async (command) => {
  try {
    await execFileAsync('/bin/sh', ['-c', 'command -v -- "$1"', 'pichamber-linux-update', command]);
    return true;
  } catch {
    return false;
  }
};

const shellQuote = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;

/** Ways to run a command as root, best first; `sudo` is what is left when none is installed. */
const ELEVATIONS = {
  gksudo: (command) => ['--message', UPDATE_MESSAGE, ...command],
  kdesudo: (command) => ['--comment', UPDATE_MESSAGE, '-c', command.map(shellQuote).join(' ')],
  pkexec: (command) => ['--disable-internal-agent', ...command],
  beesu: (command) => command,
  sudo: (command) => command,
};

const firstInstalled = async (commands, commandExists) => {
  for (const command of commands) {
    if (await commandExists(command)) return command;
  }
  return null;
};

const defaultRunCommand = async (command, args) => {
  const [code, signal] = await once(spawn(command, args, { stdio: 'ignore' }), 'exit');
  return { code, signal };
};

const assertCommandSucceeded = ({ code, signal }, label) => {
  if (code === 0) return;
  throw new Error(`${label} failed with exit code ${code ?? 'unknown'}${signal ? ` (signal ${signal})` : ''}`);
};

export const installLinuxPackageUpdate = async ({
  packageType,
  installerPath,
  isRoot = process.getuid?.() === 0,
  commandExists = defaultCommandExists,
  runCommand = defaultRunCommand,
}) => {
  const managers = PACKAGE_MANAGERS[packageType];
  if (!managers) throw new Error(`Unsupported Linux package type: ${packageType || '(missing)'}`);
  if (!path.isAbsolute(installerPath)) throw new Error('The downloaded Linux update path must be absolute');
  const packageManager = await firstInstalled(Object.keys(managers), commandExists);
  if (!packageManager) throw new Error(`No supported package manager was found for the Linux ${packageType} package`);

  const elevation = isRoot ? null : await firstInstalled(Object.keys(ELEVATIONS), commandExists) || 'sudo';
  const runAsRoot = (command, ...args) => (
    elevation ? runCommand(elevation, ELEVATIONS[elevation]([command, ...args])) : runCommand(command, args)
  );

  const result = await runAsRoot(packageManager, ...managers[packageManager], path.normalize(installerPath));
  // Match electron-updater's .deb behavior: dpkg can unpack the package and
  // then fail while configuring a dependency. apt-get -f completes that
  // transaction without blocking Electron's event loop.
  if (result.code !== 0 && packageManager === 'dpkg') {
    assertCommandSucceeded(await runAsRoot('apt-get', 'install', '-f', '-y'), 'Linux package dependency repair');
    return { packageManager, repaired: true };
  }
  assertCommandSucceeded(result, 'Linux package installation');
  return { packageManager };
};
