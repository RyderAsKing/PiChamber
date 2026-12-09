import { describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';

import { isRecordedProcess, parseProcessStat, readProcessStart } from './process-identity.js';

describe('process identity', () => {
  it('reads state and start ticks past a command name holding spaces and parentheses', () => {
    const rest = ['S', ...Array.from({ length: 18 }, (_, index) => String(index + 4)), '777', '0'].join(' ');
    expect(parseProcessStat(`36 (pi (a) b) ${rest}`)).toEqual({ state: 'S', ticks: '777' });
    expect(parseProcessStat('36 (pi) S 1 2')).toBeNull();
    expect(parseProcessStat('garbage')).toBeNull();
    expect(parseProcessStat(null)).toBeNull();
  });

  describe('isRecordedProcess', () => {
    const recordedAt = '2026-12-08T00:29:29.148Z';
    const recorded = Date.parse(recordedAt);
    const now = (id, startedAtMs = null) => () => ({ id, startedAtMs });

    it('matches start ids by ticks, and by boot id where both have one', () => {
      expect(isRecordedProcess({ pid: 36, startId: 'boot-a:100' }, { readStart: now('boot-a:100') })).toBe(true);
      expect(isRecordedProcess({ pid: 36, startId: 'boot-a:100' }, { readStart: now('boot-a:101') })).toBe(false);
      expect(isRecordedProcess({ pid: 36, startId: 'boot-a:100' }, { readStart: now('boot-b:100') })).toBe(false);
      expect(isRecordedProcess({ pid: 36, startId: '100' }, { readStart: now('boot-a:100') })).toBe(true);
      expect(isRecordedProcess({ pid: 36, startId: 'boot-a:100' }, { readStart: now('100') })).toBe(true);
    });

    it('trusts the pid when nothing can be read, and not a zombie', () => {
      expect(isRecordedProcess({ pid: 36, startId: 'boot-a:100' }, { readStart: () => null })).toBe(true);
      expect(isRecordedProcess({ pid: 36, startId: 'boot-a:100' }, { readStart: () => ({ gone: true }) })).toBe(false);
    });

    it('judges a record without a start id by when the process started', () => {
      expect(isRecordedProcess({ pid: 36, recordedAt }, { readStart: now('x', recorded - 60_000) })).toBe(true);
      expect(isRecordedProcess({ pid: 36, recordedAt }, { readStart: now('x', recorded + 2_000) })).toBe(true);
      expect(isRecordedProcess({ pid: 36, recordedAt }, { readStart: now('x', recorded + 60_000) })).toBe(false);
      // A start id that is not a string (a forged file) counts as none.
      expect(isRecordedProcess({ pid: 36, startId: 100, recordedAt }, { readStart: now('x', recorded + 60_000) })).toBe(false);
      // No usable record time or start time: the pid is trusted.
      expect(isRecordedProcess({ pid: 36, recordedAt: 'never' }, { readStart: now('x', recorded + 60_000) })).toBe(true);
      expect(isRecordedProcess({ pid: 36, recordedAt }, { readStart: now('x', null) })).toBe(true);
    });
  });

  describe.skipIf(process.platform !== 'linux')('on Linux', () => {
    it('names this process the same way every time, and a later process differently', async () => {
      const own = readProcessStart(process.pid);
      expect(own?.id).toMatch(/^([0-9a-f-]+:)?\d+$/);
      expect(readProcessStart(process.pid)).toEqual(own);
      expect(own.startedAtMs).toBeLessThanOrEqual(Date.now() + 5_000);

      await new Promise((resolve) => setTimeout(resolve, 30));
      const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { stdio: 'ignore' });
      try {
        const later = readProcessStart(child.pid);
        expect(later?.id).not.toBe(own.id);
        expect(later.startedAtMs).toBeGreaterThan(own.startedAtMs);
      } finally {
        child.kill();
      }
    });

    it('reads nothing for a pid that is not running', () => {
      expect(readProcessStart(987_654_321)).toBeNull();
      expect(readProcessStart(0)).toBeNull();
    });
  });
});
