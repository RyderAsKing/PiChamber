import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { toSpawnable } from '../server/windows-command.js';
import { PACKAGE_NAME, PACKAGE_PATH, getCurrentVersion, isVersion, readPackageVersion } from './versions.js';

const PACKAGE_MANAGERS = ['pnpm', 'yarn', 'bun', 'npm'];
const onWindows = () => process.platform === 'win32';

/** What a command printed, or null when it could not run or failed. */
const readCommandOutput = (command, args, timeout = 10_000) => {
  try {
    const probe = toSpawnable(command, args);
    const result = probe && spawnSync(probe.command, probe.args, {
      ...probe.options, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout, windowsHide: true,
    });
    return result?.status === 0 ? String(result.stdout ?? '').trim() : null;
  } catch {
    return null;
  }
};

/** The command that runs a package manager here, or null when none does. Bun's installer may leave it off PATH. */
const findCommand = (pm) => {
  const { BUN_INSTALL, HOME, USERPROFILE } = process.env;
  const bunFolders = pm === 'bun'
    ? [BUN_INSTALL, ...[HOME, USERPROFILE].map((home) => home && path.join(home, '.bun'))].filter(Boolean)
    : [];
  const candidates = [...bunFolders.map((folder) => path.join(folder, 'bin', onWindows() ? 'bun.exe' : 'bun')), pm];
  return candidates.find((candidate) => readCommandOutput(candidate, ['--version'], 5_000) !== null) ?? null;
};

const inPrefix = (prefix) => ({
  bin: prefix && (onWindows() ? prefix : path.join(prefix, 'bin')),
  root: prefix && (onWindows() ? path.join(prefix, 'node_modules') : path.join(prefix, 'lib', 'node_modules')),
});

/** Where each package manager keeps global commands and packages. `ask` returns what it prints, or null. */
const GLOBAL_DIRS = {
  npm(ask) {
    const prefix = inPrefix(ask(['prefix', '-g']));
    return { bins: [prefix.bin], roots: [ask(['root', '-g']), prefix.root] };
  },
  pnpm(ask) {
    const prefix = inPrefix(ask(['prefix', '-g']));
    return { bins: [ask(['bin', '-g']), prefix.bin], roots: [ask(['root', '-g']), prefix.root] };
  },
  yarn(ask) {
    const dir = ask(['global', 'dir']);
    return { bins: [ask(['global', 'bin'])], roots: [dir && path.join(dir, 'node_modules')] };
  },
  bun(ask) {
    const bin = ask(['pm', 'bin', '-g']);
    return {
      bins: [bin],
      roots: bin ? [path.resolve(bin, '..', 'install', 'global', 'node_modules'), path.resolve(bin, '..', '..', 'node_modules')] : [],
    };
  },
};

const LIST_ARGS = {
  npm: ['list', '-g', '--depth=0', PACKAGE_NAME],
  pnpm: ['list', '-g', '--depth=0', PACKAGE_NAME],
  yarn: ['global', 'list', '--depth=0'],
  bun: ['pm', 'ls', '-g'],
};

const realPath = (file) => {
  try {
    return fs.realpathSync.native(file);
  } catch {
    return path.resolve(file);
  }
};

/** A package manager's global packages folder, and every folder where it could have put PiChamber. */
const readGlobalInstall = (pm, command) => {
  const { bins, roots } = GLOBAL_DIRS[pm]((args) => readCommandOutput(command, args) || null);
  const folders = roots.filter(Boolean);
  return {
    root: folders[0] ?? null,
    packagePaths: [
      // The global `pichamber` is a link to `bin/cli.js` in the package.
      ...bins.filter(Boolean).map((bin) => path.resolve(realPath(path.join(bin, 'pichamber')), '..', '..')),
      ...folders.map((folder) => path.join(folder, PACKAGE_NAME)),
    ],
  };
};

const detectFromPath = (packagePath) => {
  const normalized = packagePath.replaceAll('\\', '/').toLowerCase();
  if (normalized.includes('/.pnpm/') || normalized.includes('/pnpm/')) return 'pnpm';
  if (normalized.includes('/.yarn/')) return 'yarn';
  if (normalized.includes('/.bun/') || normalized.includes('/bun/install/')) return 'bun';
  return null;
};

