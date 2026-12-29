import { mkdtemp, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, expect, test, vi } from 'vitest';

import { afterTest } from '../http.test-kit.js';
import { withCrossProcessLock } from './cross-process-lock.js';

let folder;
let lockFile;
beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'pichamber-lock-'));
  lockFile = join(folder, 'nested', 'write.lock');
  afterTest(() => rm(folder, { recursive: true, force: true }));
});

/** Takes the lock and keeps it until `release` is called. */
const hold = async () => {
  let release;
  let done;
  await new Promise((entered) => {
    done = withCrossProcessLock(lockFile, () => new Promise((resolve) => {
      release = resolve;
      entered();
    }));
  });
  return { release: () => { release(); return done; } };
};

const claimed = async () => JSON.parse(await readFile(lockFile, 'utf8'));

// Callers in one process take turns, so none can act on a stale read of
// another's claim and remove a lock a third took since.
test('callers in one process take turns, even when the lock file is gone', async () => {
  const first = await hold();
  let entered = false;
  const second = withCrossProcessLock(lockFile, async () => { entered = true; }, { retryDelayMs: 1 });
  await rm(lockFile);
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(entered).toBe(false);
  await first.release();
  await second;
  expect(entered).toBe(true);
  await expect(claimed()).rejects.toMatchObject({ code: 'ENOENT' });
});

test('a caller that gives up waiting does not block the next one', async () => {
  const first = await hold();
  await expect(withCrossProcessLock(lockFile, async () => 'never', { timeoutMs: 30 })).rejects.toMatchObject({ code: 'LOCK_TIMEOUT' });
  await first.release();
  await expect(withCrossProcessLock(lockFile, async () => 'acquired', { timeoutMs: 500 })).resolves.toBe('acquired');
});

test('an operation that throws releases the lock', async () => {
  await expect(withCrossProcessLock(lockFile, async () => { throw new Error('boom'); })).rejects.toThrow('boom');
  await expect(claimed()).rejects.toMatchObject({ code: 'ENOENT' });
});

test('leaves a lock another owner took meanwhile', async () => {
  const replacement = { pid: process.pid, nonce: 'replacement-owner' };
  await withCrossProcessLock(lockFile, async () => {
    expect(await claimed()).toMatchObject({ pid: process.pid, nonce: expect.any(String) });
    await writeFile(lockFile, JSON.stringify(replacement));
  });
  expect(await claimed()).toEqual(replacement);
});

const OWN_PID = 40_000;
const CLAIMED_AT = '2026-12-08T00:29:29.148Z';
const startedAt = (offset) => ({ id: '100@boot-a', startedAtMs: Date.parse(CLAIMED_AT) + offset });
const dead = Object.assign(new Error('ESRCH'), { code: 'ESRCH' });

test.each([
  ['its pid is dead', { pid: 36 }, null, 'taken', dead],
  ['its pid started after the claim (a restarted container)', { pid: 36, startTime: '100@boot-a' }, { id: '200@boot-a' }, 'taken'],
  ['its pid still belongs to the owner', { pid: 36, startTime: '100@boot-a' }, { id: '100@boot-a' }, 'kept'],
  ['an older build wrote it and its process runs on', { pid: 36, claimedAt: CLAIMED_AT }, startedAt(-1_000), 'kept'],
  ['an older build wrote it before its pid was reused', { pid: 36, claimedAt: CLAIMED_AT }, startedAt(600_000), 'taken'],
  ['it has this process\'s pid but is not its own', { pid: OWN_PID, startTime: '100@boot-a' }, { id: '100@boot-a' }, 'taken'],
])('a lock left on disk when %s', async (_name, claim, start, outcome, killError) => {
  lockFile = join(folder, 'owner.lock');
  await writeFile(lockFile, JSON.stringify({ nonce: 'old-owner', ...claim }));
  const kill = vi.fn(() => { if (killError) throw killError; });
  const attempt = withCrossProcessLock(lockFile, async () => 'taken', {
    processLike: { pid: OWN_PID, kill }, readStart: async () => start, timeoutMs: 100, retryDelayMs: 10,
  });
  await expect(attempt.catch((error) => (error.code === 'LOCK_TIMEOUT' ? 'kept' : error))).resolves.toBe(outcome);
});

test('waits on a lock still being written, and takes a broken one or a link once it is old', async () => {
  lockFile = join(folder, 'broken.lock');
  const attempt = (timeoutMs) => withCrossProcessLock(lockFile, async () => 'taken', { timeoutMs, retryDelayMs: 5 });
  await writeFile(lockFile, '{"pid":');
  await expect(attempt(20)).rejects.toMatchObject({ code: 'LOCK_TIMEOUT' });
  await utimes(lockFile, 0, 0);
  await expect(attempt(500)).resolves.toBe('taken');

  // A link is never followed, so what it points to is not read as a claim.
  const target = join(folder, 'target.json');
  await writeFile(target, JSON.stringify({ pid: process.pid, nonce: 'x' }));
  await utimes(target, 0, 0);
  await symlink(target, lockFile);
  await expect(attempt(500)).resolves.toBe('taken');
  await expect(readFile(target, 'utf8')).resolves.toContain('"nonce":"x"');
});

test('leaves a lock another process took over while the stale owner was being checked', async () => {
  lockFile = join(folder, 'taken-over.lock');
  const successor = JSON.stringify({ pid: 37, startTime: '300@boot-b', nonce: 'successor', claimedAt: CLAIMED_AT });
  await writeFile(lockFile, JSON.stringify({ pid: 36, startTime: '100@boot-a', nonce: 'stale-owner', claimedAt: CLAIMED_AT }));

  let ran = false;
  await expect(withCrossProcessLock(lockFile, async () => { ran = true; }, {
    processLike: { pid: OWN_PID, kill: () => true },
    readStart: async (pid) => {
      if (pid === 37) return { id: '300@boot-b', startedAtMs: null };
      if (pid === 36) await writeFile(lockFile, successor);
      return { id: '200@boot-b', startedAtMs: null };
    },
    timeoutMs: 100,
    retryDelayMs: 5,
  })).rejects.toMatchObject({ code: 'LOCK_TIMEOUT' });

  expect(ran).toBe(false);
  await expect(readFile(lockFile, 'utf8')).resolves.toBe(successor);
});
