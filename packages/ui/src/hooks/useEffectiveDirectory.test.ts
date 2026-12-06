import { describe, expect, test } from 'bun:test';

import { expandHomeDirectory } from './useEffectiveDirectory';

describe('expandHomeDirectory', () => {
  test('gives the home itself for the "Don\'t work in a folder" directory', () => {
    expect(expandHomeDirectory('~', '/root', true)).toBe('/root');
    expect(expandHomeDirectory('~/notes', '/root', true)).toBe('/root/notes');
    expect(expandHomeDirectory('~/notes', '/root/', true)).toBe('/root/notes');
  });

  test('gives no directory while the home is unknown', () => {
    expect(expandHomeDirectory('~', '/', false)).toBeUndefined();
    expect(expandHomeDirectory('~', '', true)).toBeUndefined();
    // A folder choice marks the home ready before /api/fs/home has answered.
    expect(expandHomeDirectory('~', '/', true)).toBeUndefined();
    expect(expandHomeDirectory('~/notes', '/', true)).toBeUndefined();
  });

  test('leaves real paths alone', () => {
    expect(expandHomeDirectory('/srv/app', '/root', true)).toBe('/srv/app');
    expect(expandHomeDirectory('/srv/~backup', '/root', true)).toBe('/srv/~backup');
    expect(expandHomeDirectory('', '/root', true)).toBeUndefined();
    expect(expandHomeDirectory(null, '/root', true)).toBeUndefined();
  });
});
