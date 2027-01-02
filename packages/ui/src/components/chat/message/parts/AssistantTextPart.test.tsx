import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { pass, pendingWaits } from '@/test-kit/clock';
import { mount, mountHook, settle } from '@/test-kit/page';
import { useDurationTickerNow } from '@/hooks/useDurationTicker';
import type { Part } from '@/lib/chat/types';
import { setMotionPaused } from '@/lib/motionPause';

mock.module('../../MarkdownRenderer', () => ({
  MarkdownRenderer: ({ content, isStreaming }: { content: string; isStreaming?: boolean }) => (
    <article data-streaming={String(Boolean(isStreaming))}>{content}</article>
  ),
}));

const { default: AssistantTextPart } = await import('./AssistantTextPart');

type View = Awaited<ReturnType<typeof mount>>;

const textPart = (text: string): Part => ({ id: 'p1', type: 'text', text });

/** How the answer is drawn: its content and whether it is still marked as streaming. */
const shown = (view: View) => view.select('article').map((article) => ({
  content: article.textContent,
  streaming: article.getAttribute('data-streaming'),
}));

const answer = (text: string, isStreaming = true) => (
  <AssistantTextPart part={textPart(text)} messageId="m1" isStreaming={isStreaming} />
);

beforeEach(() => {
  setMotionPaused(false);
});

afterEach(() => {
  setMotionPaused(false);
});

test('while not paused, streamed answer text and its streaming flag update immediately with no timer', async () => {
  const view = await mount(answer('Draft one'));
  expect(shown(view)).toEqual([{ content: 'Draft one', streaming: 'true' }]);
  expect(pendingWaits()).toBe(0);

  await view.render(answer('Draft one grows'));
  expect(shown(view)).toEqual([{ content: 'Draft one grows', streaming: 'true' }]);
  expect(pendingWaits()).toBe(0);

  await view.render(answer('Final answer', false));
  expect(shown(view)).toEqual([{ content: 'Final answer', streaming: 'false' }]);
  expect(pendingWaits()).toBe(0);

  await view.unmount();
  expect(pendingWaits()).toBe(0);
});

test('while paused, a streaming answer updates at most once per second on the shared ticker', async () => {
  const view = await mount(answer('Draft one'));
  await settle(() => setMotionPaused(true));
  expect(pendingWaits()).toBe(1);

  await view.render(answer('Draft one plus more'));
  expect(shown(view)).toEqual([{ content: 'Draft one', streaming: 'true' }]);
  await pass(999);
  expect(shown(view)).toEqual([{ content: 'Draft one', streaming: 'true' }]);
  await pass(1);
  expect(shown(view)).toEqual([{ content: 'Draft one plus more', streaming: 'true' }]);

  await view.render(answer('Draft one plus more yet'));
  expect(shown(view)).toEqual([{ content: 'Draft one plus more', streaming: 'true' }]);
  await pass(999);
  expect(shown(view)).toEqual([{ content: 'Draft one plus more', streaming: 'true' }]);
  await pass(1);
  expect(shown(view)).toEqual([{ content: 'Draft one plus more yet', streaming: 'true' }]);

  await view.unmount();
  expect(pendingWaits()).toBe(0);
});

test('while paused, a streaming-to-settled answer flushes final text and streaming flag together on the tick', async () => {
  const view = await mount(answer('Draft in progress'));
  await settle(() => setMotionPaused(true));

  await view.render(answer('Final answer', false));
  expect(shown(view)).toEqual([{ content: 'Draft in progress', streaming: 'true' }]);
  await pass(999);
  expect(shown(view)).toEqual([{ content: 'Draft in progress', streaming: 'true' }]);
  await pass(1);
  expect(shown(view)).toEqual([{ content: 'Final answer', streaming: 'false' }]);

  await view.unmount();
  expect(pendingWaits()).toBe(0);
});

test('mounted while paused, it shares the one-second channel with live counters and goes live immediately on unpause', async () => {
  await settle(() => setMotionPaused(true));
  const pausedAt = Date.now();
  const view = await mount(answer('Paused draft'));
  expect(shown(view)).toEqual([{ content: 'Paused draft', streaming: 'true' }]);
  expect(pendingWaits()).toBe(1);

  // Joining the already-running one-second channel adds no timer of its own.
  const counter = await mountHook(() => useDurationTickerNow(true, 1000), undefined);
  expect(pendingWaits()).toBe(1);
  expect(counter.current).toBe(pausedAt);

  await view.render(answer('Paused draft grew'));
  expect(shown(view)).toEqual([{ content: 'Paused draft', streaming: 'true' }]);
  await pass(999);
  expect(counter.current).toBe(pausedAt);
  expect(shown(view)).toEqual([{ content: 'Paused draft', streaming: 'true' }]);
  await pass(1);
  expect([counter.current, shown(view)]).toEqual([
    pausedAt + 1000,
    [{ content: 'Paused draft grew', streaming: 'true' }],
  ]);

  await counter.unmount();
  expect(pendingWaits()).toBe(1);

  await view.render(answer('Paused draft grew more'));
  expect(shown(view)).toEqual([{ content: 'Paused draft grew', streaming: 'true' }]);
  await settle(() => setMotionPaused(false));
  expect(shown(view)).toEqual([{ content: 'Paused draft grew more', streaming: 'true' }]);
  expect(pendingWaits()).toBe(0);

  await view.unmount();
  expect(pendingWaits()).toBe(0);
});
