import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { cleanUpRealPi, contextText, createRealPi, storedChat } from './real-pi-test-kit.js';

// Extensions on the pinned Pi SDK for real: dialogs, cards, controls, panels,
// their on/off settings, questions asked while a session starts, and the
// bundled plugins.
vi.setConfig({ testTimeout: 60_000 });
afterEach(cleanUpRealPi);

const VISUALS_ENTRY = fileURLToPath(new URL('../../../../plugins/visuals/extension.js', import.meta.url));
const SUBAGENTS_ENTRY = fileURLToPath(new URL('../../../../plugins/subagents/extension.js', import.meta.url));
const command = (pi, name, handler) => pi.registerCommand(name, { description: name, handler });
const isIdle = (payload) => payload.state === 'idle';

describe('an extension\'s command', () => {
  const card = (ctx, id, body) => globalThis.pichamber.card(ctx, { id, title: 'Card', component: 'markdown', props: { body } });
  const demo = (pi) => {
    // Saved like any other, though the daemon does not know the session yet.
    pi.on('session_start', (_event, ctx) => card(ctx, 'start', 'ready'));
    command(pi, 'ask', async (_args, ctx) => {
      const confirmed = await ctx.ui.confirm('Launch?', 'This cannot be undone');
      await card(ctx, 'answer', confirmed ? 'confirmed' : 'declined');
      pi.sendMessage({ customType: 'demo-note', content: 'Dialog answered', display: true, details: { confirmed } });
    });
    command(pi, 'job', async (_args, ctx) => {
      await card(ctx, 'job', 'Started');
      await card(ctx, 'job', 'Done');
    });
    command(pi, 'state', async (_args, ctx) => {
      pi.setSessionName('Named by the extension');
      pi.setLabel(ctx.sessionManager.getLeafId(), 'checkpoint');
      ctx.ui.setEditorText('a draft');
      ctx.ui.setTitle('Window title');
      pi.unregisterProvider('not-registered');
    });
    command(pi, 'again', (_args, ctx) => ctx.reload());
    command(pi, 'close', async (_args, ctx) => ctx.shutdown());
  };

  it('asks, shows cards, changes the session, reloads, and closes it', async () => {
    const pi = await createRealPi({ extensions: { demo }, model: false });
    const { request, create, device } = await pi.start();
    const sessionId = await create({ cwd: pi.project });
    const { extensions, commands } = await request('extensions.list');
    expect(extensions.map((extension) => extension.name)).toContain('demo');
    expect(commands.map((entry) => entry.name)).toContain('ask');
    const run = (name) => {
      device.forget();
      return request('sessions.prompt', { sessionId, text: `/${name}` });
    };
    const shownCard = (body) => device.next('extension.entry', (payload) => payload.data?.props?.body === body);
    const extensionRows = async () => (await request('sessions.open', { sessionId })).messages
      .map((item) => item.message).filter((message) => message.role === 'extension');

    // The prompt is only answered once the command is done, so the dialog is
    // answered while it still waits.
    const asking = run('ask');
    const { payload: dialog } = await device.next('extension.dialog');
    expect(dialog).toMatchObject({ method: 'confirm', title: 'Launch?' });
    await request('extensions.respond', { requestId: dialog.requestId, confirmed: true });
    await asking;
    expect((await shownCard('confirmed')).payload.customType).toBe('pichamber.card');
    expect((await device.next('extension.message')).payload).toMatchObject({ customType: 'demo-note', text: 'Dialog answered' });
    await device.next('session.lifecycle', isIdle);
    expect((await extensionRows()).map((row) => row.customType).sort()).toEqual(['demo-note', 'pichamber.card', 'pichamber.card']);

    // A card shown again under its id changes the one already there.
    await run('job');
    const started = (await shownCard('Started')).payload;
    expect((await shownCard('Done')).payload).toMatchObject({ id: started.id, createdAt: started.createdAt });
    expect((await extensionRows()).filter((row) => row.data?.id === 'job'))
      .toEqual([expect.objectContaining({ id: started.id, data: expect.objectContaining({ props: { body: 'Done' } }) })]);

    await run('state');
    await device.next('session.updated', (payload) => payload.title === 'Named by the extension');
    await device.next('session.tree.updated');
    await device.next('extension.editor', (payload) => payload.text === 'a draft');
    await device.next('extension.title', (payload) => payload.title === 'Window title');
    await device.next('extension.catalog', (payload) => payload.providers === true);
    expect(JSON.stringify((await request('sessions.tree', { sessionId })).nodes)).toContain('"label":"checkpoint"');

    await run('again');
    await device.next('extension.catalog', (payload) => payload.providers && payload.resources && payload.commands);
    await device.next('extension.title', (payload) => payload.title === undefined);

    await run('close');
    await device.next('session.lifecycle', isIdle);
    await vi.waitFor(async () => expect(await request('runtime.health')).toMatchObject({ state: 'ready', residentSessions: 0 }), 20_000);
  });
});

