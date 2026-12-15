import type { PiSessionStoreState } from '@/sync/pi-session-store-types';

/**
 * The sidebar's connection banner. While the server's Pi daemon is still on
 * its first start (`DAEMON_STARTING`) it says so instead of reporting the
 * server unreachable; any other failure keeps the unreachable copy.
 */
export function SidebarConnectionBanner({
  connection,
  daemonStarting,
}: {
  connection: PiSessionStoreState['connection'];
  daemonStarting: boolean;
}) {
  if (connection !== 'error' && connection !== 'unavailable') return null;
  return (
    <div
      role={daemonStarting ? 'status' : 'alert'}
      className={daemonStarting
        ? "mx-2 mb-2 rounded border border-[var(--status-info-border)] bg-[var(--status-info-background)] p-2 text-xs text-foreground"
        : "mx-2 mb-2 rounded border border-[var(--status-error-border)] bg-[var(--status-error-background)] p-2 text-xs text-foreground"}
    >
      {daemonStarting ? "Starting Pi…" : "Unable to reach server"}
    </div>
  );
}
