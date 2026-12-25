import { afterEach, describe, expect, it, vi } from 'vitest';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { subscribeSessionDaemon } from './ipc-client.js';
import { cleanUpPi, createPi, credential } from './pi-test-kit.js';
import { ENGINE_UNSUPPORTED_OPERATION } from './session-engines.js';
import { createSessionDaemon } from './session-daemon.js';

const ATTACHMENT = '/tmp/pi-clipboard-7f7ec702-256a-4783-855c-df34e3ecedab.pdf';

afterEach(cleanUpPi);

/** An engine that keeps its own sessions. Pass its `factory` to the daemon. */
const createEngine = (id = 'fake', extra = {}) => {
  const engine = {
    id,
    sessions: new Map(),
    prompts: [],
    disposed: false,
    ownsSession: (sessionId) => engine.sessions.has(sessionId),
    ownsProvider: (providerId) => providerId === `${id}-provider`,
    listSessions: async () => [...engine.sessions.values()].map((session) => ({ session, updatedAt: session.updatedAt })),
    listProviders: async () => ({ providers: [] }),
    snapshot: (sessionId) => ({ directory: engine.sessions.get(sessionId).directory, engineNote: 'from-snapshot' }),
    dispose: async () => { engine.disposed = true; },
    ...extra,
  };
  const detail = (session) => ({ session, messages: [], lastSequence: 0, isStreaming: false, lifecycle: 'idle' });
  engine.handlers = {
    'sessions.create': async ({ cwd }) => {
      const session = { id: `${id}-session-${engine.sessions.size + 1}`, directory: cwd, title: 'engine session', createdAt: 1, updatedAt: 2 };
      engine.sessions.set(session.id, session);
      return detail(session);
    },
    'sessions.open': async ({ sessionId }) => detail(engine.sessions.get(sessionId)),
    'sessions.prompt': async (payload) => {
      engine.prompts.push(payload);
      return { messageId: `engine-msg-${engine.prompts.length}` };
    },
  };
  engine.factory = (host) => {
    engine.host = host;
    return engine;
  };
  return engine;
};

/** A daemon with one Pi session on disk and, for each engine, one session. */
const start = async (...engines) => {
  const pi = await createPi();
  await pi.addSession('pi-session');
  const daemon = await pi.start({ engines: engines.map((engine) => engine.factory) });
  const create = (payload) => daemon.request('sessions.create', { cwd: pi.project, ...payload });
  for (const engine of engines) if (engine.handlers['sessions.create']) await create({ engine: engine.id });
  const { streamEpoch } = await daemon.request('runtime.health');
  return {
    pi,
    daemon,
    create,
    streamEpoch,
    send: (command, payload) => daemon.request(command, { sessionId: 'fake-session-1', streamEpoch, ...payload }),
    publish: (event, payload, sessionId = 'fake-session-1', directory = pi.project) => engines[0].host.publish(event, payload, sessionId, directory),
  };
};

