import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { preloadWhenIdle } from './idlePreload';

const settle = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));

describe('preloadWhenIdle', () => {
  const original = { window: globalThis.window, navigator: globalThis.navigator };
  let idle: Array<() => void> = [];

  const install = (saveData = false) => {
    idle = [];
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { connection: { saveData } } });
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        setTimeout: globalThis.setTimeout,
        clearTimeout: globalThis.clearTimeout,
        requestIdleCallback: (callback: () => void) => idle.push(callback),
        cancelIdleCallback: () => { idle = []; },
      },
    });
  };

  beforeEach(() => install());
  afterEach(() => {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: original.window });
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: original.navigator });
  });

  test('loads one chunk per idle period and carries on past a failure', async () => {
    const loaded: string[] = [];
    preloadWhenIdle([
      async () => { loaded.push('a'); throw new Error('offline'); },
      async () => { loaded.push('b'); },
    ], 0);
    await settle();
    expect(loaded).toEqual([]);
    idle.shift()?.();
    await settle();
    expect(loaded).toEqual(['a']);
    expect(idle).toHaveLength(1);
    idle.shift()?.();
    await settle();
    expect(loaded).toEqual(['a', 'b']);
  });

  test('stops when cancelled, and never starts under data saver', async () => {
    let loads = 0;
    const load = async () => { loads += 1; };
    const cancel = preloadWhenIdle([load, load], 0);
    await settle();
    idle.shift()?.();
    cancel();
    await settle();
    expect(loads).toBe(1);
    expect(idle).toHaveLength(0);

    install(true);
    preloadWhenIdle([load], 0);
    await settle();
    expect(idle).toHaveLength(0);
  });
});
