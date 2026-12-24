import { describe, expect, test } from 'bun:test';
import {
  absolutePathToDisplayPath,
  appendBrowsePathSegment,
  canNavigateUp,
  collapsePathSeparators,
  displayPathToAbsolutePath,
  getAbsoluteParentPath,
  getBrowseCurrentFolderName,
  getBrowseParentPath,
  isFullPath,
  normalizeDirectoryPath,
  preserveRootSeparator,
  resolveInitialBrowseQuery,
} from './directoryExplorerPaths';

describe('directoryExplorerPaths', () => {
  test('treats home as the top of the browse tree', () => {
    expect(getBrowseParentPath('~/')).toBeNull();
    expect(canNavigateUp('~/')).toBe(false);
    expect(getBrowseCurrentFolderName('~/')).toBeNull();
  });

  test('names the current folder and returns its parent path', () => {
    expect(getBrowseParentPath('~/Projects/')).toBe('~/');
    expect(canNavigateUp('~/Projects/')).toBe(true);
    expect(getBrowseCurrentFolderName('~/Projects/')).toBe('Projects');
    expect(getBrowseParentPath('~/Projects/app/')).toBe('~/Projects/');
    expect(getBrowseCurrentFolderName('~/Projects/app/')).toBe('app');
  });

  test('does not treat a typed leaf as a navigable folder', () => {
    expect(canNavigateUp('~/Projects')).toBe(false);
    expect(getBrowseCurrentFolderName('~/Projects')).toBeNull();
  });

  test('appends browse segments onto the current directory', () => {
    expect(appendBrowsePathSegment('~/Projects/', 'app')).toBe('~/Projects/app/');
    expect(appendBrowsePathSegment('~/Projects/app', 'src')).toBe('~/Projects/src/');
  });

  test('round-trips home-relative display paths', () => {
    const home = '/Users/ryder';
    expect(displayPathToAbsolutePath('~/Projects/', home)).toBe('/Users/ryder/Projects/');
    expect(absolutePathToDisplayPath('/Users/ryder', home)).toBe('~/');
    expect(absolutePathToDisplayPath('/Users/ryder/Projects', home)).toBe('~/Projects/');
    expect(absolutePathToDisplayPath('/opt/src', home)).toBe('/opt/src/');
  });

  test('normalizes directory identity without trailing separators', () => {
    expect(normalizeDirectoryPath('/Users/Ryder/Projects/')).toBe('/users/ryder/projects');
    expect(normalizeDirectoryPath('C:\\Users\\Ryder\\Projects')).toBe('c:/users/ryder/projects');
  });

  test('stops navigating up at Windows drive roots and UNC share roots', () => {
    expect(getBrowseParentPath('C:/')).toBeNull();
    expect(getBrowseParentPath('C:/source/')).toBe('C:/');
    expect(getBrowseParentPath('//server/share/')).toBeNull();
    expect(getBrowseParentPath('//server/share/repo/')).toBe('//server/share/');
  });

  test('resolves the initial browse query from defaultProjectsDir', () => {
    const winHome = 'C:\\Users\\dev';
    expect(resolveInitialBrowseQuery(null, winHome)).toBe('~/');
    expect(resolveInitialBrowseQuery('   ', winHome)).toBe('~/');
    expect(resolveInitialBrowseQuery('C:\\source', winHome)).toBe('C:/source/');
    expect(resolveInitialBrowseQuery('C:\\', winHome)).toBe('C:/');
    expect(resolveInitialBrowseQuery('C:\\Users\\dev\\code', winHome)).toBe('~/code/');
    expect(resolveInitialBrowseQuery('~/code', winHome)).toBe('~/code/');
  });

  test('preserves case-sensitive POSIX paths while matching Windows paths case-insensitively', () => {
    expect(absolutePathToDisplayPath('/home/Dev/repos', '/home/dev')).toBe('/home/Dev/repos/');
    expect(absolutePathToDisplayPath('/home/dev/repos', '/home/dev')).toBe('~/repos/');
    expect(absolutePathToDisplayPath('c:\\Users\\DEV\\code', 'C:\\Users\\dev')).toBe('~/code/');
  });

  test('preserves drive root separators and UNC prefixes when collapsing slashes', () => {
    expect(preserveRootSeparator('C:/')).toBe('C:/');
    expect(preserveRootSeparator('C:///')).toBe('C:/');
    expect(preserveRootSeparator('C:/source/')).toBe('C:/source');
    expect(preserveRootSeparator('/')).toBe('/');

    expect(collapsePathSeparators('//server//share///repo//', 'C:\\Users\\dev')).toBe('//server/share/repo/');
    expect(collapsePathSeparators('\\\\server\\share\\\\repo', 'C:/Users/dev')).toBe('//server/share/repo');
    expect(collapsePathSeparators('/opt//source///repo', '/home/dev')).toBe('/opt/source/repo');
    // Not a share on Linux or macOS: one folder must not become two projects.
    expect(collapsePathSeparators('//opt/source', '/home/dev')).toBe('/opt/source');
    expect(resolveInitialBrowseQuery('//opt/source', '/home/dev')).toBe('/opt/source/');
    expect(resolveInitialBrowseQuery('\\\\server\\share', 'C:\\Users\\dev')).toBe('//server/share/');
  });

  test('tells a full path from a relative one', () => {
    expect(['/srv', '~', '~/code', '~\\code', 'C:\\source', 'c:', '\\\\server\\share'].filter((path) => !isFullPath(path))).toEqual([]);
    expect(['', 'code', './code', '../code', '~other', 'abc:/x'].filter(isFullPath)).toEqual([]);
  });

  test('resolves absolute parent paths and handles root home directory expansion', () => {
    expect(displayPathToAbsolutePath('~/code', '/')).toBe('/code');

    expect(getAbsoluteParentPath('/home/dev/new/')).toBe('/home/dev');
    expect(getAbsoluteParentPath('/home')).toBe('/');
    expect(getAbsoluteParentPath('/')).toBeNull();
    expect(getAbsoluteParentPath('C:/source/new/')).toBe('C:/source');
    expect(getAbsoluteParentPath('C:/source')).toBe('C:/');
    expect(getAbsoluteParentPath('C:/')).toBeNull();
    expect(getAbsoluteParentPath('//server/share/new/')).toBe('//server/share');
    expect(getAbsoluteParentPath('//server/share')).toBeNull();
  });
});
