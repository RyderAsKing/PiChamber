import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { afterTest, request, serve } from '../http.test-kit.js';
import { createTailscaleCommand, resolveTailscaleExecutable } from './command.js';
import { persistTailscaleConfigForStartup } from './config.js';
import { createPublicDnsCheck } from './public-dns.js';
import { registerTailscaleRoutes } from './routes.js';
import { createTailnetHealthFetch } from './server-check.js';
import { createTailscaleService } from './service.js';
import {
  checkTailscaleAuthGate,
  classifyApplyFailure,
  classifyServeMapping,
  conflictMessageForPort,
  extractApprovalUrl,
  findServeMappingForPort,
  normalizeTailscaleConfig,
  parseTailscaleStatus,
  validateTailscaleConfig,
} from './tailscale.js';

const HOST = 'mymachine.tailabc.ts.net';
const SERVER_ID = 'test-server-id';
const CONFIG = 'tailscale-config.json';
const RECORD = 'tailscale-mapping.json';
const APPROVAL_URL = 'https://login.tailscale.com/f/serve?node=n123';
const PRIVATE = { enabled: true, mode: 'private', httpsPort: 443 };
const PUBLIC = { enabled: true, mode: 'public', httpsPort: 443 };

const ok = (stdout = '') => ({ ok: true, code: 0, stdout, output: stdout });
const failed = (output = 'boom', reason = 'exit') => ({ ok: false, code: 1, stdout: '', output, reason });
const missing = () => failed('', 'missing');
const hostStatus = (patch = {}) => JSON.stringify({ BackendState: 'Running', Self: { DNSName: `${HOST}.` }, CertDomains: [HOST], ...patch });
const health = (serverId, status = 200) => async () => ({ ok: status < 400, status, json: async () => ({ serverId }) });
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
};

afterEach(() => { vi.useRealTimers(); });