// #332: an extension that finds interrupted work asks about it while its
// session is being opened. The answer is saved, so it asks only once.
describe('a question asked while a session starts', () => {
  const askOnceAtStart = (ask) => (pi) => pi.on('session_start', async (_event, ctx) => {
    const entries = ctx.sessionManager.getEntries();
    if (!entries.some((entry) => entry.type === 'message') || entries.some((entry) => entry.customType === 'choice')) return;
    pi.appendEntry('choice', { choice: await ask(ctx) });
  });
  const select = (ctx) => ctx.ui.select('1 interrupted workflow', ['Resume', 'Skip']);
  const component = (ctx) => ctx.ui.custom((_tui, _theme, _keys, done) => ({
    render: () => ['1 interrupted workflow. Enter resumes.'],
    handleInput: (data) => { if (data === '\r') done('Resume'); },
    invalidate: () => {},
  }));
  const sessionId = '01a26716-a7ef-748d-93a7-e29d684df087';
  const IDLE = 250;
  const startAsking = async (ask) => {
    const pi = await createRealPi({ extensions: { asker: askOnceAtStart(ask) }, model: false });
    await pi.storeSession(sessionId, storedChat('hi', 'hello'));
    // The daemon's own folder is another one, to see which one is reported.
    const daemon = await pi.start({ cwd: await pi.folder('elsewhere'), idleTimeoutMs: IDLE });
    return {
      ...daemon,
      directory: pi.project,
      open: () => daemon.request('sessions.open', { sessionId, directory: pi.project }),
      loaded: async () => (await daemon.request('runtime.health')).residentSessions,
    };
  };

  it.each([
    {
      kind: 'dialog',
      ask: select,
      list: 'extensionDialogs',
      shown: { method: 'select', title: '1 interrupted workflow', options: ['Resume', 'Skip'] },
      id: 'requestId',
      event: 'extension.dialog',
      answer: (requestId) => ['extensions.respond', { requestId, value: 'Skip' }],
    },
    {
      kind: 'component',
      ask: component,
      list: 'extensionSurfaces',
      shown: { mode: 'inline', capturing: true },
      id: 'surfaceId',
      event: 'extension.custom',
      answer: (surfaceId) => ['extensions.custom.input', { sessionId, surfaceId, clientId: 'phone', items: ['\r'] }],
    },
  ])('is answered from the opened session: $kind', async ({ ask, list, shown, id, event, answer }) => {
    const { request, device, directory, open, loaded } = await startAsking(ask);
    const opened = await open();
    expect(opened.messages.map((item) => item.message.text)).toEqual(['hi', 'hello']);
    expect(opened[list]).toEqual([expect.objectContaining(shown)]);
    expect(opened.inputState.pending).toMatchObject({ count: 1, kind: 'input' });
    const question = opened[list][0][id];
    const asked = await device.next(event, (payload) => payload[id] === question);
    expect(asked.payload.directory).toBe(directory);
    expect(asked.sequence).toBeLessThanOrEqual(opened.lastSequence);
    expect((await request('sessions.pendingInput')).sessions).toEqual([expect.objectContaining({ sessionId, directory })]);

    // A reloaded page, or one of older messages, gets the same question, and
    // the session outlives its idle time while it waits.
    await new Promise((resolve) => setTimeout(resolve, IDLE * 4));
    expect(await loaded()).toBe(1);
    expect((await open())[list].map((item) => item[id])).toEqual([question]);
    expect((await request('sessions.messages', { sessionId, directory, limit: 1 }))[list].map((item) => item[id])).toEqual([question]);

    await request(...answer(question));
    expect((await device.next(`${event}.dismiss`, (payload) => payload[id] === question)).payload.directory).toBe(directory);
    await vi.waitFor(async () => expect(await loaded()).toBe(0), 20_000);
    const settled = await open();
    expect(settled[list]).toBeUndefined();
    expect(settled.inputState.pending).toBeNull();
    expect(settled.messages).toHaveLength(2);
  });

  it('goes away with a session that is deleted meanwhile', async () => {
    const { request, device, directory, open, loaded } = await startAsking(select);
    const [{ requestId }] = (await open()).extensionDialogs;
    await request('sessions.delete', { sessionId, directory });
    expect((await device.next('extension.dialog.dismiss')).payload).toMatchObject({ requestId, reason: 'session-closed' });
    await device.next('session.deleted', (payload) => payload.sessionId === sessionId);
    expect(await loaded()).toBe(0);
    await expect(open()).rejects.toMatchObject({ code: 'INVALID_SESSION' });
  });
});

