import { describe, expect, test } from 'bun:test';

import { expandHomeDirectory } from './useEffectiveDirectory';

describe('expandHomeDirectory', () => {
  test('gives the home itself for the "Don\'t work in a folder" directory', () => {
    expect(expandHomeDirectory('~', '/root', true)).toBe('/root');
    expect(expandHomeDirectory('~/notes', '/root', true)).toBe('/root/notes');
    expect(expandHomeDirectory('~/notes', '/root/', true)).toBe('/root/notes');
  });

  test('keeps the name while the home is unknown, so no other folder stands in', () => {
    expect(expandHomeDirectory('~', '/', false)).toBe('~');
    expect(expandHomeDirectory('~', '', true)).toBe('~');
    // A folder choice marks the home ready before /api/fs/home has answered.
    expect(expandHomeDirectory('~', '/', true)).toBe('~');
    expect(expandHomeDirectory('~/notes', '/', true)).toBe('~/notes');
  });

  test('leaves real paths alone', () => {
    expect(expandHomeDirectory('/srv/app', '/root', true)).toBe('/srv/app');
    expect(expandHomeDirectory('/srv/~backup', '/root', true)).toBe('/srv/~backup');
    expect(expandHomeDirectory('', '/root', true)).toBeUndefined();
    expect(expandHomeDirectory(null, '/root', true)).toBeUndefined();
  });
});
