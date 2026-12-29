import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { pass, pendingWaits } from '@/test-kit/clock';
import { mount, settle } from '@/test-kit/page';
import { setMotionPaused } from '@/lib/motionPause';
import { ContentChangeContext } from '../../contentChangeContext';

mock.module('../../MarkdownRenderer', () => ({
  MarkdownRenderer: ({ content }: { content: string }) => <article>{content}</article>,
}));

const { default: ReasoningPart } = await import('./ReasoningPart');

const text = 'First thought about the **task** at hand and how to approach it with a lot of care.\nThe last line says what comes next.';
const expand = 'Expand reasoning trace';
const collapse = 'Collapse reasoning trace';

const part = (fields: Record<string, unknown>, isStreaming = false) => (
  <ReasoningPart part={{ id: 'r1', type: 'reasoning', text, ...fields }} isStreaming={isStreaming} />
);

const streamingText = (content: string) => (
  <ReasoningPart part={{ id: 'r1', type: 'reasoning', text: content, streaming: true }} isStreaming />
);

beforeEach(() => {
  setMotionPaused(false);
});

afterEach(() => {
  setMotionPaused(false);
});

test.each([
  ['streaming: the latest line', { streaming: true }, true, 'The last line says what comes next.'],
  ['settled: the start, plain and cut to one line', {}, true, 'First thought about the task at hand and how to approach it with a lot of care.…'],
  ['message completed', { streaming: true }, false, 'First thought about the task at hand and how to approach it with a lot of care.…'],
  ['an empty HTML comment is left out', { text: '> Planning labels <!-- -->' }, true, 'Planning labels'],
] as const)('starts folded under a one-line preview (%s)', async (_, fields, isStreaming, preview) => {
  const page = await mount(part(fields, isStreaming));
  expect(page.find(expand).textContent).toBe(`Thinking${preview}`);
  expect(page.text()).toBe(`Thinking${preview}`);
});

test('shows nothing for blank thinking', async () => {
  expect((await mount(part({ text: ' \n ' }))).text()).toBe('');
});

test('only the person opens and closes it, whatever arrives meanwhile', async () => {
  const changes: unknown[] = [];
  const contentChanged = (reason: unknown) => changes.push(reason);
  const block = (content: string, isStreaming: boolean) => (
    <ContentChangeContext.Provider value={contentChanged}>
      {part({ text: content, streaming: isStreaming }, isStreaming)}
    </ContentChangeContext.Provider>
  );
  const lines = Array.from({ length: 50 }, (_, index) => `Line ${index + 1}.`);
  const page = await mount(block('Line 1.', true));
  await page.render(block(lines.join('\n'), true));
  expect(page.has(expand)).toBe(true);

  await page.click(expand);
  expect(page.find(collapse).getAttribute('aria-expanded')).toBe('true');
  // While it streams, only the last 40 lines are on the page.
  expect(page.text()).toBe(`Thinking${lines.slice(10).join('\n')}`);
  await page.render(block(lines.join('\n'), false));
  expect(page.select('article')[0]?.textContent).toBe(lines.join('\n'));

  await page.press(collapse, 'Enter');
  await settle(210);
  await page.render(block(`${lines.join('\n')}\nMore.`, true));
  expect(page.text()).toBe('ThinkingMore.');
  expect(changes).toEqual(['structural', 'animation']);
});

test('while paused, streaming thinking keeps its old preview until the third one-second tick', async () => {
  const page = await mount(streamingText('First thought.\nLine one'));
  expect(page.find(expand).textContent).toBe('ThinkingLine one');

  await settle(() => setMotionPaused(true));
  await page.render(streamingText('First thought.\nLine one\nLine two'));

  await pass(2000);
  expect(page.find(expand).textContent).toBe('ThinkingLine one');
  await pass(999);
  expect(page.find(expand).textContent).toBe('ThinkingLine one');
  await pass(1);
  expect(page.find(expand).textContent).toBe('ThinkingLine two');
});

test('while paused, opening a reasoning trace stays immediate and its live text still waits three seconds', async () => {
  const page = await mount(streamingText('Line one'));
  await settle(() => setMotionPaused(true));

  await page.click(expand);
  expect(page.find(collapse).getAttribute('aria-expanded')).toBe('true');
  expect(page.text()).toBe('ThinkingLine one');

  await page.render(streamingText('Line one\nLine two'));
  await pass(2000);
  expect(page.text()).toBe('ThinkingLine one');
  await pass(1000);
  expect(page.text()).toBe('ThinkingLine one\nLine two');
});

test('while paused, a reasoning trace that settles flushes its final text on the third one-second tick', async () => {
  const page = await mount(streamingText('First thought.\nStreaming line'));
  await page.click(expand);
  expect(page.text()).toContain('Streaming line');
  expect(page.select('article')).toHaveLength(0);

  await settle(() => setMotionPaused(true));
  await page.render(part({ text: 'First thought.\nSettled final line.' }));

  expect(page.text()).toContain('Streaming line');
  expect(page.text()).not.toContain('Settled final line');
  expect(page.select('article')).toHaveLength(0);
  await pass(2999);
  expect(page.text()).toContain('Streaming line');
  expect(page.text()).not.toContain('Settled final line');
  await pass(1);
  expect(page.text()).not.toContain('Streaming line');
  expect(page.select('article')).toHaveLength(1);
  expect(page.select('article')[0]?.textContent).toBe('First thought.\nSettled final line.');

  await page.unmount();
  expect(pendingWaits()).toBe(0);
});

test('while paused, the reasoning subscription leaves one shared ticker and releases it on unmount', async () => {
  const page = await mount(part({ text: 'First thought.' }));
  expect(pendingWaits()).toBe(0);
  await settle(() => setMotionPaused(true));
  expect(pendingWaits()).toBe(1);
  await page.unmount();
  expect(pendingWaits()).toBe(0);
});

test('while paused, a blank reasoning part releases its paused subscription on unmount', async () => {
  const page = await mount(part({ text: ' \n ' }));
  expect(page.text()).toBe('');
  expect(pendingWaits()).toBe(0);
  await settle(() => setMotionPaused(true));
  expect(pendingWaits()).toBe(1);
  await page.unmount();
  expect(pendingWaits()).toBe(0);
});

test('while not paused, streaming thinking updates immediately', async () => {
  const page = await mount(streamingText('First thought.\nLine one'));
  await page.render(streamingText('First thought.\nLine one\nLine two'));
  expect(page.find(expand).textContent).toBe('ThinkingLine two');
});
