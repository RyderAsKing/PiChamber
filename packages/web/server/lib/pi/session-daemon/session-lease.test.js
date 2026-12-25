import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { acquireSessionLease, releaseSessionLease, resolveSessionLeaseFile, scopedLeaseDir } from './session-lease.js';

const roots = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

let daemons = 0;
/** A daemon that wants leases. Ids are unique, since this process remembers the ones it ran. */
const daemon = (fields = {}) => {
  daemons += 1;
  return { profileKey: 'web', serverInstanceId: 'server', daemonId: `daemon-${daemons}`, daemonPid: process.pid, ...fields };
};

/** One session's lease: who gets it, and the file that says so. */
const setup = async () => {
  const root = await mkdtemp(join(tmpdir(), 'pc-lease-'));
  roots.push(root);
  const session = { agentDir: join(root, 'agent'), cwd: join(root, 'project'), sessionId: 'session-1' };
  const fileFor = (scope) => resolveSessionLeaseFile({ ...session, scope }).file;
  return {
    root,
    session,
    fileFor,
    acquire: (owner, options = {}) => acquireSessionLease({ ...session, owner, ...options }),
    release: async (owner, options = {}) => (await releaseSessionLease({ ...session, owner, ...options })).released,
    /** A file someone else left where the lease goes. */
    plant: async (content, scope) => {
      await mkdir(dirname(fileFor(scope)), { recursive: true });
      await writeFile(fileFor(scope), typeof content === 'string' ? content : JSON.stringify(content));
    },
    holder: async (scope) => JSON.parse(await readFile(fileFor(scope), 'utf8')).daemonId,
  };
};

describe('a session lease', () => {
  it('has one owner at a time, named to the others, and only the owner lets go', async () => {
    const { acquire, release, holder } = await setup();
    const [first, second] = [daemon(), daemon()];
    expect(await acquire(first)).toMatchObject({ acquired: true });
    expect(await acquire(second)).toMatchObject({ acquired: false, owner: { daemonId: first.daemonId } });
    expect(await acquire(second, { sessionId: 'session-2' })).toMatchObject({ acquired: true });
    expect(await release(second)).toBe(false);
    expect(await holder()).toBe(first.daemonId);
    // The daemon owns it, not the server that started the daemon.
    expect(await release({ ...first, serverInstanceId: 'restarted' })).toBe(true);
    expect(await acquire(second)).toMatchObject({ acquired: true });
    await expect(acquire(undefined)).rejects.toMatchObject({ code: 'INVALID_OWNER' });
    await expect(acquire(first, { sessionId: '' })).rejects.toMatchObject({ code: 'INVALID_SESSION_ID' });
  });

  it('of a daemon that died is taken over', async () => {
    const { acquire } = await setup();
    await acquire(daemon({ daemonPid: 987_654_321 }), { processLike: { pid: process.pid, kill: () => true } });
    expect(await acquire(daemon())).toMatchObject({ acquired: true });
  });

  // A container numbers pids from 1 on every start, so the daemon after a
  // restart often has the old daemon's pid, or its pid belongs to another
  // process (#318).
  describe('whose pid still answers', () => {
    const processLike = { pid: 40_000, kill: () => true };
    const TAKEN_AT = Date.parse('2026-12-08T00:29:29.148Z');
    const startedAs = (id, startedAtMs = null) => ({ processLike, readStart: () => ({ id, startedAtMs }) });

    it.each([
      ['a process started later', startedAs('200@boot-a'), true],
      ['the same tick after a reboot', startedAs('100@boot-b'), true],
      ['a zombie', { processLike, readStart: () => ({ gone: true }) }, true],
      ['the same process', startedAs('100@boot-a'), false],
      ['the same tick with an unreadable boot id', startedAs('100'), false],
      ['a process nothing is known about', { processLike, readStart: () => null }, false],
    ])('and now names %s', async (_name, now, acquired) => {
      for (const scope of [undefined, 'proj-a']) {
        const { acquire } = await setup();
        const { lease } = await acquire(daemon({ daemonPid: 36 }), { scope, ...startedAs('100@boot-a') });
        expect(lease.daemonStartTime).toBe('100@boot-a');
        expect(await acquire(daemon(), now)).toMatchObject({ acquired });
      }
    });

    it.each([
      ['before the lease was taken', TAKEN_AT - 60_000, false],
      ['at an unknown time', null, false],
      ['after it was taken', TAKEN_AT + 600_000, true],
    ])('from an older build, without a start time, and its process started %s', async (_name, startedAtMs, acquired) => {
      const { session, plant, acquire } = await setup();
      await plant({ ...daemon({ daemonPid: 36 }), sessionId: session.sessionId, acquiredAt: new Date(TAKEN_AT).toISOString() });
      expect(await acquire(daemon(), startedAs('100@boot-a', startedAtMs))).toMatchObject({ acquired });
    });

    it('is taken over when it names this process but no daemon here took it', async () => {
      const { session, plant, acquire } = await setup();
      const here = { processLike: { ...processLike, pid: 36 }, readStart: () => ({ id: '100@boot-a' }) };
      const [left, mine, other] = [daemon({ daemonPid: 36 }), daemon({ daemonPid: 36 }), daemon({ daemonPid: 36 })];
      await plant({ ...left, daemonStartTime: '100@boot-a', sessionId: session.sessionId, acquiredAt: new Date().toISOString() });
      expect(await acquire(mine, here)).toMatchObject({ acquired: true });
      expect(await acquire(other, here)).toMatchObject({ acquired: false, owner: { daemonId: mine.daemonId } });
    });
  });
});

