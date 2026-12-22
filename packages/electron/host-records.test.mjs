import assert from 'node:assert/strict';
import test from 'node:test';

import { defaultRemoteHost, hostRuntime, hostWindowRuntime, normalizeHostUrl, sameOrigin, sanitizeHosts, withoutCredentials } from './host-records.mjs';

const relay = { relayUrl: 'wss://relay.example', serverId: 'server-1', hostEncPubJwk: { kty: 'EC', crv: 'P-256', x: 'x' } };

test('keeps usable hosts and their credentials', () => {
  const hosts = sanitizeHosts([
    { id: 'direct', url: 'https://remote.example#x', apiUrl: 'https://api.remote.example', clientToken: ' token ', requestHeaders: { 'X-Test': 'ok', Authorization: 'no' } },
    { id: 'away', label: 'Away', relay },
    { id: 'both', url: 'http://10.0.0.2:3000', relay },
    { id: 'local', url: 'https://reserved.example' },
    { id: 'script', url: 'javascript:alert(1)' },
    { id: 'broken-relay', relay: { ...relay, relayUrl: 'https://relay.example' } },
    { url: 'https://no-id.example' },
    null,
  ]);
  assert.deepEqual(hosts.map((host) => host.id), ['direct', 'away', 'both']);

  const [direct, away, both] = hosts;
  assert.equal(defaultRemoteHost({ hosts, defaultHostId: 'direct' }), direct);
  assert.equal(defaultRemoteHost({ hosts, defaultHostId: 'local' }), undefined);
  assert.deepEqual(hostRuntime(direct), {
    apiBaseUrl: 'https://api.remote.example/',
    clientToken: 'token',
    requestHeaders: { 'X-Test': 'ok' },
  });
  assert.deepEqual(withoutCredentials(direct), {
    id: 'direct',
    label: 'https://remote.example/',
    url: 'https://remote.example/',
    apiUrl: 'https://api.remote.example/',
  });
  assert.equal(hostRuntime(away).apiBaseUrl, '');
  // A relay leg leaves the transport to the renderer even when a direct one exists.
  assert.equal(hostWindowRuntime(both).apiBaseUrl, '');
  assert.equal(hostWindowRuntime(both).relayHostId, 'both');
});

test('only real origins match', () => {
  assert.equal(normalizeHostUrl('file:///etc/passwd'), null);
  assert.equal(sameOrigin('https://a.example/x', 'https://a.example/y'), true);
  assert.equal(sameOrigin('https://a.example', 'http://a.example'), false);
  assert.equal(sameOrigin('pichamber-ui://app/', 'data:text/html,x'), false);
  assert.equal(sameOrigin('', undefined), false);
});
