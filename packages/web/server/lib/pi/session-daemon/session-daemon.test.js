import { afterEach, describe, expect, it, vi } from 'vitest';
import { access, readFile, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { createPiModelConfigStore } from '../model-config-store.js';
import { requestSessionDaemon } from './ipc-client.js';
import { isLocalSessionDaemonEndpoint } from './ipc-protocol.js';
import {
  assistantEntry,
  cleanUpPi,
  createPi,
  deferred,
  toolCall,
  toolResultEntry,
  userEntry,
} from './pi-test-kit.js';
import { createSessionDaemon } from './session-daemon.js';

const CLIPBOARD = 'pi-clipboard-7f7ec702-256a-4783-855c-df34e3ecedab';
const ATTACHMENT = `/tmp/${CLIPBOARD}.pdf`;
const USAGE = {
  input: 100, output: 50, cacheRead: 10, cacheWrite: 5, totalTokens: 165,
  cost: { input: 0.001, output: 0.002, cacheRead: 0.0001, cacheWrite: 0.0002, total: 0.0033 },
};
const text = (value) => ({ type: 'text', text: value });
const textDelta = (delta) => ({ assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta } });
const toolParts = (detail) => detail.messages.flatMap((item) => item.parts).filter((part) => part.type === 'tool');

afterEach(cleanUpPi);

