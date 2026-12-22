import { mount } from '@/test-kit/page';
import { expect, test } from 'bun:test';
import type { ReactNode } from 'react';

import { formatCodeSelectionMarkdown, rangeToMarkdown, trimSelectionValue, wrapMarkdownSelectionForChat } from './selectionMarkdown';

/** A code block as the chat draws it: a header, and a number before every line. */
const Code = ({ lines, language = 'ts' }: { lines: string[]; language?: string }) => (
  <div data-component="markdown-code">
    <div>{language}</div>
    <pre data-md-lang={language}><code data-md-code-lines="">
      {lines.map((line, index) => <span key={line}><span data-md-code-line-number="">{index + 12}</span><span>{line}</span>{index < lines.length - 1 ? '\n' : ''}</span>)}
    </code></pre>
  </div>
);
const Block = ({ children }: { children: ReactNode }) => <div data-md-block="">{children}</div>;
const fenced = (code: string, language = 'ts') => `\`\`\`${language}\n${code}\n\`\`\``;

const selected = async (what: ReactNode, inside?: string) => {
  const { container, select } = await mount(what);
  const from = inside ? select(inside)[0]! : container;
  return rangeToMarkdown({ startContainer: from, endContainer: from, cloneContents: () => from } as unknown as Range, 'as plain text');
};

test.each<[string, ReactNode, string]>([
  ['words, with their marks', <>Use <b>this </b><i>or</i> <code>a`b</code>  <a href="/x">that</a><span> </span>now</>, 'Use **this** *or* `a\\`b` [that](/x) now'],
  ['code, without its header and line numbers', <Code lines={['range.clone()', 'next()']} />, fenced('range.clone()\nnext()')],
  ['code in a language with punctuation', <Code lines={['int x;']} language="c++" />, fenced('int x;', 'c++')],
  ['code between other text',
    <><Block><p>Call <code>go()</code> now.</p></Block><Block><Code lines={['go()']} /></Block><Block><p>Done</p></Block></>,
    `Call \`go()\` now.\n\n${fenced('go()')}\n\nDone`],
  ['headings, lists and quotes',
    <><h2>Plan</h2><ul><li>one</li><li /><li>two</li></ul><ol><li>first</li><li>second</li></ol><blockquote><p>said</p><p>so</p></blockquote></>,
    '## Plan\n\n- one\n- two\n\n1. first\n2. second\n\n> said\n> so'],
  ['nothing readable, as plain text', <p />, 'as plain text'],
])('%s', async (_, what, markdown) => {
  expect(await selected(what)).toBe(markdown);
});

test('part of one code block is still fenced, in its language', async () => {
  expect(await selected(<Code lines={['a()', 'b()']} />, 'code')).toBe(fenced('a()\nb()'));
});

test.each([
  ['indentation and blank lines stay', 'if (x) {\n  a();\n\n}', 'ts', '```ts\nif (x) {\n  a();\n\n}\n```'],
  ['line endings are made alike', 'a\r\nb\r\n', 'text', '```text\na\nb\n```'],
  ['the fence is longer than any inside', 'a\n```\nb', 'md', '````md\na\n```\nb\n````'],
])('%s', (_, code, language, markdown) => {
  expect(formatCodeSelectionMarkdown(code, language)).toBe(markdown);
});

test('a selection quoted in the message box', () => {
  expect(trimSelectionValue('  a\r\nb  ')).toBe('a\nb');
  expect(wrapMarkdownSelectionForChat('```ts\nrun();\n```')).toBe('````md\n```ts\nrun();\n```\n````');
});
