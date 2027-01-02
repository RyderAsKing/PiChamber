import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

import {
  cleanUpRealPi, contextText, createRealPi, storedChat, storedUsage, withoutColors,
} from './real-pi-test-kit.js';

// The pinned Pi SDK for real: agent turns, tools, shell commands, MCP servers,
// background work, providers, and folders.
vi.setConfig({ testTimeout: 60_000 });
afterEach(cleanUpRealPi);

const THEME_COLOR = '\x1b[38;2;1;1;'; // How a theme colour is marked for clients.
const ofEvent = (frames, event) => frames.filter((frame) => frame.event === event);
const shownLines = (render) => withoutColors(render.join('\n'));
const messageTexts = (opened, role) => opened.messages.filter((item) => item.message.role === role).map((item) => item.message.text);
const sessionFiles = async (pi) => (await readdir(pi.agentDir, { recursive: true })).filter((name) => name.endsWith('.jsonl'));

const toolsExtension = (pi) => {
  const parameters = { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] };
  pi.registerTool({
    name: 'echo_tool',
    description: 'Echoes input',
    parameters,
    execute: async (_id, args) => ({ content: [{ type: 'text', text: `echo:${args.text}` }] }),
    renderCall: (args, theme) => ({ render: () => [theme.style(`[calling ${args.text}]`, { fg: 'accent', bold: true })] }),
    renderResult: (result, _options, theme, ctx) => ({
      render: () => [theme.style(`[got ${result.content[0].text}]`, { fg: 'success' }), ctx.keyHint('app.tools.expand', 'to expand')],
    }),
  });
  pi.registerTool({
    name: 'nested_tool',
    description: 'Runs echo_tool itself',
    parameters,
    execute: async (_id, args, _signal, _onUpdate, ctx) => {
      const { result } = await ctx.executeTool('echo_tool', { text: `sub-${args.text}` });
      return { content: [{ type: 'text', text: `wrapped:${result.content[0].text}` }] };
    },
  });
};

it('streams a turn, runs and draws tools, saves the session, and delivers what was queued', async () => {
  let finishSlowTurn;
  const pi = await createRealPi({
    extensions: { tools: toolsExtension },
    script: [
      (context) => `Reply: ${contextText(context).split('\n').at(-1)}`,
      { tool: 'echo_tool', id: 'call-echo', args: { text: 'payload' } },
      'Echoed.',
      { tool: 'nested_tool', id: 'call-nested', args: { text: 'payload' } },
      'Nested.',
      () => new Promise((resolve) => { finishSlowTurn = () => resolve('Slow.'); }),
      'After the steer.',
      'After the follow-up.',
    ],
  });
  const { request, create, device, turn } = await pi.start();
  const sessionId = await create({ cwd: pi.project });

  const plain = await turn(sessionId, 'hello');
  expect(ofEvent(plain, 'assistant.message.start').map((frame) => frame.payload.role)).toEqual(['user', 'assistant']);
  expect(ofEvent(plain, 'assistant.message.delta').map((frame) => frame.payload.delta).join('')).toBe('Reply: hello');
  expect(ofEvent(plain, 'assistant.message.end').at(-1).payload).toMatchObject({
    text: 'Reply: hello',
    usage: { input: expect.any(Number), output: expect.any(Number), totalTokens: expect.any(Number), cost: { total: 0 } },
  });
  expect(await readdir(pi.sessionFolder())).toEqual([expect.stringContaining(sessionId)]);

  const echo = await turn(sessionId, 'use the tool');
  const [{ payload: started }] = ofEvent(echo, 'session.tool.start');
  expect(started.render.call[0]).toContain('[calling payload]');
  expect(started.render.call[0]).toContain(THEME_COLOR);
  const [{ payload: ended }] = ofEvent(echo, 'session.tool.end');
  expect(ended).toMatchObject({ toolCallId: 'call-echo', state: 'completed' });
  expect(ended.render.result[0]).toContain(THEME_COLOR);
  // Pi names no key in the hint, since PiChamber binds none.
  expect(shownLines(ended.render.result)).toBe('[got echo:payload]\nto expand');

  // A tool that runs another tool stays one row.
  const nested = await turn(sessionId, 'use the nested tool');
  const toolFrames = nested.filter((frame) => frame.event.startsWith('session.tool.'));
  expect(new Set(toolFrames.map((frame) => frame.payload.toolCallId))).toEqual(new Set(['call-nested']));
  expect(ofEvent(nested, 'session.tool.end')).toEqual([
    expect.objectContaining({ payload: expect.objectContaining({ state: 'completed', output: 'wrapped:echo:sub-payload' }) }),
  ]);

  device.forget();
  const slowPrompt = request('sessions.prompt', { sessionId, text: 'take your time' });
  await vi.waitFor(() => expect(finishSlowTurn).toBeDefined(), 20_000);
  await expect(request('sessions.followUp', { sessionId, text: 'a follow-up' })).resolves.toMatchObject({ accepted: true });
  await expect(request('sessions.steer', { sessionId, text: 'a steer' })).resolves.toMatchObject({ accepted: true });
  finishSlowTurn();
  await slowPrompt;
  const { sequence: lastReply } = await device.next('assistant.message.end', (payload) => payload.text === 'After the follow-up.');
  await device.next('session.lifecycle', (payload, frame) => payload.state === 'idle' && frame.sequence > lastReply);
  expect(messageTexts(await request('sessions.open', { sessionId }), 'user'))
    .toEqual(['hello', 'use the tool', 'use the nested tool', 'take your time', 'a steer', 'a follow-up']);
  expect(device.all('session.error')).toEqual([]);
});

