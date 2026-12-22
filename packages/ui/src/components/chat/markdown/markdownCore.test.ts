import { expect, mock, test } from 'bun:test';

const coloured: string[] = [];
mock.module('./markdown-worker', () => ({
  highlightCodeInWorker: async (code: string, language: string) => {
    coloured.push(language);
    return language === 'unknown' ? null : `<pre class="shiki">${code}</pre>`;
  },
}));
// No parser of HTML here, so what is let through is what is asked to be.
let rules: { FORBID_TAGS?: string[] } = {};
mock.module('dompurify', () => ({
  default: { isSupported: true, sanitize: (html: string, config: typeof rules) => { rules = config; return html; }, addHook: () => undefined },
}));

const { renderMarkdownBlocks, renderMarkdownSync } = await import('./markdownCore');

let replies = 0;
const settled = async (text: string, key = `reply-${replies += 1}`) => (await renderMarkdownBlocks(text, false, key)).map(({ html }) => html).join('\n');
const formulas = (html: string) => [html.split('class="katex"').length - 1, html.split('class="katex-display"').length - 1];

test.each<[string, string, [all: number, onTheirOwnLine: number], RegExp]>([
  ['in a sentence, but not in code', 'Sides \\(a\\) and \\(b\\), not `\\(c\\)`.', [2, 0], /^<p>Sides .*<code>\\\(c\\\)<\/code>\.<\/p>\n$/s],
  ['between two paragraphs', 'One\n\n\\[a^2\\]\n\nTwo', [1, 1], /^<p>One<\/p>\n<span.*<p>Two<\/p>\n$/s],
  ['on a line inside a paragraph', 'One\n\\[a^2\\]\ntwo', [1, 1], /^<p>One<\/p>\n<span.*<p>two<\/p>\n$/s],
  ['displayed in the middle of a sentence, which stays whole', 'Use `\\[x\\]`, so \\[y^2\\] stays.', [1, 1], /^<p>Use <code>\\\[x\\\]<\/code>, so .*stays\.<\/p>\n$/s],
  ['between dollars, two at a time', 'Now $$x+1$$ costs $5 to $7, not `$$y$$`.', [1, 1], /costs \$5 to \$7, not <code>\$\$y\$\$<\/code>/],
])('maths %s', async (_, text, count, html) => {
  const result = await settled(text);
  expect(formulas(result)).toEqual(count);
  expect(result).toMatch(html);
});

test('maths and code colour wait until the reply is whole, and are readable until then', async () => {
  const reply = 'Side \\(a < b\\)\n\n\\[c\\]\n\n```ts\nx\n```\n\nMore';
  const early = '<p>Side \\(a &lt; b\\)</p>\n<p>\\[c\\]</p>\n<pre><code class="language-ts">x\n</code></pre>\n';
  expect(renderMarkdownSync(reply)).toBe(`${early}<p>More</p>\n`);
  const blocks = await renderMarkdownBlocks(reply, true, 'arriving');
  expect(blocks.map(({ html }) => html).join('')).toBe(early);
  expect(blocks.at(-1)).toMatchObject({ mode: 'live', raw: 'More' });
  expect(coloured).toEqual([]);
  expect(formulas(await settled(reply, 'arriving'))).toEqual([2, 1]);
  expect(coloured).toEqual(['ts']);
});

test.each([
  ['is coloured, and says its language', '```TS\na < b\n```', '<pre data-md-lang="ts" class="shiki">a < b\n</pre>\n'],
  ['stays plain when that fails', '```unknown\na < b\n```', '<pre><code class="language-unknown">a &lt; b\n</code></pre>\n'],
  ['is left for the diagram drawer', '```mermaid\ngraph\n```', '<pre><code class="language-mermaid">graph\n</code></pre>\n'],
])('code %s', async (_, text, html) => {
  expect(await settled(text)).toBe(html);
});

test('very long code is only labelled', async () => {
  expect(await settled(`\`\`\`js\n${'x\n'.repeat(1300)}\`\`\``)).toMatch(/^<pre data-md-lang="js"><code class="language-js">x\n/);
});

test.each([
  ['a page', '[a](https://a.test "Tip")', '<a href="https://a.test" title="Tip" class="external-link" target="_blank" rel="noopener noreferrer">a</a>'],
  ['a file, at its line', '[a](src/b%20c.ts:4:2)', '<a href="src/b%20c.ts:4:2" data-pichamber-local-path="src/b c.ts" data-pichamber-local-line="4" data-pichamber-local-column="2" class="external-link">a</a>'],
  ['a file whose address a browser would refuse', '[a](file:///x.png)', '<a href="file:///x.png" data-pichamber-local-path="/x.png" class="external-link" role="link" tabindex="0">a</a>'],
])('a link to %s', async (_, text, html) => {
  expect(await settled(text)).toBe(`<p>${html}</p>\n`);
});

test('HTML in a reply is shown, never run', async () => {
  const html = await settled('Hi <b onclick="x()">you</b>\n\n<style>@import url("//x");</style>');
  expect(html).toBe('<p>Hi &lt;b onclick=&quot;x()&quot;&gt;you&lt;/b&gt;</p>\n&lt;style&gt;@import url(&quot;//x&quot;);&lt;/style&gt;');
  expect(rules.FORBID_TAGS).toEqual(expect.arrayContaining(['script', 'style']));
});
