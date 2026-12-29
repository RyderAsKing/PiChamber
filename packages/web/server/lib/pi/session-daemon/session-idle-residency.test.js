import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { cleanUpPi, createPi, deferred, userEntry } from './pi-test-kit.js';
import { resolveSessionLeaseFile } from './session-lease.js';

// Two of these still fit in the client's 30 s request timeout, faked too.
const IDLE = 10_000;

// Only timeouts are faked: sockets and files stay real.
beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); });
afterEach(async () => {
  vi.useRealTimers();
  await cleanUpPi();
});

/** A daemon with these sessions open, whose idle timer is `IDLE` long. */
const openSessions = async (ids, { prepare, ...options } = {}) => {
  const pi = await createPi({ prepare });
  for (const id of ids) await pi.addSession(id, { entries: [userEntry(`entry-${id}`, `hello ${id}`)] });
  const daemon = await pi.start({ idleTimeoutMs: IDLE, ...options });
  const open = (sessionId) => daemon.request('sessions.open', { sessionId, directory: pi.project });
  for (const id of ids) await open(id);
  const resident = async () => (await daemon.request('runtime.health')).residentSessions;
  return {
    pi,
    daemon,
    open,
    runtime: pi.runtimes[0],
    session: pi.runtimes[0].session,
    release: () => daemon.request('sessions.release', { directories: [pi.project] }),
    resident,
    /** Let time pass, and what it set off finish. */
    pass: async (ms) => {
      await vi.advanceTimersByTimeAsync(ms);
      return resident();
    },
    becomesEmpty: () => vi.waitFor(async () => expect(await resident()).toBe(0), { interval: 5 }),
  };
};

describe('an idle session', () => {
  it('leaves memory after the timeout, and opens again from its file', async () => {
    const ids = ['one', 'two', 'three'];
    const { pi, daemon, open, pass, becomesEmpty } = await openSessions(ids);
    expect(await pass(IDLE - 1_000)).toBe(3);
    await pass(1_000);
    await becomesEmpty();
    expect(pi.runtimes.map((runtime) => runtime.disposed)).toEqual([1, 1, 1]);
    for (const record of pi.records) expect((await stat(record.path)).isFile()).toBe(true);
    expect((await open('one')).messages).toMatchObject([{ message: { text: 'hello one' } }]);
    expect(pi.runtimes).toHaveLength(4);
    await daemon.stop();
    expect(pi.runtimes[3].disposed).toBe(1);
  });

  it('stays while it is viewed again and again', async () => {
    const { open, pass, becomesEmpty, runtime } = await openSessions(['viewed']);
    await pass(IDLE - 1_000);
    await open('viewed');
    expect(await pass(IDLE - 1_000)).toBe(1);
    await pass(1_000);
    await becomesEmpty();
    expect(runtime.disposed).toBe(1);
  });

  it('stays through a turn and its retry wait, until the turn settles', async () => {
    const turn = deferred();
    const { daemon, session, pass, becomesEmpty } = await openSessions(['active'], { prepare: (opened) => { opened.turn = () => turn.promise; } });
    await daemon.request('sessions.prompt', { sessionId: 'active', text: 'do work' });
    session.isStreaming = true;
    session.emit('agent_start');
    expect(await pass(2 * IDLE)).toBe(1);
    session.emit('auto_retry_start', { attempt: 1, delayMs: 1_000, errorMessage: 'transient failure' });
    expect(await pass(2 * IDLE)).toBe(1);
    turn.resolve();
    session.isStreaming = false;
    session.emit('agent_settled');
    await pass(IDLE);
    await becomesEmpty();
  });

  it.each([
    ['an open without an id', 'sessions.open', () => ({})],
    ['a read from a stale cursor', 'sessions.messages', (target) => ({ ...target, before: 'stale-cursor' })],
    ['a change to a missing model', 'sessions.setModel', (target) => ({ ...target, model: { providerId: 'missing', modelId: 'missing' } })],
  ])('still leaves after %s failed', async (_name, command, payloadFor) => {
    const { pi, daemon, pass, becomesEmpty } = await openSessions(['kept'], {
      prepare: (session) => { session.modelRuntime.getModel = () => undefined; },
    });
    await expect(daemon.request(command, payloadFor({ sessionId: 'kept', directory: pi.project }))).rejects.toThrow();
    await pass(IDLE);
    await becomesEmpty();
  });

  it('stays while a slow request runs, even after a fast one next to it ended', async () => {
    const entered = deferred();
    const finish = deferred();
    const { pi, daemon, open, pass, becomesEmpty } = await openSessions(['busy'], {
      prepare: (session) => {
        session.navigateTree = async () => {
          entered.resolve();
          await finish.promise;
          return { cancelled: false };
        };
      },
    });
    const navigation = daemon.request('sessions.navigate', { sessionId: 'busy', directory: pi.project, messageId: 'entry-busy' });
    await entered.promise;
    await open('busy');
    expect(await pass(2 * IDLE)).toBe(1);
    finish.resolve();
    await navigation;
    await pass(IDLE);
    await becomesEmpty();
  });

  it('starts no runtime for a session that does not exist', async () => {
    const pi = await createPi();
    const daemon = await pi.start({ idleTimeoutMs: IDLE });
    await expect(daemon.request('sessions.open', { sessionId: 'missing' })).rejects.toThrow();
    expect(pi.runtimes).toEqual([]);
  });

  describe('that is just being disposed', () => {
    const disposing = async () => {
      const started = deferred();
      const finish = deferred();
      const opened = await openSessions(['racing']);
      const { runtime } = opened;
      runtime.dispose = async () => {
        started.resolve();
        await finish.promise;
        runtime.disposed += 1;
      };
      await vi.advanceTimersByTimeAsync(IDLE);
      await started.promise;
      return { ...opened, finish };
    };

    it('is opened from its file only once the old runtime is gone', async () => {
      const { pi, open, finish, resident } = await disposing();
      const reopening = open('racing');
      await resident();
      expect(pi.runtimes).toHaveLength(1);
      finish.resolve();
      expect((await reopening).session.id).toBe('racing');
      expect(pi.runtimes.map((runtime) => runtime.disposed)).toEqual([1, 0]);
    });

    it('is not disposed a second time when the daemon stops', async () => {
      const { daemon, runtime, finish } = await disposing();
      const stopping = daemon.stop();
      await new Promise((resolve) => { setImmediate(resolve); });
      finish.resolve();
      await stopping;
      expect(runtime.disposed).toBe(1);
    });
  });
});

