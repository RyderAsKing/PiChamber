import { mount } from '@/test-kit/page';
import { expect, test } from 'bun:test';
import type React from 'react';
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
const MathML = 'math' as unknown as React.FC<React.PropsWithChildren>;
const Table = () => (
  <table>
    <thead><tr><th>Name</th><th>Value</th></tr></thead>
    <tbody><tr><td><b>a</b></td><td><code>x|y</code></td></tr><tr><td>b</td></tr></tbody>
  </table>
);
const Block = ({ children }: { children: ReactNode }) => <div data-md-block="">{children}</div>;
const fenced = (code: string, language = 'ts') => `\`\`\`${language}\n${code}\n\`\`\``;

/** What selecting everything, or all of `inside`, gives. */
const selected = async (what: ReactNode, inside?: string) => {
  const { container, select } = await mount(what);
  const from = inside ? select(inside)[0]! : container;
  return rangeToMarkdown({ startContainer: from, endContainer: from, commonAncestorContainer: from, cloneContents: () => from } as unknown as Range, 'as plain text');
};
/** What dragging over the elements that match gives. They stand side by side. */
const dragged = async (what: ReactNode, over: string) => {
  const { select } = await mount(what);
  const found = select(over);
  const parent = found[0]!.parentElement;
  const range = { startContainer: found[0], endContainer: found.at(-1), commonAncestorContainer: parent, cloneContents: () => ({ childNodes: found }) };
  return rangeToMarkdown(range as unknown as Range, 'as plain text');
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
    '## Plan\n\n- one\n- two\n\n1. first\n2. second\n\n> said\n>\n> so'],
  ['lists in lists, and code in them',
    <ol start={3}><li><p>Do <b>this</b></p><ul><li><input type="checkbox" checked readOnly /> one</li><li>two</li></ul></li><li>Run<Code lines={['a()', '', 'b()']} /></li></ol>,
    '3. Do **this**\n   - [x] one\n   - two\n4. Run\n\n   ```ts\n   a()\n\n   b()\n   ```'],
  ['a table, without the menus the chat adds',
    <div><div><div data-md-menu="table-copy"><button>CSV</button></div></div><div><Table /></div></div>,
    '| Name | Value |\n| --- | --- |\n| **a** | `x\\|y` |\n| b |  |'],
  ['a formula, as it was written',
    <p>So <span className="katex"><span><MathML><span>x2</span>{'x^2'}</MathML></span><span aria-hidden="true">x2</span></span> <del>holds</del></p>,
    'So \\(x^2\\) ~~holds~~'],
  ['nothing readable, as plain text', <p />, 'as plain text'],
])('%s', async (_, what, markdown) => {
  expect(await selected(what)).toBe(markdown);
});

test('some of the items, rows, or cells keep their list or table', async () => {
  const list = <ol><li>one</li><li className="picked">two</li><li className="picked">three</li></ol>;
  expect(await dragged(list, '.picked')).toBe('2. two\n3. three');
  expect(await dragged(<Table />, 'th')).toBe('| Name | Value |\n| --- | --- |');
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
