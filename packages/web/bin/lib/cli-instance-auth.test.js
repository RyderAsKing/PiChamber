import express from 'express';
import { expect, test } from 'vitest';

import { createUiAuth } from '../../server/lib/ui-auth/ui-auth.js';
import { request, serve } from '../../server/lib/http.test-kit.js';
import { LOCAL, recordRun, startServer, useTempDataDir } from '../cli.test-kit.js';
import { EXIT_CODE } from './cli-errors.js';
import { requestJson, requestServerShutdown } from './cli-http.js';
import { createInstanceAuth, resolveRelaunchUiAuth } from './cli-instance-auth.js';

const PASSWORD = 'run-file-test-pass-7Q';
const TOKEN = 'oc_cli_made-up';

useTempDataDir();

test('a server started from the verifier takes the same password and no other', async () => {
  const auth = createUiAuth({ passwordVerifier: createInstanceAuth({ uiPassword: PASSWORD }).uiPasswordVerifier });
  const url = await serve(express().use(express.json()).post('/auth/session', auth.handleSessionCreate));
  try {
    const login = async (password) => (await request(`${url}/auth/session`, { method: 'POST', body: { password } })).status;
    expect(await login(PASSWORD)).toBe(200);
    expect(await login('wrong-password')).toBe(401);
  } finally {
    auth.dispose();
  }
});

test('what a server is started again with', () => {
  const { uiPasswordVerifier } = createInstanceAuth({ uiPassword: PASSWORD });
  const cases = [
    // [the run file, the options, the result]
    [{ hasUiPassword: true, uiPasswordVerifier }, { explicitUiPassword: true, uiPassword: 'new' }, { uiPassword: 'new' }],
    [{ hasUiPassword: true, uiPasswordVerifier }, { uiPassword: 'from-env' }, { uiPasswordVerifier }],
    // Run files of older versions hold the password itself.
    [{ hasUiPassword: true, uiPassword: PASSWORD }, {}, { uiPassword: PASSWORD }],
    [{ hasUiPassword: true }, { uiPassword: 'from-env' }, { uiPassword: 'from-env' }],
    [{ hasUiPassword: false }, {}, {}],
  ];
  expect(cases.map(([stored, options]) => [stored, options, resolveRelaunchUiAuth(stored, options)])).toEqual(cases);
  // Never without the password it had.
  expect(() => resolveRelaunchUiAuth({ hasUiPassword: true, uiPasswordVerifier: 'corrupt' }, {}, { port: 4321 }))
    .toThrow(expect.objectContaining({ exitCode: EXIT_CODE.AUTH_CONFIG_ERROR, message: expect.stringMatching(/^Port 4321 is password-protected/) }));
});

const STATUS = 'GET /api/pichamber/tailscale/status';
const LOGIN = 'POST /auth/session';

test.each([
  ['the stored token', { cliToken: TOKEN }, {}, 200, [STATUS, `${STATUS} with Bearer ${TOKEN}`]],
  ['an older run file\'s password', { uiPassword: PASSWORD }, {}, 200, [STATUS, LOGIN, STATUS]],
  ['the password, when the token is stale', { cliToken: 'stale', uiPassword: PASSWORD }, {}, 200, [STATUS, `${STATUS} with Bearer stale`, LOGIN, STATUS]],
  ['--ui-password instead of the token', { cliToken: TOKEN }, { uiPassword: 'typed', explicitUiPassword: true }, 401, [STATUS, LOGIN]],
  ['nothing it does not have', {}, {}, 401, [STATUS]],
])('a refused request is sent again with %s', async (_name, run, options, status, seen) => {
  const server = await startServer({ password: PASSWORD, cliToken: TOKEN });
  await recordRun(server.port, { hasUiPassword: true, ...run });
  const { response } = await requestJson(server.port, '/api/pichamber/tailscale/status', options);
  expect(response.status).toBe(status);
  expect(server.seen).toEqual(seen);
});

const SHUTDOWN = 'POST /api/system/shutdown';

test.each([
  ['an open server, which never sees the token', {}, { cliToken: TOKEN }, true, [SHUTDOWN]],
  ['a protected server, with the token', { cliToken: TOKEN }, { cliToken: TOKEN }, true, [SHUTDOWN, `${SHUTDOWN} with Bearer ${TOKEN}`]],
  // Refused, so the caller stops the process by signal.
  ['a protected server, without a token', { password: PASSWORD }, { uiPassword: PASSWORD }, false, [SHUTDOWN]],
  ['a protected server, with a stale token', { cliToken: TOKEN }, { cliToken: 'stale' }, false, [SHUTDOWN, `${SHUTDOWN} with Bearer stale`]],
])('asks %s to shut down', async (_name, options, run, stopped, seen) => {
  const server = await startServer(options);
  await recordRun(server.port, run);
  expect(await requestServerShutdown(server.port, LOCAL)).toBe(stopped);
  expect([server.stopped(), server.seen]).toEqual([stopped, seen]);
});
