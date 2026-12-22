// Connection payload parsing + native QR scanning for the dedicated mobile app.
//
// Android uses the plugin's CameraX-backed startScan() flow. Unlike its ready-made
// scan() activity, this path bundles the barcode model in the app and does not need
// Google Play Services. iOS keeps the native ready-made scanner.

import { getClientPlatform } from '@/lib/platform';
import { setNativeWebViewBackground } from '@/lib/nativeFileSave';
import { parsePairingConnectionPayload, type PairingConnectionPayload } from '@/lib/connectionPayload';

type ConnectionPayload = { url: string } | { pairing: PairingConnectionPayload };

export type QrScanResult =
  | { status: 'ok'; url: string }
  | { status: 'pairing'; pairing: PairingConnectionPayload }
  | { status: 'cancelled' }
  | { status: 'unsupported' }
  | { status: 'permission-denied' }
  | { status: 'invalid' }
  | { status: 'failed' };

type ScannedBarcode = { rawValue?: string; displayValue?: string };
type ListenerHandle = { remove: () => void | Promise<void> };
type BarcodeScannerPlugin = {
  requestPermissions: () => Promise<{ camera: string }>;
  scan: (options: { formats: string[] }) => Promise<{ barcodes: ScannedBarcode[] }>;
  startScan: (options: { formats: string[] }) => Promise<void>;
  stopScan: () => Promise<void>;
  addListener: (
    event: 'barcodesScanned' | 'scanError',
    heard: (event: { barcodes?: ScannedBarcode[] }) => void,
  ) => Promise<ListenerHandle>;
};

const getScannerPlugin = (): BarcodeScannerPlugin | undefined =>
  (window as typeof window & { Capacitor?: { Plugins?: { BarcodeScanner?: BarcodeScannerPlugin } } }).Capacitor?.Plugins?.BarcodeScanner;

export const parseConnectionPayload = (raw: string): ConnectionPayload | null => {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (/^pichamber:\/\//i.test(trimmed)) {
    const pairing = parsePairingConnectionPayload(trimmed);
    return pairing ? { pairing } : null;
  }

  if (/^https?:\/\//i.test(trimmed)) return { url: trimmed };
  return null;
};

const readBarcode = (scanned: { barcodes?: ScannedBarcode[] } | undefined): QrScanResult | null => {
  const barcode = scanned?.barcodes?.[0];
  const raw = (barcode?.rawValue ?? barcode?.displayValue ?? '').trim();
  if (!raw) return null;
  const payload = parseConnectionPayload(raw);
  if (!payload) return { status: 'invalid' };
  return 'pairing' in payload ? { status: 'pairing', ...payload } : { status: 'ok', ...payload };
};

const scanWithBundledAndroidScanner = async (plugin: BarcodeScannerPlugin, signal?: AbortSignal): Promise<QrScanResult> => {
  let abort = () => {};
  const adding: Array<Promise<ListenerHandle>> = [];
  try {
    return await new Promise<QrScanResult>((resolve) => {
      let hasEnded = false;
      const finish = (result: QrScanResult) => {
        hasEnded = true;
        resolve(result);
      };
      abort = () => finish({ status: 'cancelled' });
      signal?.addEventListener('abort', abort);
      adding.push(
        plugin.addListener('barcodesScanned', (event) => {
          const result = readBarcode(event);
          if (result) finish(result);
        }),
        plugin.addListener('scanError', () => finish({ status: 'failed' })),
      );
      Promise.all(adding)
        .then(() => (hasEnded ? undefined : plugin.startScan({ formats: ['QR_CODE'] })))
        .catch(() => finish({ status: 'failed' }));
    });
  } finally {
    signal?.removeEventListener('abort', abort);
    const listeners = await Promise.allSettled(adding);
    await Promise.allSettled([
      ...listeners.map((listener) => listener.status === 'fulfilled' && listener.value.remove()),
      plugin.stopScan(),
    ]);
    await restoreAndroidWebViewBackground();
  }
};

/** The page's colour as a hex value, or null where nothing is painted. */
const readBackground = (element: Element): string | null => {
  const { backgroundColor } = window.getComputedStyle(element);
  const [red, green, blue, alpha = '1'] = backgroundColor.match(/[\d.]+/g) ?? [];
  if (!backgroundColor.startsWith('rgb') || Number(alpha) === 0) return null;
  return `#${[red, green, blue].map((part) => Number(part).toString(16).padStart(2, '0')).join('')}`;
};

/**
 * Repaint the native WebView with the theme background after a scan. Only
 * effective once the scanner overlay has restored the page's own colors.
 */
export const restoreAndroidWebViewBackground = async (): Promise<void> => {
  if (getClientPlatform() !== 'android') return;
  const color = readBackground(document.documentElement) ?? readBackground(document.body);
  if (color) await setNativeWebViewBackground(color);
};

export const isQrScanSupported = (): boolean => getScannerPlugin() !== undefined;

export const scanConnectionQr = async (options?: { signal?: AbortSignal }): Promise<QrScanResult> => {
  const plugin = getScannerPlugin();
  if (!plugin) return { status: 'unsupported' };

  try {
    const { camera } = await plugin.requestPermissions();
    if (camera !== 'granted' && camera !== 'limited') return { status: 'permission-denied' };

    if (options?.signal?.aborted) return { status: 'cancelled' };
    if (getClientPlatform() === 'android') return await scanWithBundledAndroidScanner(plugin, options?.signal);
    return readBarcode(await plugin.scan({ formats: ['QR_CODE'] })) ?? { status: 'cancelled' };
  } catch {
    return { status: 'failed' };
  }
};
