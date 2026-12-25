import { readdir, realpath } from 'node:fs/promises';
import { isAbsolute, join, resolve, sep } from 'node:path';

import { encodePiSessionCwd } from '../session-daemon/session-jsonl.js';
import { readSmallRegularFile } from '../../server/cross-process-lock.js';
import { resolveProjectSandbox } from './project-sandbox-setting.js';
import { isWorktreeId } from './worktree-ids.js';

// What each sandboxed project owns and runs with, worked out from the stored
// settings and the disk. A sandboxed agent can put anything in its project,
// so files there are read as small regular files: no symlink is followed, no
// FIFO waited on, and no more taken than the file should hold.

/**
 * The id a project's worktrees are filed under (`<dataDir>/worktree/<id>`),
 * read from `<project>/.git/pichamber`, or null when it is not one.
 */
export const readGitProjectId = async (projectRoot) => {
  const id = await readSmallRegularFile(join(projectRoot, '.git', 'pichamber'), 256).then((text) => text.trim(), () => null);
  return isWorktreeId(id) ? id : null;
};

/**
 * The project a git worktree belongs to, from the `gitdir:` line of its
 * `.git` file (`<project>/.git/worktrees/<name>`), as a real path.
 */
const worktreeProjectRoot = async (directory) => {
  const pointer = await readSmallRegularFile(join(directory, '.git'), 4096)
    .then((text) => /^gitdir:\s*(.+)$/m.exec(text)?.[1].trim(), () => null);
  if (!pointer) return null;
  const gitDir = resolve(directory, pointer);
  const at = gitDir.lastIndexOf(`${sep}.git${sep}worktrees${sep}`);
  if (at <= 0) return null;
  const root = gitDir.slice(0, at);
  return realpath(root).catch(() => root);
};

/** The folders right inside `root`, sorted; none when it cannot be read. */
export const listWorktreeDirs = async (root) => {
  if (!root) return [];
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  return entries.filter((entry) => entry.isDirectory()).map((entry) => join(root, entry.name)).sort();
};

const storedProjects = (settings) => (Array.isArray(settings.projects) ? settings.projects : [])
  .filter((project) => typeof project?.id === 'string' && typeof project.path === 'string' && isAbsolute(project.path));

/** The projects to sandbox, id -> `{ projectRoot, setting, invalid }`. */
export const readSandboxedProjects = (settings) => new Map(storedProjects(settings).flatMap((project) => {
  const sandbox = resolveProjectSandbox(project, settings);
  return sandbox ? [[project.id, { projectRoot: resolve(project.path), ...sandbox }]] : [];
}));

/**
 * What each of `sandboxed` (`readSandboxedProjects`) owns, id -> plan:
 * - `directories`: the project as stored and by its real path (so no
 *   symlinked spelling routes to the main daemon), its worktree root, and
 *   the worktrees it only owns to refuse them (`outsideWorktrees`).
 * - `gitProjectId`, `worktreeRoot`: its worktree folder. `isIdUnverified`
 *   when no remembered id could be had.
 * - `isSessionFolderShared`: another project's sessions are stored in the
 *   same Pi folder.
 * `knownIdOf(projectId)` is an id remembered earlier in this process.
 */
export const planSandboxedProjects = async ({ settings, sandboxed, dataDir, worktreeIds, knownIdOf, log }) => {
  // The id each known project's own file names, sandboxed or not: an id
  // another project uses is never remembered for a sandboxed one.
  const known = await Promise.all(storedProjects(settings).map(async ({ id, path }) => {
    const root = resolve(path);
    return { id, root, fileId: await readGitProjectId(root) };
  }));

  const plans = new Map();
  for (const [projectId, { projectRoot, setting, invalid }] of sandboxed) {
    const others = known.filter(({ id, root }) => id !== projectId && root !== projectRoot);
    // The id is taken from the project's file only the first time it is
    // seen; afterwards the remembered one stands, whatever the file says.
    const fileId = known.find(({ id, root }) => id === projectId && root === projectRoot).fileId;
    let gitProjectId;
    let isIdUnverified = false;
    try {
      gitProjectId = await worktreeIds.remember(projectRoot, fileId, { taken: others.flatMap((other) => other.fileId ?? []) });
    } catch (error) {
      // The record is unreadable or full. The sandboxed agent can write the
      // file, so its id is used only to keep those worktrees away from the
      // main daemon; no sandbox starts on it.
      log('Could not read the remembered worktree ids', error?.code);
      gitProjectId = knownIdOf(projectId) ?? null;
      isIdUnverified = !gitProjectId;
      gitProjectId ??= fileId;
    }
    const worktreeRoot = gitProjectId ? join(dataDir, 'worktree', gitProjectId) : null;
    const realRoot = await realpath(projectRoot).catch(() => projectRoot);
    plans.set(projectId, {
      projectRoot,
      realRoot,
      setting,
      settingKey: JSON.stringify(setting),
      invalid,
      gitProjectId,
      isIdUnverified,
      worktreeRoot,
      directories: [...new Set([projectRoot, realRoot, ...(worktreeRoot ? [worktreeRoot] : [])])],
      outsideWorktrees: [],
      // Two paths can encode to one Pi session folder (`/a/b` and `/a-b`). A
      // sandbox granted it could read the other project's transcripts and
      // would be handed its sessions, so it does not start.
      isSessionFolderShared: others.some(({ root }) => encodePiSessionCwd(root) === encodePiSessionCwd(projectRoot)),
    });
  }

  // Worktrees made before a project had its own folder sit in a folder
  // no sandbox owns (the one its repository's clones shared). They are
  // not granted, so sessions there are refused rather than run outside
  // the sandbox. Each names its project in its `.git` file, which only
  // code outside every sandbox can write there.
  const ownedRoots = new Set([...plans.values()].map((plan) => plan.worktreeRoot));
  for (const root of await listWorktreeDirs(join(dataDir, 'worktree'))) {
    if (ownedRoots.has(root)) continue;
    for (const directory of await listWorktreeDirs(root)) {
      const owner = await worktreeProjectRoot(directory);
      const plan = owner && [...plans.values()].find(({ realRoot }) => realRoot === owner);
      if (!plan) continue;
      plan.outsideWorktrees.push(directory);
      plan.directories.push(directory);
    }
  }
  return plans;
};
