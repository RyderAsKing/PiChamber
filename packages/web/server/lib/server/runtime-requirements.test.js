import { describe, expect, test } from 'vitest';

import { NO_SUPPORTED_RUNTIME_MESSAGE, assertCurrentRuntimeSupported, resolveServerExecutable } from './runtime-requirements.js';

const node = (version) => ({ isBun: false, nodeVersion: version, execPath: '/current/node' });
// Bun also reports a Node version it emulates, which must not count.
const bun = (version) => ({ isBun: true, nodeVersion: 'v26.3.0', bunVersion: version, execPath: '/current/bun' });

describe('the runtime this process runs on', () => {
  test.each([
    [node('v22.19.0')], [node('22.19.0')], [node('v22.19.1')], [node('v24.14.1')],
    [bun('1.4.0')], [bun('1.4.2')], [bun('2.0.0')],
  ])('accepts %o', (current) => {
    expect(assertCurrentRuntimeSupported(current)).toEqual({ runtime: current.isBun ? 'bun' : 'node', executable: current.execPath });
  });

  test.each([
    [node('v22.18.9'), 'Node.js v22.18.9 is not supported'],
    [node('v20.19.0'), 'Node.js v20.19.0'],
    [node('v22.19.0-rc.1'), 'Node.js v22.19.0-rc.1'],
    [node('v22.19.0+build'), 'Node.js v22.19.0+build'],
    [node('v24'), 'Node.js v24'],
    [node('latest'), 'Node.js latest'],
    [node('  '), 'Node.js unknown'],
    [bun('1.3.14'), 'Bun 1.3.14 is not supported'],
    [bun('1.4.2-canary'), 'Bun 1.4.2-canary'],
    [bun(42), 'Bun unknown'],
    [{ ...node('v24.14.1'), execPath: '   ' }, 'missing runtime executable'],
  ])('refuses %o', (current, message) => {
    expect(() => assertCurrentRuntimeSupported(current)).toThrow(message);
  });
});

describe('the runtime a background server gets', () => {
  /** Resolves on a machine whose PATH (and other files) hold these programs: `{ path: version }`. */
  const resolve = (current, programs = {}, env = {}) => {
    const probes = [];
    const spawnSyncFn = (program, args, options) => {
      probes.push(options);
      if (!(program in programs)) throw new Error(`spawn ${program} ENOENT`);
      return { status: 0, stdout: `${programs[program]}\n` };
    };
    try {
      return { ...resolveServerExecutable({ ...current, env, spawnSyncFn }), probes };
    } catch (error) {
      return { error: error.message, probes };
    }
  };

  test.each([
    ['this Node', node('v24.14.1'), { node: 'v22.19.0' }, {}, '/current/node'],
    ['Node on PATH before this Bun', bun('1.4.2'), { node: 'v24.14.1', bun: '1.4.2' }, {}, 'node'],
    ['Node on PATH for an old Bun', bun('1.3.14'), { node: 'v24.14.1' }, {}, 'node'],
    ['this Bun, when PATH holds nothing', bun('1.4.2'), {}, {}, '/current/bun'],
    ['Bun on PATH, when Node is missing', node('v20.19.0'), { bun: '1.4.2' }, {}, 'bun'],
    ['Bun on PATH, when Node is old', node('v20.19.0'), { node: 'v20.19.0', bun: '1.4.2' }, {}, 'bun'],
    ['the Bun in BUN_BINARY', node('v20.19.0'), { '/my/bun': '1.4.2' }, { BUN_BINARY: ' /my/bun ', BUN_INSTALL: '/home/user/.bun' }, '/my/bun'],
    ['the Bun in BUN_INSTALL', node('v20.19.0'), { '/home/user/.bun/bin/bun': '1.4.2' }, { BUN_INSTALL: '/home/user/.bun' }, '/home/user/.bun/bin/bun'],
  ])('%s', (_name, current, programs, env, executable) => {
    const runtime = executable.endsWith('node') ? 'node' : 'bun';
    expect(resolve(current, programs, env)).toMatchObject({ runtime, executable });
  });

  test.each([
    ['nothing usable, naming the version in use', node('v20.19.0'), { node: 'v20.19.0' }, {},
      `${NO_SUPPORTED_RUNTIME_MESSAGE} This command is running on Node.js 20.19.0.`],
    ['an old Bun', bun('1.3.0'), { bun: '1.3.0' }, {}, `${NO_SUPPORTED_RUNTIME_MESSAGE} This command is running on Bun 1.3.0.`],
    ['an old Bun in BUN_BINARY, without falling back', bun('1.4.2'), { '/my/bun': '1.3.14' }, { BUN_BINARY: '/my/bun' }, NO_SUPPORTED_RUNTIME_MESSAGE],
  ])('none: %s', (_name, current, programs, env, message) => {
    expect(resolve(current, programs, env).error).toBe(message);
  });

  test('a supported Node starts no probe, and every probe has a time limit', () => {
    expect(resolve(node('v24.14.1')).probes).toEqual([]);
    const limited = expect.objectContaining({ timeout: 5000, windowsHide: true });
    expect(resolve(node('v20.19.0')).probes).toEqual([limited, limited]);
  });
});
