import { expect, test } from 'bun:test';

import type { Part } from '@/lib/chat/types';
import {
  filterAssistantFinalParts,
  filterRenderableAssistantParts,
  hasRenderableAssistantContent,
  isUserBubbleContentPart,
} from './partUtils';

test.each<[string, Part, { bubble: boolean; reply: boolean }]>([
  ['text', { id: 'p', type: 'text', text: 'hi' }, { bubble: true, reply: true }],
  ['blank text', { id: 'p', type: 'text', text: '  ' }, { bubble: false, reply: false }],
  // An attachment sits under the bubble, so a message of only files has none.
  ['a file', { id: 'p', type: 'file' }, { bubble: false, reply: true }],
  ['thinking', { id: 'p', type: 'reasoning', text: '...' }, { bubble: false, reply: true }],
  ['a tool', { id: 'p', type: 'tool', tool: 'read' }, { bubble: false, reply: true }],
])('%s: inside the user bubble, and enough to show a reply', (_name, part, { bubble, reply }) => {
  expect(isUserBubbleContentPart(part)).toBe(bubble);
  expect(filterRenderableAssistantParts([part])).toEqual(reply ? [part] : []);
  expect(hasRenderableAssistantContent([part])).toBe(reply);
});

test('a reply with nothing in it shows only when it failed', () => {
  expect(hasRenderableAssistantContent([])).toBe(false);
  expect(hasRenderableAssistantContent([], ' ')).toBe(false);
  expect(hasRenderableAssistantContent([], 'Something failed')).toBe(true);
});

test('the answer keeps its text and files, and leaves progress to the rail', () => {
  const parts: Part[] = [
    { id: 'progress', type: 'text' }, { id: 'tool', type: 'tool' }, { id: 'thinking', type: 'reasoning' },
    { id: 'answer', type: 'text' }, { id: 'file', type: 'file' },
  ];
  expect(filterAssistantFinalParts(parts, new Set(['progress'])).map(({ id }) => id)).toEqual(['answer', 'file']);
});
