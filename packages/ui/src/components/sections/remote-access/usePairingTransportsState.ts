import * as React from 'react';

import type { ClientAuthAPI, PairingTransports } from '@/lib/api/types';

export interface PairingTransportsState {
  transports: PairingTransports | null;
  loading: boolean;
}

/**
 * One read of `/api/client-auth/pairing/transports` for the Ways to connect
 * rows. A read that fails, or a runtime that cannot ask, leaves no transports:
 * the rows call that Unknown, never "no routes".
 */
export const usePairingTransportsState = (clientAuth: ClientAuthAPI | undefined): PairingTransportsState => {
  const [state, setState] = React.useState<PairingTransportsState>({ transports: null, loading: true });

  React.useEffect(() => {
    if (!clientAuth?.getPairingTransports) {
      setState({ transports: null, loading: false });
      return;
    }
    // A different server's transports must not show while this one loads.
    setState({ transports: null, loading: true });
    let cancelled = false;
    void (async () => {
      try {
        const next = await clientAuth.getPairingTransports();
        if (!cancelled) setState({ transports: next, loading: false });
      } catch {
        if (!cancelled) setState({ transports: null, loading: false });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [clientAuth]);

  return state;
};
