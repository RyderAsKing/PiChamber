import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';

import { writeFileAtomic } from '../../fs/atomic-write.js';

const MAX_PROJECTS = 4096;

/** Whether `id` can name a worktree folder: the shape of a commit hash. */
export const isWorktreeId = (id) => typeof id === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(id);

/** A worktree folder id no other project has: a hash of the project's path. */
export const ownWorktreeId = (projectRoot) => createHash('sha256')
  .update(`pichamber-worktrees\n${resolve(projectRoot)}`).digest('hex');

export const worktreeIdsFile = (dataDir) => join(dataDir, 'pi', 'sandbox', 'worktree-ids.json');

const parseIds = (raw) => {
  const projects = JSON.parse(raw)?.projects;
  if (!projects || typeof projects !== 'object' || Array.isArray(projects)
    || !Object.entries(projects).every(([root, id]) => isAbsolute(root) && isWorktreeId(id))) {
    throw new Error('The worktree id record is malformed.');
  }
  return new Map(Object.entries(projects).map(([root, id]) => [resolve(root), id]));
};

/**
 * The worktree folder id of each sandboxed project, remembered the first
 * time PiChamber sees it (#242). The id comes from `<project>/.git/pichamber`,
 * which a sandboxed agent can rewrite or delete; a project's worktree root is
 * what its sandbox daemon owns and is granted, so the id must not follow
 * that file once it is known. The record lives in PiChamber's data folder,
 * which no sandbox can write.
 */
export const createWorktreeIdStore = ({ dataDir, file = worktreeIdsFile(dataDir) }) => {
  let queue = Promise.resolve();
  // Missing means nothing is remembered yet. A file that exists but cannot
  // be read or parsed throws: forgetting an id would hand its worktrees to
  // the main daemon.
  const read = async () => {
    try {
      return parseIds(await readFile(file, 'utf8'));
    } catch (error) {
      if (error?.code === 'ENOENT') return new Map();
      throw Object.assign(new Error('The worktree id record is unreadable.'), { code: 'SANDBOX_WORKTREE_IDS_UNREADABLE' });
    }
  };
  return {
    /** Remembered ids, project root -> id. Throws when the record is unreadable. */
    read,
    /**
     * Remember a worktree folder id for `projectRoot` unless one is
     * remembered already; returns the id that is remembered afterwards.
     * `id` (from the project's file) is taken only when no other project
     * uses it: not one in `taken` (the ids of the other known projects) and
     * not one remembered for another root. Two clones of one repository
     * have the same file id, and a sandbox must not be granted a folder
     * another project's worktrees are in. Otherwise, and for a project with
     * no file id yet, the id is the project's own, made from its path.
     */
    remember: (projectRoot, id, { taken = [] } = {}) => {
      const run = queue.then(async () => {
        const root = resolve(projectRoot);
        const ids = await read();
        const known = ids.get(root);
        if (known) return known;
        // A full record takes no new project: dropping an older one would
        // let that project's file name a new id on its next use.
        if (ids.size >= MAX_PROJECTS) {
          throw Object.assign(new Error('The worktree id record is full.'), { code: 'SANDBOX_WORKTREE_IDS_FULL' });
        }
        const isFree = isWorktreeId(id) && !taken.includes(id) && ![...ids.values()].includes(id);
        const next = isFree ? id : ownWorktreeId(root);
        ids.set(root, next);
        await writeFileAtomic(file, `${JSON.stringify({ version: 1, projects: Object.fromEntries(ids) }, null, 2)}\n`);
        return next;
      });
      queue = run.catch(() => {});
      return run;
    },
  };
};
