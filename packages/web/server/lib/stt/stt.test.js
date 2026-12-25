import express from 'express';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { WebSocket } from 'ws';

import { afterTest, request } from '../http.test-kit.js';
import { createRequestSecurityRuntime } from '../security/request-security.js';

// The real models are hundreds of megabytes, so a tiny one stands in for the
// catalog. Its files, the model host and the transcription service are local.
const sha256 = (content) => createHash('sha256').update(content).digest('hex');
const CURRENT = { 'encoder.onnx': 'current encoder '.repeat(500), 'tokens.txt': 'current tokens' };
const OLDER = { 'encoder.onnx': 'older encoder', 'tokens.txt': 'older tokens' };
const FOLDER = 'test-model-folder';
vi.mock('./local/model-catalog.js', async (importOriginal) => ({
  ...await importOriginal(),
  LOCAL_STT_MODEL_IDS: ['test-model'],
  DEFAULT_LOCAL_STT_MODEL: 'test-model',
  isLocalSttModelId: (value) => value === 'test-model',
  getLocalSttModelDir: (modelsDir) => join(modelsDir, FOLDER),
  getLocalSttModelSpec: () => ({
    id: 'test-model',
    type: 'whisper',
    vendor: 'acme',
    name: 'Test model',
    repo: 'acme/test-model',
    revision: 'abc123',
    directory: FOLDER,
    files: { encoder: 'encoder.onnx', tokens: 'tokens.txt' },
    requiredFiles: Object.entries(CURRENT).map(([path, content]) => ({ path, sizeBytes: content.length, sha256: sha256(content) })),
    sizeBytes: Object.values(CURRENT).join('').length,
  }),
}));
const { ensureLocalSttModel } = await import('./local/model-downloader.js');
const { createSttRuntime } = await import('./runtime.js');
const { createSttService } = await import('./service.js');

const listen = async (server) => {
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  afterTest(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return `http://127.0.0.1:${server.address().port}`;
};

let root;
let modelsDir;
let configFile;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'pichamber-stt-'));
  modelsDir = join(root, 'speech-models');
  configFile = join(root, 'stt', 'config.json');
  afterTest(() => rm(root, { recursive: true, force: true }));
});

const sendFile = (res, _name, content) => res.writeHead(200, { 'content-length': content.length }).end(content);
const sendUnsized = (res, content) => res.writeHead(200, { 'transfer-encoding': 'chunked' }).end(content);
/** A made-up Hugging Face. `respond` answers for one known file. */
const startModelHost = async (respond = sendFile) => {
  const host = { requests: [], respond };
  host.url = await listen(createServer((req, res) => {
    host.requests.push(req.url);
    const name = req.url.replace('/acme/test-model/resolve/abc123/', '');
    if (CURRENT[name]) host.respond(res, name, CURRENT[name]);
    else res.writeHead(404).end();
  }));
  return host;
};

/** The real STT routes and WebSocket on a local server. */
const startStt = async ({ modelsUrl, auth, liveRevocation } = {}) => {
  const app = express();
  const server = createServer(app);
  const security = createRequestSecurityRuntime();
  const runtime = createSttRuntime({
    app, server, express, modelsDir, modelsUrl, configFile, liveRevocation,
    uiAuthController: auth ?? null,
    security,
  });
  const base = await listen(server);
  afterTest(() => runtime.shutdown());
  const call = async (method, path, body) => {
    const answer = await request(`${base}/api/stt${path}`, { method, body });
    return { status: answer.status, body: answer.body };
  };
  const model = async () => (await call('GET', '/status')).body.models[0];
  return {
    base,
    call,
    model,
    shutdown: runtime.shutdown,
    /** Waits until no download runs. */
    settled: () => vi.waitFor(async () => {
      const status = await model();
      expect(status.downloading).toBe(false);
      return status;
    }, { timeout: 5_000 }),
  };
};