const tempDir = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pichamber-tailscale-'));
  afterTest(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

/**
 * A machine running tailscaled, with a data directory. Commands change `live` the way
 * the real CLI does, so tests state the situation and check what is left.
 * `intercept(command, options)` may return a result to use instead.
 * `start()` boots PiChamber on it; calling it again is a restart.
 */
const createMachine = ({ config, record, serve = {}, funnel = {} } = {}) => {
  const dataDir = tempDir();
  const file = (name) => path.join(dataDir, name);
  const read = (name) => (fs.existsSync(file(name)) ? JSON.parse(fs.readFileSync(file(name), 'utf8')) : null);
  if (config) fs.writeFileSync(file(CONFIG), JSON.stringify(config));
  if (record) fs.writeFileSync(file(RECORD), JSON.stringify(record));
  const live = { serve, funnel };
  const machine = {
    dataDir,
    file,
    live,
    commands: [],
    warnings: [],
    intercept: () => undefined,
    config: () => read(CONFIG),
    record: () => read(RECORD),
    changes: () => machine.commands.filter((command) => !command.endsWith('status --json')),
    start: async ({ port = 3000, password = true, ...options } = {}) => {
      const service = createTailscaleService({
        dataDir,
        getPort: () => port,
        isUiAuthEnabled: () => password,
        getServerId: async () => SERVER_ID,
        fetchImpl: health(SERVER_ID),
        tailnetHealthFetch: async () => { throw new Error('no answer'); },
        checkPublicDns: async () => 'pending',
        logWarn: (message) => machine.warnings.push(message),
        run: async (args, commandOptions) => {
          const command = args.join(' ');
          machine.commands.push(command);
          const replaced = await machine.intercept(command, commandOptions);
          if (replaced) return replaced;
          if (command === 'status --json') return ok(hostStatus());
          const mappings = live[args[0]];
          if (args[1] === 'status') {
            return ok(JSON.stringify({ Web: Object.fromEntries(Object.entries(mappings).map(
              ([httpsPort, local]) => [`${HOST}:${httpsPort}`, { Handlers: { '/': `http://127.0.0.1:${local}` } }],
            )) }));
          }
          const httpsPort = command.match(/--https=(\d+)/)[1];
          if (args.at(-1) === 'off') delete mappings[httpsPort];
          else mappings[httpsPort] = Number(args.at(-1).split(':').at(-1));
          return ok();
        },
        ...options,
      });
      afterTest(() => service.shutdown());
      await service.loadConfig();
      return service;
    },
  };
  return machine;
};

describe('tailscale helpers', () => {
  it.each([
    ['signed in', hostStatus(), { running: true, loggedIn: true, magicDnsName: HOST, httpsCertsAvailable: true }],
    ['signed in without a certificate', hostStatus({ CertDomains: [] }), { running: true, loggedIn: true, magicDnsName: HOST, httpsCertsAvailable: false }],
    ['an older client without CertDomains', hostStatus({ CertDomains: undefined }), { running: true, loggedIn: true, magicDnsName: HOST, httpsCertsAvailable: null }],
    ['signed out', '{"BackendState":"NoState"}', { running: false, loggedIn: false, magicDnsName: null, httpsCertsAvailable: null }],
    ['malformed output', 'not json{{{', { running: false, loggedIn: false, magicDnsName: null, httpsCertsAvailable: null }],
  ])('reads host status: %s', (_name, output, expected) => {
    expect(parseTailscaleStatus(output)).toEqual(expected);
  });

  it.each([
    ['linux', 'tailscale', undefined],
    ['darwin', 'tailscale', '/Applications/Tailscale.app/Contents/MacOS/Tailscale'],
    ['win32', 'tailscale.exe', 'D:\\Apps\\Tailscale\\tailscale.exe'],
  ])('finds the executable on %s', (platform, command, installed) => {
    const env = { ProgramFiles: 'D:\\Apps' };
    expect(resolveTailscaleExecutable({ platform, env, existsSync: () => false })).toBe(command);
    if (installed) {
      expect(resolveTailscaleExecutable({ platform, env, existsSync: (file) => file === installed })).toBe(installed);
    }
  });

  it('accepts partial config and rejects each bad field', () => {
    expect(validateTailscaleConfig({ httpsPort: 8443 })).toEqual([]);
    for (const bad of [{ mode: 'funnel' }, { httpsPort: 3000 }, { httpsPort: '443' }, { enabled: 'yes' }]) {
      expect(validateTailscaleConfig(bad)).toHaveLength(1);
    }
    expect(normalizeTailscaleConfig({ enabled: 'yes', mode: 'x', httpsPort: 1 })).toEqual({ enabled: false, mode: 'private', httpsPort: 443 });
  });

  // Tailscale proxies to loopback, so this gate is all that stops an open server.
  it.each([
    // mode, password, unauthenticated LAN allowed, result
    ['private', true, false, true],
    ['public', true, false, true],
    ['private', false, false, false],
    ['private', false, true, true],
    ['public', false, true, false],
  ])('auth gate: %s, password %s, open LAN %s', (mode, uiPasswordConfigured, unsafeUnauthenticatedLanAllowed, allowed) => {
    const gate = checkTailscaleAuthGate({ mode, uiPasswordConfigured, unsafeUnauthenticatedLanAllowed });
    expect(gate.allowed).toBe(allowed);
    if (!allowed) expect(gate.code).toBe('auth_required');
  });

  it('matches a mapping by its exact port', () => {
    const status = { Web: { 'm.ts.net:8443': 'a', 'm.ts.net:4433': 'b', 10000: 'c' } };
    expect(findServeMappingForPort(status, 8443)).toBe('a');
    expect(findServeMappingForPort(status, 10000)).toBe('c');
    expect(findServeMappingForPort(status, 443)).toBeUndefined();
    expect(findServeMappingForPort(null, 443)).toBeUndefined();
  });

  it.each([
    ['ours', { '/': 'http://127.0.0.1:3000/' }],
    ['ours', { '/': { Proxy: 'http://127.0.0.1:3000' } }],
    ['foreign', { '/': 'http://127.0.0.1:9999' }],
    ['foreign', { '/': 'http://127.0.0.1:3000', '/other': 'http://127.0.0.1:9999' }],
    ['foreign', {}],
  ])('a mapping is %s with handlers %j', (kind, Handlers) => {
    expect(classifyServeMapping({ Handlers }, 3000)).toBe(kind);
  });

  it('suggests only other ports on a conflict', () => {
    expect(conflictMessageForPort(8443)).toContain('(443 or 10000)');
  });

  it.each([
    ['Error: access denied: serve config denied', 'permission_denied'],
    ['failed: must be root or operator', 'permission_denied'],
    ['tailscale is not logged in', 'not_logged_in'],
    ['weird unknown boom', undefined],
  ])('classifies apply output %j', (output, errorCode) => {
    expect(classifyApplyFailure(output)?.errorCode).toBe(errorCode);
  });

  it('finds the approval page in what Tailscale prints', () => {
    expect([extractApprovalUrl(`visit ${APPROVAL_URL}.`), extractApprovalUrl('visit https://example.com')]).toEqual([APPROVAL_URL, null]);
  });
});

describe('turning Tailscale on', () => {
  it('maps the port, records it, and advertises the URL once this server answers', async () => {
    const machine = createMachine();
    const fetchImpl = vi.fn(health(SERVER_ID));
    const service = await machine.start({ fetchImpl });
    expect(service.getPairingCandidate()).toBeNull();
    expect(await service.setConfig(PRIVATE)).toMatchObject({ state: 'active', url: `https://${HOST}`, installed: true, publicDns: null, errorCode: null });
    expect(machine.changes()).toEqual(['serve --bg --https=443 http://127.0.0.1:3000']);
    expect(machine.record()).toEqual({ httpsPort: 443, mode: 'private', localPort: 3000 });
    expect(service.getPairingCandidate()).toEqual({ type: 'tailscale', url: `https://${HOST}`, mode: 'private', priority: 20 });
    expect(service.getTransports()).toEqual({ available: true, url: `https://${HOST}`, mode: 'private' });
    // The probe must never carry credentials.
    const [url, request] = fetchImpl.mock.calls[0];
    expect(url).toBe(`https://${HOST}/health`);
    expect(request.headers).toEqual({ Accept: 'application/json' });
  });

  it.each([
    ['not_installed', missing()],
    ['not_running', ok(hostStatus({ BackendState: 'Stopped' }))],
    ['not_logged_in', ok(hostStatus({ Self: null }))],
  ])('is unavailable when %s, and changes nothing', async (errorCode, status) => {
    const machine = createMachine();
    machine.intercept = (command) => (command === 'status --json' ? status : undefined);
    const service = await machine.start();
    expect(await service.setConfig(PRIVATE)).toMatchObject({ state: 'unavailable', errorCode, url: null });
    expect(machine.changes()).toEqual([]);
  });

  it.each([
    ['error', 'permission_denied', failed('access denied')],
    ['error', 'apply_failed', failed('weird')],
    ['error', 'apply_failed', failed('', 'spawn')],
    ['error', 'timeout', failed('', 'timeout')],
    ['unavailable', 'not_installed', missing()],
    ['needs-approval', 'needs_approval', failed(`visit ${APPROVAL_URL}`)],
  ])('reports %s / %s when the mapping fails, and records nothing', async (state, errorCode, result) => {
    const machine = createMachine();
    machine.intercept = (command) => (command.includes('--bg') ? result : undefined);
    const service = await machine.start();
    const approvalUrl = state === 'needs-approval' ? APPROVAL_URL : null;
    expect(await service.setConfig(PRIVATE)).toMatchObject({ state, errorCode, approvalUrl, url: null });
    expect(machine.record()).toBeNull();
  });

  it('answers early while waiting for approval, then goes active', async () => {
    const machine = createMachine();
    const approved = deferred();
    machine.intercept = async (command, { onOutput }) => {
      if (!command.includes('--bg')) return undefined;
      onOutput(`visit ${APPROVAL_URL} to approve\n`);
      await approved.promise;
      return ok();
    };
    const service = await machine.start({ responseGraceMs: 20 });
    expect(await service.setConfig(PRIVATE)).toMatchObject({ state: 'needs-approval', approvalUrl: APPROVAL_URL });
    expect(service.getTransports().available).toBe(false);
    approved.resolve();
    await vi.waitFor(() => expect(service.getStatus()).toMatchObject({ state: 'active', approvalUrl: null, errorCode: null }));
  });

  it('refuses invalid config and open access without touching anything', async () => {
    const machine = createMachine();
    const open = { password: false, isUnsafeUnauthenticatedLanAllowed: () => true };
    const guarded = await machine.start({ password: false });
    const lan = await machine.start(open);
    await expect(guarded.setConfig({ httpsPort: 3000 })).rejects.toMatchObject({ code: 'invalid_config' });
    await expect(guarded.setConfig(PRIVATE)).rejects.toMatchObject({ code: 'auth_required' });
    await expect(lan.setConfig(PUBLIC)).rejects.toMatchObject({ code: 'auth_required' });
    const startup = { dataDir: machine.dataDir };
    await expect(persistTailscaleConfigForStartup({ ...startup, patch: PUBLIC, unsafeUnauthenticatedLanAllowed: true })).rejects.toMatchObject({ code: 'auth_required' });
    await expect(persistTailscaleConfigForStartup({ ...startup, patch: PRIVATE })).rejects.toMatchObject({ code: 'auth_required' });
    await expect(persistTailscaleConfigForStartup({ ...startup, patch: { httpsPort: 1 } })).rejects.toThrow('httpsPort');
    expect(fs.readdirSync(machine.dataDir)).toEqual([]);
    expect(machine.commands).toEqual([]);
    expect(guarded.getStatus().authGate).toEqual({ privateAllowed: false, publicAllowed: false });
    expect(lan.getStatus().authGate).toEqual({ privateAllowed: true, publicAllowed: false });
    await persistTailscaleConfigForStartup({ ...startup, patch: PUBLIC, uiPasswordConfigured: true });
    expect(machine.config()).toEqual(PUBLIC);
  });
});

it('the settings page reads and changes it only when signed in', async () => {
  let signedIn = false;
  const machine = createMachine();
  const app = express();
  registerTailscaleRoutes(app, {
    express,
    tailscaleService: await machine.start(),
    uiAuthController: { requireAuth: (_req, res, next) => (signedIn ? next() : res.sendStatus(401)) },
  });
  const url = `${await serve(app)}/api/pichamber/tailscale`;
  const configure = (body) => request(`${url}/config`, { method: 'PUT', body });
  const all = () => Promise.all([request(`${url}/status`), configure(PRIVATE), request(`${url}/retry`, { method: 'POST' })]);
  expect((await all()).map(({ status }) => status)).toEqual([401, 401, 401]);
  expect(machine.commands).toEqual([]);

  signedIn = true;
  expect(await configure({ ...PRIVATE, unknown: true })).toMatchObject({ status: 200, body: { state: 'active' } });
  expect(await request(`${url}/status`)).toMatchObject({ status: 200, body: { state: 'active' } });
  expect(await request(`${url}/retry`, { method: 'POST' })).toMatchObject({ status: 200, body: { state: 'active' } });
  expect(await configure({ httpsPort: 1 })).toMatchObject({ status: 422, body: { code: 'invalid_config' } });
});

describe('proving the URL reaches this server', () => {
  const offline = async () => { throw new Error('getaddrinfo ENOTFOUND'); };
  const viaTailnet = (serverId, status = 200) => async () => ({ status, body: { serverId } });
  it.each([
    // direct answer, tailnet answer, state, tailnet asked
    ['another server answers', health('other'), viaTailnet(SERVER_ID), 'starting', 0],
    ['an error page answers', health(SERVER_ID, 404), viaTailnet(SERVER_ID), 'starting', 0],
    ['only the tailnet path answers', offline, viaTailnet(SERVER_ID), 'active', 1],
    ['another server answers over the tailnet', offline, viaTailnet('other'), 'starting', 1],
    ['the tailnet path returns an error page', offline, viaTailnet(SERVER_ID, 502), 'starting', 1],
    ['the tailnet path fails', offline, offline, 'starting', 1],
  ])('%s', async (_name, fetchImpl, tailnet, state, asked) => {
    const tailnetHealthFetch = vi.fn(tailnet);
    const service = await createMachine().start({ fetchImpl, tailnetHealthFetch });
    const result = await service.setConfig({ ...PRIVATE, httpsPort: 8443 });
    expect(result).toMatchObject({ state, url: state === 'active' ? `https://${HOST}:8443` : null });
    expect(tailnetHealthFetch).toHaveBeenCalledTimes(asked);
    if (asked) expect(tailnetHealthFetch.mock.calls[0][0]).toMatchObject({ host: HOST, port: 8443 });
    // A recorded mapping still needs removing on quit, even before it is proven.
    expect(service.getTransports()).toMatchObject({ available: true, url: result.url });
  });

  it.each([null, new Error('no identity')])('never advertises without its own identity (%s)', async (id) => {
    const getServerId = async () => { if (id) throw id; return id; };
    const service = await createMachine().start({ getServerId, fetchImpl: health(null) });
    expect((await service.setConfig(PRIVATE)).state).toBe('starting');
  });

  it('keeps probing in the background until it answers', async () => {
    vi.useFakeTimers();
    let serverId = 'other';
    const service = await createMachine().start({ fetchImpl: () => health(serverId)() });
    await service.setConfig(PRIVATE);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(service.getStatus().state).toBe('starting');
    serverId = SERVER_ID;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(service.getStatus()).toMatchObject({ state: 'active', url: `https://${HOST}` });
  });

  it('gives up with probe_failed after ten minutes', async () => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn(health('other'));
    const service = await createMachine().start({ fetchImpl });
    await service.setConfig(PRIVATE);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(service.getStatus()).toMatchObject({ state: 'error', errorCode: 'probe_failed' });
    const probes = fetchImpl.mock.calls.length;
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(fetchImpl).toHaveBeenCalledTimes(probes);
  });
});

