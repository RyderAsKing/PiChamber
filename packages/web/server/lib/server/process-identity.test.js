import { describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';

import { isRecordedProcess, parseProcessStat, parsePsLine, readProcessStart } from './process-identity.js';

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

  describe.skipIf(process.platform !== 'linux' && process.platform !== 'darwin')('on this machine', () => {
    it('names this process the same way every time, and a later process differently', async () => {
      const own = await readProcessStart(process.pid);
      expect(own?.id).toMatch(process.platform === 'linux' ? /^\d+(@[0-9a-f-]+)?$/ : /^darwin-\d+$/);
      expect(await readProcessStart(process.pid)).toEqual(own);
      expect(own.startedAtMs).toBeLessThanOrEqual(Date.now() + 5_000);

      // macOS counts whole seconds.
      await new Promise((resolve) => setTimeout(resolve, process.platform === 'darwin' ? 1_100 : 30));
      const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { stdio: 'ignore' });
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
