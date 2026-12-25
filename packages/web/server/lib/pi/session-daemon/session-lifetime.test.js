import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { cleanUpPi, createPi } from './pi-test-kit.js';
import { resolveSessionLeaseFile } from './session-lease.js';

// Pi writes a session's file with its first answer, so a session that never
// got one lives only in its runtime.
const IDLE = 10_000;
const OWNER = { profileKey: 'profile-a', daemonId: 'daemon-a', serverInstanceId: 'server-a', serverPid: process.pid };

// Only timeouts are faked: sockets and files stay real.
beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); });
afterEach(async () => {
  vi.useRealTimers();
  await cleanUpPi();
});

const exists = (path) => stat(path).then(() => true, () => false);

const start = async (prepare) => {
  const pi = await createPi({ prepare });
  const daemon = await pi.start({ ...OWNER, idleTimeoutMs: IDLE });
  const open = (sessionId) => daemon.request('sessions.open', { sessionId, directory: pi.project });
  return {
    pi,
    daemon,
    open,
    events: await daemon.watch(),
    /** Create a session and look at it, as a client does. */
    create: async () => (await open(await daemon.create({ cwd: pi.project }))).session.id,
    /** The session's file: Pi replaces the one its runtime starts with. */
    record: () => pi.records.at(-1),
    leaseOf: (sessionId) => resolveSessionLeaseFile({ agentDir: pi.agentDir, cwd: pi.project, sessionId }).file,
    remove: (sessionId) => daemon.request('sessions.delete', { sessionId, directory: pi.project }),
    listed: async () => (await daemon.request('sessions.list', { directory: pi.project })).sessions.map((row) => row.session.id),
    /** Let the idle timeout pass, and wait until the daemon has nothing left to dispose. */
    goIdle: async () => {
      await vi.advanceTimersByTimeAsync(IDLE);
      await vi.waitFor(async () => expect((await daemon.request('runtime.health')).residentSessions).toBe(0), { interval: 5 });
    },
  };
};

describe('a session without an answer yet', () => {
  it('stays open and can be prompted again after its first prompt was rejected', async () => {
    const { pi, daemon, create, record, leaseOf, open, listed } = await start((session) => {
      session.preflight = () => { throw Object.assign(new Error('rejected'), { code: 'INVALID_MODEL' }); };
    });
    const sessionId = await create();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await expect(daemon.request('sessions.prompt', { sessionId, text: 'hello' })).rejects.toMatchObject({ code: 'INVALID_MODEL' });
      expect((await open(sessionId)).session.id).toBe(sessionId);
    }
    expect(pi.session.sent).toHaveLength(2);
    expect(pi.runtimes.map((runtime) => runtime.disposed)).toEqual([0]);
    expect([await exists(leaseOf(sessionId)), await exists(record().path)]).toEqual([true, false]);
    expect(await listed()).toEqual([sessionId]);
  });

  // `session.deleted` makes every client drop the session, so it needs proof
  // that no file exists and that no other daemon has taken the session.
  it.each([
    ['is deleted when it leaves memory', async () => {}, { deleted: true, leased: false }],
    ['is kept when its file exists', ({ pi, record }) => pi.save(record()), { deleted: false, leased: false, opens: true }],
    ['is not called deleted when Pi cannot name its file', ({ pi }) => {
      pi.session.sessionManager.getSessionFile = () => { throw new Error('unknown'); };
    }, { deleted: false, leased: false }],
    ['is not called deleted when its file cannot be checked', async ({ pi, record }) => {
      await writeFile(join(pi.root, 'blocker'), '');
      record().path = join(pi.root, 'blocker', 'session.jsonl');
    }, { deleted: false, leased: false }],
    ['is not called deleted when another daemon took its lease', async ({ lease }) => {
      const held = JSON.parse(await readFile(lease, 'utf8'));
      await writeFile(lease, JSON.stringify({ ...held, profileKey: 'other', daemonId: 'other' }));
    }, { deleted: false, leased: true }],
  ])('%s', async (_name, arrange, { deleted, leased, opens = false }) => {
    const { pi, create, record, events, leaseOf, open, listed, goIdle } = await start();
    const sessionId = await create();
    const lease = leaseOf(sessionId);
    await arrange({ pi, record, lease });
    await goIdle();
    await vi.waitFor(async () => expect(await exists(lease)).toBe(leased), { interval: 5 });
    if (deleted) await events.next('session.deleted');
    await events.caughtUp();
    expect(events.all('session.deleted').map((frame) => frame.payload)).toMatchObject(deleted ? [{ sessionId, directory: pi.project }] : []);
    expect(events.all('session.error')).toEqual([]);
    expect(await listed()).toEqual(opens ? [sessionId] : []);
    if (opens) expect((await open(sessionId)).session.id).toBe(sessionId);
    else await expect(open(sessionId)).rejects.toMatchObject({ code: 'INVALID_SESSION' });
  });

  it.each([
    ['is deleted', async () => {}, true],
    ['leaves memory but keeps its file', ({ pi, record }) => pi.save(record()), false],
  ])('%s when nobody opens it after creating it', async (_name, arrange, deleted) => {
    const { pi, daemon, record, events, leaseOf, listed, goIdle } = await start();
    const sessionId = await daemon.create({ cwd: pi.project });
    await arrange({ pi, record });
    await goIdle();
    await vi.waitFor(async () => expect(await exists(leaseOf(sessionId))).toBe(false), { interval: 5 });
    expect(await listed()).toEqual(deleted ? [] : [sessionId]);
    // The stream that watched the create stays open for the next session.
    if (deleted) await events.next('session.deleted', (payload) => payload.sessionId === sessionId);
    await events.caughtUp();
    expect(events.all('session.deleted')).toHaveLength(deleted ? 1 : 0);
  });

  it('gives up the lease of the session it was forked from, which other daemons can open again', async () => {
    const { pi, daemon, create, record, leaseOf } = await start();
    const sessionId = await create();
    await pi.save(record());
    const { session: { id: forked } } = await daemon.request('sessions.fork', { sessionId, messageId: 'fake-entry', directory: pi.project });
    await vi.waitFor(async () => expect(await exists(leaseOf(sessionId))).toBe(false), { interval: 5 });
    expect(await exists(leaseOf(forked))).toBe(true);
    const other = await pi.start({ ...OWNER, name: 'other', profileKey: 'profile-b', daemonId: 'daemon-b' });
    const { session } = await other.request('sessions.open', { sessionId, directory: pi.project });
    expect(session.id).toBe(sessionId);
  });

  it('is gone after a restart', async () => {
    const { pi, daemon, create } = await start();
    const sessionId = await create();
    await daemon.stop();
    const restarted = await pi.start(OWNER);
    expect((await restarted.request('sessions.list', { directory: pi.project })).sessions).toEqual([]);
    await expect(restarted.request('sessions.open', { sessionId, directory: pi.project })).rejects.toMatchObject({ code: 'INVALID_SESSION' });
    expect(pi.runtimes).toHaveLength(1);
  });
});

