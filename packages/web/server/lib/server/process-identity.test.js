import { spawn } from 'node:child_process';
import { describe, expect, test } from 'vitest';

import {
  createDarwinStartReader,
  createOwnStartReader,
  createWin32StartReader,
  isRecordedProcess,
  parseProcessStat,
  parseWin32Start,
  readProcessStart,
} from './process-identity.js';

const statFields = ['S', ...Array.from({ length: 18 }, (_, index) => String(index + 4)), '777', '0'].join(' ');

test.each([
  // The command name may hold spaces and parentheses.
  [`36 (pi (a) b) ${statFields}`, { state: 'S', ticks: '777' }],
  ['36 (pi) S 1 2', null],
  ['garbage', null],
  [null, null],
])('/proc stat text %j', (text, expected) => {
  expect(parseProcessStat(text)).toEqual(expected);
});

const startOf = (...date) => ({ id: `darwin-${Date.UTC(...date) / 1_000}`, startedAtMs: Date.UTC(...date) });

test.each([
  ['Ss   Thu Dec 10 00:25:44 2026\n', startOf(2026, 11, 10, 0, 25, 44)],
  ['S    Mon Jan  5 09:01:02 2026', startOf(2026, 0, 5, 9, 1, 2)],
  ['Z    Thu Dec 10 00:25:44 2026\n', { gone: true }],
  ['S    Thu Foo 10 00:25:44 2026', null],
  ['', null],
])('macOS ps line %j', async (line, expected) => {
  const read = createDarwinStartReader((_file, _args, _options, callback) => callback(null, line));
  await expect(read(36)).resolves.toEqual(expected);
});

test.each([
  ['a pid ps does not list leaves ps in use', (callback) => callback(Object.assign(new Error('exit 1'), { code: 1 }), ''), 2],
  ['a sandbox that refuses ps is asked once', () => { throw Object.assign(new Error('spawn EPERM'), { code: 'EPERM' }); }, 1],
])('%s, and the start is unknown', async (_name, run, runs) => {
  let calls = 0;
  const read = createDarwinStartReader((_file, _args, _options, callback) => {
    calls += 1;
    run(callback);
  });
  await expect(read(36)).resolves.toBeNull();
  await expect(read(37)).resolves.toBeNull();
  expect(calls).toBe(runs);
});

describe('whether the process holding a pid is the recorded one', () => {
  const recordedAt = '2026-12-08T00:29:29.148Z';
  const recordedMs = Date.parse(recordedAt);
  const startedAfter = (ms) => ({ id: 'x', startedAtMs: recordedMs + ms });

  test.each([
    ['same start and boot', { startId: '100@boot-a' }, { id: '100@boot-a' }, true],
    ['another start', { startId: '100@boot-a' }, { id: '101@boot-a' }, false],
    ['same start after a reboot', { startId: '100@boot-a' }, { id: '100@boot-b' }, false],
    ['a record without a boot id', { startId: '100' }, { id: '100@boot-a' }, true],
    ['a boot id that cannot be read now', { startId: '100@boot-a' }, { id: '100' }, true],
    ['same macOS start', { startId: 'darwin-1765326344' }, { id: 'darwin-1765326344' }, true],
    ['another macOS start', { startId: 'darwin-1765326344' }, { id: 'darwin-1765326345' }, false],
    ['same Windows start', { startId: 'win32-134424502300433648' }, { id: 'win32-134424502300433648' }, true],
    ['another Windows start', { startId: 'win32-134424502300433648' }, { id: 'win32-134424502300433649' }, false],
    ['a start that cannot be read', { startId: '100@boot-a' }, null, true],
    ['a zombie', { startId: '100@boot-a' }, { gone: true }, false],
    // Records of older builds hold no start id: judged by when the process started.
    ['started before the record', { recordedAt }, startedAfter(-60_000), true],
    ['started within the clock slack', { recordedAt }, startedAfter(2_000), true],
    ['started after the record', { recordedAt }, startedAfter(60_000), false],
    ['started after a record in milliseconds', { recordedAt: recordedMs }, startedAfter(60_000), false],
    ['a forged start id that is not text', { startId: 100, recordedAt }, startedAfter(60_000), false],
    ['no record time', {}, startedAfter(60_000), true],
    ['an unreadable record time', { recordedAt: 'never' }, startedAfter(60_000), true],
    ['an unknown start time', { recordedAt }, { id: 'x', startedAtMs: null }, true],
  ])('%s', async (_name, record, now, expected) => {
    await expect(isRecordedProcess({ pid: 36, ...record }, { readStart: async () => now })).resolves.toBe(expected);
  });
  test('reuses that a record holds for trustMs, and never that it is stale', async () => {
    let calls = 0;
    let id = 'win32-1';
    let time = 1_000;
    const check = (startId) => isRecordedProcess({ pid: 9_036, startId }, {
      readStart: async () => {
        calls += 1;
        return { id, startedAtMs: null };
      },
      trustMs: 5_000,
      now: () => time,
    });
    expect(await check('win32-1')).toBe(true);
    expect(await check('win32-1')).toBe(true);
    expect(calls).toBe(1);

    // Another record naming the same pid is looked up on its own.
    expect(await check('win32-2')).toBe(false);
    expect(calls).toBe(2);

    // The pid passes to the process that second record names.
    id = 'win32-2';
    expect(await check('win32-2')).toBe(true);
    time += 5_000;
    expect(await check('win32-1')).toBe(false);
  });
});

