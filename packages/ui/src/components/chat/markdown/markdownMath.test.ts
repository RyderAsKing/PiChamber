import { describe, expect, mock, test } from 'bun:test';

// The Shiki worker import (`?worker&url`) does not load under bun, and UI tests
// have no DOM for DOMPurify. Both are replaced so the test sees the HTML the
// Marked + KaTeX pipeline produces before sanitizing.
mock.module('./markdown-worker', () => ({
  highlightCodeInWorker: async () => null,
  highlightLinesInWorker: async () => [],
  highlightTokensInWorker: async () => null,
}));
mock.module('dompurify', () => ({
  default: { isSupported: true, sanitize: (html: string) => html, addHook: () => undefined },
}));

const { renderMarkdownBlocks, renderMarkdownSync } = await import('./markdownCore');

const reply = [
  'The sides \\(a\\) and \\(b\\) meet the hypotenuse \\(c\\):',
  '',
  '\\[a^2 + b^2 = c^2\\]',
  '',
  'Also $$x+1$$ and `\\(not math\\)`.',
].join('\n');

const joined = async (text: string, streaming: boolean, key: string): Promise<string> =>
  (await renderMarkdownBlocks(text, streaming, key)).map((block) => block.html || block.raw).join('\n');

describe('markdown math', () => {
  test('settled replies render \\(...\\) and \\[...\\] with KaTeX', async () => {
    const html = await joined(reply, false, 'math-settled');

    expect(html).not.toContain('[object Promise]');
    expect(html.match(/class="katex"/g)?.length).toBe(5);
    expect(html).toContain('class="katex-display"');
    expect(html).toContain('<code>\\(not math\\)</code>');
  });

  test('streaming keeps math as readable source until the reply settles', async () => {
    const streamed = `${reply}\n\nMore text is still arriving`;
    const html = await joined(streamed, true, 'math-streaming');

    expect(html).not.toContain('[object Promise]');
    expect(html).not.toContain('class="katex"');
    expect(html).toContain('\\(a\\)');
    expect(html).toContain('\\[a^2 + b^2 = c^2\\]');
  });

  test('first paint shows the source with its delimiters', () => {
    const html = renderMarkdownSync('Inline \\(x < y\\) here.\n\n\\[x^2\\]');

    expect(html).toContain('Inline \\(x &lt; y\\) here.');
    expect(html).toContain('<p>\\[x^2\\]</p>');
  });
});
