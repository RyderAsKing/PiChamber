import { afterEach, describe, expect, it, vi } from 'vitest';

import { cleanUpPi, createPi, deferred } from './pi-test-kit.js';
import { createSendOperationRegistry, isValidSendOperationId } from './send-operation-registry.js';

// A device labels each send with an id. However often that send arrives, Pi
// gets it at most once, and a repeat hears what became of the first.

describe('sending the same message twice', () => {
  afterEach(cleanUpPi);

  const startSession = async (options = {}) => {
    const pi = await createPi();
    await pi.addSession('chat');
    let daemon = await pi.start(options);
    let { streamEpoch } = await daemon.request('runtime.health');
    return {
      pi,
      sent: () => pi.runtimes.flatMap((runtime) => runtime.session.sent.map((message) => message.text)),
      send: (command, operationId, text, fields = {}) => daemon.request(command, { sessionId: 'chat', streamEpoch, operationId, text, ...fields }),
      open: () => daemon.request('sessions.open', { sessionId: 'chat' }),
      receipt: (operationId) => daemon.request('sessions.sendReceipt', { kind: 'prompt', sessionId: 'chat', operationId, streamEpoch }),
      /** The device still names the daemon it knew. */
      restart: async () => {
        await daemon.stop();
        daemon = await pi.start({ name: 'restarted' });
        const before = streamEpoch;
        ({ streamEpoch } = await daemon.request('runtime.health'));
        return before;
      },
    };
  };

  it.each(['sessions.prompt', 'sessions.steer', 'sessions.followUp'])('reaches Pi once and gets the first answer: %s', async (command) => {
    const { send, sent } = await startSession();
    const first = await send(command, 'op', 'hello');
    expect(first).toEqual({ accepted: true, messageId: expect.any(String) });
    await expect(send(command, 'op', 'hello')).resolves.toEqual({ ...first, deduplicated: true });
    expect(sent()).toEqual(['hello']);
  });

  it('is refused when the message, its model, or the daemon is another one', async () => {
    const { send, sent, restart } = await startSession();
    await send('sessions.prompt', 'op', 'hello');
    const mismatch = { code: 'OPERATION_PAYLOAD_MISMATCH' };
    await expect(send('sessions.prompt', 'op', 'other')).rejects.toMatchObject(mismatch);
    await expect(send('sessions.prompt', 'op', 'hello', { model: { providerId: 'test', modelId: 'other' } })).rejects.toMatchObject(mismatch);
    const withModel = (model) => send('sessions.prompt', 'another-op', 'hello', { model });
    await withModel({ providerId: 'test', modelId: 'model' });
    // The same fields in another order are the same message.
    await expect(withModel({ modelId: 'model', providerId: 'test' })).resolves.toMatchObject({ deduplicated: true });

    const streamEpoch = await restart();
    await expect(send('sessions.prompt', 'op', 'hello', { streamEpoch })).rejects.toMatchObject({ code: 'STALE_STREAM_EPOCH' });
    expect(sent()).toEqual(['hello', 'hello']);
  });

  it('waits with the first while Pi decides, and is accepted or refused with it', async () => {
    const { pi, send, sent, receipt, open } = await startSession();
    await open();
    const decisions = [deferred(), deferred()];
    const waiting = [...decisions];
    pi.session.preflight = () => waiting.shift()?.promise ?? 'started';

    const refused = [send('sessions.prompt', 'op', 'hello'), send('sessions.prompt', 'op', 'hello')];
    const outcomes = Promise.allSettled(refused);
    await vi.waitFor(() => expect(sent()).toEqual(['hello']));
    await expect(receipt('op')).resolves.toMatchObject({ status: 'pending' });
    decisions[0].reject(Object.assign(new Error('No such model'), { code: 'INVALID_MODEL' }));
    expect((await outcomes).map((outcome) => outcome.reason?.code)).toEqual(['INVALID_MODEL', 'INVALID_MODEL']);

    // Nothing ran, so the same id may be sent again.
    await expect(receipt('op')).resolves.toMatchObject({ status: 'unknown' });
    const accepted = Promise.all([send('sessions.prompt', 'op', 'hello'), send('sessions.prompt', 'op', 'hello')]);
    await vi.waitFor(() => expect(sent()).toHaveLength(2));
    decisions[1].resolve('started');
    expect((await accepted).map((answer) => answer.deduplicated).sort()).toEqual([true, undefined]);
    expect(sent()).toHaveLength(2);
  });

  it('is refused once the answer is no longer kept, so it never runs again', async () => {
    const { send, sent, receipt } = await startSession({ sendOperationTtlMs: 30 });
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      await send('sessions.prompt', 'op', 'hello');
      await expect(receipt('op')).resolves.toMatchObject({ status: 'accepted', receipt: { accepted: true } });
      clock.mockReturnValue(now + 31);
      const expired = await receipt('op');
      expect([expired.status, expired.receipt]).toEqual(['expired', undefined]);
      await expect(send('sessions.prompt', 'op', 'hello')).rejects.toMatchObject({ code: 'OPERATION_EXPIRED' });
      await send('sessions.prompt', 'new-op', 'hello');
      expect(sent()).toEqual(['hello', 'hello']);
    } finally {
      clock.mockRestore();
    }
  });
});

