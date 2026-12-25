import type { TailscaleStatus } from '@/lib/tailscale';

/** What the Tailscale row on the Remote access page says and offers for each status. */

export type TailscaleModeValue = 'off' | 'private' | 'public';
export type TailscaleTone = 'neutral' | 'success' | 'warning' | 'error' | 'info';

interface TailscalePresentation {
  pill: string;
  tone: TailscaleTone;
  /** What is wrong, or what the route waits for. */
  headline?: string;
  /** Why no mode can be chosen on this computer yet. */
  missing?: 'install' | 'sign-in' | 'other';
}

export const getTailscaleModeValue = (status: TailscaleStatus): TailscaleModeValue =>
  !status.config.enabled ? 'off' : status.config.mode;

/** Fast while Tailscale is about to answer, slow otherwise. */
export const getTailscalePollIntervalMs = (status: TailscaleStatus | null): number =>
  status?.state === 'starting' || status?.state === 'needs-approval' ? 2_000 : 15_000;

/** The server decides per mode whether a UI password is needed first. An older server says nothing. */
export const isTailscaleModeAllowed = ({ authGate }: TailscaleStatus, mode: 'private' | 'public'): boolean =>
  (mode === 'private' ? authGate?.privateAllowed : authGate?.publicAllowed) !== false;

export const presentTailscaleStatus = (status: TailscaleStatus): TailscalePresentation => {
  const { state, errorCode, errorMessage, config } = status;
  // Read ahead of `state`, which stays 'off' on a computer without Tailscale.
  if (!status.installed || errorCode === 'not_installed') {
    return { pill: 'Not installed', tone: 'neutral', missing: 'install', headline: 'Tailscale is not installed on this computer.' };
  }
  if (!status.running || errorCode === 'not_running') {
    return { pill: 'Not signed in', tone: 'warning', missing: 'sign-in', headline: 'The Tailscale daemon is not running.' };
  }
  if (!status.loggedIn || errorCode === 'not_logged_in') {
    return { pill: 'Not signed in', tone: 'warning', missing: 'sign-in', headline: 'Tailscale is installed but you are not signed in.' };
  }
  switch (state) {
    // A newer server can answer with a state this app does not know.
    default: return { pill: 'Unknown', tone: 'neutral', headline: errorMessage ?? undefined };
    case 'off': return { pill: 'Off', tone: 'neutral' };
    case 'unavailable': return { pill: 'Unavailable', tone: 'neutral', missing: 'other', headline: errorMessage ?? 'Tailscale is not available on this computer.' };
    case 'blocked': return { pill: 'Blocked', tone: 'warning' };
    case 'starting': return { pill: 'Setting up…', tone: 'info' };
    case 'needs-approval': return { pill: 'Waiting for approval…', tone: 'warning', headline: 'Your tailnet admin must approve this route.' };
    case 'active': return config.mode === 'public' ? { pill: 'On · Public', tone: 'warning' } : { pill: 'On · Private', tone: 'success' };
    case 'conflict': return { pill: 'Port in use', tone: 'error', headline: errorMessage ?? 'Another destination already uses this port in Tailscale.' };
    case 'error': return errorCode === 'permission_denied'
      ? { pill: 'Permission needed', tone: 'error', headline: errorMessage ?? 'Tailscale denied the serve configuration.' }
      : { pill: 'Error', tone: 'error', headline: errorMessage ?? 'Something went wrong. Nothing was changed.' };
  }
};
