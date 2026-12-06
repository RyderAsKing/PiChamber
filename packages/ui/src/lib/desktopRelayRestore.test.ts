import { beforeEach, describe, expect, mock, test } from 'bun:test';

import type { DesktopHost, DesktopHostsConfig } from './desktopHosts';

let electronShell = true;
let runtimeKey = 'host:remote-a';
let apiBaseUrl = 'https://api.remote.example';
let bearerToken = '';
let relayActive = false;
let hostsConfig: DesktopHostsConfig | null = null;
let localClientToken = '';
const switchCalls: Array<Record<string, unknown>> = [];
const savedConfigs: DesktopHostsConfig[] = [];
const probedUrls: string[] = [];
let probeStatus: (url: string) => string = () => 'ok';
let candidatesPayload: unknown = null;

const remote: DesktopHost = {
  id: 'remote-a',
  label: 'Remote',
  url: 'https://remote.example',
  apiUrl: 'https://api.remote.example',
  clientToken: 'remembered-token',
};

mock.module('@/lib/desktop', () => ({
  isElectronShell: () => electronShell,
}));
mock.module('@/lib/desktopHosts', () => ({
  desktopHostsGet: async () => hostsConfig,
  desktopHostsSet: async (config: DesktopHostsConfig) => {
    savedConfigs.push(config);
  },
  desktopHostProbe: async (url: string) => {
    probedUrls.push(url);
    return { status: probeStatus(url), latencyMs: 1 };
  },
  desktopLocalClientTokenGet: async () => localClientToken,
  getDesktopHostApiUrl: (host: DesktopHost) => host.apiUrl || host.url,
  normalizeHostUrl: (value: string) => value.replace(/\/+$/, ''),
  locationMatchesHost: (left: string, right: string) => {
    try {
      return new URL(left).origin === new URL(right).origin;
    } catch {
      return false;
    }
  },
  redactSensitiveUrl: (value: string) => value,
}));
const authBaseCalls: string[] = [];
mock.module('@/lib/runtime-auth', () => ({
  getRuntimeBearerTokenSync: () => bearerToken,
  setRuntimeAuthApiBaseUrl: (value: string) => {
    authBaseCalls.push(value);
  },
}));
mock.module('@/lib/runtime-fetch', () => ({
  runtimeFetch: async () => (candidatesPayload
    ? { ok: true, json: async () => candidatesPayload }
    : null),
}));
mock.module('@/lib/runtime-switch', () => ({
  getRuntimeKey: () => runtimeKey,
  getRuntimeApiBaseUrl: () => apiBaseUrl,
  switchRuntimeEndpoint: (options: Record<string, unknown>) => {
    switchCalls.push(options);
    if (typeof options.runtimeKey === 'string') runtimeKey = options.runtimeKey;
    if (typeof options.apiBaseUrl === 'string') apiBaseUrl = options.apiBaseUrl;
    if (typeof options.clientToken === 'string') bearerToken = options.clientToken;
  },
}));
mock.module('@/lib/relay/runtime-tunnel', () => ({
  isRelayModeActive: () => relayActive,
}));

const { refreshDesktopHostCandidates, restoreDesktopRelayRuntime } = await import('./desktopRelayRestore');

describe('restoreDesktopRelayRuntime', () => {
  beforeEach(() => {
    electronShell = true;
    runtimeKey = 'host:remote-a';
    apiBaseUrl = 'https://api.remote.example';
    bearerToken = '';
    relayActive = false;
    localClientToken = '';
    switchCalls.length = 0;
    authBaseCalls.length = 0;
    hostsConfig = {
      hosts: [remote],
      defaultHostId: 'local',
      initialHostChoiceCompleted: true,
      localOrigin: 'http://127.0.0.1:3000',
    };
  });

  test('is a no-op outside Electron', async () => {
    electronShell = false;
    await restoreDesktopRelayRuntime();
    expect(switchCalls).toEqual([]);
  });

  test('reapplies the stored token when reload already hydrated the last host', async () => {
    await restoreDesktopRelayRuntime();
    expect(switchCalls).toEqual([{
      apiBaseUrl: 'https://api.remote.example',
      clientToken: 'remembered-token',
      requestHeaders: null,
      runtimeKey: 'host:remote-a',
      relay: undefined,
    }]);
  });

  test('does not switch again when the stored token is already active', async () => {
    bearerToken = 'remembered-token';
    await restoreDesktopRelayRuntime();
    expect(switchCalls).toEqual([]);
  });

  test('points URL tokens at a hydrated host that has no stored token', async () => {
    hostsConfig = { ...hostsConfig!, hosts: [{ ...remote, clientToken: undefined }] };
    await restoreDesktopRelayRuntime();
    // No bearer to install, so no switch; mints must still reach this host.
    expect(switchCalls).toEqual([]);
    expect(authBaseCalls).toEqual(['https://api.remote.example']);
  });

  test('reapplies the local client token for a hydrated local runtime', async () => {
    runtimeKey = 'local';
    apiBaseUrl = 'http://127.0.0.1:3000';
    localClientToken = 'local-token';
    await restoreDesktopRelayRuntime();
    expect(switchCalls).toEqual([{
      apiBaseUrl: 'http://127.0.0.1:3000',
      clientToken: 'local-token',
      runtimeKey: 'local',
    }]);
  });

  test('reopens the relay tunnel when reload hydrated a relay host on the window origin', async () => {
    const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
    const relayHost: DesktopHost = {
      id: 'relay-a',
      label: 'Relay',
      url: 'relay://srv_1',
      clientToken: 'relay-token',
      relay: {
        relayUrl: 'wss://relay.example/tunnel',
        serverId: 'srv_1',
        hostEncPubJwk: { kty: 'EC', crv: 'P-256', x: 'x', y: 'y' },
      },
    };
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        location: { origin: 'pichamber-ui://app' },
        setTimeout: (callback: () => void) => {
          callback();
          return 0;
        },
      },
    });
    try {
      runtimeKey = 'host:relay-a';
      apiBaseUrl = 'pichamber-ui://app';
      hostsConfig = {
        hosts: [relayHost],
        defaultHostId: 'local',
        initialHostChoiceCompleted: true,
        localOrigin: 'http://127.0.0.1:3000',
      };
      await restoreDesktopRelayRuntime();
      expect(switchCalls[0]).toEqual({
        apiBaseUrl: 'pichamber-ui://app',
        clientToken: 'relay-token',
        runtimeKey: 'host:relay-a',
        relay: relayHost.relay,
      });
    } finally {
      if (previousWindow) {
        Object.defineProperty(globalThis, 'window', previousWindow);
      } else {
        Reflect.deleteProperty(globalThis, 'window');
      }
    }
  });
});

