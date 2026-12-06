import { describe, expect, mock, test } from 'bun:test';

mock.module('./markdown-worker', () => ({
  highlightCodeInWorker: async () => null,
}));

mock.module('dompurify', () => ({
  default: {
    isSupported: true,
    addHook() {},
    sanitize(html: string) {
      return html;
    },
  },
}));

const { renderMarkdownBlocks } = await import('./markdownCore');

describe('markdown math rendering', () => {
  test('awaits KaTeX for inline and display backslash delimiters', async () => {
    const blocks = await renderMarkdownBlocks(
      String.raw`Inline \(x^2 + y^2\) and display:
\[\int_0^1 x^2\,dx = \frac{1}{3}\]`,
      false,
      'math-regression',
    );
    const html = blocks.map((block) => block.html).join('');

    expect(html).toContain('class="katex"');
    expect(html).toContain('class="katex-display"');
    expect(html).not.toContain('[object Promise]');
    expect(html).not.toContain('data-pichamber-math=');
  });
});
