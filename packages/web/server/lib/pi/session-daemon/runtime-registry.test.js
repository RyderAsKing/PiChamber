import { EventEmitter } from 'node:events';

import { expect, it } from 'vitest';

import { createSessionRuntimeRegistry } from './runtime-registry.js';

const createSession = (sessionId) => {
  const events = new EventEmitter();
  return {
    sessionId,
    emit: (event) => events.emit('event', event),
    subscribe: (listener) => {
      events.on('event', listener);
      return () => events.off('event', listener);
    },
  };
};
const createRuntime = (cwd, sessionId) => {
  let rebind;
  const runtime = {
    cwd,
    session: createSession(sessionId),
    setRebindSession: (callback) => { rebind = callback; },
    replace: async (nextCwd, nextId) => {
      runtime.cwd = nextCwd;
      runtime.session = createSession(nextId);
      await rebind(runtime.session);
    },
    dispose: async () => { runtime.disposed = true; },
  };
  return runtime;
};
const one = { cwd: '/one', sessionId: 's1' };
const two = { cwd: '/two', sessionId: 's2' };

it('follows a runtime whose session is replaced', async () => {
  const heard = [];
  const registry = createSessionRuntimeRegistry({ onSessionEvent: ({ cwd, sessionId }, event) => heard.push([cwd, sessionId, event]) });
  const runtime = createRuntime('/one', 's1');
  const first = runtime.session;
  registry.register(runtime);
  registry.register(runtime);
  first.emit('start');
  await runtime.replace('/two', 's2');
  first.emit('late');
  runtime.session.emit('end');
  expect(heard).toEqual([['/one', 's1', 'start'], ['/two', 's2', 'end']]);
  expect([registry.get(one), registry.get(two), registry.findBySessionId('s2')]).toEqual([undefined, runtime, runtime]);
  expect([registry.listByDirectory('/one'), registry.listByDirectory('/two/')]).toEqual([[], [runtime]]);
});

it('never gives one session to two runtimes', async () => {
  const registry = createSessionRuntimeRegistry();
  const first = createRuntime('/one', 's1');
  const second = createRuntime('/two', 's2');
  registry.register(first);
  registry.register(second);
  await expect(second.replace('/one', 's1')).rejects.toMatchObject({ code: 'SESSION_RUNTIME_CONFLICT' });
  expect(() => registry.register(createRuntime('/one', 's1'))).toThrow(expect.objectContaining({ code: 'SESSION_RUNTIME_CONFLICT' }));
  expect([registry.get(one), registry.get(two), registry.size]).toEqual([first, second, 2]);
});

it('keeps a runtime that failed to stop, still heard, and stops the others', async () => {
  const heard = [];
  const registry = createSessionRuntimeRegistry({ onSessionEvent: (_identity, event) => heard.push(event) });
  const failing = { ...createRuntime('/one', 's1'), dispose: async () => { throw new Error('disposal failed'); } };
  const healthy = createRuntime('/two', 's2');
  registry.register(failing);
  registry.register(healthy);
  await expect(registry.disposeAll()).rejects.toBeInstanceOf(AggregateError);
  failing.session.emit('from failing');
  healthy.session.emit('from healthy');
  expect(heard).toEqual(['from failing']);
  expect([healthy.disposed, registry.listAll()]).toEqual([true, [failing]]);
});

it.each([
  ['no folder', { session: createSession('s1') }],
  ['no session id', createRuntime('/one', '')],
  ['a session without events', { cwd: '/one', session: { sessionId: 's1' } }],
])('refuses a runtime with %s', (_case, runtime) => {
  const registry = createSessionRuntimeRegistry();
  expect(() => registry.register(runtime)).toThrow(expect.objectContaining({ code: 'INVALID_SESSION_RUNTIME' }));
  expect(registry.size).toBe(0);
});
