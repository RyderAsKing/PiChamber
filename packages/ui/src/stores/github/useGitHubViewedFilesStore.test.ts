import { expect, test } from 'bun:test';
import { MAX_VIEWED_FILE_HEADS, setFileViewed, useGitHubViewedFilesStore } from './useGitHubViewedFilesStore';

test('marks are kept for the pull requests marked last', () => {
  for (let number = 1; number <= MAX_VIEWED_FILE_HEADS; number += 1) setFileViewed('h/o/r', number, 'sha', 'a.ts', true);
  setFileViewed('h/o/r', 1, 'sha', 'b.ts', true);
  setFileViewed('h/o/r', 99, 'sha', 'a.ts', true);
  const { entries } = useGitHubViewedFilesStore.getState();
  expect(Object.keys(entries)).toHaveLength(MAX_VIEWED_FILE_HEADS);
  expect(entries['h/o/r#1']?.viewed).toEqual(['a.ts', 'b.ts']);
  expect(entries['h/o/r#2']).toBeUndefined();
});
