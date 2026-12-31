// Finds the PiChamber server to show, starts one when there is none, and signs in to it.

import { execFile } from 'node:child_process';
import os from 'node:os';
import { promisify } from 'node:util';

import { isExtensionPage } from './page.js';

/** Where the desktop app listens unless told otherwise. For someone who has the app and not the CLI. */
const DESKTOP_PORT = 57123;
const START_TIMEOUT_MS = 60_000;
const ANSWER_TIMEOUT_MS = 5_000;

/** Something the user has to do, in words to show them. */
export class SetupError extends Error {}

const INSTALL = 'PiChamber is not running here, and its command line tool was not found. Install it with '
  + '"npm install -g @pi-chamber/web", or open the PiChamber desktop app.';
const UPDATE = 'This PiChamber server is too old for the extension. Update PiChamber, restart it, and reconnect.';

/** VS Code's own variables would reach Pi's shell commands and, for one, make every Electron app start as Node. */
const cliEnvironment = () => Object.fromEntries(
  Object.entries(process.env).filter(([name]) => name !== 'ELECTRON_RUN_AS_NODE' && !name.startsWith('VSCODE_')),
);

/** Runs the `pichamber` command and reads its JSON. Null when it is not installed. */
const runCli = async (args) => {
  try {
    const { stdout } = await promisify(execFile)('pichamber', [...args, '--json'], {
      cwd: os.homedir(),
      env: cliEnvironment(),
      // npm installs a .cmd file on Windows, which only a shell runs.
      shell: process.platform === 'win32',
      timeout: START_TIMEOUT_MS,
      windowsHide: true,
    });
    return JSON.parse(stdout);
  } catch (error) {
    // A Windows shell says 1 with "is not recognized", a POSIX one is never asked.
    if (error.code === 'ENOENT' || /is not recognized/.test(error.stderr ?? '')) return null;
    throw new SetupError(`"pichamber ${args.join(' ')}" failed: ${(error.stderr || error.message).trim()}`);
  }
};

const localUrl = (port) => `http://127.0.0.1:${port}`;

export const createServerFinder = ({ cli = runCli, request = fetch } = {}) => {
  const ask = (url, path, init) => request(url + path, { ...init, signal: AbortSignal.timeout(ANSWER_TIMEOUT_MS) });

  /** The page the server has for this extension: null when nothing answers, '' when the server has none. */
  const readPage = async (url) => {
    try {
      const response = await ask(url, '/vscode.html');
      const html = await response.text();
      // An older server answers any page it does not know with its own start page.
      return response.ok && isExtensionPage(html) ? html : '';
    } catch {
      return null;
    }
  };

  const firstWithPage = async (urls) => {
    let isTooOld = false;
    for (const url of urls) {
      const html = await readPage(url);
      if (html) return { url, html };
      isTooOld ||= html === '';
    }
    if (isTooOld) throw new SetupError(UPDATE);
    return null;
  };

  /** The server named in the settings, else a running one, so that its sessions are shared, else a new one. */
  const findServer = async (configuredUrl) => {
    if (configuredUrl) {
      const url = URL.canParse(configuredUrl) ? new URL(configuredUrl).origin : 'null';
      if (!url.startsWith('http')) throw new SetupError(`The setting pichamber.serverUrl is not a web address: ${configuredUrl}`);
      const server = await firstWithPage([url]);
      if (!server) throw new SetupError(`The PiChamber server at ${url} does not answer.`);
      return server;
    }

    const status = await cli(['status']);
    if (!status) {
      // Another program may have that port, so an answer without the page says nothing.
      const url = localUrl(DESKTOP_PORT);
      const html = await readPage(url);
      if (html) return { url, html };
      throw new SetupError(INSTALL);
    }
    const running = await firstWithPage(status.instances.map(({ port }) => localUrl(port)));
    if (running) return running;

    const { port } = await cli(['serve']);
    const started = await firstWithPage([localUrl(port)]);
    if (!started) throw new SetupError('The PiChamber server started but does not answer. See "pichamber logs".');
    return started;
  };

  const isSignedIn = async (url, token) => {
    const response = await ask(url, '/auth/session', { headers: token ? { Authorization: `Bearer ${token}` } : {} });
    if (response.ok) return true;
    if (response.status === 401) return false;
    throw new SetupError(`The PiChamber server could not check the sign-in (${response.status}).`);
  };

  /** Trades the password for a token of this extension's own, listed among the server's devices. */
  const signIn = async (url, password, { deviceId, label }) => {
    const response = await ask(url, '/auth/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        password, trustDevice: true, issueClientToken: true, clientLabel: label, clientKind: 'desktop', dedupeKey: `vscode:${deviceId}`,
      }),
    });
    if (response.status === 429) throw new SetupError('Too many attempts to sign in. Wait a few minutes, then reconnect.');
    if (!response.ok) return null;
    return (await response.json()).clientToken ?? null;
  };

  return { findServer, isSignedIn, signIn };
};
