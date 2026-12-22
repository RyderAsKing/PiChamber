import { afterEach, describe, expect, it, vi } from 'vitest';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { createExtensionBridge } from './extension-bridge.js';
import { cleanUpPi, createPi, userEntry } from './pi-test-kit.js';

const CREATED = '2026-01-01T00:00:00.000Z';
const TERMINAL = { background: '#ffffff', foreground: '#000000', palette: Array(16).fill('#808080') };

afterEach(cleanUpPi);

/** One open session with extensions bound: `ui` is what extensions call `ctx.ui`. */
const startSession = async ({ entries = [], piSettings, ...options } = {}) => {
  const catalog = [];
  const pi = await createPi({
    prepare: (session) => {
      for (const method of ['registerProvider', 'registerNativeProvider', 'unregisterProvider']) {
        session.modelRuntime[method] = (...args) => catalog.push([method, ...args]);
      }
      session.sessionManager.appendLabelChange = (...args) => catalog.push(['label', ...args]);
      session.reload = async () => { catalog.push(['reload']); };
      session.waitForIdle = async () => {};
    },
  });
  if (piSettings) await writeFile(join(pi.agentDir, 'settings.json'), piSettings);
  await pi.addSession('ext', { entries });
  const daemon = await pi.start({ resolveExtensionMode: () => 'tui', ...options });
  const target = { sessionId: 'ext', directory: pi.project };
  const open = () => daemon.request('sessions.open', target);
  await open();
  const events = await daemon.watch();
  const { session } = pi;
  const ui = session.bindings.uiContext;
  /** The next dialog with this title, and how to answer it. */
  const dialog = async (title) => {
    const { payload } = await events.next('extension.dialog', (shown) => shown.title === title);
    return { ...payload, answer: (response) => daemon.request('extensions.respond', { requestId: payload.requestId, ...response }) };
  };
  const dismissal = async (requestId) => (await events.next('extension.dialog.dismiss', (payload) => payload.requestId === requestId)).payload.reason;
  return { pi, daemon, target, open, events, session, ui, ctx: { ui }, catalog, dialog, dismissal };
};

