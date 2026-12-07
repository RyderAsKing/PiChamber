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

  test('\\[...\\] inside a sentence or a code span keeps the paragraph whole', async () => {
    const html = await joined('Use `\\[x\\]` in LaTeX, so a \\[y^2\\] here stays put.', false, 'math-midline');

    expect(html.match(/<p>/g)?.length).toBe(1);
    expect(html).toContain('<code>\\[x\\]</code>');
    expect(html).toContain('class="katex-display"');
    expect(renderMarkdownSync('Use `\\[x\\]` in LaTeX.')).toBe('<p>Use <code>\\[x\\]</code> in LaTeX.</p>\n');
  });

  test('a \\[...\\] line inside a paragraph becomes its own display block', async () => {
    const html = await joined('The identity is\n\\[e^{i\\pi} + 1 = 0\\]\nfor all of us.', false, 'math-own-line');

    expect(html.replace(/\s+</g, '<')).toContain('<p>The identity is</p><span class="katex-display">');
    expect(html).toContain('<p>for all of us.</p>');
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
