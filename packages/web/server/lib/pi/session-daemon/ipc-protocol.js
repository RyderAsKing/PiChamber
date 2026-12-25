import { isAbsolute } from 'node:path';

export const SESSION_DAEMON_PROTOCOL_VERSION = 1;
export const SESSION_DAEMON_MAX_FRAME_BYTES = 16 * 1024 * 1024;

// Keep normal transcript pages well below the hard frame ceiling. The final
// encoded response contains protocol and session metadata in addition to the
// projected messages.
export const SESSION_DAEMON_MESSAGE_PAGE_TARGET_BYTES = 4 * 1024 * 1024;
export const SESSION_DAEMON_DEFAULT_MESSAGE_PAGE_LIMIT = 50;
export const SESSION_DAEMON_MAX_MESSAGE_PAGE_LIMIT = 100;

// Lives here rather than in session-daemon.js so the server can check an
// endpoint without loading the daemon, and with it the whole Pi SDK.
export function isLocalSessionDaemonEndpoint(endpoint, platform = process.platform) {
  if (typeof endpoint !== 'string' || endpoint.length === 0) return false;

  if (platform === 'win32') {
    return /^\\\\\.\\pipe\\[^\\/]+$/.test(endpoint);
  }

  return isAbsolute(endpoint);
}
