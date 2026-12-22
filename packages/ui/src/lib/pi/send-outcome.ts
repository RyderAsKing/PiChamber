/** What came of a send (prompt, steer, follow-up): accepted, refused, or unknown. */

import { PiRequestError } from './client-request';
import type { PiPromptResult } from './protocol';
import { getObservedPiStreamEpoch } from './transport';

/**
 * A send whose outcome is unknown: the server may have accepted it before
 * its answer was lost, so it must not be treated as failed or sent again.
 * The client has already looked up its receipt when it had an `operationId`.
 * Carries no prompt text.
 */
export class PiSendUnconfirmedError extends Error {
  readonly code: string;
  readonly status?: number;
  /** The server's reason code, carried over from the request error. */
  readonly reason?: string;
  constructor(code: string, message?: string, options: { status?: number; cause?: unknown; reason?: string } = {}) {
    super(message ?? `Pi send outcome unknown: ${code}`, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'PiSendUnconfirmedError';
    this.code = code;
    if (options.status !== undefined) this.status = options.status;
    if (options.reason !== undefined) this.reason = options.reason;
  }
}

export const isValidPromptResult = (value: unknown): value is PiPromptResult => {
  if (!value || typeof value !== 'object') return false;
  const { accepted, messageId, deduplicated } = value as { accepted?: unknown; messageId?: unknown; deduplicated?: unknown };
  return accepted === true
    && typeof messageId === 'string' && messageId.length > 0
    && (deduplicated === undefined || deduplicated === true);
};

/**
 * 503 answers that still mean nothing was accepted: the project's sandbox
 * could not start, or the transcript could not be read while activating the
 * session, so no runtime existed to take the send.
 */
const REFUSED_BEFORE_START = ['SANDBOX_UNAVAILABLE', 'MALFORMED_SESSION_JSONL', 'SESSION_JSONL_UNREADABLE'];

/** True when the server certainly did not accept the send. */
export const isDefiniteSendRejection = (error: unknown): boolean => {
  if (!(error instanceof PiRequestError) || error.status === undefined) return false;
  const { status, code } = error;
  if (status === 503) return REFUSED_BEFORE_START.includes(code);
  return status >= 400 && status <= 499 && status !== 408
    && code !== 'OPERATION_EXPIRED' && code !== 'STALE_STREAM_EPOCH';
};

export const toSendUnconfirmedError = (error: unknown): PiSendUnconfirmedError => {
  if (error instanceof PiRequestError) {
    return new PiSendUnconfirmedError(error.code, error.message, { status: error.status, cause: error, reason: error.reason });
  }
  if (error instanceof DOMException && error.name === 'AbortError') {
    return new PiSendUnconfirmedError('DAEMON_TIMEOUT', error.message || 'Send timed out', { cause: error });
  }
  return new PiSendUnconfirmedError('DAEMON_REQUEST_FAILED', error instanceof Error ? error.message : undefined, { cause: error });
};

/** The daemon lifetime a send may go to: the one it was written for, or the current one. */
export const assertSendEpochCurrent = (runtimeKey: string, sessionId: string, expected: string | undefined): string => {
  const current = getObservedPiStreamEpoch(runtimeKey, sessionId);
  if (!current || (expected ?? current) !== current) {
    throw new PiRequestError('STALE_STREAM_EPOCH', 'The Pi runtime restarted before this send could be verified.', 409);
  }
  return current;
};
