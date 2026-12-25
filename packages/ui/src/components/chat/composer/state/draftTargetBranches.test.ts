import { expect, test } from 'bun:test';
import { buildLocalDraftBranchOptions, shouldRefreshDraftBranchesOnDraftEntry } from './draftTargetBranches';

test('branches are read again for a new session in a Git folder only', () => {
  const draft = { enabled: true, draftOpen: true, directory: '/repo', gitAvailable: true, isGitRepository: true };
  expect(shouldRefreshDraftBranchesOnDraftEntry(draft)).toBe(true);
  for (const without of [{ enabled: false }, { draftOpen: false }, { directory: null }, { gitAvailable: false }, { isGitRepository: false }]) {
    expect(shouldRefreshDraftBranchesOnDraftEntry({ ...draft, ...without })).toBe(false);
  }
});

test.each<[string, string[] | null, string | null, string[]]>([
  ['lists local branches in order', ['z', 'remotes/origin/a', 'main', '', 'a'], 'main', ['a', 'main', 'z']],
  ['keeps a chosen branch that is gone, for sending to report', ['main'], 'deleted', ['main', 'deleted']],
  ['is empty before the branches are known', null, null, []],
])('the branch menu %s', (_, branches, chosen, listed) => {
  expect(buildLocalDraftBranchOptions(branches, chosen).map((option) => option.value)).toEqual(listed);
});
