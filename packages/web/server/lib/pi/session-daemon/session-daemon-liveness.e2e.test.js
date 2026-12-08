import { createConnection } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createSessionDaemon } from './session-daemon.js';

// End-to-end against the pinned Pi SDK, in the shape of a background
// subagent run: a tool starts work that outlives its turn, the turn ends,
// and when the work finishes the extension wakes the session with the
// result. The extension reports the work through the session liveness
// registry (session-liveness.js), found the way pi-subagents finds it.
const credential = 'a-private-daemon-credential';

const backgroundExtension = (gateFile) => `
import { existsSync } from 'node:fs';
import { fauxProvider, fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';

export default function (pi) {
  const faux = fauxProvider({
    provider: 'liveness-mock-provider',
    models: [{
      id: 'liveness-mock-model',
      name: 'Liveness Mock Model',
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 16384,
      maxTokens: 2048,
    }],
    tokensPerSecond: 200,
  });
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall('start_background', {}, { id: 'call-background-1' })], { stopReason: 'toolUse' }),
    fauxAssistantMessage('Launched'),
    fauxAssistantMessage('Background result received'),
  ]);
  pi.registerProvider(faux.provider);

  let poll;
  let release = () => {};
  const stopWork = () => {
    clearInterval(poll);
    poll = undefined;
  };

  pi.on('session_start', (_event, ctx) => {
    release();
    const registry = globalThis[Symbol.for('@agegr/pi-web/session-liveness/v1')];
    release = registry?.version === 1 && typeof registry.register === 'function'
      ? registry.register({
        name: 'background-work',
        sessionId: ctx.sessionManager.getSessionId(),
        isActive: () => poll !== undefined,
      })
      : () => {};
  });
  // Disposing the runtime ends the work, as it ends a subagent workflow.
  pi.on('session_shutdown', () => {
    stopWork();
    release();
  });

  // Asks to shut the session down while its own dialog still blocks that.
  pi.registerCommand('shutdown-behind-dialog', {
    description: 'Shut down once the dialog is answered',
    handler: async (_args, ctx) => {
      ctx.shutdown();
      void Promise.resolve(ctx.ui.confirm('Background work', 'Still there?')).catch(() => {});
    },
  });

  pi.registerTool({
    name: 'start_background',
    description: 'Starts work that outlives this turn',
    parameters: { type: 'object', properties: {} },
    execute: async () => {
      // The work finishes when the test creates the gate file.
      poll = setInterval(() => {
        if (!existsSync(${JSON.stringify(gateFile)})) return;
        stopWork();
        pi.sendMessage(
          { customType: 'background-result', content: 'Background work finished', display: true },
          { triggerTurn: true },
        );
      }, 20);
      return { content: [{ type: 'text', text: 'started' }] };
    },
  });
}
`;

