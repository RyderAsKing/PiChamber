import assert from 'node:assert/strict';
import test from 'node:test';

import { defaultRemoteHost, hostRuntime, normalizeHostUrl, sameOrigin, sanitizeHosts, withoutCredentials } from './host-records.mjs';

test('keeps usable hosts and their credentials', () => {
  const hosts = sanitizeHosts([
    { id: 'direct', url: 'https://remote.example#x', apiUrl: 'https://api.remote.example', clientToken: ' token ', requestHeaders: { 'X-Test': 'ok', Authorization: 'no' } },
    // Saved by a version with a relay: its address and who it is stay.
    { id: 'relayed', label: 'Relayed', url: 'http://10.0.0.2:3000', relay: { serverId: 'server-1' } },
    { id: 'relay-only', url: 'relay://server-1', relay: { serverId: 'server-1' } },
    { id: 'local', url: 'https://reserved.example' },
    { id: 'script', url: 'javascript:alert(1)' },
    { url: 'https://no-id.example' },
    null,
  ]);
  assert.deepEqual(hosts.map((host) => host.id), ['direct', 'relayed']);

  const [direct, relayed] = hosts;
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
  assert.deepEqual(relayed, {
    id: 'relayed',
    label: 'Relayed',
    url: 'http://10.0.0.2:3000/',
    apiUrl: 'http://10.0.0.2:3000/',
    serverId: 'server-1',
  });
});

test('only real origins match', () => {
  assert.equal(normalizeHostUrl('file:///etc/passwd'), null);
  assert.equal(sameOrigin('https://a.example/x', 'https://a.example/y'), true);
  assert.equal(sameOrigin('https://a.example', 'http://a.example'), false);
  assert.equal(sameOrigin('pichamber-ui://app/', 'data:text/html,x'), false);
  assert.equal(sameOrigin('', undefined), false);
});
