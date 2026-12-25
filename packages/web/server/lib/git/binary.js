import path from 'node:path';
import { findExecutableOnPath, isExecutableFile } from '../tunnels/executable-search.js';

const INSTALLED = [
  ['Git', 'cmd'], ['Git', 'bin'], ['Git', 'mingw64', 'bin'], ['Programs', 'Git', 'cmd'], ['Programs', 'Git', 'bin'],
];

/**
 * The Git to start. On Windows that is always an `.exe`: a `git.cmd` shim or a
 * script named `git` needs a shell to run, and Git is started without one.
 * There it is also found where its installer puts it, off the PATH.
 */
export const findGitBinary = ({ env = process.env, platform = process.platform, fsLike } = {}) => {
  if (platform !== 'win32') return 'git';
  const isThere = (file) => isExecutableFile(file, { platform, fsLike });
  const named = [env.GIT_BINARY, env.PICHAMBER_GIT_BINARY]
    // Beside a shim there is usually the program itself.
    .map((file) => file?.trim().replace(/\.(cmd|bat|com)$/i, '.exe'))
    .find((file) => file?.toLowerCase().endsWith('.exe') && isThere(file));
  if (named) return named;
  if (findExecutableOnPath('git.exe', { env, platform, fsLike })) return 'git';
  return [env.ProgramFiles, env['ProgramFiles(x86)'], env.LocalAppData]
    .filter((root) => root?.trim())
    .flatMap((root) => INSTALLED.map((folders) => path.win32.join(root.trim(), ...folders, 'git.exe')))
    .find(isThere) ?? 'git';
};

let found = null;

/** `findGitBinary`, looked up once. */
export const resolveGitBinary = () => (found ??= findGitBinary());