const connect = (base, headers = {}) => {
  const socket = new WebSocket(`${base.replace('http', 'ws')}/api/stt/ws?token=x`, { headers });
  const messages = [];
  socket.on('message', (data) => messages.push(JSON.parse(data)));
  socket.on('error', () => {});
  afterTest(() => socket.terminate());
  return {
    socket,
    messages,
    send: (message) => socket.send(typeof message === 'string' ? message : JSON.stringify(message)),
    audio: (sequence, pcm16) => {
      const header = Buffer.alloc(4);
      header.writeUInt32LE(sequence);
      socket.send(Buffer.concat([header, pcm16]));
    },
    next: (type) => vi.waitFor(() => {
      const found = messages.find((message) => message.type === type);
      expect(found, `"${type}" among ${JSON.stringify(messages)}`).toBeTruthy();
      messages.splice(0, messages.indexOf(found) + 1);
      return found;
    }, { timeout: 10_000 }),
  };
};

describe('dictation', () => {
  const RECORDING = 'recording-123456789';
  const start = { type: 'start', recordingId: RECORDING };
  const second = (sample) => {
    const pcm16 = Buffer.alloc(32_000 - 8);
    for (let offset = 0; offset < pcm16.length; offset += 2) pcm16.writeInt16LE(sample, offset);
    return pcm16;
  };
  const LOUD = second(5_000);
  const QUIET = second(0);

  /** A transcription service that answers with the number of the request, and what it was sent. */
  const startDictation = async ({ status = 200, texts, ...options } = {}) => {
    const received = [];
    const service = await listen(createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      received.push({ url: req.url, authorization: req.headers.authorization, body, wavAt: body.indexOf('RIFF') });
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(status === 200 ? { text: texts?.[received.length - 1] ?? ` text ${received.length} ` } : { error: { message: 'no such model' } }));
    }));
    const stt = await startStt(options);
    const remoteProvider = { id: 'remote', baseUrl: service, model: 'whisper-test', apiKey: 'made-up-key' };
    await stt.call('PUT', '/config', { enabled: true, language: 'en', providerConfigId: 'remote', remoteProvider });
    const open = async (message = start) => {
      const client = connect(stt.base);
      await client.next('hello');
      if (message) {
        client.send(message);
        await client.next('started');
      }
      return client;
    };
    /** Seconds of audio in each request. */
    const lengths = () => received.map(({ body, wavAt }) => body.readUInt32LE(wavAt + 40) / LOUD.length);
    return { ...stt, received, open, lengths };
  };

  test('a recording is sent to the chosen service as one WAV and answered with one final text', async () => {
    const { open, received, lengths } = await startDictation();
    const client = await open();
    client.audio(0, LOUD);
    expect(await client.next('ack')).toMatchObject({ recordingId: RECORDING, ackSequence: 0 });
    client.send({ type: 'finish', recordingId: RECORDING, finalSequence: 0 });
    await vi.waitFor(() => expect(client.messages.at(-1)?.type).toBe('final'));
    expect(client.messages).toMatchObject([{ type: 'transcribing' }, { type: 'final', text: 'text 1' }]);
    expect(lengths()).toEqual([1]);
    expect(received[0]).toMatchObject({ url: '/v1/audio/transcriptions', authorization: 'Bearer made-up-key' });
    const form = received[0].body.toString('latin1');
    for (const value of ['whisper-test', 'name="language"\r\n\r\nen', 'recording.wav', 'WAVEfmt ']) expect(form).toContain(value);
  });

  test('a long recording is cut at a pause after a minute, or at 90 seconds, and joined in order', async () => {
    const { open, lengths } = await startDictation();
    const client = await open();
    for (let index = 0; index < 153; index += 1) client.audio(index, index === 60 ? QUIET : LOUD);
    client.send({ type: 'finish', recordingId: RECORDING, finalSequence: 152 });
    expect(await client.next('final')).toMatchObject({ text: 'text 1 text 2 text 3' });
    // A frame is a little under a second, so each cut comes one frame later.
    expect(lengths()).toEqual([61, 91, 1]);
  });

  test('a dropped connection picks the recording up again without sending audio twice', async () => {
    const { open, lengths } = await startDictation();
    const first = await open();
    first.audio(0, LOUD);
    await first.next('ack');
    first.socket.close();
    const again = connect(first.socket.url.replace(/^ws(.*)\/api.*$/, 'http$1'));
    await again.next('hello');
    again.send(start);
    expect(await again.next('started')).toMatchObject({ ackSequence: 0 });
    again.audio(0, LOUD);
    // Audio that arrives early waits for the piece before it, and so does finishing.
    again.audio(2, LOUD);
    again.send({ type: 'finish', recordingId: RECORDING, finalSequence: 2 });
    again.audio(1, LOUD);
    await vi.waitFor(() => expect(again.messages.map(({ ackSequence }) => ackSequence)).toEqual([0, 0, 0, 2]));
    again.send({ type: 'finish', recordingId: RECORDING, finalSequence: 2 });
    expect(await again.next('final')).toMatchObject({ text: 'text 1' });
    expect(lengths()).toEqual([3]);
    // A client that missed the answer gets it again.
    const late = connect(first.socket.url.replace(/^ws(.*)\/api.*$/, 'http$1'));
    await late.next('hello');
    late.send(start);
    expect(await late.next('final')).toMatchObject({ text: 'text 1' });
  });

  test.each([
    ['silence', QUIET, {}, { code: 'EMPTY_AUDIO' }, 0],
    ['speech with no words', LOUD, { texts: ['  '] }, { code: 'EMPTY_AUDIO' }, 1],
    ['a service that refuses', LOUD, { status: 400 }, { code: 'TRANSCRIPTION_FAILED', message: expect.stringContaining('no such model') }, 1],
  ])('%s ends in an error, not an empty text', async (_case, pcm16, options, error, requests) => {
    const { open, received } = await startDictation(options);
    const client = await open();
    client.audio(0, pcm16);
    client.send({ type: 'finish', recordingId: RECORDING, finalSequence: 0 });
    expect(await client.next('error')).toMatchObject(error);
    expect(received).toHaveLength(requests);
  });

  test('a service that fails during a long recording ends in an error, and the server runs on', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    afterTest(() => process.off('unhandledRejection', unhandled));
    const { open, received } = await startDictation({ status: 400 });
    const client = await open();
    for (let index = 0; index < 62; index += 1) client.audio(index, index === 60 ? QUIET : LOUD);
    await vi.waitFor(() => expect(received).toHaveLength(1));
    // Long enough for the refusal to come back while the recording still runs.
    await new Promise((resolve) => { setTimeout(resolve, 200); });
    client.send({ type: 'finish', recordingId: RECORDING, finalSequence: 61 });
    expect(await client.next('error')).toMatchObject({ code: 'TRANSCRIPTION_FAILED' });
    expect(unhandled).not.toHaveBeenCalled();
  });

  test('a recording stops at five minutes, and a cancelled one is never transcribed', async () => {
    const { open, received } = await startDictation();
    const client = await open();
    for (let index = 0; index < 301; index += 1) client.audio(index, QUIET);
    expect(await client.next('error')).toMatchObject({ code: 'RECORDING_LIMIT' });
    client.send(start);
    expect(await client.next('started')).toMatchObject({ ackSequence: -1 });
    client.audio(0, LOUD);
    client.send({ type: 'cancel', recordingId: RECORDING });
    client.send({ type: 'finish', recordingId: RECORDING, finalSequence: 0 });
    expect(await client.next('error')).toMatchObject({ message: 'Invalid STT recording id' });
    expect(received).toEqual([]);
  });

  test('a ninth recording at once is refused', async () => {
    const { open } = await startDictation();
    for (let index = 0; index < 8; index += 1) await open({ type: 'start', recordingId: `recording-12345678-${index}` });
    const ninth = await open(null);
    ninth.send(start);
    expect(await ninth.next('error')).toMatchObject({ code: 'STT_BUSY' });
  });

  const audioFrame = (bytes) => Buffer.concat([Buffer.alloc(4), Buffer.alloc(bytes)]);
  test.each([
    ['audio before a recording', null, audioFrame(2), 'Start the STT recording before sending audio'],
    ['half a sample', start, audioFrame(1), 'Invalid PCM16 audio frame'],
    ['no audio', start, audioFrame(0), 'Invalid PCM16 audio frame'],
    ['an oversized control message', start, JSON.stringify({ type: 'ping', padding: 'x'.repeat(17_000) }), 'STT control frame is too large'],
    ['a message without a type', start, '{}', 'Invalid STT control frame'],
    ['an unknown message', start, JSON.stringify({ type: 'sing', recordingId: RECORDING }), 'Unknown STT control frame'],
    ['another recording\'s end', start, JSON.stringify({ type: 'finish', recordingId: 'recording-other-one' }), 'Invalid STT recording id'],
    ['a second recording', start, JSON.stringify({ type: 'start', recordingId: 'recording-other-one' }), 'Only one recording is allowed per connection'],
    ['an invalid recording id', null, JSON.stringify({ type: 'start', recordingId: '../x' }), 'Invalid recording id'],
  ])('%s is refused and the connection stays open', async (_case, first, message, error) => {
    const { open } = await startDictation();
    const client = await open(first);
    client.socket.send(message);
    expect(await client.next('error')).toMatchObject({ message: error });
    client.send({ type: 'ping' });
    await client.next('pong');
  });

  test.each([
    [{ enabled: false }, undefined, 'STT_DISABLED'],
    [{}, 'missing', 'STT_NOT_CONFIGURED'],
  ])('dictation cannot start with settings %j and service %s', async (settings, providerConfigId, code) => {
    const { call, open } = await startDictation();
    await call('PUT', '/config', settings);
    const client = await open(null);
    client.send({ ...start, providerConfigId });
    expect(await client.next('error')).toMatchObject({ code });
  });
});

