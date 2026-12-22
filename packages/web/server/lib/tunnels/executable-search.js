import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Windows names its variables in any case; a copied environment keeps that case.
const readVariable = (env, name, platform) => {
  const key = platform === 'win32'
    ? Object.keys(env).find((candidate) => candidate.toUpperCase() === name && env[candidate]?.trim())
    : name;
  return env[key]?.trim() ? env[key] : '';
};

// Where Windows keeps app execution aliases, which PATH does not always name.
const windowsAppsDirectory = (env) => {
  const localAppData = readVariable(env, 'LOCALAPPDATA', 'win32')
    || path.win32.join(readVariable(env, 'USERPROFILE', 'win32') || os.homedir(), 'AppData', 'Local');
  return path.win32.join(localAppData, 'Microsoft', 'WindowsApps');
};

export function getExecutableSearchDirectories({ env = process.env, platform = process.platform } = {}) {
  const windows = platform === 'win32';
  const directories = readVariable(env, 'PATH', platform).split(windows ? ';' : ':').map((entry) => entry.trim()).filter(Boolean);
  if (windows) directories.push(windowsAppsDirectory(env));
  const keys = directories.map((directory) => (windows ? directory.toLowerCase() : directory));
  return directories.filter((_directory, index) => keys.indexOf(keys[index]) === index);
}

export function createExecutableSearchEnv({ env = process.env, platform = process.platform } = {}) {
  const directories = getExecutableSearchDirectories({ env, platform });
  if (platform !== 'win32') return { ...env, PATH: directories.join(':') };
  const PATH = directories.join(';');
  return { ...env, PATH, Path: PATH, path: PATH };
}

/** A regular file this user may run. Windows has no execute permission. */
export function isExecutableFile(file, { platform = process.platform, fsLike = fs } = {}) {
  try {
    if (!fsLike.statSync(file).isFile()) return false;
    if (platform !== 'win32') fsLike.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function findExecutableOnPath(command, { env = process.env, platform = process.platform, fsLike = fs } = {}) {
  const name = typeof command === 'string' ? command.trim() : '';
  if (!name) return null;
  const pathApi = platform === 'win32' ? path.win32 : path;
  // A name that already has its extension (`gh.exe`) is looked up as it is,
  // the rule cmd.exe uses.
  const extensions = platform === 'win32' && !pathApi.extname(name)
    ? (readVariable(env, 'PATHEXT', platform) || '.EXE;.CMD;.BAT;.COM').split(';')
      .map((extension) => extension.trim().toLowerCase().replace(/^\.?/, '.'))
      .filter((extension) => extension !== '.')
    : [''];
  for (const directory of getExecutableSearchDirectories({ env, platform })) {
    for (const extension of extensions) {
      const candidate = pathApi.join(directory, `${name}${extension}`);
      if (isExecutableFile(candidate, { platform, fsLike })) return candidate;
    }
  }
  return null;
}

export function resolveExecutableLaunchTarget(command, { env = process.env, platform = process.platform, fsLike = fs } = {}) {
  const name = typeof command === 'string' ? command.trim() : '';
  // App execution aliases can be launched on Windows but may refuse stat and
  // access, so an unfound name is still tried there.
  const target = findExecutableOnPath(name, { env, platform, fsLike }) ?? (platform === 'win32' ? name : '');
  return target ? { command: target, env: createExecutableSearchEnv({ env, platform }) } : null;
}
