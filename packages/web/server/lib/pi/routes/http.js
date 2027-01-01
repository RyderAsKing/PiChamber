import { codedError, isRecord, nonEmptyString, reasonCode, string } from '../public-fields.js';
import { ENGINE_UNSUPPORTED_OPERATION } from '../session-daemon/session-engines.js';

// The status each daemon error code answers with; any other code is 400.
const ERROR_CODES_BY_STATUS = {
  404: ['INVALID_SESSION', 'EXTENSION_DIALOG_NOT_PENDING', 'EXTENSION_SURFACE_NOT_OPEN'],
  409: [
    'SESSION_IN_USE', 'OPERATION_PAYLOAD_MISMATCH', 'STALE_STREAM_EPOCH', ENGINE_UNSUPPORTED_OPERATION,
    'CONTROL_UNAVAILABLE', 'COMMAND_UNAVAILABLE', 'PACKAGE_ALREADY_INSTALLED', 'PACKAGE_PINNED', 'SMALL_MODEL_UNCONFIGURED',
    'OFFLINE_MODE',
  ],
  410: ['OPERATION_EXPIRED', 'ATTACHMENT_MISSING'],
  413: ['ATTACHMENT_TOO_LARGE'],
  429: ['ATTACHMENT_LIMIT_REACHED'],
  502: [
    'MALFORMED_DAEMON_RESPONSE',
    'DAEMON_RESPONSE_TOO_LARGE',
    // npm or git failed for a package install or update, or is not on the server.
    'PACKAGE_INSTALL_FAILED',
    'PACKAGE_UPDATE_FAILED',
    'PACKAGE_COMMAND_MISSING',
  ],
  503: [
    'DAEMON_UNAVAILABLE',
    'SANDBOX_UNAVAILABLE',
    'DAEMON_AUTH_FAILED',
    'DAEMON_REQUEST_FAILED',
    'DAEMON_TIMEOUT',
    'DAEMON_START_TIMEOUT',
    'DAEMON_SPAWN_FAILED',
    'DAEMON_IDENTITY_MISMATCH',
    'DAEMON_STOP_FAILED',
    'DAEMON_PROTOCOL_MISMATCH',
    'DAEMON_ENDPOINT_UNVERIFIED',
    'DAEMON_ENDPOINT_UNREADABLE',
    // The configured small model could not be reached in time or at all.
    'SMALL_MODEL_TIMEOUT',
    'SMALL_MODEL_UNAVAILABLE',
    'DAEMON_CREDENTIAL_UNAVAILABLE',
    'DAEMON_LOCK_UNAVAILABLE',
    'DAEMON_LOCK_TIMEOUT',
    'DAEMON_OWNERSHIP_MISMATCH',
    'DAEMON_PROFILE_IN_USE',
    'SESSION_LEASE_UNAVAILABLE',
    'INVALID_DAEMON_ENDPOINT',
    'DAEMON_ENDPOINT_TOO_LONG',
    'PROVIDER_UNAVAILABLE',
    'MALFORMED_SESSION_JSONL',
    'SESSION_JSONL_UNREADABLE',
    'ARCHIVE_METADATA_INVALID',
    'SESSION_SHELF_INVALID',
  ],
};
const STATUS_BY_ERROR_CODE = new Map(Object.entries(ERROR_CODES_BY_STATUS)
  .flatMap(([status, codes]) => codes.map((code) => [code, Number(status)])));

export const writeDaemonError = (res, error) => {
  const code = string(error?.code) ?? 'DAEMON_REQUEST_FAILED';
  // A sandbox failure carries the launcher's stable reason code (for
  // example NO_LANDLOCK); never a path or raw launcher output.
  // A session refused while it finishes a turn before changing daemons says
  // so (`SESSION_SWITCHING`), since `SESSION_IN_USE` otherwise means another
  // PiChamber instance holds it.
  const reason = code === 'SANDBOX_UNAVAILABLE' || code === 'SESSION_IN_USE' ? reasonCode(error.reason) : undefined;
  res.status(STATUS_BY_ERROR_CODE.get(code) ?? 400).json({ error: { code, reason } });
};

export const requireDaemon = (runtime) => {
  if (!runtime) throw codedError('DAEMON_UNAVAILABLE');
  return runtime;
};

export const queryDirectory = (req) => nonEmptyString(req.query?.directory);
/** The folder a request names, in its query or its body. */
export const directoryFrom = (req) => queryDirectory(req) ?? nonEmptyString(req.body?.directory);
export const bodyOf = (req) => (isRecord(req.body) ? req.body : {});
export const warn = (message) => (error) => console.warn(message, error?.code ?? error);

export const isOptionalUpTo = (max, value) => value === undefined || (typeof value === 'string' && value.length <= max);

/**
 * `route(method, path, run, writeError)` answers `/api/pi<path>` with what
 * `run` returns: a body as JSON, nothing as 204. `run` sets another success
 * status on `res`, and `writeError` answers for whatever it throws.
 */
export const createRoute = (app) => (method, path, run, writeError = writeDaemonError) => {
  app[method](`/api/pi${path}`, async (req, res) => {
    try {
      const body = await run(req, res);
      if (body === undefined) res.status(204).end();
      else res.json(body);
    } catch (error) {
      writeError(res, error);
    }
  });
};
/** For a store's own routes: one message for any failure. */
export const failWith = (status, error) => (res) => res.status(status).json({ error });