function connectClient(endpoint) {
  const socket = createConnection({ path: endpoint });
  let buffer = '';
  const messages = [];
  const waiters = [];
  const publish = (message) => {
    messages.push(message);
    for (let index = waiters.length - 1; index >= 0; index -= 1) {
      const waiter = waiters[index];
      if (waiter.predicate(message)) {
        waiters.splice(index, 1);
        waiter.resolve(message);
      }
    }
  };
  socket.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    while (true) {
      const newline = buffer.indexOf('\n');
      if (newline === -1) break;
      const line = buffer.slice(0, newline).replace(/\r$/, '');
      buffer = buffer.slice(newline + 1);
      if (line) publish(JSON.parse(line));
    }
  });
  const next = (predicate) => {
    const existing = messages.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for daemon message')), 20_000);
      waiters.push({ predicate, reject, resolve: (message) => { clearTimeout(timer); resolve(message); } });
    });
  };
  return {
    async authenticate(value = credential) {
      await new Promise((resolve, reject) => {
        socket.once('connect', resolve);
        socket.once('error', reject);
      });
      socket.write(`${JSON.stringify({ kind: 'authenticate', credential: value })}\n`);
      await next((message) => message.kind === 'authenticated');
    },
    async request(command, payload = {}) {
      const requestId = `request-${Math.random()}`;
      socket.write(`${JSON.stringify({ protocolVersion: 1, kind: 'request', requestId, command, payload })}\n`);
      // A failed request is answered with an error frame that carries no
      // requestId, and the daemon then closes the socket.
      const response = await next((message) => (message.kind === 'response' && message.requestId === requestId) || message.kind === 'error');
      if (response.kind === 'error') throw new Error(`Daemon error: ${response.error?.code}`);
      return response;
    },
    next,
    lastSequence: () => Math.max(0, ...messages.map((message) => message.sequence ?? 0)),
    async close() {
      socket.end();
      await new Promise((resolve) => socket.once('close', resolve));
    },
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

describe('session liveness end-to-end through the real SDK', () => {
  const idleTimeoutMs = 250;
  let daemon;
  let root;

  afterEach(async () => {
    await daemon?.stop();
    daemon = undefined;
    if (root) await rm(root, { recursive: true, force: true }).catch(() => {});
    root = undefined;
  });

  const startDaemon = async () => {
    root = await mkdtemp(join(tmpdir(), 'pichamber-liveness-e2e-'));
    const projectDir = join(root, 'project');
    const agentDir = join(root, 'agent');
    const gateFile = join(root, 'work-finished');
    await mkdir(projectDir, { recursive: true });
    await mkdir(join(agentDir, 'extensions'), { recursive: true });
    await writeFile(join(agentDir, 'extensions', 'background-work.ts'), backgroundExtension(gateFile));
    await writeFile(join(agentDir, 'settings.json'), JSON.stringify({
      defaultProvider: 'liveness-mock-provider',
      defaultModel: 'liveness-mock-model',
    }));
    // A placeholder key marks the faux provider configured as soon as the
    // extension registers it (see session-daemon-turn.e2e.test.js).
    await writeFile(join(agentDir, 'auth.json'), JSON.stringify({
      'liveness-mock-provider': { type: 'api_key', key: 'faux-test-key' },
    }));

    const endpoint = process.platform === 'win32'
      ? `\\\\.\\pipe\\pichamber-liveness-e2e-${Date.now()}`
      : join(root, 'daemon.sock');
    daemon = createSessionDaemon({ endpoint, credential, cwd: projectDir, agentDir, idleTimeoutMs });
    await daemon.start();

    const client = connectClient(endpoint);
    await client.authenticate();
    // `runtime.health` is not a session access: it does not re-arm the idle timer.
    const residentSessions = async () => (await client.request('runtime.health')).result.residentSessions;
    return { client, projectDir, gateFile, residentSessions };
  };

  it('keeps an idle session loaded for background work, lets the result wake it, then disposes it', async () => {
    const { client, projectDir, gateFile, residentSessions } = await startDaemon();
    const created = await client.request('sessions.create', { cwd: projectDir });
    const sessionId = created.result.session.id;
    expect(sessionId).toBeTruthy();

    // The turn starts the work and ends: the session is idle from here on.
    const launched = client.next((message) => message.event === 'assistant.message.end' && message.payload?.text === 'Launched');
    await client.request('sessions.prompt', { sessionId, text: 'start the background work' });
    const launchedAt = (await launched).sequence;
    await client.next((message) => message.event === 'session.lifecycle' && message.sequence > launchedAt && message.payload?.state === 'idle');

    // Several idle lifetimes pass while the work runs.
    await sleep(idleTimeoutMs * 4);
    expect(await residentSessions()).toBe(1);

    // The work finishes and wakes the session that started it.
    const before = client.lastSequence();
    const woken = client.next((message) => message.event === 'assistant.message.end'
      && message.sequence > before
      && message.payload?.text === 'Background result received');
    await writeFile(gateFile, '');
    const wokenAt = (await woken).sequence;
    await client.next((message) => message.event === 'session.lifecycle' && message.sequence > wokenAt && message.payload?.state === 'idle');

    // With no work left the session gets its ordinary idle lifetime.
    await expect.poll(residentSessions, { timeout: 10_000, interval: 50 }).toBe(0);

    // The whole exchange was saved: a reopen reads it back from the file.
    const reopened = await client.request('sessions.open', { sessionId });
    const assistantTexts = reopened.result.messages
      .filter((item) => item.message.role === 'assistant')
      .map((item) => item.message.text);
    expect(assistantTexts).toContain('Launched');
    expect(assistantTexts).toContain('Background result received');

    await client.close();
  }, 60_000);

  it('lets a shutdown the extension asked for go ahead while a provider reports work', async () => {
    const { client, projectDir, residentSessions } = await startDaemon();
    const created = await client.request('sessions.create', { cwd: projectDir });
    const sessionId = created.result.session.id;
    const release = globalThis[Symbol.for('@agegr/pi-web/session-liveness/v1')].register({
      name: 'always-working',
      sessionId,
      isActive: () => true,
    });
    try {
      // The provider holds the session past its idle lifetime.
      await sleep(idleTimeoutMs * 4);
      expect(await residentSessions()).toBe(1);

      // `ctx.shutdown()` cannot dispose a session whose dialog is open, so
      // the request completes through the idle timer once it is answered.
      await client.request('sessions.prompt', { sessionId, text: '/shutdown-behind-dialog' });
      const dialog = await client.next((message) => message.event === 'extension.dialog' && message.payload?.sessionId === sessionId);
      await sleep(idleTimeoutMs * 2);
      expect(await residentSessions()).toBe(1);
      const answered = await client.request('extensions.respond', { sessionId, requestId: dialog.payload.requestId, confirmed: true });
      expect(answered.result).toEqual({ resolved: true });
      await expect.poll(residentSessions, { timeout: 10_000, interval: 50 }).toBe(0);
    } finally {
      release();
    }
    await client.close();
  }, 60_000);
});
