/**
 * Quit-time server-stop coordination for the Electron main process.
 *
 * The in-process PiChamber server owns the Tailscale mapping removal on its
 * stop path. Quitting without awaiting that stop orphans the mapping
 * (tailscaled persists serve config), so every quit path must await the stop
 * with a bounded overall timeout and then exit — quit stays responsive even
 * when the server hangs.
 *
 * Single-flight by construction: concurrent quit signals share one stop
 * promise (no double-stop).
 * Never throws: stop failures resolve (after reporting via `onError`) so the
 * caller always reaches `app.exit`.
 */

// The Tailscale shutdown bounds its status query + removal to fit inside this
// (SHUTDOWN_*_TIMEOUT_MS in packages/web/server/lib/tailscale/service.js);
// keep them in sync when changing either side.
const QUIT_SERVER_STOP_TIMEOUT_MS = 8_000;

export const createQuitServerStop = ({ timeoutMs = QUIT_SERVER_STOP_TIMEOUT_MS, onError } = {}) => {
  let stopPromise = null;

  const stop = async (handle) => {
    if (!handle) return { stopped: false, reason: 'no-handle' };
    try {
      await Promise.race([
        handle.stop({ exitProcess: false }),
        new Promise((resolve) => { setTimeout(resolve, timeoutMs).unref(); }),
      ]);
      return { stopped: true };
    } catch (error) {
      onError?.(error);
      return { stopped: false, error };
    }
  };

  return {
    requestStop: (handle) => {
      stopPromise ??= stop(handle);
      return stopPromise;
    },
  };
};
