import { mount, setGlobal, settle } from '@/test-kit/page';
import { beforeEach, expect, mock, test } from 'bun:test';
import { switchRuntimeEndpoint } from '@/lib/runtime-switch';
import { fetchSystemInfo, resetSystemInfoCache } from '@/lib/system-info';

setGlobal('HTMLTableElement', HTMLElement);
let copied = '';
let offlineMode = false;
let runtimeCounter = 0;
mock.module('@/lib/clipboard', () => ({ copyTextToClipboard: async (text: string) => { copied = text; return { ok: true }; } }));
setGlobal('fetch', async (input: string | URL) => {
  const url = new URL(String(input), 'https://pi.test');
  if (url.pathname === '/api/system/info') return Response.json({ pichamberVersion: '1.1.4', offlineMode });
  return Response.json({});
});

const { attachMarkdownInteractions, decorateMarkdown } = await import('./decorate');

beforeEach(() => {
  offlineMode = false;
  resetSystemInfoCache();
  switchRuntimeEndpoint({ apiBaseUrl: 'https://pi.test', runtimeKey: `decorate-${(runtimeCounter += 1)}` });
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

test('external links skip DuckDuckGo favicons when offline or unresolved, and render them online', async () => {
  const ctx = { mermaidExport: true, deferCodeLineNumberSync: false, renderMermaid: () => ({}) };
  // Unresolved / offline mode: never creates an external DuckDuckGo favicon image.
  offlineMode = true;
  await fetchSystemInfo();
  const offlinePage = await mount(<div><a href="https://example.internal/docs">Docs</a></div>);
  decorateMarkdown(offlinePage.container as unknown as HTMLElement, ctx);
  expect(offlinePage.select('img')).toHaveLength(0);
  await offlinePage.unmount();

  // Online runtime: favicon decoration renders normally.
  offlineMode = false;
  await settle(() => switchRuntimeEndpoint({ apiBaseUrl: 'https://pi.test', runtimeKey: `decorate-online-${(runtimeCounter += 1)}` }));
  await fetchSystemInfo();
  const onlinePage = await mount(<div><a href="https://example.com/docs">Docs</a></div>);
  decorateMarkdown(onlinePage.container as unknown as HTMLElement, ctx);
  const img = onlinePage.select('img')[0] as unknown as HTMLImageElement | undefined;
  expect(img?.src ?? img?.getAttribute('src')).toBe('https://icons.duckduckgo.com/ip3/example.com.ico');
  await onlinePage.unmount();
});
