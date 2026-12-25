/** The runtime itself: protocol version, health, error codes, and the folders it knows. */

/** Public PiChamber protocol version. Bumped in lockstep with the daemon. */
export const PI_PUBLIC_PROTOCOL_VERSION = 1 as const;

/** Capability advertised by runtimes whose event stream carries a
 *  restart-safe `streamEpoch` (an opaque random stream-lifetime id that
 *  regenerates on every daemon process start). Clients must verify this
 *  capability and fail visibly when it is absent: without it a daemon
 *  restart silently resets the sequence space under live cursors. */
export const PI_STREAM_EPOCH_CAPABILITY = 'events.streamEpoch' as const;

/** Stable, non-secret error codes returned by the Pi runtime. */
export type PiErrorCode =
  | 'DAEMON_UNAVAILABLE'
  | 'DAEMON_AUTH_FAILED'
  | 'DAEMON_REQUEST_FAILED'
  | 'DAEMON_TIMEOUT'
  /** The server's session daemon is still on its first start. Transient:
   *  the health route answers it at once instead of waiting for the start. */
  | 'DAEMON_STARTING'
  | 'DAEMON_PROTOCOL_MISMATCH'
  | 'INVALID_ARGUMENT'
  | 'INVALID_SESSION'
  | 'SESSION_CREATE_CANCELLED'
  | 'INVALID_PROMPT'
  | 'SESSION_BUSY'
  | 'STALE_STREAM_EPOCH'
  | 'OPERATION_PAYLOAD_MISMATCH'
  | 'OPERATION_EXPIRED'
  | 'SESSION_NOT_RUNNING'
  | 'INVALID_MODEL'
  | 'SESSION_INTERRUPTED'
  | 'SESSION_TREE_NOT_FOUND'
  | 'PROVIDER_NOT_FOUND'
  | 'PROVIDER_AUTH_REQUIRED'
  | 'PROJECT_UNTRUSTED'
  | 'PI_SETTINGS_INVALID'
  | 'PI_MODEL_CONFIG_INVALID'
  | 'RESOURCE_NOT_FOUND'
  | 'ATTACHMENT_FAILED'
  | 'ATTACHMENT_TOO_LARGE'
  | 'ATTACHMENT_MISSING'
  | 'DAEMON_ENDPOINT_UNVERIFIED'
  | 'DAEMON_CREDENTIAL_UNAVAILABLE'
  | 'DAEMON_OWNERSHIP_MISMATCH'
  | 'DAEMON_PROFILE_IN_USE'
  | 'DAEMON_LOCK_UNAVAILABLE'
  | 'DAEMON_LOCK_TIMEOUT'
  | 'MALFORMED_DAEMON_RESPONSE'
  | 'DAEMON_RESPONSE_TOO_LARGE'
  | 'MALFORMED_SESSION_JSONL'
  | 'SESSION_JSONL_UNREADABLE'
  | 'SESSION_IN_USE'
  | 'SESSION_LEASE_UNAVAILABLE'
  | 'ENGINE_UNSUPPORTED_OPERATION'
  | 'RUNTIME_DISPOSAL_FAILED'
  | 'ARCHIVE_METADATA_INVALID'
  | 'ASSISTANT_ERROR'
  /** Somebody stopped the turn before the reply was finished. */
  | 'TURN_STOPPED'
  | 'SANDBOX_UNAVAILABLE'
  | 'INVALID_SANDBOX_SETTING'
  | 'PROJECT_NOT_FOUND';

/** A stable error object returned in response and event payloads. */
export interface PiError {
  code: PiErrorCode;
  message?: string;
  /** Why, for `SANDBOX_UNAVAILABLE`: a launcher reason code such as
   *  `NOT_INSTALLED` or `NO_LANDLOCK`. */
  reason?: string;
  /** For `INVALID_SANDBOX_PROFILE`: what is wrong with the profile text. */
  messages?: string[];
}

/** `GET /api/pi/runtime` response. */
export interface PiRuntimeHealth {
  protocolVersion: number;
  state: 'ready' | 'unavailable';
  /** Capability names the daemon currently advertises. */
  capabilities: string[];
  /** Opaque stream-lifetime id of the live daemon process. Present when the
   *  daemon advertises `events.streamEpoch`; regenerates on every restart. */
  streamEpoch?: string;
  /** Set when `state === 'unavailable'`. */
  error?: PiError;
}

export interface PiProjectListResponse {
  projects: Array<{ directory: string; selected: boolean }>;
}
