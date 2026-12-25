import { afterEach, expect, it, vi } from 'vitest';

import { createSessionEngineRegistry } from './session-engines.js';

// session-daemon-engines.test.js covers engines as a client sees them. These
// are the rules for engines that are malformed, fail, or hang.

const LIST_TIMEOUT_MS = 30;
const row = (id, extra) => ({ session: { id, createdAt: 1, updatedAt: 2 }, updatedAt: 2, ...extra });
const provider = (id, extra) => ({ id, label: id, authenticated: true, models: [], ...extra });
const fails = (message = 'secret detail', code) => async () => { throw Object.assign(new Error(message), { code }); };
const engineOf = (id, extra) => ({
  id,
  ownsSession: () => false,
  ownsProvider: () => false,
  listSessions: async () => [],
  snapshot: () => undefined,
  handlers: {},
  dispose: async () => {},
  ...extra,
});

const createRegistry = async (...engines) => {
  const logged = [];
  const registry = await createSessionEngineRegistry({
    factories: engines.map((engine) => (typeof engine === 'function' ? engine : () => engine)),
    host: {},
    logger: (...entry) => logged.push(entry),
    listTimeoutMs: LIST_TIMEOUT_MS,
    redact: (value) => JSON.parse(JSON.stringify(value).replaceAll('/tmp/clip.pdf', '[attachment]')),
  });
  return { registry, logged };
};

afterEach(() => { vi.restoreAllMocks(); });

it('refuses to work without a redactor', async () => {
  await expect(createSessionEngineRegistry({ factories: [], host: {} })).rejects.toBeInstanceOf(TypeError);
});

it.each([
  ...['pi', 'Bad Id', '', 'UPPER', '0lead', 'x'.repeat(33), 42, undefined].map((id) => [`the id ${JSON.stringify(id)}`, { id }]),
  ...['', 'x'.repeat(65), 42].map((label) => [`the label ${JSON.stringify(label)}`, { label }]),
  ...['ownsSession', 'ownsProvider', 'listSessions', 'snapshot', 'dispose'].map((method) => [`no ${method}`, { [method]: undefined }]),
  ['providers that cannot be listed', { listProviders: 'nope' }],
  ['no handlers', { handlers: undefined }],
  ['a handler for a command engines do not take', { handlers: { 'sessions.list': async () => {} } }],
  ['a handler that is not one', { handlers: { 'sessions.open': 'nope' } }],
  ['the id of an earlier engine', { id: 'first' }],
])('refuses an engine with %s, and disposes the ones before it', async (_case, broken) => {
  const dispose = vi.fn(async () => {});
  await expect(createRegistry(engineOf('first', { dispose }), engineOf('fake', broken))).rejects.toMatchObject({ code: 'INVALID_ENGINE' });
  expect(dispose).toHaveBeenCalledOnce();
});

it('starts without an engine that cannot be created, and describes the rest', async () => {
  const handlers = { 'sessions.prompt': async () => {}, 'sessions.create': async () => {} };
  const { registry, logged } = await createRegistry(fails('no', 'EACCES'), engineOf('plain'), engineOf('full', { label: 'Full Engine', handlers }));
  expect(registry.describeEngines()).toEqual([
    { id: 'plain', label: 'plain', commands: [] },
    { id: 'full', label: 'Full Engine', commands: ['sessions.create', 'sessions.prompt'] },
  ]);
  expect(logged).toEqual([['unknown', 'factory-failed', 'EACCES']]);
});

it('asks engines in order who owns a session or provider, past one that fails', async () => {
  const owns = (id) => id === 'shared';
  const { registry, logged } = await createRegistry(
    engineOf('broken', { ownsSession: () => { throw new Error('secret detail'); } }),
    engineOf('first', { ownsSession: (id, directory) => owns(id) && directory === '/work', ownsProvider: owns }),
    engineOf('second', { ownsSession: owns, ownsProvider: owns }),
  );
  expect(registry.ownerOfSession('shared', '/work').id).toBe('first');
  expect(registry.ownerOfSession('shared', '/other').id).toBe('second');
  expect(registry.ownerOfProvider('shared').id).toBe('first');
  expect([registry.ownerOfSession('nobody'), registry.ownerOfSession(''), registry.ownerOfProvider(undefined)]).toEqual([undefined, undefined, undefined]);
  expect(logged).toContainEqual(['broken', 'owns-failed', 'UNKNOWN']);
});

it.each([
  ['sessions', 'listSessions', 'items', row, [row('a'), { session: { id: 'b' }, updatedAt: 2 }]],
  ['providers', 'listProviders', 'providers', provider, [provider('a'), { id: 'b' }]],
])('lists the %s of healthy engines, and names each failed one', async (_what, method, key, item, halfBroken) => {
  let signal;
  const hangs = (...args) => {
    ({ signal } = args.at(-1));
    return new Promise(() => {});
  };
  const { registry, logged } = await createRegistry(
    engineOf('healthy', { [method]: async () => [item('h', { note: '/tmp/clip.pdf' })] }),
    engineOf('throws', { [method]: fails() }),
    engineOf('hangs', { [method]: hangs }),
    engineOf('half-broken', { [method]: async () => halfBroken }),
    engineOf('no-list', { [method]: async () => 'nope' }),
  );
  const listed = await registry[method]('/work');
  expect(listed[key]).toHaveLength(1);
  expect(listed[key][0]).toMatchObject({ note: '[attachment]', ...(key === 'items' ? { session: { id: 'h', directory: '/work', engine: 'healthy' } } : { id: 'h', engine: 'healthy' }) });
  expect(listed.failed).toEqual(['throws', 'hangs', 'half-broken', 'no-list']);
  expect(signal.aborted).toBe(true);
  expect(logged).toEqual([
    ['throws', 'list-failed', 'UNKNOWN'],
    ['hangs', 'list-failed', 'ENGINE_TIMEOUT'],
    ['half-broken', 'list-failed', 'INVALID_ENGINE'],
    ['no-list', 'list-failed', 'INVALID_ENGINE'],
  ]);
});

it('shares a running listing between callers, per folder, and starts anew afterwards', async () => {
  const asked = [];
  const { registry } = await createRegistry(engineOf('fake', {
    listSessions: async (directory) => { asked.push(directory); return [row(directory)]; },
    listProviders: async () => { asked.push('providers'); return { providers: [provider('p')] }; },
  }));
  const [a, sameA] = await Promise.all([registry.listSessions('/a'), registry.listSessions('/a'), registry.listSessions('/b')]);
  expect(sameA).toEqual(a);
  await Promise.all([registry.listProviders(), registry.listProviders()]);
  expect(asked).toEqual(['/a', '/b', 'providers']);
  await registry.listSessions('/a');
  await registry.listProviders();
  expect(asked).toEqual(['/a', '/b', 'providers', '/a', 'providers']);
});

it('disposes every engine, then reports the ones that failed', async () => {
  const dispose = vi.fn(async () => {});
  const { registry, logged } = await createRegistry(engineOf('failing', { dispose: fails('secret detail', 'EIO') }), engineOf('healthy', { dispose }));
  await expect(registry.disposeAll()).rejects.toBeInstanceOf(AggregateError);
  expect(dispose).toHaveBeenCalledOnce();
  expect(logged).toEqual([['failing', 'dispose-failed', 'EIO']]);
});

it('writes codes to the log, never an error\'s message', async () => {
  const written = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  await createSessionEngineRegistry({ factories: [fails('secret detail', 'not a code\nsecret')], host: {}, redact: (value) => value });
  expect(written.mock.calls).toEqual([['[session-engine] unknown factory-failed UNKNOWN\n']]);
});
