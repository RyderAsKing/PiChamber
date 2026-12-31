import { mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it, vi } from 'vitest';

import { cleanUpRealPi, createRealPi, FAST_MODEL, SMART_MODEL } from './real-pi-test-kit.js';

// A new-session screen starts a draft session on the real Pi, so extensions
// can show their composer controls before anything is sent. It stays out of
// lists, its events are marked `draft`, sending turns it into the session,
// and closing the screen discards it.
vi.setConfig({ testTimeout: 60_000 });
afterEach(cleanUpRealPi);

const IDLE = 300;
const SMART = { value: 'smart', model: SMART_MODEL, thinking: 'high' };
const VISUALS_ENTRY = fileURLToPath(new URL('../../../../plugins/visuals/extension.js', import.meta.url));

// A mode control that switches model and thinking, and one whose commands ask
// something or start a turn.
const controls = (pi) => {
  let mode = 'fast';
  const cycle = (id, value, names) => ({
    id, value, kind: 'cycle', label: id, options: names.map((name) => ({ value: name, label: name, command: name })),
  });
  const declare = async (ctx) => {
    await globalThis.pichamber.control(ctx, cycle('mode', mode, ['fast', 'smart']));
    await globalThis.pichamber.control(ctx, cycle('extra', 'none', ['none', 'ask', 'chat']));
  };
  const command = (name, handler) => pi.registerCommand(name, { description: name, handler });
  for (const name of ['fast', 'smart']) {
    command(name, async (_args, ctx) => {
      mode = name;
      await pi.setModel(ctx.modelRegistry.find('scripted', name));
      pi.setThinkingLevel(name === 'smart' ? 'high' : 'low');
      await declare(ctx);
    });
  }
  command('none', async () => {});
  command('ask', (_args, ctx) => ctx.ui.confirm('Draft question', 'Answer me?'));
  command('chat', async () => pi.sendUserMessage('hello from a control'));
  pi.on('session_start', (_event, ctx) => declare(ctx));
};

/** A daemon with one open draft. */
const startDraft = async ({ script, ...options } = {}) => {
  const pi = await createRealPi({ extensions: { controls }, script });
  // With a lease owner, as the server starts it: a draft that expired is only
  // reported deleted once its lease is released.
  const daemon = await pi.start({ profileKey: 'drafts', serverInstanceId: 'server', daemonId: 'daemon', ...options });
  const { request, device } = daemon;
  const cwd = pi.project;
  const draft = await request('sessions.create', { cwd, draft: true });
  const id = draft.session.id;
  return {
    ...daemon,
    pi,
    cwd,
    draft,
    id,
    click: (control, value) => request('extensions.control', { sessionId: id, id: control, value }),
    listed: async () => (await request('sessions.list', { directory: cwd })).sessions.map(({ session }) => session.id),
    discard: (sessionId = id) => request('sessions.discardDraft', { sessionId }),
    send: (fields = {}) => request('sessions.create', { cwd, draftSessionId: id, ...fields }),
    /** The draft's events of one kind so far, or all of them. */
    events: async (event) => {
      await device.caughtUp();
      return device.frames.filter((frame) => frame.payload?.sessionId === id && (event === undefined || frame.event === event));
    },
    gone: () => device.next('session.deleted', (payload) => payload.sessionId === id),
  };
};

it('stays hidden and marked, and becomes the session with what its controls did when it is sent', async () => {
  const { cwd, draft, id, click, listed, events, send, device, create } = await startDraft();
  expect(draft.extensionControls.map((control) => [control.id, control.value])).toEqual([['mode', 'fast'], ['extra', 'none']]);
  await expect(click('mode', 'smart')).resolves.toEqual({ ran: true });
  expect((await events('session.model')).at(-1).payload.model).toEqual(SMART.model);
  expect((await events('session.thinking')).at(-1).payload.thinking).toBe(SMART.thinking);
  expect((await events()).every((frame) => frame.draft === true)).toBe(true);
  expect(await listed()).toEqual([]);

  device.forget();
  const sent = await send({ title: 'Sent', model: SMART.model, thinking: SMART.thinking });
  expect(sent.session).toMatchObject({ id, model: SMART.model, thinking: SMART.thinking });
  expect(sent.extensionControls[0]).toMatchObject({ id: 'mode', value: 'smart' });
  // The title is part of the answer: a client must not take it for older.
  const titled = await device.next('session.updated', (payload) => payload.title === 'Sent');
  expect(sent.lastSequence).toBeGreaterThanOrEqual(titled.sequence);
  await click('mode', 'fast');
  expect((await events()).filter((frame) => frame.draft)).toEqual([]);
  expect(await listed()).toEqual([id]);

  // Sending a draft that is gone starts an ordinary session.
  const fallback = await create({ cwd, draftSessionId: 'gone' });
  expect(fallback).not.toBe('gone');
  expect((await listed()).sort()).toEqual([id, fallback].sort());
});

it('adopts a draft across equivalent path spellings and discards one from another folder', async () => {
  const { cwd, id, click, send, device, request } = await startDraft();
  await expect(click('mode', 'smart')).resolves.toEqual({ ran: true });
  // Browser clients normalize Windows paths to forward slashes while Pi resolves native separators.
  const equivalentCwd = process.platform === 'win32'
    ? `${cwd.replace(/\\/g, '/').replace(/^[A-Z]:/, (drive) => drive.toLowerCase())}/`
    : `${cwd}/./`;
  const adopted = await send({ cwd: equivalentCwd, title: 'Sent' });
  expect(adopted.session.id).toBe(id);
  expect(adopted.extensionControls[0]).toMatchObject({ id: 'mode', value: 'smart' });

  const otherDraft = await request('sessions.create', { cwd, draft: true });
  const otherDir = join(cwd, 'other');
  await mkdir(otherDir);
  const moved = await request('sessions.create', { cwd: otherDir, draftSessionId: otherDraft.session.id });
  expect(moved.session.id).not.toBe(otherDraft.session.id);
  expect((await device.next('session.deleted', (payload) => payload.sessionId === otherDraft.session.id)).draft).toBe(true);
});