/**
 * Which package manager installed this copy: `{ packageManager, reason,
 * globalRoot }`. Only `forced` and `owner` are proof enough to update with it;
 * `listed`, `fallback` and `unavailable` (none runs) are not.
 *
 * Runs dozens of commands and waits for each: only the helper process
 * (`detect-package-manager.js`) calls it.
 */
export const detectPackageManagerNow = () => {
  const commands = new Map();
  for (const pm of PACKAGE_MANAGERS) {
    const command = findCommand(pm);
    if (command) commands.set(pm, command);
  }
  if (commands.size === 0) return { packageManager: 'npm', reason: 'unavailable', globalRoot: null };
  const answer = (packageManager, reason) => ({
    packageManager,
    reason,
    globalRoot: commands.has(packageManager) ? readGlobalInstall(packageManager, commands.get(packageManager)).root : null,
  });

  const forced = process.env.PICHAMBER_PACKAGE_MANAGER?.trim();
  if (commands.has(forced)) return answer(forced, 'forced');

  // The likeliest first: pnpm may name npm's folders as its own.
  const likely = detectFromPath(PACKAGE_PATH) ?? 'npm';
  const names = [...commands.keys()].sort((a, b) => Number(b === likely) - Number(a === likely));
  const current = realPath(PACKAGE_PATH);
  for (const pm of names) {
    const { root, packagePaths } = readGlobalInstall(pm, commands.get(pm));
    if (packagePaths.some((candidate) => realPath(candidate) === current)) return { packageManager: pm, reason: 'owner', globalRoot: root };
  }
  const listed = names.find((pm) => readCommandOutput(commands.get(pm), LIST_ARGS[pm])?.includes(PACKAGE_NAME));
  return listed ? answer(listed, 'listed') : answer('npm', 'fallback');
};

// The server must never wait on those commands itself: they once stalled every
// request for half a minute. The helper starts them from a small process, so
// the server forks once.
const HELPER = path.join(import.meta.dirname, 'detect-package-manager.js');
const HELPER_TIMEOUT_MS = 180_000;

/** The helper's answer, or null when it could not run or gave none. */
const runHelper = () => new Promise((resolve) => {
  const child = spawn(process.execPath, [HELPER], {
    stdio: ['ignore', 'pipe', 'ignore'], timeout: HELPER_TIMEOUT_MS, killSignal: 'SIGKILL', windowsHide: true,
  });
  let stdout = '';
  child.stdout.on('data', (chunk) => { stdout += String(chunk); });
  child.on('error', () => resolve(null));
  child.on('close', () => {
    try {
      resolve(JSON.parse(stdout));
    } catch {
      resolve(null);
    }
  });
}).catch(() => null);

let detection = null;

/** `detectPackageManagerNow` from a helper process. Asked once: who owns an install does not change while it runs. */
export const detectPackageManager = async () => {
  // The desktop app is a bundle that updates itself.
  if (process.env.PICHAMBER_RUNTIME === 'desktop') return { packageManager: 'electron', reason: 'desktop', globalRoot: null };
  detection ??= runHelper();
  const found = await detection;
  if (found) return found;
  // Asked again next time: the machine may only have been busy.
  detection = null;
  return { packageManager: 'npm', reason: 'unavailable', globalRoot: null };
};

/** The version a package manager has installed. After an update this copy's own files may be another install. */
export const getInstalledVersion = (pm) => {
  const command = findCommand(pm);
  const packagePaths = command ? readGlobalInstall(pm, command).packagePaths : [];
  return packagePaths.map(readPackageVersion).find(Boolean) ?? getCurrentVersion();
};

const quote = (command) => {
  if (!/\s/.test(command)) return command;
  return onWindows() ? `"${command}"` : `'${command.replaceAll("'", "'\\''")}'`;
};

/** Installs a version over the running one. */
export const executeUpdate = (pm, { silent, targetVersion }) => {
  if (!isVersion(targetVersion)) throw new Error('Update target version is invalid.');
  const install = { npm: 'install -g', yarn: 'global add' }[pm] ?? 'add -g';
  const command = `${quote(findCommand(pm) ?? pm)} ${install} ${PACKAGE_NAME}@${targetVersion}`;
  if (!silent) {
    console.log(`Updating ${PACKAGE_NAME} using ${pm}...`);
    console.log(`Running: ${command}`);
  }
  const { status } = spawnSync(command, { stdio: silent ? 'ignore' : 'inherit', shell: true, windowsHide: true });
  return { success: status === 0, exitCode: status };
};
