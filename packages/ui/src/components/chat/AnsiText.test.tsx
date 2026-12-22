import { mount } from '@/test-kit/page';
import { expect, test } from 'bun:test';
import { AnsiText } from './AnsiText';

test.each<[string, string, Record<string, unknown>]>([
  ['bold in a theme colour', '\x1b[1m\x1b[38;2;1;1;4mText\x1b[0m', { fontWeight: '600', color: 'var(--term-success, var(--status-success))' }],
  ['italic, struck through', '\x1b[3m\x1b[9mText\x1b[0m', { fontStyle: 'italic', textDecoration: 'line-through' }],
  ['dimmed on a theme background', '\x1b[2m\x1b[48;2;1;1;0mText\x1b[0m', { opacity: '0.65', backgroundColor: 'var(--term-selectedBg, var(--interactive-selection))' }],
  ['a colour of its own', '\x1b[38;2;255;128;64mText\x1b[39m', { color: 'rgb(255, 128, 64)' }],
])('draws text %s', async (_, text, style) => {
  const page = await mount(<AnsiText text={text} />);
  expect(page.text()).toBe('Text');
  expect(page.select('span').at(-1)!.style).toMatchObject(style);
});

test('adds nothing around plain text, or for none', async () => {
  const page = await mount(<AnsiText text="Plain" />);
  expect([page.text(), page.select('*').length]).toEqual(['Plain', 0]);
  await page.render(<AnsiText text="" />);
  expect(page.text()).toBe('');
});