const win32Ms = Date.UTC(2026, 11, 22, 17, 13, 9, 194);
const win32Ticks = String((BigInt(win32Ms) * 10_000n) + 116_444_736_000_000_000n);

test.each([
  [`${win32Ticks}\r\n`, { id: `win32-${win32Ticks}`, startedAtMs: win32Ms }],
  ['gone\r\n', { gone: true }],
  ['', null],
  ['1000', null],
  ['not-a-timestamp', null],
])('Windows FILETIME output %j', (output, expected) => {
  expect(parseWin32Start(output)).toEqual(expected);
});

describe('on Windows, through hidden PowerShell', () => {
  test('reads a FILETIME start with windowsHide enabled, and exited as gone', async () => {
    const startedAtMs = Date.UTC(2026, 11, 22, 18, 42, 48, 0);
    const ticks = String((BigInt(startedAtMs) * 10_000n) + 116_444_736_000_000_000n);
    let output = `${ticks}\r\n`;
    let seenOptions = null;
    const read = createWin32StartReader((_file, _args, options, callback) => {
      seenOptions = options;
      callback(null, output);
    }, { executable: 'powershell.exe' });
    await expect(read(3048)).resolves.toEqual({ id: `win32-${ticks}`, startedAtMs });
    expect(seenOptions?.windowsHide).toBe(true);
    output = 'gone\r\n';
    await expect(read(3048)).resolves.toEqual({ gone: true });
  });

  test('reads nothing, and stops trying, when PowerShell cannot be spawned', async () => {
    let calls = 0;
    const read = createWin32StartReader(() => {
      calls += 1;
      throw Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT', syscall: 'spawn' });
    }, { executable: 'powershell.exe' });
    await expect(read(3048)).resolves.toBeNull();
    await expect(read(3049)).resolves.toBeNull();
    expect(calls).toBe(1);
  });

  test('reads nothing for empty output, non-zero exit, absent pid, or invalid pids', async () => {
    const readEmpty = createWin32StartReader((_f, _a, _o, cb) => cb(null, ''));
    await expect(readEmpty(3048)).resolves.toBeNull();
    await expect(readEmpty(0)).resolves.toBeNull();
    let spawned = 0;
    const readAbsent = createWin32StartReader((_f, _a, _o, cb) => {
      spawned += 1;
      cb(null, '');
    }, { isPidPresent: () => false });
    await expect(readAbsent(3048)).resolves.toBeNull();
    expect(spawned).toBe(0);
    const readErr = createWin32StartReader((_f, _a, _o, cb) => cb(Object.assign(new Error('timeout'), { killed: true }), ''));
    await expect(readErr(3048)).resolves.toBeNull();
  });
});

describe('this process\'s own start', () => {
  test('is read once, also by callers asking at the same time', async () => {
    let calls = 0;
    const readOwn = createOwnStartReader(async () => {
      calls += 1;
      return { id: 'win32-1', startedAtMs: 1 };
    }, { retry: false });
    await expect(Promise.all([readOwn(), readOwn()])).resolves.toEqual(Array(2).fill({ id: 'win32-1', startedAtMs: 1 }));
    await readOwn();
    expect(calls).toBe(1);
  });

  test.each([[true, 2], [false, 1]])('after a failed read, with retry %s, is asked for %i times', async (retry, expected) => {
    let calls = 0;
    const readOwn = createOwnStartReader(async () => {
      calls += 1;
      return null;
    }, { retry });
    await readOwn();
    await readOwn();
    expect(calls).toBe(expected);
  });
});

describe.skipIf(process.platform !== 'linux' && process.platform !== 'darwin' && process.platform !== 'win32')('on this machine', () => {
  test('a process keeps its name and a later one gets another', async () => {
    const own = await readProcessStart(process.pid);
    const idPattern = process.platform === 'linux'
      ? /^\d+(@[0-9a-f-]+)?$/
      : process.platform === 'darwin'
        ? /^darwin-\d+$/
        : /^win32-\d+$/;
    expect(own?.id).toMatch(idPattern);
    expect(await readProcessStart(process.pid)).toEqual(own);

    // macOS counts whole seconds.
    await new Promise((resolve) => setTimeout(resolve, process.platform === 'darwin' ? 1_100 : 30));
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { stdio: 'ignore', windowsHide: true });
    try {
      const later = await readProcessStart(child.pid);
      expect(later.id).not.toBe(own.id);
      expect(later.startedAtMs).toBeGreaterThan(own.startedAtMs);
      expect(later.startedAtMs).toBeLessThanOrEqual(Date.now() + 5_000);
    } finally {
      child.kill();
    }
  });

  test.each([987_654_321, 0])('pid %i has no start', async (pid) => {
    expect(await readProcessStart(pid)).toBeNull();
  });
});