it('refuses a first prompt with no usable model, and saves nothing', async () => {
  const pi = await createRealPi({ model: false });
  const { request, create, device } = await pi.start();
  const sessionId = await create({ cwd: pi.project });

  await expect(request('sessions.prompt', { sessionId, text: 'hello' })).rejects.toThrow();
  await device.caughtUp();
  expect(device.all('assistant.message.start')).toEqual([]);
  expect(await sessionFiles(pi)).toEqual([]);
});

it('shows a stored session as it was written, without rows for context edits and usage', async () => {
  const pi = await createRealPi({ model: false });
  await pi.storeSession('5d0c1f0e-6a55-4f0e-9d0a-3b8b3d5a7c11', [
    ...storedChat('What is 2+2?', '4'),
    { type: 'context_edit', targetId: '00000001', replacement: null },
    storedUsage,
  ]);
  const { request } = await pi.start();
  const opened = await request('sessions.open', { sessionId: '5d0c1f0e-6a55-4f0e-9d0a-3b8b3d5a7c11', directory: pi.project });
  expect(opened.messages.map((item) => [item.message.role, item.message.text])).toEqual([['user', 'What is 2+2?'], ['assistant', '4']]);
});

it('runs shell commands: streamed, hidden from the model, taken over, held during a turn, and stopped', async () => {
  let finishSlowTurn;
  const whatTheModelSaw = (context) => `visible=${contextText(context).includes('visible-marker')} hidden=${contextText(context).includes('hidden-marker')}`;
  const pi = await createRealPi({
    extensions: {
      shell: (api) => api.on('user_bash', ({ command }) => (command === 'mine'
        ? { result: { output: 'from the extension\n', exitCode: 0, cancelled: false, truncated: false } }
        : undefined)),
    },
    script: [whatTheModelSaw, () => new Promise((resolve) => { finishSlowTurn = () => resolve('Slow.'); })],
  });
  const { request, create, device, turn } = await pi.start();
  const sessionId = await create({ cwd: pi.project });
  const start = async (command, options = {}) => {
    device.forget();
    const { accepted, id } = await request('sessions.bash', { sessionId, command, ...options });
    expect(accepted).toBe(true);
    return id;
  };
  const recorded = async (id) => (await device.next('session.bash.recorded', (payload) => payload.id === id)).payload.message.details;
  const phase = (id, name) => device.next('session.bash', ({ bash }) => bash.id === id && bash.phase === name);

  const visible = await start('echo visible-marker');
  expect(await recorded(visible)).toMatchObject({ command: 'echo visible-marker', output: 'visible-marker\n', exitCode: 0 });
  await phase(visible, 'running');
  expect(device.all('session.bash.output').map((frame) => frame.payload.delta).join('')).toBe('visible-marker\n');
  expect(await recorded(await start('echo hidden-marker', { excludeFromContext: true }))).toMatchObject({ excludeFromContext: true });
  expect(await recorded(await start('mine'))).toMatchObject({ output: 'from the extension\n', exitCode: 0 });
  expect(ofEvent(await turn(sessionId, 'what ran?'), 'assistant.message.end').at(-1).payload.text).toBe('visible=true hidden=false');

  // A command that ends during a turn is recorded after the turn's reply.
  await request('sessions.prompt', { sessionId, text: 'take your time' });
  await vi.waitFor(() => expect(finishSlowTurn).toBeDefined(), 20_000);
  const held = await start('echo held');
  await phase(held, 'completed');
  await device.caughtUp();
  expect(device.all('session.bash.recorded')).toEqual([]);
  finishSlowTurn();
  await recorded(held);
  const order = device.frames.map((frame) => frame.event);
  expect(order.indexOf('session.bash.recorded')).toBeGreaterThan(order.indexOf('assistant.message.end'));

  const sleeping = await start('sleep 30');
  await phase(sleeping, 'running');
  await request('sessions.abortBash', { sessionId });
  expect(await recorded(sleeping)).toMatchObject({ cancelled: true });

  const opened = await request('sessions.open', { sessionId });
  expect(opened.bashExecutions).toEqual([]);
  expect(opened.messages.filter((item) => item.message.customType === 'pichamber.bash').map((item) => item.message.details.command))
    .toEqual(['echo visible-marker', 'echo hidden-marker', 'mine', 'echo held', 'sleep 30']);
  const [file] = await sessionFiles(pi);
  expect((await readFile(join(pi.agentDir, file), 'utf8')).match(/"role":"bashExecution"/g)).toHaveLength(5);
});

