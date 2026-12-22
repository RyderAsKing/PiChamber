import { codedError, nonEmptyString } from '../public-fields.js';
import { directoryFrom, requireDaemon } from './http.js';

// Commands that let a session waiting to switch daemons finish its turn
// (or be read) where it runs now. Anything else would start new work in the
// old daemon, so it is refused until the session has moved.
const DRAINING_SESSION_COMMANDS = new Set([
  'sessions.open', 'sessions.messages', 'sessions.tree', 'sessions.abort', 'sessions.abortBash', 'sessions.steer',
  'sessions.sendReceipt', 'extensions.draft', 'sessions.discardDraft',
  'extensions.custom.input', 'extensions.custom.viewport', 'extensions.custom.close', 'extensions.custom.focus', 'extensions.custom.reveal', 'extensions.custom.refresh',
]);

/**
 * Which daemon serves a request. `sandboxManager` is absent when no project
 * can be sandboxed.
 */
export const createDaemonRouting = ({ daemonPool, sandboxManager }) => {
  // Directory-less commands (providers, settings, projects, engines,
  // provider login, the extension palette) and resource writes always run on
  // the main daemon: they write Pi's own config and credentials, which a
  // project daemon may only read. Everything scoped to a directory runs on
  // the daemon that owns it.
  const mainDaemon = () => requireDaemon(daemonPool.main());
  const daemonFor = (directory) => requireDaemon(daemonPool.forDirectory(directory));
  // The daemon for a folder a client named. While a project is sandboxed
  // the folder is first spelled the way the daemon reads it, so a padded or
  // symlinked path to a sandboxed project cannot reach the main daemon.
  const routeDirectoryFor = async (directory) => (sandboxManager ? sandboxManager.routeDirectory(directory) : directory);
  const daemonForClientDirectory = async (directory) => daemonFor(await routeDirectoryFor(directory));

  // The folder that picks the daemon for a session operation. A daemon finds a
  // session by id wherever it lives, so the client's folder (its current one,
  // which a deep link can get wrong) or no folder at all could send a sandboxed
  // project's session to the main daemon and run its agent unsandboxed. While
  // any project is sandboxed, the session's transcript decides (the folder it
  // is stored under, then the folder in its header; see the manager's
  // `directoryForSession`); the client's folder applies only to a session not
  // yet written to disk. The daemon payload keeps the client's folder.
  const sessionDaemonDirectory = async (sessionId, directory) => {
    if (!sandboxManager?.hasSandboxedProjects()) return directory;
    return sandboxManager.routeDirectory(await sandboxManager.directoryForSession(sessionId) || directory);
  };

  // The daemon that runs `command` for a session: the one it is still
  // finishing its turn in, or its folder's owner. Its stream is noted now for
  // `withStream`: the folder may have another owner by the time it answers.
  const sessionDaemon = async (res, sessionId, command, directory) => {
    const draining = sandboxManager?.drainingSession(sessionId);
    if (draining) {
      if (!DRAINING_SESSION_COMMANDS.has(command)) throw codedError('SESSION_IN_USE', { reason: 'SESSION_SWITCHING' });
      res.locals.stream = draining.stream;
      return { runtime: draining.runtime, isDraining: true };
    }
    const routeDirectory = await sessionDaemonDirectory(sessionId, directory);
    res.locals.stream = daemonPool.streamFor(routeDirectory);
    return { runtime: daemonFor(routeDirectory), isDraining: false };
  };
  // A send may still name the epoch of the daemon its session just left.
  const sendEpochFor = async (sessionId, streamEpoch, { runtime, isDraining }) => (streamEpoch !== undefined && !isDraining && sandboxManager
    ? sandboxManager.sendEpochFor(sessionId, streamEpoch, runtime)
    : streamEpoch);

  const requestSession = async (req, res, command, payload = {}) => {
    const { sessionId } = req.params;
    const directory = directoryFrom(req) ?? nonEmptyString(req.body?.cwd);
    const daemon = await sessionDaemon(res, sessionId, command, directory);
    return daemon.runtime.request(command, {
      ...payload,
      streamEpoch: await sendEpochFor(sessionId, payload.streamEpoch, daemon),
      sessionId,
      directory,
    });
  };

  return {
    mainDaemon, daemonFor, routeDirectoryFor, daemonForClientDirectory, sessionDaemonDirectory, sessionDaemon, sendEpochFor, requestSession,
  };
};
