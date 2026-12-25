import { describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { withCrossProcessLock } from './cross-process-lock.js';

describe('cross-process lock', () => {
  it('serializes concurrent critical sections', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pichamber-lock-'));
    const lockFile = join(root, 'write.lock');
    let releaseFirst;
    const firstMayFinish = new Promise((resolve) => { releaseFirst = resolve; });
    let firstEntered;
    const firstDidEnter = new Promise((resolve) => { firstEntered = resolve; });
    let active = 0;
    let maximumActive = 0;
    const enter = async (waitFor) => {
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      firstEntered?.();
      await waitFor;
      active -= 1;
    };

    const first = withCrossProcessLock(lockFile, () => enter(firstMayFinish));
    await firstDidEnter;
    const second = withCrossProcessLock(lockFile, () => enter(Promise.resolve()));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(maximumActive).toBe(1);
    releaseFirst();
    await Promise.all([first, second]);
    expect(maximumActive).toBe(1);
  });

  // Callers in one process take turns, so none of them can act on a stale
  // read of another's claim (and remove a lock a third took since).
  it('lets one caller in this process at a time reach the lock file', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pichamber-lock-'));
    const lockFile = join(root, 'turns.lock');
    let releaseFirst;
    const firstMayFinish = new Promise((resolve) => { releaseFirst = resolve; });
    let firstEntered;
    const firstDidEnter = new Promise((resolve) => { firstEntered = resolve; });
    const order = [];
    const first = withCrossProcessLock(lockFile, async () => {
      order.push('first in');
      firstEntered();
      await firstMayFinish;
      order.push('first out');
    });
    await firstDidEnter;
    const second = withCrossProcessLock(lockFile, async () => { order.push('second in'); }, { retryDelayMs: 1 });
    // Even with the file gone, the second caller waits its turn.
    await rm(lockFile, { force: true });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(order).toEqual(['first in']);
    releaseFirst();
    await Promise.all([first, second]);
    expect(order).toEqual(['first in', 'first out', 'second in']);
  });

  it('times out while waiting for its turn', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pichamber-lock-'));
    const lockFile = join(root, 'slow.lock');
    let releaseFirst;
    let entered;
    const firstIn = new Promise((resolve) => { entered = resolve; });
    const first = withCrossProcessLock(lockFile, () => new Promise((resolve) => { releaseFirst = resolve; entered(); }));
    await firstIn;
    await expect(withCrossProcessLock(lockFile, async () => 'never', { timeoutMs: 30 })).rejects.toMatchObject({ code: 'LOCK_TIMEOUT' });
    releaseFirst();
    await first;
    // The turn it gave up does not block the next caller.
    await expect(withCrossProcessLock(lockFile, async () => 'acquired', { timeoutMs: 500 })).resolves.toBe('acquired');
  });

  it('does not remove a replacement lock owned by another nonce', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pichamber-lock-'));
    const lockFile = join(root, 'owner.lock');
    const replacement = { pid: process.pid, nonce: 'replacement-owner' };
    await withCrossProcessLock(lockFile, async () => {
      const claim = JSON.parse(await readFile(lockFile, 'utf8'));
      expect(claim.pid).toBe(process.pid);
      expect(typeof claim.nonce).toBe('string');
      await writeFile(lockFile, JSON.stringify(replacement));
    });
    await expect(readFile(lockFile, 'utf8')).resolves.toBe(JSON.stringify(replacement));
    await rm(lockFile, { force: true });
  });

  it('reclaims a lock whose owner pid is dead', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pichamber-lock-'));
    const lockFile = join(root, 'dead.lock');
    const deadPid = 987_654_321;
    await writeFile(lockFile, JSON.stringify({ pid: deadPid, nonce: 'dead-owner' }));
    const processLike = {
      pid: process.pid,
      kill(pid, signal) {
        if (pid === deadPid && signal === 0) {
          const error = new Error('ESRCH');
          error.code = 'ESRCH';
          throw error;
        }
        return process.kill(pid, signal);
      },
    };

    await expect(withCrossProcessLock(lockFile, async () => 'acquired', { processLike })).resolves.toBe('acquired');
    await expect(readFile(lockFile, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  describe('an owner pid that may belong to another process', () => {
    const otherPid = 36;
    // This process, as the lock sees it; every pid answers.
    const processLike = { pid: 40_000, kill: () => true };
    const setup = async (claim) => {
      const root = await mkdtemp(join(tmpdir(), 'pichamber-lock-'));
      const lockFile = join(root, 'owner.lock');
      await writeFile(lockFile, JSON.stringify({ nonce: 'old-owner', ...claim }));
      return (readStart, options = {}) => withCrossProcessLock(lockFile, async () => 'acquired', {
        processLike, readStart, timeoutMs: 100, retryDelayMs: 10, ...options,
      });
    };

    it('steals a lock whose pid started after the claim was made', async () => {
      const attempt = await setup({ pid: otherPid, startTime: '100@boot-a' });
      await expect(attempt(() => ({ id: '200@boot-a', startedAtMs: null }))).resolves.toBe('acquired');
    });

    it('waits on a lock whose pid still belongs to its owner', async () => {
      const attempt = await setup({ pid: otherPid, startTime: '100@boot-a' });
      await expect(attempt(() => ({ id: '100@boot-a', startedAtMs: null }))).rejects.toMatchObject({ code: 'LOCK_TIMEOUT' });
    });

    it('judges a claim from an older build by when its pid\'s process started', async () => {
      const claimedAt = Date.parse('2026-12-08T00:29:29.148Z');
      const attempt = await setup({ pid: otherPid, claimedAt: new Date(claimedAt).toISOString() });
      await expect(attempt(() => ({ id: '100@boot-a', startedAtMs: claimedAt - 1_000 }))).rejects.toMatchObject({ code: 'LOCK_TIMEOUT' });
      await expect(attempt(() => ({ id: '100@boot-a', startedAtMs: claimedAt + 600_000 }))).resolves.toBe('acquired');
    });

    it('steals a claim with this process\'s pid that this process does not hold', async () => {
      const attempt = await setup({ pid: processLike.pid, startTime: '100@boot-a', claimedAt: new Date().toISOString() });
      await expect(attempt(() => ({ id: '100@boot-a', startedAtMs: null }))).resolves.toBe('acquired');
    });

    it('leaves a lock another process took over while the stale owner was being checked', async () => {
      const root = await mkdtemp(join(tmpdir(), 'pichamber-lock-'));
      const lockFile = join(root, 'taken-over.lock');
      const claimedAt = new Date().toISOString();
      const successor = JSON.stringify({ pid: otherPid + 1, startTime: '300@boot-b', nonce: 'successor', claimedAt });
      await writeFile(lockFile, JSON.stringify({ pid: otherPid, startTime: '100@boot-a', nonce: 'stale-owner', claimedAt }));

      let ran = false;
      await expect(withCrossProcessLock(lockFile, async () => { ran = true; }, {
        processLike,
        readStart: async (pid) => {
          if (pid === otherPid + 1) return { id: '300@boot-b', startedAtMs: null };
          if (pid === otherPid) await writeFile(lockFile, successor);
          return { id: '200@boot-b', startedAtMs: null };
        },
        timeoutMs: 100,
        retryDelayMs: 5,
      })).rejects.toMatchObject({ code: 'LOCK_TIMEOUT' });

      expect(ran).toBe(false);
      await expect(readFile(lockFile, 'utf8')).resolves.toBe(successor);
    });
  });
});