describe('composer controls and card actions', () => {
  // Reports its mode in a control, as a permission-mode extension does.
  const startModes = async () => {
    const runs = [];
    const modes = (pi) => {
      let mode = 'economy';
      const option = (value) => ({ value, label: value, command: value });
      const declare = (ctx) => globalThis.pichamber.control(ctx, {
        id: 'mode', kind: 'cycle', label: 'Mode', value: mode, options: [option('economy'), option('balance')],
      });
      for (const name of ['economy', 'balance']) {
        command(pi, name, async (args, ctx) => {
          mode = name;
          runs.push([name, args]);
          await declare(ctx);
        });
      }
      pi.on('session_start', async (_event, ctx) => {
        await declare(ctx);
        await globalThis.pichamber.control(ctx, { id: 'ghost', kind: 'action', label: 'Ghost', command: 'not-registered' });
      });
    };
    const pi = await createRealPi({ extensions: { modes }, model: false });
    const daemon = await pi.start();
    const sessionId = await daemon.create({ cwd: pi.project });
    return { pi, runs, sessionId, ...daemon, open: () => daemon.request('sessions.open', { sessionId }) };
  };

  it('runs the command behind a control or a card action, never as a message to the model', async () => {
    const { request, device, sessionId, open, runs } = await startModes();
    const click = (id, value) => request('extensions.control', { sessionId, id, value });
    const act = (name, args) => request('extensions.command', { sessionId, command: name, args });
    expect((await open()).extensionControls.map((control) => [control.id, control.value])).toEqual([['mode', 'economy'], ['ghost', undefined]]);

    device.forget();
    await expect(click('mode', 'balance')).resolves.toEqual({ ran: true });
    await device.next('extension.control', ({ control }) => control?.id === 'mode' && control.value === 'balance');
    // It already has that value; and there is no such control.
    await expect(click('mode', 'balance')).resolves.toEqual({ ran: false });
    await expect(click('gone', 'balance')).resolves.toEqual({ ran: false });
    await expect(act('/economy', ' fast\nplease ')).resolves.toEqual({ ran: true });
    expect(runs).toEqual([['balance', ''], ['economy', 'fast please']]);

    await expect(click('mode', 'turbo')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(click('ghost')).rejects.toMatchObject({ code: 'CONTROL_UNAVAILABLE' });
    await expect(act('not-registered')).rejects.toMatchObject({ code: 'COMMAND_UNAVAILABLE' });
    await expect(act('a/b')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(act('balance', 3)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(runs).toHaveLength(2);
    expect((await open()).messages).toEqual([]);
  });

  it('holds a settings change until a running shell command ends, then drops the control', async () => {
    const { pi, request, device, sessionId, runs } = await startModes();
    const modes = (await request('extensions.config.list')).extensions.find((entry) => entry.name === 'modes.ts');
    const gate = join(pi.root, 'finish');
    const { id } = await request('sessions.bash', { sessionId, command: `until [ -e '${gate}' ]; do sleep 0.05; done; echo held` });
    // Turning it off restarts every session, which would end the command.
    await expect(request('extensions.config.set', { id: modes.id, scope: 'global', enabled: false })).resolves.toMatchObject({ deferred: true });
    await mkdir(gate);
    const recorded = await device.next('session.bash.recorded', (payload) => payload.id === id);
    expect(recorded.payload.message.details).toMatchObject({ output: 'held\n', exitCode: 0 });

    const { extensions } = await request('extensions.list', { directory: pi.project });
    expect(extensions.map((entry) => entry.name)).not.toContain('modes');
    await request('extensions.control', { sessionId, id: 'mode', value: 'balance' }).catch(() => {});
    expect(runs).toEqual([]);
  });
});

it('keeps panels live through updates, a reload, a draft that is sent, and the session\'s end', async () => {
  let reloaded = false;
  const panel = (ctx, fields) => globalThis.pichamber.panel(ctx, fields);
  const crew = (pi) => {
    command(pi, 'count', (args, ctx) => panel(ctx, { id: 'crew', count: Number(args) }));
    command(pi, 'drop', (_args, ctx) => panel(ctx, { id: 'crew', remove: true }));
    command(pi, 'again', (_args, ctx) => {
      reloaded = true;
      return ctx.reload();
    });
    pi.on('session_start', async (_event, ctx) => {
      // After a reload it declares `crew` again, but not `old`.
      if (reloaded) return panel(ctx, { id: 'crew', title: 'Crew', badge: 'reloaded' });
      const items = [{ id: 'run-1', title: 'Scout', status: { label: 'working' } }];
      await panel(ctx, { id: 'crew', title: 'Crew', count: 2, body: { blocks: [{ component: 'items', props: { items } }] } });
      await panel(ctx, { id: 'old', title: 'Old' });
    });
  };
  const pi = await createRealPi({ extensions: { crew }, model: false });
  const { request, create, device } = await pi.start();
  const sessionId = await create({ cwd: pi.project });
  const run = (name, args) => {
    device.forget();
    return request('extensions.command', { sessionId, command: name, args });
  };
  const panels = async () => (await request('sessions.open', { sessionId })).extensionPanels;
  const removed = (id) => device.next('extension.panel', (payload) => payload.id === id && payload.removed === true);

  const [first, old] = await panels();
  expect(first).toMatchObject({ id: 'crew', count: 2, body: { blocks: [{ props: { items: [{ id: 'run-1', title: 'Scout' }] } }] } });
  expect(old).toEqual({ id: 'old', title: 'Old' });
  await run('count', '5');
  expect((await device.next('extension.panel', (payload) => payload.panel?.count === 5)).payload.panel).toMatchObject({ id: 'crew', body: first.body });

  // Both stay up during the reload; what is not declared again goes shortly after.
  await run('again');
  expect((await panels()).map((entry) => entry.id)).toEqual(['crew', 'old']);
  await removed('old');
  expect(await panels()).toEqual([expect.objectContaining({ id: 'crew', badge: 'reloaded', count: 5 })]);
  expect(device.all('extension.panel').filter(({ payload }) => payload.id === 'crew' && payload.removed)).toEqual([]);
  await run('drop');
  await removed('crew');
  expect(await panels()).toEqual([]);

  reloaded = false;
  device.forget();
  const ids = (detail) => detail.extensionPanels.map((entry) => entry.id);
  const draft = await request('sessions.create', { cwd: pi.project, draft: true });
  expect(ids(draft)).toEqual(['crew', 'old']);
  expect((await device.next('extension.panel', (payload) => payload.sessionId === draft.session.id)).draft).toBe(true);
  const sent = await request('sessions.create', { cwd: pi.project, draftSessionId: draft.session.id, title: 'Sent' });
  expect([sent.session.id, ids(sent)]).toEqual([draft.session.id, ['crew', 'old']]);
  await request('sessions.delete', { sessionId: draft.session.id });
  await Promise.all([removed('crew'), removed('old')]);
});

describe('turning extensions on and off', () => {
  it('applies globally and per project at once, and leaves a distrusted project alone', async () => {
    const pi = await createRealPi({ extensions: { demo: (api) => command(api, 'demo', async () => {}) }, model: false });
    const { request } = await pi.start();
    const directory = pi.project;
    const isLoaded = async () => (await request('extensions.list', { directory })).extensions.some((entry) => entry.name === 'demo');
    const savedExtensions = async (...path) => JSON.parse(await readFile(join(...path), 'utf8')).extensions;
    const demo = ({ extensions }) => extensions.find((entry) => entry.name === 'demo.ts');
    const list = (payload) => request('extensions.config.list', payload);
    const set = (payload) => request('extensions.config.set', { id, ...payload });
    // The machine's paths stay out of the answers, but for the asked folder.
    const expectNoPaths = (answer) => expect(JSON.stringify({ ...answer, directory: undefined })).not.toContain(pi.root);

    expect(await isLoaded()).toBe(true);
    const listed = await list();
    const { id } = demo(listed);
    expect(demo(listed)).toMatchObject({ group: 'auto', scope: 'user', global: true });
    expectNoPaths(listed);

    const off = await set({ scope: 'global', enabled: false });
    expect([demo(off).global, off.deferred]).toEqual([false, undefined]);
    expect(await savedExtensions(pi.agentDir, 'settings.json')).toEqual(['-extensions/demo.ts']);
    expect(await isLoaded()).toBe(false);
    await set({ scope: 'global', enabled: true });
    expect(await isLoaded()).toBe(true);

    // Nothing in this project needs trust, so it counts as trusted.
    const fresh = await list({ directory });
    expect(fresh.project).toEqual({ available: true, trusted: true });
    expect(demo(fresh).project).toEqual({ state: 'inherit', inherited: true, enabled: true });
    const overridden = await set({ scope: 'project', state: 'unload', directory });
    expect(demo(overridden)).toMatchObject({ global: true, project: { state: 'unload', inherited: true, enabled: false } });
    expect(await savedExtensions(directory, '.pi', 'settings.json')).toContain(`-${join(pi.agentDir, 'extensions', 'demo.ts')}`);
    expectNoPaths(overridden);
    expect((await list({ directory })).project.trusted).toBe(true);

    await request('settings.set', { scope: 'project', directory, trust: false });
    const denied = await list({ directory });
    expect(denied.project).toEqual({ available: true, trusted: false });
    expect(denied.extensions.filter((entry) => entry.project !== undefined)).toEqual([]);
    await expect(set({ scope: 'project', state: 'inherit', directory })).rejects.toMatchObject({ code: 'PROJECT_UNTRUSTED' });
  });

  it('names the plugins and built-ins another extension took the place of', async () => {
    const taker = (api) => {
      api.registerTool({ name: 'render_html', description: 'Mine', parameters: { type: 'object', properties: {} }, execute: async () => ({ content: [] }) });
      command(api, 'mcp', async () => {});
    };
    const pi = await createRealPi({ extensions: { taker }, model: false });
    const { request } = await pi.start();
    const directory = pi.project;
    await request('plugins.configure', { plugins: [{ id: 'visuals', entry: VISUALS_ENTRY, replaceable: true, state: { global: {} } }] });
    // A folder Pi does not run in is unknown, and stays that way.
    expect((await request('extensions.config.list', { directory: await pi.folder('other') })).replaced).toBeUndefined();

    await request('extensions.list', { directory });
    const { extensions, replaced } = await request('extensions.config.list', { directory });
    const idOf = (name) => extensions.find((entry) => entry.name === name).id;
    const by = { id: idOf('taker.ts'), name: 'taker.ts' };
    expect(replaced).toEqual(expect.arrayContaining([
      { kind: 'plugin', id: 'visuals', registers: { kind: 'tool', name: 'render_html' }, by },
      { kind: 'builtin', id: idOf('mcp'), registers: { kind: 'command', name: 'mcp' }, by },
    ]));
    expect(JSON.stringify({ extensions, replaced })).not.toContain(pi.root);
    expect((await request('extensions.config.set', { id: by.id, scope: 'global', enabled: false })).replaced).toEqual([]);
  });
});

describe('the bundled plugins', () => {
  const plugins = (subagents = {}, sessions = {}) => ({
    plugins: [
      { id: 'visuals', entry: VISUALS_ENTRY, state: { global: { allowNetwork: false }, projects: {}, sessions: {} } },
      { id: 'subagents', entry: SUBAGENTS_ENTRY, state: { global: subagents, projects: {}, sessions } },
    ],
  });

  // Pi declares tools in system messages: the first lists them, later ones
  // add and remove some.
  const declaredTools = (context) => {
    const declared = new Set();
    for (const { role, sections, toolsAdded = [], toolsRemoved = [] } of context.messages) {
      if (role !== 'system') continue;
      for (const name of ['render_html', 'subagent']) {
        if (new RegExp(`\\b${name}\\b`).test(String(sections?.tools ?? '')) || toolsAdded.some((tool) => tool.name === name)) declared.add(name);
        if (toolsRemoved.some((tool) => tool.name === name)) declared.delete(name);
      }
    }
    return [...declared].sort().join(' ');
  };

  it('gives the model their tools only when configured, and follows the Sub-agents switch live', async () => {
    const pi = await createRealPi({
      script: [
        declaredTools,
        { tool: 'render_html', id: 'call-page', args: { title: 'Demo', html: '<p>hi</p>', height: 200 } },
        ...Array(5).fill(declaredTools),
      ],
    });
    const { request, create, turn } = await pi.start();
    const sessionId = await create({ cwd: pi.project });
    const toolsInTurn = async () => (await turn(sessionId, 'which tools?')).filter((frame) => frame.event === 'assistant.message.end').at(-1).payload.text;
    expect(await toolsInTurn()).toBe('');

    await expect(request('plugins.configure', plugins())).resolves.toEqual({
      plugins: [{ id: 'visuals', loaded: true }, { id: 'subagents', loaded: true }], enabledChanged: true, deferred: false,
    });
    const page = await turn(sessionId, 'draw');
    expect(page.find((frame) => frame.event === 'session.tool.end').payload).toMatchObject({
      toolName: 'render_html', state: 'completed', output: 'Rendered "Demo".', metadata: { title: 'Demo', html: '<p>hi</p>', height: 200 },
    });
    expect(page.filter((frame) => frame.event === 'assistant.message.end').at(-1).payload.text).toBe('render_html subagent');

    // Only its state changes here, so nothing restarts. A session's own
    // value wins over the global one, for that session alone.
    await expect(request('plugins.configure', plugins({ on: false }))).resolves.toMatchObject({ enabledChanged: false, deferred: false });
    expect(await toolsInTurn()).toBe('render_html');
    await request('plugins.configure', plugins({ on: false }, { 'another-session': { on: true } }));
    expect(await toolsInTurn()).toBe('render_html');
    await request('plugins.configure', plugins({ on: false }, { [sessionId]: { on: true } }));
    expect(await toolsInTurn()).toBe('render_html subagent');
  });

  it('lets the user pick between drawn choices, and tells the model what was picked', async () => {
    const options = [
      { label: 'Compact', html: '<p>compact</p>' },
      { label: 'Tall', description: 'Room for the logo', html: '<p>tall</p>' },
    ];
    let modelRead;
    const pi = await createRealPi({
      script: [
        { tool: 'render_choices', id: 'call-choices', args: { title: 'Which header?', options } },
        (context) => {
          modelRead = contextText(context);
          return 'Tall it is.';
        },
      ],
    });
    const { request, create, device } = await pi.start();
    await request('plugins.configure', plugins());
    const sessionId = await create({ cwd: pi.project });
    const openedCall = async () => (await request('sessions.open', { sessionId })).messages
      .flatMap((item) => item.parts).find((part) => part.toolCallId === 'call-choices');
    device.forget();
    await request('sessions.prompt', { sessionId, text: 'choose' });

    // The drawings arrive before the question that points at them.
    const { payload: question, sequence } = await device.next('extension.dialog');
    expect(question).toMatchObject({
      method: 'choose',
      title: 'Which header?',
      toolCallId: 'call-choices',
      allowNote: true,
      choices: [{ id: 'a', label: 'A: Compact' }, { id: 'b', label: 'B: Tall', description: 'Room for the logo' }],
    });
    const metadata = { title: 'Which header?', options: [{ id: 'a', ...options[0] }, { id: 'b', ...options[1] }], pichamberPlugin: 'visuals' };
    const shown = await device.next('session.tool.update');
    expect(shown.payload.metadata).toEqual(metadata);
    expect(shown.sequence).toBeLessThan(sequence);
    expect(await openedCall()).toMatchObject({ state: 'running', metadata });
    expect((await request('sessions.open', { sessionId })).extensionDialogs).toEqual([expect.objectContaining({ requestId: question.requestId })]);

    await request('extensions.respond', { sessionId, requestId: question.requestId, value: 'b', note: 'smaller logo' });
    await device.next('session.lifecycle', isIdle);
    const output = 'The user chose B: "Tall". Their note: "smaller logo"';
    expect(modelRead).toContain(output);
    expect(await openedCall()).toMatchObject({ state: 'completed', output, metadata: { ...metadata, answer: { id: 'b', note: 'smaller logo' } } });
    expect(device.all('extension.dialog.dismiss').map(({ payload }) => payload.requestId)).toEqual([question.requestId]);
  });
});
