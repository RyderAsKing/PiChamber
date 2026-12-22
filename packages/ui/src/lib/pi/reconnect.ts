import { projectStreamOf, requireStreamEpoch } from './bootstrap';
import { piClient, PiRequestError } from './client';
import type { PiSessionDetailResponse } from './protocol';
import { createPiEventStream, fetchPiRuntimeHealth, type PiStreamHandle, type PiStreamHandlers } from './transport';
import type { PiSessionId } from './types';

export interface PiReconnectOptions {
  directory: string;
  sessionId: PiSessionId;
  runtimeKey?: string;
  /** Sequence the client last applied; absent when it has none. */
  lastKnownSequence?: number;
  /** Daemon lifetime `lastKnownSequence` belongs to. */
  streamEpoch?: string;
  /** Opaque project-daemon resume cursor, passed to the new stream unchanged. */
  cursor?: string;
  handlers: PiStreamHandlers;
}

export interface PiReconnectResult {
  /** Lifetime of the running daemon; the owner compares it with its own to
   *  notice a restart. */
  epoch: string;
  /** The session as read. A project daemon's detail carries that daemon's
   *  `stream` and epoch, which are the owner's to check; a read-only detail
   *  has no epoch by design. */
  detail: PiSessionDetailResponse;
  stream: PiStreamHandle;
}

interface PiReconnectDependencies {
  fetchHealth: typeof fetchPiRuntimeHealth;
  createStream: typeof createPiEventStream;
}

const defaultDependencies: PiReconnectDependencies = {
  fetchHealth: fetchPiRuntimeHealth,
  createStream: createPiEventStream,
};

/** Reject a detail that a previous main daemon answered, or that cannot be placed. */
const assertDetailCurrent = (detail: PiSessionDetailResponse, epoch: string): void => {
  if (!detail.streamEpoch) {
    if (detail.readOnly === true && detail.stream) return;
    throw new PiRequestError('DAEMON_PROTOCOL_MISMATCH', 'Session detail omitted the current stream epoch');
  }
  if (!detail.stream && detail.streamEpoch !== epoch) {
    throw new PiRequestError('DAEMON_REQUEST_FAILED', 'Session detail predates the current stream epoch');
  }
};

/**
 * Where the new stream resumes. The daemon numbers all sessions in one
 * sequence and a detail's number is its newest event, so resuming there would
 * skip what the other sessions did during the gap: the client's own cursor
 * wins while it belongs to the running daemon. A project daemon's detail
 * says nothing about the main sequence.
 */
const resumeSequence = (detail: PiSessionDetailResponse, epoch: string, options: PiReconnectOptions): number => {
  const known = options.lastKnownSequence ?? -1;
  const daemonRestarted = Boolean(options.streamEpoch) && options.streamEpoch !== epoch;
  if (projectStreamOf(detail) !== undefined) return daemonRestarted ? -1 : known;
  if (daemonRestarted) return detail.lastSequence;
  return options.streamEpoch && known >= 0 ? known : Math.max(known, detail.lastSequence);
};

/**
 * Attach the runtime's event stream again after it dropped, with a fresh read
 * of the open session. The stream covers the whole runtime, not only that
 * session. Rejects, without a stream, when the runtime is not ready or the
 * session cannot be read.
 */
export const reconnectPiSession = async (
  options: PiReconnectOptions,
  dependencies: PiReconnectDependencies = defaultDependencies,
): Promise<PiReconnectResult> => {
  const { directory, sessionId, runtimeKey, cursor } = options;
  const epoch = requireStreamEpoch(await dependencies.fetchHealth(undefined, runtimeKey, { fresh: true }));
  const detail = await piClient.getSession(sessionId, { directory, ...(runtimeKey ? { runtimeKey } : {}) });
  assertDetailCurrent(detail, epoch);
  const stream = dependencies.createStream(options.handlers, {
    fromSequence: resumeSequence(detail, epoch, options),
    streamEpoch: epoch,
    ...(cursor ? { cursor } : {}),
    ...(runtimeKey ? { runtimeKey } : {}),
  });
  return { epoch, detail, stream };
};
