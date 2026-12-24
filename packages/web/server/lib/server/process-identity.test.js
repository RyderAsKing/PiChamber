import { describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';

import {
  createDarwinStartReader,
  createOwnStartReader,
  createWin32StartReader,
  isRecordedProcess,
  parseProcessStat,
  parsePsLine,
  parseWin32Start,
  readProcessStart,
} from './process-identity.js';

describe('process identity', () => {
  it('reads state and start ticks past a command name holding spaces and parentheses', () => {
    const rest = ['S', ...Array.from({ length: 18 }, (_, index) => String(index + 4)), '777', '0'].join(' ');
    expect(parseProcessStat(`36 (pi (a) b) ${rest}`)).toEqual({ state: 'S', ticks: '777' });
    expect(parseProcessStat('36 (pi) S 1 2')).toBeNull();
    expect(parseProcessStat('garbage')).toBeNull();
    expect(parseProcessStat(null)).toBeNull();
  });

  it('reads state and start second from a macOS ps line printed in UTC', () => {
    expect(parsePsLine('Ss   Thu Dec 10 00:25:44 2026\n')).toEqual({ state: 'Ss', startedAtMs: Date.UTC(2026, 11, 10, 0, 25, 44) });
    expect(parsePsLine('S    Mon Jan  5 09:01:02 2026')).toEqual({ state: 'S', startedAtMs: Date.UTC(2026, 0, 5, 9, 1, 2) });
    expect(parsePsLine('')).toBeNull();
    expect(parsePsLine('S    Thu Foo 10 00:25:44 2026')).toBeNull();
  });

  describe('on macOS, through ps', () => {
    it('reads a start, and a zombie as gone', async () => {
      let line = 'Ss   Thu Dec 10 00:25:44 2026\n';
      const read = createDarwinStartReader((file, args, options, callback) => callback(null, line));
      await expect(read(36)).resolves.toEqual({ id: `darwin-${Date.UTC(2026, 11, 10, 0, 25, 44) / 1_000}`, startedAtMs: Date.UTC(2026, 11, 10, 0, 25, 44) });
      line = 'Z    Thu Dec 10 00:25:44 2026\n';
      await expect(read(36)).resolves.toEqual({ gone: true });
    });

    it('reads nothing, and stops trying, where a sandbox refuses to run ps', async () => {
      let calls = 0;
      const read = createDarwinStartReader(() => {
        calls += 1;
        throw Object.assign(new Error('spawn EPERM'), { code: 'EPERM', syscall: 'spawn' });
      });
      await expect(read(36)).resolves.toBeNull();
      await expect(read(37)).resolves.toBeNull();
      expect(calls).toBe(1);
    });

    it('reads nothing for a pid ps does not list', async () => {
      const read = createDarwinStartReader((file, args, options, callback) => callback(Object.assign(new Error('exit 1'), { code: 1 }), ''));
      await expect(read(36)).resolves.toBeNull();
    });
  });

  it('parses Windows UTC FILETIME start ticks and exited markers', () => {
    const startedAtMs = Date.UTC(2026, 11, 22, 17, 13, 9, 194);
    const ticks = String((BigInt(startedAtMs) * 10_000n) + 116_444_736_000_000_000n);
    expect(parseWin32Start(`${ticks}\r\n`)).toEqual({ id: `win32-${ticks}`, startedAtMs });
    expect(parseWin32Start('gone\r\n')).toEqual({ gone: true });
    expect(parseWin32Start('')).toBeNull();
    expect(parseWin32Start('1000')).toBeNull();
    expect(parseWin32Start('not-a-timestamp')).toBeNull();
  });

  describe('on Windows, through hidden PowerShell', () => {
    it('reads a FILETIME start with windowsHide enabled, and exited as gone', async () => {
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

    it('reads nothing, and stops trying, when PowerShell cannot be spawned', async () => {
      let calls = 0;
      const read = createWin32StartReader(() => {
        calls += 1;
        throw Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT', syscall: 'spawn' });
      }, { executable: 'powershell.exe' });
      await expect(read(3048)).resolves.toBeNull();
      await expect(read(3049)).resolves.toBeNull();
      expect(calls).toBe(1);
    });

    it('reads nothing for empty output, non-zero exit, absent pid, or invalid pids', async () => {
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
    it('is read once, also by callers asking at the same time', async () => {
      let calls = 0;
      const readOwn = createOwnStartReader(async () => {
        calls += 1;
        return { id: 'win32-1', startedAtMs: 1 };
      }, { retry: false });
      await expect(Promise.all([readOwn(), readOwn()])).resolves.toEqual(Array(2).fill({ id: 'win32-1', startedAtMs: 1 }));
      await readOwn();
      expect(calls).toBe(1);
    });

    it.each([[true, 2], [false, 1]])('after a failed read, with retry %s, is asked for %i times', async (retry, expected) => {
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

  describe('isRecordedProcess', () => {
    const recordedAt = '2026-12-08T00:29:29.148Z';
    const recorded = Date.parse(recordedAt);
    const now = (id, startedAtMs = null) => async () => ({ id, startedAtMs });

    it('matches start ids by start, and by boot id where both have one', async () => {
      expect(await isRecordedProcess({ pid: 36, startId: '100@boot-a' }, { readStart: now('100@boot-a') })).toBe(true);
      expect(await isRecordedProcess({ pid: 36, startId: '100@boot-a' }, { readStart: now('101@boot-a') })).toBe(false);
      expect(await isRecordedProcess({ pid: 36, startId: '100@boot-a' }, { readStart: now('100@boot-b') })).toBe(false);
      expect(await isRecordedProcess({ pid: 36, startId: '100' }, { readStart: now('100@boot-a') })).toBe(true);
      expect(await isRecordedProcess({ pid: 36, startId: '100@boot-a' }, { readStart: now('100') })).toBe(true);
      expect(await isRecordedProcess({ pid: 36, startId: 'darwin-1765326344' }, { readStart: now('darwin-1765326344') })).toBe(true);
      expect(await isRecordedProcess({ pid: 36, startId: 'darwin-1765326344' }, { readStart: now('darwin-1765326345') })).toBe(false);
      expect(await isRecordedProcess({ pid: 36, startId: 'win32-134424502300433648' }, { readStart: now('win32-134424502300433648') })).toBe(true);
      expect(await isRecordedProcess({ pid: 36, startId: 'win32-134424502300433648' }, { readStart: now('win32-134424502300433649') })).toBe(false);
    });

    it('reuses that a record holds for trustMs, and never that it is stale', async () => {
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

    it('trusts the pid when nothing can be read, and not a zombie', async () => {
      expect(await isRecordedProcess({ pid: 36, startId: '100@boot-a' }, { readStart: async () => null })).toBe(true);
      expect(await isRecordedProcess({ pid: 36, startId: '100@boot-a' }, { readStart: async () => ({ gone: true }) })).toBe(false);
    });

    it('judges a record without a start id by when the process started', async () => {
      expect(await isRecordedProcess({ pid: 36, recordedAt }, { readStart: now('x', recorded - 60_000) })).toBe(true);
      expect(await isRecordedProcess({ pid: 36, recordedAt }, { readStart: now('x', recorded + 2_000) })).toBe(true);
      expect(await isRecordedProcess({ pid: 36, recordedAt }, { readStart: now('x', recorded + 60_000) })).toBe(false);
      // Milliseconds are accepted as well as ISO text.
      expect(await isRecordedProcess({ pid: 36, recordedAt: recorded }, { readStart: now('x', recorded + 60_000) })).toBe(false);
      // A start id that is not a string (a forged file) counts as none.
      expect(await isRecordedProcess({ pid: 36, startId: 100, recordedAt }, { readStart: now('x', recorded + 60_000) })).toBe(false);
      // No usable record time or start time: the pid is trusted.
      expect(await isRecordedProcess({ pid: 36 }, { readStart: now('x', recorded + 60_000) })).toBe(true);
      expect(await isRecordedProcess({ pid: 36, recordedAt: 'never' }, { readStart: now('x', recorded + 60_000) })).toBe(true);
      expect(await isRecordedProcess({ pid: 36, recordedAt }, { readStart: now('x', null) })).toBe(true);
    });
  });

  describe.skipIf(process.platform !== 'linux' && process.platform !== 'darwin' && process.platform !== 'win32')('on this machine', () => {
    it('names this process the same way every time, and a later process differently', async () => {
      const own = await readProcessStart(process.pid);
      const idPattern = process.platform === 'linux'
        ? /^\d+(@[0-9a-f-]+)?$/
        : process.platform === 'darwin'
          ? /^darwin-\d+$/
          : /^win32-\d+$/;
      expect(own?.id).toMatch(idPattern);
      expect(await readProcessStart(process.pid)).toEqual(own);
      expect(own.startedAtMs).toBeLessThanOrEqual(Date.now() + 5_000);

      // macOS counts whole seconds.
      await new Promise((resolve) => setTimeout(resolve, process.platform === 'darwin' ? 1_100 : 30));
      const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { stdio: 'ignore', windowsHide: true });
      try {
        const later = await readProcessStart(child.pid);
        expect(later?.id).not.toBe(own.id);
        expect(later.startedAtMs).toBeGreaterThan(own.startedAtMs);
      } finally {
        child.kill();
      }
    });

    it('reads nothing for a pid that is not running', async () => {
      expect(await readProcessStart(987_654_321)).toBeNull();
      expect(await readProcessStart(0)).toBeNull();
    });
  });
});
