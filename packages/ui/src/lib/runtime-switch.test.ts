import { describe, expect, test } from 'bun:test';
import {
  getRuntimeApiBaseUrl,
  getRuntimeEndpointGeneration,
  getRuntimeKey,
  subscribeRuntimeEndpointChanged,
  subscribeRuntimeEndpointWillChange,
  switchRuntimeEndpoint,
} from './runtime-switch';
import { clearRuntimeUrlAuthToken, refreshRuntimeUrlAuthToken, setRuntimeAuthApiBaseUrl, setRuntimeAuthCredentialProvider, setRuntimeBearerToken, setRuntimeExtraHeaders } from './runtime-auth';
import {
  activateRelayTunnel,
  deactivateRelayTunnel,
  getActiveRelayDescriptor,
} from './relay/runtime-tunnel';

describe('runtime endpoint switching', () => {
  test('exposes a credential-free copy of the active relay descriptor', () => {
    const descriptor = {
      relayUrl: 'wss://relay.example.com',
      serverId: 'server-1',
      hostEncPubJwk: { kty: 'EC', crv: 'P-256', x: 'public-x', y: 'public-y' },
      grant: 'one-time-secret',
    };

    try {
      activateRelayTunnel(descriptor);
      const exposed = getActiveRelayDescriptor();
      expect(exposed).toEqual({
        relayUrl: descriptor.relayUrl,
        serverId: descriptor.serverId,
        hostEncPubJwk: descriptor.hostEncPubJwk,
      });
      expect(exposed).not.toBe(descriptor);
      expect(exposed?.hostEncPubJwk).not.toBe(descriptor.hostEncPubJwk);
    } finally {
      deactivateRelayTunnel();
    }
  });

  test('notifies listeners before and after mutating the active endpoint', () => {
    const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
    const previousFetch = globalThis.fetch;
    const events = new EventTarget();
    const runtimeWindow = {
      addEventListener: events.addEventListener.bind(events),
      removeEventListener: events.removeEventListener.bind(events),
      dispatchEvent: events.dispatchEvent.bind(events),
    };

    try {
      globalThis.fetch = (async () => new Response(null, { status: 404 })) as typeof fetch;
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: runtimeWindow,
      });
      switchRuntimeEndpoint({ apiBaseUrl: 'https://runtime-a.example', runtimeKey: 'runtime-a' });
      const observed: Array<[string, string, string]> = [];
      const unsubscribeWillChange = subscribeRuntimeEndpointWillChange((detail) => {
        observed.push(['will-change', getRuntimeKey(), detail.previousRuntimeKey]);
      });
      const unsubscribeChanged = subscribeRuntimeEndpointChanged((detail) => {
        observed.push(['changed', getRuntimeKey(), detail.runtimeKey]);
      });

      const generationBefore = getRuntimeEndpointGeneration();
      switchRuntimeEndpoint({ apiBaseUrl: 'https://runtime-b.example', runtimeKey: 'runtime-b' });

      expect(getRuntimeEndpointGeneration()).toBe(generationBefore + 1);
      expect(observed).toEqual([
        ['will-change', 'runtime-a', 'runtime-a'],
        ['changed', 'runtime-b', 'runtime-b'],
      ]);
      unsubscribeWillChange();
      unsubscribeChanged();

      const sameEndpointGeneration = getRuntimeEndpointGeneration();
      switchRuntimeEndpoint({
        apiBaseUrl: 'https://runtime-b.example',
        runtimeKey: 'runtime-b',
      });
      expect(getRuntimeEndpointGeneration()).toBe(sameEndpointGeneration + 1);
    } finally {
      globalThis.fetch = previousFetch;
      if (previousWindow) {
        Object.defineProperty(globalThis, 'window', previousWindow);
      } else {
        Reflect.deleteProperty(globalThis, 'window');
      }
    }
  });

  test('drops a mint whose runtime changed while its credential resolved', async () => {
    const previousFetch = globalThis.fetch;
    try {
      clearRuntimeUrlAuthToken();
      setRuntimeExtraHeaders(null);
      const sent: Array<{ url: string; authorization: string | null }> = [];
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        sent.push({ url: String(input), authorization: new Headers(init?.headers).get('Authorization') });
        return new Response(JSON.stringify({ token: 'url-token', expiresAt: Date.now() + 60_000 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as typeof fetch;

      let releaseCredential: (token: string) => void = () => undefined;
      setRuntimeAuthApiBaseUrl('https://first.example');
      setRuntimeAuthCredentialProvider(() => new Promise((resolve) => {
        releaseCredential = (token) => resolve({ type: 'bearer', token });
      }));
      const mint = refreshRuntimeUrlAuthToken();

      // The switch lands while the first server's credential is still resolving.
      setRuntimeAuthApiBaseUrl('https://second.example');
      setRuntimeBearerToken('second-token');
      releaseCredential('first-token');

      let thrown: unknown = null;
      await mint.catch((error) => { thrown = error; });
      expect(thrown).toBeInstanceOf(Error);
      expect(sent.filter((request) => request.authorization === 'Bearer first-token')).toEqual([]);
    } finally {
      globalThis.fetch = previousFetch;
      setRuntimeBearerToken(null);
      setRuntimeAuthApiBaseUrl(null);
      clearRuntimeUrlAuthToken();
    }
  });

  test('mints URL tokens from the switched server when the injected global still names another one', async () => {
    const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
    const previousFetch = globalThis.fetch;
    const runtimeWindow = {
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: () => true,
    };

    try {
      clearRuntimeUrlAuthToken();
      setRuntimeExtraHeaders(null);
      const mintUrls: string[] = [];
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        mintUrls.push(String(input));
        return new Response(JSON.stringify({ token: `url-token-${mintUrls.length}`, expiresAt: Date.now() + 60_000 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as typeof fetch;
      Object.defineProperty(runtimeWindow, '__PICHAMBER_API_BASE_URL__', {
        configurable: true,
        value: 'http://127.0.0.1:3000',
        writable: false,
      });
      Object.defineProperty(runtimeWindow, '__PICHAMBER_CLIENT_TOKEN__', {
        configurable: true,
        value: '',
        writable: false,
      });
      Object.defineProperty(runtimeWindow, '__PICHAMBER_RUNTIME_HEADERS__', {
        configurable: true,
        value: {},
        writable: false,
      });
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: runtimeWindow,
      });

      let thrown: unknown = null;
      try {
        switchRuntimeEndpoint({
          apiBaseUrl: 'https://remote.example',
          clientToken: 'client-token',
          requestHeaders: null,
        });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeNull();
      expect(getRuntimeApiBaseUrl()).toBe('https://remote.example');

      // A later renewal (terminal, dictation, events) passes no base: it must
      // reach the switched server, not the one the injected global names.
      await refreshRuntimeUrlAuthToken();
      clearRuntimeUrlAuthToken();
      await refreshRuntimeUrlAuthToken();
      expect(mintUrls.length).toBeGreaterThan(1);
      expect(new Set(mintUrls)).toEqual(new Set(['https://remote.example/auth/url-token']));
    } finally {
      globalThis.fetch = previousFetch;
      clearRuntimeUrlAuthToken();
      setRuntimeAuthApiBaseUrl(null);
      setRuntimeExtraHeaders(null);
      if (previousWindow) {
        Object.defineProperty(globalThis, 'window', previousWindow);
      } else {
        Reflect.deleteProperty(globalThis, 'window');
      }
    }
  });
});
