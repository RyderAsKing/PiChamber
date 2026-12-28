import { describe, expect, test } from 'bun:test';
import * as fileUriModule from './fileUri';
import { pathToFileUri } from './fileUri';

// `fileUriToPath` is the new reverse conversion. Read it through the module
// namespace so a missing export fails these cases behaviorally instead of
// breaking the whole file at import time.
type FileUriModule = { fileUriToPath?: (uri: string) => string | null };

const fileUriToPath = (uri: string): string | null => {
  const convert = (fileUriModule as FileUriModule).fileUriToPath;
  if (!convert) throw new Error('fileUriToPath is not exported from ./fileUri');
  return convert(uri);
};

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

describe('fileUriToPath', () => {
  test('converts a POSIX file URI and percent-decodes its path', () => {
    expect(fileUriToPath('file:///home/viktor/a%20b.php')).toBe('/home/viktor/a b.php');
  });

  test('decodes UTF-8 percent escapes', () => {
    expect(fileUriToPath('file:///home/jos%C3%A9/na%C3%AFve.ts')).toBe('/home/josé/naïve.ts');
  });

  test('keeps an unescaped POSIX path unchanged', () => {
    expect(fileUriToPath('file:///srv/app/src/main.ts')).toBe('/srv/app/src/main.ts');
  });

  test('removes the leading slash before a Windows drive letter', () => {
    expect(fileUriToPath('file:///C:/dir/a.ts')).toBe('C:/dir/a.ts');
  });

  test('decodes a Windows drive URI with escaped segments', () => {
    expect(fileUriToPath('file:///C:/a%20b/x.ts')).toBe('C:/a b/x.ts');
  });

  test('returns null for a non-file scheme', () => {
    expect(fileUriToPath('https://example.com/a.ts')).toBeNull();
    expect(fileUriToPath('untitled:Untitled-1')).toBeNull();
  });

  test('returns null for an empty path', () => {
    expect(fileUriToPath('file:///')).toBeNull();
    expect(fileUriToPath('file://')).toBeNull();
  });

  test('returns null for malformed URIs', () => {
    expect(fileUriToPath('not a uri')).toBeNull();
    expect(fileUriToPath('')).toBeNull();
    // Invalid UTF-8 percent sequence: decoding must fail closed, not throw.
    expect(fileUriToPath('file:///home/%E0%A4%A')).toBeNull();
  });
});
