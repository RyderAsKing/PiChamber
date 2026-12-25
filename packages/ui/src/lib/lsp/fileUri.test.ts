import { describe, expect, test } from 'bun:test';
import { pathToFileUri } from './fileUri';

describe('pathToFileUri', () => {
  test('converts an absolute POSIX path', () => {
    expect(pathToFileUri('/home/user/main.ts')).toBe('file:///home/user/main.ts');
  });

  test('percent-encodes spaces in a POSIX path', () => {
    expect(pathToFileUri('/home/a b/notes and docs.ts')).toBe(
      'file:///home/a%20b/notes%20and%20docs.ts',
    );
  });

  test('percent-encodes non-ASCII characters as UTF-8', () => {
    expect(pathToFileUri('/home/josé/naïve.ts')).toBe('file:///home/jos%C3%A9/na%C3%AFve.ts');
  });

  test('keeps every segment of a nested POSIX path', () => {
    expect(pathToFileUri('/srv/app/src/components/deep/file.tsx')).toBe(
      'file:///srv/app/src/components/deep/file.tsx',
    );
  });

  test('converts a Windows drive path with backslashes', () => {
    expect(pathToFileUri('C:\\a b\\x.ts')).toBe('file:///c%3A/a%20b/x.ts');
  });

  test('lowercases the Windows drive letter', () => {
    expect(pathToFileUri('D:\\Users\\Me\\App.ts')).toBe('file:///d%3A/Users/Me/App.ts');
  });

  test('converts a Windows drive path that already uses forward slashes', () => {
    expect(pathToFileUri('C:/a b/x.ts')).toBe('file:///c%3A/a%20b/x.ts');
  });

  test('encodes spaces and non-ASCII characters in nested Windows paths', () => {
    expect(pathToFileUri('C:\\Users\\José\\My Projects\\a b.ts')).toBe(
      'file:///c%3A/Users/Jos%C3%A9/My%20Projects/a%20b.ts',
    );
  });
});
