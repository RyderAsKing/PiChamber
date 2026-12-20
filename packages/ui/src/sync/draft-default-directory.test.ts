import { describe, expect, test } from 'bun:test';

import { resolveDraftDefaultDirectory } from './draft-default-directory';

describe('resolveDraftDefaultDirectory', () => {
  test('uses the focused folder when there is one', () => {
    expect(resolveDraftDefaultDirectory('/workspace/app')).toBe('/workspace/app');
  });

  test('falls back to "Don\'t work in a folder" when no folder is focused', () => {
    expect(resolveDraftDefaultDirectory(null)).toBe('~');
    expect(resolveDraftDefaultDirectory(undefined)).toBe('~');
    expect(resolveDraftDefaultDirectory('')).toBe('~');
  });
});
