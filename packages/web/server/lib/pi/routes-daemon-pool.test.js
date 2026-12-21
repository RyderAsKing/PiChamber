import { describe, expect, it, vi } from 'vitest';

import { createPiDaemonPool } from './session-daemon/daemon-pool.js';
import { daemonError, detail, fakeDaemon, openEvents, row, startRoutes } from './routes.test-kit.js';

const down = daemonError('DAEMON_UNAVAILABLE');

/** The main daemon plus one sandboxed daemon that owns /work/a and its worktree. */
const start = async ({ main: mainAnswers, box: boxAnswers, ...dependencies } = {}) => {
  const main = fakeDaemon(mainAnswers, 'epoch-main');
  const box = fakeDaemon(boxAnswers, 'epoch-box');
  const pool = createPiDaemonPool({ getMainRuntime: () => main });
  // The key is a server path on purpose: it must never reach the browser.
  pool.register('/work/a', { runtime: box, directories: ['/work/a', '/work/a-wt/feature'] });
  const call = await startRoutes(null, { daemonPool: pool, ...dependencies });
  return { main, box, pool, call, stream: pool.streamFor('/work/a') };
};

describe('Pi routes over a daemon pool', () => {
  it('sends a session command to the daemon that owns its folder', async () => {
    const open = { 'sessions.open': (payload) => detail(payload.sessionId, payload.directory) };
    const { main, box, call } = await start({ main: open, box: open });
    for (const directory of ['/work/a', '/work/a/packages/ui', '/work/a-wt/feature', '/work/ab', '/work/other']) {
      expect((await call('GET', `/sessions/s1?directory=${directory}`)).status).toBe(200);
    }
    expect(box.calls.map((entry) => entry.payload.directory)).toEqual(['/work/a', '/work/a/packages/ui', '/work/a-wt/feature']);
    expect(main.calls.map((entry) => entry.payload.directory)).toEqual(['/work/ab', '/work/other']);
  });

  const directory = '/work/a';
  it.each([
    ['main', 'projects.list', ['GET', '/projects']],
    ['main', 'projects.select', ['POST', '/projects/select', { directory }]],
    ['main', 'providers.list', ['GET', '/providers']],
    ['main', 'engines.list', ['GET', '/engines']],
    ['main', 'providers.refresh', ['POST', '/providers/refresh', { directory }]],
    ['main', 'providers.login', ['POST', '/providers/openai/login', { type: 'oauth' }]],
    ['main', 'providers.logout', ['POST', '/providers/openai/logout', {}]],
    ['main', 'settings.get', ['GET', '/settings']],
    ['main', 'resources.list', ['GET', '/resources']],
    ['main', 'resources.prompts.create', ['POST', '/resources/prompts', { name: 'review', description: 'd', content: 'c', location: 'global', directory }]],
    ['box', 'sessions.create', ['POST', '/sessions', { cwd: '/work/a-wt/feature' }]],
    ['box', 'sessions.list', ['GET', `/sessions?directory=${directory}`]],
    ['box', 'sessions.rename', ['PATCH', '/sessions/s1', { title: 't', directory }]],
    ['box', 'resources.list', ['GET', `/resources?directory=${directory}`]],
    ['box', 'extensions.list', ['GET', `/extensions?directory=${directory}`]],
    ['box', 'extensions.respond', ['POST', '/extensions/respond', { requestId: 'r1', cancelled: true, directory }]],
    ['box', 'sessions.sendReceipt', ['POST', `/sessions/s1/send-receipt?directory=${directory}`, { kind: 'prompt', operationId: 'op-1' }]],
    ['box', 'sessions.bash', ['POST', '/sessions/s1/bash', { command: 'ls', directory }]],
  ])('asks the %s daemon for %s', async (owner, command, request) => {
    const daemons = await start();
    await daemons.call(...request);
    expect(daemons[owner].commands()).toEqual([command]);
    expect(daemons[owner === 'box' ? 'main' : 'box'].calls).toEqual([]);
  });

  it('tags answers from a project daemon with its stream, and main answers with none', async () => {
    const answers = {
      'sessions.open': (payload) => detail(payload.sessionId, payload.directory),
      'sessions.create': (payload) => detail('new', payload.cwd),
      'sessions.list': { sessions: [] },
      'sessions.navigate': (payload) => detail(payload.sessionId, payload.directory),
      'sessions.fork': (payload) => detail('fork', payload.directory),
    };
    const { call, stream } = await start({ main: answers, box: answers });
    expect(stream).toMatch(/^[A-Za-z0-9_-]{16}$/);
    for (const [folder, tag] of [['/work/a', stream], ['/work/other', undefined]]) {
      for (const request of [
        ['GET', `/sessions/s1?directory=${folder}`],
        ['GET', `/sessions?directory=${folder}`],
        ['POST', '/sessions', { cwd: folder }],
        ['POST', '/sessions/s1/navigate', { messageId: 'm', directory: folder }],
        ['POST', '/sessions/s1/fork', { directory: folder }],
      ]) {
        expect([request, (await call(...request)).body.stream]).toEqual([request, tag]);
      }
    }
  });

  describe('pending input', () => {
    const pending = (sessionId, folder) => ({ sessionId, directory: folder, pending: { count: 1, kind: 'input', since: 5 } });
    const mainAnswer = { sessions: [pending('m', '/work/other')], sequence: 40, streamEpoch: 'epoch-main' };
    const boxAnswer = { sessions: [pending('b', '/work/a')], sequence: 7, streamEpoch: 'epoch-box' };
    const boxPart = (stream) => ({ sessions: [{ ...pending('b', '/work/a'), stream }], streams: { [stream]: { sequence: 7, streamEpoch: 'epoch-box' } } });

    it.each([
      ['merges both, each with its own cursor', mainAnswer, boxAnswer, 200,
        (stream) => ({ ...mainAnswer, ...boxPart(stream), sessions: [...mainAnswer.sessions, ...boxPart(stream).sessions] })],
      ['keeps main\'s when the project daemon fails, marked incomplete', mainAnswer, down, 200, () => ({ ...mainAnswer, incomplete: true })],
      ['keeps the project\'s when main fails, without a main cursor', down, boxAnswer, 200, (stream) => ({ ...boxPart(stream), incomplete: true })],
      ['fails when both fail', down, down, 503, () => ({ error: { code: 'DAEMON_UNAVAILABLE' } })],
    ])('%s', async (_what, main, box, status, body) => {
      const { call, stream } = await start({ main: { 'sessions.pendingInput': main }, box: { 'sessions.pendingInput': box } });
      expect(await call('GET', '/sessions/pending-input')).toEqual({ status, body: body(stream) });
    });
  });

  describe('session lists', () => {
    const idle = { live: { lifecycle: 'idle', sequence: 50 } };
    const busy = { live: { lifecycle: 'busy', sequence: 12 }, inputState: { pending: null, sequence: 12 } };

    it('adds the project daemons\' live status to the all-sessions list', async () => {
      const { box, call, stream } = await start({
        main: { 'sessions.list': { streamEpoch: 'epoch-main', sessions: [row('m', '/work/other', idle), row('b', '/work/a'), row('cold', '/work/a')] } },
        box: { 'sessions.list': { streamEpoch: 'epoch-box', sessions: [row('b', '/work/a', busy), row('cold', '/work/a')] } },
      });
      expect((await call('GET', '/sessions')).body).toEqual({
        streamEpoch: 'epoch-main',
        sessions: [row('m', '/work/other', idle), row('b', '/work/a', { ...busy, stream, streamEpoch: 'epoch-box' }), row('cold', '/work/a')],
      });
      expect(box.calls).toEqual([{ command: 'sessions.list', payload: {} }]);
    });

    // While a project moves between daemons, the old one still runs some of its sessions.
    const owned = { streamEpoch: 'epoch-box', sessions: [row('s1', '/work/a'), row('s2', '/work/a', idle)] };
    it.each([
      ['takes live status the owner lacks from the old daemon', owned,
        { streamEpoch: 'epoch-main', sessions: [row('s1', '/work/a', busy), row('s2', '/work/a', busy), row('extra', '/work/a', busy)] },
        200, { ...owned, sessions: [row('s1', '/work/a', { ...busy, stream: 'main', streamEpoch: 'epoch-main' }), owned.sessions[1]] }],
      ['is the owner\'s own when the old daemon fails', owned, down, 200, owned],
      ['fails when the owner fails', down, { sessions: [row('s1', '/work/a')] }, 503, { error: { code: 'DAEMON_UNAVAILABLE' } }],
    ])('during a move, %s', async (_what, box, main, status, body) => {
      const { pool, call, stream } = await start({ main: { 'sessions.list': main }, box: { 'sessions.list': box } });
      pool.setDraining('/work/a', ['main']);
      expect(await call('GET', '/sessions?directory=/work/a')).toEqual({ status, body: status === 200 ? { ...body, stream } : body });
    });
  });
});