describe('dialogs', () => {
  it('asks, counts what waits, and resolves each call with its own answer', async () => {
    const { ui, events, dialog, dismissal, session } = await startSession();
    expect(session.bindings.mode).toBe('tui');
    const confirmed = ui.confirm('Dangerous?', 'Allow rm -rf?');
    const chosen = ui.select('Pick one:', ['A', 'B']);
    const named = ui.input('Name?', 'placeholder');
    const [confirm, select, input] = [await dialog('Dangerous?'), await dialog('Pick one:'), await dialog('Name?')];
    expect(confirm).toMatchObject({ sessionId: 'ext', method: 'confirm', message: 'Allow rm -rf?' });
    expect(select).toMatchObject({ method: 'select', options: ['A', 'B'] });
    expect(input).toMatchObject({ method: 'input', placeholder: 'placeholder' });

    await confirm.answer({ confirmed: true });
    await expect(confirmed).resolves.toBe(true);
    expect(await dismissal(confirm.requestId)).toBe('answered');
    await select.answer({ value: 'B' });
    await expect(chosen).resolves.toBe('B');
    await input.answer({ cancelled: true });
    await expect(named).resolves.toBeUndefined();
    expect(await dismissal(input.requestId)).toBe('cancelled');
    expect(await confirm.answer({ confirmed: false })).toEqual({ resolved: false });

    const timed = ui.confirm('Fast?', 'Decide quickly', { timeout: 20 });
    await expect(timed).resolves.toBe(false);
    expect(await dismissal((await dialog('Fast?')).requestId)).toBe('timeout');
    await events.caughtUp();

    const pending = events.all('session.input').map((frame) => frame.payload.pending);
    expect(pending.map((state) => state?.count ?? null)).toEqual([1, 2, 3, 2, 1, null, 1, null]);
    expect(pending[0]).toEqual({ count: 1, kind: 'input', since: expect.any(Number) });
    expect(pending[2].since).toBe(pending[0].since);
    // Clients learn about the dialog before the badge, and lose it first too.
    const order = events.frames.map((frame) => frame.event).filter((event) => /^(extension\.dialog|session\.input)/.test(event));
    expect(order.slice(0, 2)).toEqual(['extension.dialog', 'session.input']);
    expect(order.slice(-2)).toEqual(['extension.dialog.dismiss', 'session.input']);
  });

  it('shows a waiting session everywhere a client can look, until it is answered', async () => {
    const { ui, daemon, target, open, dialog } = await startSession();
    const answered = ui.confirm('Pending?', 'Someone must answer');
    const { answer, requestId } = await dialog('Pending?');
    const views = async () => [
      (await daemon.request('sessions.list', { directory: target.directory })).sessions[0].inputState,
      (await open()).inputState,
      (await daemon.watch()).snapshot.inputState,
    ];
    const waiting = { count: 1, kind: 'input', since: expect.any(Number) };
    for (const view of await views()) expect(view.pending).toEqual(waiting);
    // The dialog itself, for a client that missed its event.
    expect((await daemon.watch()).snapshot.extensionDialogs).toEqual([
      { requestId, method: 'confirm', title: 'Pending?', message: 'Someone must answer' },
    ]);
    expect(await daemon.request('sessions.pendingInput')).toEqual({
      sessions: [expect.objectContaining({ ...target, pending: waiting })],
      sequence: expect.any(Number),
      streamEpoch: expect.any(String),
    });

    await answer({ confirmed: true });
    await answered;
    for (const view of await views()) expect(view.pending).toBeNull();
    expect((await daemon.request('sessions.pendingInput')).sessions).toEqual([]);
  });

  it('holds an idle runtime while a dialog waits, and lets it go after the answer', async () => {
    const { pi, ui, session, dialog } = await startSession({ idleTimeoutMs: 30 });
    const answered = ui.confirm('Waiting', 'Idle disposal must wait for this');
    session.emit('agent_settled');
    const { answer } = await dialog('Waiting');
    await new Promise((resolve) => { setTimeout(resolve, 100); });
    expect(pi.runtimes[0].disposed).toBe(0);
    await answer({ confirmed: true });
    await expect(answered).resolves.toBe(true);
    await vi.waitFor(() => expect(pi.runtimes[0].disposed).toBe(1));
  });

  it('takes back what a stopped turn was asking, and lets it ask nothing more', async () => {
    const { ui, session, daemon, target, dialog, dismissal } = await startSession();
    // Pi's own abort ends when the turn does, which here waits for both answers.
    const run = new AbortController();
    const turn = (async () => [await ui.input('Name?'), await ui.input('And its colour?')])();
    Object.assign(session, { agent: { signal: run.signal }, abort: () => { run.abort(); return turn; } });
    const { requestId } = await dialog('Name?');
    await daemon.request('sessions.abort', target);
    await expect(turn).resolves.toEqual([undefined, undefined]);
    expect(await dismissal(requestId)).toBe('aborted');
  });

  it('cancels what a deleted session was asking and forgets its draft', async () => {
    const { ui, daemon, target, dialog, dismissal } = await startSession();
    ui.getEditorText();
    const answered = ui.confirm('Delete now?', 'Proceed');
    const { requestId } = await dialog('Delete now?');
    await daemon.request('sessions.delete', target);
    await expect(answered).resolves.toBe(false);
    expect(await dismissal(requestId)).toBe('session-closed');
    expect(await daemon.request('extensions.draft', { sessionId: 'ext', text: 'late text', revision: 1 })).toEqual({ accepted: false });
  });

  describe('when asked straight through the bridge', () => {
    const bindBridge = (pendingInput) => {
      const published = [];
      const bridge = createExtensionBridge({
        publish: (event, payload) => published.push({ event, payload }),
        resolveDirectory: async (directory) => directory,
        redactAttachmentPaths: (value) => value,
        redactAttachmentValues: (value) => value,
        findRuntimeBySessionId: () => undefined,
        getDefaultDirectory: () => '/work',
        getSequence: () => 1,
        pendingInput,
      });
      const { uiContext } = bridge.buildExtensionBindings({ sessionId: 's1', sessionManager: {} });
      return { bridge, ui: uiContext, published };
    };

    it('never shows a dialog whose signal is already aborted', async () => {
      const open = vi.fn();
      const { ui, published } = bindBridge({ open, close: () => {} });
      const options = { signal: AbortSignal.abort() };
      await expect(ui.confirm('Dangerous?', 'Allow?', options)).resolves.toBe(false);
      await expect(ui.select('Pick', ['a', 'b'], options)).resolves.toBeUndefined();
      await expect(ui.input('Name', 'placeholder', options)).resolves.toBeUndefined();
      expect(published).toEqual([]);
      expect(open).not.toHaveBeenCalled();
    });

    it('still shows and settles a dialog when counting it fails', async () => {
      const fail = () => { throw new Error('index exploded'); };
      const { bridge, ui, published } = bindBridge({ open: fail, close: fail });
      const answered = ui.confirm('Dangerous?', 'Allow?');
      const { requestId } = published.find((entry) => entry.event === 'extension.dialog').payload;
      expect(await bridge.resolveExtensionDialog({ requestId, confirmed: true })).toEqual({ resolved: true });
      await expect(answered).resolves.toBe(true);
      expect(published.at(-1).event).toBe('extension.dialog.dismiss');
    });
  });
});

