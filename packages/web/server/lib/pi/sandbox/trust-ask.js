import { isAbsolute, join, resolve } from 'node:path';

import { createFolderListReader, MAX_LISTED_FOLDERS, readFolderList, writeFolderList } from './folder-list.js';

/**
 * Folders whose Pi project trust was reset to "ask" when their project was
 * switched from sandboxed to off (#242). A sandboxed agent may have written
 * project `.pi` extensions; PiChamber's automatic trust of known projects
 * must not trust them again unasked. An explicit trust decision for a folder
 * removes it.
 */
export const trustAskFile = (dataDir) => join(dataDir, 'pi', 'trust-ask.json');

export const createTrustAskStore = ({ dataDir }) => {
  const file = trustAskFile(dataDir);
  let queue = Promise.resolve();
  // Reading an unreadable list as empty and writing on top of it would
  // forget folders whose trust was reset, and they would be trusted again.
  const read = () => readFolderList(file).catch(() => {
    throw Object.assign(new Error('The trust-ask list is unreadable.'), { code: 'TRUST_ASK_UNREADABLE' });
  });
  const update = (change) => {
    const run = queue.then(async () => {
      const current = await read();
      const next = change(current);
      if (next.length === current.length) return;
      // A full list refuses new folders instead of forgetting old ones:
      // a forgotten folder would be trusted again without being asked.
      if (next.length > MAX_LISTED_FOLDERS && next.length > current.length) {
        throw Object.assign(new Error('The trust-ask list is full.'), { code: 'TRUST_ASK_FULL' });
      }
      await writeFolderList(file, next);
    });
    queue = run.catch(() => {});
    return run;
  };
  return {
    list: read,
    add: (directories) => update((current) => (
      [...new Set([...current, ...directories.filter((dir) => isAbsolute(dir)).map((dir) => resolve(dir))])]
    )),
    remove: (directory) => update((current) => (
      isAbsolute(directory) ? current.filter((dir) => dir !== resolve(directory)) : current
    )),
  };
};

/** Whether a folder's trust must stay "ask"; every folder's must while the list cannot be read. */
export const createTrustAskReader = ({ dataDir }) => {
  const isListed = createFolderListReader(trustAskFile(dataDir));
  return (directory) => typeof directory !== 'string' || directory.length === 0 || isListed(directory);
};
