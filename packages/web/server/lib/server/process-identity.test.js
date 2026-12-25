import { spawn } from 'node:child_process';
import { describe, expect, test } from 'vitest';

import { createDarwinStartReader, isRecordedProcess, parseProcessStat, readProcessStart } from './process-identity.js';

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
});

describe.skipIf(process.platform !== 'linux' && process.platform !== 'darwin')('on this machine', () => {
  test('a process keeps its name and a later one gets another', async () => {
    const own = await readProcessStart(process.pid);
    expect(await readProcessStart(process.pid)).toEqual(own);

    // macOS counts whole seconds.
    if (process.platform === 'darwin') await new Promise((resolve) => setTimeout(resolve, 1_100));
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { stdio: 'ignore' });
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
