import { buildLocalUrl } from './cli-network.js';
import { readDesktopLocalClientTokenFromSettings, readDesktopLocalPortFromSettings } from './cli-paths.js';
import { readRunSettings } from './cli-process.js';
import { readStoredCliAuth } from './cli-instance-auth.js';

const SESSION_COOKIE_PREFIX = 'oc_ui_session=';

/** Where the server on `port` answers: at the address it was started on, unless another is asked for. */
const serverUrl = (port, endpoint, host) => buildLocalUrl(port, endpoint, host ?? readRunSettings(port)?.host);

// How the CLI logs in to the instance on `port`: an explicit
// `--ui-password` wins; otherwise the run file's local CLI token, then a
// legacy run file's plain-text password, then PICHAMBER_UI_PASSWORD.
function resolveCliAuth(port, { uiPassword, explicitUiPassword }) {
  const password = uiPassword?.trim() ? uiPassword : null;
  if (explicitUiPassword && password) return { cliToken: null, password };
  const { cliToken, legacyUiPassword } = readStoredCliAuth(readRunSettings(port));
  return { cliToken, password: legacyUiPassword || password };
}

/** Signs in with a password. Returns the session cookie, or null when the server refuses. */
async function signIn(port, password, timeoutMs) {
  try {
    const response = await fetch(serverUrl(port, '/auth/session'), {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ password }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const cookie = response.ok && response.headers.getSetCookie().find((value) => value.startsWith(SESSION_COOKIE_PREFIX));
    return cookie ? cookie.split(';')[0] : null;
  } catch {
    return null;
  }
}

function getDesktopAuthHeader(port) {
  const token = readDesktopLocalPortFromSettings() === port && readDesktopLocalClientTokenFromSettings();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

// Asks the server to shut itself down. A protected one answers 401 first and
// is asked again with its run file's local CLI token. False means the caller
// has to stop the process by signal.
async function requestServerShutdown(port, host) {
  const signal = AbortSignal.timeout(1500);
  const post = (headers) => fetch(serverUrl(port, '/api/system/shutdown', host), { method: 'POST', headers, signal });
  try {
    const response = await post();
    if (response.status !== 401) return response.ok;
    const { cliToken } = readStoredCliAuth(readRunSettings(port));
    return Boolean(cliToken) && (await post({ Authorization: `Bearer ${cliToken}` })).ok;
  } catch {
    return false;
  }
}

/** Sends a request to a server on this machine, signing in when it asks. Returns `{ response, body }`. */
async function requestJson(port, endpoint, { method, body, timeoutMs = 4000, ...credentials } = {}) {
  const signal = AbortSignal.timeout(timeoutMs);
  const send = async (authHeaders) => {
    const response = await fetch(serverUrl(port, endpoint), {
      method,
      body,
      headers: { Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}), ...authHeaders },
      signal,
    });
    return { response, body: await response.json().catch(() => null) };
  };

  try {
    const first = await send(getDesktopAuthHeader(port));
    if (first.response.status !== 401 || first.body?.error !== 'UI authentication required') return first;
    const { cliToken, password } = resolveCliAuth(port, credentials);
    if (cliToken) {
      const answer = await send({ Authorization: `Bearer ${cliToken}` });
      if (answer.response.status !== 401 || !password) return answer;
    }
    const cookie = password && await signIn(port, password, timeoutMs);
    return cookie ? await send({ Cookie: cookie }) : first;
  } catch (error) {
    if (error?.name === 'TimeoutError') throw new Error(`Request to ${endpoint} timed out after ${timeoutMs}ms.`);
    throw error;
  }
}

async function isServerHealthReady(port, timeoutMs) {
  try {
    const { ok } = await fetch(serverUrl(port, '/health'), { headers: { Accept: 'text/plain' }, signal: AbortSignal.timeout(timeoutMs) });
    return ok;
  } catch {
    return false;
  }
}

/** Waits until a server is healthy, telling `onWait` how long it has been. False when it never was. */
async function waitForServerHealth(port, { timeoutMs, onWait }) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    onWait(Date.now() - start);
    if (await isServerHealthReady(port, 500)) return true;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return false;
}

/** What a PiChamber server says it is, as `{ runtime, pid }`, or null when none answers at exactly that address. */
async function fetchSystemInfoFromPort(port, host) {
  try {
    const response = await fetch(buildLocalUrl(port, '/api/system/info', host), {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(1500),
    });
    const info = response.ok ? await response.json() : null;
    if (typeof info?.runtime !== 'string' || !info.runtime) return null;
    return { runtime: info.runtime, pid: Number.isFinite(info.pid) ? info.pid : null };
  } catch {
    return null;
  }
}

export {
  serverUrl,
  requestServerShutdown,
  requestJson,
  isServerHealthReady,
  waitForServerHealth,
  fetchSystemInfoFromPort,
};
