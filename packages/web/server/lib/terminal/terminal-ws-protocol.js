// Terminal frames in both directions: one tag byte, then JSON.
export const TERMINAL_WS_PATH = '/api/terminal/ws';
export const TERMINAL_WS_MAX_PAYLOAD_BYTES = 64 * 1024;
const JSON_TAG = 0x01;

/** The message in a frame, or null when it is not one. */
export const readTerminalWsControlFrame = (frame) => {
  if (frame[0] !== JSON_TAG) return null;
  try {
    const message = JSON.parse(frame.subarray(1).toString('utf8'));
    return typeof message === 'object' ? message : null;
  } catch {
    return null;
  }
};

export const createTerminalWsControlFrame = (message) => Buffer.concat([Buffer.from([JSON_TAG]), Buffer.from(JSON.stringify(message))]);
