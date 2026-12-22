/** gh CLI discovery, version gate, auth status, token reads (§3.1). See DOCUMENTATION.md. */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { findExecutableOnPath } from '../tunnels/executable-search.js';
import { createTtlCache } from '../ttl-cache.js';
import { unavailable } from './errors.js';

/** Floor based on the flags used: `gh auth token --hostname` + plain `gh auth status`. */
const MIN_GH_VERSION = [2, 4, 0];
const TOKEN_CACHE_TTL_MS = 30_000;
const LOGIN_SHELL_PATH_TIMEOUT_MS = 2500;
const LOGIN_SHELL_PATH_TTL_MS = 5 * 60_000;
const VERSION_TIMEOUT_MS = 8000;
const STATUS_TIMEOUT_MS = 8000;
const TOKEN_TIMEOUT_MS = 5000;

const parseVersion = (text) => /gh version (\d+)\.(\d+)\.(\d+)/i.exec(String(text || ''))?.slice(1).map(Number) ?? null;

const isOlder = (version, minimum) => {
  const differing = version.findIndex((part, index) => part !== minimum[index]);
  return differing !== -1 && version[differing] < minimum[differing];
};

const splitScopes = (text) => text.split(',').map((scope) => scope.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean);

/** Parses plain `gh auth status` output: a host line, then indented lines about it. */
const parsePlainAuthStatus = (text) => {
  const hosts = [];
  let current = null;
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^\S/.test(rawLine)) {
      current = /^[A-Za-z0-9.-]+(?::\d+)?$/.test(line)
        ? { host: line.toLowerCase(), authenticated: false, login: null, scopes: [] }
        : null;
      if (current) hosts.push(current);
      continue;
    }
    if (!current) continue;
    const login = /logged in to \S+ account (\S+)/i.exec(line)?.[1];
    const scopes = /token scopes?:\s*(.*)$/i.exec(line)?.[1];
    if (/you are not logged in/i.test(line)) {
      current.authenticated = false;
    } else if (login || /^[✓✔]/.test(line)) {
      current.authenticated = true;
      if (login) current.login = login;
    } else if (scopes !== undefined) {
      current.scopes = /none/i.test(scopes) ? [] : splitScopes(scopes);
    }
  }
  return hosts;
};

/**
 * Parses `gh auth status --json hosts`. Shapes seen in the wild:
 * `{ "hosts": { "github.com": [ { "login": "...", "state": "success", ... } ] } }`
 * (current gh), a flat `{ "hosts": { "github.com": { ... } } }`, and
 * `{ "hosts": [ { "hostname": "...", "user": "..." } ] }`.
 */
const parseJsonAuthStatus = (text) => {
  const hosts = JSON.parse(String(text || ''))?.hosts ?? {};
  const byHost = Array.isArray(hosts)
    ? hosts.map((info) => [info?.hostname || info?.host, info])
    : Object.entries(hosts);
  return byHost.flatMap(([name, info]) => {
    // A host maps to every account signed in there. The module follows gh's
    // active account, so keep that one (or the first, if none is marked).
    const accounts = [info].flat().filter((candidate) => candidate && typeof candidate === 'object');
    const account = accounts.find((candidate) => candidate.active === true) || accounts[0];
    const host = String(name || '').trim().toLowerCase();
    if (!account || !host) return [];
    const login = account.login || account.user || null;
    // A comma-separated string on current gh; older shapes used an array.
    const scopes = account.tokenScopes ?? account.scopes ?? [];
    return [{
      host,
      // `state` is the verdict. A record for a rejected token still carries
      // `active: true` (and can carry a login), so neither proves the token
      // works: `gh` exits successfully in JSON mode and the error is only in
      // `state`. Only shapes without `state` are judged by those.
      authenticated: typeof account.state === 'string' ? account.state === 'success' : Boolean(login || account.active === true),
      login,
      scopes: Array.isArray(scopes) ? scopes : splitScopes(scopes),
    }];
  });
};