describe('engine sessions', () => {
  it('rejects an engine list that is not one', () => {
    expect(() => createSessionDaemon({ endpoint: '/tmp/x.sock', credential, cwd: '/tmp', engines: 'nope' }))
      .toThrow(expect.objectContaining({ code: 'INVALID_ENGINES' }));
  });

  it('creates on the named engine, on the one that owns the model\'s provider, or on Pi', async () => {
    const readOnly = createEngine('read-only');
    delete readOnly.handlers['sessions.create'];
    const { create } = await start(createEngine(), readOnly);
    expect((await create({ engine: 'fake' })).session).toMatchObject({ engine: 'fake', id: 'fake-session-2' });
    expect((await create({ model: { providerId: 'fake-provider', modelId: 'm' } })).session).toMatchObject({ engine: 'fake', id: 'fake-session-3' });
    expect((await create({ engine: 'pi' })).session).not.toHaveProperty('engine');
    // An engine that cannot create leaves its provider's models to Pi, but
    // asking for it by name is an error.
    expect((await create({ model: { providerId: 'read-only-provider', modelId: 'm' } })).session).not.toHaveProperty('engine');
    await expect(create({ engine: 'read-only' })).rejects.toMatchObject({ code: ENGINE_UNSUPPORTED_OPERATION });
    for (const engine of ['nope', 42]) await expect(create({ engine })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('lists after Pi\'s sessions, and a failing engine is named without losing the rest', async () => {
    const failing = createEngine('failing', { listSessions: async () => { throw new Error('engine list exploded'); } });
    const { pi, daemon } = await start(createEngine(), failing);
    const listed = await daemon.request('sessions.list', { directory: pi.project });
    expect(listed.sessions.map(({ session }) => [session.id, session.engine, session.directory]))
      .toEqual([['pi-session', undefined, pi.project], ['fake-session-1', 'fake', pi.project]]);
    expect(listed.incompleteEngines).toEqual(['failing']);
  });

  it('adds nothing to a daemon without engines', async () => {
    const { pi, daemon } = await start();
    expect(Object.keys(await daemon.request('sessions.list', { directory: pi.project })).sort()).toEqual(['sessions', 'streamEpoch']);
    expect(await daemon.request('engines.list')).toEqual({ engines: [] });
  });

  it('tells clients which commands each engine takes, and refuses the others', async () => {
    const { daemon, send } = await start(createEngine('fake', { label: 'Fake Label' }));
    expect(await daemon.request('engines.list')).toEqual({
      engines: [{ id: 'fake', label: 'Fake Label', commands: ['sessions.create', 'sessions.open', 'sessions.prompt'] }],
    });
    expect((await daemon.request('runtime.health')).capabilities).toEqual(expect.arrayContaining(['engines.list', 'sessions.pendingInput']));
    await expect(send('sessions.tree')).rejects.toMatchObject({ code: ENGINE_UNSUPPORTED_OPERATION });
    await expect(send('extensions.draft', { text: 'hi', revision: 1 })).rejects.toMatchObject({ code: ENGINE_UNSUPPORTED_OPERATION });
  });

  it('runs a retried prompt once, and refuses a changed or outdated one', async () => {
    const engine = createEngine();
    const { send } = await start(engine);
    const prompt = { text: 'hello engine', operationId: 'op-1' };
    const first = await send('sessions.prompt', prompt);
    expect(first).toMatchObject({ accepted: true, messageId: 'engine-msg-1' });
    expect(first).not.toHaveProperty('deduplicated');
    expect(await send('sessions.prompt', prompt)).toMatchObject({ accepted: true, messageId: 'engine-msg-1', deduplicated: true });
    await expect(send('sessions.prompt', { ...prompt, text: 'different' })).rejects.toMatchObject({ code: 'OPERATION_PAYLOAD_MISMATCH' });
    await expect(send('sessions.prompt', { ...prompt, operationId: 'op-2', streamEpoch: 'retired' })).rejects.toMatchObject({ code: 'STALE_STREAM_EPOCH' });
    expect(engine.prompts).toHaveLength(1);
    expect(await send('sessions.sendReceipt', { kind: 'prompt', operationId: 'op-1' })).toMatchObject({ status: 'accepted', receipt: { accepted: true } });
  });

  it('reads attachments the way Pi does, and a prompt refused over one can be sent again', async () => {
    const engine = createEngine();
    const { pi, send } = await start(engine);
    const prepared = [];
    engine.handlers['sessions.prompt'] = async ({ attachments }) => {
      prepared.push(await engine.host.prepareAttachments(attachments));
      return { messageId: 'with-files' };
    };
    const image = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03]);
    const [photo, notes] = [join(pi.root, 'photo.png'), join(pi.root, 'notes.txt')];
    await writeFile(photo, image);
    const prompt = {
      text: 'with files',
      operationId: 'op-files',
      attachments: [
        { id: 'a1', path: photo, name: 'photo.png', mime: 'image/png', size: image.length },
        { id: 'a2', path: notes, name: 'notes.txt', mime: 'text/plain', size: 5 },
      ],
    };
    await expect(send('sessions.prompt', prompt)).rejects.toMatchObject({ code: 'ATTACHMENT_MISSING' });
    expect(await send('sessions.sendReceipt', { kind: 'prompt', operationId: 'op-files' })).toMatchObject({ status: 'unknown' });
    await writeFile(notes, 'hello');
    const sent = await send('sessions.prompt', prompt);
    expect(sent).toMatchObject({ accepted: true, messageId: 'with-files' });
    expect(sent).not.toHaveProperty('deduplicated');
    expect(prepared).toMatchObject([{
      images: [{ type: 'image', mimeType: 'image/png', data: image.toString('base64') }],
      text: expect.stringContaining(`[Attachment notes.txt is available at ${notes}]`),
      files: [{ mime: 'image/png', filename: 'photo.png' }, { mime: 'text/plain', filename: 'notes.txt' }],
    }]);
  });

  it('are all disposed on stop, even after one fails to', async () => {
    const failing = createEngine('failing', { dispose: async () => { throw new Error('cannot stop'); } });
    const last = createEngine('last');
    const { daemon } = await start(failing, last);
    await daemon.stop();
    expect(last.disposed).toBe(true);
  });
});

describe('engine events', () => {
  it('share one sequence and replay with Pi\'s', async () => {
    const { pi, daemon, publish, streamEpoch } = await start(createEngine());
    const events = await daemon.watch();
    await daemon.request('sessions.rename', { sessionId: await daemon.create({ cwd: pi.project }), title: 'pi title' });
    publish('session.updated', { title: 'engine title' });
    const byTitle = (title) => events.next('session.updated', (payload) => payload.title === title);
    const [ofPi, ofEngine] = [await byTitle('pi title'), await byTitle('engine title')];
    expect(ofEngine.sequence).toBe(ofPi.sequence + 1);
    expect([ofPi.streamEpoch, ofEngine.streamEpoch]).toEqual([streamEpoch, streamEpoch]);
    const resumed = await daemon.watch({ fromSequence: ofPi.sequence, streamEpoch });
    await resumed.next('session.updated');
    expect(resumed.frames[0]).toEqual(ofEngine);
  });

  it('are stamped with the session and folder the engine named, not with its payload', async () => {
    const { pi, daemon, publish } = await start(createEngine());
    const events = await daemon.watch();
    publish('session.updated', { sessionId: 'spoofed', directory: '/spoofed', title: 't' });
    expect((await events.next('session.updated')).payload).toEqual({ sessionId: 'fake-session-1', directory: pi.project, title: 't' });
  });

  it.each([
    ['the daemon\'s own snapshot event', ['session.snapshot', {}]],
    ['no event name', ['', {}]],
    ['no session', ['session.updated', {}, '']],
    ['no folder', ['session.updated', {}, 'fake-session-1', '']],
    ['a folder that is not text', ['session.updated', {}, 'fake-session-1', 42]],
    ['a relative folder', ['session.updated', {}, 'fake-session-1', 'relative/path']],
    ['a malformed input count', ['session.input', { pending: { count: 'many' } }]],
    ['no input state', ['session.input', {}]],
  ])('are refused with %s, and use no sequence number', async (_name, args) => {
    const { daemon, publish } = await start(createEngine());
    const { frames } = await daemon.watch();
    expect(() => publish(...args)).toThrow(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
    publish('session.updated', { title: 'fine' });
    await vi.waitFor(() => expect(frames).toHaveLength(2));
    expect(frames[1].sequence).toBe(frames[0].sequence + 1);
  });

  it('carry notices live only', async () => {
    const { daemon, publish, send } = await start(createEngine());
    const events = await daemon.watch();
    publish('extension.notify', { message: 'engine did a thing', level: 'weird' });
    const { payload } = await events.next('extension.notify');
    expect(payload).toMatchObject({ message: 'engine did a thing', level: 'info', id: expect.stringMatching(/^notice-fake-session-1-[0-9a-f-]{36}$/), createdAt: expect.any(Number) });
    expect((await daemon.watch({ sessionId: 'fake-session-1' })).snapshot).not.toHaveProperty('extensionNotices');
    expect(await send('sessions.open')).not.toHaveProperty('extensionNotices');
  });

  it('leave a session waiting on the user in every view, until it is deleted', async () => {
    const engine = createEngine();
    const { pi, daemon, create, publish, send } = await start(engine);
    await create({ engine: 'fake' });
    const own = { count: 2, kind: 'approval', since: 40 };
    const { listSessions } = engine;
    // The second session's row reports its own state; the first has only its event.
    engine.listSessions = async () => (await listSessions()).map((row, index) => (index ? { ...row, inputState: { pending: own } } : row));
    const events = await daemon.watch();
    publish('session.input', { pending: { count: 1, kind: 'exotic', since: 50, extra: true } });
    const pending = { count: 1, kind: 'input', since: 50 };
    expect((await events.next('session.input')).payload).toMatchObject({ sessionId: 'fake-session-1', directory: pi.project, pending });

    const [, first, second] = (await daemon.request('sessions.list', { directory: pi.project })).sessions;
    expect(first.inputState).toEqual({ pending, sequence: expect.any(Number) });
    expect(second.inputState).toEqual({ pending: own, sequence: first.inputState.sequence });
    expect((await send('sessions.open')).inputState).toEqual({ pending });
    expect((await daemon.watch({ sessionId: 'fake-session-1' })).snapshot.inputState).toEqual({ pending });
    expect((await daemon.request('sessions.pendingInput')).sessions).toEqual([{ sessionId: 'fake-session-1', directory: pi.project, pending }]);

    publish('session.deleted', {});
    await events.caughtUp();
    expect((await daemon.request('sessions.pendingInput')).sessions).toEqual([]);
    // The deletion says it all; a cleared input would bring the session back.
    expect(events.all('session.input')).toHaveLength(1);
  });

  it('start with a snapshot of the engine\'s, in the daemon\'s numbering', async () => {
    const engine = createEngine();
    const { daemon, publish, streamEpoch } = await start(engine);
    const [snapshot] = (await daemon.watch({ sessionId: 'fake-session-1' })).frames;
    expect(snapshot).toMatchObject({ streamEpoch, payload: { sessionId: 'fake-session-1', engineNote: 'from-snapshot', lastSequence: snapshot.sequence } });

    // Without a folder it cannot be placed, so none is sent.
    engine.snapshot = () => ({ engineNote: 'no directory' });
    const received = [];
    const close = subscribeSessionDaemon({ endpoint: daemon.endpoint, credential, sessionId: 'fake-session-1', onEvent: (frame) => received.push(frame.event) });
    await vi.waitFor(() => {
      publish('session.updated', { title: 'later' });
      expect(received.length).toBeGreaterThan(0);
    });
    close();
    expect(received).not.toContain('session.snapshot');
  });

  it('and every other engine output hide attachment paths', async () => {
    const engine = createEngine();
    const { pi, daemon, publish, send } = await start(engine);
    engine.sessions.get('fake-session-1').title = `Report ${ATTACHMENT}`;
    engine.snapshot = () => ({ directory: pi.project, engineNote: `note ${ATTACHMENT}` });
    const events = await daemon.watch();
    publish('session.updated', { title: `echo ${ATTACHMENT}` });
    expect((await events.next('session.updated')).payload.title).toBe('echo [attachment]');
    expect((await daemon.request('sessions.list', { directory: pi.project })).sessions[1].session.title).toBe('Report [attachment]');
    expect((await send('sessions.open')).session.title).toBe('Report [attachment]');
    expect((await daemon.watch({ sessionId: 'fake-session-1' })).snapshot.engineNote).toBe('note [attachment]');
  });
});

describe('events the server publishes', () => {
  it('tells every client about an archived session', async () => {
    const { pi, daemon } = await start();
    const events = await daemon.watch();
    const archived = { sessionId: 'archived-1', archived: true, directory: pi.project };
    expect(await daemon.request('archive.publish', archived)).toEqual({ published: true });
    expect(await events.next('session.archive')).toMatchObject({ payload: archived, sequence: expect.any(Number) });
    for (const bad of [{ sessionId: '' }, { archived: 'yes' }]) {
      await expect(daemon.request('archive.publish', { ...archived, ...bad })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    }
    expect((await daemon.request('runtime.health')).capabilities).toEqual(expect.arrayContaining(['archive.publish', 'openUrl.publish']));
  });

  it('checks an Open request, and publishes none without a resident session', async () => {
    const { daemon } = await start();
    await expect(daemon.request('openUrl.publish', { url: 'file:///etc/passwd' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(await daemon.request('openUrl.publish', { url: 'http://localhost:4000/review', sessionId: 'nobody' })).toEqual({ published: false });
  });
});