// Sandbox daemons can write the lease folder, so nothing in it is trusted.
describe.skipIf(process.platform === 'win32')('a lease folder untrusted code can write', () => {
  it('never makes the daemon write through a symlink, or wait on a FIFO', async () => {
    const { root, session, acquire, plant, fileFor } = await setup();
    const victim = join(root, 'victim.json');
    const content = JSON.stringify({ ...daemon(), sessionId: session.sessionId });
    await writeFile(victim, content);
    await plant('');
    const plants = [
      () => symlink(victim, fileFor()),
      () => execFileSync('mkfifo', [fileFor()]),
    ];
    for (const planted of plants) {
      await rm(fileFor());
      await planted();
      await expect(acquire(daemon(), { timeoutMs: 500 })).rejects.toMatchObject({ code: 'LEASE_UNREADABLE' });
    }
    await rm(fileFor());
    await symlink(victim, `${fileFor()}.${process.pid}.tmp`);
    expect(await acquire(daemon())).toMatchObject({ acquired: true });
    expect(await readFile(victim, 'utf8')).toBe(content);
  });
});

// A sandbox daemon keeps its leases in its own folder, its scope.
describe('a sandbox daemon\'s lease', () => {
  it('keeps every other daemon out until it lets go, without a file outside its folder', async () => {
    const { session, acquire, release, holder, fileFor } = await setup();
    const sandboxed = daemon();
    await acquire(sandboxed, { scope: 'proj-a' });
    expect(dirname(fileFor('proj-a'))).toBe(scopedLeaseDir(session.agentDir, 'proj-a'));
    await expect(holder()).rejects.toMatchObject({ code: 'ENOENT' });
    const held = { acquired: false, owner: { daemonId: sandboxed.daemonId } };
    expect(await acquire(daemon())).toMatchObject(held);
    expect(await acquire(daemon(), { scope: 'proj-a' })).toMatchObject(held);
    expect(await acquire(daemon(), { sessionId: 'session-2' })).toMatchObject({ acquired: true });
    expect(await release(sandboxed, { scope: 'proj-a' })).toBe(true);
    expect(await acquire(daemon())).toMatchObject({ acquired: true });
    expect(() => fileFor('../sessions')).toThrow();
  });

  it.each([
    ['is for another session', { sessionId: 'session-9' }],
    // Pid 1 answers forever, but no sandbox daemon runs as another user.
    ['names a process this user cannot signal', { daemonPid: 1 }],
    ['is not one', { daemonId: '' }],
    ['holds nothing', null],
  ])('does not count when it %s', async (_name, forged) => {
    const { session, plant, acquire } = await setup();
    await plant(forged && { ...daemon(), sessionId: session.sessionId, acquiredAt: new Date().toISOString(), ...forged }, 'proj-a');
    const processLike = {
      pid: process.pid,
      kill: (pid) => {
        if (pid === 1) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
        return true;
      },
    };
    expect(await acquire(daemon(), { processLike })).toMatchObject({ acquired: true });
  });
});