describe('ctx.ui', () => {
  it('publishes notices, status, widgets, titles, and editor text', async () => {
    const { ui, events, daemon, open } = await startSession();
    ui.notify('Indexed 12 files', 'info');
    ui.notify('Disk almost full', 'warning');
    ui.notify('Odd level', 'weird-level');
    ui.setStatus('my-ext', 'Processing…');
    ui.setWidget('todo', ['[x] one', '[ ] two']);
    ui.setTitle('Mode picker');
    ui.pasteToEditor('pasted');
    ui.setEditorText('replaced');
    await events.caughtUp();
    const payloads = (event) => events.all(event).map((frame) => frame.payload);
    expect(payloads('extension.notify').map(({ message, level }) => [message, level]))
      .toEqual([['Indexed 12 files', 'info'], ['Disk almost full', 'warning'], ['Odd level', 'info']]);
    const [first, second] = payloads('extension.notify');
    // Clients dedupe replays by id and place the row by its time.
    expect(first).toMatchObject({ sessionId: 'ext', id: expect.stringMatching(/^notice-ext-[0-9a-f-]{36}$/), createdAt: expect.any(Number) });
    expect(second.id).not.toBe(first.id);
    expect(payloads('extension.status')).toMatchObject([{ key: 'my-ext', text: 'Processing…' }]);
    expect(payloads('extension.widget')).toMatchObject([{ key: 'todo', lines: ['[x] one', '[ ] two'] }]);
    expect(payloads('extension.title')).toMatchObject([{ title: 'Mode picker' }]);
    expect(payloads('extension.editor')).toMatchObject([{ text: 'pasted', mode: 'paste' }, { text: 'replaced', mode: 'set' }]);

    // Status is kept for a client that opens later; notices are live only.
    const opened = await open();
    expect(opened.extensionStatuses).toEqual([{ key: 'my-ext', text: 'Processing…' }]);
    expect(opened).not.toHaveProperty('extensionNotices');
    expect((await daemon.watch()).snapshot).not.toHaveProperty('extensionNotices');
    ui.setStatus('my-ext', undefined);
    await events.next('extension.status', (payload) => payload.key === 'my-ext' && !payload.text);
  });

  it('keeps the working line for clients that open later', async () => {
    const { ui, events, open } = await startSession();
    ui.setWorkingMessage('Analyzing repository...');
    await events.next('extension.working', (payload) => payload.message === 'Analyzing repository...');
    ui.setWorkingVisible(false);
    await events.next('extension.working', (payload) => payload.message === 'Analyzing repository...' && payload.visible === false);
    expect((await open()).extensionWorking).toEqual({ message: 'Analyzing repository...', visible: false });
    ui.setWorkingMessage(undefined);
    await events.next('extension.working', (payload) => payload.message === undefined && payload.visible === false);
  });

  it('mirrors the composer from the first getEditorText(), newest revision only', async () => {
    const { ui, events, daemon, open } = await startSession();
    const type = async (text, revision, sessionId = 'ext') => (await daemon.request('extensions.draft', { sessionId, text, revision })).accepted;
    expect(ui.getEditorText()).toBe('');
    expect(ui.getEditorText()).toBe('');
    await events.caughtUp();
    expect(events.all('extension.editor.track').map((frame) => frame.payload)).toMatchObject([{ sessionId: 'ext', enabled: true }]);
    expect((await open()).extensionDraftTracked).toBe(true);

    expect(await type('Draft from composer', 1)).toBe(true);
    expect(await type('Stale draft', 1)).toBe(false);
    expect(await type('Not tracked', 10, 'another-session')).toBe(false);
    expect(ui.getEditorText()).toBe('Draft from composer');
    ui.setEditorText('Replaced by extension');
    ui.pasteToEditor(' - appended');
    expect(ui.getEditorText()).toBe('Replaced by extension - appended');
    // Sending empties the composer, and tracking goes on.
    await daemon.request('sessions.prompt', { sessionId: 'ext', text: 'User prompt' });
    expect(ui.getEditorText()).toBe('');
    expect(await type('Typing next turn', 2)).toBe(true);
    expect(ui.getEditorText()).toBe('Typing next turn');
  });

  it('draws a component widget, redraws on request, and disposes a replaced one', async () => {
    const { ui, events } = await startSession();
    const component = { render: vi.fn(() => ['initial line']), dispose: vi.fn() };
    let tui;
    ui.setWidget('dynamic', (host, theme) => {
      tui = host;
      expect(theme.name).toBe('pichamber');
      return component;
    });
    const drawn = (line) => events.next('extension.widget', (payload) => payload.key === 'dynamic' && payload.lines?.[0] === line);
    await drawn('initial line');
    expect(tui.terminal.columns).toBe(100);
    expect(component.render.mock.calls).toEqual([[100]]);
    component.render.mockReturnValue(['updated line']);
    tui.requestRender();
    await drawn('updated line');
    ui.setWidget('dynamic', ['plain text']);
    await drawn('plain text');
    expect(component.dispose).toHaveBeenCalledTimes(1);
    ui.setWidget('dynamic', undefined);
    await events.next('extension.widget', (payload) => payload.key === 'dynamic' && !payload.lines);
  });

  it('reports a widget that throws and an extension that fails, without server paths', async () => {
    const { ui, events, session } = await startSession();
    const failure = async (message) => (await events.next('extension.error', (payload) => payload.message.includes(message))).payload;
    ui.setWidget('faulty-factory', () => { throw new Error('Factory explosion'); });
    expect(await failure('Factory explosion')).toMatchObject({ source: 'extension.widget' });

    const component = { render: () => ['safe line'], dispose: vi.fn() };
    let tui;
    ui.setWidget('faulty-render', (host) => {
      tui = host;
      return component;
    });
    await events.next('extension.widget', (payload) => payload.key === 'faulty-render' && payload.lines);
    component.render = () => { throw new Error('Render crash'); };
    tui.requestRender();
    expect(await failure('Render crash')).toMatchObject({ source: 'extension.widget', event: 'render' });
    expect(component.dispose).toHaveBeenCalledTimes(1);

    session.bindings.onError({ extensionPath: '/home/someone/ext.ts', event: 'tool_call', error: 'boom' });
    const { directory: _directory, ...error } = await failure('boom');
    expect(error).toMatchObject({ source: 'ext', event: 'tool_call', message: 'boom' });
    expect(JSON.stringify(error)).not.toContain('/home/someone');
  });
});

