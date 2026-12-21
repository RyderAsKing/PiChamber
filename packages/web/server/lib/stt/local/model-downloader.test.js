import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');
const FILES = {
  'encoder.onnx': Buffer.from('encoder weights '.repeat(4096)),
  'tokens.txt': Buffer.from('a 0\nb 1\n'),
};
const SPEC = {
  id: 'test-model',
  type: 'whisper',
  description: 'Test model',
  repo: 'acme/test-model',
  revision: 'abc123',
  directory: 'test-model-dir',
  files: { encoder: 'encoder.onnx', tokens: 'tokens.txt' },
  requiredFiles: Object.entries(FILES).map(([name, content]) => ({ path: name, sizeBytes: content.length, sha256: sha256(content) })),
  sizeBytes: Object.values(FILES).reduce((total, content) => total + content.length, 0),
};

vi.mock('./model-catalog.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    isLocalSttModelId: (value) => value === 'test-model',
    getLocalSttModelSpec: () => SPEC,
    getLocalSttModelDir: (modelsDir) => path.join(modelsDir, SPEC.directory),
  };
});

const { describeLocalSttModelError, ensureLocalSttModel, inspectLocalSttModel, recoverLocalSttModels } = await import('./model-downloader.js');

let modelsDir;
let server;
let modelsUrl;
let respond;
const requests = [];