describe('the WebSocket connection', () => {
  const signedIn = { enabled: true, ensureSessionToken: async () => 'client:phone' };
  const outcome = ({ socket }) => new Promise((resolve) => {
    socket.once('open', () => resolve('open'));
    socket.once('unexpected-response', (_req, res) => resolve(res.statusCode));
    socket.once('close', () => resolve('closed'));
  });

  test.each([
    ['another site while sign-in is off', {}, 'https://evil.example.com', 403],
    ['its own page while sign-in is off', {}, 'own', 'open'],
    ['nobody signed in', { auth: { enabled: true, ensureSessionToken: async () => null } }, 'own', 401],
    ['another site with a session', { auth: signedIn }, 'https://evil.example.com', 403],
    ['its own page with a session', { auth: signedIn }, 'own', 'open'],
    ['a session revoked meanwhile', { auth: signedIn, liveRevocation: { getGeneration: () => 1, trackLiveConnection: ({ close }) => { close(); return { active: false, end: () => {} }; } } }, 'own', 'closed'],
  ])('%s', async (_case, options, origin, expected) => {
    const { base } = await startStt(options);
    expect(await outcome(connect(base, { origin: origin === 'own' ? base : origin }))).toBe(expected);
  });

  test('signing a device out closes its connection', async () => {
    const tracked = [];
    const liveRevocation = {
      getGeneration: () => 7,
      trackLiveConnection: (entry) => { tracked.push(entry); return { active: true, end: () => tracked.push('ended') }; },
    };
    const { base } = await startStt({ auth: signedIn, liveRevocation });
    const client = connect(base, { origin: base });
    await client.next('hello');
    expect(tracked).toEqual([{ principal: 'client:phone', generation: 7, close: expect.any(Function) }]);
    tracked[0].close();
    await vi.waitFor(() => expect(client.socket.readyState).toBe(WebSocket.CLOSED));
    expect(tracked[1]).toBe('ended');
  });
});

