import { afterEach, describe, expect, test } from 'bun:test';
import { getDeferredSafeStorage } from '@/stores/utils/safeStorage';
import {
  FOLDER_FILTER_ALL,
  FOLDER_FILTER_HOME,
  applyFolderFilter,
  buildFolderFilterOptions,
  folderFilterLabel,
  readFolderFilter,
  resolveFolderFilter,
  writeFolderFilter,
} from './sidebarFolderFilter';

const folders = [
  { id: 'alpha', label: 'Alpha' },
  { id: 'beta', label: 'Beta' },
];

const input = {
  sections: [{ project: { id: 'alpha' } }, { project: { id: 'beta' } }],
  homeSection: { project: { id: '__home__' } },
  archived: [
    { id: 'a1', project: { id: 'alpha' }, globalSession: false },
    { id: 'h1', project: { id: '__home__' }, globalSession: true },
    { id: 'b1', project: { id: 'beta' }, globalSession: false },
  ],
};

describe('sidebar folder filter', () => {
  afterEach(() => {
    writeFolderFilter(FOLDER_FILTER_ALL);
  });

  test('lists All folders, then No folder when home holds sessions, then the folders in order', () => {
    expect(buildFolderFilterOptions(folders, true)).toEqual([
      { id: FOLDER_FILTER_ALL, label: 'All folders' },
      { id: FOLDER_FILTER_HOME, label: 'No folder' },
      ...folders,
    ]);
    expect(buildFolderFilterOptions(folders, false).map((option) => option.id)).toEqual([FOLDER_FILTER_ALL, 'alpha', 'beta']);
  });

  test('a selection whose option disappeared falls back to All', () => {
    const options = buildFolderFilterOptions(folders, false);
    expect(resolveFolderFilter('beta', options)).toBe('beta');
    expect(resolveFolderFilter('gamma', options)).toBe(FOLDER_FILTER_ALL);
    expect(resolveFolderFilter(FOLDER_FILTER_HOME, options)).toBe(FOLDER_FILTER_ALL);
    expect(folderFilterLabel('beta', options)).toBe('Beta');
    expect(folderFilterLabel('gamma', options)).toBe('All folders');
  });

  test('All leaves every section and shelf row', () => {
    expect(applyFolderFilter(input, FOLDER_FILTER_ALL)).toBe(input);
  });

  test('a folder keeps only its section and archived rows, without No folder', () => {
    const result = applyFolderFilter(input, 'beta');
    expect(result.sections.map((section) => section.project.id)).toEqual(['beta']);
    expect(result.homeSection).toBeNull();
    expect(result.archived.map((row) => row.id)).toEqual(['b1']);
  });

  test('No folder keeps only home sessions', () => {
    const result = applyFolderFilter(input, FOLDER_FILTER_HOME);
    expect(result.sections).toEqual([]);
    expect(result.homeSection).toBe(input.homeSection);
    expect(result.archived.map((row) => row.id)).toEqual(['h1']);
  });

  test('remembers the selection per device', () => {
    const storage = getDeferredSafeStorage();
    storage.removeItem('oc.sidebar.folderFilter');
    expect(readFolderFilter()).toBe(FOLDER_FILTER_ALL);
    writeFolderFilter('beta');
    expect(readFolderFilter()).toBe('beta');
  });
});
