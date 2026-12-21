import { expect, test } from 'bun:test';

import { prepareUserMarkdownContent } from './userTextPartContent';

const skill = '[/skill:code-review](#pichamber-skill:code-review)';

test.each([
  ['HTML shows as typed', `<b>a</b> & "b" 'c'`, '&lt;b&gt;a&lt;/b&gt; &amp; &quot;b&quot; &#x27;c&#x27;'],
  ['line breaks stay, except that fenced code is left alone',
    'one\ntwo\n```rust\nVec<i32> -> x\ny\n```\nthree', 'one  \ntwo  \n```rust\nVec<i32> -> x\ny\n```  \nthree'],
  ['known skills become links', '/skill:code-review\nrun /skill:code-review now', `${skill}  \nrun ${skill} now`],
  ['unknown skills, plain commands and paths do not', '/skill:other /code-review a/skill:code-review', '/skill:other /code-review a/skill:code-review'],
])('%s', (_name, textContent, expected) => {
  expect(prepareUserMarkdownContent({ textContent, skillNames: new Set(['code-review']) })).toBe(expected);
});
