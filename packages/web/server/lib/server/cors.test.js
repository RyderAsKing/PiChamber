import { expect, test } from 'vitest';

import { applyUiCorsHeaders } from './cors.js';

const answer = (origin, { method = 'OPTIONS', asks } = {}) => {
  const headers = {};
  const ended = applyUiCorsHeaders(
    { method, headers: { origin, 'access-control-request-headers': asks } },
    { setHeader: (name, value) => { headers[name] = value; } },
  );
  return { ended, headers };
};

const DEFAULT_HEADERS = 'Content-Type,Authorization,Accept,X-Requested-With,Cache-Control,'
  + 'x-pichamber-directory,x-pichamber-filename,x-pichamber-mime';

test.each([
  'pichamber-ui://app', 'capacitor://localhost', 'https://localhost', 'http://localhost', 'http://127.0.0.1:57123',
  'vscode-webview://1f0c9a7e4b2d4c5e',
])('answers a preflight from the app at %s', (origin) => {
  expect(answer(origin)).toEqual({
    ended: true,
    headers: expect.objectContaining({
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Credentials': 'true',
      'Access-Control-Expose-Headers': 'x-pichamber-file-revision,x-pichamber-file-exists,x-pichamber-extra-folder',
      Vary: 'Origin',
    }),
  });
  expect(answer(origin, { method: 'GET' }).ended).toBe(false);
});

test.each([undefined, 'https://example.test', 'http://127.0.0.1.example.test:80', 'http://localhost:80.example.test', 'https://vscode-webview.example.test', 'vscode-webview://a.example.test/'])(
  'gives a page at %s nothing', (origin) => {
    expect(answer(origin)).toEqual({ ended: false, headers: {} });
  },
);

test.each([
  [undefined, DEFAULT_HEADERS],
  ['x-evil', DEFAULT_HEADERS],
  ['x-evil, Authorization', 'Authorization'],
  ['x-pichamber-directory,x-pichamber-filename,x-pichamber-mime,authorization', 'x-pichamber-directory,x-pichamber-filename,x-pichamber-mime,authorization'],
])('a request to send %s may send %s', (asks, allowed) => {
  expect(answer('pichamber-ui://app', { asks }).headers['Access-Control-Allow-Headers']).toBe(allowed);
});
