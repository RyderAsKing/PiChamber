import { describe, expect, test } from 'bun:test';
import type { Message, Part } from '@/lib/chat/types';
import { buildProjectionCacheKey } from './turnProjectionCache';
import type { ChatMessageEntry } from './types';

const createEntry = (text: string): ChatMessageEntry => ({
  info: { id: 'msg_1', role: 'assistant' } as Message,
  parts: [{ id: 'prt_1', type: 'text', text } as Part],
});

describe('turnProjectionCache', () => {
  test('keeps the cache key stable for unchanged message and part references', () => {
    const messages = [createEntry('hello')];

    const first = buildProjectionCacheKey('session_1', messages, false, 'merge');
    const second = buildProjectionCacheKey('session_1', messages, false, 'merge');

    expect(second).toBe(first);
  });

  test('changes the cache key when streaming replaces a part with the same id and count', () => {
    const before = [createEntry('hel')];
    const after = [
      {
        info: before[0].info,
        parts: [{ id: 'prt_1', type: 'text', text: 'hello' } as Part],
      },
    ];

    const beforeKey = buildProjectionCacheKey('session_1', before, false, 'merge');
    const afterKey = buildProjectionCacheKey('session_1', after, false, 'merge');

    expect(afterKey).not.toBe(beforeKey);
  });

  test('changes the cache key with the show-all toggle', () => {
    const messages = [createEntry('hello')];

    const off = buildProjectionCacheKey('session_1', messages, false, 'merge', false);
    const on = buildProjectionCacheKey('session_1', messages, false, 'merge', true);

    expect(on).not.toBe(off);
    expect(buildProjectionCacheKey('session_1', messages, false, 'merge', true)).toBe(on);
  });
});
