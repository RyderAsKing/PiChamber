import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { appPage, isExtensionPage, messagePage } from './page.js';

const html = readFileSync(new URL('../../web/vscode.html', import.meta.url), 'utf8');

test("PiChamber's web build has the page this extension looks for", () => {
  assert.ok(isExtensionPage(html));
  assert.ok(!isExtensionPage(readFileSync(new URL('../../web/index.html', import.meta.url), 'utf8')));
});

test('hands the page its server, token and folder, whatever they contain', () => {
  const view = { view: 'chat', directory: '/work/$& </script><script>alert(1)</script>' };
  const page = appPage(html, { server: 'http://127.0.0.1:3000', token: 'token-1', view });
  const [, script] = page.match(/<script>(Object\.assign\(window, .*?\);)<\/script>/);
  const window = {};
  new Function('window', script)(window);
  assert.deepEqual(window.__PICHAMBER_VSCODE__, view);
  assert.equal(window.__PICHAMBER_CLIENT_TOKEN__, 'token-1');
  assert.ok(page.includes('<base href="http://127.0.0.1:3000/" />'));
});

test('lets the page load and connect to its own server only', () => {
  const page = appPage(html, { server: 'https://pi.example.com', view: {} });
  const [, policy] = page.match(/Content-Security-Policy" content="([^"]*)"/);
  const rules = Object.fromEntries(policy.replaceAll('&#39;', "'").split('; ').map((rule) => rule.split(/ (.*)/)));
  assert.equal(rules['default-src'], "'none'");
  assert.match(rules['script-src'], /^https:\/\/pi\.example\.com '/);
  assert.match(rules['connect-src'], /^https:\/\/pi\.example\.com wss:\/\/pi\.example\.com /);
});

test('shows a message as text', () => {
  const page = messagePage('<img src=x>', { command: 'pichamber.reconnect', label: 'Reconnect' });
  assert.ok(page.includes('&#60;img src=x&#62;'));
  assert.ok(page.includes('href="command:pichamber.reconnect"'));
});
