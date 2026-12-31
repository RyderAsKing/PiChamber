import { mount, setGlobal } from '@/test-kit/page';
import { beforeEach, expect, mock, test } from 'bun:test';

setGlobal('HTMLTableElement', HTMLElement);
let copied = '';
let fetchCalls = 0;
mock.module('@/lib/clipboard', () => ({ copyTextToClipboard: async (text: string) => { copied = text; return { ok: true }; } }));
setGlobal('fetch', async () => {
  fetchCalls += 1;
  return Response.json({});
});

const { attachMarkdownInteractions, decorateMarkdown } = await import('./decorate');

beforeEach(() => {
  copied = '';
  fetchCalls = 0;
});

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

test('external http(s) links render a local link icon without remote favicon requests', async () => {
  const ctx = { mermaidExport: true, deferCodeLineNumberSync: false, renderMermaid: () => ({}), onPreviewLoopback: () => {} };
  const page = await mount(
    <div>
      <a href="https://example.com/docs">Docs</a>
      <a href="http://127.0.0.1:4321">Local</a>
      <a href="file:///repo/README.md">File</a>
      <a href="mailto:user@example.com">Mail</a>
      <a href="#section">Anchor</a>
    </div>,
  );
  const root = page.container as unknown as HTMLElement;
  const detach = attachMarkdownInteractions(root, ctx);
  decorateMarkdown(root, ctx);

  expect(fetchCalls).toBe(0);
  expect(page.select('img')).toHaveLength(0);
  const iconWraps = page.select('[data-md-link-icon-wrap]');
  expect(iconWraps).toHaveLength(2);
  for (const wrap of iconWraps) {
    expect(wrap.getAttribute('aria-hidden')).toBe('true');
    expect(wrap.innerHTML).toContain('href="#oc-external-link"');
  }
  expect(page.select('[data-md-action="preview-loopback"]')).toHaveLength(1);

  // Re-running decorateMarkdown stays idempotent (one icon and one preview button per matching link).
  decorateMarkdown(root, ctx);
  expect(page.select('[data-md-link-icon-wrap]')).toHaveLength(2);
  expect(page.select('[data-md-action="preview-loopback"]')).toHaveLength(1);
  expect(page.select('img')).toHaveLength(0);

  detach();
  await page.unmount();
});
