import { openPiEventStream } from '../event-stream.js';
import { decodePiEventCursor, subscribeMergedPiEvents } from '../merged-event-stream.js';
import { projectEventFrame } from '../public-events.js';
import { asIs, index, nonEmptyString, requireInput } from '../public-fields.js';
import { streamEpochField } from '../public-projections.js';
import { writeDaemonError } from './http.js';

/** Where an event subscription starts, from its query. */
const readEventCursor = ({ sessionId, directory, fromSequence, streamEpoch, capabilities, cursor }) => {
  const sequence = fromSequence === undefined ? undefined : Number(fromSequence);
  const eventCursor = cursor === undefined ? undefined : decodePiEventCursor(cursor);
  requireInput((sequence === undefined || index(sequence) !== undefined)
    && (streamEpoch === undefined || streamEpochField(streamEpoch))
    && eventCursor !== null);
  // Stream-lifetime identity of the replay cursor (capability negotiation).
  // Epoch-aware clients stamp their subscribe with the epoch the cursor was
  // established under; the daemon refuses to replay a cursor from a retired
  // epoch even when its own sequence numerically overtook it. A marker-less
  // legacy client without a cursor gets the snapshot baseline (initial
  // attach with no replay to verify). A legacy client that supplies a
  // cursor cannot be epoch-verified, so its cursor is rejected fail-visible
  // instead of claiming a snapshot fallback is safe. `cursor`, the opaque
  // resume position of every project daemon (merged-event-stream.js), needs
  // the same marker.
  const isEpochAware = [capabilities].flat().some((value) => String(value).split(',').some((name) => name.trim() === 'events.streamEpoch'));
  return {
    isVerifiable: isEpochAware ? sequence === undefined || streamEpoch !== undefined : sequence === undefined && eventCursor === undefined,
    position: {
      sessionId: nonEmptyString(sessionId),
      directory: nonEmptyString(directory),
      fromSequence: sequence,
      streamEpoch,
      cursor: eventCursor,
    },
  };
};

/** `GET /api/pi/events`: every live daemon's events in one stream. */
export const registerEventRoute = (app, {
  daemonPool, sandboxManager, mainDaemon, registry, heartbeatMs, maxBufferedBytes, retryBaseMs,
}) => {
  app.get('/api/pi/events', (req, res) => {
    const respondWithError = (error) => {
      if (!res.headersSent) writeDaemonError(res, error);
      else if (!res.writableEnded && !res.destroyed) res.end();
    };
    try {
      const { isVerifiable, position } = readEventCursor(req.query);
      if (!isVerifiable) {
        res.status(400).json({ error: { code: 'DAEMON_PROTOCOL_MISMATCH' } });
        return;
      }
      mainDaemon();
      res.status(200).set({
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      });
      res.flushHeaders();
      // event-stream.js owns the connection lifecycle: cleanup installed before
      // subscribe opens, idempotent close on disconnect/error/shutdown, bounded
      // socket buffering with a recoverable disconnect, and heartbeat
      // suppression on dead responses.
      openPiEventStream({
        req,
        res,
        // Every live daemon's stream, merged. Frames arrive projected.
        subscribe: (handlers) => subscribeMergedPiEvents({
          pool: daemonPool,
          projectFrame: projectEventFrame,
          ...position,
          retryBaseMs: retryBaseMs,
          // A sandbox daemon only reports on its own project's sessions.
          ownsSession: sandboxManager?.sessionOnDaemon,
          ...handlers,
        }),
        projectFrame: asIs,
        heartbeatMs,
        maxBufferedBytes,
        registry,
        respondWithError,
      });
    } catch (error) {
      respondWithError(error);
    }
  });
};
