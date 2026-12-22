import { afterEach, describe, expect, it, vi } from 'vitest';

import { subscribeSessionDaemon } from './ipc-client.js';
import { assistantEntry, cleanUpPi, createPi, credential, toolCall, toolResultEntry, userEntry } from './pi-test-kit.js';
import { createSessionReplayLog, MAX_REPLAY_BYTES, MAX_REPLAY_EVENTS } from './session-replay.js';

const MIB = 1024 * 1024;

afterEach(cleanUpPi);

describe('the replay log', () => {
  const line = (sequence, text = '') => `${JSON.stringify({ sequence, text })}\n`;
  /** A log that saw these events: `[sequence, text, sessionId]`. */
  const logOf = (events, limits) => {
    const log = createSessionReplayLog({ maxEvents: 100, maxBytes: MIB, ...limits });
    for (const [sequence, text, sessionId = 's1'] of events) log.append(sequence, sessionId, line(sequence, text));
    return log;
  };
  const after = (log, cursor, sessionId) => [...log.linesAfter(cursor, sessionId)].map((entry) => JSON.parse(entry).sequence);

  it.each([
    ['more events than it holds', [[1], [2], [3], [4], [5]], { maxEvents: 3 }, [3, 4, 5]],
    ['more bytes than it holds', [[1, 'a'.repeat(200)], [2, 'b'.repeat(200)], [3, 'c'.repeat(200)]], { maxBytes: 500 }, [2, 3]],
    // 'é' is one character but two bytes on the wire.
    ['more bytes in fewer characters', [[1, 'é'.repeat(50)], [2, 'é'.repeat(50)]], { maxBytes: 200 }, [2]],
    // Keeping what came before would leave a hole where the large one was.
    ['one event over the byte limit', [[1], [2], [3, 'z'.repeat(1_024)], [4]], { maxBytes: 256 }, [4]],
  ])('drops whole events, oldest first, after %s', (_name, events, limits, kept) => {
    const log = logOf(events, limits);
    const latest = events.length;
    expect(after(log, 0)).toEqual(kept);
    expect(log).toMatchObject({ size: kept.length, oldestSequence: kept[0], newestSequence: latest });
    expect(log.retainedBytes).toBe([...log.linesAfter(0)].reduce((total, entry) => total + Buffer.byteLength(entry), 0));
    // A cursor can resume right before the oldest event kept, not earlier.
    expect(log.canReplay(kept[0] - 1, latest)).toBe(true);
    expect(log.canReplay(kept[0] - 2, latest)).toBe(false);
  });

  it('says that an event was too large to keep', () => {
    const log = logOf([[1]], { maxBytes: 256 });
    expect(log.append(2, 's1', line(2, 'z'.repeat(1_024)))).toMatchObject({ retained: false, oversized: true });
    expect(log).toMatchObject({ size: 0, retainedBytes: 0 });
    expect(log.canReplay(1, 2)).toBe(false);
  });

  it('replays over the numbers that snapshots used', () => {
    const log = logOf([[1], [2], [5]]);
    for (const cursor of [2, 4]) {
      expect(log.canReplay(cursor, 5)).toBe(true);
      expect(after(log, cursor)).toEqual([5]);
    }
  });

  it('cannot place an empty, future, or malformed cursor', () => {
    expect(logOf([]).canReplay(0, 0)).toBe(false);
    const log = logOf([[1], [2]]);
    for (const cursor of [99, -1, 1.5, undefined]) expect(log.canReplay(cursor, 2)).toBe(false);
    for (const cursor of [0, 2]) expect(log.canReplay(cursor, 2)).toBe(true);
    expect(after(log, 2)).toEqual([]);
  });

  // Another session's evicted event still means the stream has a gap.
  it('gives one session its own events, but places the cursor in the whole stream', () => {
    const log = logOf([[1, '', 'a'], [2, '', 'b'], [3, '', 'a']], { maxEvents: 2 });
    expect(log.canReplay(0, 3)).toBe(false);
    expect(after(log, 1, 'a')).toEqual([3]);
  });

  it('holds 1,024 events or 8 MiB', () => {
    expect([MAX_REPLAY_EVENTS, MAX_REPLAY_BYTES]).toEqual([1_024, 8 * MIB]);
  });
});

