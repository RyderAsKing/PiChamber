import { expect, mock, test } from 'bun:test';
import { mount, settle } from '@/test-kit/page';
import { ContentChangeContext } from '../../contentChangeContext';

mock.module('motion', () => ({ animate: () => ({ finished: Promise.resolve(), stop() {} }) }));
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
