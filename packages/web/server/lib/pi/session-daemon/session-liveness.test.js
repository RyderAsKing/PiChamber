import { afterEach, describe, expect, it } from 'vitest';

import { createSessionLivenessRegistry, getSessionLivenessRegistry } from './session-liveness.js';

// Written out, not imported: this key and version 1 are the contract with
// extensions, so changing either must fail here.
const REGISTRY_KEY = Symbol.for('@agegr/pi-web/session-liveness/v1');

describe('the session liveness registry', () => {
  it('reports work only for the session a provider registered for', () => {
    const registry = createSessionLivenessRegistry();
    let working = true;
    registry.register({ name: 'jobs', sessionId: 'session-a', isActive: () => working });
    registry.register({ name: 'jobs', sessionId: 'session-b', isActive: () => false });

    expect(registry.hasActiveProvider({ sessionId: 'session-a' })).toBe(true);
    expect(registry.hasActiveProvider({ sessionId: 'session-b' })).toBe(false);
    expect(registry.hasActiveProvider({ sessionId: 'session-c' })).toBe(false);
    expect(registry.hasActiveProvider({})).toBe(false);
    expect(registry.hasActiveProvider(undefined)).toBe(false);

    working = false;
    expect(registry.hasActiveProvider({ sessionId: 'session-a' })).toBe(false);
  });

  it('finds a provider by its session file as well as its session id', () => {
    const registry = createSessionLivenessRegistry();
    registry.register({ name: 'jobs', sessionId: 'old-id', sessionFile: '/sessions/a.jsonl', isActive: () => true });

    expect(registry.hasActiveProvider({ sessionId: 'new-id', sessionFile: '/sessions/a.jsonl' })).toBe(true);
    expect(registry.hasActiveProvider({ sessionId: 'new-id', sessionFile: '/sessions/b.jsonl' })).toBe(false);
    expect(registry.hasActiveProvider({ sessionId: 'new-id' })).toBe(false);
  });

  it('asks any provider of the session and stops at the first that reports work', () => {
    const registry = createSessionLivenessRegistry();
    const asked = [];
    registry.register({ name: 'first', sessionId: 'session-a', isActive: () => { asked.push('first'); return false; } });
    registry.register({ name: 'second', sessionId: 'session-a', isActive: () => { asked.push('second'); return true; } });
    registry.register({ name: 'third', sessionId: 'session-a', isActive: () => { asked.push('third'); return true; } });

    expect(registry.hasActiveProvider({ sessionId: 'session-a' })).toBe(true);
    expect(asked).toEqual(['first', 'second']);
  });

  it('releases one registration, and a second release does nothing', () => {
    const registry = createSessionLivenessRegistry();
    const release = registry.register({ name: 'jobs', sessionId: 'session-a', isActive: () => true });
    const other = registry.register({ name: 'jobs', sessionId: 'session-a', isActive: () => true });

    release();
    expect(registry.hasActiveProvider({ sessionId: 'session-a' })).toBe(true);
    release();
    other();
    expect(registry.hasActiveProvider({ sessionId: 'session-a' })).toBe(false);
    expect(() => { release(); other(); }).not.toThrow();
  });

  it('refuses a malformed provider', () => {
    const registry = createSessionLivenessRegistry();
    const valid = { name: 'jobs', sessionId: 'session-a', isActive: () => true };
    for (const provider of [
      undefined,
      null,
      'jobs',
      { ...valid, name: '' },
      { ...valid, name: 7 },
      { ...valid, sessionId: ' ' },
      { ...valid, sessionId: undefined },
      { ...valid, sessionFile: '' },
      { ...valid, sessionFile: 7 },
      { ...valid, isActive: true },
    ]) {
      expect(() => registry.register(provider)).toThrow(TypeError);
    }
    expect(registry.hasActiveProvider({ sessionId: 'session-a' })).toBe(false);
  });

  it('keeps the session when a provider fails, and reports the failure once', () => {
    const registry = createSessionLivenessRegistry();
    const failures = [];
    const onFailure = (name, error) => failures.push([name, error.message]);
    registry.register({ name: 'throws', sessionId: 'session-a', isActive: () => { throw new Error('broken'); } });
    registry.register({ name: 'not-boolean', sessionId: 'session-b', isActive: () => 'yes' });

    expect(registry.hasActiveProvider({ sessionId: 'session-a' }, onFailure)).toBe(true);
    expect(registry.hasActiveProvider({ sessionId: 'session-a' }, onFailure)).toBe(true);
    expect(registry.hasActiveProvider({ sessionId: 'session-b' }, onFailure)).toBe(true);
    expect(registry.hasActiveProvider({ sessionId: 'session-b' }, onFailure)).toBe(true);
    expect(failures).toEqual([
      ['throws', 'broken'],
      ['not-boolean', 'isActive() must return a boolean.'],
    ]);

    // A reporter that throws cannot turn a failed provider into a disposal.
    registry.register({ name: 'throws-again', sessionId: 'session-c', isActive: () => { throw new Error('broken'); } });
    expect(registry.hasActiveProvider({ sessionId: 'session-c' }, () => { throw new Error('reporter'); })).toBe(true);
  });

  // The daemon has no process-wide rejection handler, and Node ends a
  // process on an unhandled rejection.
  it('an async isActive that rejects does not raise an unhandled rejection', async () => {
    const registry = createSessionLivenessRegistry();
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      registry.register({ name: 'async', sessionId: 'session-a', isActive: async () => { throw new Error('late'); } });
      expect(registry.hasActiveProvider({ sessionId: 'session-a' })).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

describe('the process-wide session liveness registry', () => {
  const previous = globalThis[REGISTRY_KEY];

  afterEach(() => {
    if (previous === undefined) delete globalThis[REGISTRY_KEY];
    else globalThis[REGISTRY_KEY] = previous;
  });

  // The exact lookup pi-subagents makes before it registers.
  it('is what an extension finds under the pi-web Symbol', () => {
    const registry = getSessionLivenessRegistry();
    const found = globalThis[REGISTRY_KEY];

    expect(found).toBe(registry);
    expect(found.version).toBe(1);
    expect(typeof found.register).toBe('function');
    expect(getSessionLivenessRegistry()).toBe(registry);

    const release = found.register({ name: 'jobs', sessionId: 'session-a', isActive: () => true });
    expect(getSessionLivenessRegistry().hasActiveProvider({ sessionId: 'session-a' })).toBe(true);
    release();
  });

  it('replaces a value it cannot use', () => {
    const foreign = { version: 2, register: () => () => {} };
    globalThis[REGISTRY_KEY] = foreign;

    const registry = getSessionLivenessRegistry();
    expect(registry).not.toBe(foreign);
    expect(globalThis[REGISTRY_KEY]).toBe(registry);
    expect(registry.version).toBe(1);
  });
});
