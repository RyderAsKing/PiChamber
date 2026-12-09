import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { afterEach, describe, expect, it } from 'vitest';

import { createSessionDaemon } from './session-daemon.js';

// End-to-end validation against the pinned Pi SDK (issue #252). Pi assigns a
// fresh session a JSONL path but writes the file only with the first message.
// Saving a provider recreates the runtime, which must not try to reopen that
// never-written file and leave every later provider read failing.
const credential = 'a-private-daemon-credential';

function testDaemonEndpoint(root) {
  if (process.platform === 'win32') {
    const pipeHash = createHash('sha1').update(root).digest('hex').slice(0, 16);
    return `\\\\.\\pipe\\pichamber-test-${pipeHash}`;
  }
  return join(root, 'daemon.sock');
}

function connectClient(endpoint) {
  const socket = createConnection({ path: endpoint });
  const decoder = new StringDecoder('utf8');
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
    buffer += decoder.write(chunk);
    while (true) {
      const newline = buffer.indexOf('\n');
      if (newline === -1) break;
      const line = buffer.slice(0, newline).replace(/\r$/, '');
      buffer = buffer.slice(newline + 1);
      if (line) publish(JSON.parse(line));
    }
  });

  const next = (predicate) => new Promise((resolve, reject) => {
    const existing = messages.find(predicate);
    if (existing) {
      resolve(existing);
      return;
    }
    const timer = setTimeout(() => {
      const index = waiters.findIndex((waiter) => waiter.resolve === resolve);
      if (index !== -1) waiters.splice(index, 1);
      reject(new Error('Timed out waiting for daemon message'));
    }, 30_000);
    waiters.push({
      predicate,
      reject,
      resolve: (message) => {
        clearTimeout(timer);
        resolve(message);
      },
    });
  });

  return {
    async authenticate() {
      await new Promise((resolve, reject) => {
        socket.once('connect', resolve);
        socket.once('error', reject);
      });
      socket.write(`${JSON.stringify({ kind: 'authenticate', credential })}\n`);
      await next((message) => message.kind === 'authenticated');
    },
    async request(command, payload = {}) {
      const requestId = `request-${Math.random()}`;
      socket.write(`${JSON.stringify({ protocolVersion: 1, kind: 'request', requestId, command, payload })}\n`);
      // A failed request answers with an error frame that carries no
      // requestId and closes the connection.
      const response = await next((message) => message.requestId === requestId || message.kind === 'error');
      if (response.kind !== 'response') {
        throw Object.assign(new Error(`Daemon request failed: ${response.error?.code}`), { code: response.error?.code });
      }
      return response.result;
    },
    close() {
      socket.end();
    },
  };
}

describe('Pi session daemon provider changes with the real SDK', () => {
  let daemon;
  let originalAgentDirEnv;
  let llamaServer;

  afterEach(async () => {
    await daemon?.stop();
    daemon = undefined;
    if (llamaServer) await new Promise((resolve) => llamaServer.close(resolve));
    llamaServer = undefined;
    if (originalAgentDirEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = originalAgentDirEnv;
  });

  it('keeps listing providers after a provider is saved before any message', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pichamber-pi-provider-fresh-sdk-'));
    const projectDir = join(root, 'project');
    await mkdir(projectDir);
    // No agent directory: a fresh install.
    const agentDir = join(root, 'agent');
    // Extensions such as MCP read the process-wide agent directory, so point it
    // at the test's directory instead of the developer's real Pi config.
    originalAgentDirEnv = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;

    const endpoint = testDaemonEndpoint(root);
    daemon = createSessionDaemon({ endpoint, credential, cwd: projectDir, agentDir });
    await daemon.start();

    const client = connectClient(endpoint);
    await client.authenticate();

    const before = await client.request('providers.list');
    expect(before.providers.length).toBeGreaterThan(0);

    const saved = await client.request('providers.models.set', {
      providerId: 'example-gateway',
      label: 'Example gateway',
      baseUrl: 'https://gateway.example.test/v1',
      api: 'openai-completions',
      models: [{ id: 'example-model' }],
    });
    expect(saved).toEqual({ config: expect.objectContaining({ providerId: 'example-gateway' }) });

    const after = await client.request('providers.list');
    expect(after.providers.map((provider) => provider.id)).toContain('example-gateway');

    // Nothing was sent, so Pi wrote no session file.
    const sessionDirs = await readdir(join(agentDir, 'sessions'));
    for (const dir of sessionDirs) {
      expect(await readdir(join(agentDir, 'sessions', dir))).toEqual([]);
    }

    client.close();
  }, 120_000);

  // Pi's CLI loads its llama.cpp built-in by default. A server saved through
  // `/login llama.cpp` in Pi must list its models here too, with no
  // models.json entry.
  it('lists the models of a llama.cpp server saved in Pi', async () => {
    llamaServer = createServer((request, response) => {
      if (request.url.split('?')[0] === '/models') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ data: [{ id: 'router-model', status: { value: 'sleeping' } }] }));
        return;
      }
      response.writeHead(404);
      response.end();
    });
    await new Promise((resolve) => llamaServer.listen(0, '127.0.0.1', resolve));
    const serverUrl = `http://127.0.0.1:${llamaServer.address().port}`;

    const root = await mkdtemp(join(tmpdir(), 'pichamber-pi-provider-llama-'));
    const projectDir = join(root, 'project');
    await mkdir(projectDir);
    const agentDir = join(root, 'agent');
    await mkdir(agentDir);
    // What `/login llama.cpp` in the Pi CLI saves.
    await writeFile(join(agentDir, 'auth.json'), JSON.stringify({
      'llama.cpp': { type: 'api_key', env: { LLAMA_BASE_URL: serverUrl } },
    }));
    originalAgentDirEnv = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;

    const endpoint = testDaemonEndpoint(root);
    const listLlamaModels = async (command) => {
      daemon = createSessionDaemon({ endpoint, credential, cwd: projectDir, agentDir });
      await daemon.start();
      const client = connectClient(endpoint);
      await client.authenticate();
      const { providers } = await client.request(command);
      client.close();
      await daemon.stop();
      daemon = undefined;
      return providers.find((provider) => provider.id === 'llama.cpp');
    };

    // Refresh catalog asks the server; Pi keeps the answer in its model
    // cache, so a later daemon lists the models without asking again.
    const refreshed = await listLlamaModels('providers.refresh');
    expect(refreshed).toMatchObject({ label: 'llama.cpp', authenticated: true });
    expect(refreshed.models.map((model) => model.id)).toContain('router-model');

    await new Promise((resolve) => llamaServer.close(resolve));
    llamaServer = undefined;
    const cached = await listLlamaModels('providers.list');
    expect(cached?.models.map((model) => model.id)).toContain('router-model');
  }, 120_000);
});
