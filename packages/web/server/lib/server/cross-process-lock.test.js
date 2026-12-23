import { describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { readSmallRegularFile, withCrossProcessLock } from './cross-process-lock.js';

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

    it('serializes concurrent stale-claim reclamation across processes when probes finish out of order', async () => {
      const root = await mkdtemp(join(tmpdir(), 'pichamber-lock-'));
      const lockFile = join(root, 'concurrent-reclaim.lock');
      const stalePid = 36;
      const procA = { pid: 40_001, kill: () => true };
      const procB = { pid: 40_002, kill: () => true };
      await writeFile(lockFile, JSON.stringify({
        pid: stalePid,
        startTime: '100@boot-a',
        nonce: 'stale-owner',
        claimedAt: new Date().toISOString(),
      }));

      let releaseBProbe;
      const bProbeGate = new Promise((resolve) => { releaseBProbe = resolve; });
      let bStartedProbing;
      const bIsProbing = new Promise((resolve) => { bStartedProbing = resolve; });
      let aEntered;
      const aDidEnter = new Promise((resolve) => { aEntered = resolve; });
      let releaseA;
      const aMayFinish = new Promise((resolve) => { releaseA = resolve; });

      const readStartFor = (caller) => async (pid) => {
        if (pid === procA.pid) return { id: '40001@boot-b', startedAtMs: null };
        if (pid === procB.pid) return { id: '40002@boot-b', startedAtMs: null };
        if (pid === stalePid) {
          if (caller === 'B') {
            bStartedProbing();
            await bProbeGate;
          }
          return { id: '200@boot-b', startedAtMs: null };
        }
        return null;
      };

      let active = 0;
      let maximumActive = 0;
      const order = [];

      const bPromise = withCrossProcessLock(lockFile, async () => {
        active += 1;
        maximumActive = Math.max(maximumActive, active);
        order.push('B in');
        active -= 1;
        order.push('B out');
        return 'B';
      }, { processLike: procB, readStart: readStartFor('B'), timeoutMs: 2_000, retryDelayMs: 5 });

      // Wait until B has read the stale lock and is mid-probe before A reclaims it.
      await bIsProbing;

      const aPromise = withCrossProcessLock(lockFile, async () => {
        active += 1;
        maximumActive = Math.max(maximumActive, active);
        order.push('A in');
        aEntered();
        await aMayFinish;
        active -= 1;
        order.push('A out');
        return 'A';
      }, { processLike: procA, readStart: readStartFor('A'), timeoutMs: 2_000, retryDelayMs: 5 });

      await aDidEnter;
      // Now let B's older stale probe finish while A holds the live replacement lock.
      releaseBProbe();
      await new Promise((resolve) => setTimeout(resolve, 40));

      expect(maximumActive).toBe(1);
      expect(order).toEqual(['A in']);
      expect(JSON.parse(await readFile(lockFile, 'utf8'))).toMatchObject({ pid: procA.pid });

      releaseA();
      await expect(Promise.all([aPromise, bPromise])).resolves.toEqual(['A', 'B']);
      expect(maximumActive).toBe(1);
      expect(order).toEqual(['A in', 'A out', 'B in', 'B out']);
      await expect(readFile(lockFile, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(readFile(`${lockFile}.reclaim`, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('serializes simultaneous stale-claim reclamation across processes', async () => {
      const root = await mkdtemp(join(tmpdir(), 'pichamber-lock-'));
      const lockFile = join(root, 'simultaneous-reclaim.lock');
      const stalePid = 36;
      const procA = { pid: 40_011, kill: () => true };
      const procB = { pid: 40_012, kill: () => true };
      await writeFile(lockFile, JSON.stringify({
        pid: stalePid,
        startTime: '100@boot-a',
        nonce: 'stale-owner',
        claimedAt: new Date().toISOString(),
      }));

      let probingCount = 0;
      let bothProbing;
      const allProbing = new Promise((resolve) => { bothProbing = resolve; });
      let releaseBoth;
      const probeGate = new Promise((resolve) => { releaseBoth = resolve; });

      const readStart = async (pid) => {
        if (pid === procA.pid) return { id: '40011@boot-b', startedAtMs: null };
        if (pid === procB.pid) return { id: '40012@boot-b', startedAtMs: null };
        if (pid === stalePid) {
          probingCount += 1;
          if (probingCount === 2) bothProbing();
          await probeGate;
          return { id: '200@boot-b', startedAtMs: null };
        }
        return null;
      };

      let active = 0;
      let maximumActive = 0;
      const run = (processLike, label) => withCrossProcessLock(lockFile, async () => {
        active += 1;
        maximumActive = Math.max(maximumActive, active);
        await new Promise((resolve) => setTimeout(resolve, 25));
        active -= 1;
        return label;
      }, { processLike, readStart, timeoutMs: 2_000, retryDelayMs: 5 });

      const first = run(procA, 'A');
      const second = run(procB, 'B');
      await allProbing;
      releaseBoth();

      await expect(Promise.all([first, second])).resolves.toEqual(['A', 'B']);
      expect(maximumActive).toBe(1);
      await expect(readFile(lockFile, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(readFile(`${lockFile}.reclaim`, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('recovers when a previous reclaimer crashed and left a stale reclaim guard', async () => {
      const root = await mkdtemp(join(tmpdir(), 'pichamber-lock-'));
      const lockFile = join(root, 'crashed-reclaim.lock');
      const deadPid = 987_654_321;
      await writeFile(lockFile, JSON.stringify({ pid: deadPid, nonce: 'dead-lock-owner' }));
      await writeFile(`${lockFile}.reclaim`, JSON.stringify({ pid: deadPid, nonce: 'dead-reclaim-owner' }));
      const past = new Date(Date.now() - 1_000);
      await utimes(`${lockFile}.reclaim`, past, past);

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

      await expect(withCrossProcessLock(lockFile, async () => 'acquired', {
        processLike,
        timeoutMs: 2_000,
        retryDelayMs: 5,
      })).resolves.toBe('acquired');
      await expect(readFile(lockFile, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(readFile(`${lockFile}.reclaim`, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('serializes concurrent reclamation of a stale malformed lock across processes', async () => {
      const root = await mkdtemp(join(tmpdir(), 'pichamber-lock-'));
      const lockFile = join(root, 'malformed-reclaim.lock');
      const procA = { pid: 40_021, kill: () => true };
      const procB = { pid: 40_022, kill: () => true };
      await writeFile(lockFile, '{');
      const past = new Date(Date.now() - 1_000);
      await utimes(lockFile, past, past);

      const readStart = async (pid) => ({ id: `${pid}@boot-b`, startedAtMs: null });
      let active = 0;
      let maximumActive = 0;
      const run = (processLike, label) => withCrossProcessLock(lockFile, async () => {
        active += 1;
        maximumActive = Math.max(maximumActive, active);
        await new Promise((resolve) => setTimeout(resolve, 25));
        active -= 1;
        return label;
      }, { processLike, readStart, timeoutMs: 2_000, retryDelayMs: 5 });

      await expect(Promise.all([run(procA, 'A'), run(procB, 'B')])).resolves.toEqual(['A', 'B']);
      expect(maximumActive).toBe(1);
      await expect(readFile(lockFile, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(readFile(`${lockFile}.reclaim`, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('does not reclaim a live lock when reading its claim fails with a transient I/O error', async () => {
      const root = await mkdtemp(join(tmpdir(), 'pichamber-lock-'));
      const lockFile = join(root, 'unreadable.lock');
      const liveClaim = JSON.stringify({
        pid: otherPid,
        startTime: '100@boot-a',
        nonce: 'live-owner',
        claimedAt: new Date(Date.now() - 10_000).toISOString(),
      });
      await writeFile(lockFile, liveClaim);
      const past = new Date(Date.now() - 1_000);
      await utimes(lockFile, past, past);

      let ran = false;
      await expect(withCrossProcessLock(lockFile, async () => {
        ran = true;
        return 'acquired';
      }, {
        processLike,
        readStart: async () => ({ id: '100@boot-a', startedAtMs: null }),
        readSmallFile: async () => {
          const error = new Error('too many open files');
          error.code = 'EMFILE';
          throw error;
        },
        timeoutMs: 60,
        retryDelayMs: 10,
      })).rejects.toMatchObject({ code: 'LOCK_TIMEOUT' });

      expect(ran).toBe(false);
      await expect(readFile(lockFile, 'utf8')).resolves.toBe(liveClaim);
      await expect(readFile(`${lockFile}.reclaim`, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('times out without running the operation when a stale probe finishes past the deadline', async () => {
      const root = await mkdtemp(join(tmpdir(), 'pichamber-lock-'));
      const lockFile = join(root, 'expired-probe.lock');
      const staleClaim = JSON.stringify({
        pid: otherPid,
        startTime: '100@boot-a',
        nonce: 'stale-owner',
        claimedAt: new Date().toISOString(),
      });
      await writeFile(lockFile, staleClaim);

      let ran = false;
      await expect(withCrossProcessLock(lockFile, async () => {
        ran = true;
        return 'acquired';
      }, {
        processLike,
        readStart: async (pid) => {
          if (pid === otherPid) {
            await new Promise((resolve) => setTimeout(resolve, 80));
            return { id: '200@boot-b', startedAtMs: null };
          }
          return { id: '40000@boot-b', startedAtMs: null };
        },
        timeoutMs: 30,
        retryDelayMs: 5,
      })).rejects.toMatchObject({ code: 'LOCK_TIMEOUT' });

      expect(ran).toBe(false);
      await expect(readFile(lockFile, 'utf8')).resolves.toBe(staleClaim);
      await expect(readFile(`${lockFile}.reclaim`, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('releases the lock and times out if the deadline expires while completing reclamation', async () => {
      const root = await mkdtemp(join(tmpdir(), 'pichamber-lock-'));
      const lockFile = join(root, 'expired-reclaim.lock');
      await writeFile(lockFile, JSON.stringify({
        pid: otherPid,
        startTime: '100@boot-a',
        nonce: 'stale-owner',
        claimedAt: new Date().toISOString(),
      }));

      let lockReads = 0;
      let ran = false;
      await expect(withCrossProcessLock(lockFile, async () => {
        ran = true;
        return 'acquired';
      }, {
        processLike,
        readStart: async (pid) => (pid === otherPid
          ? { id: '200@boot-b', startedAtMs: null }
          : { id: '40000@boot-b', startedAtMs: null }),
        readSmallFile: async (file) => {
          if (file === lockFile) {
            lockReads += 1;
            // Delay the re-read inside reclaimStaleLock so acquisition finishes after deadline.
            if (lockReads === 2) await new Promise((resolve) => setTimeout(resolve, 80));
          }
          return readSmallRegularFile(file);
        },
        timeoutMs: 35,
        retryDelayMs: 5,
      })).rejects.toMatchObject({ code: 'LOCK_TIMEOUT' });

      expect(ran).toBe(false);
      await expect(readFile(lockFile, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(readFile(`${lockFile}.reclaim`, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    });
  });
});
