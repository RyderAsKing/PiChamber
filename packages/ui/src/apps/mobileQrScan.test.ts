import { beforeEach, expect, test } from 'bun:test';
import { deferred, setGlobal, settle } from '@/test-kit/page';

import { buildPairingConnectionPayload, encodePairingConnectionPayload } from '@/lib/connectionPayload';
import { parseConnectionPayload, scanConnectionQr } from './mobileQrScan';

const pairing = buildPairingConnectionPayload({
  pairingId: 'pair_abc', secret: 'one-time', label: 'My Desktop',
  candidates: [
    { type: 'lan', url: 'http://192.168.1.20:4096', priority: 10 },
    { type: 'relay', relayUrl: 'wss://relay.example/ws', serverId: 'srv_1', hostEncPubJwk: { kty: 'EC', crv: 'P-256', x: 'eHhY', y: 'eVlZ' }, priority: 30 },
  ],
});
const link = encodePairingConnectionPayload(pairing);

test.each<[string, unknown]>([
  ['https://oc.example', { url: 'https://oc.example' }],
  ['  http://192.168.1.10:2606 ', { url: 'http://192.168.1.10:2606' }],
  [link, { pairing: expect.objectContaining({ pairingId: 'pair_abc', secret: 'one-time', candidates: pairing.candidates }) }],
  [link.replace('pichamber://connect', 'PiChamber://CONNECT/'), { pairing: expect.objectContaining({ pairingId: 'pair_abc' }) }],
  [`pichamber://connect?v=2&p=${'A'.repeat(20_000)}`, null],
  ['', null],
  ['hello world', null],
  ['pichamber://connect', null],
  ['pichamber://session/abc', null],
  // Links from versions before pairing.
  ['pichamber://connect?v=1&server=http%3A%2F%2F192.168.1.10%3A2606&token=tok', null],
  ['pichamber://connect?v=1&mode=relay#offer=eyJ2IjoxfQ', null],
])('reads a scanned %p', (raw, expected) => {
  expect(parseConnectionPayload(raw)).toEqual(expected as never);
});

// ---- The Android camera --------------------------------------------------------

type Heard = (event: { barcodes?: Array<{ rawValue?: string }> }) => void;
let camera: { permission: string; running: boolean; formats?: unknown; stops: number; listeners: Map<string, Heard> };
/** What happens when the camera starts, and when a listener is added. */
let onStart: () => void;
let onListen: (event: string) => Promise<void>;
const see = (rawValue: string) => camera.listeners.get('barcodesScanned')?.({ barcodes: [{ rawValue }] });

beforeEach(() => {
  camera = { permission: 'granted', running: false, stops: 0, listeners: new Map() };
  onStart = () => {};
  onListen = async () => {};
  setGlobal('Capacitor', {
    getPlatform: () => 'android',
    Plugins: {
      BarcodeScanner: {
        // The ready-made scanner needs Google Play Services.
        scan: () => { throw new Error('not this one'); },
        requestPermissions: async () => ({ camera: camera.permission }),
        startScan: async ({ formats }: { formats: string[] }) => { camera.running = true; camera.formats = formats; onStart(); },
        stopScan: async () => { camera.running = false; camera.stops += 1; },
        addListener: async (event: string, heard: Heard) => {
          await onListen(event);
          camera.listeners.set(event, heard);
          return { remove: () => { camera.listeners.delete(event); } };
        },
      },
    },
  });
});

test.each<[string, () => void, object, unknown]>([
  ['an address', () => see('https://oc.example'), { status: 'ok', url: 'https://oc.example' }, ['QR_CODE']],
  ['a pairing link', () => see(link), { status: 'pairing', pairing: { pairingId: 'pair_abc' } }, ['QR_CODE']],
  ['something else', () => see('hello'), { status: 'invalid' }, ['QR_CODE']],
  ['a camera error', () => camera.listeners.get('scanError')?.({}), { status: 'failed' }, ['QR_CODE']],
  ['no permission', () => {}, { status: 'permission-denied' }, undefined],
])('the camera is put away after %s', async (name, start, expected, formats) => {
  if (name === 'no permission') camera.permission = 'denied';
  onStart = start;
  expect(await scanConnectionQr()).toMatchObject(expected);
  expect(camera).toMatchObject({ running: false, stops: formats ? 1 : 0, listeners: new Map() });
  expect(camera.formats).toEqual(formats);
});

test.each([true, false])('closing the scanner puts the camera away (while it is still starting: %p)', async (starting) => {
  const gate = deferred();
  if (starting) onListen = () => gate.promise;
  const closing = new AbortController();
  const scan = scanConnectionQr({ signal: closing.signal });
  await settle();
  expect(camera.running).toBe(!starting);
  closing.abort();
  gate.resolve();
  expect(await scan).toEqual({ status: 'cancelled' });
  expect([camera.running, camera.stops, camera.listeners.size, camera.formats]).toEqual([false, 1, 0, starting ? undefined : ['QR_CODE']]);
});

test('a listener that cannot be added fails the scan and leaves no other behind', async () => {
  onListen = async (event) => { if (event === 'scanError') throw new Error('no'); };
  expect(await scanConnectionQr()).toEqual({ status: 'failed' });
  expect([camera.running, camera.stops, camera.listeners.size]).toEqual([false, 1, 0]);
});
