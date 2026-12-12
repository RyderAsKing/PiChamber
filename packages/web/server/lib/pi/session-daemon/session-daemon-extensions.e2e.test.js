import { createConnection } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createSessionDaemon } from './session-daemon.js';
import { getPiSessionDirectory } from './session-jsonl.js';

// End-to-end smoke validation against the pinned Pi SDK: a real extension
// file is loaded from the agent directory through the default runtime
// factory, its command triggers a blocking dialog over the public stream,
// and its GUI payload projects back out.
const credential = 'a-private-daemon-credential';

// Wait on the user in `session_start`, as an extension that finds an
// interrupted run in its saved state does when the session is opened (#332).
// They ask once: the answer is saved, so a later start goes straight through.
const askOnceAtStart = (ask) => `
export default function (pi) {
  pi.on("session_start", async (_event, ctx) => {
    const entries = ctx.sessionManager.getEntries();
    if (!entries.some((entry) => entry.type === "message")) return;
    if (entries.some((entry) => entry.type === "custom" && entry.customType === "startup-choice")) return;
    const choice = await (${ask})(ctx);
    pi.appendEntry("startup-choice", { choice });
  });
}
`;
const STARTUP_SELECT_EXTENSION = askOnceAtStart('(ctx) => ctx.ui.select("1 interrupted workflow found", ["Resume", "Skip"])');
const STARTUP_CUSTOM_EXTENSION = askOnceAtStart(`(ctx) => ctx.ui.custom((_tui, _theme, _keybindings, done) => ({
  render: () => ["1 interrupted workflow found. Enter resumes."],
  handleInput: (data) => { if (data === "\\r") done("Resume"); },
  invalidate: () => {},
}))`);