// A small MCP server on stdio with one `echo` tool.
const MCP_SERVER = `
import { createInterface } from 'node:readline';
import { writeFileSync } from 'node:fs';
writeFileSync(process.argv[2], String(process.pid));
const answers = {
  initialize: () => ({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1.0.0' } }),
  'tools/list': () => ({ tools: [{ name: 'echo', description: 'Echoes text', inputSchema: {
    type: 'object', properties: { text: { type: 'string' }, delayMs: { type: 'number' } }, required: ['text'] } }] }),
  'tools/call': async ({ arguments: { text, delayMs = 0 } }) => {
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    return { content: [{ type: 'text', text: 'fixture-echo:' + text }] };
  },
  'resources/list': () => ({ resources: [] }),
  'prompts/list': () => ({ prompts: [] }),
  ping: () => ({}),
};
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  const reply = answers[method] ? { result: await answers[method](params) } : { error: { code: -32601, message: 'Method not found' } };
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...reply }) + '\\n');
}
`;

it('calls MCP tools directly, from a script, and after a search, and stops the servers with the daemon', async () => {
  const pi = await createRealPi({
    script: [
      { tool: 'mcp__direct__echo', id: 'call-direct', args: { text: 'one' } },
      'Direct done.',
      {
        tool: 'codemode',
        id: 'call-script',
        // Slower than the pause between two drawings of a running tool.
        args: { code: "const r = await tools.mcp__scripted__echo({ text: 'two', delayMs: 700 }); return 'script:' + r.content[0].text;" },
      },
      'Script done.',
      { tool: 'tool_search', id: 'call-search', args: { query: 'echo' } },
      { tool: 'mcp__searched__echo', id: 'call-found', args: { text: 'three' } },
      'Search done.',
    ],
  });
  const serverFile = join(pi.root, 'mcp-server.mjs');
  await writeFile(serverFile, MCP_SERVER);
  const server = (name, exposure) => ({ [name]: { command: process.execPath, args: [serverFile, join(pi.root, `${name}.pid`)], exposure } });
  await writeFile(join(pi.agentDir, 'mcp.json'), JSON.stringify({
    mcpServers: {
      ...server('direct', 'direct'),
      ...server('scripted', 'codemode'),
      ...server('searched', 'deferred'),
      // One that cannot start must not disturb the turns.
      broken: { command: 'no-such-command-for-mcp' },
    },
  }));
  const { request, create, device, turn, stop } = await pi.start();
  const sessionId = await create({ cwd: pi.project });
  const toolRows = (frames) => ofEvent(frames, 'session.tool.end').map(({ payload }) => [payload.toolCallId, payload.state]);
  const drawn = (frames, id) => shownLines(ofEvent(frames, 'session.tool.end').find(({ payload }) => payload.toolCallId === id).payload.render.result);

  const direct = await turn(sessionId, 'direct');
  expect(toolRows(direct)).toEqual([['call-direct', 'completed']]);
  expect(ofEvent(direct, 'session.tool.start')[0].payload.render.call).toBeDefined();
  expect(drawn(direct, 'call-direct')).toContain('fixture-echo:one');
  expect(ofEvent(direct, 'assistant.message.end').at(-1).payload.text).toBe('Direct done.');

  // The script's own call shows inside its row while it runs, never as a row.
  const script = await turn(sessionId, 'script');
  expect(toolRows(script)).toEqual([['call-script', 'completed']]);
  const whileRunning = ofEvent(script, 'session.tool.update').map(({ payload }) => payload.render?.result?.join('\n') ?? '');
  expect(whileRunning.some((text) => text.includes('mcp__scripted__echo') && text.includes('…'))).toBe(true);
  expect(whileRunning.join('')).not.toContain('script:fixture');
  expect(drawn(script, 'call-script')).toContain('mcp__scripted__echo');
  expect(drawn(script, 'call-script')).toContain('script:fixture-echo:two');

  const search = await turn(sessionId, 'search');
  expect(toolRows(search)).toEqual([['call-search', 'completed'], ['call-found', 'completed']]);
  expect(drawn(search, 'call-found')).toContain('fixture-echo:three');
  expect(device.all('session.error')).toEqual([]);

  // `/mcp` opens Pi's own manager as a surface.
  device.forget();
  await request('sessions.prompt', { sessionId, text: '/mcp' });
  const { surfaceId, ...surface } = (await device.next('extension.custom')).payload;
  expect(surface).toMatchObject({ title: '/mcp', capturing: true });
  await device.next('extension.custom.frame', (payload) => payload.surfaceId === surfaceId && payload.lines?.join('').includes('direct'));
  await request('extensions.custom.close', { sessionId, surfaceId });
  await device.next('extension.custom.dismiss', (payload) => payload.surfaceId === surfaceId);

  const pids = await Promise.all(['direct', 'scripted', 'searched'].map((name) => readFile(join(pi.root, `${name}.pid`), 'utf8').then(Number)));
  await stop();
  const isRunning = (pid) => {
    try { return process.kill(pid, 0); } catch { return false; }
  };
  await vi.waitFor(() => expect(pids.filter(isRunning)).toEqual([]), 10_000);
});