describe('a runtime that cannot be disposed', () => {
  const failing = (runtime) => {
    const dispose = { attempts: 0, fails: true };
    runtime.dispose = async () => {
      dispose.attempts += 1;
      if (dispose.fails) throw new Error('dispose rejected');
      runtime.disposed += 1;
    };
    return dispose;
  };

  it('keeps its idle session and lease, and leaves at the next timeout', async () => {
    const { pi, create, events, leaseOf, open, goIdle } = await start();
    const sessionId = await create();
    const dispose = failing(pi.runtimes[0]);
    await vi.advanceTimersByTimeAsync(IDLE);
    await expect(events.next('session.error')).resolves.toMatchObject({ payload: { sessionId, code: 'RUNTIME_DISPOSAL_FAILED' } });
    expect(await exists(leaseOf(sessionId))).toBe(true);
    await open(sessionId);
    expect([pi.runtimes.length, events.all('session.deleted')]).toEqual([1, []]);
    dispose.fails = false;
    await goIdle();
    await events.next('session.deleted');
    expect(await exists(leaseOf(sessionId))).toBe(false);
  });

  describe('after its session could not be created', () => {
    /** The create fails after the lease was taken, and so does the clean-up. */
    const failCreate = async (payload, code, prepare) => {
      let dispose;
      const started = await start((session, runtime) => {
        prepare(session);
        dispose = failing(runtime);
      });
      const { pi, daemon, record, leaseOf, open } = started;
      // The reason the create failed is reported, not the failed clean-up.
      await expect(daemon.create({ cwd: pi.project, ...payload })).rejects.toMatchObject({ code });
      const { id } = record();
      const state = async () => ({ attempts: dispose.attempts, disposed: pi.runtimes[0].disposed, leased: await exists(leaseOf(id)) });
      expect(await state()).toEqual({ attempts: 1, disposed: 0, leased: true });
      await expect(open(id)).rejects.toMatchObject({ code: 'INVALID_SESSION' });
      return { ...started, id, dispose, state };
    };

    it('is disposed again when the session is deleted, which touches no file before that worked', async () => {
      const { pi, daemon, record, remove, id, dispose, state } = await failCreate(
        { model: { providerId: 'test', modelId: 'missing' } },
        'INVALID_MODEL',
        (session) => { session.modelRuntime.getModel = () => undefined; },
      );
      await pi.save(record());
      await expect(remove(id)).rejects.toMatchObject({ code: 'RUNTIME_DISPOSAL_FAILED' });
      expect(await state()).toEqual({ attempts: 2, disposed: 0, leased: true });
      expect(await exists(record().path)).toBe(true);
      dispose.fails = false;
      await remove(id);
      await daemon.stop();
      expect(await state()).toEqual({ attempts: 3, disposed: 1, leased: false });
      expect(await exists(record().path)).toBe(false);
    });

    it('is disposed again each time the daemon stops, until it works', async () => {
      const { daemon: { daemon }, dispose, state } = await failCreate({ thinking: 'high' }, 'THINKING_SETUP_FAILED', (session) => {
        session.setThinkingLevel = () => { throw Object.assign(new Error('rejected'), { code: 'THINKING_SETUP_FAILED' }); };
      });
      await daemon.stop();
      expect(await state()).toEqual({ attempts: 2, disposed: 0, leased: true });
      dispose.fails = false;
      await daemon.start();
      await daemon.stop();
      expect(await state()).toEqual({ attempts: 3, disposed: 1, leased: false });
    });
  });
});