const DEMO_EXTENSION = `
const answer = Symbol.for('pichamber-demo-answer');

export default function (pi) {
  // A card made while the session starts, before the daemon has registered
  // the runtime, is saved like one from a command.
  pi.on("session_start", async (_event, ctx) => {
    await globalThis.pichamber.card(ctx, { title: "Started", component: "markdown", props: { body: "ready" } });
  });
  pi.registerCommand("demo-state", {
    description: "Mutate extension-owned runtime state",
    handler: async (_args, ctx) => {
      pi.setSessionName("Extension-owned title");
      const leafId = ctx.sessionManager.getLeafId();
      if (leafId) pi.setLabel(leafId, "extension-checkpoint");
      ctx.ui.setEditorText("draft from extension");
      ctx.ui.setTitle("Extension window title");
      pi.unregisterProvider("not-registered");
    },
  });
  pi.registerCommand("demo-job", {
    description: "Show a card, then update it in place",
    handler: async (_args, ctx) => {
      await globalThis.pichamber.card(ctx, { id: "job", title: "Job", component: "markdown", props: { body: "Started" } });
      await globalThis.pichamber.card(ctx, { id: "job", title: "Job", component: "markdown", props: { body: "Done" } });
    },
  });
  pi.registerCommand("demo-reload", {
    description: "Reload extension resources",
    handler: async (_args, ctx) => {
      await ctx.reload();
    },
  });
  pi.registerCommand("demo-shutdown", {
    description: "Dispose this session runtime",
    handler: async (_args, ctx) => {
      ctx.shutdown();
    },
  });
  pi.registerCommand("demo-dialog", {
    description: "Ask a question",
    handler: async (_args, ctx) => {
      const ok = await ctx.ui.confirm("Fire the missile?", "This cannot be undone");
      await globalThis.pichamber.card(ctx, {
        title: "Demo",
        component: "badges",
        props: { items: [{ label: ok ? "confirmed" : "declined", tone: ok ? "success" : "warning" }] },
      });
      pi.sendMessage({
        customType: "demo-note",
        content: "Dialog answered",
        display: true,
        details: { ok },
      });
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
    request(command, payload = {}) {
      const requestId = this.send(command, payload);
      return next((message) => message.kind === 'response' && message.requestId === requestId);
    },
    // Writes a request without waiting for its response: a failed request
    // answers with an error frame that carries no request id.
    send(command, payload = {}) {
      const requestId = `request-${Math.random()}`;
      socket.write(`${JSON.stringify({ protocolVersion: 1, kind: 'request', requestId, command, payload })}\n`);
      return requestId;
    },
    next,
    events: messages,
    async close() {
      socket.end();
      await new Promise((resolve) => socket.once('close', resolve));
    },
  };
}

describe('pi extensions end-to-end through the real SDK', () => {
  let daemon;

  afterEach(async () => {
    await daemon?.stop();
    daemon = undefined;
  });

  it('loads a global extension, answers its dialog, and projects its GUI payload', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pichamber-pi-ext-e2e-'));
    const projectDir = join(root, 'project');
    const agentDir = join(root, 'agent');
    await mkdir(projectDir, { recursive: true });
    await mkdir(join(agentDir, 'extensions'), { recursive: true });
    await writeFile(join(agentDir, 'extensions', 'pichamber-demo.ts'), DEMO_EXTENSION);

    const endpoint = process.platform === 'win32'
      ? `\\\\.\\pipe\\pichamber-pi-ext-e2e-${Date.now()}`
      : join(root, 'daemon.sock');

    daemon = createSessionDaemon({ endpoint, credential, cwd: projectDir, agentDir });
    await daemon.start();

    const client = connectClient(endpoint);
    await client.authenticate();
    const created = await client.request('sessions.create', { cwd: projectDir });
    expect(created.result.session.id).toBeTruthy();

    // The extension loaded and registered its command.
    const list = await client.request('extensions.list', {});
    expect(list.result.extensions.map((extension) => extension.name)).toContain('pichamber-demo');
    expect(list.result.commands.map((command) => command.name)).toContain('demo-dialog');

    // Invoke the extension command: it blocks on a dialog over the stream.
    // True preflight acceptance for extension commands fires after the command
    // handler completes (post-dialog), so the prompt request stays open while
    // the dialog is answered on a separate connection — matching production
    // where each HTTP route uses its own daemon socket.
    const dialogPrompt = client.request('sessions.prompt', {
      sessionId: created.result.session.id,
      text: '/demo-dialog',
    });

    const dialog = await client.next((message) => message.kind === 'event' && message.event === 'extension.dialog');
    expect(dialog.payload).toMatchObject({ method: 'confirm', title: 'Fire the missile?' });

    const settled = client.next((message) => message.kind === 'event'
      && message.event === 'session.lifecycle'
      && message.payload.state === 'idle');
    const respondClient = connectClient(endpoint);
    await respondClient.authenticate();
    try {
      await respondClient.request('extensions.respond', {
        requestId: dialog.payload.requestId,
        confirmed: true,
      });
    } finally {
      await respondClient.close().catch(() => {});
    }
    await dialogPrompt;

    // Extension saw the answer and emitted its GUI card + custom message.
    const card = await client.next((message) => message.kind === 'event' && message.event === 'extension.entry' && message.payload.data?.component === 'badges');
    expect(card.payload.customType).toBe('pichamber.card');
    expect(card.payload.data.component).toBe('badges');

    const note = await client.next((message) => message.kind === 'event' && message.event === 'extension.message');
    expect(note.payload).toMatchObject({ customType: 'demo-note', text: 'Dialog answered' });
    await expect(settled).resolves.toMatchObject({
      payload: { sessionId: created.result.session.id, state: 'idle' },
    });

    // A fresh projection includes both items for reconnect/hydration.
    const opened = await client.request('sessions.open', { sessionId: created.result.session.id });
    const extensionItems = opened.result.messages.filter((item) => item.message.role === 'extension');
    expect(extensionItems.map((item) => item.message.customType).sort()).toEqual(['demo-note', 'pichamber.card', 'pichamber.card']);

    // A card saved again under its id updates the one already shown.
    const jobStarted = client.next((message) => message.event === 'extension.entry' && message.payload.data?.props?.body === 'Started');
    const jobDone = client.next((message) => message.event === 'extension.entry' && message.payload.data?.props?.body === 'Done');
    await client.request('sessions.prompt', { sessionId: created.result.session.id, text: '/demo-job' });
    const [started, done] = await Promise.all([jobStarted, jobDone]);
    expect(done.payload).toMatchObject({ id: started.payload.id, createdAt: started.payload.createdAt, data: { id: 'job' } });
    const reopened = await client.request('sessions.open', { sessionId: created.result.session.id });
    const jobCards = reopened.result.messages.filter((item) => item.message.data?.id === 'job');
    expect(jobCards).toHaveLength(1);
    expect(jobCards[0].message).toMatchObject({ id: started.payload.id, data: { props: { body: 'Done' } } });

    const sessionUpdated = client.next((message) => message.event === 'session.updated' && message.payload?.title === 'Extension-owned title');
    const treeUpdated = client.next((message) => message.event === 'session.tree.updated');
    const editorUpdated = client.next((message) => message.event === 'extension.editor' && message.payload?.text === 'draft from extension');
    const titleUpdated = client.next((message) => message.event === 'extension.title' && message.payload?.title === 'Extension window title');
    const providerUpdated = client.next((message) => message.event === 'extension.catalog' && message.payload?.providers === true);
    await client.request('sessions.prompt', { sessionId: created.result.session.id, text: '/demo-state' });
    await Promise.all([sessionUpdated, treeUpdated, editorUpdated, titleUpdated, providerUpdated]);

    const tree = await client.request('sessions.tree', { sessionId: created.result.session.id });
    const flatten = (nodes) => nodes.flatMap((node) => [node, ...flatten(node.children ?? [])]);
    expect(flatten(tree.result.nodes)).toContainEqual(expect.objectContaining({ label: 'extension-checkpoint' }));

    const reloadCatalog = client.next((message) => message.event === 'extension.catalog'
      && message.payload?.providers === true
      && message.payload?.resources === true
      && message.payload?.commands === true);
    const clearedTitle = client.next((message) => message.event === 'extension.title' && message.payload?.title === undefined);
    await client.request('sessions.prompt', { sessionId: created.result.session.id, text: '/demo-reload' });
    await Promise.all([reloadCatalog, clearedTitle]);

    const beforeShutdownSequence = Math.max(...client.events.map((message) => message.sequence ?? 0));
    const shutdownSettled = client.next((message) => message.event === 'session.lifecycle'
      && message.sequence > beforeShutdownSequence
      && message.payload?.state === 'idle');
    await client.request('sessions.prompt', { sessionId: created.result.session.id, text: '/demo-shutdown' });
    await shutdownSettled;
    await new Promise((resolve) => setTimeout(resolve, 20));
    await expect(client.request('runtime.health')).resolves.toMatchObject({ result: { state: 'ready' } });

    await client.close();
  }, 120_000);

  // A saved session (a user message and a reply) in `project`, with
  // `extension` loaded, and a daemon whose own folder is another one, so
  // anything attributed to the default folder instead of the session's
  // shows up.
  const startDaemonWithAskingSession = async (extension, options = {}) => {
    const root = await mkdtemp(join(tmpdir(), 'pichamber-pi-ext-e2e-start-'));
    const projectDir = join(root, 'project');
    const daemonDir = join(root, 'elsewhere');
    const agentDir = join(root, 'agent');
    await mkdir(projectDir, { recursive: true });
    await mkdir(daemonDir, { recursive: true });
    await mkdir(join(agentDir, 'extensions'), { recursive: true });
    await writeFile(join(agentDir, 'extensions', 'startup-prompt.ts'), extension);
    const sessionDir = getPiSessionDirectory({ cwd: projectDir, agentDir });
    await mkdir(sessionDir, { recursive: true });
    const timestamp = '2026-12-01T12:00:00.000Z';
    const sessionId = '01a26716-a7ef-748d-93a7-e29d684df087';
    const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
    const entries = [
      { type: 'session', version: 3, id: sessionId, timestamp, cwd: projectDir },
      { type: 'message', id: '00000001', parentId: null, timestamp, message: { role: 'user', content: 'hi', timestamp: Date.parse(timestamp) } },
      { type: 'message', id: '00000002', parentId: '00000001', timestamp, message: {
        role: 'assistant', content: [{ type: 'text', text: 'hello' }], provider: 'opencode', model: 'deepseek-v4-flash', api: 'openai-completions', stopReason: 'stop', timestamp: Date.parse(timestamp), usage,
      } },
    ];
    await writeFile(join(sessionDir, `2026-12-01T12-00-00-000Z_${sessionId}.jsonl`), `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`);

    const endpoint = process.platform === 'win32'
      ? `\\\\.\\pipe\\pichamber-pi-ext-e2e-start-${Date.now()}`
      : join(root, 'daemon.sock');
    daemon = createSessionDaemon({ endpoint, credential, cwd: daemonDir, agentDir, ...options });
    await daemon.start();
    const client = connectClient(endpoint);
    await client.authenticate();
    // `runtime.health` is not a session access: it does not arm the idle timer.
    const residentSessions = async () => (await client.request('runtime.health')).result.residentSessions;
    return { client, sessionId, projectDir, daemonDir, residentSessions };
  };

  it('lets a question asked in session_start be answered while the session opens', async () => {
    const idleTimeoutMs = 250;
    const { client, sessionId, projectDir, daemonDir, residentSessions } = await startDaemonWithAskingSession(
      STARTUP_SELECT_EXTENSION,
      { idleTimeoutMs },
    );
    // Opening the session runs `session_start`, which waits on the question.
    // The open answers anyway, with the transcript and the question, so a
    // client can show it; the start goes on.
    const opened = await client.request('sessions.open', { sessionId, directory: projectDir });
    expect(opened.error).toBeUndefined();
    expect(opened.result.session.id).toBe(sessionId);
    expect(opened.result.messages.map((item) => item.message.role)).toEqual(['user', 'assistant']);
    expect(opened.result.extensionDialogs).toEqual([
      expect.objectContaining({ method: 'select', title: '1 interrupted workflow found', options: ['Resume', 'Skip'] }),
    ]);
    expect(opened.result.inputState.pending).toMatchObject({ count: 1, kind: 'input' });
    const { requestId } = opened.result.extensionDialogs[0];
    const asked = await client.next((message) => message.event === 'extension.dialog');
    expect(asked.payload.requestId).toBe(requestId);
    // The detail covers what was published before it.
    expect(asked.sequence).toBeLessThanOrEqual(opened.result.lastSequence);

    // Everything about the question names the session's folder, not the
    // daemon's: the folder a client opens it in comes from here.
    const directory = opened.result.session.directory;
    expect(directory).not.toBe(daemonDir);
    expect(asked.payload.directory).toBe(directory);
    const pending = await client.request('sessions.pendingInput', {});
    expect(pending.result.sessions).toEqual([expect.objectContaining({ sessionId, directory, pending: expect.objectContaining({ count: 1 }) })]);
    // The start still counts as resident, so a server never stops this
    // daemon as idle while its question waits.
    expect(await residentSessions()).toBe(1);

    // Opening it again (a reloaded page) answers the same way, and so does
    // a page of older messages.
    const reopened = await client.request('sessions.open', { sessionId, directory: projectDir });
    expect(reopened.result.extensionDialogs.map((dialog) => dialog.requestId)).toEqual([requestId]);
    const page = await client.request('sessions.messages', { sessionId, directory: projectDir, limit: 1 });
    expect(page.error).toBeUndefined();
    expect(page.result.extensionDialogs.map((dialog) => dialog.requestId)).toEqual([requestId]);
    // Nothing disposes a session while it waits on the user.
    await new Promise((resolve) => setTimeout(resolve, idleTimeoutMs * 4));

    const dismissed = client.next((message) => message.event === 'extension.dialog.dismiss' && message.payload.requestId === requestId);
    await client.request('extensions.respond', { requestId, value: 'Skip' });
    await expect(dismissed).resolves.toMatchObject({ payload: { reason: 'answered', directory } });

    // The start finishes with the answer, and with nothing else asked of it
    // the session gets its ordinary idle lifetime.
    await expect.poll(residentSessions, { timeout: 10_000, interval: 50 }).toBe(0);

    // The answer was saved, so the session opens as usual from here.
    const settled = await client.request('sessions.open', { sessionId, directory: projectDir });
    expect(settled.result.extensionDialogs).toBeUndefined();
    expect(settled.result.inputState.pending).toBeNull();
    expect(settled.result.messages.map((item) => item.message.role)).toEqual(['user', 'assistant']);

    await client.close();
  }, 60_000);

  it('lets a custom() component shown in session_start be answered while the session opens', async () => {
    const { client, sessionId, projectDir, daemonDir } = await startDaemonWithAskingSession(STARTUP_CUSTOM_EXTENSION);
    const opened = await client.request('sessions.open', { sessionId, directory: projectDir });
    expect(opened.error).toBeUndefined();
    expect(opened.result.messages.map((item) => item.message.role)).toEqual(['user', 'assistant']);
    expect(opened.result.extensionSurfaces).toEqual([expect.objectContaining({ mode: 'inline', capturing: true })]);
    expect(opened.result.inputState.pending).toMatchObject({ count: 1, kind: 'input' });
    const { surfaceId } = opened.result.extensionSurfaces[0];

    const directory = opened.result.session.directory;
    expect(directory).not.toBe(daemonDir);
    const shown = await client.next((message) => message.event === 'extension.custom' && message.payload.surfaceId === surfaceId);
    expect(shown.payload.directory).toBe(directory);
    expect(shown.sequence).toBeLessThanOrEqual(opened.result.lastSequence);
    const pending = await client.request('sessions.pendingInput', {});
    expect(pending.result.sessions).toEqual([expect.objectContaining({ sessionId, directory })]);

    const dismissed = client.next((message) => message.event === 'extension.custom.dismiss' && message.payload.surfaceId === surfaceId);
    const typed = await client.request('extensions.custom.input', { sessionId, surfaceId, clientId: 'e2e', items: ['\r'] });
    expect(typed.result).toEqual({ accepted: true });
    await expect(dismissed).resolves.toMatchObject({ payload: { directory } });

    const settled = await client.request('sessions.open', { sessionId, directory: projectDir });
    expect(settled.result.extensionSurfaces).toBeUndefined();
    expect(settled.result.inputState.pending).toBeNull();

    await client.close();
  }, 60_000);

  it('deletes a session while its start waits on a question', async () => {
    const { client, sessionId, projectDir, residentSessions } = await startDaemonWithAskingSession(STARTUP_SELECT_EXTENSION);
    const opened = await client.request('sessions.open', { sessionId, directory: projectDir });
    const { requestId } = opened.result.extensionDialogs[0];

    // The question closes with the session, and the runtime its start made
    // goes with it.
    const dismissed = client.next((message) => message.event === 'extension.dialog.dismiss' && message.payload.requestId === requestId);
    const deletedEvent = client.next((message) => message.event === 'session.deleted' && message.payload.sessionId === sessionId);
    const deleted = await client.request('sessions.delete', { sessionId, directory: projectDir });
    expect(deleted.error).toBeUndefined();
    await expect(dismissed).resolves.toMatchObject({ payload: { reason: 'session-closed' } });
    await deletedEvent;
    expect(await residentSessions()).toBe(0);

    // A failed request answers with an error frame, which ends the
    // connection.
    const failed = client.next((message) => message.kind === 'error');
    client.send('sessions.open', { sessionId, directory: projectDir });
    await expect(failed).resolves.toMatchObject({ error: { code: 'INVALID_SESSION' } });
  }, 60_000);
});
