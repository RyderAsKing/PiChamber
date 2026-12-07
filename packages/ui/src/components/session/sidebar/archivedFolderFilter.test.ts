import { describe, expect, test } from 'bun:test';

import { getDeferredSafeStorage } from '@/stores/utils/safeStorage';
import type { ThreadsListItem } from './SidebarThreadsList';
import {
  ARCHIVED_FOLDER_FILTER_ALL,
  ARCHIVED_FOLDER_FILTER_HOME,
  buildArchivedFolderFilterOptions,
  filterArchivedRows,
  readArchivedFolderFilter,
  resolveArchivedFolderFilter,
  writeArchivedFolderFilter,
} from './archivedFolderFilter';

const item = (id: string, projectId: string, projectLabel: string, globalSession = false): ThreadsListItem => ({
  node: { session: { id, title: id, directory: '/work', time: { created: 1, updated: 1 } }, children: [] },
  project: { id: projectId, label: projectLabel, normalizedPath: `/work/${projectId}` },
  projectLabel,
  isPinned: false,
  timestamp: 1,
  globalSession,
} as unknown as ThreadsListItem);

const rows = [
  item('r-alpha', 'alpha', 'Alpha'),
  item('r-home', '__home__', 'No folder', true),
  item('r-beta', 'beta', 'Beta'),
];

describe('archivedFolderFilter', () => {
  test('lists All, No folder, and the folders that hold archived sessions in sidebar order', () => {
    const options = buildArchivedFolderFilterOptions(rows, ['gamma', 'beta', 'alpha']);

    expect(options).toEqual([
      { id: ARCHIVED_FOLDER_FILTER_ALL, label: 'All sessions' },
      { id: ARCHIVED_FOLDER_FILTER_HOME, label: 'No folder' },
      { id: 'beta', label: 'Beta' },
      { id: 'alpha', label: 'Alpha' },
    ]);
  });

  test('leaves No folder out when home holds no archived session', () => {
    const options = buildArchivedFolderFilterOptions([rows[0]!], ['alpha']);

    expect(options.map((option) => option.id)).toEqual([ARCHIVED_FOLDER_FILTER_ALL, 'alpha']);
  });

  test('falls back to All when the stored selection lost its option', () => {
    const options = buildArchivedFolderFilterOptions(rows, ['alpha']);

    // 'gamma' holds no archived session and no project order entry.
    expect(resolveArchivedFolderFilter('gamma', options)).toBe(ARCHIVED_FOLDER_FILTER_ALL);
    expect(resolveArchivedFolderFilter(ARCHIVED_FOLDER_FILTER_HOME, options)).toBe(ARCHIVED_FOLDER_FILTER_HOME);
    expect(resolveArchivedFolderFilter('alpha', options)).toBe('alpha');
  });
  test('filters the rows by All, No folder, or one folder', () => {
    expect(filterArchivedRows(rows, ARCHIVED_FOLDER_FILTER_ALL)).toHaveLength(3);
    expect(filterArchivedRows(rows, ARCHIVED_FOLDER_FILTER_HOME).map((row) => row.node.session.id))
      .toEqual(['r-home']);
    expect(filterArchivedRows(rows, 'beta').map((row) => row.node.session.id))
      .toEqual(['r-beta']);
  });

  test('remembers the selection per device', () => {
    const storage = getDeferredSafeStorage();
    const key = 'oc.sidebar.archivedFolderFilter';
    const previous = storage.getItem(key);
    try {
      writeArchivedFolderFilter('beta');
      expect(readArchivedFolderFilter()).toBe('beta');
      writeArchivedFolderFilter(ARCHIVED_FOLDER_FILTER_ALL);
      expect(readArchivedFolderFilter()).toBe(ARCHIVED_FOLDER_FILTER_ALL);
    } finally {
      if (previous === null) storage.setItem(key, ARCHIVED_FOLDER_FILTER_ALL);
      else storage.setItem(key, previous);
    }
  });
});
