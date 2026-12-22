import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { createFolderListReader, folderListBody, MAX_LISTED_FOLDERS, writeFolderList } from './folder-list.js';

/**
 * The folders that sandbox daemons own (#242): each sandboxed project's
 * root, its real path, and its worktree root. The server writes the list
 * whenever ownership changes and the main daemon reads it before it starts
 * a Pi runtime, so nothing it is asked (a request without a folder, a
 * catalog read, a reopened session) can load a sandboxed project's
 * extensions outside the sandbox.
 */
export const sandboxedFoldersFile = (dataDir) => join(dataDir, 'pi', 'sandboxed-folders.json');

export const createSandboxedFoldersStore = ({ dataDir }) => {
  const file = sandboxedFoldersFile(dataDir);
  let queue = Promise.resolve();
  let written = null;
  return {
    /**
     * Replace the list. Writes run one at a time; a list is not written
     * again while the file still holds it (a deleted or changed file is
     * put back). A list too long to record is refused: a folder left
     * out would be the main daemon's to run.
     */
    set: (directories) => {
      const next = [...new Set(directories.map((dir) => resolve(dir)))].sort();
      const run = queue.then(async () => {
        if (next.length > MAX_LISTED_FOLDERS) {
          throw Object.assign(new Error('Too many sandboxed folders to record.'), { code: 'SANDBOXED_FOLDERS_FULL' });
        }
        const body = folderListBody(next);
        if (body === written && await readFile(file, 'utf8').catch(() => null) === body) return;
        await writeFolderList(file, next);
        written = body;
      });
      queue = run.catch(() => {});
      return run;
    },
  };
};

/** Whether a folder is one a sandbox daemon owns; every folder is while the list cannot be read. */
export const createSandboxedFoldersReader = ({ file }) => createFolderListReader(file);