it.each([
  { title: 'loads Pi\'s built-ins', extra: {}, builtins: ['codemode', 'mcp', 'tool-search'], mcpCommands: 1 },
  { title: 'leaves out a built-in turned off in settings', extra: { settings: { extensions: ['-builtin:mcp'] } }, builtins: ['codemode', 'tool-search'], mcpCommands: 0 },
  {
    title: 'lets an installed extension take the place of a built-in',
    extra: { extensions: { mine: (pi) => pi.registerCommand('mcp', { description: 'Mine', handler: async () => {} }) } },
    builtins: ['codemode', 'tool-search'],
    mcpCommands: 1,
    description: 'Mine',
  },
])('$title', async ({ extra, builtins, mcpCommands, description }) => {
  const pi = await createRealPi({ model: false, ...extra });
  const { request } = await pi.start();
  const { extensions, commands } = await request('extensions.list');
  const names = extensions.map((extension) => extension.name);
  expect(['codemode', 'mcp', 'tool-search'].filter((name) => names.includes(`builtin:${name}`))).toEqual(builtins);
  const mcp = commands.filter((command) => command.name === 'mcp');
  expect(mcp).toHaveLength(mcpCommands);
  if (description) expect(mcp[0].description).toBe(description);
});

// How extensions such as pi-subagents say that work outlives a turn.
const livenessRegistry = () => globalThis[Symbol.for('@agegr/pi-web/session-liveness/v1')];
const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

