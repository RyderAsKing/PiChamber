import { beforeEach, expect, test } from 'bun:test';
import React from 'react';

import { deferred, mount, setGlobal, settle } from '@/test-kit/page';
import { resetSttStatusCache } from './stt-status';
import { useComposerDictation, type ComposerDictationController } from './use-composer-dictation';

const FIVE_MINUTES = 5 * 60 * 16_000 * 2;

/** Bytes the server got; it refuses more than five minutes, as the real one does. */
let received = 0;
let speak: (seconds: number) => void = () => {};

class FakeServerSocket {
  readyState = 1;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  constructor() { queueMicrotask(() => this.onopen?.()); }
  send(data: string | Uint8Array) {
    if (typeof data !== 'string') { received += data.byteLength - 4; return; }
    const { type } = JSON.parse(data) as { type: string };
    if (type === 'start') this.say({ type: 'started', ackSequence: -1 });
    if (type === 'finish') this.say(received > FIVE_MINUTES ? { type: 'error', message: 'Too long' } : { type: 'final', text: 'spoken words' });
  }
  say(message: object) { queueMicrotask(() => this.onmessage?.({ data: JSON.stringify(message) })); }
  close() { this.readyState = 3; }
}

class FakeAudioContext {
  state = 'running';
  sampleRate = 16_000;
  destination = {};
  createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
  createGain() { return { gain: { value: 1 }, connect() {}, disconnect() {} }; }
  createScriptProcessor() {
    const processor = { onaudioprocess: null as ((event: object) => void) | null, connect() {}, disconnect() {} };
    speak = (seconds) => processor.onaudioprocess?.({ inputBuffer: { getChannelData: () => new Float32Array(seconds * 16_000).fill(0.5) } });
    return processor;
  }
  async close() {}
}

beforeEach(() => {
  received = 0;
  resetSttStatusCache();
  setGlobal('WebSocket', FakeServerSocket);
  setGlobal('fetch', async (url: string) => Response.json(String(url).includes('/api/stt/status')
    ? { config: { enabled: true, providerConfigId: 'local' }, models: [] }
    : { token: 't', expiresAt: Date.now() + 60_000 }));
  Object.assign(window, { AudioContext: FakeAudioContext });
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: async () => ({ getTracks: () => [] }) } });
});

test('a recording that reaches five minutes asks to be finished, and keeps its words', async () => {
  const full = deferred<string>();
  let dictation!: ComposerDictationController;
  const Probe = () => {
    dictation = useComposerDictation(() => { void dictation.finish().then(full.resolve); });
    return <p>{`${dictation.state} ${dictation.error}`}</p>;
  };
  const page = await mount(<Probe />);
  await settle(() => dictation.start());
  await settle();
  expect(page.lines()).toEqual(['recording null']);
  await settle(() => { for (let minute = 0; minute < 6; minute += 1) speak(60); });
  expect(await full.promise).toBe('spoken words');
  await settle();
  expect([received, page.lines()]).toEqual([FIVE_MINUTES, ['idle null']]);
});
