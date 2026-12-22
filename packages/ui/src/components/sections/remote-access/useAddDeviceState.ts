import * as React from 'react';
import QRCode from 'qrcode';
import { toast } from '@/components/ui';
import type { ClientAuthAPI, RemoteClientRecord } from '@/lib/api/types';
import {
  buildPairingConnectionPayload,
  encodePairingConnectionPayload,
  type PairingEndpointCandidate,
} from '@/lib/connectionPayload';
import { getIncludedRoutes, isReachable } from './addDeviceViewModel';
import { errorMessage } from '@/lib/errorMessage';

export interface PairingCode {
  pairingId: string;
  url: string;
  qrDataUrl: string;
  routes: string[];
  expiresAt: number | null;
}

/** What the dialog shows. Null while it is closed. */
type AddDeviceStep =
  | { kind: 'creating' }
  | { kind: 'unreachable'; inContainer: boolean }
  | { kind: 'failed'; message: string }
  | { kind: 'code'; code: PairingCode }
  | null;

export interface AddDeviceApi {
  step: AddDeviceStep;
  openDialog: () => void;
  closeDialog: () => void;
  regenerate: () => void;
  scrollToWays: (row: 'lan' | 'tailscale') => void;
}

/**
 * The "Add a device" flow. Opening it makes one pairing session that carries
 * every route the server has; the other device brings its own name. The dialog
 * closes by itself once a device has paired through this code. Closing it, or
 * asking for a new code, cancels the unused one on the server.
 */
export const useAddDeviceState = (
  clientAuth: ClientAuthAPI | undefined,
  devices: { remoteClients: RemoteClientRecord[]; reload: () => void },
): AddDeviceApi => {
  const [step, setStep] = React.useState<AddDeviceStep>(null);
  /** Only the newest code may be shown. */
  const newestRef = React.useRef(0);
  const { remoteClients, reload } = devices;

  const cancel = (pairingId: string) => {
    void clientAuth?.cancelPairing(pairingId).catch(() => undefined).then(reload);
  };

  const create = async () => {
    if (step?.kind === 'code') cancel(step.code.pairingId);
    const ticket = ++newestRef.current;
    const show = (next: AddDeviceStep) => {
      if (newestRef.current === ticket) setStep(next);
      return newestRef.current === ticket;
    };
    setStep({ kind: 'creating' });
    try {
      if (!clientAuth) throw new Error('Pairing is not available on this server.');
      const transports = await clientAuth.getPairingTransports();
      if (!isReachable(transports)) {
        show({ kind: 'unreachable', inContainer: transports.inContainer === true });
        return;
      }
      const { pairing, server } = await clientAuth.createPairingSession({
        allowedClientKinds: ['mobile', 'desktop'],
        ...(transports.lan ? { serverUrl: transports.lan } : {}),
        includeRelay: transports.relayAvailable,
        includeDirect: true,
      });
      const candidates = server.candidates as unknown as PairingEndpointCandidate[];
      const url = encodePairingConnectionPayload(buildPairingConnectionPayload({
        pairingId: pairing.id,
        secret: pairing.secret,
        label: server.label,
        fingerprint: pairing.fingerprint ?? undefined,
        expiresAt: pairing.expiresAt,
        candidates,
      }));
      const code: PairingCode = {
        pairingId: pairing.id,
        url,
        qrDataUrl: await QRCode.toDataURL(url, { width: 1024, margin: 2, errorCorrectionLevel: 'L' }),
        routes: getIncludedRoutes(candidates, transports.publicUrl),
        expiresAt: pairing.expiresAt ? Date.parse(pairing.expiresAt) : null,
      };
      if (show({ kind: 'code', code })) reload();
      else cancel(pairing.id);
    } catch (cause) {
      show({ kind: 'failed', message: errorMessage(cause) });
    }
  };

  const close = () => {
    newestRef.current += 1;
    setStep(null);
  };

  const pairingId = step?.kind === 'code' ? step.code.pairingId : null;
  React.useEffect(() => {
    if (!pairingId || !remoteClients.some((client) => client.pairingId === pairingId)) return;
    setStep(null);
    toast.success('Device connected.');
  }, [pairingId, remoteClients]);

  return {
    step,
    openDialog: () => void create(),
    regenerate: () => void create(),
    closeDialog: () => {
      if (pairingId) cancel(pairingId);
      close();
    },
    scrollToWays: (row) => {
      close();
      window.requestAnimationFrame(() => {
        document.getElementById(`remote-access-${row}-row`)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
      });
    },
  };
};
