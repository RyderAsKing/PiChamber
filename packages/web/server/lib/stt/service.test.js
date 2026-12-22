import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');
const FILES = { 'encoder.onnx': Buffer.from('current encoder'), 'tokens.txt': Buffer.from('current tokens') };
const SPEC = {
  id: 'test-model',
  type: 'whisper',
  description: 'Acme Test model, English',
  vendor: 'acme',
  vendorName: 'Acme',
  name: 'Test model',
  language: 'English',
  repo: 'acme/test-model',
  revision: 'abc123',
  directory: 'test-model-dir',
  files: { encoder: 'encoder.onnx', tokens: 'tokens.txt' },
  requiredFiles: Object.entries(FILES).map(([name, content]) => ({ path: name, sizeBytes: content.length, sha256: sha256(content) })),
  sizeBytes: Object.values(FILES).reduce((total, content) => total + content.length, 0),
};

vi.mock('./local/model-catalog.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    LOCAL_STT_MODEL_IDS: ['test-model'],
    DEFAULT_LOCAL_STT_MODEL: 'test-model',
    isLocalSttModelId: (value) => value === 'test-model',
    getLocalSttModelSpec: () => SPEC,
    getLocalSttModelDir: (modelsDir) => path.join(modelsDir, SPEC.directory),
  };
});

const { createSttService } = await import('./service.js');

let root;
let server;
let service;
let gate;
let fileChanges;
let duringChange;

// Stands in for the STT worker: records each model-file change it is asked
// to run between transcriptions.
const fakeWorkerClient = () => ({
  changeModelFiles: async (modelId, change) => {
    await duringChange?.();
    const result = await change();
    fileChanges.push(modelId);
    return result;
  },
  transcribe: async () => ({ text: 'hello' }),
  shutdown() {},
});
const createService = () => createSttService({
  modelsDir: path.join(root, 'speech-models'),
  configFile: path.join(root, 'stt', 'config.json'),
  modelsUrl: `http://127.0.0.1:${server.address().port}`,
  workerClient: fakeWorkerClient(),
});

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'pichamber-stt-service-'));
  gate = null;
  fileChanges = [];
  duringChange = null;
  server = createServer(async (req, res) => {
    await gate?.promise;
    const name = req.url.split('/').pop();
    if (!FILES[name]) return void res.writeHead(404).end();
    res.writeHead(200, { 'content-length': FILES[name].length });
    res.end(FILES[name]);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  service = createService();
});

afterEach(async () => {
  service.shutdown();
  await new Promise((resolve) => server.close(resolve));
  await rm(root, { recursive: true, force: true });
});

const modelDir = () => path.join(root, 'speech-models', SPEC.directory);
const writeOlderInstall = async (files) => {
  await mkdir(modelDir(), { recursive: true });
  for (const [name, content] of Object.entries(files)) await writeFile(path.join(modelDir(), name), content);
  await writeFile(path.join(modelDir(), '.pichamber-stt-model.json'), JSON.stringify({
    version: 1,
    modelId: 'test-model',
    archiveSha256: 'f'.repeat(64),
    files: Object.entries(files).map(([name, content]) => ({ path: name, size: content.length, sha256: sha256(content) })),
  }));
};
const modelStatus = async () => (await service.getStatus()).models[0];
const waitForDownload = async () => {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (!(await modelStatus()).downloading) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('download did not finish');
};