describe('settings', () => {
  const remote = { id: 'remote', baseUrl: 'https://speech.example/v1', model: 'one', apiKey: 'made-up-key' };

  test('a service\'s key is kept in a private file and never answered', async () => {
    const { call } = await startStt();
    const saved = async () => JSON.parse(await readFile(configFile, 'utf8')).providers;
    const answer = await call('PUT', '/config', { enabled: true, providerConfigId: 'remote', remoteProvider: remote });
    expect(answer).toMatchObject({ status: 200, body: { config: { enabled: true, providers: [{ id: 'remote', apiKeyConfigured: true }] } } });
    expect(JSON.stringify([answer, await call('GET', '/status')])).not.toContain('made-up-key');
    expect((await stat(configFile)).mode & 0o777).toBe(0o600);

    // Another change keeps the key; clearing it or removing the service drops it.
    const { apiKey: _key, ...withoutKey } = remote;
    await call('PUT', '/config', { remoteProvider: { ...withoutKey, model: 'two' } });
    expect(await saved()).toMatchObject([{ model: 'two', apiKey: 'made-up-key' }]);
    await call('PUT', '/config', { remoteProvider: { ...withoutKey, clearApiKey: true } });
    expect(await saved()).toMatchObject([{ apiKey: '' }]);
    expect((await call('PUT', '/config', { deleteProviderId: 'remote' })).body.config).toMatchObject({ providers: [], providerConfigId: 'local' });
  });

  test.each([
    [{ id: 'local' }, 'Invalid STT provider configuration id'],
    [{ id: '../x' }, 'Invalid STT provider configuration id'],
    [{ baseUrl: 'file:///etc/passwd' }, 'STT provider URL must use HTTP or HTTPS'],
    [{ model: ' ' }, 'STT provider model is required'],
  ])('a service with %j is refused', async (change, error) => {
    const { call } = await startStt();
    expect(await call('PUT', '/config', { remoteProvider: { ...remote, ...change } })).toEqual({ status: 400, body: { error } });
  });

  test('a broken settings file is an error, not empty settings', async () => {
    await mkdir(join(root, 'stt'));
    await writeFile(configFile, '{');
    const { call } = await startStt();
    expect(await call('GET', '/status')).toEqual({ status: 500, body: { error: 'STT configuration is invalid' } });
  });
});

