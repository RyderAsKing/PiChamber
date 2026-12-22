import { describe, expect, test } from 'bun:test';
import type { GitLogEntry } from '@/lib/api/types';
import { findDiffScrollAnchor, getRestoredDiffScrollTop } from '../diffScrollAnchor';
import { getFirstChangedModifiedLineFromPatch } from '../diffPatchUtils';
import { deriveBaseBranch, hasResolvableBaseBranch } from './baseBranch';
import { deriveBaseBranchOptions, resolveCreatePrDefaultBase } from './createPullRequestLogic';
import { describeGitChange } from './gitChangeDescriptors';
import { assignLanes } from './gitGraph';

/** Each commit's lane, then the lines drawn across its row. */
const draw = (...commits: string[]) => assignLanes(commits.map((commit) => {
  const [hash, ...parents] = commit.split(' ');
  return { hash, parents } as GitLogEntry;
})).map(({ commit, lane, connectors }) => [
  `${commit.hash} ${lane}`,
  ...connectors.map(({ type, fromLane, toLane }) => (fromLane === toLane ? `${type} ${fromLane}` : `${type} ${fromLane}>${toLane}`)),
].join(', '));

test.each([
  ['one line', ['c b', 'b a', 'a'], ['c 0, bottom-stub 0', 'b 0, commit-lane 0', 'a 0, top-stub 0']],
  ['a lone commit', ['a'], ['a 0']],
  ['two branches that meet', ['c a', 'b a', 'a'], ['c 0, bottom-stub 0', 'b 1, bottom-stub 1, passing 0', 'a 0, top-stub 0, merge-in 1>0']],
  ['a merge of three', ['m x y z', 'x', 'y', 'z'], [
    'm 0, bottom-stub 0, branch-out 0>1, branch-out 0>2',
    'x 0, top-stub 0, passing 1, passing 2', 'y 1, top-stub 1, passing 2', 'z 2, top-stub 2',
  ]],
  ['a merge of a branch already drawn, whose line runs on', ['x a', 'm b a', 'b a', 'a'], [
    'x 0, bottom-stub 0', 'm 1, bottom-stub 1, branch-out 1>0, passing 0', 'b 1, commit-lane 1, passing 0', 'a 0, top-stub 0, merge-in 1>0',
  ]],
  ['a branch in a lane that came free', ['b', 'c a', 'a'], ['b 0', 'c 0, bottom-stub 0', 'a 0, top-stub 0']],
] as const)('the graph of %s', (_, commits, rows) => {
  expect(draw(...commits)).toEqual([...rows]);
});

describe('the branch to compare with', () => {
  const from = (localBranches: string[], options: Partial<Parameters<typeof deriveBaseBranch>[0]> = {}) =>
    deriveBaseBranch({ remoteNames: new Set(['origin']), localBranches, ...options });

  test.each([
    ['is the repository\'s own default', ['next'], { defaultBranch: 'react' }, 'react'],
    ['drops the remote from its name', ['next'], { defaultBranch: 'origin/react' }, 'react'],
    ['keeps a slash that is not a remote', ['next'], { defaultBranch: 'release/2.0' }, 'release/2.0'],
    ['is what a worktree was made from, if known', ['next', 'feature'], { worktreeCreatedFromBranch: 'refs/heads/feature', defaultBranch: 'react' }, 'feature'],
    ['is never the branch itself', ['next'], { rootBranchHint: 'next', headBranch: 'next', defaultBranch: 'react' }, 'react'],
    ['is a usual name otherwise', ['develop', 'master'], {}, 'master'],
    ['is main with nothing to go by', ['next'], { rootBranchHint: 'HEAD' }, 'main'],
  ])('%s', (_, local, options, expected) => expect(from(local, options)).toBe(expected));

  test.each([
    ['main', ['main'], [], true],
    ['main', ['next'], ['origin/next'], false],
    ['main', ['next'], ['origin/main'], true],
    ['main', ['next'], ['origin/feature/main'], false],
    ['release/2.0', ['next'], ['origin/release/2.0'], true],
  ])('%s with %j here and %j there: %p', (baseBranch, localBranches, remoteBranches, expected) => {
    expect(hasResolvableBaseBranch({ baseBranch, localBranches, remoteBranches })).toBe(expected);
  });
});

describe('a new pull request', () => {
  test.each([
    [true, 'upstream-main', 'main', 'upstream-main'],
    [true, '  ', '', 'main'],
    [false, 'upstream-main', 'develop', 'develop'],
    [false, null, null, 'main'],
  ])('from a fork: %p, with defaults %p and %p, goes to %s', (isFork, upstreamDefaultBranch, defaultBranch, expected) => {
    expect(resolveCreatePrDefaultBase({ isFork, upstreamDefaultBranch, defaultBranch })).toBe(expected);
  });

  test.each([
    ['once each, never its own', ['main', 'mine', 'remotes/origin/main', 'remotes/origin/develop', 'remotes/fork/main', 'remotes/origin/mine'], 'main', ['main', 'develop']],
    ['with the default first', ['remotes/origin/a', 'remotes/origin/z'], 'z', ['z', 'a']],
    ['with a default the list lacks', ['remotes/origin/other'], 'only-there', ['only-there', 'other']],
    ['skipping broken names', ['remotes/', 'remotes/origin', 'remotes/origin/  ', 'remotes/origin/valid'], null, ['valid']],
    ['or none, to type one', ['main', 'mine'], 'main', []],
    ['or none before they load', null, 'main', []],
  ])('offers branches %s', (_, allBranches, defaultBranch, expected) => {
    expect(deriveBaseBranchOptions({ allBranches, headBranch: 'mine', defaultBranch })).toEqual(expected);
  });
});

test.each([
  ['??', '? Untracked file'], ['A ', 'A New file'], ['D ', 'D Deleted file'], ['R ', 'R Renamed file'], ['C ', 'C Copied file'],
  ['MD', 'M Modified file'], [' D', 'D Deleted file'], ['X ', 'M Modified file'],
])('git status "%s" reads as "%s"', (letters, expected) => {
  const { code, description } = describeGitChange({ path: 'a.ts', index: letters[0]!, working_dir: letters[1]! });
  expect(`${code} ${description}`).toBe(expected);
});

test.each([
  ['the first added line, not where its context starts', '@@ -56,4 +56,5 @@\n same 56\n same 57\n+new 58\n same 59', 58],
  ['the line after a removed one', '@@ -10,3 +10,2 @@\n same 10\n-gone\n same 11', 11],
  ['nothing without lines', 'Binary files a/x.png and b/x.png differ', null],
])('the editor opens at %s', (_, patch, line) => {
  expect(getFirstChangedModifiedLineFromPatch(patch)).toBe(line);
});

test('a refreshed list of diffs stays at the file being read', () => {
  const [first, second, third] = [{ path: 'a.ts', top: -200 }, { path: 'b.ts', top: 80 }, { path: 'c.ts', top: 240 }];
  expect(findDiffScrollAnchor(100, [third, second, first])).toEqual({ path: 'b.ts', topOffset: -20 });
  expect(findDiffScrollAnchor(50, [third, second])).toEqual({ path: 'b.ts', topOffset: 30 });
  expect(findDiffScrollAnchor(100, [])).toBeNull();
  expect(getRestoredDiffScrollTop(500, -20, 80, 1000)).toBe(600);
  expect(getRestoredDiffScrollTop(950, -20, 80, 1000)).toBe(1000);
});
