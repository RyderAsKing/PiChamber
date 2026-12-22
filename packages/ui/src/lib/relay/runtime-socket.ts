import { getActiveRelayTunnel } from './runtime-tunnel';
import { wsUrlToTunnelPath } from './tunnel-payloads';
import { openNativeWebSocket, type RelayTunnelWebSocket } from './wire-socket';

/**
 * Opens a WebSocket to the runtime: through the relay tunnel in relay mode,
 * directly otherwise. Every runtime socket (events, dictation, terminal) must
 * come from here: in relay mode the URL resolver answers with a URL the
 * platform's own WebSocket rejects ("The string did not match the expected
 * pattern").
 */
export const openRuntimeWebSocket = (url: string, protocols?: string[]): RelayTunnelWebSocket => {
  const relay = getActiveRelayTunnel();
  return relay ? relay.openWebSocket(wsUrlToTunnelPath(url), protocols) : openNativeWebSocket(url, protocols);
};
