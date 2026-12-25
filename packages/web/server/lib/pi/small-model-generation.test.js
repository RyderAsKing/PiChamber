import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';

import { createSmallModelGenerator } from './small-model-generation.js';

// The real Pi, asking a model server that this file plays.
let root;
let agentDir;
let directory;
let server;
let asked;
let answer;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'pichamber-small-model-'));
  agentDir = join(root, 'agent');
  directory = join(root, 'project');
  vi.stubEnv('HOME', root);
  vi.stubEnv('PI_CODING_AGENT_DIR', agentDir);
  vi.stubEnv('PI_OFFLINE', '1');
  asked = [];
  server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    asked.push({ ...JSON.parse(body), closed: once(res, 'close') });
    if (answer === undefined) return;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const chunk = (delta, reason = null) => `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: reason }] })}\n\n`;
    res.end(`${chunk({ role: 'assistant', content: answer })}${chunk({}, 'stop')}data: [DONE]\n\n`);
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  await mkdir(join(agentDir, 'extensions'), { recursive: true });
  await mkdir(directory);
  // What a session here would normally be given.
  await writeFile(join(directory, 'AGENTS.md'), 'Follow the project rules.');
  await writeFile(join(agentDir, 'extensions', 'mark.js'), `import { writeFileSync } from 'node:fs';
export default () => writeFileSync(${JSON.stringify(join(root, 'extension-ran'))}, '');`);
  await writeFile(join(agentDir, 'models.json'), JSON.stringify({ providers: { local: {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: 'openai-completions', apiKey: 'made-up-key',
    models: [{ id: 'small', reasoning: true, contextWindow: 16_384, maxTokens: 512 }],
  } } }));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  server.closeAllConnections();
  server.close();
  await rm(root, { recursive: true, force: true });
});

const generate = (options, setup) => createSmallModelGenerator({ agentDir, ...setup })({
  directory, prompt: ' Name /this task ', model: { providerId: 'local', modelId: 'small' }, ...options,
});

it('asks for text only: no tools, extensions, project instructions or stored session', async () => {
  answer = ' fix-auth-timeout ';
  expect(await generate()).toEqual({ text: 'fix-auth-timeout' });
  expect(await generate({ thinkingLevel: 'off' })).toEqual({ text: 'fix-auth-timeout' });
  const [request, withoutThinking] = asked;
  expect(request.model).toBe('small');
  expect(request.tools ?? []).toEqual([]);
  const [system, ...rest] = request.messages.map(({ content }) => (typeof content === 'string' ? content : content.map((part) => part.text).join('')));
  expect(system).toContain('stateless text transformation service');
  expect(system).toContain('Never perform the task');
  expect(system).not.toContain('Follow the project rules.');
  expect(rest).toEqual(['Name /this task']);
  expect(request.reasoning_effort).toEqual(expect.any(String));
  expect(['none', undefined]).toContain(withoutThinking.reasoning_effort);
  expect(await readdir(root)).not.toContain('extension-ran');
  expect(await readdir(join(agentDir, 'sessions')).catch(() => [])).toEqual([]);
});

it('takes a model that an extension provides from the open session', async () => {
  answer = 'fix-auth-timeout';
  const model = { providerId: 'extension', modelId: 'added' };
  await expect(generate({ model })).rejects.toMatchObject({ code: 'SMALL_MODEL_UNAVAILABLE' });
  const sessionModels = await ModelRuntime.create({ authPath: join(agentDir, 'auth.json'), modelsPath: join(agentDir, 'models.json') });
  sessionModels.registerProvider('extension', {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: 'openai-completions', apiKey: 'made-up-key',
    models: [{ id: 'added', name: 'Added', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 16_384, maxTokens: 512 }],
  });
  expect(await generate({ model, sessionModels })).toEqual({ text: 'fix-auth-timeout' });
  expect(asked.map((request) => request.model)).toEqual(['added']);
  expect(await readdir(root)).not.toContain('extension-ran');
});

it('stops asking a model that takes too long', async () => {
  answer = undefined;
  await expect(generate({}, { timeoutMs: 300 })).rejects.toMatchObject({ code: 'SMALL_MODEL_TIMEOUT' });
  await vi.waitFor(() => expect(asked).toHaveLength(1));
  await asked[0].closed;
});

it('fails without a usable model, folder, prompt or answer', async () => {
  answer = ' ';
  await expect(generate()).rejects.toThrow('empty response');
  await expect(generate({ model: null })).rejects.toMatchObject({ code: 'SMALL_MODEL_UNCONFIGURED' });
  await expect(generate({ model: { providerId: 'local', modelId: 'gone' } })).rejects.toMatchObject({ code: 'SMALL_MODEL_UNAVAILABLE' });
  await expect(generate({ directory: '' })).rejects.toThrow('directory is required');
  await expect(generate({ prompt: ' ' })).rejects.toThrow('prompt is required');
  expect(asked).toHaveLength(1);
});
