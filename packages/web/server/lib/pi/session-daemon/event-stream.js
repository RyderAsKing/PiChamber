// The daemon's one event stream: every event gets the next sequence number and
// goes to every client, and a client that reconnects gets what it missed.
import { randomUUID } from 'node:crypto';

import { SESSION_DAEMON_PROTOCOL_VERSION, SessionDaemonProtocolError } from './ipc-protocol.js';
import { createSessionReplayLog } from './session-replay.js';

export const serializeFrame = (frame) => `${JSON.stringify({ protocolVersion: SESSION_DAEMON_PROTOCOL_VERSION, ...frame })}\n`;
export const writeLine = (socket, line) => {
  if (!socket.destroyed && !socket.writableEnded) socket.write(line);
};
export const writeFrame = (socket, frame) => {
  writeLine(socket, serializeFrame(frame));
};

/**
 * `isDraft(sessionId)` marks a new-session draft's events (session-residency.js),
 * `defaultSessionId()` and `defaultDirectory()` fill in what an event does not
 * name, and `attachFrames(socket, sessionId, { replayed, resync })` writes what
 * a client that attaches needs besides a replay.
 */
export const createEventStream = ({ isDraft, defaultSessionId, defaultDirectory, attachFrames }) => {
  // Names this daemon process's sequence space, so a client can tell a gap
  // from a restart. Random on purpose: it is public and identifies nothing.
  const epoch = randomUUID().replace(/-/g, '');
  const clients = new Set();
  const replayLog = createSessionReplayLog();
  let sequence = 0;
  let lastPublishedSession = null;

  const frameOf = (event, payload, draft = false) => ({
    kind: 'event',
    event,
    streamEpoch: epoch,
    sequence,
    ...(draft ? { draft: true } : {}),
    payload,
  });

  /**
   * Send a live-only event. Frames of a `custom()` surface skip the replay
   * log, which a 30 fps component would empty of everything else within
   * seconds; a client that attaches gets the current full frame instead.
   */
  const publishTransient = (event, payload, sessionId, directory) => {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return undefined;
    sequence += 1;
    const line = `${JSON.stringify({
      protocolVersion: SESSION_DAEMON_PROTOCOL_VERSION,
      ...frameOf(event, { sessionId, directory: directory || defaultDirectory(), ...payload }, isDraft(sessionId)),
    })}\n`;
    for (const client of clients) writeLine(client, line);
    return line;
  };

  return {
    epoch,
    get sequence() { return sequence; },
    /** The session that last published: it carries an Open request nobody can attribute (open-request.js). */
    get lastPublishedSession() { return lastPublishedSession; },
    /** Take the next sequence number for an event sent to one client; the others see a harmless gap. */
    nextSequence: () => sequence += 1,

    publishTransient,
    publish(event, payload, sessionId = defaultSessionId(), directory) {
      const line = publishTransient(event, payload, sessionId, directory);
      if (!line) return;
      if (!isDraft(sessionId)) lastPublishedSession = { sessionId, directory: directory || defaultDirectory() };
      replayLog.append(sequence, sessionId, line);
    },
    /** Send one client an event under the number `nextSequence()` just took. */
    sendTo: (socket, event, payload) => writeFrame(socket, frameOf(event, payload)),

    /** Start sending events to an authenticated client, from the cursor it names. */
    attach(socket, { sessionId: requestedSessionId, fromSequence: requestedSequence, streamEpoch } = {}) {
      clients.add(socket);
      const detach = () => clients.delete(socket);
      socket.on('close', detach);
      socket.on('finish', detach);
      socket.on('error', detach);
      writeFrame(socket, { kind: 'authenticated' });
      const text = (value) => (typeof value === 'string' && value.length > 0 ? value : undefined);
      const sessionId = text(requestedSessionId);
      const fromSequence = Number.isSafeInteger(requestedSequence) && requestedSequence >= 0 ? requestedSequence : undefined;
      const cursorEpoch = text(streamEpoch)?.length <= 128 ? streamEpoch : undefined;
      if (fromSequence !== undefined && cursorEpoch === undefined) {
        throw new SessionDaemonProtocolError('DAEMON_PROTOCOL_MISMATCH', 'A replay cursor requires its stream epoch.');
      }
      // A cursor from another epoch names another sequence space, even when
      // this daemon's numbers have passed it. The replay is filtered to one
      // session, but whether it is complete is judged on the whole log.
      const replayed = fromSequence !== undefined && cursorEpoch === epoch && replayLog.canReplay(fromSequence, sequence);
      if (replayed) for (const line of replayLog.linesAfter(fromSequence, sessionId)) writeLine(socket, line);
      attachFrames(socket, sessionId, {
        replayed,
        // The cursor could not be used, so the snapshot replaces what the client has.
        resync: fromSequence !== undefined || (cursorEpoch !== undefined && cursorEpoch !== epoch),
      });
    },
    disconnectAll() {
      for (const client of clients) client.destroy();
      clients.clear();
    },
  };
};
