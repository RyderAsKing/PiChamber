import { afterEach, describe, expect, it } from 'vitest';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { cleanUpPi, createPi, credential, deferred } from './pi-test-kit.js';
import { createSessionDaemon } from './session-daemon.js';

afterEach(cleanUpPi);

/** One open, watched session that knows the extension command `/panel`. */
const start = async () => {
  const pi = await createPi({
    prepare: (session) => {
      session.extensionRunner = { getRegisteredCommands: () => [{ invocationName: 'panel' }] };
    },
  });
  await pi.addSession('session-1');
  const daemon = await pi.start();
  await daemon.request('sessions.open', { sessionId: 'session-1' });
  const { streamEpoch } = await daemon.request('runtime.health');
  const events = await daemon.watch();
  return {
    pi,
    events,
    session: pi.session,
    send: (command, payload) => daemon.request(`sessions.${command}`, { sessionId: 'session-1', ...(payload?.operationId && { streamEpoch }), ...payload }),
    lifecycle: (state) => events.next('session.lifecycle', (payload) => payload.state === state),
    image: async (name) => {
      const path = join(pi.root, name);
      await writeFile(path, name);
      return [{ name, mime: 'image/png', path, size: name.length }];
    },
    /** Pi starts on a user message; answers with the files clients are shown. */
    startUserMessage: async (text, timestamp) => {
      pi.session.emit('message_start', { message: { role: 'user', content: text, timestamp } });
      const { payload } = await events.next('assistant.message.start', (message) => message.role === 'user' && message.text === text);
      return payload.files?.map((file) => file.filename);
    },
  };
};

describe('accepting a prompt', () => {
  it('passes a refusal on, and the same operation can then be sent again', async () => {
    const { session, send } = await start();
    const refusals = ['Cannot submit a prompt while compaction is in progress.'];
    session.preflight = () => {
      if (refusals.length) throw new Error(refusals.pop());
      return 'started';
    };
    const prompt = { text: 'hello', operationId: 'op-refused' };
    await expect(send('prompt', prompt)).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    const retry = await send('prompt', prompt);
    expect(retry).toMatchObject({ accepted: true });
    expect(retry.deduplicated).toBeUndefined();
    expect(session.sent).toHaveLength(2);
  });

  it('accepts a prompt that Pi finished without saying whether it took it', async () => {
    const { session, send } = await start();
    session.prompt = async () => {};
    expect(await send('prompt', { text: 'hello' })).toMatchObject({ accepted: true });
  });

  it('answers simultaneous duplicates together once Pi accepts, without waiting for the turn', async () => {
    const { session, send, events } = await start();
    const [accepted, turn] = [deferred(), deferred()];
    session.preflight = () => accepted.promise;
    session.turn = () => turn.promise;
    const prompt = { text: 'shared', operationId: 'op-shared' };
    let answered = 0;
    const sends = [send('prompt', prompt), send('prompt', prompt)].map((result) => result.finally(() => { answered += 1; }));
    await expect.poll(() => session.sent.length).toBe(1);
    await events.caughtUp();
    expect(answered).toBe(0);
    accepted.resolve('started');
    const results = await Promise.all(sends);
    for (const result of results) expect(result).toMatchObject({ accepted: true, messageId: 'fake-entry' });
    expect(results.filter((result) => result.deduplicated)).toHaveLength(1);
    expect(session.sent).toHaveLength(1);
    turn.resolve();
  });

  it('sends slash text as typed by the user and other text as is, under the client\'s message id', async () => {
    const { session, send } = await start();
    for (const text of ['plain hello', '/help arg']) {
      expect(await send('prompt', { text, messageId: `msg-${text}` })).toEqual({ accepted: true, messageId: `msg-${text}` });
    }
    const [plain, slash] = session.sent;
    expect(plain).toMatchObject({ text: 'plain hello', options: { expandPromptTemplates: false, source: 'extension' } });
    expect(slash).toMatchObject({ text: '/help arg', options: { source: 'rpc' } });
    expect(slash.options.expandPromptTemplates).not.toBe(false);
  });

  it.each([['followUp'], ['steer']])('queues a %s sent just before another client\'s turn started', async (delivery) => {
    const { session, send } = await start();
    const model = deferred();
    let preparing = false;
    session.setModel = async () => {
      preparing = true;
      await model.promise;
    };
    session.preflight = (_text, { streamingBehavior }) => {
      if (session.isStreaming && !streamingBehavior) throw new Error('Agent is already processing.');
      return 'queued';
    };
    const sending = send(delivery, { text: 'racing', model: { providerId: 'test', modelId: 'model' } });
    await expect.poll(() => preparing).toBe(true);
    session.isStreaming = true;
    model.resolve();
    expect(await sending).toMatchObject({ accepted: true });
    expect(session.sent).toMatchObject([{ options: { streamingBehavior: delivery } }]);
  });

  it('refuses a daemon whose operations would expire at once', () => {
    for (const sendOperationTtlMs of [0, -5]) {
      expect(() => createSessionDaemon({ endpoint: '/tmp/x.sock', credential, cwd: '/tmp', sendOperationTtlMs }))
        .toThrow(expect.objectContaining({ code: 'INVALID_SEND_OPERATION_TTL' }));
    }
  });
});