it('keeps an idle session loaded for background work, lets the result wake it, then unloads it', async () => {
  const idleTimeoutMs = 250;
  let finishWork;
  const backgroundWork = (api) => {
    api.on('session_start', (_event, ctx) => {
      livenessRegistry().register({ name: 'work', sessionId: ctx.sessionManager.getSessionId(), isActive: () => finishWork !== undefined });
    });
    api.registerTool({
      name: 'start_work',
      description: 'Starts work that outlives this turn',
      parameters: { type: 'object', properties: {} },
      execute: async () => {
        finishWork = () => {
          finishWork = undefined;
          api.sendMessage({ customType: 'work-result', content: 'Work finished', display: true }, { triggerTurn: true });
        };
        return { content: [{ type: 'text', text: 'started' }] };
      },
    });
  };
  const pi = await createRealPi({
    extensions: { work: backgroundWork },
    script: [{ tool: 'start_work', id: 'call-work' }, 'Launched.', 'Result received.'],
  });
  const { request, create, device, turn } = await pi.start({ idleTimeoutMs });
  const loaded = async () => (await request('runtime.health')).residentSessions;
  const sessionId = await create({ cwd: pi.project });
  await turn(sessionId, 'start the work');

  await sleep(idleTimeoutMs * 4);
  expect(await loaded()).toBe(1);
  finishWork();
  await device.next('assistant.message.end', (payload) => payload.text === 'Result received.');
  await vi.waitFor(async () => expect(await loaded()).toBe(0), 20_000);
  expect(messageTexts(await request('sessions.open', { sessionId }), 'assistant')).toEqual(expect.arrayContaining(['Launched.', 'Result received.']));
});

it('lets an extension shut its session down while work is reported, once its dialog is answered', async () => {
  const idleTimeoutMs = 250;
  const pi = await createRealPi({
    extensions: {
      closer: (api) => api.registerCommand('close', {
        description: 'Shut down behind a dialog',
        handler: async (_args, ctx) => {
          ctx.shutdown();
          void ctx.ui.confirm('Work', 'Still there?').catch(() => {});
        },
      }),
    },
  });
  const { request, create, device } = await pi.start({ idleTimeoutMs });
  const loaded = async () => (await request('runtime.health')).residentSessions;
  const sessionId = await create({ cwd: pi.project });
  const release = livenessRegistry().register({ name: 'always-working', sessionId, isActive: () => true });
  try {
    await request('sessions.prompt', { sessionId, text: '/close' });
    const { requestId } = (await device.next('extension.dialog')).payload;
    await sleep(idleTimeoutMs * 3);
    expect(await loaded()).toBe(1);
    await expect(request('extensions.respond', { sessionId, requestId, confirmed: true })).resolves.toEqual({ resolved: true });
    await vi.waitFor(async () => expect(await loaded()).toBe(0), 20_000);
  } finally {
    release();
  }
});

// #252: Pi names a file for a new session but writes it with the first
// message. Saving a provider restarts Pi, which must not look for that file.
it('keeps listing providers after one is saved before any message', async () => {
  const pi = await createRealPi({ model: false });
  const { request } = await pi.start();
  expect((await request('providers.list')).providers.length).toBeGreaterThan(0);
  await expect(request('providers.models.set', {
    providerId: 'example-gateway',
    label: 'Example gateway',
    baseUrl: 'https://gateway.example.test/v1',
    api: 'openai-completions',
    models: [{ id: 'example-model' }],
  })).resolves.toEqual({ config: expect.objectContaining({ providerId: 'example-gateway' }) });
  expect((await request('providers.list')).providers.map((provider) => provider.id)).toContain('example-gateway');
  expect(await sessionFiles(pi)).toEqual([]);
});

