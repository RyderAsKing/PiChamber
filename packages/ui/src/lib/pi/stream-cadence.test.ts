import { afterEach, beforeEach, expect, test } from 'bun:test';

import type { PiSessionEvent } from './protocol';
import { PiStreamCadence } from './stream-cadence';

// Text and tool output reach React once per frame, in as few events as
// possible; everything else at once, after what was waiting.

const real = { raf: globalThis.requestAnimationFrame, cancel: globalThis.cancelAnimationFrame };
let frames: Map<number, FrameRequestCallback>;
let published: Array<Array<[string, number, unknown]>>;
let cadence: PiStreamCadence;
let sequence: number;

beforeEach(() => {
  frames = new Map();
  published = [];
  sequence = 0;
  globalThis.requestAnimationFrame = (callback) => frames.set(frames.size + 1, callback).size;
  globalThis.cancelAnimationFrame = (id) => { frames.delete(id); };
  cadence = new PiStreamCadence((events) => published.push(events.map((event) => {
    const payload = event.payload as { delta?: string; output?: string };
    return [event.name, event.sequence, payload.delta ?? payload.output];
  })));
});
afterEach(() => {
  globalThis.requestAnimationFrame = real.raf;
  globalThis.cancelAnimationFrame = real.cancel;
});

const push = (name: string, payload: Record<string, unknown>, sessionId = 's1') => cadence.push({
  protocolVersion: 1, kind: 'event', name, sequence: sequence += 1, sessionId, directory: '/work', payload: { messageId: 'm1', ...payload },
} as unknown as PiSessionEvent);
const text = (delta: string, contentIndex = 0, sessionId?: string) => push('assistant.message.delta', { contentIndex, delta }, sessionId);
const output = (value: string, toolCallId = 't1') => push('session.tool.update', { toolCallId, partId: toolCallId, output: value });
const nextFrame = () => { for (const [id, callback] of [...frames]) { frames.delete(id); callback(0); } };

test('one frame carries the pieces of a text as one, and only a tool\'s newest output', () => {
  text('10');
  text('00');
  output('one');
  output('one two');
  expect(published).toEqual([]);
  expect(frames.size).toBe(1);
  nextFrame();
  expect(published).toEqual([[['assistant.message.delta', 2, '1000'], ['session.tool.update', 4, 'one two']]]);
  text('next');
  nextFrame();
  expect(published[1]).toEqual([['assistant.message.delta', 5, 'next']]);
});

test('pieces of different texts, tools, or sessions stay apart, in order', () => {
  text('a');
  text('b', 1);
  text('c', 1, 's2');
  push('assistant.thinking.delta', { contentIndex: 1, delta: 'd' }, 's2');
  output('one');
  output('two', 't2');
  nextFrame();
  expect(published[0].map(([, , value]) => value)).toEqual(['a', 'b', 'c', 'd', 'one', 'two']);
});

test('any other event goes out at once, behind the text that waited', () => {
  text('a');
  push('assistant.message.end', { delta: 'end' });
  expect(published.map((events) => events.map(([, , value]) => value))).toEqual([['a', 'end']]);
  nextFrame();
  expect(published).toHaveLength(1);
});

test('what waits can be published early or dropped, once', () => {
  text('a');
  cadence.flush();
  cadence.flush();
  text('b');
  cadence.drop();
  nextFrame();
  expect(published).toEqual([[['assistant.message.delta', 1, 'a']]]);
});
