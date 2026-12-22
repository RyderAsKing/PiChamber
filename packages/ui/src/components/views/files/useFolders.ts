import React from 'react';
import { create } from 'zustand';

import { useRuntimeAPIs } from '@/hooks/useRuntimeAPIs';
import type { FilesAPI } from '@/lib/api/types';
import { isAbsoluteFilePath, normalizeFilePath } from '@/lib/path-utils';
import { getRuntimeKey } from '@/lib/runtime-switch';
import { useFilesViewTabsStore } from '@/stores/useFilesViewTabsStore';
import { joinPath, listNodes, type FileNode } from './filesViewModel';
import { errorMessage } from '@/lib/errorMessage';

/** Asked for but not there yet when it has neither. A failed refresh keeps the last listing. */
type Folder = { nodes?: FileNode[]; error?: string };
type Listing = Record<string, Folder>;

const MAX_LISTINGS = 8;
const AT_ONCE = 3;
const NOTHING: Listing = {};

/** The folders seen of each project, so a tree that is opened again is there at once. */
const useListings = create<Record<string, Listing>>()(() => ({}));
const latest = new Map<string, number>();

const update = (key: string, path: string, change: (folder: Folder) => Folder) => {
  const { [key]: listing = NOTHING, ...others } = useListings.getState();
  const folder = listing[path] ?? {};
  const next = change(folder);
  if (next === folder && path in listing) return;
  const kept = Object.entries(others).slice(1 - MAX_LISTINGS);
  useListings.setState({ ...Object.fromEntries(kept), [key]: { ...listing, [path]: next } }, true);
};

const readFolder = async (files: FilesAPI, key: string, path: string) => {
  const [runtimeKey, root, showIgnored] = JSON.parse(key) as [string, string, boolean];
  // Requests go to the server in use, which may no longer be this one's.
  if (getRuntimeKey() !== runtimeKey) return;
  const id = `${key}${path}`;
  const request = (latest.get(id) ?? 0) + 1;
  latest.set(id, request);
  update(key, path, (folder) => folder);
  try {
    const { entries } = await files.listDirectory(path);
    if (latest.get(id) !== request) return;
    const nodes = listNodes(entries.map((entry): FileNode => ({
      name: entry.name,
      path: isAbsoluteFilePath(entry.path) ? normalizeFilePath(entry.path) : joinPath(path, entry.name),
      type: entry.isDirectory ? 'directory' : 'file',
      size: entry.size,
    })), showIgnored);
    update(key, path, (folder) => (
      !folder.error && JSON.stringify(folder.nodes) === JSON.stringify(nodes) ? folder : { nodes }
    ));
  } catch (error) {
    if (latest.get(id) !== request) return;
    const message = errorMessage(error);
    if (message === 'Directory not found' && path !== root) {
      useFilesViewTabsStore.getState().removeExpandedPathsByPrefix(root, path);
    }
    update(key, path, (folder) => ({ ...folder, error: message }));
  }
};

/** What is in a project's folders, as last read, and a way to read some of them again. */
export function useFolders(root: string, showIgnored: boolean) {
  const { files } = useRuntimeAPIs();
  const runtimeKey = useFilesViewTabsStore((state) => state.activeRuntimeKey);
  const key = JSON.stringify([runtimeKey, root, showIgnored]);
  const folders = useListings((state) => state[key]) ?? NOTHING;

  const load = React.useCallback(async (paths: string[]) => {
    for (let start = 0; start < paths.length; start += AT_ONCE) {
      await Promise.all(paths.slice(start, start + AT_ONCE).map((path) => readFolder(files, key, path)));
    }
  }, [files, key]);

  return { folders, load };
}
