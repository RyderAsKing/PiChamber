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

  test('keeps early math readable during streaming and renders it after settle', async () => {
    const text = String.raw`Early formula: \(x^2\)

First later paragraph.

Second later paragraph.

Third later paragraph.`;
    const streamingBlocks = await renderMarkdownBlocks(text, true, 'math-stream-regression');
    const earlyBlock = streamingBlocks.find((block) => block.mode === 'full');

    expect(earlyBlock?.html).toContain(String.raw`\(x^2\)`);
    expect(earlyBlock?.html).not.toContain('data-pichamber-math=');
    expect(earlyBlock?.html).not.toContain('[object Promise]');

    const settledBlocks = await renderMarkdownBlocks(text, false, 'math-stream-regression');
    const settledHtml = settledBlocks.map((block) => block.html).join('');
    expect(settledHtml).toContain('class="katex"');
    expect(settledHtml).not.toContain('data-pichamber-math=');
  });
});
