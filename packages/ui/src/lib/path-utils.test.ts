import { describe, expect, test } from 'bun:test';

import {
  getDirectoryForFilePath,
  getRelativeFilePath,
  isAbsoluteFilePath,
  isFilePathWithinDirectory,
  normalizeFilePath,
  toAbsoluteFilePath,
} from './path-utils';

describe('path-utils', () => {
  test('normalizes Windows paths without losing drive roots', () => {
    expect(normalizeFilePath('C:\\Users\\Bohdan Triapitsyn\\projects\\pichamber\\')).toBe('C:/Users/Bohdan Triapitsyn/projects/pichamber');
    expect(normalizeFilePath('C:/')).toBe('C:/');
    expect(normalizeFilePath('\\\\server\\share\\project')).toBe('//server/share/project');
  });

  test('recognizes Windows absolute paths', () => {
    expect(isAbsoluteFilePath('C:/Users/file.ts')).toBe(true);
    expect(isAbsoluteFilePath('C:\\Users\\file.ts')).toBe(true);
    expect(isAbsoluteFilePath('C:relative/file.ts')).toBe(false);
    expect(isAbsoluteFilePath('src/file.ts')).toBe(false);
  });

  test('does not prefix Windows absolute targets with the workspace directory', () => {
    expect(toAbsoluteFilePath('C:/Users/Bohdan Triapitsyn/projects/pichamber', 'C:/Users/Bohdan Triapitsyn/projects/pichamber/packages/ui/Button.tsx')).toBe(
      'C:/Users/Bohdan Triapitsyn/projects/pichamber/packages/ui/Button.tsx',
    );
  });

  test('joins relative targets under Windows workspaces', () => {
    expect(toAbsoluteFilePath('C:/Users/Bohdan Triapitsyn/projects/pichamber', 'packages/ui/Button.tsx')).toBe(
      'C:/Users/Bohdan Triapitsyn/projects/pichamber/packages/ui/Button.tsx',
    );
    expect(toAbsoluteFilePath('C:/Users/Bohdan Triapitsyn/projects/pichamber/packages/ui', '../web/package.json')).toBe(
      'C:/Users/Bohdan Triapitsyn/projects/pichamber/packages/web/package.json',
    );
  });

  test('compares Windows workspace containment case-insensitively', () => {
    expect(isFilePathWithinDirectory(
      'c:/users/bohdan triapitsyn/projects/pichamber/packages/ui/button.tsx',
      'C:/Users/Bohdan Triapitsyn/projects/pichamber',
    )).toBe(true);
    expect(getRelativeFilePath(
      'C:/Users/Bohdan Triapitsyn/projects/pichamber/packages/ui/Button.tsx',
      'c:/users/bohdan triapitsyn/projects/pichamber',
    )).toBe('packages/ui/Button.tsx');
  });

  test('falls back to file parent when current directory does not contain the path', () => {
    expect(getDirectoryForFilePath(
      'C:/Users/Bohdan Triapitsyn/projects/other',
      'C:/Users/Bohdan Triapitsyn/projects/pichamber/packages/ui/Button.tsx',
    )).toBe('C:/Users/Bohdan Triapitsyn/projects/pichamber/packages/ui');
    expect(getDirectoryForFilePath('', '/tmp/file.txt')).toBe('/tmp');
  });

  test('contains paths directly under filesystem and drive roots', () => {
    expect(isFilePathWithinDirectory('/bin', '/')).toBe(true);
    expect(isFilePathWithinDirectory('/', '/')).toBe(true);
    expect(isFilePathWithinDirectory('relative/path', '/')).toBe(false);
    expect(isFilePathWithinDirectory('C:/Windows', 'C:/')).toBe(true);
    expect(isFilePathWithinDirectory('c:/windows', 'C:/')).toBe(true);
    expect(isFilePathWithinDirectory('D:/other', 'C:/')).toBe(false);
    expect(getRelativeFilePath('/bin/bash', '/')).toBe('bin/bash');
    expect(getRelativeFilePath('C:/a/b.txt', 'C:/')).toBe('a/b.txt');
  });
});
