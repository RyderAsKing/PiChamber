import { describe, expect, it } from 'vitest';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import { EXIT_CODE, TunnelCliError } from './cli-errors.js';
import { createInstanceAuth, resolveRelaunchUiAuth } from './cli-instance-auth.js';
import { requestJson, requestServerShutdown } from './cli-http.js';
import { getInstanceFilePath, readInstanceOptions } from './cli-process.js';

// Never a real password: these tests check that it stays out of files and
// output, so they search for this marker.
const TEST_PASSWORD = 'run-file-test-pass-7Q';

async function withTempPiChamberDataDir(fn) {
  const previous = process.env.PICHAMBER_DATA_DIR;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pichamber-instance-auth-test-'));
  process.env.PICHAMBER_DATA_DIR = dir;
  try {
    return await fn(dir);
  } finally {
    if (typeof previous === 'string') {
      process.env.PICHAMBER_DATA_DIR = previous;
    } else {
      delete process.env.PICHAMBER_DATA_DIR;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function allocateLoopbackPort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function createReadyChild(pid, readyPort) {
  const handlers = new Map();
  const child = {
    pid,
    connected: true,
    disconnect() {
      child.connected = false;
    },
    unref() {},
    on(event, callback) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(callback);
      return child;
    },
  };
  setTimeout(() => {
    for (const callback of handlers.get('message') || []) {
      callback({ type: 'pichamber:ready', port: readyPort });
    }
  }, 10);
  return child;
}

async function captureOutput(fn) {
  const originalStdout = process.stdout.write;
  const originalStderr = process.stderr.write;
  let output = '';
  const capture = (chunk, encoding, callback) => {
    output += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    if (typeof encoding === 'function') encoding();
    if (typeof callback === 'function') callback();
    return true;
  };
  process.stdout.write = capture;
  process.stderr.write = capture;
  try {
    const result = await fn();
    return { output, result };
  } finally {
    process.stdout.write = originalStdout;
    process.stderr.write = originalStderr;
  }
}

async function serveWithMockSpawn(serveOptions) {
  const { createServeCommand } = await import('./commands-serve.js');
  const port = await allocateLoopbackPort();
  const spawned = [];
  const serve = createServeCommand({
    serverPath: path.join(os.tmpdir(), 'fake-server-index.js'),
    resolveServerExecutable: () => ({ runtime: 'node', executable: '/mock/node' }),
    spawnFn: (bin, args, options) => {
      spawned.push({ args, env: options.env });
      return createReadyChild(process.pid, port);
    },
    setForegroundServerActive() {},
    setForegroundShutdown() {},
  });
  const { output } = await captureOutput(() => serve({
    explicitPort: true,
    port,
    host: '127.0.0.1',
    json: true,
    ...serveOptions,
  }));
  const runFile = fs.readFileSync(await getInstanceFilePath(port), 'utf8');
  return { port, spawned, output, runFile, stored: JSON.parse(runFile) };
}

describe('instance run file credentials', () => {
  it('stores a verifier and a CLI token, never the password, and prints neither', async () => {
    await withTempPiChamberDataDir(async () => {
      const { spawned, output, runFile, stored } = await serveWithMockSpawn({ uiPassword: TEST_PASSWORD });

      expect(runFile).not.toContain(TEST_PASSWORD);
      expect(stored.uiPassword).toBeUndefined();
      expect(stored.hasUiPassword).toBe(true);
      expect(stored.uiPasswordVerifier).toMatch(/^scrypt1\$/);
      expect(stored.cliToken).toMatch(/^oc_cli_/);

      expect(output).not.toContain(TEST_PASSWORD);
      expect(output).not.toContain(stored.cliToken);
      expect(output).not.toContain(stored.uiPasswordVerifier);

      // Token and password reach the server through its environment only.
      expect(spawned).toHaveLength(1);
      expect(spawned[0].args.join(' ')).not.toContain(stored.cliToken);
      expect(spawned[0].args.join(' ')).not.toContain(TEST_PASSWORD);
      expect(spawned[0].env.PICHAMBER_CLI_TOKEN).toBe(stored.cliToken);
      expect(spawned[0].env.PICHAMBER_UI_PASSWORD).toBe(TEST_PASSWORD);
      expect(spawned[0].env.PICHAMBER_UI_PASSWORD_VERIFIER).toBeUndefined();
    });
  });

  it('relaunches from the stored verifier with no password in the environment or run file', async () => {
    await withTempPiChamberDataDir(async () => {
      const first = await serveWithMockSpawn({ uiPassword: TEST_PASSWORD });
      const relaunchAuth = resolveRelaunchUiAuth(first.stored, {}, { port: first.port });
      expect(relaunchAuth).toEqual({ uiPasswordVerifier: first.stored.uiPasswordVerifier });

      const previousEnvPassword = process.env.PICHAMBER_UI_PASSWORD;
      process.env.PICHAMBER_UI_PASSWORD = 'inherited-shell-password';
      let second;
      try {
        second = await serveWithMockSpawn(relaunchAuth);
      } finally {
        if (previousEnvPassword === undefined) delete process.env.PICHAMBER_UI_PASSWORD;
        else process.env.PICHAMBER_UI_PASSWORD = previousEnvPassword;
      }

      expect(second.spawned[0].env.PICHAMBER_UI_PASSWORD).toBeUndefined();
      expect(second.spawned[0].env.PICHAMBER_UI_PASSWORD_VERIFIER).toBe(first.stored.uiPasswordVerifier);
      expect(second.stored.uiPasswordVerifier).toBe(first.stored.uiPasswordVerifier);
      expect(second.stored.hasUiPassword).toBe(true);
      expect(second.stored.cliToken).not.toBe(first.stored.cliToken);
      expect(second.runFile).not.toContain(TEST_PASSWORD);
    });
  });

  it('keeps the password working and wrong passwords failing on a server relaunched from the verifier', async () => {
    await withTempPiChamberDataDir(async () => {
      const auth = createInstanceAuth({ uiPassword: TEST_PASSWORD });
      const { createUiAuth } = await import('../../server/lib/ui-auth/ui-auth.js');
      const server = createUiAuth({ passwordVerifier: auth.uiPasswordVerifier });
      const login = async (password) => {
        let statusCode = 200;
        let body = null;
        const res = {
          status(code) { statusCode = code; return this; },
          json(payload) { body = payload; return this; },
          setHeader() { return this; },
        };
        await server.handleSessionCreate({ method: 'POST', headers: {}, socket: { remoteAddress: '127.0.0.1' }, body: { password } }, res);
        return { statusCode, body };
      };
      try {
        expect((await login(TEST_PASSWORD)).body?.authenticated).toBe(true);
        expect((await login('wrong-password')).statusCode).toBe(401);
      } finally {
        server.dispose();
      }
    });
  });

  it('writes no verifier for an instance without a password', async () => {
    await withTempPiChamberDataDir(async () => {
      const previousEnvPassword = process.env.PICHAMBER_UI_PASSWORD;
      delete process.env.PICHAMBER_UI_PASSWORD;
      try {
        const { stored, spawned } = await serveWithMockSpawn({ suppressUiPasswordWarning: true });
        expect(stored.hasUiPassword).toBe(false);
        expect(stored.uiPasswordVerifier).toBeUndefined();
        expect(stored.cliToken).toMatch(/^oc_cli_/);
        expect(spawned[0].env.PICHAMBER_UI_PASSWORD).toBeUndefined();
      } finally {
        if (previousEnvPassword !== undefined) process.env.PICHAMBER_UI_PASSWORD = previousEnvPassword;
      }
    });
  });

  it('refuses a malformed verifier instead of starting without a password', async () => {
    await withTempPiChamberDataDir(async () => {
      await expect(serveWithMockSpawn({ uiPasswordVerifier: 'scrypt1$not-valid' })).rejects.toMatchObject({
        exitCode: EXIT_CODE.AUTH_CONFIG_ERROR,
      });
    });
  });
});

describe('relaunch UI auth resolution', () => {
  const verifier = createInstanceAuth({ uiPassword: TEST_PASSWORD }).uiPasswordVerifier;

  it('lets an explicit --ui-password win over the stored verifier', () => {
    expect(resolveRelaunchUiAuth(
      { hasUiPassword: true, uiPasswordVerifier: verifier },
      { explicitUiPassword: true, uiPassword: 'new-explicit' },
    )).toEqual({ uiPassword: 'new-explicit' });
  });

  it('reads a legacy run file with a plain-text password', () => {
    expect(resolveRelaunchUiAuth({ uiPassword: TEST_PASSWORD, hasUiPassword: true }, {})).toEqual({ uiPassword: TEST_PASSWORD });
  });

  it('falls back to PICHAMBER_UI_PASSWORD for a protected instance without a verifier', () => {
    expect(resolveRelaunchUiAuth({ hasUiPassword: true }, { uiPassword: 'from-env' })).toEqual({ uiPassword: 'from-env' });
  });

  it('fails closed when a protected instance has neither a verifier nor a password', () => {
    let error = null;
    try {
      resolveRelaunchUiAuth({ hasUiPassword: true, uiPasswordVerifier: 'corrupt' }, {}, { port: 4321 });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(TunnelCliError);
    expect(error.exitCode).toBe(EXIT_CODE.AUTH_CONFIG_ERROR);
    expect(error.message).toMatch(/Port 4321 is password-protected/);
  });

  it('relaunches an unprotected instance without a password', () => {
    expect(resolveRelaunchUiAuth({ hasUiPassword: false }, {})).toEqual({});
  });
});

describe('CLI login with the run file', () => {
  const unauthorized = () => ({
    ok: false,
    status: 401,
    json: async () => ({ error: 'UI authentication required', locked: true }),
  });
  const ok = (body) => ({ ok: true, status: 200, json: async () => body });

  async function withMockFetch(handler, fn) {
    const originalFetch = globalThis.fetch;
    const calls = [];
    globalThis.fetch = async (url, options = {}) => {
      calls.push({ path: new URL(String(url)).pathname, headers: options.headers || {}, body: options.body });
      return handler(String(url), options);
    };
    try {
      return await fn(calls);
    } finally {
      globalThis.fetch = originalFetch;
    }
  }

  it('retries with the stored CLI token and never sends a password', async () => {
    await withTempPiChamberDataDir(async () => {
      const port = 45679;
      fs.writeFileSync(await getInstanceFilePath(port), JSON.stringify({ port, hasUiPassword: true, cliToken: 'oc_cli_stored' }));
      await withMockFetch(
        (url, options) => (options.headers?.Authorization === 'Bearer oc_cli_stored' ? ok({ ok: true }) : unauthorized()),
        async (calls) => {
          const { response, body } = await requestJson(port, '/api/pichamber/tailscale/status');
          expect(response.ok).toBe(true);
          expect(body).toEqual({ ok: true });
          expect(calls.map((call) => call.path)).toEqual(['/api/pichamber/tailscale/status', '/api/pichamber/tailscale/status']);
          expect(calls.some((call) => call.path === '/auth/session')).toBe(false);
        },
      );
    });
  });

  it('logs in with a legacy run file password when the instance predates the token', async () => {
    await withTempPiChamberDataDir(async () => {
      const port = 45680;
      fs.writeFileSync(await getInstanceFilePath(port), JSON.stringify({ port, uiPassword: TEST_PASSWORD, hasUiPassword: true }));
      expect(readInstanceOptions(await getInstanceFilePath(port)).uiPassword).toBe(TEST_PASSWORD);
      await withMockFetch(
        (url, options) => {
          if (url.endsWith('/auth/session')) {
            return {
              ok: true,
              status: 200,
              headers: { get: (name) => (name.toLowerCase() === 'set-cookie' ? 'oc_ui_session=legacy; Path=/' : null) },
              json: async () => ({ authenticated: true }),
            };
          }
          return options.headers?.Cookie === 'oc_ui_session=legacy' ? ok({ ok: true }) : unauthorized();
        },
        async (calls) => {
          const { response } = await requestJson(port, '/api/pichamber/tailscale/status');
          expect(response.ok).toBe(true);
          expect(calls.map((call) => call.path)).toEqual([
            '/api/pichamber/tailscale/status',
            '/auth/session',
            '/api/pichamber/tailscale/status',
          ]);
        },
      );
    });
  });

  it('uses an explicit --ui-password instead of the stored token', async () => {
    await withTempPiChamberDataDir(async () => {
      const port = 45681;
      fs.writeFileSync(await getInstanceFilePath(port), JSON.stringify({ port, hasUiPassword: true, cliToken: 'oc_cli_stored' }));
      await withMockFetch(
        (url) => (url.endsWith('/auth/session') ? unauthorized() : unauthorized()),
        async (calls) => {
          await requestJson(port, '/api/pichamber/tailscale/status', { uiPassword: 'explicit', explicitUiPassword: true });
          expect(calls.some((call) => call.headers.Authorization === 'Bearer oc_cli_stored')).toBe(false);
          expect(calls.map((call) => call.path)).toContain('/auth/session');
        },
      );
    });
  });

  it('shuts down a protected instance with the stored token, only after a 401', async () => {
    await withTempPiChamberDataDir(async () => {
      const port = 45682;
      fs.writeFileSync(await getInstanceFilePath(port), JSON.stringify({ port, hasUiPassword: true, cliToken: 'oc_cli_stored' }));
      await withMockFetch(
        (url, options) => (options.headers?.Authorization === 'Bearer oc_cli_stored' ? ok({ ok: true }) : unauthorized()),
        async (calls) => {
          expect(await requestServerShutdown(port, '127.0.0.1')).toBe(true);
          expect(calls.map((call) => [call.path, call.headers.Authorization])).toEqual([
            ['/api/system/shutdown', undefined],
            ['/api/system/shutdown', 'Bearer oc_cli_stored'],
          ]);
        },
      );
      // An unprotected server never sees the token.
      await withMockFetch(() => ok({ ok: true }), async (calls) => {
        expect(await requestServerShutdown(port, '127.0.0.1')).toBe(true);
        expect(calls.map((call) => call.headers.Authorization)).toEqual([undefined]);
      });
    });
  });

  it('reports a refused shutdown so the caller stops the process by signal', async () => {
    await withTempPiChamberDataDir(async () => {
      const port = 45683;
      fs.writeFileSync(await getInstanceFilePath(port), JSON.stringify({ port, uiPassword: TEST_PASSWORD, hasUiPassword: true }));
      await withMockFetch(() => unauthorized(), async (calls) => {
        expect(await requestServerShutdown(port, '127.0.0.1')).toBe(false);
        expect(calls).toHaveLength(1);
      });
      fs.writeFileSync(await getInstanceFilePath(port), JSON.stringify({ port, hasUiPassword: true, cliToken: 'oc_cli_stale' }));
      await withMockFetch(() => unauthorized(), async (calls) => {
        expect(await requestServerShutdown(port, '127.0.0.1')).toBe(false);
        expect(calls).toHaveLength(2);
      });
    });
  });
});
