import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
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

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'pichamber-stt-service-'));
  server = createServer((req, res) => {
    const name = req.url.split('/').pop();
    if (!FILES[name]) return void res.writeHead(404).end();
    res.writeHead(200, { 'content-length': FILES[name].length });
    res.end(FILES[name]);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  service = createSttService({
    modelsDir: path.join(root, 'speech-models'),
    configFile: path.join(root, 'stt', 'config.json'),
    modelsUrl: `http://127.0.0.1:${server.address().port}`,
  });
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
  });

  it('reports a failed update and keeps the older release', async () => {
    await writeOlderInstall({ 'encoder.onnx': Buffer.from('older encoder'), 'tokens.txt': Buffer.from('older tokens') });
    await new Promise((resolve) => server.close(resolve));
    await service.updateModel('test-model');
    await waitForDownload();
    expect(await modelStatus()).toMatchObject({ installed: true, outdated: true, downloadError: expect.stringMatching(/^Could not reach/) });
    expect(await readFile(path.join(modelDir(), 'encoder.onnx'), 'utf8')).toBe('older encoder');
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