describe('refreshDesktopHostCandidates', () => {
  const relayHost: DesktopHost = {
    id: 'relay-a',
    label: 'Relay',
    url: 'relay://srv_1',
    apiUrl: 'http://192.168.1.10:3000',
    clientToken: 'relay-token',
    relay: {
      relayUrl: 'wss://relay.example/tunnel',
      serverId: 'srv_1',
      hostEncPubJwk: { kty: 'EC', crv: 'P-256', x: 'x', y: 'y' },
    },
  };

  const savedApiUrl = () => savedConfigs.at(-1)?.hosts.find((entry) => entry.id === 'relay-a')?.apiUrl;

  beforeEach(() => {
    electronShell = true;
    runtimeKey = 'host:relay-a';
    switchCalls.length = 0;
    savedConfigs.length = 0;
    probedUrls.length = 0;
    probeStatus = () => 'ok';
    hostsConfig = {
      hosts: [relayHost],
      defaultHostId: 'relay-a',
      initialHostChoiceCompleted: true,
      localOrigin: 'http://127.0.0.1:3000',
    };
    candidatesPayload = {
      serverId: 'srv_1',
      candidates: [
        { type: 'tunnel', url: 'https://pichamber.example.com', priority: 5 },
        { type: 'lan', url: 'http://192.168.1.20:3000', priority: 10 },
      ],
    };
  });

  test('adopts a public URL that proves the host identity', async () => {
    await refreshDesktopHostCandidates('relay-a');
    expect(probedUrls).toEqual(['https://pichamber.example.com']);
    expect(savedApiUrl()).toBe('https://pichamber.example.com');
    expect(switchCalls[0]?.apiBaseUrl).toBe('https://pichamber.example.com');
  });

  test('falls through a public URL that does not answer to a working LAN address', async () => {
    probeStatus = (url) => (url.startsWith('https://') ? 'unreachable' : 'ok');
    await refreshDesktopHostCandidates('relay-a');
    expect(probedUrls).toEqual(['https://pichamber.example.com', 'http://192.168.1.20:3000']);
    expect(savedApiUrl()).toBe('http://192.168.1.20:3000');
    expect(switchCalls[0]?.apiBaseUrl).toBe('http://192.168.1.20:3000');
  });

  test('never saves an https address that did not answer', async () => {
    probeStatus = () => 'unreachable';
    candidatesPayload = {
      serverId: 'srv_1',
      candidates: [{ type: 'tunnel', url: 'https://pichamber.example.com', priority: 5 }],
    };
    await refreshDesktopHostCandidates('relay-a');
    expect(savedConfigs).toHaveLength(0);
    expect(switchCalls).toHaveLength(0);
  });

  test('still learns a moved LAN address when nothing answers', async () => {
    probeStatus = () => 'unreachable';
    candidatesPayload = {
      serverId: 'srv_1',
      candidates: [{ type: 'lan', url: 'http://192.168.1.20:3000', priority: 10 }],
    };
    await refreshDesktopHostCandidates('relay-a');
    expect(savedApiUrl()).toBe('http://192.168.1.20:3000');
    expect(switchCalls).toHaveLength(0);
  });

  test('ignores candidates from another server', async () => {
    candidatesPayload = { serverId: 'srv_other', candidates: [{ type: 'lan', url: 'http://10.0.0.5:3000' }] };
    await refreshDesktopHostCandidates('relay-a');
    expect(probedUrls).toHaveLength(0);
    expect(savedConfigs).toHaveLength(0);
  });
});