describe('mappings PiChamber does and does not own', () => {
  const ours = { httpsPort: 443, mode: 'private', localPort: 3000 };

  it.each([['off', { ...PRIVATE, enabled: false }, true, null], ['blocked', PRIVATE, false, 'auth_required']])(
    '%s: reports the host, and removes a mapping left from before', async (state, config, password, errorCode) => {
      const clean = createMachine({ config });
      expect(await (await clean.start({ password })).reconcile()).toMatchObject({ state, errorCode, installed: true, running: true, loggedIn: true, magicDnsName: HOST });
      expect(clean.commands).toEqual(['status --json']);

      const leftover = createMachine({ config, record: ours, serve: { 443: 3000, 8443: 9999 } });
      expect((await (await leftover.start({ password })).reconcile()).state).toBe(state);
      expect(leftover.live.serve).toEqual({ 8443: 9999 });
      expect(leftover.record()).toBeNull();
    },
  );

  it('off: says so when Tailscale is not installed', async () => {
    const machine = createMachine();
    machine.intercept = missing;
    expect(await (await machine.start()).reconcile()).toMatchObject({ state: 'off', installed: false, running: false, loggedIn: false, magicDnsName: null, errorCode: null });
  });

  it.each([
    ['mode', PRIVATE, { serve: { 443: 3000 }, funnel: {} }],
    ['port', { ...PUBLIC, httpsPort: 8443 }, { serve: {}, funnel: { 8443: 3000 } }],
  ])('a new %s removes the old mapping', async (_name, next, live) => {
    const machine = createMachine();
    const service = await machine.start();
    await service.setConfig(PUBLIC);
    expect((await service.setConfig(next)).state).toBe('active');
    expect(machine.live).toEqual(live);
    expect(machine.record()).toEqual({ httpsPort: next.httpsPort, mode: next.mode, localPort: 3000 });
  });

  // A mapping that may still be live is never reported as off or blocked, and
  // its record stays so a retry can finish the job.
  const situations = [
    ['off', { ...PRIVATE, enabled: false }, true, 'off'],
    ['blocked', PRIVATE, false, 'blocked'],
    ['switching from public', PRIVATE, true, 'active'],
  ];
  it.each(situations.flatMap(([name, config, password, after]) => [
    [name, 'status_query_failed', config, password, after],
    [name, 'remove_failed', config, password, after],
  ]))('%s: %s keeps the record until a retry works', async (_name, errorCode, config, password, after) => {
    const record = { httpsPort: 8443, mode: 'public', localPort: 3000 };
    const machine = createMachine({ config, record, funnel: { 8443: 3000 } });
    const failing = errorCode === 'remove_failed' ? 'funnel --https=8443 off' : 'funnel status --json';
    machine.intercept = (command) => (command === failing ? failed('tailscaled timed out') : undefined);
    const service = await machine.start({ password });
    const result = await service.reconcile();
    expect(result).toMatchObject({ state: 'error', errorCode, url: null, installed: true });
    if (errorCode === 'remove_failed') expect(result.errorMessage).toMatch(/Funnel mapping on HTTPS port 8443.*may still be reachable/);
    expect(machine.record()).toEqual(record);
    expect(machine.live).toEqual({ serve: {}, funnel: { 8443: 3000 } });

    machine.intercept = () => undefined;
    expect((await service.retry()).state).toBe(after);
    expect(machine.live.funnel).toEqual({});
  });

  it('refuses to map when it cannot see what is already there', async () => {
    const machine = createMachine();
    machine.intercept = (command) => (command === 'serve status --json' ? ok('not json') : undefined);
    expect(await (await machine.start()).setConfig(PRIVATE)).toMatchObject({ state: 'error', errorCode: 'status_query_failed' });
    expect(machine.changes()).toEqual([]);
  });

  it.each([
    ['private', 'serve'],
    ['public', 'funnel'],
  ])('after a crash, moves its own %s mapping to the new port', async (mode, surface) => {
    const machine = createMachine({ config: { ...PRIVATE, mode }, record: { ...ours, mode }, [surface]: { 443: 3000 } });
    expect((await (await machine.start({ port: 3001 })).reconcile()).state).toBe('active');
    expect(machine.live[surface]).toEqual({ 443: 3001 });
    expect(machine.record()).toEqual({ ...ours, mode, localPort: 3001 });
  });

  it.each([
    ['another target than recorded', ours, 4000],
    ['no record', undefined, 3000],
  ])('reports a conflict and leaves a mapping with %s', async (_name, record, target) => {
    const machine = createMachine({ config: PRIVATE, record, serve: { 443: target } });
    expect(await (await machine.start({ port: 3001 })).reconcile()).toMatchObject({ state: 'conflict', errorCode: 'conflict', url: null });
    expect(machine.changes()).toEqual([]);
    expect(machine.record()).toEqual(record ?? null);
  });

  it('shutdown removes its own mapping within the desktop quit timeout', async () => {
    const machine = createMachine({ record: ours, serve: { 443: 3000 } });
    const timeouts = [];
    machine.intercept = (_command, { timeoutMs }) => { timeouts.push(timeoutMs); };
    await (await machine.start()).shutdown();
    expect(machine.live.serve).toEqual({});
    expect(machine.record()).toBeNull();
    // QUIT_SERVER_STOP_TIMEOUT_MS in packages/electron/quit-server-stop.mjs.
    expect(timeouts).toHaveLength(2);
    expect(timeouts[0] + timeouts[1]).toBeLessThan(8_000);
  });

  it.each([
    // situation, live target, failing command, its error, record kept
    ['leaves a foreign mapping', 9999, null, '', false],
    ['keeps the record when it cannot check', 3000, 'serve status --json', 'boom', true],
    ['keeps the record when removal fails', 3000, 'serve --https=443 off', 'boom', true],
    ['is done when the mapping was already gone', 3000, 'serve --https=443 off', 'handler does not exist', false],
  ])('shutdown %s', async (_name, target, failing, stderr, kept) => {
    const machine = createMachine({ record: ours, serve: { 443: target } });
    machine.intercept = (command) => (command === failing ? failed(stderr) : undefined);
    await (await machine.start()).shutdown();
    expect(machine.live.serve).toEqual({ 443: target });
    expect(machine.record()).toEqual(kept ? ours : null);
    expect(machine.warnings.some((message) => message.includes('next-start cleanup'))).toBe(kept);
  });
});

