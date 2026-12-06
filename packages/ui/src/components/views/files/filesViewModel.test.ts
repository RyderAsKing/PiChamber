import { describe, expect, test } from 'bun:test';

import {
  getAncestorPaths,
  getDisplayPath,
  isPathWithinRoot,
} from './filesViewModel';

describe('filesViewModel filesystem roots', () => {
  test('treats every absolute path as inside /', () => {
    expect(isPathWithinRoot('/bin', '/')).toBe(true);
    expect(isPathWithinRoot('/', '/')).toBe(true);
    expect(isPathWithinRoot('/bin/bash', '/')).toBe(true);
    expect(isPathWithinRoot('relative/path', '/')).toBe(false);
    expect(isPathWithinRoot('', '/')).toBe(false);
  });

  test('treats drive children as inside a Windows drive root', () => {
    expect(isPathWithinRoot('C:/Windows', 'C:/')).toBe(true);
    expect(isPathWithinRoot('c:/windows', 'C:/')).toBe(true);
    expect(isPathWithinRoot('C:/', 'C:/')).toBe(true);
    expect(isPathWithinRoot('D:/other', 'C:/')).toBe(false);
  });

  test('still rejects sibling prefixes for normal roots', () => {
    expect(isPathWithinRoot('/repo', '/repo')).toBe(true);
    expect(isPathWithinRoot('/repo/a.ts', '/repo')).toBe(true);
    expect(isPathWithinRoot('/repo2/x.ts', '/repo')).toBe(false);
    expect(isPathWithinRoot('/other/file.ts', '/repo')).toBe(false);
  });

  test('builds ancestors without doubling the root slash', () => {
    expect(getAncestorPaths('/a/b', '/')).toEqual(['/a']);
    expect(getAncestorPaths('/a', '/')).toEqual([]);
    expect(getAncestorPaths('C:/a/b', 'C:/')).toEqual(['C:/a']);
    expect(getAncestorPaths('/repo/a/b', '/repo')).toEqual(['/repo/a']);
    expect(getAncestorPaths('/other/a', '/repo')).toEqual([]);
  });

  test('displays root children as relative paths', () => {
    expect(getDisplayPath('/', '/bin')).toBe('bin');
    expect(getDisplayPath('/', '/bin/bash')).toBe('bin/bash');
    expect(getDisplayPath('C:/', 'C:/Windows')).toBe('Windows');
    expect(getDisplayPath('/repo', '/repo/a/b.ts')).toBe('a/b.ts');
    expect(getDisplayPath('/repo', '/other/file.ts')).toBe('/other/file.ts');
  });
});
