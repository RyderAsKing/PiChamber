import { fork } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';

import { afterTest } from '../../http.test-kit.js';
import { SttWorkerClient } from './worker-client.js';

// A made-up worker, run as a real child process. The model id says how it
// behaves; each answer carries every request it has seen, in order.
const FAKE_WORKER = `
const seen = [];
process.on('disconnect', () => { if (!seen.includes('transcribe stubborn')) process.exit(0); });
setInterval(() => {}, 1000);
process.on('message', ({ type, requestId, modelId }) => {
  seen.push(type + ' ' + modelId);
  const answer = (message) => process.send({ type: 'response', requestId, ...message });
  if (modelId === 'hang') return;
  if (modelId === 'crash') return process.stderr.write('native addon failed', () => process.exit(3));
  if (modelId === 'bad' || (type === 'evict' && modelId === 'busy')) return answer({ ok: false, error: 'bad audio' });
  setTimeout(() => answer({ ok: true, result: { pid: process.pid, seen: [...seen] } }), modelId === 'slow' ? 150 : 0);
});
`;

const startClient = async (options = {}) => {
  const folder = await mkdtemp(join(tmpdir(), 'pichamber-stt-worker-'));
  afterTest(() => rm(folder, { recursive: true, force: true }));
  const script = join(folder, 'worker.cjs');
  await writeFile(script, FAKE_WORKER);
  const workers = [];
  const client = new SttWorkerClient({
    forceKillMs: 20,
    forkWorker: (_script, args, forkOptions) => {
      const worker = fork(script, args, forkOptions);
      workers.push(worker);
      return worker;
    },
    ...options,
  });
  afterTest(async () => {
    client.shutdown();
    await Promise.all(workers.map(stopped));
  });
  return { client, workers, transcribe: (modelId) => client.transcribe({ modelId }) };
};
const stopped = (worker) => vi.waitFor(() => expect(worker.exitCode ?? worker.signalCode).not.toBeNull(), { timeout: 5_000 });

describe('the worker process', () => {
  test('one worker does one transcription at a time', async () => {
    const { transcribe, workers } = await startClient();
    const [first, second] = await Promise.all([transcribe('slow'), transcribe('b')]);
    // The second request had not been sent when the first was answered.
    expect(first.seen).toEqual(['transcribe slow']);
    expect(second.seen).toEqual(['transcribe slow', 'transcribe b']);
    expect(workers).toHaveLength(1);
  });

  test('it stops when idle, not during a transcription, and starts again when needed', async () => {
    const { transcribe, workers } = await startClient({ idleShutdownMs: 40 });
    await transcribe('a');
    await transcribe('slow');
    expect(workers).toHaveLength(1);
    await stopped(workers[0]);
    expect((await transcribe('b')).seen).toEqual(['transcribe b']);
    expect(workers).toHaveLength(2);
  });

  test('a crash is reported with its cause, and the next transcription gets a new worker', async () => {
    const { transcribe } = await startClient();
    await expect(transcribe('crash')).rejects.toThrow('STT worker exited (code 3): native addon failed');
    expect((await transcribe('a')).seen).toEqual(['transcribe a']);
  });

  test('a failed or hanging transcription does not stop the next one', async () => {
    const { client, transcribe, workers } = await startClient();
    await expect(transcribe('bad')).rejects.toThrow('bad audio');
    client.requestTimeoutMs = 50;
    const hanging = transcribe('hang');
    await expect(hanging).rejects.toThrow('STT worker timed out');
    client.requestTimeoutMs = 10_000;
    expect((await transcribe('a')).seen).toEqual(['transcribe bad', 'transcribe hang', 'transcribe a']);
    expect(workers).toHaveLength(1);
  });

  test('server shutdown ends everything, also a worker that will not leave', async () => {
    const { client, transcribe, workers } = await startClient();
    await transcribe('stubborn');
    const pending = [transcribe('hang'), transcribe('b')].map((transcription) => transcription.catch((error) => error.message));
    await vi.waitFor(() => expect(client.pending.size).toBe(1));
    client.shutdown();
    expect(await Promise.all(pending)).toEqual(['STT worker shut down', 'STT worker shut down']);
    await stopped(workers[0]);
    await expect(transcribe('c')).rejects.toThrow('STT worker shut down');
    await expect(client.changeModelFiles('a', () => {})).rejects.toThrow('STT worker shut down');
    expect(workers).toHaveLength(1);
  });

  test('the real worker answers with the reason a model cannot load', async () => {
    const modelsDir = await mkdtemp(join(tmpdir(), 'pichamber-stt-empty-'));
    const client = new SttWorkerClient();
    afterTest(async () => {
      client.shutdown();
      await rm(modelsDir, { recursive: true, force: true });
    });
    const audio = { pcm16: Buffer.alloc(2), sampleRate: 16_000, modelsDir };
    await expect(client.transcribe({ ...audio, modelId: 'whisper-tiny-int8' })).rejects.toThrow('Missing Whisper encoder');
    await expect(client.transcribe({ ...audio, modelId: 'parakeet-tdt-0.6b-v3-int8' })).rejects.toThrow('Missing Parakeet encoder');
    expect(await client.request({ type: 'evict', modelId: 'whisper-tiny-int8' })).toEqual({ freed: 0 });
  });
});

describe('changing a model\'s files', () => {
  test('no worker is started for it', async () => {
    const { client, workers } = await startClient();
    expect(await client.changeModelFiles('a', () => 'done')).toBe('done');
    expect(workers).toEqual([]);
  });

  test('it waits for the transcription before it, holds the next one, and frees the model', async () => {
    const { client, transcribe } = await startClient();
    const order = [];
    const before = transcribe('slow').then(() => order.push('transcribed'));
    const change = client.changeModelFiles('a', async () => {
      order.push('moving');
      await new Promise((resolve) => { setTimeout(resolve, 20); });
      order.push('moved');
    });
    const after = transcribe('a').then(({ seen }) => order.push(...seen));
    await Promise.all([before, change, after]);
    expect(order).toEqual(['transcribed', 'moving', 'moved', 'transcribe slow', 'evict a', 'transcribe a']);
  });

  test('a failed change still frees the model', async () => {
    const { client, transcribe } = await startClient();
    await transcribe('a');
    await expect(client.changeModelFiles('a', () => { throw new Error('rename failed'); })).rejects.toThrow('rename failed');
    expect((await transcribe('b')).seen).toContain('evict a');
  });

  test('a worker that cannot free the model is replaced', async () => {
    const { client, transcribe, workers } = await startClient();
    await transcribe('busy');
    await client.changeModelFiles('busy', () => {});
    await stopped(workers[0]);
    expect((await transcribe('a')).seen).toEqual(['transcribe a']);
  });
});
