import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { expect, test, vi } from 'vitest';

import { LOCAL, capture, freePort, useTempDataDir } from '../cli.test-kit.js';
import { EXIT_CODE } from './cli-errors.js';
import { resolveRelaunchUiAuth } from './cli-instance-auth.js';
import { getRunFiles } from './cli-process.js';
import { createServeCommand } from './commands-serve.js';

// Made up: the tests search files and output for it.
const PASSWORD = 'run-file-test-pass-7Q';
const authError = expect.objectContaining({ exitCode: EXIT_CODE.AUTH_CONFIG_ERROR });

useTempDataDir();

/** Runs `pichamber serve` with a server process that reports ready, and returns what it started, printed, and stored. */
const serve = async (options = {}, runtime = {}) => {
  const port = await freePort();
  const spawned = [];
  const command = createServeCommand({
    serverPath: '/app/server/index.js',
    resolveServerExecutable: () => ({ runtime: 'node', executable: '/mock/node' }),
    spawnFn: (executable, args, { env }) => {
      // Only PiChamber's own settings, so a failure never prints the shell's.
      const settings = Object.fromEntries(Object.entries(env).filter(([name]) => name.startsWith('PICHAMBER_')));
      spawned.push({ executable, args, env: settings });
      const child = Object.assign(new EventEmitter(), { pid: process.pid, connected: true, unref() {}, disconnect() {} });
      setImmediate(() => child.emit('message', { type: 'pichamber:ready', port }));
      return child;
    },
    ...runtime,
  });
  const { result, error, stdout, stderr } = await capture(() => command({ explicitPort: true, port, host: LOCAL, json: true, ...options }));
  const file = getRunFiles(port).instanceFilePath;
  const runFile = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  return { port, spawned, result, error, output: stdout + stderr, runFile, stored: JSON.parse(runFile) };
};

test('starts the server with the runtime that was found', async () => {
  const { port, spawned, result } = await serve({}, { resolveServerExecutable: () => ({ runtime: 'bun', executable: '/mock/bun' }) });
  expect(result).toBe(port);
  expect(spawned).toEqual([expect.objectContaining({ executable: '/mock/bun', args: ['/app/server/index.js', '--port', String(port), '--host', LOCAL] })]);
});

test.each([
  ['in the background, when no runtime is usable', {}, { resolveServerExecutable: () => { throw new Error('none usable'); } }, 'none usable'],
  // The CLI's own process becomes the server, so no other runtime can stand in.
  ['in the foreground, when its own runtime is too old', { foreground: true, json: false, quiet: true }, {
    assertCurrentRuntime: () => { throw new Error('too old'); },
    resolveServerExecutable: () => { throw new Error('must not look for another'); },
  }, 'too old'],
])('starts nothing %s', async (_name, options, runtime, message) => {
  const { error, spawned, runFile } = await serve(options, runtime);
  expect(error.message).toBe(message);
  expect([spawned, runFile]).toEqual([[], null]);
});

test('passes the password to the server only, and stores a verifier and a CLI token', async () => {
  const { spawned: [{ args, env }], output, runFile, stored } = await serve({ uiPassword: PASSWORD });
  expect(stored).toMatchObject({
    hasUiPassword: true, uiPasswordVerifier: expect.stringMatching(/^scrypt1\$/), cliToken: expect.stringMatching(/^oc_cli_/),
  });
  expect(env).toMatchObject({ PICHAMBER_UI_PASSWORD: PASSWORD, PICHAMBER_CLI_TOKEN: stored.cliToken });
  expect(env.PICHAMBER_UI_PASSWORD_VERIFIER).toBeUndefined();
  expect(runFile).not.toContain(PASSWORD);
  for (const shown of [output, args.join(' ')]) {
    for (const secret of [PASSWORD, stored.cliToken, stored.uiPasswordVerifier]) expect(shown).not.toContain(secret);
  }
});

test('a password it made up is shown, also when another command starts the server', async () => {
  const { spawned: [{ env }], output } = await serve({ explicitUiPassword: true, json: false, quiet: true, silent: true });
  expect(env.PICHAMBER_UI_PASSWORD).toMatch(/^\S{12,}$/);
  expect(output).toContain(`Generated UI password: ${env.PICHAMBER_UI_PASSWORD}\n`);
});

test('starts again from the stored verifier, whatever password the shell has', async () => {
  const first = await serve({ uiPassword: PASSWORD });
  vi.stubEnv('PICHAMBER_UI_PASSWORD', 'inherited-shell-password');
  const { spawned: [{ env }], stored, runFile } = await serve(resolveRelaunchUiAuth(first.stored));
  expect(env.PICHAMBER_UI_PASSWORD).toBeUndefined();
  expect(env.PICHAMBER_UI_PASSWORD_VERIFIER).toBe(first.stored.uiPasswordVerifier);
  expect(stored).toMatchObject({ hasUiPassword: true, uiPasswordVerifier: first.stored.uiPasswordVerifier });
  expect(stored.cliToken).not.toBe(first.stored.cliToken);
  expect(runFile).not.toContain('inherited-shell-password');
});

test('a server without a password says so and stores no verifier', async () => {
  const { output, stored } = await serve();
  expect(output).toContain('UI_PASSWORD_MISSING');
  expect(stored).toMatchObject({ hasUiPassword: false, cliToken: expect.stringMatching(/^oc_cli_/) });
  expect(stored.uiPasswordVerifier).toBeUndefined();
});

test.each([
  ['a broken verifier', { uiPasswordVerifier: 'scrypt1$not-valid' }],
  ['no password on the network', { host: '0.0.0.0' }],
  ['no password on Tailscale Funnel', { tailscale: true, public: true }],
])('does not start with %s', async (_name, options) => {
  const { error, spawned } = await serve(options);
  expect(error).toEqual(authError);
  expect(spawned).toEqual([]);
});