describe('reconnecting to a daemon', () => {
  const start = async () => {
    const pi = await createPi();
    const daemon = await pi.start();
    const sessionId = await daemon.create({ cwd: pi.project });
    const lastSequence = async () => (await daemon.request('runtime.health')).lastSequence;
    const { streamEpoch } = await daemon.request('runtime.health');
    return {
      pi, daemon, sessionId, lastSequence,
      session: pi.session,
      say: (delta) => pi.session.emit('message_update', { assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta } }),
      endTool: (toolCallId, text) => pi.session.emit('tool_execution_end', { toolCallId, toolName: 'read', result: { content: [{ type: 'text', text }] }, isError: false }),
      resume: (fromSequence) => daemon.watch({ sessionId, streamEpoch, fromSequence }),
    };
  };

  it('replays recent events and drops old ones once their output passes 8 MiB', async () => {
    const { daemon, session, say, lastSequence, resume } = await start();
    const stale = await lastSequence();
    const events = await daemon.watch();
    for (let index = 0; index < 200; index += 1) {
      session.emit('tool_execution_update', {
        toolCallId: `flood-${index}`, toolName: 'read', args: {}, partialResult: { content: [{ type: 'text', text: 'y'.repeat(64 * 1024) }] },
      });
    }
    for (const delta of ['tail-0', 'tail-1', 'tail-2']) say(delta);
    const last = (await events.next('assistant.message.delta', (payload) => payload.delta === 'tail-2')).sequence;

    for (const missed of [100, 3]) {
      const { frames } = await resume(last - missed);
      await vi.waitFor(() => expect(frames).toHaveLength(missed));
      expect(frames.map((frame) => frame.sequence)).toEqual(Array.from({ length: missed }, (_, index) => last - missed + 1 + index));
      expect(frames.slice(-3).map((frame) => frame.payload.delta)).toEqual(['tail-0', 'tail-1', 'tail-2']);
    }
    for (const cursor of [stale, last + 1_000]) {
      const [snapshot] = (await (await resume(cursor)).caughtUp()).frames;
      expect(snapshot).toMatchObject({ event: 'session.snapshot', payload: { lastSequence: snapshot.sequence } });
    }
  });

  it('delivers an output too large to replay live, and to a client that missed it when it opens the session', async () => {
    const { pi, daemon, sessionId, session, endTool, lastSequence, resume } = await start();
    const events = await daemon.watch();
    const cursor = await lastSequence();
    const output = 'h'.repeat(9 * MIB);
    endTool('huge', output);
    expect((await events.next('session.tool.end')).payload.output).toHaveLength(output.length);
    session.entries = [userEntry('user', 'read f.txt'), assistantEntry('assistant', [toolCall('huge', 'read')]), toolResultEntry('result', 'huge', 'final file contents')];

    const missed = await (await resume(cursor)).caughtUp();
    expect(missed.frames[0]).toMatchObject({ event: 'session.snapshot', payload: { lifecycle: 'idle' } });
    expect(missed.all('session.tool.end')).toEqual([]);
    const opened = await daemon.request('sessions.open', { sessionId, directory: pi.project });
    expect(opened).toMatchObject({ lifecycle: 'idle', isStreaming: false });
    expect(opened.messages.flatMap((message) => message.parts ?? []).find((part) => part.toolCallId === 'huge'))
      .toMatchObject({ state: 'completed', output: 'final file contents' });
  });

  // Sequence numbers start over with the daemon, so a cursor only means
  // something together with the stream epoch it came from.
  it.each([
    ['has not come as far', 0],
    ['already passed', 20],
  ])('sends the full state for a cursor from before a restart, which the new daemon %s', async (_name, renames) => {
    const { pi, daemon, sessionId, say, lastSequence } = await start();
    const events = await daemon.watch();
    const old = events.frames[0].streamEpoch;
    expect(old).toMatch(/^[\w-]{16,}$/);
    for (const delta of ['one', 'two', 'three']) say(delta);
    expect((await events.next('assistant.message.delta')).streamEpoch).toBe(old);
    expect((await daemon.request('sessions.open', { sessionId })).streamEpoch).toBe(old);
    expect(events.snapshot).not.toHaveProperty('resync');
    const cursor = await lastSequence();
    // Without its epoch the cursor cannot be checked, so it is refused.
    await expect(new Promise((resolve, reject) => {
      subscribeSessionDaemon({ endpoint: daemon.endpoint, credential, fromSequence: cursor, onEvent: resolve, onError: reject });
    })).rejects.toMatchObject({ code: 'DAEMON_PROTOCOL_MISMATCH' });
    await daemon.stop();

    const restarted = await pi.start();
    await restarted.create({ cwd: pi.project });
    const watching = await restarted.watch();
    for (let index = 0; index < renames; index += 1) pi.session.emit('session_info_changed', { name: `name ${index}` });
    await watching.caughtUp();
    const returning = await (await restarted.watch({ fromSequence: cursor, streamEpoch: old })).caughtUp();
    const [snapshot] = returning.frames;
    expect(snapshot).toMatchObject({ event: 'session.snapshot', payload: { resync: true } });
    expect(snapshot.sequence > cursor).toBe(renames > 0);
    const { streamEpoch } = await restarted.request('runtime.health');
    expect(returning.frames.map((frame) => frame.streamEpoch)).toEqual(returning.frames.map(() => streamEpoch));
    expect(streamEpoch).not.toBe(old);
  });

  // Every open device costs one write per event, not one encoding.
  it('encodes an event once, however many clients watch', async () => {
    const { daemon, say } = await start();
    const clients = [await daemon.watch(), await daemon.watch()];
    const stringify = vi.spyOn(JSON, 'stringify');
    say('once');
    const encoded = stringify.mock.calls.filter(([value]) => value?.event === 'assistant.message.delta');
    stringify.mockRestore();
    expect(encoded).toHaveLength(1);
    const [first, second] = await Promise.all(clients.map((client) => client.next('assistant.message.delta')));
    expect(second).toEqual(first);
  });
});
