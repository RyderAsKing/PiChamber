import { dirname, isAbsolute, resolve } from 'node:path';

import { findPiSessionJsonlsById, getPiSessionDirectory, readPiSessionJsonlHeader } from '../session-daemon/session-jsonl.js';
import { isPathInside } from '../../path-inside.js';
import { listWorktreeDirs } from './project-plans.js';

const TRANSCRIPT_PATH_LIMIT = 4096;

/**
 * Which folder a session belongs to, by where the server finds its
 * transcript: not by what a client or a sandboxed agent says.
 * `projects()` are the sandboxed projects (`{ projectRoot, worktreeRoot }`)
 * and `drainingProjects()` those a daemon that is being replaced can still
 * write for.
 */
export const createSessionLocations = ({ resolveAgentDir, projects, drainingProjects }) => {
  /** The Pi session folders of some projects and their worktrees, each with its project folder. */
  const sessionFoldersOf = async (roots) => {
    const agentDir = await resolveAgentDir();
    const folders = new Map();
    for (const { projectRoot, worktreeRoot } of roots) {
      for (const cwd of [projectRoot, ...await listWorktreeDirs(worktreeRoot)]) {
        const folder = getPiSessionDirectory({ cwd, agentDir });
        if (!folders.has(folder)) folders.set(folder, cwd);
      }
    }
    return folders;
  };

  // Where each session's transcript was last found. Every session request
  // asks while a project is sandboxed, and a transcript never moves, so the
  // search through every session folder runs once per session; afterwards
  // only the header of the remembered file is read. A file that is gone, or
  // no longer holds the session, is searched for again.
  const transcriptPaths = new Map();
  const findTranscript = async (sessionId) => {
    const remembered = transcriptPaths.get(sessionId);
    if (remembered) {
      const header = await readPiSessionJsonlHeader(remembered).catch(() => null);
      if (header?.id === sessionId) return { path: remembered, cwd: header.cwd };
      transcriptPaths.delete(sessionId);
    }
    const matches = await findPiSessionJsonlsById({ sessionId, agentDir: await resolveAgentDir() });
    let [found] = matches;
    if (matches.length > 1) {
      // Session ids are unique, so a second transcript with this id is a
      // copy something planted. A sandbox can only write its own project's
      // session folders: a transcript stored anywhere else is the real one.
      const writable = await sessionFoldersOf([...projects(), ...drainingProjects()]);
      found = matches.find((match) => !writable.has(dirname(match.path))) ?? found;
    }
    if (!found) return null;
    transcriptPaths.set(sessionId, found.path);
    if (transcriptPaths.size > TRANSCRIPT_PATH_LIMIT) transcriptPaths.delete(transcriptPaths.keys().next().value);
    return found;
  };

  /**
   * The folder that decides which daemon runs a persisted session, or null
   * when it has no transcript. A transcript stored in a sandboxed project's
   * session folder belongs to that project whatever its header says: the
   * sandboxed agent can rewrite the header, but it cannot move the file out
   * of the folders it was granted.
   */
  const directoryForSession = async (sessionId) => {
    const found = await findTranscript(sessionId);
    if (!found) return null;
    const owner = (await sessionFoldersOf(projects())).get(dirname(found.path));
    if (owner) return owner;
    return typeof found.cwd === 'string' && isAbsolute(found.cwd) ? found.cwd : null;
  };

  return {
    directoryForSession,
    /**
     * Whether a session belongs to `directories`: by its transcript, or, for
     * a session not yet written to disk, by the folder it is reported in.
     * Checks what a sandbox daemon says about a session.
     */
    async isSessionWithin(directories, sessionId, reportedDirectory) {
      let directory;
      try {
        directory = await directoryForSession(sessionId);
      } catch {
        return false;
      }
      if (!directory && typeof reportedDirectory === 'string' && isAbsolute(reportedDirectory)) directory = resolve(reportedDirectory);
      return Boolean(directory) && directories.some((owned) => isPathInside(owned, directory));
    },
  };
};