it('lists the models of a llama.cpp server saved in Pi, also when the server is gone later', async () => {
  // Pi reads a sleeping model's thinking levels from /props.
  const answers = {
    '/models': { data: [{ id: 'router-model', status: { value: 'sleeping' } }] },
    '/props': { chat_template_caps: { reasoning_effort_levels: ['low', 'medium', 'xhigh'] } },
  };
  const server = createServer((incoming, response) => {
    const answer = answers[incoming.url.split('?')[0]];
    response.writeHead(answer ? 200 : 404, { 'content-type': 'application/json' });
    response.end(JSON.stringify(answer ?? {}));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const pi = await createRealPi({ model: false });
  vi.stubEnv('PI_OFFLINE', undefined);
  // What `/login llama.cpp` saves in Pi.
  await writeFile(join(pi.agentDir, 'auth.json'), JSON.stringify({
    'llama.cpp': { type: 'api_key', env: { LLAMA_BASE_URL: `http://127.0.0.1:${server.address().port}` } },
  }));
  const llama = ({ providers }) => providers.find((provider) => provider.id === 'llama.cpp');

  const first = await pi.start();
  const refreshed = llama(await first.request('providers.refresh'));
  await first.stop();
  await new Promise((resolve) => server.close(resolve));
  expect(refreshed).toMatchObject({ label: 'llama.cpp', authenticated: true });
  const model = expect.objectContaining({ id: 'router-model', thinkingLevels: ['off', 'low', 'medium', 'xhigh'] });
  expect(refreshed.models).toContainEqual(model);

  const second = await pi.start({ name: 'later' });
  expect(llama(await second.request('providers.list')).models).toContainEqual(model);
});

// #199: whichever folder Pi started in first must not answer for another.
it('keeps two folders apart: their sessions, skills, and prompts', async () => {
  const pi = await createRealPi({ model: false });
  const folder = async (name) => {
    const directory = await pi.folder(name);
    await mkdir(join(directory, '.pi', 'prompts'), { recursive: true });
    await mkdir(join(directory, '.pi', 'skills', `${name}-skill`), { recursive: true });
    await writeFile(join(directory, '.pi', 'prompts', `${name}-prompt.md`), 'Body\n');
    await writeFile(join(directory, '.pi', 'skills', `${name}-skill`, 'SKILL.md'), `---\nname: ${name}-skill\ndescription: A skill\n---\nBody\n`);
    return directory;
  };
  const alpha = await folder('alpha');
  const beta = await folder('beta');
  const { request, create } = await pi.start({ cwd: beta });
  const titles = async (directory) => (await request('sessions.list', { directory })).sessions.map(({ session }) => [session.id, session.title]);

  for (const [directory, name] of [[beta, 'beta'], [alpha, 'alpha']]) {
    expect(await titles(directory)).toEqual([]);
    const { skills, prompts } = await request('resources.list', { directory });
    expect([skills, prompts].map((items) => items.map((item) => item.name))).toEqual([[`${name}-skill`], [`${name}-prompt`]]);
    expect((await request('extensions.list', { directory })).directory).toBe(directory);
  }

  const inAlpha = await create({ cwd: alpha });
  const inBeta = await create({ cwd: beta, title: 'Beta work' });
  await request('sessions.rename', { directory: alpha, sessionId: inAlpha, title: 'Alpha work' });
  expect(await titles(alpha)).toEqual([[inAlpha, 'Alpha work']]);
  expect(await titles(beta)).toEqual([[inBeta, 'Beta work']]);
  await request('sessions.delete', { directory: alpha, sessionId: inAlpha });
  expect(await titles(alpha)).toEqual([]);
  expect(await titles(beta)).toEqual([[inBeta, 'Beta work']]);
});
