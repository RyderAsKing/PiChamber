import { describe, expect, test } from 'bun:test';

import { parseGitHubLinkInput } from './issueLogic';

const HELLO = 'github.com/octocat/hello-world';
const OTHER = 'github.com/Octocat/other';

describe('parseGitHubLinkInput', () => {
  test.each([
    ['#123', { number: 123, ref: null, kind: null }],
    ['octocat/hello-world#7', { number: 7, ref: HELLO, kind: null }],
    ['https://github.com/octocat/other/issues/42', { number: 42, ref: OTHER, kind: 'issue' }],
    ['https://github.com/octocat/hello-world/pull/9/files', { number: 9, ref: HELLO, kind: 'pr' }],
    ['evil/repo#7', 'out of scope'],
    ['https://github.com/evil/repo/issues/1', 'out of scope'],
    ['https://evil.example/octocat/other/issues/1', 'out of scope'],
    ['some search text', null],
    ['', null],
  ] as const)('%s', (input, expected) => {
    expect(parseGitHubLinkInput(input, [HELLO, OTHER])).toEqual(
      expected === 'out of scope' ? { link: null, outOfScope: true } : { link: expected, outOfScope: false },
    );
  });
});