describe('the daemon socket', () => {
  it.each([
    ['win32', '\\\\.\\pipe\\pichamber-pi-session-daemon-0123456789abcdef', true],
    ['win32', '\\\\.\\pipe\\pichamber-pi-session-daemon-0123456789abcdef\\extra', false],
    ['win32', 'http://127.0.0.1:3000', false],
    ['win32', '/tmp/pi-session-daemon.sock', false],
    ['linux', '\\\\.\\pipe\\pichamber-pi-session-daemon-0123456789abcdef', false],
    ['linux', 'http://127.0.0.1:3000', false],
    ['linux', '/tmp/pi-session-daemon.sock', true],
  ])('on %s, %s is a local endpoint: %s', (platform, endpoint, local) => {
    expect(isLocalSessionDaemonEndpoint(endpoint, platform)).toBe(local);
    if (!local) expect(() => createSessionDaemon({ endpoint, platform, credential: 'x', cwd: '/workspace' })).toThrow('endpoint must be local');
  });

  it('is private to its user, refuses a wrong credential, and starts no runtime by itself', async () => {
    const pi = await createPi();
    const { endpoint } = await pi.start();
    if (process.platform !== 'win32') expect((await stat(endpoint)).mode & 0o777).toBe(0o600);
    await expect(requestSessionDaemon({ endpoint, credential: 'incorrect', command: 'sessions.create', payload: { cwd: pi.project } }))
      .rejects.toMatchObject({ code: 'DAEMON_UNAVAILABLE' });
    expect(pi.runtimes).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('leaves a file already at its endpoint alone', async () => {
    const pi = await createPi();
    await writeFile(pi.endpointFor('daemon'), 'not a daemon socket');
    await expect(pi.start()).rejects.toThrow('endpoint already exists');
    expect(await readFile(pi.endpointFor('daemon'), 'utf8')).toBe('not a daemon socket');
  });

  it('runs a real Pi SDK session on a disposable agent folder', async () => {
    vi.stubEnv('PI_OFFLINE', '1');
    try {
      const pi = await createPi();
      const daemon = await pi.start({ createRuntime: undefined, listSessions: undefined });
      expect(await daemon.request('runtime.health')).toMatchObject({
        state: 'ready',
        capabilities: expect.arrayContaining(['sessions.create', 'sessions.open', 'sessions.prompt', 'sessions.abort', 'sessions.compact', 'sessions.bash']),
      });
      expect(await daemon.request('sessions.create', { cwd: pi.project })).toMatchObject({
        session: { id: expect.any(String), directory: pi.project, messageCount: 0 },
        messages: [],
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('a streamed turn', () => {
  // Pi's running message is ahead of the chunk being published when the
  // provider is quick. Clients only append, so what a client read plus what
  // it is sent after must be the message, each character once.
  it('adds up to the reply for clients that watched it and clients that opened it halfway', async () => {
    const pi = await createPi();
    const daemon = await pi.start();
    const sessionId = await daemon.create({ cwd: pi.project });
    const { session } = pi;
    const events = await daemon.watch();
    session.isStreaming = true;
    session.emit('message_start', { message: { role: 'assistant', timestamp: 1 } });

    const reply = ['hel', 'lo ', 'f(x)', ')', '10', '00', `see ${ATTACHMENT}`, ' map', 'ped', '\n', '\n', 'done'];
    const opened = [];
    for (const [index, delta] of reply.entries()) {
      // One chunk ahead, and `mapped` written whole by a provider that repeats itself.
      session.state = { streamingMessage: { role: 'assistant', timestamp: 1, content: [text(reply.slice(0, index + 2).join(''))] } };
      const { messages, lastSequence } = await daemon.request('sessions.open', { sessionId, directory: pi.project });
      opened.push({ had: messages.at(-1).parts[0].text, lastSequence });
      session.emit('message_update', { ...textDelta(delta === 'ped' ? 'mapped' : delta), message: session.state.streamingMessage });
    }
    session.emit('message_end', { message: { role: 'assistant', content: [text(reply.join(''))] } });
    await events.caughtUp();

    const whole = events.all('assistant.message.end')[0].payload.text;
    expect(whole).toBe('hello f(x))1000see [attachment] mapped\n\ndone');
    const deltas = events.all('assistant.message.delta');
    for (const { had, lastSequence } of [{ had: '', lastSequence: -1 }, ...opened]) {
      expect(had + deltas.filter((frame) => frame.sequence > lastSequence).map((frame) => frame.payload.delta).join('')).toBe(whole);
    }
  });

  it('publishes messages and tools in order, and shows the same state to a client that opens the session', async () => {
    const pi = await createPi();
    const daemon = await pi.start();
    const sessionId = await daemon.create({ cwd: pi.project });
    const { session } = pi;
    const events = await daemon.watch();

    session.isStreaming = true;
    session.emit('agent_start');
    session.emit('message_start', { message: { role: 'user', timestamp: 0, content: 'hello' } });
    session.emit('message_start', { message: { role: 'assistant', timestamp: 1, provider: 'test', model: 'model' } });
    session.emit('message_update', { assistantMessageEvent: { type: 'thinking_delta', contentIndex: 1, delta: 'a sufficiently long thought delta' } });
    session.emit('message_update', textDelta('Calling'));
    const content = [text('Calling'), toolCall('call', 'read', { path: 'file.txt' }), toolCall('failing', 'bash')];
    session.emit('message_end', { message: { role: 'assistant', content, usage: USAGE } });
    session.emit('tool_execution_start', { toolCallId: 'call', toolName: 'read', args: { path: 'file.txt' } });
    session.entries = [assistantEntry('assistant-1', content)];
    const [running] = toolParts(await daemon.request('sessions.open', { sessionId, directory: pi.project }));

    // A tool called by another tool belongs to its parent's row.
    for (const type of ['start', 'update', 'end']) {
      session.emit(`tool_execution_${type}`, { toolCallId: 'nested', parentToolCallId: 'call', toolName: 'read', args: {}, result: { content: [] } });
    }
    session.emit('tool_execution_end', { toolCallId: 'call', toolName: 'read', result: { content: [text('file contents')], details: { truncation: { truncated: true }, fullOutputPath: '/tmp/pi-bash-123' } }, isError: false });
    session.entries.push({ ...toolResultEntry('result-1', 'call', 'file contents'), timestamp: new Date().toISOString() });
    const [completed] = toolParts(await daemon.request('sessions.open', { sessionId, directory: pi.project }));

    // A failed tool does not end the turn: the next message answers the same prompt.
    // Details that are no object, as some extensions send, are no metadata.
    session.emit('tool_execution_start', { toolCallId: 'failing', toolName: 'bash', args: {} });
    session.emit('tool_execution_end', { toolCallId: 'failing', toolName: 'bash', result: { content: [text('command failed')], details: 'exit 1' }, isError: true });
    session.emit('message_start', { message: { role: 'assistant', timestamp: 2 } });
    session.emit('message_update', textDelta('Recovered'));
    session.emit('message_end', { message: { role: 'assistant', content: [text('Recovered')], usage: { ...USAGE, input: NaN, cost: null } } });
    session.emit('queue_update', { steering: ['one'], followUp: ['two'] });
    session.emit('thinking_level_changed', { level: 'high' });
    session.emit('agent_end', { messages: [{ role: 'assistant', errorMessage: 'failed' }] });
    session.emit('agent_end', { messages: [{ role: 'assistant', stopReason: 'aborted' }] });
    session.isStreaming = false;
    session.emit('agent_settled');
    await events.caughtUp();

    const [user, first, second] = events.all('assistant.message.start').map((frame) => frame.payload);
    expect(user).toMatchObject({ role: 'user', text: 'hello' });
    expect(first).toMatchObject({ role: 'assistant', parentId: user.messageId, model: { providerId: 'test', modelId: 'model' } });
    expect(second).toMatchObject({ role: 'assistant', parentId: user.messageId });
    expect(second.messageId).not.toBe(first.messageId);
    expect(events.all('assistant.thinking.delta')).toHaveLength(1);
    expect(events.all('assistant.message.delta').map(({ payload }) => [payload.messageId, payload.delta]))
      .toEqual([[first.messageId, 'Calling'], [second.messageId, 'Recovered']]);
    const [firstEnd, secondEnd] = events.all('assistant.message.end').map((frame) => frame.payload);
    expect(firstEnd).toMatchObject({ messageId: first.messageId, text: 'Calling', continuing: true, usage: USAGE });
    expect(secondEnd).toMatchObject({ messageId: second.messageId, text: 'Recovered' });
    expect(secondEnd.usage).toBeUndefined();

    const [start, failingStart] = events.all('session.tool.start').map((frame) => frame.payload);
    const [end, failingEnd] = events.all('session.tool.end').map((frame) => frame.payload);
    const partId = `${first.messageId}:tool:call`;
    expect(start).toMatchObject({ toolCallId: 'call', messageId: first.messageId, partId, toolName: 'read', input: { path: 'file.txt' }, startedAt: expect.any(Number) });
    expect(end).toMatchObject({ toolCallId: 'call', messageId: first.messageId, partId, state: 'completed', output: 'file contents', startedAt: start.startedAt, endedAt: expect.any(Number) });
    // Server paths in tool details stay on the server.
    expect(end.metadata).toEqual({ truncation: { truncated: true } });
    expect(end.render).toBeUndefined();
    expect(failingStart.toolCallId).toBe('failing');
    expect(failingEnd).toMatchObject({ toolCallId: 'failing', state: 'error', isError: true, error: 'command failed' });
    expect(failingEnd.metadata).toBeUndefined();
    expect(events.all('session.tool.start')).toHaveLength(2);
    expect(events.all('session.tool.update')).toEqual([]);
    expect(running).toMatchObject({ toolCallId: 'call', state: 'running', startedAt: start.startedAt });
    expect(completed).toMatchObject({ toolCallId: 'call', state: 'completed', startedAt: start.startedAt, endedAt: expect.any(Number) });

    expect(events.all('session.queue')).toHaveLength(1);
    expect(events.all('session.thinking')[0].payload.thinking).toBe('high');
    expect(events.all('session.error')).toHaveLength(1);
    expect(events.all('session.interrupted')).toHaveLength(1);
    expect(events.all('session.lifecycle').map((frame) => frame.payload.state)).toEqual(expect.arrayContaining(['busy', 'idle']));
    const published = events.frames.filter((frame) => frame.payload.sessionId === sessionId);
    expect(published.every((frame) => frame.payload.directory === pi.project)).toBe(true);
    const sequences = published.map((frame) => frame.sequence);
    expect(sequences).toEqual([...new Set(sequences)].sort((a, b) => a - b));
  });

  it('hides attachment paths in live events and in the opened transcript', async () => {
    const pi = await createPi();
    const daemon = await pi.start();
    const sessionId = await daemon.create({ cwd: pi.project });
    const { session } = pi;
    const events = await daemon.watch();
    session.emit('message_start', { message: { role: 'assistant', timestamp: 1 } });
    // Split across deltas, so no single one holds the whole path.
    session.emit('message_update', textDelta('/tmp/pi-clip'));
    session.emit('message_update', textDelta(`${ATTACHMENT.slice('/tmp/pi-clip'.length)} followed by safe text`));
    session.emit('tool_execution_start', { toolCallId: 'tool', toolName: 'read', args: { path: ATTACHMENT } });
    session.emit('tool_execution_update', { toolCallId: 'tool', toolName: 'read', args: { path: ATTACHMENT }, partialResult: { content: [text(`partial ${ATTACHMENT} output`)] } });
    session.emit('tool_execution_end', { toolCallId: 'tool', toolName: 'read', result: { content: [text(`final ${ATTACHMENT} output`)] }, isError: false });
    session.emit('message_end', { message: { role: 'assistant', content: [text('done')] } });
    await events.caughtUp();
    expect(JSON.stringify(events.frames)).not.toContain('pi-clip');
    expect(events.all('assistant.message.delta').map((frame) => frame.payload.delta).join('')).toBe('[attachment] followed by safe text');
    expect(events.all('session.tool.start')[0].payload.input).toEqual({ path: '[attachment]' });
    expect(events.all('session.tool.update')[0].payload.output).toBe('partial [attachment] output');
    expect(events.all('session.tool.end')[0].payload.output).toBe('final [attachment] output');

    session.entries = [
      assistantEntry('answer', [text(`Opened ${ATTACHMENT}`), toolCall('saved', 'read', { path: ATTACHMENT })]),
      toolResultEntry('result', 'saved', `content of ${ATTACHMENT}`, {
        details: {
          windowsPath: `C:\\Temp\\${CLIPBOARD}.png`,
          bracketed: `[Attachment report.png is available at /tmp/${CLIPBOARD}.png]`,
          punctuated: `before,/tmp/${CLIPBOARD}.png;after`,
          unicodePrefix: `İ /tmp/${CLIPBOARD}.png`,
        },
      }),
    ];
    const opened = await daemon.request('sessions.open', { sessionId });
    expect(JSON.stringify(opened)).not.toContain('pi-clipboard-');
    expect(opened.messages[0]).toMatchObject({
      message: { text: 'Opened [attachment]' },
      parts: [text('Opened [attachment]'), {
        input: { path: '[attachment]' },
        output: 'content of [attachment]',
        metadata: { windowsPath: '[attachment]', bracketed: '[attachment]', punctuated: 'before,[attachment];after', unicodePrefix: 'İ [attachment]' },
      }],
    });
  });

  it('keeps existing, late, and reconnecting devices on one contiguous stream', async () => {
    const pi = await createPi();
    const daemon = await pi.start();
    const sessionId = await daemon.create({ cwd: pi.project });
    const { session } = pi;
    session.isStreaming = true;
    session.messages = [{ role: 'assistant', content: [text('half')], provider: 'test', model: 'model', timestamp: 1_000 }];
    const first = await daemon.watch();
    const detail = await daemon.request('sessions.open', { sessionId, directory: pi.project });
    expect(detail).toMatchObject({ isStreaming: true, lifecycle: 'busy', messages: [{ parts: [{ text: 'half' }] }] });

    const cursor = { sessionId, streamEpoch: detail.streamEpoch };
    const late = await daemon.watch({ ...cursor, fromSequence: detail.lastSequence });
    session.emit('message_update', textDelta(' plus the rest'));
    const delta = await late.next('assistant.message.delta');
    expect((await first.next('assistant.message.delta')).sequence).toBe(delta.sequence);
    late.close();
    session.emit('message_end', { message: { ...session.messages[0], content: [text('half plus the rest')] } });
    const end = await first.next('assistant.message.end');

    // It missed the end while away; the replay starts right after its cursor.
    const resumed = await daemon.watch({ ...cursor, fromSequence: delta.sequence });
    await resumed.next('assistant.message.end');
    expect(resumed.frames[0].sequence).toBe(end.sequence);
    session.isStreaming = false;
    session.emit('agent_settled');
    const isIdle = (payload) => payload.state === 'idle';
    expect((await resumed.next('session.lifecycle', isIdle)).sequence).toBe((await first.next('session.lifecycle', isIdle)).sequence);

    // A cursor older than anything retained gets the full state instead.
    const stale = await daemon.watch({ ...cursor, fromSequence: 0 });
    expect((await stale.next('session.snapshot')).payload.lastSequence).toBeGreaterThan(end.sequence);
  });

  it('keeps retry attempts on the original prompt, and reports no error until Pi gives up', async () => {
    const pi = await createPi();
    const daemon = await pi.start();
    await daemon.create({ cwd: pi.project });
    const { session } = pi;
    const events = await daemon.watch();
    const message = 'Rate limit exceeded';
    session.emit('message_start', { message: { role: 'user', content: 'recover this turn', timestamp: 1_000 } });
    session.emit('message_start', { message: { role: 'assistant', content: [], timestamp: 1_100 } });
    session.emit('message_end', { message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: message } });
    session.emit('agent_end', { willRetry: true, messages: [{ role: 'assistant', stopReason: 'error', errorMessage: message }] });
    session.emit('auto_retry_start', { attempt: 1, maxAttempts: 3, delayMs: 2_000, errorMessage: message });
    await expect(events.next('session.lifecycle', (payload) => payload.state === 'retry')).resolves.toMatchObject({ payload: { attempt: 1, message } });
    expect((await daemon.watch()).snapshot).toMatchObject({ lifecycle: 'retry', retry: { attempt: 1, message } });

    session.emit('agent_start');
    session.emit('message_start', { message: { role: 'assistant', content: [], timestamp: 1_200 } });
    session.emit('message_update', textDelta('Recovered'));
    await events.caughtUp();
    const [user, failed, recovered] = events.all('assistant.message.start').map((frame) => frame.payload);
    expect([failed.parentId, recovered.parentId]).toEqual([user.messageId, user.messageId]);
    expect(events.all('assistant.message.delta')[0].payload).toMatchObject({ messageId: recovered.messageId, delta: 'Recovered' });
    expect(events.all('session.error')).toEqual([]);

    // Stopping a turn is no failure, whatever its provider called it.
    session.emit('message_end', { message: { role: 'assistant', content: [text('Recov')], stopReason: 'aborted', errorMessage: 'This operation was aborted' } });
    await events.caughtUp();
    expect(events.all('assistant.message.end').map(({ payload }) => payload.error)).toEqual([{ code: 'ASSISTANT_ERROR', message }, { code: 'TURN_STOPPED' }]);
  });

  it('follows the session a runtime switches to, not the one it left', async () => {
    const pi = await createPi();
    const daemon = await pi.start();
    await daemon.create({ cwd: pi.project });
    const left = pi.session;
    const events = await daemon.watch();
    await pi.runtimes[0].replaceSession(await pi.addSession('switched'));
    left.emit('message_update', textDelta('stale'));
    pi.session.emit('message_update', textDelta('current'));
    await events.caughtUp();
    expect(events.all('assistant.message.delta').map((frame) => frame.payload)).toMatchObject([{ sessionId: 'switched', delta: 'current' }]);
  });
});

describe('listing and opening sessions', () => {
  it('lists one folder at a time, titled from the first message, without session file paths', async () => {
    const pi = await createPi();
    const other = await pi.folder('other');
    await pi.addSession('named', { name: 'Pi session', messageCount: 3, firstMessage: 'Keep this preview' });
    await pi.addSession('unnamed', { firstMessage: `Inspect this report\n\n[Attachment report.pdf is available at ${ATTACHMENT}]` });
    const daemon = await pi.start();
    // Resident sessions of one folder stay out of another's list too.
    await daemon.create({ cwd: pi.project });
    const listed = await daemon.request('sessions.list', { directory: pi.project });
    expect(listed.sessions).toEqual(expect.arrayContaining([
      expect.objectContaining({
        session: expect.objectContaining({ id: 'named', directory: pi.project, title: 'Pi session', messageCount: 3 }),
        preview: 'Keep this preview',
        updatedAt: Date.parse('2026-01-01T00:00:00.000Z'),
      }),
      expect.objectContaining({
        session: expect.objectContaining({ id: 'unnamed', title: 'Inspect this report' }),
        preview: 'Inspect this report\n\n[attachment]',
      }),
    ]));
    expect(JSON.stringify(listed)).not.toMatch(/\.jsonl|pi-clipboard-/);
    // No folder means the daemon's own.
    expect((await daemon.request('sessions.list')).sessions).toHaveLength(listed.sessions.length);
    await daemon.request('projects.select', { directory: other });
    expect((await daemon.request('sessions.list', { directory: other })).sessions).toEqual([]);
  });

  it('answers simultaneous lists and opens of the same thing with one read', async () => {
    const pi = await createPi();
    await pi.addSession('shared');
    const slow = (run) => vi.fn(async (...args) => {
      await new Promise((resolve) => { setTimeout(resolve, 80); });
      return run(...args);
    });
    const listSessions = slow(pi.listSessions);
    const daemon = await pi.start({ listSessions, createRuntime: slow(pi.createRuntime) });
    const twice = (command, payload) => Promise.all([daemon.request(command, payload), daemon.request(command, payload)]);
    const lists = await twice('sessions.list', { directory: pi.project });
    expect(listSessions).toHaveBeenCalledTimes(1);
    expect(lists.map((list) => list.sessions[0].session.id)).toEqual(['shared', 'shared']);
    const opens = await twice('sessions.open', { sessionId: 'shared', directory: pi.project });
    expect(pi.runtimes).toHaveLength(1);
    expect(opens.map((detail) => detail.session.id)).toEqual(['shared', 'shared']);
  });

  it('opens the session of the requested folder when another folder has the same id', async () => {
    const pi = await createPi();
    const other = await pi.folder('other');
    const elsewhere = await pi.folder('agent/sessions/other');
    await writeFile(join(elsewhere, 'same.jsonl'), `${JSON.stringify({ type: 'session', id: 'same', cwd: other })}\n`);
    const record = await pi.addSession('same');
    const daemon = await pi.start();
    const opened = await daemon.request('sessions.open', { sessionId: 'same', directory: pi.project });
    expect(opened.session.directory).toBe(pi.project);
    expect(pi.runtimes[0].options).toMatchObject({ cwd: pi.project, sessionFile: record.path });
  });

  it('shows an unanswered tool as running only while the session is, and a prompt not saved yet', async () => {
    const pi = await createPi();
    const content = [text('calling bash'), toolCall('live', 'bash', { command: 'ls' })];
    await pi.addSession('busy', { entries: [userEntry('user', 'run it'), assistantEntry('assistant', content)] });
    const daemon = await pi.start();
    const open = () => daemon.request('sessions.open', { sessionId: 'busy', directory: pi.project });
    await open();
    pi.session.isStreaming = true;
    pi.session.messages = [
      { role: 'user', content: 'run it', timestamp: Date.parse('2026-01-01T00:00:00.000Z') },
      { role: 'user', content: 'just sent', timestamp: Date.now() },
    ];
    const live = await open();
    expect(live).toMatchObject({ isStreaming: true, lifecycle: 'busy' });
    expect(live.messages.at(-1).message).toMatchObject({ role: 'user', text: 'just sent' });
    expect(toolParts(live)).toMatchObject([{ name: 'bash', state: 'running', toolCallId: 'live' }]);

    pi.session.isStreaming = false;
    const settled = await open();
    expect(settled.lifecycle).toBe('idle');
    expect(settled.messages).toHaveLength(2);
    expect(toolParts(settled)).toMatchObject([{ state: 'error', isError: true, error: 'Tool was interrupted before completion.', endedAt: expect.any(Number) }]);
  });

  it('reports the model the next prompt runs on, and each message with its own model and usage', async () => {
    const pi = await createPi();
    await pi.addSession('switched', {
      entries: [
        assistantEntry('malformed', [text('partial')], { usage: { ...USAGE, input: 'oops', cost: null } }),
        assistantEntry('last', [text('ok')], { provider: 'anthropic', model: 'sonnet', thinkingLevel: 'high', usage: USAGE }),
      ],
    });
    const daemon = await pi.start();
    const open = () => daemon.request('sessions.open', { sessionId: 'switched', directory: pi.project });
    // The session left anthropic/sonnet after that turn (a switch, a revert).
    const live = await open();
    expect(live.session).toMatchObject({ model: { providerId: 'test', modelId: 'model' }, thinking: 'low' });
    expect(live.messages[0].message.usage).toBeUndefined();
    expect(live.messages[1].message).toMatchObject({ model: { providerId: 'anthropic', modelId: 'sonnet' }, thinkingLevel: 'high', usage: USAGE });
    // Only a session with no live model or thinking falls back to that turn.
    pi.session.model = undefined;
    pi.session.thinkingLevel = undefined;
    expect((await open()).session).toMatchObject({ model: { providerId: 'anthropic', modelId: 'sonnet' }, thinking: 'high' });
  });

  it('pages a transcript that would not fit one IPC frame, and loses nothing', async () => {
    const pi = await createPi();
    const output = 'A'.repeat(1_100_000);
    const calls = Array.from({ length: 17 }, (_, index) => index);
    await pi.addSession('long', {
      entries: [userEntry('user-0', 'Inspect the large fixture.'), ...calls.flatMap((index) => [
        assistantEntry(`assistant-${index}`, [toolCall(`tool-${index}`, 'read', { index })]),
        toolResultEntry(`result-${index}`, `tool-${index}`, output),
      ])],
    });
    const daemon = await pi.start();
    const target = { sessionId: 'long', directory: pi.project };
    const opened = await daemon.request('sessions.open', target);
    expect(opened.messages.length).toBeLessThan(calls.length);
    expect(opened.hasMoreBefore).toBe(true);
    // The prompt of the turn stays visible above its latest replies.
    expect(opened.messages[0].message.id).toBe('user-0');
    const pages = [opened.messages];
    for (let before = opened.beforeCursor; before;) {
      const page = await daemon.request('sessions.messages', { ...target, before });
      pages.unshift(page.messages);
      before = page.beforeCursor;
    }
    const messages = new Map(pages.flat().map((item) => [item.message.id, item]));
    expect([...messages.keys()]).toEqual(['user-0', ...calls.map((index) => `assistant-${index}`)]);
    expect(toolParts({ messages: [...messages.values()] }).every((part) => part.output === output)).toBe(true);
  }, 30_000);

  it('reports a single message that fits no page as too large, not as malformed', async () => {
    const pi = await createPi();
    await pi.addSession('huge', {
      entries: [assistantEntry('assistant', [toolCall('tool', 'read')]), toolResultEntry('result', 'tool', 'B'.repeat(17 * 1024 * 1024))],
    });
    const daemon = await pi.start();
    await expect(daemon.request('sessions.open', { sessionId: 'huge', directory: pi.project })).rejects.toMatchObject({ code: 'DAEMON_RESPONSE_TOO_LARGE' });
  }, 30_000);
});

describe('names and models', () => {
  it('creates in the home folder for ~, and with the requested title', async () => {
    const pi = await createPi();
    const daemon = await pi.start();
    expect((await daemon.request('sessions.create', { cwd: '~' })).session.directory).toBe(homedir());
    expect(pi.runtimes[0].options.cwd).toBe(homedir());
    const events = await daemon.watch();
    const created = await daemon.request('sessions.create', { cwd: pi.project, title: ' Named session ' });
    expect(created).toMatchObject({ session: { directory: pi.project, title: 'Named session', messageCount: 0 }, messages: [] });
    expect(pi.session.record.names).toEqual(['Named session']);
    await events.next('session.updated', (payload) => payload.sessionId === created.session.id && payload.title === 'Named session');
  });

  it('renames through Pi when the session is open, in its file when it is not', async () => {
    const pi = await createPi();
    const saved = await pi.addSession('saved');
    const renamePersistedSession = vi.fn();
    const daemon = await pi.start({ renamePersistedSession });
    const sessionId = await daemon.create({ cwd: pi.project });
    const events = await daemon.watch();
    const seenByExtensions = vi.fn();
    pi.session.subscribe(seenByExtensions);
    await daemon.request('sessions.rename', { sessionId, title: '  Active title  ' });
    await events.next('session.updated', (payload) => payload.sessionId === sessionId && payload.title === 'Active title');
    expect(pi.session.record.names).toEqual(['Active title']);
    expect(seenByExtensions).toHaveBeenCalledWith({ type: 'session_info_changed', name: 'Active title' });
    await daemon.request('sessions.rename', { sessionId: 'saved', title: 'Saved title' });
    expect(renamePersistedSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionFile: saved.path, title: 'Saved title' }));

    // An extension naming its own session reaches the catalog the same way.
    pi.session.emit('session_info_changed', { name: 'Extension title' });
    await events.next('session.updated', (payload) => payload.title === 'Extension title' && payload.directory === pi.project);
  });

  it('titles a session from its first real prompt, live only, and not from an extension command', async () => {
    const pi = await createPi({ prepare: (session) => { session.extensionRunner = { getRegisteredCommands: () => [{ invocationName: 'balance' }] }; } });
    const daemon = await pi.start();
    const sessionId = await daemon.create({ cwd: pi.project });
    const events = await daemon.watch();
    await daemon.request('sessions.prompt', { sessionId, text: '/balance' });
    await events.next('session.lifecycle', (payload) => payload.state === 'idle');
    await daemon.request('sessions.prompt', { sessionId, text: 'Build the feature\n\nDetails' });
    await events.next('session.updated', (payload) => payload.title === 'Build the feature');
    expect(events.all('session.updated').map((frame) => frame.payload.title).filter(Boolean)).toEqual(['Build the feature']);
    // Like the Pi CLI, a derived title never becomes a session_info entry.
    expect(pi.session.record.names).toEqual([]);
  });

  it.each([
    ['only the thinking level', (session) => session.setThinkingLevel('high'), { providerId: 'test', modelId: 'model' }],
    // Pi tells extensions about a switch, not session subscribers.
    ['the model, with no session event', (session) => { session.model = { provider: 'other', id: 'luna' }; }, { providerId: 'other', modelId: 'luna' }],
  ])('credits an extension command that changes %s', async (_name, change, model) => {
    const pi = await createPi({
      prepare: (session) => {
        session.extensionRunner = { getRegisteredCommands: () => [{ invocationName: 'balance' }, { invocationName: 'plan' }] };
        session.turn = (prompt) => { if (prompt === '/balance') change(session); };
      },
    });
    const daemon = await pi.start();
    const sessionId = await daemon.create({ cwd: pi.project });
    const events = await daemon.watch();
    await daemon.request('sessions.prompt', { sessionId, text: '/balance' });
    const chosen = await events.next('session.model');
    expect(chosen.payload).toMatchObject({ sessionId, model, source: 'extension' });
    // Session details carry the choice's sequence for a client that missed it.
    expect((await daemon.request('sessions.open', { sessionId, directory: pi.project })).session.extensionModelSequence).toBe(chosen.sequence);

    // A command that changes neither publishes nothing, so it cannot replace
    // an unsent composer pick.
    events.forget();
    await daemon.request('sessions.prompt', { sessionId, text: '/plan' });
    await events.next('session.lifecycle', (payload) => payload.state === 'idle');
    await events.caughtUp();
    expect(events.all('session.model')).toEqual([]);
  });

  it('does not credit an extension for a change a client made while its command ran', async () => {
    const answered = deferred();
    const pi = await createPi({
      prepare: (session) => {
        session.extensionRunner = { getRegisteredCommands: () => [{ invocationName: 'plan' }] };
        session.turn = () => answered.promise;
      },
    });
    const daemon = await pi.start();
    const sessionId = await daemon.create({ cwd: pi.project });
    const events = await daemon.watch();
    await daemon.request('sessions.prompt', { sessionId, text: '/plan' });
    await daemon.request('sessions.setThinking', { sessionId, thinking: 'high' });
    answered.resolve();
    await events.next('session.lifecycle', (payload) => payload.state === 'idle');
    await events.caughtUp();
    expect(events.all('session.model').filter((frame) => frame.payload.source === 'extension')).toEqual([]);
  });

  it('publishes a model selected through Pi\'s own event', async () => {
    const pi = await createPi();
    const daemon = await pi.start();
    const sessionId = await daemon.create({ cwd: pi.project });
    const events = await daemon.watch();
    pi.session.emit('model_select', { model: { provider: 'moonshot', id: 'kimi-k2' }, previousModel: { provider: 'openai', id: 'gpt-5' }, source: 'extension' });
    await expect(events.next('session.model')).resolves.toMatchObject({ payload: { sessionId, model: { providerId: 'moonshot', modelId: 'kimi-k2' } } });
  });
});

describe('session commands', () => {
  it('drives one session through tree, fork, clone, settings, prompts, abort, and delete', async () => {
    const pi = await createPi();
    await pi.addSession('saved');
    const daemon = await pi.start();
    const events = await daemon.watch();
    expect(await daemon.request('projects.list')).toMatchObject({ projects: [{ directory: pi.project, selected: true }] });
    expect(await daemon.request('providers.list')).toMatchObject({
      providers: [{ id: 'test', authenticated: true, models: [{ id: 'model', supportsThinking: true, thinkingLevels: ['off', 'minimal', 'low', 'medium'] }] }],
    });
    await daemon.request('sessions.open', { sessionId: 'saved' });
    expect(await daemon.request('sessions.tree', { sessionId: 'saved' })).toMatchObject({
      rootId: 'saved',
      nodes: [{ entryId: 'fake-entry', label: 'checkpoint', labelTimestamp: '2026-01-01T00:00:00.000Z' }],
    });
    await daemon.request('sessions.navigate', { sessionId: 'saved', messageId: 'fake-entry' });
    expect(pi.session.navigatedTo).toBe('fake-entry');
    const forked = (await daemon.request('sessions.fork', { sessionId: 'saved', messageId: 'fake-entry' })).session.id;
    expect(pi.runtimes.some((runtime) => runtime.forkedFrom === 'fake-entry')).toBe(true);
    const sessionId = (await daemon.request('sessions.clone', { sessionId: forked })).session.id;
    expect(new Set(['saved', forked, sessionId]).size).toBe(3);

    const { session } = pi.runtimes.find((runtime) => runtime.session.sessionId === sessionId);
    await daemon.request('sessions.setModel', { sessionId, model: { providerId: 'other', modelId: 'model' } });
    await events.next('session.model', (payload) => payload.model.providerId === 'other');
    await daemon.request('sessions.setThinking', { sessionId, thinking: 'minimal' });
    await events.next('session.thinking', (payload) => payload.thinking === 'minimal');
    expect(await daemon.request('sessions.prompt', { sessionId, text: 'prompt' })).toMatchObject({ accepted: true, messageId: 'fake-entry' });
    session.isStreaming = true;
    // A model change while busy applies to the next request.
    await daemon.request('sessions.setModel', { sessionId, model: { providerId: 'test', modelId: 'model' } });
    await daemon.request('sessions.steer', { sessionId, text: 'steer text' });
    await daemon.request('sessions.followUp', { sessionId, text: 'follow-up text' });
    expect(session.sent.map((sent) => [sent.text, sent.options.streamingBehavior])).toEqual([
      ['prompt', undefined], ['steer text', 'steer'], ['follow-up text', 'followUp'],
    ]);
    await daemon.request('sessions.abort', { sessionId });
    expect(session.aborted).toBe(1);
    await daemon.request('sessions.delete', { sessionId });
    await expect(events.next('session.deleted')).resolves.toMatchObject({ payload: { sessionId, directory: pi.project } });
  });

  it('answers for the folder after its only open session is deleted', async () => {
    const pi = await createPi();
    const record = await pi.addSession('gone');
    const daemon = await pi.start();
    const target = { sessionId: 'gone', directory: pi.project };
    await daemon.request('sessions.open', target);
    await daemon.request('sessions.delete', target);
    await expect(access(record.path)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(daemon.request('providers.list', { directory: pi.project })).resolves.toMatchObject({ providers: [{ id: 'test' }] });
  });

  // Live rows carry an id made before Pi saved the message. It has to keep
  // working in a client that never reloads, even after the runtime is gone.
  it.each(['user', 'assistant'])('navigates and forks from the live id of a %s message, also after idle disposal', async (role) => {
    const pi = await createPi();
    const record = await pi.addSession('live-ids');
    const daemon = await pi.start({ idleTimeoutMs: 40 });
    const target = { sessionId: 'live-ids', directory: pi.project };
    await daemon.request('sessions.open', target);
    const events = await daemon.watch();
    const [runtime] = pi.runtimes;
    // Pi copies the streaming start; message_end carries the saved object.
    const saved = { role, timestamp: 2, provider: 'test', model: 'model', content: [text('answer')] };
    runtime.session.isStreaming = true;
    runtime.session.emit('message_start', { message: { ...saved, content: [] } });
    runtime.session.emit('message_end', { message: saved });
    record.entries.push({ type: 'message', id: 'saved-entry', parentId: null, timestamp: '2026-01-01T00:00:02.000Z', message: saved });
    const { messageId } = (await events.next('assistant.message.start')).payload;
    expect(messageId).not.toBe('saved-entry');
    await daemon.request('sessions.navigate', { ...target, messageId: `${messageId}:text:0` });
    expect(runtime.session.navigatedTo).toBe('saved-entry');

    runtime.session.isStreaming = false;
    runtime.session.emit('agent_settled');
    await vi.waitFor(() => expect(runtime.disposed).toBe(1));
    await expect(daemon.request('sessions.navigate', { ...target, messageId })).resolves.toMatchObject({ navigation: { targetEntryId: 'saved-entry' } });
    await daemon.request('sessions.fork', { ...target, messageId });
    expect(pi.runtimes.at(-1).forkedFrom).toBe('saved-entry');
  });

  it('runs two sessions of one folder side by side', async () => {
    const pi = await createPi();
    await pi.addSession('one');
    await pi.addSession('two');
    const daemon = await pi.start();
    for (const sessionId of ['one', 'two']) {
      await daemon.request('sessions.open', { sessionId });
      await daemon.request('sessions.prompt', { sessionId, text: `for ${sessionId}` });
      pi.session.isStreaming = true;
    }
    expect(pi.runtimes.map(({ session }) => [session.isStreaming, session.aborted, session.sent.map((sent) => sent.text)]))
      .toEqual([[true, 0, ['for one']], [true, 0, ['for two']]]);
  });

  it('sends images with the prompt they belong to, and accepts it before the turn ends', async () => {
    const pi = await createPi({ prepare: (session) => { session.turn = () => new Promise(() => {}); } });
    const image = join(pi.root, 'test.png');
    await writeFile(image, 'fake-png-data');
    const daemon = await pi.start();
    const sessionId = await daemon.create({ cwd: pi.project });
    const events = await daemon.watch();
    const send = async (payload) => {
      expect(await daemon.request('sessions.prompt', { sessionId, ...payload })).toEqual({ accepted: true, messageId: payload.messageId });
      pi.session.emit('message_start', { message: { role: 'user', content: pi.session.sent.at(-1).text, timestamp: Date.now() } });
      return (await events.next('assistant.message.start', (start) => start.text === payload.text)).payload;
    };
    expect(await send({ messageId: 'msg-0', text: 'first without a file' })).not.toHaveProperty('files');
    expect(await send({ messageId: 'msg-1', text: 'what is this?', attachments: [{ name: 'image-1.png', mime: 'image/png', path: image, size: 13 }] }))
      .toMatchObject({ role: 'user', files: [{ type: 'file', mime: 'image/png', filename: 'image-1.png' }] });
    const [plain, withImage] = pi.session.sent;
    expect(plain.options).toMatchObject({ expandPromptTemplates: false, source: 'extension' });
    expect(plain.options.images).toBeUndefined();
    expect(withImage.options.images).toEqual([{ type: 'image', mimeType: 'image/png', data: Buffer.from('fake-png-data').toString('base64') }]);
  });

  it('passes a follow-up on even when the stream has already ended', async () => {
    const pi = await createPi();
    const daemon = await pi.start();
    const sessionId = await daemon.create({ cwd: pi.project });
    expect((await daemon.request('sessions.followUp', { sessionId, text: 'continue' })).accepted).toBe(true);
    // Pi ignores the delivery while idle and starts a new turn.
    expect(pi.session.sent).toMatchObject([{ text: 'continue', options: { streamingBehavior: 'followUp' } }]);
  });

  it('aborts a stream whose send failed, but ignores a failure of an older send', async () => {
    const turns = [];
    const pi = await createPi({
      prepare: (session) => {
        session.turn = () => {
          turns.push(deferred());
          return turns.at(-1).promise;
        };
      },
    });
    const daemon = await pi.start();
    const sessionId = await daemon.create({ cwd: pi.project });
    const events = await daemon.watch();
    await daemon.request('sessions.prompt', { sessionId, text: 'first' });
    await daemon.request('sessions.prompt', { sessionId, text: 'second' });
    turns[0].reject(new Error('Stream ended without finish_reason'));
    await new Promise((resolve) => { setImmediate(resolve); });
    await events.caughtUp();
    expect(events.all('session.error')).toEqual([]);
    expect(pi.session.aborted).toBe(0);
    pi.session.isStreaming = true;
    turns[1].reject(new Error('Stream ended without finish_reason'));
    await events.next('session.error');
    expect(pi.session).toMatchObject({ aborted: 1, isStreaming: false });
  });

  it('accepts a compaction before the summary is written, then publishes how it went', async () => {
    const summary = deferred();
    const pi = await createPi({
      prepare: (session) => {
        session.compact = async (instructions) => {
          session.instructions = instructions;
          session.emit('compaction_start', { reason: 'manual' });
          await summary.promise;
          session.emit('compaction_end', { reason: 'manual', result: { tokensBefore: 120_000, estimatedTokensAfter: 24_000 }, aborted: false, willRetry: false });
        };
      },
    });
    const daemon = await pi.start();
    const sessionId = await daemon.create({ cwd: pi.project });
    const events = await daemon.watch();
    const phase = async (name) => (await events.next('session.compaction', (payload) => payload.phase === name)).payload;
    expect(await daemon.request('sessions.compact', { sessionId, customInstructions: 'Keep the failures' })).toMatchObject({ accepted: true });
    expect(pi.session.instructions).toBe('Keep the failures');
    expect(await phase('running')).toMatchObject({ reason: 'manual' });
    expect((await daemon.watch()).snapshot.compaction).toMatchObject({ phase: 'running', reason: 'manual' });
    pi.session.emit('summarization_retry_scheduled', { attempt: 1, maxAttempts: 3, delayMs: 2_000, errorMessage: 'temporary provider failure' });
    expect(await phase('retrying')).toMatchObject({ attempt: 1, maxAttempts: 3, message: 'temporary provider failure' });
    summary.resolve();
    expect(await phase('completed')).toMatchObject({ reason: 'manual', tokensBefore: 120_000, estimatedTokensAfter: 24_000 });

    // Pi can also reject without an end event.
    pi.session.compact = async () => { throw new Error('summary provider unavailable'); };
    await daemon.request('sessions.compact', { sessionId });
    expect(await phase('failed')).toMatchObject({ reason: 'manual', message: 'summary provider unavailable', willRetry: false });
  });

  // The narrow active-compaction race: Pi publishes compaction_start before the
  // interrupted run settles, so the settle already sees active compaction.
  it.each([
    ['manual', false],
    ['overflow', true],
  ])('keeps post-compaction live replies attached to their user turn without reload (%s compaction)', async (reason, willRetry) => {
    const pi = await createPi();
    const daemon = await pi.start();
    const sessionId = await daemon.create({ cwd: pi.project });
    const events = await daemon.watch();
    const { session } = pi;

    session.isStreaming = true;
    session.emit('agent_start');
    session.emit('message_start', { message: { role: 'user', content: 'Continue the task', timestamp: 1_000 } });
    session.emit('message_start', { message: { role: 'assistant', provider: 'test', model: 'model', timestamp: 1_100 } });
    session.emit('message_update', textDelta('Before compaction'));
    session.emit('message_end', { message: { role: 'assistant', content: [text('Before compaction')], usage: USAGE } });

    // Pi settles the interrupted run while compaction is still active.
    session.emit('compaction_start', { reason });
    session.isStreaming = false;
    session.emit('agent_settled');
    session.emit('compaction_end', {
      reason,
      result: { tokensBefore: 120_000, estimatedTokensAfter: 24_000 },
      aborted: false,
      willRetry,
    });

    // The continuation still belongs to the same user turn, including its tool loop.
    session.isStreaming = true;
    session.emit('agent_start');
    session.emit('message_start', { message: { role: 'assistant', provider: 'test', model: 'model', timestamp: 1_200 } });
    session.emit('message_update', { assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'Planning the continuation' } });
    session.emit('message_update', textDelta('Checking the file'));
    session.emit('message_end', {
      message: { role: 'assistant', content: [text('Checking the file'), toolCall('post-compaction', 'read', { path: 'file.txt' })], usage: USAGE },
    });
    session.emit('tool_execution_start', { toolCallId: 'post-compaction', toolName: 'read', args: { path: 'file.txt' } });
    session.emit('tool_execution_update', { toolCallId: 'post-compaction', toolName: 'read', args: { path: 'file.txt' }, partialResult: { content: [text('partial')] } });
    session.emit('tool_execution_end', { toolCallId: 'post-compaction', toolName: 'read', args: { path: 'file.txt' }, result: { content: [text('file contents')] }, isError: false });
    session.emit('message_start', { message: { role: 'assistant', provider: 'test', model: 'model', timestamp: 1_300 } });
    session.emit('message_update', textDelta('Continued'));
    session.emit('message_end', { message: { role: 'assistant', content: [text('Continued')] } });
    await events.caughtUp();

    expect(events.all('session.compaction').map((frame) => frame.payload)).toMatchObject([
      { phase: 'running', reason },
      { phase: 'completed', reason, willRetry },
    ]);
    const starts = events.all('assistant.message.start').map((frame) => frame.payload);
    const user = starts.find(({ role }) => role === 'user');
    expect(user).toMatchObject({ role: 'user', text: 'Continue the task' });
    const replies = starts.filter(({ role }) => role === 'assistant');
    expect(replies.map(({ parentId }) => parentId)).toEqual([user.messageId, user.messageId, user.messageId]);
    expect(events.all('assistant.thinking.delta')[0].payload).toMatchObject({ messageId: replies[1].messageId });
    expect(events.all('assistant.message.delta').map((frame) => frame.payload.delta))
      .toEqual(['Before compaction', 'Checking the file', 'Continued']);
    expect(events.all('session.tool.start')[0].payload).toMatchObject({ toolCallId: 'post-compaction', messageId: replies[1].messageId });

    // An ordinary settlement still closes the run and clears its user ownership.
    session.isStreaming = false;
    session.emit('agent_settled');
    session.emit('message_start', { message: { role: 'assistant', provider: 'test', model: 'model', timestamp: 1_400 } });
    await events.caughtUp();
    expect(events.all('assistant.message.start').at(-1).payload.parentId).toBeUndefined();
  });

  it('keeps post-compaction live replies attached when sessions.compact settles the interrupted run before compaction_start', async () => {
    const pi = await createPi({
      prepare: (session) => {
        // Pi 1.9.0's AgentSession.compact() awaits abort() before emitting
        // compaction_start, so the interrupted run settles first.
        session.compact = async (instructions) => {
          session.instructions = instructions;
          await session.abort();
          session.emit('agent_settled', { aborted: true });
          session.emit('compaction_start', { reason: 'manual' });
          // Pi awaits extension `session_compact` handlers before compaction_end;
          // an extension continuation starts its turn right there, before the
          // compact promise settles.
          session.isStreaming = true;
          session.emit('agent_start');
          session.emit('compaction_end', {
            reason: 'manual',
            result: { tokensBefore: 120_000, estimatedTokensAfter: 24_000 },
            aborted: false,
            willRetry: false,
          });
          session.emit('message_start', { message: { role: 'assistant', provider: 'test', model: 'model', timestamp: 1_200 } });
        };
      },
    });
    const daemon = await pi.start();
    const sessionId = await daemon.create({ cwd: pi.project });
    const events = await daemon.watch();
    const { session } = pi;

    session.isStreaming = true;
    session.emit('agent_start');
    session.emit('message_start', { message: { role: 'user', content: 'Keep working', timestamp: 1_000 } });
    session.emit('message_start', { message: { role: 'assistant', provider: 'test', model: 'model', timestamp: 1_100 } });
    session.emit('message_update', textDelta('Before compaction'));
    session.emit('message_end', { message: { role: 'assistant', content: [text('Before compaction')], usage: USAGE } });

    expect(await daemon.request('sessions.compact', { sessionId, customInstructions: 'Keep the failures' })).toMatchObject({ accepted: true });
    expect(session.instructions).toBe('Keep the failures');
    expect(await events.next('session.compaction', (payload) => payload.phase === 'completed').then((frame) => frame.payload))
      .toMatchObject({ reason: 'manual', willRetry: false });

    // The continuation started when compaction finished, without a new user message.
    session.emit('message_update', { assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'Planning the continuation' } });
    session.emit('message_update', textDelta('Checking the file'));
    session.emit('message_end', {
      message: { role: 'assistant', content: [text('Checking the file'), toolCall('post-compaction', 'read', { path: 'file.txt' })], usage: USAGE },
    });
    session.emit('tool_execution_start', { toolCallId: 'post-compaction', toolName: 'read', args: { path: 'file.txt' } });
    session.emit('tool_execution_update', { toolCallId: 'post-compaction', toolName: 'read', args: { path: 'file.txt' }, partialResult: { content: [text('partial')] } });
    session.emit('tool_execution_end', { toolCallId: 'post-compaction', toolName: 'read', args: { path: 'file.txt' }, result: { content: [text('file contents')] }, isError: false });
    session.emit('message_start', { message: { role: 'assistant', provider: 'test', model: 'model', timestamp: 1_300 } });
    session.emit('message_update', textDelta('Continued'));
    session.emit('message_end', { message: { role: 'assistant', content: [text('Continued')] } });
    await events.caughtUp();

    expect(events.all('session.compaction').map((frame) => frame.payload)).toMatchObject([
      { phase: 'running', reason: 'manual' },
      { phase: 'completed', reason: 'manual', willRetry: false },
    ]);
    const starts = events.all('assistant.message.start').map((frame) => frame.payload);
    const user = starts.find(({ role }) => role === 'user');
    expect(user).toMatchObject({ role: 'user', text: 'Keep working' });
    const replies = starts.filter(({ role }) => role === 'assistant');
    expect(replies.map(({ parentId }) => parentId)).toEqual([user.messageId, user.messageId, user.messageId]);
    expect(events.all('assistant.thinking.delta')[0].payload).toMatchObject({ messageId: replies[1].messageId });
    expect(events.all('session.tool.start')[0].payload).toMatchObject({ toolCallId: 'post-compaction', messageId: replies[1].messageId });

    // An ordinary settlement afterward still closes the run and clears its user ownership.
    session.isStreaming = false;
    session.emit('agent_settled');
    session.emit('message_start', { message: { role: 'assistant', provider: 'test', model: 'model', timestamp: 1_400 } });
    await events.caughtUp();
    expect(events.all('assistant.message.start').at(-1).payload.parentId).toBeUndefined();
  });

  it('keeps post-compaction live replies attached when an extension calls compact after settling the interrupted run', async () => {
    const pi = await createPi({
      prepare: (session) => {
        // An extension's ctx.compact() calls the runtime session's compact method directly.
        session.compact = async (instructions) => {
          session.instructions = instructions;
          await session.abort();
          session.emit('agent_settled', { aborted: true });
          session.emit('compaction_start', { reason: 'manual' });
          // Pi awaits extension `session_compact` handlers before compaction_end;
          // an extension continuation starts its turn right there, before the
          // compact promise settles.
          session.isStreaming = true;
          session.emit('agent_start');
          session.emit('compaction_end', {
            reason: 'manual',
            result: { tokensBefore: 120_000, estimatedTokensAfter: 24_000 },
            aborted: false,
            willRetry: false,
          });
          session.emit('message_start', { message: { role: 'assistant', provider: 'test', model: 'model', timestamp: 1_200 } });
        };
      },
    });
    const daemon = await pi.start();
    const sessionId = await daemon.create({ cwd: pi.project });
    const events = await daemon.watch();
    const { session } = pi;

    session.isStreaming = true;
    session.emit('agent_start');
    session.emit('message_start', { message: { role: 'user', content: 'Keep working', timestamp: 1_000 } });
    session.emit('message_start', { message: { role: 'assistant', provider: 'test', model: 'model', timestamp: 1_100 } });
    session.emit('message_update', textDelta('Before compaction'));
    session.emit('message_end', { message: { role: 'assistant', content: [text('Before compaction')], usage: USAGE } });

    await session.compact('Extension compaction');
    expect(session.instructions).toBe('Extension compaction');
    expect(await events.next('session.compaction', (payload) => payload.phase === 'completed').then((frame) => frame.payload))
      .toMatchObject({ reason: 'manual', willRetry: false });

    // The continuation started when compaction finished, without a new user message.
    session.emit('message_update', { assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'Planning the continuation' } });
    session.emit('message_update', textDelta('Checking the file'));
    session.emit('message_end', {
      message: { role: 'assistant', content: [text('Checking the file'), toolCall('post-compaction', 'read', { path: 'file.txt' })], usage: USAGE },
    });
    session.emit('tool_execution_start', { toolCallId: 'post-compaction', toolName: 'read', args: { path: 'file.txt' } });
    session.emit('tool_execution_update', { toolCallId: 'post-compaction', toolName: 'read', args: { path: 'file.txt' }, partialResult: { content: [text('partial')] } });
    session.emit('tool_execution_end', { toolCallId: 'post-compaction', toolName: 'read', args: { path: 'file.txt' }, result: { content: [text('file contents')] }, isError: false });
    session.emit('message_start', { message: { role: 'assistant', provider: 'test', model: 'model', timestamp: 1_300 } });
    session.emit('message_update', textDelta('Continued'));
    session.emit('message_end', { message: { role: 'assistant', content: [text('Continued')] } });
    await events.caughtUp();

    expect(events.all('session.compaction').map((frame) => frame.payload)).toMatchObject([
      { phase: 'running', reason: 'manual' },
      { phase: 'completed', reason: 'manual', willRetry: false },
    ]);
    const starts = events.all('assistant.message.start').map((frame) => frame.payload);
    const user = starts.find(({ role }) => role === 'user');
    expect(user).toMatchObject({ role: 'user', text: 'Keep working' });
    const replies = starts.filter(({ role }) => role === 'assistant');
    expect(replies.map(({ parentId }) => parentId)).toEqual([user.messageId, user.messageId, user.messageId]);
    expect(events.all('assistant.thinking.delta')[0].payload).toMatchObject({ messageId: replies[1].messageId });
    expect(events.all('session.tool.start')[0].payload).toMatchObject({ toolCallId: 'post-compaction', messageId: replies[1].messageId });

    // An ordinary settlement afterward still closes the run and clears its user ownership.
    session.isStreaming = false;
    session.emit('agent_settled');
    session.emit('message_start', { message: { role: 'assistant', provider: 'test', model: 'model', timestamp: 1_400 } });
    await events.caughtUp();
    expect(events.all('assistant.message.start').at(-1).payload.parentId).toBeUndefined();
  });

  it('clears user-turn ownership on an ordinary settle after a manual compaction promise has finished', async () => {
    const compactFinished = deferred();
    const pi = await createPi({
      prepare: (session) => {
        session.compact = async () => {
          await session.abort();
          session.emit('agent_settled', { aborted: true });
          session.emit('compaction_start', { reason: 'manual' });
          session.emit('compaction_end', {
            reason: 'manual',
            result: { tokensBefore: 120_000, estimatedTokensAfter: 24_000 },
            aborted: false,
            willRetry: false,
          });
          compactFinished.resolve();
        };
      },
    });
    const daemon = await pi.start();
    const sessionId = await daemon.create({ cwd: pi.project });
    const events = await daemon.watch();
    const { session } = pi;

    session.isStreaming = true;
    session.emit('agent_start');
    session.emit('message_start', { message: { role: 'user', content: 'Keep working', timestamp: 1_000 } });
    session.emit('message_start', { message: { role: 'assistant', provider: 'test', model: 'model', timestamp: 1_100 } });
    session.emit('message_update', textDelta('Before compaction'));
    session.emit('message_end', { message: { role: 'assistant', content: [text('Before compaction')], usage: USAGE } });

    await daemon.request('sessions.compact', { sessionId });
    expect(await events.next('session.compaction', (payload) => payload.phase === 'completed').then((frame) => frame.payload))
      .toMatchObject({ reason: 'manual', willRetry: false });
    await compactFinished.promise;
    await events.caughtUp();

    // The compaction promise is done and no compaction is active: an ordinary settle closes the run.
    session.isStreaming = false;
    session.emit('agent_settled');
    session.emit('message_start', { message: { role: 'assistant', provider: 'test', model: 'model', timestamp: 1_300 } });
    await events.caughtUp();
    expect(events.all('assistant.message.start').at(-1).payload.parentId).toBeUndefined();
  });

  it('does not hand a later extension-triggered turn the previous user parent after a successful manual compaction without continuation', async () => {
    const pi = await createPi({
      prepare: (session) => {
        // Pi 1.9.0 awaits abort() before compaction_start and ends a successful
        // manual compaction without starting any continuation of its own.
        session.compact = async () => {
          await session.abort();
          session.emit('agent_settled', { aborted: true });
          session.emit('compaction_start', { reason: 'manual' });
          session.emit('compaction_end', {
            reason: 'manual',
            result: { tokensBefore: 120_000, estimatedTokensAfter: 24_000 },
            aborted: false,
            willRetry: false,
          });
        };
      },
    });
    const daemon = await pi.start();
    const sessionId = await daemon.create({ cwd: pi.project });
    const events = await daemon.watch();
    const { session } = pi;

    session.isStreaming = true;
    session.emit('agent_start');
    session.emit('message_start', { message: { role: 'user', content: 'Keep working', timestamp: 1_000 } });
    session.emit('message_start', { message: { role: 'assistant', provider: 'test', model: 'model', timestamp: 1_100 } });
    session.emit('message_update', textDelta('Before compaction'));
    session.emit('message_end', { message: { role: 'assistant', content: [text('Before compaction')], usage: USAGE } });

    expect(await daemon.request('sessions.compact', { sessionId })).toMatchObject({ accepted: true });
    expect(await events.next('session.compaction', (payload) => payload.phase === 'completed').then((frame) => frame.payload))
      .toMatchObject({ reason: 'manual', willRetry: false });
    // The compaction request and its cleanup have settled before the next turn.
    await new Promise((resolve) => { setImmediate(resolve); });
    await events.caughtUp();

    // A later, independent extension-triggered run starts without a user message.
    session.isStreaming = true;
    session.emit('agent_start');
    session.emit('message_start', { message: { role: 'assistant', provider: 'test', model: 'model', timestamp: 1_200 } });
    session.emit('message_end', { message: { role: 'assistant', content: [text('Independent reply')] } });
    await events.caughtUp();

    const starts = events.all('assistant.message.start').map((frame) => frame.payload);
    const user = starts.find(({ role }) => role === 'user');
    expect(user).toMatchObject({ role: 'user', text: 'Keep working' });
    const [before, independent] = starts.filter(({ role }) => role === 'assistant');
    expect(before).toMatchObject({ parentId: user.messageId });
    expect(independent.parentId).toBeUndefined();
  });

  it('does not hand a later extension-triggered turn the previous user parent after a cancelled manual compaction', async () => {
    const pi = await createPi({
      prepare: (session) => {
        // Pi 1.9.0 settles the interrupted run before compaction_start, emits an
        // aborted compaction_end and then rejects the compact promise.
        session.compact = async () => {
          await session.abort();
          session.emit('agent_settled', { aborted: true });
          session.emit('compaction_start', { reason: 'manual' });
          session.emit('compaction_end', { reason: 'manual', aborted: true, willRetry: false });
          throw new Error('Compaction cancelled');
        };
      },
    });
    const daemon = await pi.start();
    const sessionId = await daemon.create({ cwd: pi.project });
    const events = await daemon.watch();
    const { session } = pi;

    session.isStreaming = true;
    session.emit('agent_start');
    session.emit('message_start', { message: { role: 'user', content: 'Keep working', timestamp: 1_000 } });
    session.emit('message_start', { message: { role: 'assistant', provider: 'test', model: 'model', timestamp: 1_100 } });
    session.emit('message_update', textDelta('Before compaction'));
    session.emit('message_end', { message: { role: 'assistant', content: [text('Before compaction')], usage: USAGE } });

    await expect(session.compact('Extension compaction')).rejects.toThrow('Compaction cancelled');
    // The compaction rejection and its cleanup have settled before the next turn.
    await new Promise((resolve) => { setImmediate(resolve); });
    await events.caughtUp();
    expect(events.all('session.compaction').map((frame) => frame.payload)).toMatchObject([
      { phase: 'running', reason: 'manual' },
      { phase: 'aborted', reason: 'manual', willRetry: false },
    ]);

    // A later, independent extension-triggered run starts without a user message.
    session.isStreaming = true;
    session.emit('agent_start');
    session.emit('message_start', { message: { role: 'assistant', provider: 'test', model: 'model', timestamp: 1_200 } });
    session.emit('message_end', { message: { role: 'assistant', content: [text('Independent reply')] } });
    await events.caughtUp();

    const starts = events.all('assistant.message.start').map((frame) => frame.payload);
    const user = starts.find(({ role }) => role === 'user');
    expect(user).toMatchObject({ role: 'user', text: 'Keep working' });
    const [before, independent] = starts.filter(({ role }) => role === 'assistant');
    expect(before).toMatchObject({ parentId: user.messageId });
    expect(independent.parentId).toBeUndefined();
  });

  it('runs a user shell command, one at a time, and leaves it in the transcript', async () => {
    const exit = deferred();
    const result = { output: 'hello\n', exitCode: 0, cancelled: false, truncated: false };
    const pi = await createPi({
      prepare: (session) => {
        session.extensionRunner = { emitUserBash: async () => undefined };
        session.sessionManager.appendMessage = (message) => {
          session.entries.push({ type: 'message', id: 'bash-entry', parentId: null, timestamp: '2026-11-06T10:00:00.000Z', message });
          return 'bash-entry';
        };
        session.executeBash = async (command, onChunk, options) => {
          onChunk('hello\n');
          await exit.promise;
          session.sessionManager.appendMessage({ role: 'bashExecution', command, ...result, timestamp: 1, excludeFromContext: options.excludeFromContext });
          return result;
        };
        session.abortBash = () => {};
      },
    });
    const daemon = await pi.start();
    const sessionId = await daemon.create({ cwd: pi.project });
    const events = await daemon.watch();
    await expect(daemon.request('sessions.bash', { sessionId, command: '   ' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    const { id } = await daemon.request('sessions.bash', { sessionId, command: 'echo hello', excludeFromContext: true });
    await expect(events.next('session.bash')).resolves.toMatchObject({ payload: { bash: { id, phase: 'running', command: 'echo hello', excludeFromContext: true } } });
    await expect(events.next('session.bash.output')).resolves.toMatchObject({ payload: { id, delta: 'hello\n' } });
    await expect(daemon.request('sessions.bash', { sessionId, command: 'ls' })).rejects.toMatchObject({ code: 'SESSION_BUSY' });
    expect((await daemon.request('sessions.open', { sessionId })).bashExecutions).toEqual([expect.objectContaining({ id, phase: 'running', output: 'hello\n' })]);

    exit.resolve();
    const message = { id: 'bash-entry', customType: 'pichamber.bash', details: { command: 'echo hello', output: 'hello\n', exitCode: 0, excludeFromContext: true } };
    await expect(events.next('session.bash.recorded')).resolves.toMatchObject({ payload: { id, message } });
    const detail = await daemon.request('sessions.open', { sessionId });
    expect(detail.bashExecutions).toEqual([]);
    expect(detail.messages).toEqual([{ message: expect.objectContaining({ role: 'extension', ...message }), parts: [] }]);
  });
});

describe('extension tool rendering', () => {
  const withRenderer = (rendered = new Set()) => (session) => {
    session.extensionRunner = {
      getToolDefinition: (name) => (name === 'custom_tool' ? {
        renderCall: (args) => ({ render: () => [`call:${args.n}`] }),
        renderResult: (result, { expanded }) => {
          rendered.add(result.content[0].text);
          return { render: () => [`result:${result.content[0].text}:${expanded}`] };
        },
      } : undefined),
    };
  };
  const renderOf = (n, output) => ({ call: [`call:${n}`], result: [`result:${output}:false`], resultExpanded: [`result:${output}:true`] });

  it('draws a tool live, throttled, and the same way for a client that opens the session', async () => {
    const pi = await createPi({ prepare: withRenderer() });
    const daemon = await pi.start();
    const sessionId = await daemon.create({ cwd: pi.project });
    const { session } = pi;
    const events = await daemon.watch();
    const tool = { toolCallId: 'call-1', toolName: 'custom_tool', args: { n: 1 } };
    const opened = async () => toolParts(await daemon.request('sessions.open', { sessionId, directory: pi.project }))[0];
    session.isStreaming = true;
    session.emit('tool_execution_start', tool);
    session.emit('tool_execution_update', { ...tool, partialResult: { content: [text('part')] } });
    expect((await events.next('session.tool.start')).payload.render).toEqual({ call: ['call:1'] });
    // The output goes out at once; its drawing follows when the throttle allows.
    expect((await events.next('session.tool.update')).payload.render).toBeUndefined();
    expect((await events.next('session.tool.update', (payload) => payload.render)).payload.render).toEqual(renderOf(1, 'part'));
    session.entries = [assistantEntry('assistant', [toolCall('call-1', 'custom_tool', { n: 1 })])];
    expect(await opened()).toMatchObject({ state: 'running', render: renderOf(1, 'part') });

    session.isStreaming = false;
    session.emit('tool_execution_end', { ...tool, result: { content: [text('final')] }, isError: false });
    expect((await events.next('session.tool.end')).payload.render).toEqual(renderOf(1, 'final'));
    session.entries.push(toolResultEntry('result', 'call-1', 'final'));
    expect(await opened()).toMatchObject({ state: 'completed', render: renderOf(1, 'final') });
  });

  it('runs renderers only for the page of history a client asked for', async () => {
    const rendered = new Set();
    const pi = await createPi({ prepare: withRenderer(rendered) });
    const calls = Array.from({ length: 200 }, (_, n) => n);
    await pi.addSession('history', {
      entries: [userEntry('user', 'go'), ...calls.flatMap((n) => [
        assistantEntry(`assistant-${n}`, [toolCall(`call-${n}`, 'custom_tool', { n })]),
        toolResultEntry(`result-${n}`, `call-${n}`, `r${n}`),
      ])],
    });
    const daemon = await pi.start();
    const target = { sessionId: 'history', directory: pi.project };
    const opened = await daemon.request('sessions.open', target);
    const shown = toolParts(opened);
    expect(shown.length).toBeGreaterThan(0);
    expect(shown.every((part) => part.render.result[0] === `result:r${part.input.n}:false`)).toBe(true);
    // At most the one boundary candidate was drawn besides.
    expect(rendered.size).toBeLessThanOrEqual(shown.length + 1);
    expect(rendered.size).toBeLessThan(calls.length);
    const older = toolParts(await daemon.request('sessions.messages', { ...target, before: opened.beforeCursor }));
    expect(older.length).toBeGreaterThan(0);
    expect(older.every((part) => part.render.result)).toBe(true);
  });
});

describe('providers', () => {
  const API = 'https://api.example.test/v1';
  const CUSTOM = { providerId: 'custom', label: 'Custom', baseUrl: API, api: 'openai-completions', models: [{ id: 'model-1', name: 'Model 1' }] };
  const liveModel = (patch = {}) => ({ provider: 'custom', id: 'live', api: 'openai-completions', baseUrl: API, ...patch });
  /** Pi's live catalog knows the `custom` provider with these models. */
  const withProvider = (models, modelRuntime = {}) => (session) => {
    Object.assign(session.modelRuntime, {
      getProvider: () => ({ id: 'custom', name: 'Custom' }),
      getModels: () => models,
      getModel: (provider, id) => models.find((model) => model.id === id),
      ...modelRuntime,
    });
  };
  const savedModels = async (pi) => JSON.parse(await readFile(join(pi.agentDir, 'models.json'), 'utf8')).providers;

  it('saves a provider in models.json and answers without its key reference', async () => {
    const pi = await createPi();
    const daemon = await pi.start();
    expect(await daemon.request('providers.config.get', { providerId: 'custom' })).toEqual({ config: null });
    const saved = await daemon.request('providers.models.set', { ...CUSTOM, apiKeyReference: '{env:CUSTOM_KEY}' });
    expect(saved).toEqual({ config: { ...CUSTOM, models: [{ id: 'model-1', providerId: 'custom', label: 'Model 1' }] } });
    expect((await savedModels(pi)).custom).toMatchObject({ baseUrl: API, apiKey: '{env:CUSTOM_KEY}' });
  });

  it.each([
    ['a native provider', { getRegisteredProviderConfig: () => undefined }],
    ['an extension provider that only overrides the URL', { getRegisteredProviderConfig: () => ({ baseUrl: 'https://override.test' }) }],
    ['an extension provider with its own stream', { getRegisteredProviderConfig: () => ({ streamSimple: async () => {}, api: 'openai-completions' }) }],
  ])('adds a model to %s, seeding models.json from the live catalog', async (_name, modelRuntime) => {
    const pi = await createPi({ prepare: withProvider([liveModel()], modelRuntime) });
    const daemon = await pi.start();
    const add = (model) => daemon.request('providers.models.add', { providerId: 'custom', model });
    expect((await add({ id: 'model-1', name: 'Model 1', contextWindow: 32_000, reasoning: true })).config).toMatchObject({ label: 'Custom', baseUrl: API });
    // A second model joins the first one.
    await add({ id: '  model-2 ' });
    expect((await savedModels(pi)).custom).toMatchObject({
      name: 'Custom', baseUrl: API, api: 'openai-completions',
      models: [{ id: 'model-1', name: 'Model 1', contextWindow: 32_000, reasoning: true }, { id: 'model-2' }],
    });
  });

  it.each([
    ['an extension that lists its own models', [liveModel()], { getRegisteredProviderConfig: () => ({ models: [{ id: 'm' }] }) }, 'INVALID_ARGUMENT'],
    ['live models with two base URLs', [liveModel(), liveModel({ id: 'b', baseUrl: 'https://two.test' })], {}, 'INVALID_ARGUMENT'],
    ['an API models.json cannot describe', [liveModel({ api: 'bedrock-converse-stream' })], {}, 'INVALID_ARGUMENT'],
    ['a model the live catalog already has', [liveModel({ id: 'model-1' })], {}, 'INVALID_ARGUMENT'],
    ['a provider Pi does not know', [], { getProvider: () => undefined }, 'PROVIDER_NOT_FOUND'],
  ])('refuses to add a model for %s, and writes nothing', async (_name, models, modelRuntime, code) => {
    const pi = await createPi({ prepare: withProvider(models, modelRuntime) });
    const daemon = await pi.start();
    await expect(daemon.request('providers.models.add', { providerId: 'custom', model: { id: 'model-1' } })).rejects.toMatchObject({ code });
    await expect(savedModels(pi)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('reports a model another daemon added first as a bad request, not as a broken file', async () => {
    const pi = await createPi({ prepare: withProvider([liveModel()]) });
    const store = createPiModelConfigStore({ file: join(pi.agentDir, 'models.json') });
    await store.update(CUSTOM);
    // Read before the other daemon's write landed.
    const get = async () => ({ ...CUSTOM, models: [] });
    const daemon = await pi.start({ modelConfigStore: { ...store, get } });
    await expect(daemon.request('providers.models.add', { providerId: 'custom', model: { id: 'model-1' } })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  // Issue #252: Pi gives a fresh session a file path but writes the file only
  // with the first message, so a runtime recreated after a provider save must
  // not reopen it.
  it('recreates a runtime on the session it holds, or a fresh one if that was never written', async () => {
    const pi = await createPi();
    const daemon = await pi.start();
    const save = async () => {
      await daemon.request('providers.models.set', CUSTOM);
      await daemon.request('providers.list');
      return pi.runtimes.at(-1).options;
    };
    await daemon.request('providers.list');
    expect(await save()).not.toHaveProperty('sessionFile');
    expect(pi.runtimes.map((runtime) => runtime.disposed)).toEqual([1, 0]);
    // The runtime moves to a saved session in place, as navigate or fork does.
    const { path } = await pi.addSession('switched');
    await pi.runtimes.at(-1).replaceSession(pi.records.at(-1));
    expect((await save()).sessionFile).toBe(path);
    expect(pi.runtimes).toHaveLength(3);
  });

  it('announces an unsent session as deleted when a provider save recreates its runtime', async () => {
    const pi = await createPi();
    // Only a daemon that owned and released the lease may announce it.
    const daemon = await pi.start({ profileKey: 'web-p3000', serverInstanceId: 'server-a', serverPid: process.pid, daemonId: 'daemon-a' });
    const sessionId = await daemon.create({ cwd: pi.project });
    const events = await daemon.watch();
    await daemon.request('providers.models.set', CUSTOM);
    await expect(events.next('session.deleted')).resolves.toMatchObject({ payload: { sessionId, directory: pi.project } });
    await daemon.request('providers.list');
    expect(pi.runtimes.at(-1).options).not.toHaveProperty('sessionFile');
  });

  it('signs in by key and by OAuth without ever answering with a credential', async () => {
    const received = {};
    const pi = await createPi({
      prepare: (session, runtime) => {
        runtime.services = { settingsManager: { getOrCreateDeviceId: () => 'device-1' } };
        session.modelRuntime.login = async (_providerId, type, interaction, options) => {
          if (type === 'oauth') interaction.notify({ type: 'device_code', userCode: 'CODE', verificationUri: 'https://example.test/device' });
          received[type] = await interaction.prompt({ type: type === 'oauth' ? 'manual_code' : 'secret', message: 'Value' });
          received.deviceId = options?.getDeviceId?.();
        };
        session.modelRuntime.logout = async () => { session.modelRuntime.getProviderAuthStatus = () => ({ configured: false }); };
      },
    });
    const daemon = await pi.start();
    const apiLogin = await daemon.request('providers.login', { providerId: 'test', type: 'api_key', apiKey: 'private-key' });
    expect(apiLogin.login).toMatchObject({ providerId: 'test', state: 'pending' });
    expect(JSON.stringify(apiLogin)).not.toContain('private-key');
    await vi.waitFor(() => expect(received.api_key).toBe('private-key'));

    const { login } = await daemon.request('providers.login', { providerId: 'test', type: 'oauth' });
    expect(login.deviceCode).toMatchObject({ userCode: 'CODE', verificationUri: 'https://example.test/device' });
    expect(await daemon.request('providers.login.respond', { providerId: 'test', loginId: login.id, value: 'manual-code' })).toMatchObject({ login: { id: login.id, state: 'pending' } });
    // Sign in with ChatGPT requires the installation's device ID.
    await vi.waitFor(() => expect(received).toMatchObject({ oauth: 'manual-code', deviceId: 'device-1' }));
    expect(await daemon.request('providers.logout', { providerId: 'test' })).toMatchObject({ authenticated: false });
  });

  it('says why a sign-in failed without the query string of the callback', async () => {
    const pi = await createPi({
      prepare: (session) => {
        session.modelRuntime.login = async () => {
          throw new Error('Token request failed', { cause: new Error('Bad callback http://127.0.0.1:1455/auth/callback?code=secret-code&state=s') });
        };
      },
    });
    const daemon = await pi.start();
    const { login } = await daemon.request('providers.login', { providerId: 'test', type: 'oauth' });
    await expect(daemon.request('providers.login.status', { providerId: 'test', loginId: login.id })).resolves.toMatchObject({
      login: { state: 'failed', error: { code: 'PROVIDER_AUTH_REQUIRED', message: 'Token request failed: Bad callback http://127.0.0.1:1455/auth/callback' } },
    });
  });
});

describe('sandboxed folders', () => {
  it('answers what a sandbox needs from the providers, without credentials or a runtime in its folder', async () => {
    const refreshed = [];
    const pi = await createPi({
      prepare: (session) => {
        const signedIn = ['anthropic', 'openai-codex', 'local'];
        Object.assign(session.modelRuntime, {
          getModels: () => [
            { provider: 'anthropic', id: 'a', baseUrl: 'https://api.anthropic.com' },
            { provider: 'anthropic', id: 'b', baseUrl: 'https://API.anthropic.com/v1' },
            { provider: 'openai', id: 'c', baseUrl: 'https://api.openai.com/v1' },
            { provider: 'local', id: 'd', baseUrl: 'http://127.0.0.1:8080/v1' },
            { provider: 'local', id: 'e', baseUrl: 'not a url' },
            { provider: 'local', id: 'f' },
          ],
          getProviderAuthStatus: (id) => ({ configured: signedIn.includes(id) }),
          getProviders: () => [{ id: 'anthropic' }, { id: 'openai-codex' }, { id: 'openai' }],
          isUsingOAuth: (id) => id !== 'openai',
          getAuth: async (id, options) => {
            refreshed.push([id, options]);
            if (id === 'openai-codex') throw new Error('OAuth refresh failed for openai-codex: secret-token');
            return { auth: { apiKey: 'secret' } };
          },
        });
      },
    });
    // The daemon's own folder is a sandboxed project.
    const daemon = await pi.start();
    const exclude = [pi.project];
    // Loopback hosts are reached by port, which the user allows per project.
    expect(await daemon.request('providers.hosts', { exclude })).toEqual({ hosts: ['api.anthropic.com'] });
    expect(await daemon.request('providers.oauth.refresh', { minValidityMs: 1_800_000, exclude })).toEqual({ checked: 2, failed: ['openai-codex'] });
    expect(refreshed).toEqual([['anthropic', { minOAuthValidityMs: 1_800_000 }], ['openai-codex', { minOAuthValidityMs: 1_800_000 }]]);
    expect(pi.runtimes.map((runtime) => runtime.cwd)).toEqual([pi.agentDir]);
  });

  it('never starts a runtime in a folder a sandbox daemon owns', async () => {
    const pi = await createPi();
    const other = await pi.folder('other');
    let sandboxed = false;
    const daemon = await pi.start({ isSandboxedDirectory: (directory) => sandboxed && directory.startsWith(pi.project) });
    // The user selected the project, then turned its sandbox on.
    await daemon.request('projects.select', { directory: pi.project });
    sandboxed = true;
    await daemon.request('providers.list');
    await daemon.request('extensions.list', { directory: pi.project });
    await daemon.request('providers.refresh', { directory: pi.project });
    // The composer asks for the open folder's models, whichever it is.
    await daemon.request('providers.list', { directory: pi.project });
    await expect(daemon.create({ cwd: pi.project })).rejects.toThrow();
    const started = () => pi.runtimes.map((runtime) => runtime.cwd);
    expect(started()).toEqual([pi.agentDir]);
    await daemon.create({ cwd: other });
    sandboxed = false;
    await daemon.create({ cwd: pi.project });
    expect(started()).toEqual([pi.agentDir, other, pi.project]);
  });

  it('asks again about a folder whose trust was reset when its sandbox was turned off', async () => {
    const pi = await createPi();
    const [asked, other] = [await pi.folder('was-sandboxed'), await pi.folder('other')];
    // Project config needs trust; a sandboxed agent could have written it.
    for (const name of ['was-sandboxed', 'other']) await writeFile(join(await pi.folder(`${name}/.pi`), 'settings.json'), '{}');
    const daemon = await pi.start({ isTrustAskDirectory: (directory) => directory === asked });
    const untrusted = { project: { trusted: false, requiresTrust: true } };
    expect(await daemon.request('settings.set', { scope: 'project', directory: asked, trust: null })).toMatchObject(untrusted);
    expect(await daemon.request('settings.get', { directory: asked })).toMatchObject(untrusted);
    // Other known projects keep PiChamber's automatic trust.
    expect(await daemon.request('settings.set', { scope: 'project', directory: other, trust: null })).toMatchObject({ project: { trusted: true } });
  });
});

describe('settings and resources', () => {
  it('saves Pi\'s defaults per scope, and the trust decision', async () => {
    const pi = await createPi();
    const daemon = await pi.start();
    expect(await daemon.request('settings.get')).toMatchObject({ global: {}, project: { trusted: false } });
    const save = (scope, provider, thinking) => daemon.request('settings.set', { scope, defaultModel: { providerId: provider, modelId: 'model' }, defaultThinking: thinking });
    const saved = (provider, thinking) => ({ defaultProvider: provider, defaultModel: 'model', defaultThinking: thinking });
    await save('global', 'test', 'medium');
    await daemon.request('settings.set', { scope: 'project', trust: true });
    await save('project', 'project-provider', 'high');
    expect(await daemon.request('settings.get')).toMatchObject({ global: saved('test', 'medium'), project: { trusted: true, ...saved('project-provider', 'high') } });
  });

  it.each([
    ['project trust', 'settings.set', { scope: 'project', trust: true }, { project: { trusted: true } }, false],
    ['a provider', 'providers.models.set', { providerId: 'custom', label: 'Custom', baseUrl: 'https://api.example.test/v1', models: [{ id: 'model-1' }] }, { config: { providerId: 'custom' } }, true],
    ['one model', 'providers.models.add', { providerId: 'custom', model: { id: 'model-2' } }, { config: { providerId: 'custom' } }, true],
  ])('saves %s during a turn, and applies it once the turn ends', async (_name, command, payload, saved, changesProviders) => {
    const pi = await createPi({
      prepare: (session) => {
        session.modelRuntime.getProvider = () => ({ name: 'Custom' });
        session.modelRuntime.getModel = () => undefined;
        session.modelRuntime.getModels = () => [{ provider: 'custom', id: 'live', api: 'openai-completions', baseUrl: 'https://api.example.test/v1' }];
      },
    });
    const daemon = await pi.start();
    await daemon.create({ cwd: pi.project });
    const events = await daemon.watch();
    pi.session.isStreaming = true;
    expect(await daemon.request(command, payload)).toMatchObject({ ...saved, deferred: true });
    expect(pi.runtimes.map((runtime) => runtime.disposed)).toEqual([0]);
    pi.session.isStreaming = false;
    pi.session.emit('agent_settled');
    await vi.waitFor(() => expect(pi.runtimes.map((runtime) => runtime.disposed)).toEqual([1, 0]));
    if (changesProviders) await events.next('extension.catalog', (change) => change.providers === true);
  });

  it('keeps a saved setting when the runtime cannot be recreated, and tries again later', async () => {
    const pi = await createPi();
    let broken = false;
    const createRuntime = async (...args) => {
      if (broken) throw new Error('runtime recreation failed');
      return pi.createRuntime(...args);
    };
    const daemon = await pi.start({ createRuntime });
    await daemon.create({ cwd: pi.project });
    broken = true;
    expect(await daemon.request('settings.set', { scope: 'project', trust: true })).toMatchObject({ project: { trusted: true }, deferred: true });
    broken = false;
    await daemon.request('providers.list');
    expect(pi.runtimes).toHaveLength(2);
  });

  it('edits resources by opaque id, and marks a tool that reads a skill, without server paths', async () => {
    const pi = await createPi({
      prepare: (session, runtime) => {
        const filePath = join(pi.agentDir, 'skills', 'directory-name', 'SKILL.md');
        runtime.services = {
          resourceLoader: {
            getSkills: () => ({ skills: [{ name: 'review', description: 'Review changes', filePath, sourceInfo: { scope: 'user', origin: 'top-level' } }] }),
            getPrompts: () => ({ prompts: [] }),
            getAgentsFiles: () => ({ agentsFiles: [] }),
          },
        };
      },
    });
    const daemon = await pi.start();
    const sessionId = await daemon.create({ cwd: pi.project });
    const listed = await daemon.request('resources.list');
    expect(listed.skills).toMatchObject([{ name: 'review', location: 'global' }]);
    expect(JSON.stringify(listed)).not.toContain(pi.agentDir);
    const agents = listed.agents.find((resource) => resource.location === 'global');
    expect(agents).toMatchObject({ kind: 'agents', name: 'AGENTS.md', editable: true });

    const events = await daemon.watch();
    const path = join(pi.agentDir, 'skills', 'directory-name', 'SKILL.md');
    const read = { toolCallId: 'skill-read', toolName: 'read', args: { path } };
    const skill = { pichamber: { skill: { name: 'review' } } };
    pi.session.emit('tool_execution_start', read);
    pi.session.emit('tool_execution_end', { ...read, result: { content: [text('skill content')], details: { truncation: { truncated: false } } }, isError: false });
    expect((await events.next('session.tool.start')).payload.metadata).toMatchObject(skill);
    expect((await events.next('session.tool.end')).payload.metadata).toMatchObject({ ...skill, truncation: { truncated: false } });
    pi.session.entries = [assistantEntry('assistant', [toolCall('skill-read', 'read', { path })]), toolResultEntry('result', 'skill-read', 'skill content')];
    expect(toolParts(await daemon.request('sessions.open', { sessionId, directory: pi.project }))[0].metadata).toMatchObject(skill);

    await daemon.request('resources.update', { resourceId: agents.id, content: '# Global instructions\n' });
    expect(await readFile(join(pi.agentDir, 'AGENTS.md'), 'utf8')).toBe('# Global instructions\n');
  });
});

describe('ownership', () => {
  const DEAD_PID = 987_654_321;
  const owned = (patch = {}) => ({ profileKey: 'web-p3000', serverInstanceId: 'server-a', serverPid: DEAD_PID, daemonId: 'daemon-a', ...patch });
  const claim = { serverInstanceId: 'server-b', serverPid: process.pid };

  it('moves to a new server once the old one is gone, and only the owner can shut the daemon down', async () => {
    const pi = await createPi();
    const onShutdown = vi.fn();
    const daemon = await pi.start(owned({ onShutdown }));
    expect(await daemon.request('runtime.health')).toMatchObject({ profileKey: 'web-p3000', daemonId: 'daemon-a', serverInstanceId: 'server-a' });
    expect(await daemon.request('runtime.claim', claim)).toMatchObject({ claimed: true, ...claim });
    const shutdown = (serverInstanceId) => daemon.request('runtime.shutdown', { serverInstanceId, daemonId: 'daemon-a' });
    await expect(shutdown('server-a')).rejects.toMatchObject({ code: 'OWNERSHIP_MISMATCH' });
    expect(onShutdown).not.toHaveBeenCalled();
    expect(await shutdown('server-b')).toMatchObject({ shutdown: true });
    await vi.waitFor(() => expect(onShutdown).toHaveBeenCalledTimes(1));
  });

  it.each([
    ['the owner is still alive', { serverPid: process.pid }, 'OWNERSHIP_CONFLICT'],
    ['the claim cannot be saved', { onOwnershipClaim: async () => { throw Object.assign(new Error('State write failed'), { code: 'STATE_WRITE_FAILED' }); } }, 'STATE_WRITE_FAILED'],
  ])('stays with the owner when %s', async (_name, options, code) => {
    const pi = await createPi();
    const daemon = await pi.start(owned(options));
    await expect(daemon.request('runtime.claim', { serverInstanceId: 'server-b', serverPid: process.pid + 1 })).rejects.toMatchObject({ code });
    expect(await daemon.request('runtime.health')).toMatchObject({ serverInstanceId: 'server-a', serverPid: options.serverPid ?? DEAD_PID });
  });

  it.each([
    ['another profile', () => ({ profileKey: 'web-dev-p3902' })],
    // A sandbox daemon runs on a shadow folder but leases on the real one.
    ['a sandbox daemon', async (pi) => ({ profileKey: 'web-p3000-sbx-abc-def', agentDir: await pi.folder('shadow'), leaseAgentDir: pi.agentDir })],
  ])('refuses a session that %s has open, until it is released', async (_name, optionsFor) => {
    const pi = await createPi();
    await pi.addSession('one');
    await pi.addSession('two');
    const main = await pi.start(owned());
    const other = await pi.start({ name: 'other', ...owned({ daemonId: 'daemon-b' }), ...await optionsFor(pi) });
    await main.request('sessions.open', { sessionId: 'one' });
    await expect(other.request('sessions.open', { sessionId: 'two' })).resolves.toMatchObject({ session: { id: 'two' } });
    await expect(other.request('sessions.open', { sessionId: 'one' })).rejects.toMatchObject({ code: 'SESSION_IN_USE' });
    await main.stop();
    await expect(other.request('sessions.open', { sessionId: 'one' })).resolves.toMatchObject({ session: { id: 'one' } });
  });
});
