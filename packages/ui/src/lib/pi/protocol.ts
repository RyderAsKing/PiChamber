/**
 * The public `/api/pi/` contract: what the browser sends to and gets from the
 * PiChamber server, one file per subject. The server passes requests on to
 * the session daemon over a private protocol the browser never sees.
 *
 * - Every session event has an increasing `sequence`; `session.snapshot` is
 *   the reconnect baseline and carries `lastSequence`.
 * - Errors are stable codes, never empty success or fabricated idle state.
 * - No credentials, pairing secrets, bearer tokens, or attachment bytes are
 *   ever returned.
 */
export * from './protocol/events';
export * from './protocol/extensions';
export * from './protocol/plugins';
export * from './protocol/runtime';
export * from './protocol/sandbox';
export * from './protocol/sessions';
export * from './protocol/settings';