describe('merged event stream', () => {
  const title = (daemon, sequence, sessionId, folder, value = 'T') => daemon.emit('session.updated', sequence, { sessionId, directory: folder, title: value });
  const from = (daemon, index = -1) => {
    const { fromSequence, streamEpoch } = daemon.subscriptions.at(index).options;
    return { fromSequence, streamEpoch };
  };
  const moved = (sessionId, folder) => ({ protocolVersion: 1, kind: 'event', name: 'session.moved', sequence: 0, sessionId, directory: folder, payload: {} });
  const decode = (cursor) => Buffer.from(cursor, 'base64url').toString();

  /** `start` plus a third daemon that owns /work/b, and an open stream that has seen one frame from each project. */
  const open = async (dependencies) => {
    const daemons = await start(dependencies);
    const other = fakeDaemon({}, 'epoch-other');
    daemons.pool.register('/work/b', { runtime: other, directories: ['/work/b'] });
    const events = await openEvents(daemons.call.origin);
    title(daemons.box, 11, 'b', '/work/a');
    title(other, 4, 'o', '/work/b');
    await events.until((frames) => frames.length >= 2);
    const next = async (count) => (await events.until((frames) => frames.length >= count)).slice(count - 1);
    return { ...daemons, other, events, next };
  };

  it('leaves main frames as they are and tags the others with an opaque stream and cursor', async () => {
    const { main, stream, events, next } = await open();
    expect(events.frames[0]).toMatchObject({ sequence: 11, sessionId: 'b', streamEpoch: 'epoch-box', stream });
    expect(decode(events.frames[0].cursor)).not.toContain('/work');
    title(main, 3, 'm', '/work/other', 'Main');
    expect(await next(3)).toEqual([{
      protocolVersion: 1, kind: 'event', name: 'session.updated', sequence: 3, sessionId: 'm', directory: '/work/other', streamEpoch: 'epoch-main', payload: { title: 'Main' },
    }]);
  });

  it('resumes each daemon from its own position', async () => {
    const { main, box, other, call, events } = await open();
    await openEvents(call.origin, `&fromSequence=30&streamEpoch=epoch-main&cursor=${events.frames[1].cursor}`);
    expect(from(main)).toEqual({ fromSequence: 30, streamEpoch: 'epoch-main' });
    expect(from(box)).toEqual({ fromSequence: 11, streamEpoch: 'epoch-box' });
    expect(from(other)).toEqual({ fromSequence: 4, streamEpoch: 'epoch-other' });
  });

  it('refuses a malformed cursor, and any cursor from a client without stream epochs', async () => {
    const { main, call } = await start();
    expect(await openEvents(call.origin, '&cursor=not-a-cursor')).toEqual({ status: 400, body: { error: { code: 'INVALID_ARGUMENT' } } });
    expect((await call('GET', '/events?cursor=e30')).status).toBe(400);
    expect(main.subscriptions).toEqual([]);
  });

  it('a restarted project daemon resyncs only its own sessions', async () => {
    const { main, box, pool, next } = await open();
    const restarted = fakeDaemon({}, 'epoch-box-2');
    pool.register('/work/a', { runtime: restarted, directories: ['/work/a'] });
    expect(await next(3)).toEqual([moved('b', '/work/a')]);
    expect(box.open).toEqual([]);
    // Asked to resume from the old lifetime, the new process answers with a snapshot.
    await vi.waitFor(() => expect(from(restarted)).toEqual({ fromSequence: 11, streamEpoch: 'epoch-box' }));
    title(main, 4, 'm', '/work/other');
    title(restarted, 1, 'b', '/work/a');
    await next(5);
    expect((await next(4)).map((frame) => [frame.name, frame.streamEpoch])).toEqual([['session.updated', 'epoch-main'], ['session.updated', 'epoch-box-2']]);
    expect(main.subscriptions).toHaveLength(1);
  });

  it('a project daemon that stops or fails does not drop the others', async () => {
    const { main, box, other, pool, next } = await open();
    pool.unregister('/work/a');
    other.fail();
    await next(4);
    expect(await next(3)).toEqual([moved('b', '/work/a'), moved('o', '/work/b')]);
    expect(box.open).toEqual([]);
    title(main, 5, 'm', '/work/other');
    expect(await next(5)).toMatchObject([{ sessionId: 'm', streamEpoch: 'epoch-main' }]);
  });

  it('retries a failed daemon from its last position, and forgets a stopped one', async () => {
    const { box, other, pool, events } = await open({ eventStreamRetryBaseMs: 1 });
    box.fail();
    await vi.waitFor(() => expect(box.open).toHaveLength(1));
    expect(from(box)).toEqual({ fromSequence: 11, streamEpoch: 'epoch-box' });
    pool.unregister('/work/a');
    title(other, 5, 'o', '/work/b', 'Again');
    await events.until((frames) => frames.some((frame) => frame.payload.title === 'Again'));
    expect(Object.values(JSON.parse(decode(events.frames.at(-1).cursor)).d)).toEqual([['epoch-other', 5]]);
  });

  it('follows a daemon that appears later from its start', async () => {
    const { pool, next } = await open();
    const late = fakeDaemon({}, 'epoch-late');
    pool.register('/work/c', { runtime: late, directories: ['/work/c'] });
    await vi.waitFor(() => expect(late.open).toHaveLength(1));
    expect(from(late)).toEqual({ fromSequence: undefined, streamEpoch: undefined });
    late.emit('session.snapshot', 1, { sessionId: 'c', directory: '/work/c', lifecycle: 'idle', queue: {} });
    expect(await next(3)).toMatchObject([{ name: 'session.snapshot', sessionId: 'c', streamEpoch: 'epoch-late' }]);
  });

  it('announces a session whose events move to another daemon', async () => {
    const { main, box, pool, next } = await open();
    title(main, 3, 's1', '/work/a');
    title(box, 12, 's1', '/work/a');
    await next(5);
    expect((await next(3)).map((frame) => [frame.name, frame.streamEpoch])).toEqual([
      ['session.updated', 'epoch-main'], ['session.moved', undefined], ['session.updated', 'epoch-box'],
    ]);
    pool.announceMove('s2', '/work/a');
    expect(await next(6)).toEqual([moved('s2', '/work/a')]);
  });

  it('ends the connection when the main daemon fails', async () => {
    const { main, box, other } = await open();
    main.fail();
    await vi.waitFor(() => expect([...main.open, ...box.open, ...other.open]).toEqual([]));
  });
});