beforeEach(async () => {
  modelsDir = await mkdtemp(path.join(os.tmpdir(), 'pichamber-stt-models-'));
  requests.length = 0;
  respond = (name, res) => {
    res.writeHead(200, { 'content-length': FILES[name].length });
    res.end(FILES[name]);
  };
  server = createServer((req, res) => {
    requests.push(req.url);
    const prefix = `/${SPEC.repo}/resolve/${SPEC.revision}/`;
    const name = req.url.startsWith(prefix) ? decodeURIComponent(req.url.slice(prefix.length)) : null;
    if (!name || !FILES[name]) {
      res.writeHead(404).end();
      return;
    }
    respond(name, res);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  modelsUrl = `http://127.0.0.1:${server.address().port}`;
});

afterEach(async () => {
  await new Promise((resolve) => server.close(resolve));
  await rm(modelsDir, { recursive: true, force: true });
});

const modelDir = () => path.join(modelsDir, SPEC.directory);
const leftovers = async () => (await readdir(modelsDir)).filter((name) => name.startsWith('.staging-') || name.startsWith('.replaced-'));

const writeLegacyInstall = async (files) => {
  await mkdir(modelDir(), { recursive: true });
  for (const [name, content] of Object.entries(files)) await writeFile(path.join(modelDir(), name), content);
  const manifest = {
    version: 1,
    modelId: 'test-model',
    archiveSha256: 'f'.repeat(64),
    files: Object.entries(files).map(([name, content]) => ({ path: name, size: content.length, sha256: sha256(content) })),
  };
  await writeFile(path.join(modelDir(), '.pichamber-stt-model.json'), JSON.stringify(manifest));
};

describe('ensureLocalSttModel', () => {
  it('downloads every pinned file from the revision and installs it as current', async () => {
    const progress = [];
    await ensureLocalSttModel({ modelsDir, modelId: 'test-model', modelsUrl: `${modelsUrl}/`, onProgress: (done, total) => progress.push([done, total]) });

    expect(requests).toEqual([
      '/acme/test-model/resolve/abc123/encoder.onnx',
      '/acme/test-model/resolve/abc123/tokens.txt',
    ]);
    for (const [name, content] of Object.entries(FILES)) expect(await readFile(path.join(modelDir(), name))).toEqual(content);
    const manifest = JSON.parse(await readFile(path.join(modelDir(), '.pichamber-stt-model.json'), 'utf8'));
    expect(manifest).toMatchObject({ version: 2, modelId: 'test-model', source: { repo: 'acme/test-model', revision: 'abc123' } });
    expect(progress.at(-1)).toEqual([SPEC.sizeBytes, SPEC.sizeBytes]);
    expect(await inspectLocalSttModel(modelsDir, 'test-model', { verifyChecksums: true })).toEqual({ installed: true, corrupt: false, current: true });
    expect(await leftovers()).toEqual([]);
  });

  it('rejects a file whose advertised size differs from the pin and installs nothing', async () => {
    respond = (name, res) => {
      const content = name === 'tokens.txt' ? Buffer.concat([FILES[name], Buffer.from('extra')]) : FILES[name];
      res.writeHead(200, { 'content-length': content.length });
      res.end(content);
    };
    await expect(ensureLocalSttModel({ modelsDir, modelId: 'test-model', modelsUrl })).rejects.toThrow('tokens.txt on 127.0.0.1');
    expect(await inspectLocalSttModel(modelsDir, 'test-model')).toMatchObject({ installed: false });
    expect(await leftovers()).toEqual([]);
  });

  it('rejects a streamed file that grows past its pinned size', async () => {
    respond = (name, res) => {
      res.writeHead(200, { 'transfer-encoding': 'chunked' });
      res.end(Buffer.concat([FILES[name], Buffer.from('extra')]));
    };
    await expect(ensureLocalSttModel({ modelsDir, modelId: 'test-model', modelsUrl })).rejects.toThrow('larger than the pinned model file');
    expect(await leftovers()).toEqual([]);
  });

  it('rejects a file with the pinned size but different bytes', async () => {
    respond = (name, res) => {
      const content = Buffer.alloc(FILES[name].length, 0x61);
      res.writeHead(200, { 'content-length': content.length });
      res.end(content);
    };
    await expect(ensureLocalSttModel({ modelsDir, modelId: 'test-model', modelsUrl })).rejects.toThrow('encoder.onnx failed checksum verification');
    expect(await inspectLocalSttModel(modelsDir, 'test-model')).toMatchObject({ installed: false });
    expect(await leftovers()).toEqual([]);
  });

  it('names the file and HTTP status when the host refuses a download', async () => {
    respond = (_name, res) => res.writeHead(503).end();
    await expect(ensureLocalSttModel({ modelsDir, modelId: 'test-model', modelsUrl })).rejects.toThrow('Could not download encoder.onnx: 127.0.0.1');
    await expect(ensureLocalSttModel({ modelsDir, modelId: 'test-model', modelsUrl })).rejects.toThrow('HTTP 503');
  });

  it('says which host it could not reach', async () => {
    await new Promise((resolve) => server.close(resolve));
    await expect(ensureLocalSttModel({ modelsDir, modelId: 'test-model', modelsUrl })).rejects.toThrow(/^Could not reach 127\.0\.0\.1:\d+/);
    server = createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  });

  it('fails a download whose host goes quiet, and leaves nothing behind', async () => {
    respond = (name, res) => {
      res.writeHead(200, { 'content-length': FILES[name].length });
      res.write(FILES[name].subarray(0, 10));
    };
    await expect(ensureLocalSttModel({ modelsDir, modelId: 'test-model', modelsUrl, stallTimeoutMs: 100 }))
      .rejects.toThrow('Downloading encoder.onnx stopped: 127.0.0.1');
    expect(await leftovers()).toEqual([]);
    server.closeAllConnections();
  });

  it('stops when cancelled mid-file and leaves nothing behind', async () => {
    const controller = new AbortController();
    respond = (name, res) => {
      res.writeHead(200, { 'content-length': FILES[name].length });
      res.write(FILES[name].subarray(0, 10), () => setTimeout(() => controller.abort(), 20));
    };
    await expect(ensureLocalSttModel({ modelsDir, modelId: 'test-model', modelsUrl, signal: controller.signal })).rejects.toThrow();
    expect(await inspectLocalSttModel(modelsDir, 'test-model')).toMatchObject({ installed: false });
    expect(await leftovers()).toEqual([]);
    server.closeAllConnections();
  });

  it('reports a file that ends short of its pinned size as incomplete', async () => {
    respond = (name, res) => {
      res.writeHead(200, { 'transfer-encoding': 'chunked' });
      res.end(FILES[name].subarray(0, FILES[name].length - 1));
    };
    await expect(ensureLocalSttModel({ modelsDir, modelId: 'test-model', modelsUrl })).rejects.toThrow('The download of encoder.onnx from 127.0.0.1');
    expect(await leftovers()).toEqual([]);
  });

  it('installs from a mirror that compresses the files it sends', async () => {
    respond = (name, res) => {
      const body = gzipSync(FILES[name]);
      res.writeHead(200, { 'content-encoding': 'gzip', 'content-length': body.length });
      res.end(body);
    };
    await ensureLocalSttModel({ modelsDir, modelId: 'test-model', modelsUrl });
    expect(await inspectLocalSttModel(modelsDir, 'test-model', { verifyChecksums: true })).toMatchObject({ installed: true, current: true });
  });

  it('refuses a mirror address with credentials without repeating them', async () => {
    const withCredentials = modelsUrl.replace('http://', 'http://someone:hunter2@');
    const error = await ensureLocalSttModel({ modelsDir, modelId: 'test-model', modelsUrl: withCredentials }).catch((caught) => caught);
    expect(describeLocalSttModelError(error)).toBe('PICHAMBER_SPEECH_MODELS_URL must not contain a user name or password.');
    expect(requests).toEqual([]);
  });

  it('reports a failed write by its error code, without the server path', async () => {
    if (process.getuid?.() === 0) return; // root writes through read-only folders
    await mkdir(modelsDir, { recursive: true });
    await chmod(modelsDir, 0o500);
    try {
      const error = await ensureLocalSttModel({ modelsDir, modelId: 'test-model', modelsUrl }).catch((caught) => caught);
      expect(describeLocalSttModelError(error)).toMatch(/^Could not install the model files \(E[A-Z]+\)$/);
    } finally {
      await chmod(modelsDir, 0o700);
    }
  });

  it('describes a filesystem error by its code alone', () => {
    const error = Object.assign(new Error("EACCES: permission denied, open '/home/someone/.config/pichamber/speech-models/x'"), { code: 'EACCES', syscall: 'open' });
    expect(describeLocalSttModelError(error)).toBe('Could not install the model files (EACCES)');
    expect(describeLocalSttModelError(new Error('something odd'))).toBe('Could not install the model files');
  });

  it('runs the final move through commitInstall', async () => {
    const commits = [];
    await ensureLocalSttModel({ modelsDir, modelId: 'test-model', modelsUrl, commitInstall: async (commit) => { commits.push('before'); await commit(); commits.push('after'); } });
    expect(commits).toEqual(['before', 'after']);
    expect(await inspectLocalSttModel(modelsDir, 'test-model')).toMatchObject({ installed: true });
  });

  it('keeps an install from an earlier release instead of downloading again', async () => {
    await writeLegacyInstall({ 'encoder.onnx': Buffer.from('older encoder'), 'tokens.txt': Buffer.from('older tokens') });
    await ensureLocalSttModel({ modelsDir, modelId: 'test-model', modelsUrl });
    expect(requests).toEqual([]);
    expect(await readFile(path.join(modelDir(), 'encoder.onnx'), 'utf8')).toBe('older encoder');
  });

  it('updates an install from an earlier release in place once the current files verified', async () => {
    await writeLegacyInstall({ 'encoder.onnx': Buffer.from('older encoder'), 'tokens.txt': Buffer.from('older tokens') });
    await ensureLocalSttModel({ modelsDir, modelId: 'test-model', modelsUrl, update: true });
    for (const [name, content] of Object.entries(FILES)) expect(await readFile(path.join(modelDir(), name))).toEqual(content);
    expect(await inspectLocalSttModel(modelsDir, 'test-model', { verifyChecksums: true })).toEqual({ installed: true, corrupt: false, current: true });
    expect(await leftovers()).toEqual([]);
  });

  it('leaves the earlier release working when an update fails', async () => {
    await writeLegacyInstall({ 'encoder.onnx': Buffer.from('older encoder'), 'tokens.txt': Buffer.from('older tokens') });
    respond = (name, res) => {
      if (name === 'tokens.txt') return void res.writeHead(503).end();
      res.writeHead(200, { 'content-length': FILES[name].length });
      res.end(FILES[name]);
    };
    await expect(ensureLocalSttModel({ modelsDir, modelId: 'test-model', modelsUrl, update: true })).rejects.toThrow('Could not download tokens.txt');
    expect(await readFile(path.join(modelDir(), 'encoder.onnx'), 'utf8')).toBe('older encoder');
    expect(await inspectLocalSttModel(modelsDir, 'test-model', { verifyChecksums: true })).toEqual({ installed: true, corrupt: false, current: false });
    expect(await leftovers()).toEqual([]);
  });

  it('does not download again when asked to update a current install', async () => {
    await ensureLocalSttModel({ modelsDir, modelId: 'test-model', modelsUrl });
    requests.length = 0;
    await ensureLocalSttModel({ modelsDir, modelId: 'test-model', modelsUrl, update: true });
    expect(requests).toEqual([]);
  });
});

describe('recoverLocalSttModels', () => {
  it('puts back an earlier release an interrupted update moved aside, and clears staging', async () => {
    await writeLegacyInstall({ 'encoder.onnx': Buffer.from('older encoder'), 'tokens.txt': Buffer.from('older tokens') });
    const replaced = path.join(modelsDir, `.replaced-test-model-${randomUUID()}`);
    await rm(replaced, { recursive: true, force: true });
    await import('node:fs/promises').then(({ rename }) => rename(modelDir(), replaced));
    await mkdir(path.join(modelsDir, `.staging-test-model-${randomUUID()}`, SPEC.directory), { recursive: true });
    await mkdir(path.join(modelsDir, '.downloads'), { recursive: true });

    expect(await recoverLocalSttModels(modelsDir)).toEqual({ restored: ['test-model'], removed: 2 });
    expect(await readFile(path.join(modelDir(), 'encoder.onnx'), 'utf8')).toBe('older encoder');
    expect(await readdir(modelsDir)).toEqual([SPEC.directory]);
  });

  it('removes a moved-aside release when the model folder is back in place', async () => {
    await writeLegacyInstall(FILES);
    await mkdir(path.join(modelsDir, `.replaced-test-model-${randomUUID()}`), { recursive: true });
    expect(await recoverLocalSttModels(modelsDir)).toEqual({ restored: [], removed: 1 });
    expect(await readdir(modelsDir)).toEqual([SPEC.directory]);
  });

  it('does nothing when the models folder does not exist yet', async () => {
    expect(await recoverLocalSttModels(path.join(modelsDir, 'missing'))).toEqual({ restored: [], removed: 0 });
  });
});

describe('inspectLocalSttModel', () => {
  it('reports an install from an earlier release as installed but not current', async () => {
    await writeLegacyInstall({ 'encoder.onnx': Buffer.from('older encoder'), 'tokens.txt': Buffer.from('older tokens') });
    expect(await inspectLocalSttModel(modelsDir, 'test-model', { verifyChecksums: true })).toEqual({ installed: true, corrupt: false, current: false });
  });

  it('reports an archive-era install whose files match the pins as current', async () => {
    await writeLegacyInstall(FILES);
    expect(await inspectLocalSttModel(modelsDir, 'test-model', { verifyChecksums: true })).toEqual({ installed: true, corrupt: false, current: true });
  });

  it('reports a resized older install as corrupt, and a same-size change once checksums are verified', async () => {
    await writeLegacyInstall({ 'encoder.onnx': Buffer.from('older encoder'), 'tokens.txt': Buffer.from('older tokens') });
    await writeFile(path.join(modelDir(), 'encoder.onnx'), 'tampered weights');
    expect(await inspectLocalSttModel(modelsDir, 'test-model')).toMatchObject({ installed: false, corrupt: true });
    await writeFile(path.join(modelDir(), 'encoder.onnx'), 'OLDER ENCODER');
    expect(await inspectLocalSttModel(modelsDir, 'test-model')).toMatchObject({ installed: true });
    expect(await inspectLocalSttModel(modelsDir, 'test-model', { verifyChecksums: true })).toMatchObject({ installed: false, corrupt: true });
  });

  it('reports a missing model as not installed and not corrupt', async () => {
    expect(await inspectLocalSttModel(modelsDir, 'test-model')).toEqual({ installed: false, corrupt: false, current: false });
  });
});
