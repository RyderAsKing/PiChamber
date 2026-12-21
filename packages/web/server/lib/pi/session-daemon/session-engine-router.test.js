import { describe, expect, it } from 'vitest';

import { createPendingInputIndex } from './pending-input.js';
import { createSessionEngineRouter } from './session-engine-router.js';
import { ENGINE_UNSUPPORTED_OPERATION, createSessionEngineRegistry } from './session-engines.js';

// session-daemon-engines.test.js covers what a client sees of an engine. These
// are the rules that need an engine to misbehave, or two to disagree.

const ATTACHMENT = '/tmp/pi-clipboard-7f7ec702-256a-4783-855c-df34e3ecedab.pdf';
const redact = (value) => JSON.parse(JSON.stringify(value).replaceAll(ATTACHMENT, '[attachment]'));
const createError = (code, message) => Object.assign(new Error(message), { code });
const pendingOf = (count, kind = 'input') => ({ count, kind, since: 50 });

/** A router over real engines. Each engine is given by what differs from an empty one. */
const createRouter = async (engines = [], options = {}) => {
  const answers = [];
  const published = [];
  const publishAs = {};
  let sequence = 0;
  const publish = (event, payload, sessionId, directory) => published.push({ event, payload, sessionId, directory });
  const router = createSessionEngineRouter({
    getRegistry: () => registry,
    resolveDirectory: async (directory) => directory,
    sessionInput: (payload, _delivery, execute) => execute(payload),
    redact,
    createError,
    writeFrame: (_socket, frame) => answers.push(frame.result),
    writeDetail: (_socket, _requestId, detail) => answers.push(detail),
    publish,
    getStreamEpoch: () => 'epoch',
    allocateSequence: () => sequence += 1,
    getSequence: () => sequence,
    protocolVersion: 1,
    pendingInput: createPendingInputIndex({ publish, now: () => 50 }),
    ...options,
  });
  const registry = await createSessionEngineRegistry({
    redact,
    host: { publish: router.publish },
    factories: engines.map(({ owns = [], ...engine }) => (host) => {
      publishAs[engine.id] = host.publish;
      return {
        ownsSession: (sessionId) => owns.includes(sessionId),
        ownsProvider: (providerId) => providerId === `${engine.id}-provider`,
        listSessions: async () => [],
        handlers: {},
        snapshot: () => undefined,
        dispose: async () => {},
        ...engine,
      };
    }),
  });
  return {
    router, answers, published, publishAs,
    dispatch: (command, payload) => router.dispatch({}, { command, requestId: 'r', payload }),
    create: (payload) => router.create({}, { command: 'sessions.create', requestId: 'r', payload: { cwd: '/work', ...payload } }),
  };
};
const row = (id, extra) => ({ session: { id, directory: '/work', createdAt: 10, updatedAt: 20 }, updatedAt: 20, ...extra });

it('refuses to work without a redactor', () => {
  expect(() => createSessionEngineRouter({ getRegistry: () => undefined })).toThrow(TypeError);
});

