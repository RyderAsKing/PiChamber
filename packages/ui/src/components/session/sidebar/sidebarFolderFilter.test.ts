import { beforeEach, describe, expect, test } from 'bun:test';
import { getDeferredSafeStorage } from '@/stores/utils/safeStorage';
import {
  FOLDER_FILTER_ALL,
  readFolderFilter,
  resolveFolderFilter,
  writeFolderFilter,
  type FolderFilterOption,
} from './sidebarFolderFilter';

const storageKey = 'oc.sidebar.folderFilter';
const options: FolderFilterOption[] = [
  { id: FOLDER_FILTER_ALL, label: 'All folders' },
  { id: 'a', label: 'Alpha', directory: '/a' },
  { id: 'b', label: 'Beta', directory: '/b' },
];

beforeEach(() => {
  getDeferredSafeStorage().removeItem(storageKey);
});

describe('sidebar folder filter persistence', () => {
  test('reads a legacy single folder value', () => {
    getDeferredSafeStorage().setItem(storageKey, 'b');
    expect(readFolderFilter()).toEqual(['b']);
  });

  test('round trips multiple folders and removes an empty selection', () => {
    writeFolderFilter(['a', 'b', 'a', FOLDER_FILTER_ALL]);
    expect(readFolderFilter()).toEqual(['a', 'b']);
    writeFolderFilter([]);
    expect(readFolderFilter()).toEqual([]);
  });

  test('treats malformed stored data as All folders', () => {
    getDeferredSafeStorage().setItem(storageKey, 'null');
    expect(readFolderFilter()).toEqual([]);
  });

  test('drops missing folders from the resolved selection', () => {
    expect(resolveFolderFilter(['a', 'missing'], options)).toEqual([options[1]]);
  });
});
