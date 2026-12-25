import { mount, setGlobal } from '@/test-kit/page';
import { expect, mock, test } from 'bun:test';

setGlobal('HTMLTableElement', HTMLElement);
let copied = '';
mock.module('@/lib/clipboard', () => ({ copyTextToClipboard: async (text: string) => { copied = text; return { ok: true }; } }));

const { attachMarkdownInteractions } = await import('./decorate');

test.each([
  ['markdown', '| Type | Use |\n| --- | --- |\n| a \\| b | "x", y |'],
  ['csv', 'Type,Use\na | b,"""x"", y"'],
  ['tsv', 'Type\tUse\na | b\t"x", y'],
])('a table is copied as %s', async (format, text) => {
  const page = await mount(
    <div data-markdown="table-wrapper">
      <button data-md-action={`table-copy-${format}`}>Copy</button>
      <table>
        <thead><tr><th>Type</th><th>Use</th></tr></thead>
        <tbody><tr><td><code>a | b</code></td><td>"x", y</td></tr></tbody>
      </table>
    </div>,
  );
  attachMarkdownInteractions(page.container as unknown as HTMLElement, { mermaidExport: true, deferCodeLineNumberSync: false, renderMermaid: () => ({}) });
  await page.click('Copy');
  expect(copied).toBe(text);
});
