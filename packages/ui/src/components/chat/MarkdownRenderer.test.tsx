import { mount, settle } from '@/test-kit/page';
import { expect, mock, test } from 'bun:test';
import { getDefaultTheme } from '@/lib/theme/themes';

// The page has no parser of HTML, so a block is drawn as the element it would become.
let drawn: string[] = [];
let theme = getDefaultTheme(false);
mock.module('@/contexts/useThemeSystem', () => ({ useOptionalThemeSystem: () => ({ currentTheme: theme }) }));
mock.module('beautiful-mermaid', () => ({ renderMermaidSVG: (source: string, { fg }: { fg: string }) => `${source} in ${fg}` }));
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
    if (root.innerHTML.startsWith('graph')) block.setAttribute('data-markdown', 'mermaid-block');
    block.textContent = root.innerHTML.startsWith('graph') ? renderMermaid(root.innerHTML).svg! : root.innerHTML;
    root.replaceChildren(block);
  },
}));

const { MarkdownRenderer } = await import('./MarkdownRendererImpl');

test('a diagram takes the colours of a new theme, and nothing else is drawn again', async () => {
  const draw = (isStreaming = false) => <MarkdownRenderer content={'Look:\n\ngraph'} isStreaming={isStreaming} />;
  const page = await mount(draw());
  await settle(5);
  expect(page.text()).toContain(`graph in ${theme.colors.surface.foreground}`);

  drawn = [];
  theme = getDefaultTheme(true);
  await page.render(draw(true));
  await settle(5);
  expect(page.text()).toContain(`graph in ${theme.colors.surface.foreground}`);
  expect(drawn).toEqual(['graph']);

  // The end of a stream keeps the diagram, and where it was moved to.
  await page.render(draw());
  await settle(5);
  expect(drawn).toEqual(['graph']);
});