describe('globalThis.pichamber', () => {
  const { pichamber } = globalThis;
  const FUNCTIONS = ['card', 'choose', 'control', 'form', 'openUrl', 'panel'];

  it('has every call, and none of them on Pi\'s own ctx.ui', async () => {
    const { ui } = await startSession();
    expect(Object.isFrozen(pichamber)).toBe(true);
    expect(pichamber.apiVersion).toBe(1);
    expect(Object.keys(pichamber).sort()).toEqual(['apiVersion', ...FUNCTIONS]);
    expect(FUNCTIONS.filter((name) => name in ui)).toEqual([]);
    // Released markers that extensions already test for.
    expect(globalThis.__PICHAMBER__.version).toBe(1);
    expect(process.env.PICHAMBER).toBe('1');
    await expect(pichamber.openUrl({ ui }, 'file:///etc/passwd')).resolves.toBe(false);
  });

  it.each(FUNCTIONS)('%s rejects a ctx that is not PiChamber\'s, and never throws', async (name) => {
    for (const ctx of [undefined, { ui: { select: async () => undefined } }]) {
      const call = pichamber[name](ctx, 'T', []);
      await expect(call).rejects.toThrow(TypeError);
      await expect(call).rejects.toThrow(/ctx/);
    }
  });

  it('form() resolves with the values, and stays open after a bad answer', async () => {
    const { ctx, dialog } = await startSession();
    const filled = pichamber.form(ctx, 'Spawn agent', [
      { id: 'name', label: 'Name', type: 'text', required: true },
      { id: 'level', label: 'Level', type: 'select', options: ['low', 'high'], initial: 'high' },
      { id: 'workers', label: 'Workers', type: 'number', min: 1, max: 4 },
    ]);
    const form = await dialog('Spawn agent');
    expect(form).toMatchObject({ method: 'form', fields: [{ id: 'name' }, { id: 'level' }, { id: 'workers' }] });
    const values = { name: 'research', level: 'high', workers: '4' };
    for (const bad of [{ name: undefined }, { level: 'invalid-option' }, { workers: '8' }]) {
      await expect(form.answer({ values: { ...values, ...bad } })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    }
    await form.answer({ values });
    expect(await filled).toEqual(values);
  });

  it('choose() resolves with an offered choice and its note', async () => {
    const { ctx, daemon, dialog } = await startSession();
    const choices = [
      { id: 'a', label: 'A: Compact', description: 'One row' },
      { id: 'b', label: 'B: Tall' },
      { id: 'a', label: 'A again' },
      { label: 'no id' },
    ];
    const chosen = pichamber.choose(ctx, 'Which header?', choices, { toolCallId: 'call-7', allowNote: true });
    const question = await dialog('Which header?');
    expect(question).toMatchObject({ method: 'choose', choices: choices.slice(0, 2), allowNote: true, toolCallId: 'call-7' });
    expect((await daemon.request('sessions.pendingInput')).sessions).toMatchObject([{ sessionId: 'ext' }]);
    await expect(question.answer({ value: 'z' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await question.answer({ value: 'b', note: '  darker header  ' });
    expect(await chosen).toEqual({ id: 'b', note: 'darker header' });

    const dismissed = pichamber.choose(ctx, 'Pick', [{ id: 'x', label: 'X' }]);
    const plain = await dialog('Pick');
    expect(plain).not.toHaveProperty('allowNote');
    expect(plain).not.toHaveProperty('toolCallId');
    await expect(plain.answer({ value: 'x', note: 'not asked for' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await plain.answer({ cancelled: true });
    expect(await dismissed).toBeUndefined();

    await expect(pichamber.choose(ctx, 'Pick', [{ label: 'no id' }])).rejects.toThrow(/at least one choice/);
    await expect(pichamber.choose(ctx, '', [{ id: 'x', label: 'X' }])).rejects.toThrow(/title/);
  });

  it('panel() is live only, merges updates, and drops a panel not declared again after a reload', async () => {
    const { ctx, daemon, target, open, events, session } = await startSession();
    const body = { blocks: [{ component: 'items', props: { items: [{ id: 'run-1', title: 'Scout', status: { label: 'working' } }] } }] };
    const removed = () => events.all('extension.panel').filter((frame) => frame.payload.removed).map((frame) => frame.payload.id);
    await pichamber.panel(ctx, { id: 'crew', title: 'Crew', count: 2, body });
    await pichamber.panel(ctx, { id: 'crew', badge: '1 working', count: 1 });
    await pichamber.panel(ctx, { id: 'old', title: 'Old' });
    const crew = { id: 'crew', title: 'Crew', badge: '1 working', count: 1, body };
    const isCrew = (payload) => payload.panel?.id === 'crew';
    expect((await events.next('extension.panel', isCrew)).payload).toEqual({ ...target, panel: crew });
    expect((await open()).extensionPanels).toEqual([crew, { id: 'old', title: 'Old' }]);
    expect(session.entries).toEqual([]);
    await expect(pichamber.panel(ctx, { id: 'crew', body: { data: { n: 1 } } })).rejects.toThrow(/no `body.html`/);
    await expect(pichamber.panel(ctx, { id: 'crew', body: { html: '<p>', blocks: [] } })).rejects.toThrow(/not both/);
    await expect(pichamber.panel(ctx, { id: 'fresh', count: 1 })).rejects.toThrow(TypeError);

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await session.bindings.commandContextActions.reload();
      await pichamber.panel(ctx, { id: 'crew', count: 0 });
      await vi.advanceTimersByTimeAsync(2_900);
      expect((await open()).extensionPanels.map((panel) => panel.id)).toEqual(['crew', 'old']);
      await vi.advanceTimersByTimeAsync(200);
    } finally {
      vi.useRealTimers();
    }
    expect((await open()).extensionPanels).toEqual([{ ...crew, count: 0 }]);
    await events.caughtUp();
    expect(removed()).toEqual(['old']);
    await daemon.request('sessions.delete', target);
    await events.caughtUp();
    expect(removed()).toEqual(['old', 'crew']);
  });
});

describe('extension state and settings', () => {
  it('passes Pi\'s theme setting to the palette, and reports settings it cannot read', async () => {
    const palette = { theme: 'light', appearance: 'light', colors: { accent: '#5a8080' } };
    const resolveExtensionPalette = vi.fn(async () => palette);
    const { pi, daemon } = await startSession({ piSettings: JSON.stringify({ theme: 'light/dark' }), resolveExtensionPalette });
    expect(await daemon.request('extensions.palette', { terminal: TERMINAL })).toEqual(palette);
    // A broken file must not look like a user without a theme.
    await writeFile(join(pi.agentDir, 'settings.json'), '{ not json');
    await expect(daemon.request('extensions.palette', { terminal: TERMINAL })).rejects.toMatchObject({ code: 'PI_SETTINGS_INVALID' });
    expect(resolveExtensionPalette.mock.calls).toEqual([[{ themeSetting: 'light/dark', terminal: TERMINAL }]]);
  });

  it('binds the mode the Extension interface setting resolves to', async () => {
    const { session } = await startSession({ resolveExtensionMode: () => 'rpc' });
    expect(session.bindings.mode).toBe('rpc');
  });

  it('tells clients when an extension changes providers, labels, or resources, and shuts down when asked', async () => {
    const { pi, session, events, catalog } = await startSession();
    session.modelRuntime.registerProvider('local', { models: [] });
    await events.next('extension.catalog', (payload) => payload.providers === true);
    session.sessionManager.appendLabelChange('entry-1', 'checkpoint');
    await events.next('session.tree.updated', (payload) => payload.sessionId === 'ext');
    await session.bindings.commandContextActions.reload();
    await events.next('extension.catalog', (payload) => payload.providers && payload.resources && payload.commands);
    expect(catalog).toEqual([['registerProvider', 'local', { models: [] }], ['label', 'entry-1', 'checkpoint'], ['reload']]);
    session.bindings.shutdownHandler();
    session.emit('agent_settled');
    await vi.waitFor(() => expect(pi.runtimes[0].disposed).toBe(1));
  });

  it('lists extensions by name under opaque ids', async () => {
    const { daemon, session } = await startSession();
    session.extensionRunner = {
      getExtensionPaths: () => ['browser/index.ts', 'web-search/index.js', 'modes.ts'].map((path) => `/home/someone/secret/extensions/${path}`),
      getRegisteredCommands: () => [{ invocationName: 'economy', description: 'Switch to economy mode' }],
    };
    const listed = await daemon.request('extensions.list');
    expect(listed.extensions.map((extension) => extension.name)).toEqual(['browser', 'web-search', 'modes']);
    expect(new Set(listed.extensions.map((extension) => extension.id)).size).toBe(3);
    expect(JSON.stringify(listed)).not.toContain('/home/someone');
    expect(listed.extensions.some((extension) => extension.id.includes('/'))).toBe(false);
  });
});

describe('extension rows in the transcript', () => {
  const card = (id, data, customType = 'pichamber.ui') => ({ type: 'custom', id, customType, data, timestamp: CREATED });
  const note = (id, fields) => ({ type: 'custom_message', id, customType: 'my-extension', display: true, timestamp: CREATED, ...fields });

  it('shows cards and visible messages in branch order, and nothing private', async () => {
    const { open } = await startSession({
      entries: [
        userEntry('user', 'hello'),
        card('state', { phase: 'idle' }, 'plannotator'),
        card('card', { component: 'kv', props: { rows: [] } }),
        // Panels and app surfaces that 1.0.6 saved never were transcript rows.
        card('saved-panel', { id: 'status-panel', title: 'Status', component: 'badges' }),
        card('removed-panel', { id: 'status-panel', removed: true }),
        card('saved-app', { appId: 'board', html: '<p>board</p>' }, 'pichamber.app'),
        note('note', { content: [{ type: 'text', text: 'inline note' }], details: { answer: 42 } }),
        note('hidden', { content: 'invisible', display: false }),
      ],
    });
    const opened = await open();
    expect(opened.messages.map((item) => item.message)).toMatchObject([
      { id: 'user', role: 'user' },
      { id: 'card', role: 'extension', customType: 'pichamber.ui', data: { component: 'kv' } },
      { id: 'note', role: 'extension', customType: 'my-extension', text: 'inline note', details: { answer: 42 } },
    ]);
    expect(opened.extensionPanels).toEqual([]);
    expect(opened).not.toHaveProperty('extensionApps');
  });

  it('publishes the same rows live, drawn as they will be from history', async () => {
    const { events, session, open } = await startSession();
    const seen = [];
    const renderers = {
      'my-extension': (message, options) => {
        seen.push(message);
        return { render: (width) => [`${width}:${options.expanded ? 'full' : 'short'}:${message.content}   `] };
      },
      throwing: () => { throw new Error('render boom'); },
      empty: () => undefined,
    };
    session.extensionRunner = { getMessageRenderer: (customType) => renderers[customType] };
    const timestamp = Date.parse(CREATED);
    const say = (customType, fields = {}) => session.emit('message_end', {
      message: { role: 'custom', customType, content: 'Status update', display: true, details: { count: 3 }, timestamp, ...fields },
    });
    session.emit('entry_appended', { entry: card('state', { phase: 'idle' }, 'plannotator') });
    session.emit('entry_appended', { entry: card('card', { component: 'progress', props: { value: 40 } }) });
    say('my-extension');
    // A renderer that fails or draws nothing costs the drawing, not the message.
    for (const customType of ['throwing', 'empty', 'unregistered']) say(customType);
    say('silent', { display: false });
    await events.caughtUp();
    expect(events.all('extension.entry').map((frame) => frame.payload))
      .toMatchObject([{ id: 'card', customType: 'pichamber.ui', data: { component: 'progress', props: { value: 40 } } }]);
    const messages = events.all('extension.message').map((frame) => frame.payload);
    expect(messages.map((message) => message.customType)).toEqual(['my-extension', 'throwing', 'empty', 'unregistered']);
    expect(messages.every((message) => message.text === 'Status update' && message.details.count === 3)).toBe(true);
    const render = { message: ['100:short:Status update'], messageExpanded: ['100:full:Status update'] };
    expect(messages.map((message) => message.render)).toEqual([render, undefined, undefined, undefined]);

    session.entries.push(note('note', { content: 'Status update', details: { count: 3 } }));
    expect((await open()).messages[0].message).toMatchObject({ id: 'note', role: 'extension', render });
    // The renderer cannot tell history from live.
    expect(seen.at(-1)).toEqual(seen[0]);
  });
});