export const createGhCli = ({ execFileAsync = promisify(execFile), env = process.env, platform = process.platform } = {}) => {
  // Process-lifetime: the gh binary and its version cannot change under us.
  let cachedBinary = null;
  let cachedVersion = null;
  // Older gh (e.g. 2.46) rejects --json. Remembering that avoids one failed
  // spawn on every status call.
  let knowsJson = true;
  const loginPaths = createTtlCache({ ttlMs: LOGIN_SHELL_PATH_TTL_MS, maxEntries: 1 });
  const tokens = createTtlCache({ ttlMs: TOKEN_CACHE_TTL_MS, maxEntries: 50 });

  const run = (binary, args, timeout) => execFileAsync(binary, args, {
    timeout, windowsHide: true, maxBuffer: 256 * 1024, env: { ...env },
  });

  const probeLoginShellPath = async () => {
    const { stdout } = await run(env.SHELL?.trim() || '/bin/sh', ['-l', '-c', 'printf %s "$PATH"'], LOGIN_SHELL_PATH_TIMEOUT_MS);
    const probed = String(stdout || '').trim();
    if (!probed.includes('/') || probed.length >= 32768) throw new Error('The login shell printed no PATH.');
    return probed;
  };

  const resolveGhBinary = async () => {
    if (cachedBinary) return cachedBinary;
    for (const candidate of [env.GH_BINARY, env.PICHAMBER_GH_BINARY]) {
      if (!candidate?.trim()) continue;
      try {
        // Keep what the probe printed: the version gate needs no second spawn.
        const { stdout } = await run(candidate.trim(), ['--version'], VERSION_TIMEOUT_MS);
        cachedVersion = parseVersion(stdout);
        cachedBinary = candidate.trim();
        return cachedBinary;
      } catch {
        // Not a working gh; try the next place.
      }
    }
    if (platform === 'win32') {
      cachedBinary = findExecutableOnPath('gh.exe', { env, platform });
      return cachedBinary;
    }
    const loginPath = await loginPaths.getOrLoad('PATH', probeLoginShellPath).then(({ value }) => value, () => '');
    cachedBinary = findExecutableOnPath('gh', { env: { ...env, PATH: loginPath }, platform })
      ?? findExecutableOnPath('gh', { env, platform });
    return cachedBinary;
  };

  /** The binary, once it is known to be there and new enough. */
  const requireGh = async () => {
    const binary = await resolveGhBinary();
    if (!binary) throw unavailable('gh-missing');
    if (!cachedVersion) cachedVersion = parseVersion((await run(binary, ['--version'], VERSION_TIMEOUT_MS)).stdout);
    if (!cachedVersion) throw unavailable('gh-missing');
    if (isOlder(cachedVersion, MIN_GH_VERSION)) throw unavailable('gh-outdated');
    return binary;
  };

  /** Installed version and the active account per host. */
  const getStatus = async () => {
    const binary = await requireGh();
    const version = cachedVersion.join('.');
    if (knowsJson) {
      try {
        const { stdout } = await run(binary, ['auth', 'status', '--json', 'hosts'], STATUS_TIMEOUT_MS);
        return { version, hosts: parseJsonAuthStatus(stdout) };
      } catch (error) {
        if (error?.killed) throw unavailable('gh-unauthenticated');
        knowsJson = !/unknown flag/i.test(String(error?.stderr || error?.message || ''));
      }
    }
    // Exits non-zero when not logged in, but its text still describes the state.
    const { stdout, stderr, killed, failed } = await run(binary, ['auth', 'status'], STATUS_TIMEOUT_MS)
      .catch((error) => ({ stdout: error?.stdout, stderr: error?.stderr, killed: error?.killed, failed: true }));
    const hosts = parsePlainAuthStatus(`${stdout || ''}\n${stderr || ''}`);
    if (killed || (failed && hosts.length === 0)) throw unavailable('gh-unauthenticated');
    return { version, hosts };
  };

  const readToken = async (host) => {
    const binary = await requireGh();
    const { stdout } = await run(binary, ['auth', 'token', '--hostname', host], TOKEN_TIMEOUT_MS).catch(() => ({}));
    const token = String(stdout || '').trim().split(/\s+/)[0];
    if (!token) throw unavailable('gh-unauthenticated');
    return token;
  };

  return {
    getStatus,
    getToken: (host) => tokens.getOrLoad(host, () => readToken(host)).then(({ value }) => value),
  };
};
