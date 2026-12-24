import { describe, expect, test } from 'vitest';

import { findGitBinary } from './binary.js';

const PATH = 'C:\\Shims;C:\\Tools';
const installs = { ProgramFiles: 'C:\\Program Files', LocalAppData: 'C:\\Local' };

describe('the Git that is started', () => {
  test.each([
    ['nothing at all', {}, [], 'git'],
    ['git.exe on PATH, after a shim', {}, ['C:\\Shims\\git.cmd', 'C:\\Tools\\git.exe', 'C:\\Program Files\\Git\\cmd\\git.exe'], 'git'],
    ['only a shim on PATH, and an install', {}, ['C:\\Shims\\git.cmd', 'C:\\Shims\\git', 'C:\\Program Files\\Git\\cmd\\git.exe'], 'C:\\Program Files\\Git\\cmd\\git.exe'],
    ['an install of this user', {}, ['C:\\Local\\Programs\\Git\\cmd\\git.exe'], 'C:\\Local\\Programs\\Git\\cmd\\git.exe'],
    ['one named in the environment', { GIT_BINARY: ' D:\\git.exe ' }, ['D:\\git.exe', 'C:\\Tools\\git.exe'], 'D:\\git.exe'],
    ['a named shim beside its program', { GIT_BINARY: 'D:\\git.cmd' }, ['D:\\git.cmd', 'D:\\git.exe'], 'D:\\git.exe'],
    ['a named shim alone', { PICHAMBER_GIT_BINARY: 'D:\\git.cmd' }, ['D:\\git.cmd', 'C:\\Tools\\git.exe'], 'git'],
  ])('on Windows with %s', (_case, named, files, binary) => {
    const fsLike = { statSync: (file) => { if (!files.includes(file)) throw new Error('not found'); return { isFile: () => true }; } };
    expect(findGitBinary({ platform: 'win32', env: { PATH, ...installs, ...named }, fsLike })).toBe(binary);
  });

  test('elsewhere is the one on PATH', () => {
    expect(findGitBinary({ platform: 'linux', env: { GIT_BINARY: '/opt/git' } })).toBe('git');
  });
});
