import { readFile } from 'node:fs/promises';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

import { writeFileAtomic } from '../../fs/atomic-write.js';
import { isPathInside } from '../../path-inside.js';

// A list of folders the server keeps in PiChamber's data folder, which no
// sandbox can write, and the main daemon checks before it opens one
// (sandboxed-folders.js, trust-ask.js). A damaged list never means "none".

export const MAX_LISTED_FOLDERS = 4096;

const parseFolderList = (raw) => {
  const directories = JSON.parse(raw)?.directories;
  if (!Array.isArray(directories) || !directories.every((dir) => typeof dir === 'string' && isAbsolute(dir))) {
    throw new Error('The folder list is malformed.');
  }
  return directories.map((dir) => resolve(dir));
};

/** The recorded folders; a missing file records none, any other failure throws. */
export const readFolderList = async (file) => {
  const raw = await readFile(file, 'utf8').catch((error) => {
    if (error?.code === 'ENOENT') return null;
    throw error;
  });
  return raw === null ? [] : parseFolderList(raw);
};

export const folderListBody = (directories) => `${JSON.stringify({ version: 1, directories }, null, 2)}\n`;
export const writeFolderList = (file, directories) => writeFileAtomic(file, folderListBody(directories));

/** The real path of the nearest folder that exists, plus the rest. */
const realSpelling = (directory) => {
  let rest = '';
  for (let probe = directory; ; probe = dirname(probe)) {
    try {
      return join(realpathSync(probe), rest);
    } catch {
      if (dirname(probe) === probe) return directory;
      rest = join(basename(probe), rest);
    }
  }
};

/**
 * Daemon-side check, synchronous because it guards runtime creation and Pi's
 * trust store: whether `directory`, by its written or its real path (also one
 * that is not there yet), is a listed folder or inside one. Reread only when
 * the file changes. A missing file lists nothing; a malformed or unreadable
 * one counts as every folder.
 */
export const createFolderListReader = (file) => {
  let cachedStamp = null;
  let cached = [];
  const load = () => {
    let stamp;
    try {
      const info = statSync(file);
      stamp = `${info.ino}:${info.size}:${info.mtimeMs}`;
    } catch (error) {
      cachedStamp = null;
      return error?.code === 'ENOENT' ? [] : null;
    }
    if (stamp === cachedStamp) return cached;
    try {
      cached = parseFolderList(readFileSync(file, 'utf8'));
    } catch {
      cached = null;
    }
    cachedStamp = stamp;
    return cached;
  };
  return (directory) => {
    const list = load();
    if (list === null) return true;
    if (list.length === 0) return false;
    const target = resolve(directory);
    return list.some((root) => isPathInside(root, target))
      || list.some((root) => isPathInside(root, realSpelling(target)));
  };
};