describe('overlapping changes', () => {
  it('a new config aborts the mapping in progress and cleans up after it', async () => {
    const machine = createMachine();
    const started = deferred();
    machine.intercept = async (command, { signal }) => {
      if (!command.startsWith('serve --bg --https=443')) return undefined;
      machine.live.serve[443] = 3000;
      started.resolve();
      await new Promise((resolve) => signal.addEventListener('abort', resolve));
      return failed('', 'spawn');
    };
    const service = await machine.start();
    const first = service.setConfig(PRIVATE);
    await started.promise;
    expect(await service.setConfig({ ...PRIVATE, httpsPort: 8443 })).toMatchObject({ state: 'active', url: `https://${HOST}:8443` });
    await first;
    expect(machine.live.serve).toEqual({ 8443: 3000 });
  });

  it('turning it back on while it is turning off keeps the mapping', async () => {
    const machine = createMachine();
    const service = await machine.start({ responseGraceMs: 20 });
    await service.setConfig(PRIVATE);
    const checking = deferred();
    const release = deferred();
    machine.intercept = async (command) => {
      if (command !== 'serve status --json') return;
      checking.resolve();
      await release.promise;
    };
    await service.setConfig({ enabled: false });
    await checking.promise;
    await service.setConfig(PRIVATE);
    release.resolve();
    await vi.waitFor(() => expect(service.getStatus().state).toBe('active'));
    expect(machine.changes()).toEqual(['serve --bg --https=443 http://127.0.0.1:3000']);
    expect(machine.record()).not.toBeNull();
  });

  it('runs only the last of two retries', async () => {
    const machine = createMachine();
    const service = await machine.start();
    await service.setConfig(PRIVATE);
    machine.commands.length = 0;
    await Promise.all([service.retry(), service.retry()]);
    expect(machine.commands).toEqual(['status --json', 'serve status --json']);
    expect(service.getStatus().state).toBe('active');
  });

  it('an unexpected failure is reported, logged, and does not block the next try', async () => {
    const machine = createMachine();
    // A folder in its place, so the record cannot be written.
    fs.mkdirSync(machine.file(RECORD));
    const service = await machine.start();
    expect(await service.setConfig(PRIVATE)).toMatchObject({ state: 'error', errorCode: 'unknown' });
    expect(machine.warnings).toEqual([expect.stringContaining('Reconcile failed')]);
    fs.rmdirSync(machine.file(RECORD));
    expect((await service.retry()).state).toBe('active');
  });
});

