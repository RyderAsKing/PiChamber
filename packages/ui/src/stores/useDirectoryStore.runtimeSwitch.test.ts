import { afterEach, describe, expect, test } from 'bun:test';

// The store subscribes to server switches while it is imported, so the window
// has to exist first.
const originalFetch = globalThis.fetch;
const windowStub = Object.assign(new EventTarget(), {
  location: { origin: 'http://server-a.test', href: 'http://server-a.test/', protocol: 'http:' },
});
Object.defineProperty(globalThis, 'window', { configurable: true, value: windowStub });

const HOMES: Record<string, string> = {
  'http://server-a.test': '/home/a',
  'http://server-b.test': 'C:/Users/b',
};
let homeRequests: string[] = [];
globalThis.fetch = (async (input: RequestInfo | URL) => {
  const url = new URL(input instanceof Request ? input.url : String(input), 'http://server-a.test');
  if (url.pathname !== '/api/fs/home') return new Response('{}', { status: 404 });
  homeRequests.push(url.origin);
  return Response.json({ home: HOMES[url.origin] });
}) as typeof fetch;

const { switchRuntimeEndpoint, subscribeRuntimeEndpointChanged } = await import('@/lib/runtime-switch');
const { resetFilesystemHomeCache } = await import('@/lib/fsApi');
const { useDirectoryStore } = await import('./useDirectoryStore');

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

describe('useDirectoryStore on an in-place server switch', () => {
  afterEach(() => {
    globalThis.fetch = originalFetch;
    Reflect.deleteProperty(globalThis, 'window');
  });

  test('learns the new server\'s home after the app has reset its state', async () => {
    // What App does on a switch; it subscribes after the store has.
    subscribeRuntimeEndpointChanged(() => {
      useDirectoryStore.getState().resetForRuntimeSwitch();
      resetFilesystemHomeCache();
    });
    switchRuntimeEndpoint({ apiBaseUrl: 'http://server-a.test', runtimeKey: 'server-a' });
    await settle();
    homeRequests = [];

    switchRuntimeEndpoint({ apiBaseUrl: 'http://server-b.test', runtimeKey: 'server-b' });
    expect(useDirectoryStore.getState().homeDirectory).toBe('');
    await settle();

    const state = useDirectoryStore.getState();
    expect(state.homeDirectory).toBe('C:/Users/b');
    expect(state.currentDirectory).toBe('C:/Users/b');
    expect(state.isHomeReady).toBe(true);
    expect(homeRequests).toEqual(['http://server-b.test']);
  });
});
