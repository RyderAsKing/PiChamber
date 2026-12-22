import React from 'react';

import type { UseMobileConnection } from './mobile/mobileConnectionTypes';
import { MobileQrConnectionLoading, MobileQrScannerOverlay } from './MobileQrScannerOverlay';
import { isQrScanSupported, scanConnectionQr, type QrScanResult } from './mobileQrScan';

const SCAN_ERRORS: Partial<Record<QrScanResult['status'], string>> = {
  'permission-denied': 'Camera access is off. Enable it in Settings to scan a QR code.',
  invalid: 'That QR code is not a PiChamber connection code.',
  unsupported: 'QR scanning is only available in the installed mobile app.',
  failed: 'Could not scan that QR code. Try again or enter the URL manually.',
};

/** Scans a QR code and connects to the server it names. `overlay` covers the page meanwhile. */
export function useMobileQrConnect(
  conn: UseMobileConnection,
  { onAddress, onFailed }: { onAddress?: (url: string) => void; onFailed?: () => void } = {},
) {
  const [phase, setPhase] = React.useState<'scanning' | 'connecting' | null>(null);
  const [isSupported] = React.useState(isQrScanSupported);
  const scanRef = React.useRef<AbortController | null>(null);
  React.useEffect(() => () => scanRef.current?.abort(), []);

  const scan = async () => {
    if (scanRef.current || conn.isBusy) return;
    const controller = new AbortController();
    scanRef.current = controller;
    conn.setError(null);
    setPhase('scanning');
    const result = await scanConnectionQr({ signal: controller.signal });
    scanRef.current = null;
    if (result.status === 'ok' || result.status === 'pairing') {
      setPhase('connecting');
      if (result.status === 'pairing') {
        await conn.redeemPairingConnection(result.pairing);
      } else {
        onAddress?.(result.url);
        await conn.connect({ url: result.url });
      }
    } else if (result.status !== 'cancelled') {
      onFailed?.();
      conn.setError(SCAN_ERRORS[result.status] ?? null);
    }
    setPhase(null);
  };

  const overlay = phase === 'scanning'
    ? <MobileQrScannerOverlay onCancel={() => scanRef.current?.abort()} />
    : phase === 'connecting' ? <MobileQrConnectionLoading /> : null;
  return { isSupported, isScanning: phase === 'scanning', scan, overlay };
}