describe('a running extension command', () => {
  // Pi runs the handler (which may wait on a custom() surface) and only then
  // reports `handled`.
  const startPanel = async () => {
    const context = await start();
    const finished = deferred();
    const panel = {
      ...context,
      handler: () => {},
      run: () => context.send('prompt', { text: '/panel', messageId: 'msg-panel' }),
      finish: () => finished.resolve(),
    };
    context.session.preflight = async (text) => {
      if (text !== '/panel') return context.session.isStreaming ? 'queued' : 'started';
      panel.handler();
      await finished.promise;
      return 'handled';
    };
    return panel;
  };

  it('is accepted at once, and holds other input until it returns, as Pi does', async () => {
    const { session, send, lifecycle, run, finish } = await startPanel();
    session.compact = async () => {};
    expect(await run()).toEqual({ accepted: true, messageId: 'msg-panel' });
    expect((await lifecycle('busy')).payload).toMatchObject({ command: '/panel' });
    for (const [command, payload] of [['prompt', { text: 'hello' }], ['steer', { text: 'hello' }], ['bash', { command: 'echo hi' }], ['compact', {}]]) {
      await expect(send(command, payload), command).rejects.toMatchObject({ code: 'SESSION_BUSY' });
    }
    expect(session.sent.map(({ text }) => text)).toEqual(['/panel']);
    finish();
    await lifecycle('idle');
    expect(await send('compact')).toMatchObject({ accepted: true });
    expect(await send('prompt', { text: 'hello' })).toMatchObject({ accepted: true });
  });

  it('that starts a turn lets input into the turn, then holds the session again until it returns', async () => {
    const panel = await startPanel();
    const { session, send, events, lifecycle } = panel;
    // pi.sendUserMessage(): the command goes on after the turn it started.
    panel.handler = () => {
      session.isStreaming = true;
      session.emit('agent_start');
    };
    await panel.run();
    expect(await send('steer', { text: 'steer' })).toMatchObject({ accepted: true });
    await events.caughtUp();
    events.forget();
    session.isStreaming = false;
    session.emit('agent_settled');
    expect((await lifecycle('busy')).payload).toMatchObject({ command: '/panel' });
    await events.caughtUp();
    expect(events.all('session.lifecycle').at(-1).payload.state).toBe('busy');
    panel.finish();
    await lifecycle('idle');
    expect(await send('prompt', { text: 'after' })).toMatchObject({ accepted: true });
  });

  it('is recognised as Pi does: case-sensitive, from the first character', async () => {
    const { session, send, events } = await start();
    const turn = deferred();
    session.turn = () => turn.promise;
    for (const text of ['/Panel', ' /panel', '/panelx']) expect(await send('prompt', { text })).toMatchObject({ accepted: true });
    await events.caughtUp();
    expect(events.all('session.lifecycle').filter(({ payload }) => payload.command)).toEqual([]);
    turn.resolve();
  });
});

describe('files sent with a queued message', () => {
  // The queued message starts long after its send was answered. Which one is
  // next is known only from Pi's `queue_update`, never from its text.
  it('stay with it, also when a steer overtakes a follow-up', async () => {
    const { session, send, image, startUserMessage } = await start();
    session.isStreaming = true;
    session.preflight = () => 'queued';
    const queue = (steering, followUp) => session.emit('queue_update', { steering, followUp });
    expect(await send('followUp', { text: 'follow text', messageId: 'msg-follow', attachments: await image('follow.png') }))
      .toEqual({ accepted: true, messageId: 'msg-follow' });
    await send('steer', { text: 'steer text', attachments: await image('steer.png') });
    expect(session.sent[0].options).toMatchObject({
      streamingBehavior: 'followUp',
      images: [{ type: 'image', mimeType: 'image/png', data: Buffer.from('follow.png').toString('base64') }],
    });
    queue([], ['follow text']);
    queue(['steer text'], ['follow text']);
    queue([], ['follow text']);
    expect(await startUserMessage('steer text', 3_000)).toEqual(['steer.png']);
    queue([], []);
    expect(await startUserMessage('follow text', 3_001)).toEqual(['follow.png']);
  });

  it('stay with it when Pi reports no queue', async () => {
    const { session, send, image, startUserMessage } = await start();
    session.isStreaming = true;
    session.preflight = () => 'queued';
    await send('followUp', { text: 'queued', attachments: await image('queued.png') });
    expect(await startUserMessage('queued', 2_000)).toEqual(['queued.png']);
  });

  it('do not pass from a command, which starts no message, to the next prompt', async () => {
    const { session, send, image, lifecycle, startUserMessage } = await start();
    const turn = deferred();
    session.preflight = (text) => (text.startsWith('/panel') ? 'handled' : 'started');
    session.turn = (text) => (text.startsWith('/panel') ? undefined : turn.promise);
    await send('followUp', { text: '/panel arg', attachments: await image('command.png') });
    await lifecycle('idle');
    await send('prompt', { text: 'next', attachments: await image('next.png') });
    expect(await startUserMessage('next', 4_000)).toEqual(['next.png']);
    turn.resolve();
  });
});
