import { expect, mock, test } from 'bun:test';
import { mount, settle } from '@/test-kit/page';

mock.module('motion', () => ({ animate: () => ({ finished: Promise.resolve(), stop() {} }) }));
mock.module('../../MarkdownRenderer', () => ({
  MarkdownRenderer: ({ content }: { content: string }) => <article>{content}</article>,
}));

const { default: ReasoningPart, ReasoningTimelineBlock } = await import('./ReasoningPart');

const text = 'First thought about the **task** at hand and how to approach it with a lot of care.\nThe last line says what comes next.';
const expand = 'Expand reasoning trace';
const collapse = 'Collapse reasoning trace';

const part = (fields: Record<string, unknown>, streamPhase?: 'streaming' | 'completed') => (
  <ReasoningPart part={{ id: 'r1', type: 'reasoning', text, ...fields }} messageId="m1" streamPhase={streamPhase} />
);

test.each([
  ['streaming: the latest line', { streaming: true }, 'streaming', 'The last line says what comes next.'],
  ['settled: the start, plain and cut to one line', {}, 'streaming', 'First thought about the task at hand and how to approach it with a lot of care.…'],
  ['ended while marked streaming', { streaming: true, time: { end: 5 } }, 'streaming', 'First thought about the task at hand and how to approach it with a lot of care.…'],
  ['message completed', { streaming: true }, 'completed', 'First thought about the task at hand and how to approach it with a lot of care.…'],
  ['an empty HTML comment is left out', { text: '> Planning labels <!-- -->' }, 'streaming', 'Planning labels'],
] as const)('starts folded under a one-line preview (%s)', async (_, fields, phase, preview) => {
  const page = await mount(part(fields, phase));
  expect(page.find(expand).textContent).toBe(`Thinking${preview}`);
  expect(page.text()).toBe(`Thinking${preview}`);
});

test('shows nothing for blank thinking, and names a justification as one', async () => {
  const page = await mount(part({ text: ' \n ' }));
  expect(page.text()).toBe('');
  await page.render(<ReasoningTimelineBlock text="Because." variant="justification" blockId="b" />);
  expect(page.text()).toBe('JustificationBecause.');
});

test('only the person opens and closes it, whatever arrives meanwhile', async () => {
  const changes: unknown[] = [];
  const block = (content: string, isStreaming: boolean) => (
    <ReasoningTimelineBlock text={content} variant="thinking" blockId="b" isStreaming={isStreaming} onContentChange={(reason) => changes.push(reason)} />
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
  expect(changes).toEqual(['structural', 'structural', 'animation']);
});
