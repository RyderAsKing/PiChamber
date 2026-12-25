import { afterEach, expect, it, vi } from 'vitest';

import { createMessageEntryAliases } from './message-entry-aliases.js';

const HOUR = 60 * 60 * 1000;
afterEach(() => { vi.useRealTimers(); });

/** Sessions whose live message `live-<name>` Pi stores as `entry-<name>`. */
const createSessions = () => {
  const aliases = createMessageEntryAliases();
  const messages = new Map();
  const scope = (name) => ({ cwd: `/${name}`, sessionId: name });
  const messageOf = (name) => {
    if (!messages.has(name)) messages.set(name, { role: 'assistant', name });
    return messages.get(name);
  };
  const storeOf = (name) => ({
    getEntries: () => [{ type: 'message', id: `entry-${name}`, message: messageOf(name) }],
    getEntry: (id) => (id === `entry-${name}` ? { id } : undefined),
  });
  return {
    aliases,
    scope,
    storeOf,
    publish: (name) => aliases.retain({ ...scope(name), syntheticMessageId: `live-${name}`, message: messageOf(name) }),
    resolve: (name, requestedId = `live-${name}`, sessionManager = storeOf(name)) => aliases.resolve({ ...scope(name), requestedId, sessionManager }),
  };
};

it('answers a live message id with the entry Pi stored, once it has', async () => {
  const { aliases, scope, storeOf, publish, resolve } = createSessions();
  publish('a');
  expect(resolve('a', 'live-a', { getEntries: () => [], getEntry: () => undefined })).toBe('live-a');
  // Pi may store another object than the one it streamed.
  const message = { role: 'assistant', final: true };
  const sessionManager = { ...storeOf('a'), getEntries: () => [{ type: 'message', id: 'entry-final', message }] };
  aliases.observeMessageEnd({ ...scope('a'), syntheticMessageId: 'live-a', message, sessionManager });
  expect(resolve('a', 'live-a', sessionManager)).toBe('entry-final');
  await Promise.resolve();
  expect(resolve('a', 'live-a:2', undefined)).toBe('entry-final');
  expect(resolve('a', 'entry-a:1')).toBe('entry-a');
  expect(resolve('a', 'unknown')).toBe('unknown');
});

it('forgets a cleared session, and only that one', () => {
  const { aliases, scope, publish, resolve } = createSessions();
  for (const name of ['a', 'b', 'c']) publish(name);
  aliases.clearSession(scope('a'));
  expect(['a', 'b'].map((name) => resolve(name))).toEqual(['live-a', 'entry-b']);
  aliases.clear();
  expect(resolve('c')).toBe('live-c');
});

it('forgets sessions idle for a day, and the oldest above 512', () => {
  vi.useFakeTimers({ now: 0 });
  const { publish, resolve } = createSessions();
  publish('idle');
  vi.advanceTimersByTime(23 * HOUR);
  publish('recent');
  vi.advanceTimersByTime(2 * HOUR);
  for (let index = 0; index < 62; index += 1) publish(`day-${index}`);
  expect(['idle', 'recent', 'day-0'].map((name) => resolve(name))).toEqual(['live-idle', 'entry-recent', 'entry-day-0']);
  for (let index = 0; index < 512; index += 1) {
    vi.advanceTimersByTime(1);
    publish(`later-${index}`);
  }
  expect(['recent', 'day-61', 'later-0', 'later-511'].map((name) => resolve(name)))
    .toEqual(['live-recent', 'live-day-61', 'entry-later-0', 'entry-later-511']);
});