describe('releasing a folder', () => {
  it('lets idle sessions go now, a busy one when its turn ends, and leaves other folders', async () => {
    const { pi, daemon, release, becomesEmpty } = await openSessions(['idle', 'busy']);
    const other = await pi.folder('other');
    await pi.addSession('elsewhere', { cwd: other });
    await daemon.request('sessions.open', { sessionId: 'elsewhere', directory: other });
    const [idle, busy, elsewhere] = pi.runtimes;
    busy.session.isStreaming = true;
    busy.session.emit('agent_start');
    const { capabilities, streamEpoch } = await daemon.request('runtime.health');
    expect(capabilities).toContain('sessions.release');
    expect(await release()).toEqual({
      released: [{ sessionId: 'idle', directory: pi.project }],
      pending: [{ sessionId: 'busy', directory: pi.project }],
      streamEpoch,
    });
    expect([idle.disposed, busy.disposed]).toEqual([1, 0]);

    busy.session.isStreaming = false;
    busy.session.emit('agent_settled');
    // No idle time passes in between.
    await vi.waitFor(() => expect(busy.disposed).toBe(1), { interval: 1 });
    expect(await release()).toMatchObject({ released: [], pending: [] });
    expect(elsewhere.disposed).toBe(0);
    await expect(daemon.request('sessions.release', { directories: ['relative'] })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await daemon.request('sessions.release', { directories: [other] });
    await becomesEmpty();
  });

  it('keeps a session pending while its lease could not be released', async () => {
    const { pi, release } = await openSessions(['leased'], { profileKey: 'profile-a', daemonId: 'daemon-a', serverInstanceId: 'server-a' });
    const lease = resolveSessionLeaseFile({ agentDir: pi.agentDir, cwd: pi.project, sessionId: 'leased' }).file;
    const held = await readFile(lease, 'utf8');
    const leased = [{ sessionId: 'leased', directory: pi.project }];
    // The session is gone from this daemon, but no other daemon may take it
    // while its lease file cannot be read.
    await writeFile(lease, '{');
    expect(await release()).toMatchObject({ released: [], pending: leased });
    await writeFile(lease, held);
    expect(await release()).toMatchObject({ released: leased, pending: [] });
    await expect(stat(lease)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await release()).toMatchObject({ released: [], pending: [] });
  });
});

// Extension background work (session-liveness.js), registered the way an
// extension does it: through the global registry.
describe('a session liveness provider', () => {
  const releases = [];
  const provide = (sessionId, isActive) => {
    const asked = vi.fn(isActive);
    const release = globalThis[Symbol.for('@agegr/pi-web/session-liveness/v1')].register({ name: 'background-work', sessionId, isActive: asked });
    releases.push(release);
    return { asked, release };
  };
  afterEach(() => { for (const release of releases.splice(0)) release(); });

  it('holds an idle session while it reports work, asked once per timeout', async () => {
    let working = true;
    const { asked } = provide('working', () => working);
    const { pass, becomesEmpty } = await openSessions(['working']);
    for (const times of [1, 2, 3]) {
      expect(await pass(IDLE)).toBe(1);
      expect(asked).toHaveBeenCalledTimes(times);
    }
    // The work ends with no session event.
    working = false;
    await pass(IDLE);
    await becomesEmpty();
  });

  it('does not hold another session, and is not asked about a busy one', async () => {
    const { asked } = provide('working', () => true);
    const { pi, pass, resident } = await openSessions(['quiet', 'working']);
    const [quiet, working] = pi.runtimes;
    // Busy with no lifecycle event, so the armed timer still expires.
    working.session.isStreaming = true;
    await pass(IDLE);
    await vi.waitFor(() => expect(quiet.disposed).toBe(1), { interval: 5 });
    expect(await resident()).toBe(1);
    expect(asked).not.toHaveBeenCalled();
  });

  it('that fails holds its session, and is reported once', async () => {
    const { asked, release } = provide('failing', () => {
      throw new Error(`broke on ${join('/tmp', 'pi-clipboard-00000000-0000-4000-8000-000000000000', 'shot.png')}`);
    });
    const { daemon, pass, becomesEmpty } = await openSessions(['failing']);
    const events = await daemon.watch();
    for (let expiry = 0; expiry < 3; expiry += 1) expect(await pass(IDLE)).toBe(1);
    expect(asked).toHaveBeenCalledTimes(3);
    await events.caughtUp();
    const errors = events.all('extension.error').map((frame) => frame.payload);
    expect(errors).toMatchObject([{ sessionId: 'failing', source: 'extension.liveness', event: 'isActive', message: expect.stringMatching(/^background-work: broke on /) }]);
    expect(errors[0].message).not.toContain('pi-clipboard-');
    release();
    await pass(IDLE);
    await becomesEmpty();
  });

  it('does not hold back the release of a folder, idle or busy', async () => {
    const held = provide('held', () => true);
    const busy = provide('busy', () => true);
    const { pi, pass, release } = await openSessions(['held', 'busy']);
    const [heldRuntime, busyRuntime] = pi.runtimes;
    busyRuntime.session.isStreaming = true;
    busyRuntime.session.emit('agent_start');
    expect(await pass(IDLE)).toBe(2);
    expect(held.asked).toHaveBeenCalled();
    expect(await release()).toMatchObject({ released: [{ sessionId: 'held' }], pending: [{ sessionId: 'busy' }] });
    expect(heldRuntime.disposed).toBe(1);
    busyRuntime.session.isStreaming = false;
    busyRuntime.session.emit('agent_settled');
    await vi.waitFor(() => expect(busyRuntime.disposed).toBe(1), { interval: 1 });
    expect(busy.asked).not.toHaveBeenCalled();
  });

  it('counts sessions held by background work in busySessions only when requested', async () => {
    let working = true;
    const { asked } = provide('background', () => working);
    const { daemon, release } = await openSessions(['background']);

    // Routine health probes do not poll liveness providers.
    expect(await daemon.request('runtime.health')).not.toHaveProperty('busySessions');
    expect(asked).not.toHaveBeenCalled();

    // Swap-safety probes count idle sessions held alive by extension background work.
    expect(await daemon.request('runtime.health', { includeBusySessions: true })).toMatchObject({ busySessions: 1 });
    expect(asked).toHaveBeenCalledTimes(1);

    working = false;
    expect(await daemon.request('runtime.health', { includeBusySessions: true })).toMatchObject({ busySessions: 0 });
    expect(asked).toHaveBeenCalledTimes(2);

    // Released sessions are urgent and no longer held.
    working = true;
    await release();
    expect(await daemon.request('runtime.health', { includeBusySessions: true })).toMatchObject({ busySessions: 0 });
  });
});
