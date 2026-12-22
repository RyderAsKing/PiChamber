// The folders sessions run in: which one a request means, which ones the user
// chose, and which this daemon may run or trust.
import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute } from 'node:path';
import { hasTrustRequiringProjectResources, ProjectTrustStore } from '@earendil-works/pi-coding-agent';

import { invalidArgument, SessionDaemonProtocolError } from './ipc-protocol.js';

const absolutePath = (requested) => {
  const path = requested.trim() === '~' ? homedir() : requested.trim();
  if (!isAbsolute(path)) throw invalidArgument('The directory path must be absolute.');
  return path;
};

const isNamed = (directory) => typeof directory === 'string' && directory.trim().length > 0;

/** Check a folder without recording or trusting it. */
export const validateDirectory = async (requested) => {
  if (!isNamed(requested)) throw invalidArgument('The directory path is required.');
  const path = absolutePath(requested);
  const stats = await stat(path).catch(() => {
    throw invalidArgument('The directory path does not exist or is inaccessible.');
  });
  if (!stats.isDirectory()) throw invalidArgument('The specified path is not a directory.');
  return path;
};

/**
 * `isSandboxed(directory)`: the folder belongs to a sandbox daemon. This one
 * never starts a runtime there, which would load the project's extensions
 * outside its sandbox, and answers from a neutral folder instead.
 * `isTrustAsk(directory)`: the user has to be asked before it is trusted.
 */
export const createSessionDirectories = ({
  cwd,
  agentDir,
  isSandboxed,
  isTrustAsk,
  createTrustStore = () => new ProjectTrustStore(agentDir),
}) => {
  const known = new Set([cwd]);
  let active = cwd;

  const outsideSandbox = (directory) => {
    if (!isSandboxed(directory)) return directory;
    return isSandboxed(cwd) ? agentDir : cwd;
  };
  /** The folder a request without one is answered for. */
  const defaultDirectory = () => outsideSandbox(active);

  /**
   * The saved trust decision, or null. A folder the user added is trusted
   * without asking, so its skills and extensions load.
   */
  const trustOf = (directory) => {
    const store = createTrustStore();
    const saved = store.get(directory);
    if (saved !== null || !known.has(directory) || isTrustAsk(directory) || !hasTrustRequiringProjectResources(directory)) return saved;
    try {
      store.set(directory, true);
      return true;
    } catch {
      return null;
    }
  };

  /** The folder a request names, from now on a known one. */
  const resolveDirectory = async (requested) => {
    if (!isNamed(requested)) return defaultDirectory();
    const directory = await validateDirectory(requested);
    known.add(directory);
    try {
      trustOf(directory);
    } catch {}
    return directory;
  };

  return {
    outsideSandbox,
    defaultDirectory,
    trustOf,
    resolveDirectory,
    /**
     * The folder whose stored sessions a request means. Listing and deleting
     * read Pi's session store, so a folder that was removed still counts.
     */
    async resolveStoreDirectory(requested) {
      if (!isNamed(requested)) return defaultDirectory();
      const path = absolutePath(requested);
      const isGone = await stat(path).then(() => false, (error) => error?.code === 'ENOENT');
      return isGone ? path : resolveDirectory(path);
    },
    /** The trust decision as it is saved, or null. */
    savedTrustOf: (directory) => createTrustStore().get(directory),
    setTrust: (directory, trusted) => createTrustStore().set(directory, trusted),
    refuseSandboxed(directory) {
      if (isSandboxed(directory)) throw new SessionDaemonProtocolError('DIRECTORY_SANDBOXED', 'The folder belongs to a sandboxed project.');
    },
    activate: (directory) => { active = directory; },
    get active() { return active; },
    get known() { return [...known]; },
  };
};