it('leaves everything to Pi before the engines are loaded, and with none', async () => {
  for (const options of [{ getRegistry: () => undefined }, {}]) {
    const { router, dispatch, create } = await createRouter([], options);
    expect(router.hasEngines()).toBe(false);
    expect(await dispatch('sessions.open', { sessionId: 's1' })).toBe(false);
    expect(await create({})).toBe(false);
    await expect(create({ engine: 'nope' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(router.snapshotEvent('s1')).toBeUndefined();
    expect(router.describe()).toEqual({ engines: [] });
    const sessions = [{ session: { id: 'pi-1' } }];
    expect(await router.mergeSessionList(sessions, '/work')).toEqual({ sessions });
    expect(await router.mergeProviders({ providers: [{ id: 'pi' }] })).toEqual({ providers: [{ id: 'pi' }] });
  }
});

it('deletes a session of a folder that is gone, but runs nothing else there', async () => {
  const ran = [];
  const handler = (name) => async ({ directory }) => {
    ran.push([name, directory]);
    return { note: ATTACHMENT };
  };
  const { dispatch, answers } = await createRouter([{ id: 'fake', owns: ['s1'], handlers: { 'sessions.delete': handler('delete'), 'sessions.rename': handler('rename') } }], {
    resolveDirectory: async () => { throw createError('INVALID_ARGUMENT', 'missing'); },
    resolveSessionStoreDirectory: async (directory) => `store:${directory}`,
  });
  expect(await dispatch('sessions.delete', { sessionId: 's1', directory: '/gone' })).toBe(true);
  await expect(dispatch('sessions.rename', { sessionId: 's1', directory: '/gone', title: 'x' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  expect(ran).toEqual([['delete', 'store:/gone']]);
  expect(answers).toEqual([{ note: '[attachment]' }]);
});

// A draft is a hidden Pi session; an engine would create a visible one.
it('refuses drafts on an engine without creating anything', async () => {
  let created = 0;
  const { create } = await createRouter([{ id: 'fake', handlers: { 'sessions.create': async () => { created += 1; } } }]);
  const model = { providerId: 'fake-provider', modelId: 'm' };
  for (const payload of [{ draft: true, model }, { draft: true, engine: 'fake' }, { draftSessionId: 'draft-1', model }]) {
    await expect(create(payload)).rejects.toMatchObject({ code: ENGINE_UNSUPPORTED_OPERATION });
  }
  expect(await create({ draft: true })).toBe(false);
  expect(created).toBe(0);
});

it.each([
  ['no session details', 'sessions.open', undefined],
  ['a send without a message id', 'sessions.steer', { accepted: true }],
])('reports %s from an engine as a malformed response', async (_name, command, result) => {
  const { dispatch, answers } = await createRouter([{ id: 'fake', owns: ['s1'], handlers: { [command]: async () => result } }]);
  await expect(dispatch(command, { sessionId: 's1' })).rejects.toMatchObject({ code: 'MALFORMED_DAEMON_RESPONSE' });
  expect(answers).toEqual([]);
});

it('keeps Pi\'s session and provider when an engine lists the same id, and names that engine', async () => {
  const provider = (id) => ({ id, label: id, authenticated: true, models: [] });
  const { router } = await createRouter([{
    id: 'fake',
    listSessions: async () => [row('engine-1'), row('pi-1')],
    listProviders: async () => ({ providers: [provider('engine'), provider('pi')] }),
  }]);
  const pi = { session: { id: 'pi-1' } };
  const { sessions, incompleteEngines } = await router.mergeSessionList([pi], '/work');
  expect(sessions).toMatchObject([pi, { session: { id: 'engine-1', engine: 'fake' } }]);
  expect(sessions[0]).toBe(pi);
  expect(incompleteEngines).toEqual(['fake']);
  expect(await router.mergeProviders({ providers: [{ id: 'pi' }] })).toEqual({ providers: [{ id: 'pi' }, provider('engine')], incompleteEngines: ['fake'] });
});

it.each([
  ['without a folder', () => ({ note: 'x' })],
  ['with a relative folder', () => ({ directory: 'relative/path' })],
  ['that is a promise', async () => ({ directory: '/work' })],
  ['that failed', () => { throw new Error('boom'); }],
])('sends no snapshot %s, and uses no sequence number', async (_name, snapshot) => {
  const sequences = [];
  const { router } = await createRouter([{ id: 'fake', owns: ['s1'], snapshot }], { allocateSequence: () => sequences.push(1) });
  expect(router.snapshotEvent('s1')).toBeUndefined();
  expect(sequences).toEqual([]);
});

it('publishes a notice cut to size, and ignores one without a message', async () => {
  const { published, publishAs } = await createRouter([{ id: 'fake' }]);
  publishAs.fake('extension.notify', { level: 'error' }, 's1', '/work');
  publishAs.fake('extension.notify', { id: 'own', message: `${ATTACHMENT}${'x'.repeat(3_000)}`, level: 'warning', createdAt: 5, extra: true }, 's1', '/work');
  expect(published).toEqual([{
    event: 'extension.notify', sessionId: 's1', directory: '/work',
    payload: { id: 'own', level: 'warning', createdAt: 5, message: `[attachment]${'x'.repeat(2_000 - ATTACHMENT.length)}` },
  }]);
});

describe('waiting for the user', () => {
  it('is accepted only from the engine that owns the session', async () => {
    const { router, published, publishAs } = await createRouter([
      { id: 'owner', owns: ['s1'] },
      { id: 'other' },
      { id: 'broken', ownsSession: () => { throw new Error('index exploded'); } },
    ]);
    const input = { pending: pendingOf(1) };
    for (const [engine, sessionId] of [['other', 's1'], ['owner', 'pi-session'], ['broken', 's2']]) {
      expect(() => publishAs[engine]('session.input', input, sessionId, '/work'), engine).toThrow(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
    }
    expect(() => router.publish('session.input', input, 's1', '/work')).toThrow(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
    expect(published).toEqual([]);
    publishAs.owner('session.input', input, 's1', '/work');
    expect(published).toMatchObject([{ event: 'session.input', sessionId: 's1', directory: '/work', payload: input }]);
  });

  it('shows what the engine says now, else its last event, and never a malformed count', async () => {
    const said = {
      valid: { inputState: { pending: pendingOf(2, 'approval') } },
      malformed: { inputState: { pending: { count: 'many' } } },
      silent: {},
    };
    const ids = Object.keys(said);
    const { router, dispatch, answers, publishAs } = await createRouter([{
      id: 'fake',
      owns: ids,
      listSessions: async () => ids.map((id) => row(id, said[id])),
      snapshot: (id) => ({ directory: '/work', ...said[id] }),
      handlers: { 'sessions.open': async ({ sessionId }) => ({ session: { id: sessionId }, messages: [], ...said[sessionId] }) },
    }]);
    const views = async () => {
      answers.length = 0;
      for (const sessionId of ids) await dispatch('sessions.open', { sessionId });
      const { sessions } = await router.mergeSessionList([], '/work');
      return [sessions, ids.map((id) => router.snapshotEvent(id).payload), answers].map((list) => list.map((item) => item.inputState.pending));
    };
    for (const view of await views()) expect(view).toEqual([pendingOf(2, 'approval'), null, null]);
    for (const id of ids) publishAs.fake('session.input', { pending: pendingOf(1) }, id, '/work');
    for (const view of await views()) expect(view).toEqual([pendingOf(2, 'approval'), pendingOf(1), pendingOf(1)]);
  });
});