describe('what the daemon remembers of past sends', () => {
  const remember = (options = {}) => {
    const registry = createSendOperationRegistry({ streamEpoch: 'epoch', ...options });
    const identity = (operationId, fields = {}) => ({ kind: 'prompt', sessionId: 'chat', streamEpoch: 'epoch', operationId, ...fields });
    const claim = (operationId, fields) => registry.claim({ fingerprint: 'hello', ...identity(operationId, fields) });
    return {
      claim,
      accept: (operationId) => claim(operationId).entry.settle({ accepted: true, receipt: { messageId: operationId } }),
      status: (operationId, fields) => registry.query(identity(operationId, fields)).status,
    };
  };

  it('tells sends apart by session and by kind, and answers nothing for another daemon', () => {
    const { claim, accept, status } = remember();
    accept('op');
    expect(claim('op', { kind: 'steer' }).outcome).toBe('new');
    expect(claim('op', { sessionId: 'other' }).outcome).toBe('new');
    expect(claim('op', { streamEpoch: 'old' }).outcome).toBe('stale');
    expect(['kind', 'sessionId', 'streamEpoch'].map((field) => status('op', { [field]: undefined }))).toEqual(['unknown', 'unknown', 'unknown']);
  });

  it('forgets the oldest answers first, but never a send that still runs', () => {
    const { claim, accept, status } = remember({ maxEntries: 2 });
    claim('running');
    for (const id of ['a', 'b', 'c', 'd']) accept(id);
    expect(claim('running').outcome).toBe('pending');
    // Two answers are kept, and the names of the two before them.
    expect(['a', 'b', 'c', 'd'].map((id) => status(id))).toEqual(['expired', 'expired', 'accepted', 'accepted']);
    accept('e');
    expect(['a', 'b', 'c'].map((id) => status(id))).toEqual(['unknown', 'expired', 'expired']);
  });

  it('takes no more sends while too many wait', () => {
    const { claim } = remember({ maxPending: 1 });
    const { entry } = claim('first');
    expect(claim('second').outcome).toBe('overloaded');
    entry.settle({ accepted: false, error: new Error('busy') });
    expect(claim('second').outcome).toBe('new');
  });

  it.each([
    ['op_1', true], ['qm:abc.def-2', true], ['', false], ['-op', false], ['has spaces', false], [`x${'y'.repeat(128)}`, false], [undefined, false],
  ])('accepts %s as an id: %s', (id, valid) => {
    expect(isValidSendOperationId(id)).toBe(valid);
  });
});
