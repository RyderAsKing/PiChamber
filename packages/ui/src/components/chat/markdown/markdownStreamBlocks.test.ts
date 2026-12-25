import { expect, test } from 'bun:test';
import { marked, type Tokens } from 'marked';

import { IncrementalMarkdownStream, isLiveMarkdownTailAppend, isPreformattedLiveMarkdown } from './markdownStreamBlocks';

const reply = `# Title

First paragraph with **strong** and \`code\`.

- one
- two

\`\`\`ts
const x = 1

still inside the fence
\`\`\`

> quote with lazy
continuation line

Closing paragraph.

One more.`;
const parts = (text: string, stream = new IncrementalMarkdownStream()) => stream.update(text).map(({ mode, src }) => `${mode}: ${src}`);

test('a reply arriving in pieces is split as if it had come at once, reading only its end again', () => {
  let read = 0;
  const stream = new IncrementalMarkdownStream((text) => {
    read += text.length;
    return marked.lexer(text) as Tokens.Generic[];
  });
  for (let end = 8; end < reply.length + 8; end += 8) expect(parts(reply.slice(0, end), stream)).toEqual(parts(reply.slice(0, end)));
  expect(read).toBeLessThan((reply.length ** 2) / 8 / 2);
  // A different reply starts over.
  expect(parts('Other.\n\nText.', stream)).toEqual(['full: Other.', 'live: Text.']);
});

test.each([
  ['only the last part is live', 'Hello **you**.\n\nMore', ['full: Hello **you**.', 'live: More']],
  ['unfinished marks are closed once a part is left behind', 'Hello **you\n\nMore', ['full: Hello **you**', 'live: More']],
  ['an open code block is live as it is', 'Hi\n\n```ts\nconst **x', ['full: Hi', 'live: ```ts\nconst **x']],
  ['references need the whole text', 'See [a][1].\n\n[1]: https://a.test\n\nMore', ['live: See [a][1].\n\n[1]: https://a.test\n\nMore']],
  ['blank text', '\n\n', ['live: \n\n']],
])('%s', (_, text, expected) => {
  expect(parts(text)).toEqual(expected);
  expect(new IncrementalMarkdownStream().update(text).some(({ highlight }) => highlight)).toBe(false);
});

test.each([
  ['```ts\nx', true], ['\n~~~\nx', true], ['- one', true], ['2. two', true], ['> quote', true],
  ['The night arrives,\nand I take stock', false], ['-5 degrees', false],
])('the line breaks of %p are kept while it arrives: %p', (text, kept) => {
  expect(isPreformattedLiveMarkdown(text)).toBe(kept);
});

test.each([
  ['more words', 'Hello.\n\nMore', 'Hello.\n\nMore words', true],
  ['a new part', 'Hello.', 'Hello.\n\nMore', false],
  ['another start', 'Hello.\n\nMore', 'Bye.\n\nMore', false],
  ['the first words', '', 'Hello', false],
])('adding %s only extends the live end: %p', (_, before, after, extended) => {
  const stream = new IncrementalMarkdownStream();
  expect(isLiveMarkdownTailAppend(before ? stream.update(before) : null, stream.update(after))).toBe(extended);
});