describe('local models', () => {
  const folder = () => join(modelsDir, FOLDER);
  const readModel = async () => Object.fromEntries(await Promise.all(Object.keys(CURRENT).map(async (name) => [name, await readFile(join(folder(), name), 'utf8')])));
  /** An install as PiChamber's archive downloads left it. */
  const install = async (files) => {
    await mkdir(folder(), { recursive: true });
    for (const [name, content] of Object.entries(files)) await writeFile(join(folder(), name), content);
    await writeFile(join(folder(), '.pichamber-stt-model.json'), JSON.stringify({
      version: 1,
      modelId: 'test-model',
      files: Object.entries(files).map(([path, content]) => ({ path, size: content.length, sha256: sha256(content) })),
    }));
  };
  const download = (stt) => stt.call('POST', '/models/test-model/download');
  const update = (stt) => stt.call('POST', '/models/test-model/update');

  test('a model is downloaded from its pinned revision and deleted again', async () => {
    const host = await startModelHost();
    const stt = await startStt({ modelsUrl: `${host.url}/` });
    expect(await stt.model()).toMatchObject({ vendor: 'acme', name: 'Test model', installed: false, corrupt: false });
    expect(await download(stt)).toEqual({ status: 202, body: { ok: true, installed: false } });
    expect(await stt.settled()).toMatchObject({ installed: true, outdated: false, corrupt: false, downloadError: null });
    expect(host.requests).toEqual(['encoder.onnx', 'tokens.txt'].map((name) => `/acme/test-model/resolve/abc123/${name}`));
    expect(await readModel()).toEqual(CURRENT);

    // Nothing to do for a current install.
    expect((await download(stt)).body).toEqual({ ok: true, installed: true });
    expect((await update(stt)).body).toEqual({ ok: true, updating: false });
    expect(host.requests).toHaveLength(2);
    expect(await stt.call('DELETE', '/models/test-model')).toEqual({ status: 200, body: { ok: true } });
    expect(await stt.model()).toMatchObject({ installed: false, corrupt: false });
    expect(await readdir(modelsDir)).toEqual([]);
  });

  test('an older release stays in use until its update is complete', async () => {
    await install(OLDER);
    let sendTokens;
    const host = await startModelHost((res, name, content) => {
      if (name === 'tokens.txt') sendTokens = () => sendFile(res, name, content);
      else sendFile(res, name, content);
    });
    const stt = await startStt({ modelsUrl: host.url });
    expect(await stt.model()).toMatchObject({ installed: true, outdated: true, updating: false });
    // Downloading does not replace it; updating does.
    expect((await download(stt)).body).toEqual({ ok: true, installed: true });
    expect(await update(stt)).toEqual({ status: 202, body: { ok: true, updating: true } });
    await vi.waitFor(() => expect(sendTokens).toBeTruthy());
    expect(await stt.model()).toMatchObject({ installed: true, outdated: true, downloading: true, updating: true, downloadProgress: 100 });
    expect(await readModel()).toEqual(OLDER);
    expect(await stt.call('DELETE', '/models/test-model')).toEqual({ status: 400, body: { error: 'The model is downloading' } });
    sendTokens();
    expect(await stt.settled()).toMatchObject({ installed: true, outdated: false, updating: false });
    expect(await readModel()).toEqual(CURRENT);
    expect(await readdir(modelsDir)).toEqual([FOLDER]);
  });

  test.each([
    ['of the wrong length', (res, name, content) => sendFile(res, name, `${content}extra`), /^encoder\.onnx on 127\.0\.0\.1:\d+ does not match the pinned model file$/],
    ['that grows too long', (res, _name, content) => sendUnsized(res, `${content}extra`), /^encoder\.onnx on 127\.0\.0\.1:\d+ is larger than the pinned model file$/],
    ['with other bytes', (res, name, content) => sendFile(res, name, 'a'.repeat(content.length)), /^encoder\.onnx failed checksum verification$/],
    ['cut short', (res, _name, content) => sendUnsized(res, content.slice(1)), /^The download of encoder\.onnx from 127\.0\.0\.1:\d+ was incomplete$/],
    ['the host refuses', (res) => res.writeHead(503).end(), /^Could not download encoder\.onnx: 127\.0\.0\.1:\d+ answered HTTP 503$/],
    ['the host drops', (res) => res.socket.destroy(), /^Could not reach 127\.0\.0\.1:\d+ \([A-Z_]+\)$/],
  ])('an update with a file %s is reported, installs nothing, and keeps the older release', async (_case, respond, error) => {
    await install(OLDER);
    const host = await startModelHost(respond);
    const stt = await startStt({ modelsUrl: host.url });
    await update(stt);
    expect(await stt.settled()).toMatchObject({ installed: true, outdated: true, downloadError: expect.stringMatching(error) });
    expect(await readModel()).toEqual(OLDER);
    expect(await readdir(modelsDir)).toEqual([FOLDER]);

    // The error goes away with the next attempt.
    host.respond = sendFile;
    await update(stt);
    expect(await stt.settled()).toMatchObject({ outdated: false, downloadError: null });
  });

  test('a mirror may compress the files', async () => {
    const { url } = await startModelHost((res, _name, content) => {
      const body = gzipSync(content);
      res.writeHead(200, { 'content-encoding': 'gzip', 'content-length': body.length }).end(body);
    });
    const stt = await startStt({ modelsUrl: url });
    await download(stt);
    expect(await stt.settled()).toMatchObject({ installed: true, outdated: false });
  });

  test('a host that goes quiet fails the download', async () => {
    const { url } = await startModelHost((res) => res.writeHead(200).write('some'));
    await expect(ensureLocalSttModel({ modelsDir, modelId: 'test-model', modelsUrl: url, stallTimeoutMs: 100 }))
      .rejects.toThrow(/^Downloading encoder\.onnx stopped: 127\.0\.0\.1:\d+ sent nothing for/);
    expect(await readdir(modelsDir)).toEqual([]);
  });

  test('stopping the server stops a download and leaves nothing behind', async () => {
    const host = await startModelHost((res) => res.writeHead(200).write('some'));
    const stt = await startStt({ modelsUrl: host.url });
    await download(stt);
    await vi.waitFor(() => expect(host.requests).toHaveLength(1));
    await stt.shutdown();
    expect(await stt.settled()).toMatchObject({ installed: false, downloadError: 'The download was cancelled' });
    expect(await readdir(modelsDir)).toEqual([]);
  });

  test.each([
    ['credentials', (url) => url.replace('//', '//someone:hunter2@'), 'PICHAMBER_SPEECH_MODELS_URL must not contain a user name or password.'],
    ['a query', (url) => `${url}?token=hunter2`, 'PICHAMBER_SPEECH_MODELS_URL must not contain a query or fragment.'],
    ['another protocol', (url) => url.replace('http:', 'ftp:'), 'PICHAMBER_SPEECH_MODELS_URL must start with http:// or https://.'],
  ])('a mirror address with %s is refused without repeating it', async (_case, change, downloadError) => {
    const host = await startModelHost();
    const stt = await startStt({ modelsUrl: change(host.url) });
    await download(stt);
    expect(await stt.settled()).toMatchObject({ installed: false, downloadError });
    expect(host.requests).toEqual([]);
  });

  test('a disk error is reported by its code, without the server\'s path', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    afterTest(() => vi.restoreAllMocks());
    await writeFile(modelsDir, 'a file where the folder should be');
    const stt = await startStt({ modelsUrl: (await startModelHost()).url });
    await download(stt);
    expect((await stt.settled()).downloadError).toMatch(/^Could not install the model files \(E[A-Z]+\)$/);
  });

  test.each([['POST', '/models/missing/download'], ['POST', '/models/missing/update'], ['DELETE', '/models/missing']])('%s %s is refused', async (method, path) => {
    const { call } = await startStt();
    expect(await call(method, path)).toEqual({ status: 400, body: { error: 'Unknown STT model' } });
  });

  test('a model that is not installed cannot be updated', async () => {
    expect(await update(await startStt())).toEqual({ status: 400, body: { error: 'The model is not installed' } });
  });

  test.each([
    ['the earlier release comes back when an update was interrupted', { missing: true }, OLDER],
    ['the new release stays when only the tidying was interrupted', { missing: false }, CURRENT],
  ])('at startup %s', async (_case, { missing }, expected) => {
    const aside = join(modelsDir, '.replaced-test-model-00000000-0000-4000-8000-000000000000');
    await install(OLDER);
    await rename(folder(), aside);
    if (!missing) await install(CURRENT);
    for (const leftover of ['.staging-test-model-x', '.downloads']) await mkdir(join(modelsDir, leftover));
    const stt = await startStt();
    expect(await stt.model()).toMatchObject({ installed: true, outdated: missing });
    expect(await readModel()).toEqual(expected);
    expect(await readdir(modelsDir)).toEqual([FOLDER]);
  });

  test('dictation with a missing or changed model downloads it again', async () => {
    const host = await startModelHost();
    const stt = await startStt({ modelsUrl: host.url });
    await stt.call('PUT', '/config', { enabled: true });
    const client = connect(stt.base);
    const dictate = () => client.send({ type: 'start', recordingId: 'recording-123456789' });
    await client.next('hello');
    dictate();
    expect(await client.next('error')).toMatchObject({ code: 'MODEL_DOWNLOADING' });
    expect(await stt.settled()).toMatchObject({ installed: true });
    await stt.shutdown();

    // A changed size shows in the status; the same size only in the first checksum check.
    await writeFile(join(folder(), 'tokens.txt'), 'short');
    const restarted = await startStt({ modelsUrl: host.url });
    expect(await restarted.model()).toMatchObject({ installed: false, corrupt: true });
    await writeFile(join(folder(), 'tokens.txt'), CURRENT['tokens.txt'].toUpperCase());
    expect(await restarted.model()).toMatchObject({ installed: true, corrupt: false });
    const again = connect(restarted.base);
    await again.next('hello');
    again.send({ type: 'start', recordingId: 'recording-123456789' });
    expect(await again.next('error')).toMatchObject({ code: 'MODEL_CORRUPT' });
    expect(await restarted.settled()).toMatchObject({ installed: true });
    expect(await readModel()).toEqual(CURRENT);
    again.send({ type: 'start', recordingId: 'recording-123456789' });
    await again.next('started');
  });

  test('dictation that starts while an update moves files waits for it', async () => {
    // Otherwise its check could read the new files against the old manifest and delete the install.
    await install(OLDER);
    const { url } = await startModelHost();
    const order = [];
    let transcriber;
    const service = createSttService({
      modelsDir,
      configFile,
      modelsUrl: url,
      workerClient: {
        changeModelFiles: async (_modelId, change) => {
          transcriber = service.createTranscriber('local').then(() => order.push('checked'));
          await stat(modelsDir);
          await change();
          order.push('moved');
        },
        shutdown() {},
      },
    });
    afterTest(() => service.shutdown());
    await service.updateConfig({ enabled: true });
    await service.updateModel('test-model');
    await vi.waitFor(() => expect(order).toHaveLength(2));
    await transcriber;
    expect(order).toEqual(['moved', 'checked']);
    expect(await readModel()).toEqual(CURRENT);
  });
});