describe('STT service model status', () => {
  it('keeps an archive-era install as an older release until it is deleted and downloaded again', async () => {
    await writeOlderInstall({ 'encoder.onnx': Buffer.from('older encoder'), 'tokens.txt': Buffer.from('older tokens') });

    expect(await modelStatus()).toMatchObject({ vendor: 'acme', vendorName: 'Acme', name: 'Test model', language: 'English', installed: true, outdated: true, corrupt: false, downloadError: null });
    expect(await service.requestModelDownload('test-model')).toEqual({ ok: true, installed: true });

    await service.deleteModel('test-model');
    expect(await modelStatus()).toMatchObject({ installed: false, outdated: false, corrupt: false });
    await expect(stat(modelDir())).rejects.toThrow();

    expect(await service.requestModelDownload('test-model')).toEqual({ ok: true, installed: false });
    await waitForDownload();
    expect(await modelStatus()).toMatchObject({ installed: true, outdated: false, downloadError: null });
    expect(await readFile(path.join(modelDir(), 'encoder.onnx'), 'utf8')).toBe('current encoder');
  });

  it('updates an older release in place and keeps it installed while the update runs', async () => {
    const older = { 'encoder.onnx': Buffer.from('older encoder'), 'tokens.txt': Buffer.from('older tokens') };
    await writeOlderInstall(older);
    await expect(service.updateModel('missing-model')).rejects.toThrow('Unknown STT model');

    expect(await service.updateModel('test-model')).toEqual({ ok: true, updating: true });
    expect(await modelStatus()).toMatchObject({ installed: true });
    await waitForDownload();
    expect(await modelStatus()).toMatchObject({ installed: true, outdated: false, downloadError: null });
    expect(await readFile(path.join(modelDir(), 'encoder.onnx'), 'utf8')).toBe('current encoder');
    expect(await service.updateModel('test-model')).toEqual({ ok: true, updating: false });
    // The swap ran between transcriptions, which also freed the old engine.
    expect(fileChanges).toEqual(['test-model']);
  });

  it('reports an update in progress as updating, with the older release still installed', async () => {
    await writeOlderInstall({ 'encoder.onnx': Buffer.from('older encoder'), 'tokens.txt': Buffer.from('older tokens') });
    let release;
    gate = { promise: new Promise((resolve) => { release = resolve; }) };
    await service.updateModel('test-model');
    expect(await modelStatus()).toMatchObject({ installed: true, outdated: true, downloading: true, updating: true });
    release();
    await waitForDownload();
    expect(await modelStatus()).toMatchObject({ installed: true, outdated: false, downloading: false, updating: false });
  });

  it('checks the files for dictation only before or after an update swaps them, never during', async () => {
    await writeOlderInstall({ 'encoder.onnx': Buffer.from('older encoder'), 'tokens.txt': Buffer.from('older tokens') });
    await service.updateConfig({ enabled: true, providerConfigId: 'local', localModelId: 'test-model' });
    const order = [];
    let transcriber;
    // Dictation starts just as the swap begins, and the swap takes a while.
    // Without the per-model lock its checksum pass would run meanwhile and
    // could read the new files against the old manifest, call the install
    // corrupt, and delete it. With it, the check waits for the swap.
    duringChange = async () => {
      transcriber = service.createTranscriber('local').then((result) => { order.push('checked'); return result; });
      await new Promise((resolve) => setTimeout(resolve, 50));
      order.push('swapped');
    };
    await service.updateModel('test-model');
    await waitForDownload();
    await expect(transcriber).resolves.toBeTruthy();
    expect(order).toEqual(['swapped', 'checked']);
    expect(await modelStatus()).toMatchObject({ installed: true, outdated: false });
    expect(await readFile(path.join(modelDir(), 'encoder.onnx'), 'utf8')).toBe('current encoder');
  });

  it('frees the worker\'s engine when a model is deleted', async () => {
    await writeOlderInstall(FILES);
    await service.deleteModel('test-model');
    expect(fileChanges).toEqual(['test-model']);
  });

  it('puts back an earlier release an interrupted update left aside when it starts', async () => {
    service.shutdown();
    await writeOlderInstall({ 'encoder.onnx': Buffer.from('older encoder'), 'tokens.txt': Buffer.from('older tokens') });
    await rename(modelDir(), path.join(root, 'speech-models', `.replaced-test-model-${randomUUID()}`));
    await mkdir(path.join(root, 'speech-models', `.staging-test-model-${randomUUID()}`));
    service = createService();
    expect(await modelStatus()).toMatchObject({ installed: true, outdated: true });
    expect(await readdir(path.join(root, 'speech-models'))).toEqual([SPEC.directory]);
  });

  it('reports a failed update and keeps the older release', async () => {
    await writeOlderInstall({ 'encoder.onnx': Buffer.from('older encoder'), 'tokens.txt': Buffer.from('older tokens') });
    await new Promise((resolve) => server.close(resolve));
    await service.updateModel('test-model');
    await waitForDownload();
    expect(await modelStatus()).toMatchObject({ installed: true, outdated: true, downloadError: expect.stringMatching(/^Could not reach/) });
    expect(await readFile(path.join(modelDir(), 'encoder.onnx'), 'utf8')).toBe('older encoder');
    expect(fileChanges).toEqual([]);
    server = createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  });

  it('refuses to update a model that is not installed', async () => {
    await expect(service.updateModel('test-model')).rejects.toThrow('not installed');
  });

  it('reports why a download failed until the next attempt', async () => {
    await new Promise((resolve) => server.close(resolve));
    await service.requestModelDownload('test-model');
    await waitForDownload();
    expect(await modelStatus()).toMatchObject({ installed: false, downloading: false, downloadError: expect.stringMatching(/^Could not reach 127\.0\.0\.1:\d+/) });
    server = createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  });
});
