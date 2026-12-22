import { expect, test } from 'vitest';

import { parseServeCliOptions } from './cli-options.js';

const parse = (argv, env = {}) => parseServeCliOptions({
  argv, env, defaultPort: 3000, cloudflareProvider: 'cloudflare', managedLocalMode: 'managed-local',
});

test.each([
  ['nothing given leaves the public URL to PICHAMBER_PUBLIC_URL', [], {}, { port: 3000, uiPassword: null, apiOnly: false, publicUrl: undefined }],
  ['a public URL is trimmed', ['--public-url', ' https://pichamber.example.com '], {}, { publicUrl: 'https://pichamber.example.com' }],
  ['a public URL after =', ['--public-url=https://pichamber.example.com'], {}, { publicUrl: 'https://pichamber.example.com' }],
  // Blank, which startup rejects, rather than unset.
  ['--public-url without a value is blank', ['--public-url'], {}, { publicUrl: '' }],
  ['--public-url before another flag is blank', ['--public-url', '--port', '4000'], {}, { publicUrl: '', port: 4000 }],
  ['--public-url= is blank', ['--public-url='], {}, { publicUrl: '' }],
  ['a port that is not a number is the default', ['--port', 'abc'], {}, { port: 3000 }],
  ['flags win over the environment', ['--host=0.0.0.0', '--ui-password', 'typed', '--tunnel-mode', 'managed-remote'],
    { PICHAMBER_UI_PASSWORD: 'from-env', PICHAMBER_TUNNEL_MODE: 'managed-local', PICHAMBER_API_ONLY: '1' },
    { host: '0.0.0.0', uiPassword: 'typed', tunnelMode: 'managed-remote', apiOnly: true }],
  ['the environment alone', [], { PICHAMBER_UI_PASSWORD: 'from-env', PICHAMBER_TUNNEL_HOSTNAME: 'box.example.com', PICHAMBER_TUNNEL_CONFIG: ' ' },
    { uiPassword: 'from-env', tunnelHostname: 'box.example.com', tunnelConfigPath: null }],
  ['--tunnel means a local Cloudflare config', ['--tunnel', '/etc/tunnel.yml'], {},
    { tunnelProvider: 'cloudflare', tunnelMode: 'managed-local', tunnelConfigPath: '/etc/tunnel.yml' }],
])('%s', (_name, argv, env, expected) => {
  expect({ publicUrl: undefined, ...parse(argv, env) }).toMatchObject(expected);
});