describe('public DNS readiness', () => {
  const startPublic = async (checkPublicDns, config = PUBLIC) => {
    vi.useFakeTimers();
    const service = await createMachine().start({ checkPublicDns });
    expect((await service.setConfig(config)).state).toBe('active');
    await vi.advanceTimersByTimeAsync(0);
    return service;
  };

  it('follows the record until it is published, then stops asking', async () => {
    let answer = 'error';
    const resolve = vi.fn(async () => {
      if (answer === 'error') throw new Error('no network');
      return answer;
    });
    const service = await startPublic(resolve);
    expect(resolve).toHaveBeenCalledWith(HOST);
    expect(service.getStatus().publicDns).toBe('unknown');
    for (const state of ['pending', 'ready']) {
      answer = state;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(service.getStatus().publicDns).toBe(state);
    }
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(resolve).toHaveBeenCalledTimes(3);
  });

  it('asks every 30 seconds for 20 minutes, then every 2 minutes', async () => {
    const resolve = vi.fn(async () => 'pending');
    await startPublic(resolve);
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(resolve).toHaveBeenCalledTimes(41);
    await vi.advanceTimersByTimeAsync(119_000);
    expect(resolve).toHaveBeenCalledTimes(41);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(resolve).toHaveBeenCalledTimes(42);
  });

  it.each([
    ['going private', (service) => service.setConfig(PRIVATE)],
    ['turning off', (service) => service.setConfig({ enabled: false })],
    ['shutting down', (service) => service.shutdown()],
  ])('%s stops asking', async (_name, stop) => {
    const resolve = vi.fn(async () => 'pending');
    const service = await startPublic(resolve);
    await stop(service);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it('ignores an answer that arrives after turning off', async () => {
    const answer = deferred();
    const resolve = vi.fn(() => new Promise(() => {})).mockReturnValueOnce(answer.promise);
    const service = await startPublic(resolve);
    expect(service.getStatus().publicDns).toBe('pending');
    await service.setConfig({ enabled: false });
    answer.resolve('ready');
    await vi.advanceTimersByTimeAsync(0);
    // Back on public, a leaked "ready" would show here.
    expect(await service.setConfig(PUBLIC)).toMatchObject({ state: 'active', publicDns: 'pending' });
  });

  it('never asks for a private mapping', async () => {
    const resolve = vi.fn(async () => 'ready');
    const service = await startPublic(resolve, PRIVATE);
    expect(resolve).not.toHaveBeenCalled();
    expect(service.getStatus().publicDns).toBeNull();
  });

  const dnsError = (code) => Object.assign(new Error(code), { code });
  it.each([
    ['ready', ['93.184.216.34'], dnsError('ENODATA')],
    ['ready', dnsError('ENOTFOUND'), ['::1']],
    ['pending', dnsError('ENOTFOUND'), dnsError('ENODATA')],
    ['unknown', dnsError('ETIMEOUT'), dnsError('ENODATA')],
  ])('a name is %s', async (expected, v4, v6) => {
    const reply = (value) => async (name) => {
      expect(name).toBe(HOST);
      if (value instanceof Error) throw value;
      return value;
    };
    const resolver = { setServers: vi.fn(), resolve4: reply(v4), resolve6: reply(v6) };
    expect(await createPublicDnsCheck(() => resolver)(HOST)).toBe(expected);
    // The machine's own resolver would answer from MagicDNS.
    expect(resolver.setServers).toHaveBeenCalledWith(['1.1.1.1', '8.8.8.8']);
  });
});

describe.skipIf(process.platform === 'win32')('running tailscale', () => {
  /** A made-up `tailscale` that runs a shell script. It must not be found by its name on PATH. */
  const install = (script) => {
    const executable = path.join(tempDir(), 'tailscale');
    fs.writeFileSync(executable, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    return executable;
  };
  const isRunning = (pidFile) => {
    try { return process.kill(Number(fs.readFileSync(pidFile, 'utf8')), 0); } catch { return false; }
  };

  it('collects the output and says how it ended', async () => {
    const printed = [];
    const run = createTailscaleCommand(install('echo "$@"; echo warning >&2; exit 3'));
    const { output, ...result } = await run(['serve', 'a b'], { onOutput: (text) => printed.push(text) });
    expect(result).toEqual({ ok: false, code: 3, stdout: 'serve a b\n', reason: 'exit' });
    expect([output.length, printed.at(-1)]).toEqual(['serve a b\nwarning\n'.length, output]);
    expect(await createTailscaleCommand(install('echo done'))(['status'])).toMatchObject({ ok: true, stdout: 'done\n' });
    // The status of a tailnet with thousands of devices.
    const large = await createTailscaleCommand(install('head -c 3000000 /dev/zero'))(['status', '--json']);
    expect([large.ok, large.stdout.length]).toEqual([true, 3_000_000]);
  });

  it('says so when Tailscale is not installed', async () => {
    const executable = path.join(tempDir(), 'tailscale');
    expect(await createTailscaleCommand(executable)(['status'])).toMatchObject({ ok: false, reason: 'missing' });
    await expect(createTailnetHealthFetch(executable)({ host: HOST, port: 443 })).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('kills a command that is aborted, or takes too long', async () => {
    const pidFile = path.join(tempDir(), 'pid');
    const executable = install(`echo $$ > '${pidFile}'; exec sleep 30`);
    const run = createTailscaleCommand(executable);
    const isStarted = () => vi.waitFor(() => { if (!isRunning(pidFile)) throw new Error('not yet'); });
    const isGone = async () => {
      await vi.waitFor(() => { if (isRunning(pidFile)) throw new Error('still there'); });
      fs.rmSync(pidFile);
    };

    expect(await run(['serve'], { timeoutMs: 200 })).toMatchObject({ ok: false, reason: 'timeout' });
    await isGone();
    const controller = new AbortController();
    const aborted = run(['serve'], { signal: controller.signal });
    await isStarted();
    controller.abort();
    expect(await aborted).toMatchObject({ ok: false, reason: 'spawn' });
    await isGone();
    await expect(createTailnetHealthFetch(executable)({ host: HOST, port: 443, timeoutMs: 200 })).rejects.toThrow('Timed out.');
    await isGone();
  });
});
