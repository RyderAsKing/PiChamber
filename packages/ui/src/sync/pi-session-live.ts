import type { PiReducerSessionState } from '@/lib/pi/event-reducer';

/** Busy/retry is the live signal the sidebar and status hooks share. Streaming
 *  parts without a busy lifecycle are leftovers, not an active turn. */
export const isPiSessionLive = (session: PiReducerSessionState | undefined): boolean => {
  if (!session) return false;
  return session.lifecycle === 'busy' || session.lifecycle === 'retry';
};
