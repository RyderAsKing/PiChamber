import { mount, settle } from '@/test-kit/page';
import { expect, mock, test } from 'bun:test';
import { getDefaultTheme } from '@/lib/theme/themes';

// The page has no parser of HTML, so a block is drawn as the element it would become.
let drawn: string[] = [];
let theme = getDefaultTheme(false);
mock.module('@/contexts/useThemeSystem', () => ({ useOptionalThemeSystem: () => ({ currentTheme: theme }) }));
mock.module('morphdom', () => ({ default: (from: HTMLElement, to: HTMLElement) => from.replaceChildren(...Array.from(to.childNodes)) }));
mock.module('./markdown/markdownTheme', () => ({ ensureMarkdownShikiTheme: () => {} }));
mock.module('./markdown/markdownCore', () => ({
  renderMarkdownSync: (text: string) => text,
  renderMarkdownBlocks: async (text: string) => text.split('\n\n').map((raw) => ({ id: raw, raw, html: raw, mode: 'full' })),
}));
mock.module('./markdown/decorate', () => ({
  applyMarkdownCodeBlockWrapState: () => {},
  attachMarkdownInteractions: () => () => {},
  decorateMarkdown: (root: HTMLElement, { renderMermaid }: { renderMermaid: (source: string) => { svg?: string } }) => {
    drawn.push(root.innerHTML);
    const block = document.createElement('div');
    if (root.innerHTML.startsWith('classDiagram')) block.setAttribute('data-markdown', 'mermaid-block');
    block.textContent = root.innerHTML.startsWith('classDiagram') ? renderMermaid(root.innerHTML).svg! : root.innerHTML;
    root.replaceChildren(block);
  },
}));

const { MarkdownRenderer } = await import('./MarkdownRendererImpl');

const diagram = 'classDiagram\nclass Order {\n+total int\n}';

test('a diagram takes the colours of a new theme, and nothing else is drawn again', async () => {
  const draw = (isStreaming = false) => <MarkdownRenderer content={`Look:\n\n${diagram}`} isStreaming={isStreaming} />;
  const page = await mount(draw());
  await settle(5);
  expect(page.text()).toContain(`--fg:${theme.colors.surface.foreground}`);

  // A drawing that names a web address would tell that site about this page.
  expect(page.text().match(/https?:[^"']*/g)).toEqual(['http://www.w3.org/2000/svg']);

  drawn = [];
  theme = getDefaultTheme(true);
  await page.render(draw(true));
  await settle(5);
  expect(page.text()).toContain(`--fg:${theme.colors.surface.foreground}`);
  expect(drawn).toEqual([diagram]);

  // The end of a stream keeps the diagram, and where it was moved to.
  await page.render(draw());
  await settle(5);
  expect(drawn).toEqual([diagram]);
});
