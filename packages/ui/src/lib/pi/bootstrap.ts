import { createPiEventStream, fetchPiRuntimeHealth, type PiRuntimeHealthResult, type PiStreamHandle, type PiStreamHandlers } from './transport';
import { piClient, PiRequestError } from './client';
import { PI_STREAM_EPOCH_CAPABILITY, type PiSessionDetailResponse } from './protocol';
import type { PiSessionId } from './types';

/** Row-level `stream` naming the main daemon, used when a project daemon's
 *  response carries a main-daemon row. Never a top-level or frame value. */
export const MAIN_STREAM_ID = 'main';

/** The project-daemon stream id a frame or response is numbered by, or
 *  undefined for the main daemon. */
export const projectStreamOf = (value: unknown): string | undefined => {
  const stream = (value as { stream?: unknown } | null | undefined)?.stream;
  return typeof stream === 'string' && stream.length > 0 && stream !== MAIN_STREAM_ID ? stream : undefined;
};

/**
 * The daemon lifetime a ready runtime reports. Without it a cursor means
 * nothing after a daemon restart, so a server that does not report one is
 * refused instead of attached to.
 */
export const requireStreamEpoch = (health: Pick<PiRuntimeHealthResult, 'state' | 'capabilities' | 'streamEpoch' | 'error'>): string => {
  if (health.state !== 'ready') {
    throw new PiRequestError(health.error?.code ?? 'DAEMON_UNAVAILABLE', health.error?.message);
  }
  if (!health.capabilities.includes(PI_STREAM_EPOCH_CAPABILITY) || !health.streamEpoch) {
    throw new PiRequestError(
      'DAEMON_PROTOCOL_MISMATCH',
      'The Pi runtime does not advertise a restart-safe event stream (events.streamEpoch). Update the server.',
    );
  }
  return health.streamEpoch;
};

export interface PiBootstrapOptions {
  directory: string;
  sessionId: PiSessionId;
  runtimeKey: string;
  handlers: PiStreamHandlers;
  /** Reuse a health answer the caller already has. */
  initialHealth?: Pick<PiRuntimeHealthResult, 'state' | 'capabilities' | 'streamEpoch' | 'error'>;
  /** Reuse a detail the caller already read; checked like a fresh one. */
  initialDetail?: PiSessionDetailResponse;
}

export interface PiBootstrapResult {
  streamEpoch: string;
  stream: PiStreamHandle;
  /**
   * The session as the running daemon has it. Absent when it could not be
   * read, came from an earlier daemon lifetime, or belongs to a project
   * daemon: the caller then reads it itself, which tells it why.
   */
  detail?: PiSessionDetailResponse;
}

/**
 * First attach: check the runtime, read the session, and open the runtime's
 * event stream from there. Rejects when the runtime is unavailable or too
 * old. The caller owns the returned stream and must dispose it.
 */
export const bootstrapPiSession = async (options: PiBootstrapOptions): Promise<PiBootstrapResult> => {
  const { directory, sessionId, runtimeKey } = options;
  const streamEpoch = requireStreamEpoch(options.initialHealth ?? await fetchPiRuntimeHealth(undefined, runtimeKey));

  let detail: PiSessionDetailResponse | undefined;
  try {
    const read = options.initialDetail ?? await piClient.getSession(sessionId, { directory, runtimeKey });
    if (projectStreamOf(read) === undefined) {
      if (!read.streamEpoch) {
        throw new PiRequestError('DAEMON_PROTOCOL_MISMATCH', 'Session detail omitted the current stream epoch');
      }
      if (read.streamEpoch === streamEpoch) detail = read;
    }
  } catch (error) {
    if (error instanceof PiRequestError && error.code === 'DAEMON_PROTOCOL_MISMATCH') throw error;
  }

  const stream = createPiEventStream(options.handlers, {
    ...(detail && detail.lastSequence >= 0 ? { fromSequence: detail.lastSequence } : {}),
    streamEpoch,
    runtimeKey,
  });
  return { streamEpoch, stream, ...(detail ? { detail } : {}) };
};
