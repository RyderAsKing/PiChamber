import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { pass, pendingWaits } from '@/test-kit/clock';
import { mount, settle } from '@/test-kit/page';
import { setMotionPaused } from '@/lib/motionPause';

import type { ChatMessageEntry, TurnActivityRecord, TurnRecord } from '../lib/turns/types';

mock.module('@/components/chat/MarkdownRenderer', () => ({
  MarkdownRenderer: ({ content }: { content: string }) => <article>{content}</article>,
}));
mock.module('@/components/chat/markdown/markdown-worker', () => ({
  highlightCodeInWorker: async () => null,
  highlightTokensInWorker: async () => null,
}));

const { default: TurnActivityRail } = await import('./TurnActivityRail');

const reasoning = (text: string): TurnActivityRecord => ({
  id: 'reason-1',
  messageId: 'a1',
  kind: 'reasoning',
  part: { id: 'reason-1', type: 'reasoning', text, streaming: true },
});

const tool = (command: string, id = 'tool-1'): TurnActivityRecord => ({
  id,
  messageId: 'a1',
  kind: 'tool',
  part: {
    id,
    type: 'tool',
    tool: 'bash',
    state: { status: 'completed', input: { command }, time: { start: 1_000, end: 2_000 } },
  },
});

const textPart = (text: string): TurnActivityRecord => ({
  id: 'text-1',
  messageId: 'a1',
  kind: 'justification',
  part: { id: 'text-1', type: 'text', text },
});

const assistantMessage = (): ChatMessageEntry => ({
  info: { id: 'a1', role: 'assistant', time: { created: 1_000 } },
  parts: [],
});

const turn = (activityParts: TurnActivityRecord[]): TurnRecord => ({
  turnId: 'u1',
  isSteering: false,
  wasSteered: false,
  userMessage: { info: { id: 'u1', role: 'user' }, parts: [] },
  notices: [],
  assistantMessages: [assistantMessage()],
  activityParts,
  summary: {},
  isStreaming: true,
});

const rail = (record: TurnRecord) => (
  <TurnActivityRail
    turn={record}
    notices={[]}
    isExpanded
    isWorking
    streamingMessageId="a1"
    hideText={false}
  />
);

beforeEach(() => {
  setMotionPaused(false);
});

afterEach(() => {
  setMotionPaused(false);
});

test('while paused, a new activity row appears on the one-second tick, not immediately', async () => {
  const first = reasoning('First thought');
  const page = await mount(rail(turn([first])));
  expect(page.text()).toContain('First thought');

  await settle(() => setMotionPaused(true));
  const added = tool('echo hello', 'tool-2');
  await page.render(rail(turn([first, added])));

  expect(page.text()).not.toContain('echo hello');
  await pass(999);
  expect(page.text()).not.toContain('echo hello');
  await pass(1);
  expect(page.text()).toContain('echo hello');
});

test('while paused, a reasoning row keeps its old text until the third one-second tick', async () => {
  const page = await mount(rail(turn([reasoning('Line one')])));
  expect(page.text()).toContain('Line one');

  await settle(() => setMotionPaused(true));
  await page.render(rail(turn([reasoning('Line one\nLine two')])));

  expect(page.text()).not.toContain('Line two');
  await pass(2000);
  expect(page.text()).not.toContain('Line two');
  await pass(999);
  expect(page.text()).not.toContain('Line two');
  await pass(1);
  expect(page.text()).toContain('Line two');
});

test('while paused, a tool row keeps its old details until the third one-second tick', async () => {
  const page = await mount(rail(turn([tool('echo one')])));
  expect(page.text()).toContain('echo one');

  await settle(() => setMotionPaused(true));
  await page.render(rail(turn([tool('echo two')])));

  expect(page.text()).not.toContain('echo two');
  await pass(2000);
  expect(page.text()).toContain('echo one');
  expect(page.text()).not.toContain('echo two');
  await pass(1000);
  expect(page.text()).toContain('echo two');
});

test('while paused, an assistant-text row in the rail keeps its old text until the third one-second tick', async () => {
  const page = await mount(rail(turn([textPart('Draft one')])));
  expect(page.text()).toContain('Draft one');

  await settle(() => setMotionPaused(true));
  await page.render(rail(turn([textPart('Draft two')])));

  expect(page.text()).not.toContain('Draft two');
  await pass(2000);
  expect(page.text()).toContain('Draft one');
  expect(page.text()).not.toContain('Draft two');
  await pass(1000);
  expect(page.text()).toContain('Draft two');
});

test('while paused, opening a reasoning row still responds immediately', async () => {
  const page = await mount(rail(turn([reasoning('First line\nSecond line')])));
  expect(page.text()).not.toContain('First line');

  await settle(() => setMotionPaused(true));
  await page.click('Expand reasoning trace');
  expect(page.find('Collapse reasoning trace').getAttribute('aria-expanded')).toBe('true');
  expect(page.text()).toContain('First line');
});

test('while paused, the rail holds one shared ticker subscription and releases it on unmount', async () => {
  const page = await mount(rail(turn([textPart('Draft answer')])));
  expect(page.text()).toContain('Draft answer');
  expect(pendingWaits()).toBe(0);

  await settle(() => setMotionPaused(true));
  expect(pendingWaits()).toBe(1);

  await page.unmount();
  expect(pendingWaits()).toBe(0);
});

test('while paused, loading earlier activity still adds the older tool rows immediately', async () => {
  const tools = Array.from({ length: 41 }, (_, index) => tool(`echo item ${index}`, `tool-${index}`));
  const page = await mount(rail(turn(tools)));
  expect(page.text()).toContain('echo item 40');
  expect(page.text()).not.toContain('echo item 0');

  await settle(() => setMotionPaused(true));
  await page.click('Load earlier activity');
  expect(page.text()).toContain('echo item 0');
  expect(page.has('Load earlier activity')).toBe(false);

  await page.unmount();
  expect(pendingWaits()).toBe(0);
});

test('while paused, clicking a tool row expands and collapses it immediately', async () => {
  const page = await mount(rail(turn([tool('echo one')])));
  expect(page.select('[data-chat-activity-row]')).toHaveLength(1);
  expect(page.select('[data-chat-activity-row]')[0].getAttribute('aria-expanded')).toBe('false');

  await settle(() => setMotionPaused(true));
  expect(pendingWaits()).toBe(1);

  await page.click(page.select('[data-chat-activity-row]')[0]);
  expect(page.select('[data-chat-activity-row]')[0].getAttribute('aria-expanded')).toBe('true');
  // The deferred tool body lands on the next frames, without a paused tick.
  await settle();
  await settle();
  expect(page.select('[data-chat-tool-indent]')).toHaveLength(1);
  expect(pendingWaits()).toBe(1);

  await page.click(page.select('[data-chat-activity-row]')[0]);
  expect(page.select('[data-chat-activity-row]')[0].getAttribute('aria-expanded')).toBe('false');
  expect(pendingWaits()).toBe(1);

  await page.unmount();
  expect(pendingWaits()).toBe(0);
});

test('while not paused, new rows and updated details appear immediately', async () => {
  const page = await mount(rail(turn([tool('echo one')])));
  await page.render(rail(turn([tool('echo two'), reasoning('Fresh thought')])));
  expect(page.text()).toContain('echo two');
  expect(page.text()).toContain('Fresh thought');
});
