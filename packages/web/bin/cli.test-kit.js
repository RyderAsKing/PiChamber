import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createServer } from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, vi } from 'vitest';

import { afterTest } from '../server/lib/http.test-kit.js';
import { getRunFiles } from './lib/cli-process.js';

// Shared by the CLI tests: a throwaway data directory, what a command prints,
// and a server the CLI can find, sign in to, and stop.

export const LOCAL = '127.0.0.1';

const SERVER_SETTINGS = [
  'PICHAMBER_PUBLIC_URL', 'PICHAMBER_UI_PASSWORD', 'PICHAMBER_UI_PASSWORD_VERIFIER', 'PICHAMBER_HOST',
  'PICHAMBER_ALLOW_UNAUTHENTICATED_LAN', 'PICHAMBER_RELAY_URL', 'PICHAMBER_DEPLOYMENT_KIND',
];

/** Gives each test its own data directory, and none of the caller's settings. Returns a reader of its path. */
export const useTempDataDir = () => {
  let dataDir;
  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pichamber-cli-'));
    afterTest(() => {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
      fs.rmSync(dataDir, { recursive: true, force: true });
    });
    vi.stubEnv('PICHAMBER_DATA_DIR', dataDir);
    for (const name of SERVER_SETTINGS) vi.stubEnv(name, undefined);
  });
  return () => dataDir;
};

/** Runs a command and returns what it printed, with its result or the error it threw. */
export const capture = async (run, { onPrint = () => {} } = {}) => {
  const printed = { stdout: '', stderr: '' };
  const spies = Object.keys(printed).map((stream) => vi.spyOn(process[stream], 'write').mockImplementation((chunk) => {
    onPrint();
    printed[stream] += chunk;
    return true;
  }));
  try {
    return { result: await run(), ...printed };
  } catch (error) {
    return { error, ...printed };
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
};

/** What a `--json` command prints, parsed. */
export const jsonFrom = async (run) => {
  const { error, stdout } = await capture(run);
  if (error) throw error;
  return JSON.parse(stdout);
};

const listen = async (server, host = LOCAL) => {
  await new Promise((resolve) => server.listen(0, host, resolve));
  return server.address().port;
};

export const freePort = async () => {
  const server = net.createServer();
  const port = await listen(server);
  await new Promise((resolve) => server.close(resolve));
  return port;
};

/**
 * A running PiChamber as the CLI sees one: its info, sign-in, and shutdown
 * routes. `routes` maps `METHOD /path` to a JSON answer; any other request is
 * answered `{ ok: true }`. `seen` lists the requests, with the token each sent.
 */
export const startServer = async ({ runtime = 'web', pid = null, password, cliToken, routes = {}, host } = {}) => {
  const seen = [];
  let stopped = false;
  const signedIn = ({ cookie, authorization }) => (!password && !cliToken)
    || cookie?.includes('oc_ui_session=signed-in')
    || (Boolean(cliToken) && authorization === `Bearer ${cliToken}`);
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const { authorization } = req.headers;
      seen.push(`${req.method} ${req.url}${authorization ? ` with ${authorization}` : ''}`);
      const send = (status, payload, headers = {}) => {
        res.writeHead(status, { 'content-type': 'application/json', connection: 'close', ...headers });
        res.end(JSON.stringify(payload));
      };
      if (req.url === '/api/system/info') return send(200, { runtime, pid });
      if (req.url === '/auth/session') {
        const right = Boolean(password) && JSON.parse(body).password === password;
        return send(right ? 200 : 401, { authenticated: right }, right ? { 'set-cookie': 'oc_ui_session=signed-in; Path=/; HttpOnly' } : {});
      }
      if (!signedIn(req.headers)) return send(401, { error: 'UI authentication required', locked: true });
      send(200, routes[`${req.method} ${req.url}`] ?? { ok: true });
      if (req.url === '/api/system/shutdown') {
        stopped = true;
        server.close();
      }
    });
  });
  const port = await listen(server, host);
  afterTest(() => new Promise((resolve) => (server.listening ? server.close(resolve) : resolve())));
  return { port, seen, stopped: () => stopped };
};

/** The run files `pichamber serve` leaves behind for one port. Returns a reader of what is left of them. */
export const recordRun = async (port, { pid, ...instance } = {}) => {
  const { pidFilePath, instanceFilePath } = getRunFiles(port);
  const files = [pidFilePath, instanceFilePath];
  if (pid) fs.writeFileSync(files[0], String(pid));
  fs.writeFileSync(files[1], JSON.stringify({ port, launchMode: 'daemon', ...instance }));
  return () => {
    const left = files.filter((file) => fs.existsSync(file)).length;
    return ['removed', 'partly removed', 'kept'][left];
  };
};

/** Starts a real process that is stopped when the test ends. */
export const startProcess = async (command, args) => {
  const child = spawn(command, args, { stdio: 'ignore' });
  afterTest(() => child.kill('SIGKILL'));
  await new Promise((resolve) => child.once('spawn', resolve));
  return child;
};