it('is discarded without a trace, and nothing but a draft can be', async () => {
  const { pi, cwd, discard, gone, listed, create } = await startDraft();
  await expect(discard()).resolves.toEqual({ discarded: true });
  expect((await gone()).draft).toBe(true);
  await expect(discard()).resolves.toEqual({ discarded: false });
  const ordinary = await create({ cwd });
  await expect(discard(ordinary)).resolves.toEqual({ discarded: false });
  expect(await listed()).toEqual([ordinary]);
  expect((await readdir(pi.agentDir, { recursive: true })).filter((name) => name.endsWith('.jsonl'))).toEqual([]);
});

it.each([
  { title: 'Named' },
  { parentId: 'some-parent' },
  { draft: 'yes' },
])('cannot be created with $title$parentId$draft', async (fields) => {
  const { request, cwd } = await startDraft();
  await expect(request('sessions.create', { cwd, draft: true, ...fields })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
});

it('answers each thinking change once, also one that changes nothing', async () => {
  const { request, id, events, device } = await startDraft();
  for (let round = 0; round < 2; round += 1) {
    device.forget();
    await request('sessions.setThinking', { sessionId: id, thinking: 'high' });
    expect((await events('session.thinking')).map((frame) => [frame.payload.thinking, frame.draft])).toEqual([['high', true]]);
  }
});

it('is reported deleted when a changed plugin set restarts Pi', async () => {
  const { request, gone, discard } = await startDraft();
  const visuals = { id: 'visuals', entry: VISUALS_ENTRY, state: { global: {}, projects: {}, sessions: {} } };
  await expect(request('plugins.configure', { plugins: [visuals] })).resolves.toMatchObject({ enabledChanged: true });
  expect((await gone()).draft).toBe(true);
  await expect(discard()).resolves.toEqual({ discarded: false });
});

it('is never the session an Open request is shown in', async () => {
  const { request, create, cwd, id, click } = await startDraft();
  const url = 'http://127.0.0.1:4777/';
  expect((await request('openUrl.publish', { url, sessionId: id })).sessionId).not.toBe(id);
  const ordinary = await create({ cwd });
  await click('mode', 'smart');
  await expect(request('openUrl.publish', { url })).resolves.toMatchObject({ published: true, sessionId: ordinary });
});

it.each([
  { how: 'by closing it', idleTimeoutMs: undefined },
  { how: 'by its idle time', idleTimeoutMs: IDLE },
])('ends $how while a control waits on a dialog', async ({ idleTimeoutMs }) => {
  const { click, device, discard, gone } = await startDraft({ idleTimeoutMs });
  const waiting = click('extra', 'ask').catch((error) => error);
  expect((await device.next('extension.dialog')).draft).toBe(true);
  if (idleTimeoutMs === undefined) await expect(discard()).resolves.toEqual({ discarded: true });
  expect((await gone()).draft).toBe(true);
  await waiting; // The dialog was cancelled, so the click is answered.
});

it('ends by its idle time though an extension reports work, which would hold a session', async () => {
  const { id, gone } = await startDraft({ idleTimeoutMs: IDLE });
  const registry = globalThis[Symbol.for('@agegr/pi-web/session-liveness/v1')];
  const release = registry.register({ name: 'work', sessionId: id, isActive: () => true });
  try {
    expect((await gone()).draft).toBe(true);
  } finally {
    release();
  }
});

it('ends by its idle time after it could not be sent', async () => {
  const { send, listed, gone } = await startDraft({ idleTimeoutMs: IDLE });
  await expect(send({ model: { ...FAST_MODEL, modelId: 'no-such-model' } })).rejects.toThrow();
  expect(await listed()).toEqual([]);
  expect((await gone()).draft).toBe(true);
});

it('becomes an ordinary session when a control starts a turn in it', async () => {
  const { request, cwd, id, click, device, events, listed, discard, send } = await startDraft({ script: ['Hello back.'] });
  device.forget();
  await expect(click('extra', 'chat')).resolves.toEqual({ ran: true });
  const settled = await device.next('session.lifecycle', (payload) => payload.sessionId === id && payload.state === 'idle');
  expect(settled.draft).toBeUndefined();
  expect((await device.next('assistant.message.end', (payload) => payload.text === 'Hello back.')).draft).toBeUndefined();

  // The screen that holds the draft hears the turn start marked, then every
  // client hears it unmarked, followed by the message they title the row from.
  const starts = (await events('session.lifecycle')).filter(({ payload }) => payload.state === 'busy' && payload.command === undefined);
  expect(starts.map((frame) => frame.draft === true)).toEqual([true, false]);
  const [message] = (await events('assistant.message.start')).filter(({ payload }) => payload.role === 'user');
  expect(message).toMatchObject({ payload: { text: 'hello from a control' } });
  expect(message.draft).toBeUndefined();
  expect(message.sequence).toBeGreaterThan(starts[1].sequence);

  expect(await listed()).toEqual([id]);
  const [{ session }] = (await request('sessions.list', { directory: cwd })).sessions;
  expect(session.title).toBe('hello from a control');
  await expect(discard()).resolves.toEqual({ discarded: false });
  expect((await send()).session.id).not.toBe(id);
});
