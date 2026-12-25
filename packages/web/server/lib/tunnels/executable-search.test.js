import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, test } from 'vitest';

import { afterTest } from '../http.test-kit.js';
import { findExecutableOnPath, getExecutableSearchDirectories, resolveExecutableLaunchTarget } from './executable-search.js';

const LOCALAPPDATA = 'C:\\Users\\Ada\\AppData\\Local';
const APP_ALIASES = `${LOCALAPPDATA}\\Microsoft\\WindowsApps`;

describe('on Windows', () => {
  /** A made-up C: drive that holds only `files`. */
  const drive = (...files) => ({
    statSync: (candidate) => {
      if (!files.includes(candidate)) throw new Error('not found');
      return { isFile: () => true };
    },
  });

  test.each([
    ['PATH in any case', { Path: 'C:\\Tools; C:\\More ;c:\\tools', LOCALAPPDATA }, ['C:\\Tools', 'C:\\More', APP_ALIASES]],
    ['a user profile alone', { PATH: 'C:\\Tools', USERPROFILE: 'C:\\Users\\Ada' }, ['C:\\Tools', APP_ALIASES]],
  ])('the app alias folder is searched too, with %s', (_case, env, directories) => {
    expect(getExecutableSearchDirectories({ platform: 'win32', env })).toEqual(directories);
  });

  test.each([
    ['an app alias PATH does not name', 'cloudflared', `${APP_ALIASES}\\cloudflared.exe`],
    // PATHEXT used to be added again, so `gh.exe` was looked up as `gh.exe.com`.
    ['a name that has its extension', 'gh.exe', 'C:\\Tools\\gh.exe'],
    ['a script', 'npm', 'C:\\Tools\\npm.cmd'],
  ])('finds %s', (_case, command, file) => {
    const env = { PATH: 'C:\\Tools', LOCALAPPDATA, PATHEXT: '.COM;.EXE;CMD' };
    expect(findExecutableOnPath(command, { platform: 'win32', env, fsLike: drive(file) })).toBe(file);
  });

  test('a program that cannot be looked at is still tried, since app aliases refuse stat', () => {
    const env = { PATH: 'C:\\Tools', LOCALAPPDATA };
    const searched = `C:\\Tools;${APP_ALIASES}`;
    expect(resolveExecutableLaunchTarget(' cloudflared ', { platform: 'win32', env, fsLike: drive() }))
      .toEqual({ command: 'cloudflared', env: { PATH: searched, Path: searched, path: searched, LOCALAPPDATA } });
  });
});

test.skipIf(process.platform === 'win32')('elsewhere the first executable file on PATH wins', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'pc-path-'));
  afterTest(() => rm(dir, { recursive: true, force: true }));
  const folders = ['folder', 'plain', 'real', 'later'].map((name) => path.join(dir, name));
  await mkdir(path.join(folders[0], 'tool'), { recursive: true });
  for (const folder of folders.slice(1)) {
    await mkdir(folder);
    await writeFile(path.join(folder, 'tool'), '');
    await chmod(path.join(folder, 'tool'), folder.endsWith('plain') ? 0o600 : 0o700);
  }
  const env = { PATH: folders.join(':') };
  expect(resolveExecutableLaunchTarget('tool', { env, platform: 'linux' })).toEqual({ command: path.join(folders[2], 'tool'), env });
  for (const missing of ['other', '', null]) expect(resolveExecutableLaunchTarget(missing, { env, platform: 'linux' })).toBeNull();
});
