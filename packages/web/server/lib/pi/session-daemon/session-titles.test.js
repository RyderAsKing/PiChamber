import { afterEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';

import { createSessionDaemon as createSessionDaemonImpl } from './session-daemon.js';

const credential = 'a-private-daemon-credential';
const SMALL_MODEL = { providerId: 'anthropic', modelId: 'claude-haiku-4-5' };

function createSessionDaemon(options) {
  return createSessionDaemonImpl({ ...options, agentDir: options.agentDir ?? options.cwd });
}

class FakeSession {
  constructor(sessionId = 'pi-session-1') {
    this.sessionId = sessionId;
    this.isStreaming = false;
    this.listeners = new Set();
    this.names = [];
    this.messages = [];
    this.extensionEvents = [];
    this.sessionManager = {
      getHeader: () => ({ timestamp: '2026-01-01T00:00:00.000Z' }),
      getEntries: () => [],
      getLeafId: () => 'fake-entry',
      getTree: () => [],
      appendSessionInfo: (name) => this.names.push(name),
      getSessionName: () => this.names[this.names.length - 1],
    };
  }

  setSessionName(name) {
    this.sessionManager.appendSessionInfo(name);
    const event = { type: 'session_info_changed', name: this.sessionManager.getSessionName() };
    this.extensionEvents.push(event);
    this.emit(event);
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(event) {
    for (const listener of this.listeners) listener(event);
  }

  async prompt(text, options) {
    this.messages.push({ role: 'user', content: text });
    options?.preflightResult?.('started');
  }

  async sendUserMessage(text) { this.messages.push({ role: 'user', content: text }); }
  async abort() { this.isStreaming = false; }
  async dispose() {}
}

class FakeRuntime {
  constructor({ cwd, session }) {
    this.cwd = cwd;
    this.session = session;
    // The daemon hands this over so a swapped session keeps its event
    // subscription; a fake that drops it never publishes for the new session.
    this.rebindSession = undefined;
    this.disposed = false;
  }

  setRebindSession(rebindSession) { this.rebindSession = rebindSession; }

  async newSession(options, sessionId = 'pi-session-new') {
    const session = new FakeSession(sessionId);
    this.session = session;
    // The real runtime installs the session before running `setup`, which is
    // where a create-time title is appended.
    await options?.setup?.(session.sessionManager);
    await this.rebindSession?.(session);
    return { cancelled: false };
  }

  async dispose() { this.disposed = true; }
}

function testDaemonEndpoint(root) {
  if (process.platform === 'win32') {
    return `\\\\.\\pipe\\pichamber-titles-${createHash('sha1').update(root).digest('hex').slice(0, 16)}`;
  }
  return join(root, 'daemon.sock');
}

function connectClient(endpoint) {
  const socket = createConnection({ path: endpoint });
  const decoder = new StringDecoder('utf8');
  let buffer = '';
  const messages = [];
  const waiters = [];

  const publish = (message) => {
    messages.push(message);
    for (let index = waiters.length - 1; index >= 0; index -= 1) {
      const waiter = waiters[index];
      if (waiter.predicate(message)) {
        waiters.splice(index, 1);
        waiter.resolve(message);
      }
    }
  };

  socket.on('data', (chunk) => {
    buffer += decoder.write(chunk);
    while (true) {
      const newline = buffer.indexOf('\n');
      if (newline === -1) break;
      const line = buffer.slice(0, newline).replace(/\r$/, '');
      buffer = buffer.slice(newline + 1);
      if (line) publish(JSON.parse(line));
    }
  });
  socket.on('close', () => {
    for (const waiter of waiters.splice(0)) waiter.reject(new Error('Daemon connection closed'));
  });

  const next = (predicate) => {
    const existing = messages.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = waiters.findIndex((waiter) => waiter.resolve === resolve);
        if (index !== -1) waiters.splice(index, 1);
        reject(new Error('Timed out waiting for daemon message'));
      }, 5_000);
      waiters.push({
        predicate,
        reject,
        resolve: (message) => {
          clearTimeout(timer);
          resolve(message);
        },
      });
    });
  };

  return {
    async authenticate() {
      await new Promise((resolve, reject) => {
        socket.once('connect', resolve);
        socket.once('error', reject);
      });
      socket.write(`${JSON.stringify({ kind: 'authenticate', credential })}\n`);
      await next((message) => message.kind === 'authenticated');
    },
    // A protocol error is answered with an `error` frame and then a closed
    // connection, because the daemon serialises requests per connection.
    request(command, payload = {}) {
      const requestId = `request-${Math.random()}`;
      socket.write(`${JSON.stringify({ protocolVersion: 1, kind: 'request', requestId, command, payload })}\n`);
      return next((message) => (
        (message.kind === 'response' && message.requestId === requestId) || message.kind === 'error'
      )).then((message) => (message.kind === 'error' ? { error: message.error } : { result: message.result }));
    },
    /** Frames already on the wire count, so this never races a fast publish. */
    next,
    /** Everything received so far, for asserting a frame never arrived. */
    seen: () => messages.slice(),
    async close() {
      if (socket.destroyed) return;
      socket.end();
      await new Promise((resolve) => socket.once('close', resolve));
    },
  };
}

/** Let the fire-and-forget automatic title settle before asserting its absence. */
const tick = async () => new Promise((resolve) => setTimeout(resolve, 60));

describe('session title generation', () => {
  const dirs = [];
  const clients = [];
  let daemon;

  afterEach(async () => {
    await Promise.all(clients.splice(0).map((client) => client.close().catch(() => undefined)));
    await daemon?.stop().catch(() => undefined);
    daemon = undefined;
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  /**
   * Start a daemon over one resident fake runtime. The injected generator keeps
   * the real contract: it refuses without a model and returns `{ text }`.
   */
  const start = async ({
    titles = true,
    model = SMALL_MODEL,
    title,
    generate = async () => 'Fix the login redirect',
  } = {}) => {
    const root = await mkdtemp(join(tmpdir(), 'pichamber-titles-'));
    dirs.push(root);
    const endpoint = testDaemonEndpoint(root);
    const projectDir = join(root, 'project');
    await mkdir(projectDir, { recursive: true });
    const runtime = new FakeRuntime({ cwd: projectDir, session: new FakeSession('pi-session-old') });
    const calls = [];

    daemon = createSessionDaemon({
      endpoint,
      credential,
      cwd: projectDir,
      createRuntime: async () => runtime,
      readTitleSettings: async () => ({ autoGenerateTitles: titles, model }),
      // The daemon resolves the model (picked small model, else the
      // session's) before it calls this, and never calls it without one.
      titleGenerator: async (request) => {
        calls.push(request);
        return generate(request);
      },
    });
    await daemon.start();

    const client = connectClient(endpoint);
    await client.authenticate();
    clients.push(client);
    await client.request('sessions.create', {
      cwd: projectDir,
      ...(title === undefined ? {} : { title }),
    });
    return { client, runtime, calls, projectDir };
  };

  describe('automatic', () => {
    it('writes and persists a generated title for the first prompt', async () => {
      const { client, runtime, calls } = await start();
      const generated = client.next((frame) => (
        frame.event === 'session.updated' && frame.payload?.title === 'Fix the login redirect'
      ));
      await client.request('sessions.prompt', {
        sessionId: 'pi-session-new',
        text: 'Fix the login redirect bug in the auth flow',
      });
      await expect(generated).resolves.toMatchObject({
        payload: { sessionId: 'pi-session-new', title: 'Fix the login redirect' },
      });
      expect(calls).toHaveLength(1);
      // A first title reads the prompt alone, with no current title to differ from.
      expect(calls[0].conversation).toEqual([{ role: 'user', text: 'Fix the login redirect bug in the auth flow' }]);
      expect(calls[0].currentTitle).toBeUndefined();
      // A generated title is ordinary persisted state, written like a rename.
      expect(runtime.session.names).toEqual(['Fix the login redirect']);
      expect(runtime.session.extensionEvents).toEqual([{ type: 'session_info_changed', name: 'Fix the login redirect' }]);
    });

    it('leaves the session on its derived title when the switch is off', async () => {
      const { client, runtime, calls } = await start({ titles: false });
      const derived = client.next((frame) => (
        frame.event === 'session.updated' && frame.payload?.title === 'Fix the login redirect bug'
      ));
      await client.request('sessions.prompt', { sessionId: 'pi-session-new', text: 'Fix the login redirect bug' });
      await expect(derived).resolves.toMatchObject({ payload: { title: 'Fix the login redirect bug' } });
      await tick();
      expect(calls).toEqual([]);
      expect(runtime.session.names).toEqual([]);
    });

    it('never overwrites a name the session already has', async () => {
      const { client, runtime, calls } = await start();
      runtime.session.setSessionName('My title');
      await client.request('sessions.prompt', { sessionId: 'pi-session-new', text: 'Fix the login redirect bug' });
      await tick();
      expect(calls).toEqual([]);
      expect(runtime.session.names).toEqual(['My title']);
    });

    // A new-session draft derives its title from the first prompt before the
    // session exists, so the create already carries a name. That name is a
    // placeholder for this same prompt, not a title the user chose.
    it('titles the first prompt of a session the create already named', async () => {
      const { client, runtime, calls } = await start({ title: 'Fix the login redirect bug' });
      expect(runtime.session.names).toEqual(['Fix the login redirect bug']);

      const generated = client.next((frame) => (
        frame.event === 'session.updated' && frame.payload?.title === 'Fix the login redirect'
      ));
      await client.request('sessions.prompt', {
        sessionId: 'pi-session-new',
        text: 'Fix the login redirect bug in the auth flow',
      });
      await expect(generated).resolves.toMatchObject({ payload: { title: 'Fix the login redirect' } });
      expect(calls).toHaveLength(1);
      expect(runtime.session.names).toEqual(['Fix the login redirect bug', 'Fix the login redirect']);
    });

    it('leaves a placeholder-named session alone when the switch is off', async () => {
      const { client, runtime, calls } = await start({ titles: false, title: 'Fix the login redirect bug' });
      await client.request('sessions.prompt', { sessionId: 'pi-session-new', text: 'Fix the login redirect bug' });
      await tick();
      expect(calls).toEqual([]);
      expect(runtime.session.names).toEqual(['Fix the login redirect bug']);
    });

    it('never overwrites a name the user set over the placeholder', async () => {
      const { client, runtime, calls } = await start({ title: 'Fix the login redirect bug' });
      runtime.session.setSessionName('My title');
      await client.request('sessions.prompt', { sessionId: 'pi-session-new', text: 'Fix the login redirect bug' });
      await tick();
      expect(calls).toEqual([]);
      expect(runtime.session.names).toEqual(['Fix the login redirect bug', 'My title']);
    });

    it('does not title a slash invocation', async () => {
      const { client, runtime, calls } = await start();
      runtime.session.extensionRunner = { getRegisteredCommands: () => [{ invocationName: 'balance' }] };
      await client.request('sessions.prompt', { sessionId: 'pi-session-new', text: '/balance' });
      await tick();
      expect(calls).toEqual([]);
      expect(runtime.session.names).toEqual([]);
    });

    // The throbber: a client shows the title control busy for a generation it
    // did not start, so the daemon must announce the run, not only its result.
    it('announces the run before the title and ends it after', async () => {
      const { client } = await start();
      const started = client.next((frame) => (
        frame.event === 'session.title' && frame.payload?.generating === true
      ));
      await client.request('sessions.prompt', {
        sessionId: 'pi-session-new',
        text: 'Fix the login redirect bug in the auth flow',
      });
      await expect(started).resolves.toMatchObject({ payload: { generating: true } });
      const ended = await client.next((frame) => (
        frame.event === 'session.title' && frame.payload?.generating === false
      ));
      // The end follows the title, so the throbber never outlives the write.
      const updated = await client.next((frame) => (
        frame.event === 'session.updated' && frame.payload?.title === 'Fix the login redirect'
      ));
      expect(updated.payload.title).toBe('Fix the login redirect');
      expect(ended.payload.generating).toBe(false);
    });

    it('ends the announcement when generation fails', async () => {
      const { client } = await start({
        generate: async () => {
          const error = new Error('Small-model generation timed out');
          error.code = 'SMALL_MODEL_TIMEOUT';
          throw error;
        },
      });
      await client.request('sessions.prompt', {
        sessionId: 'pi-session-new',
        text: 'Fix the login redirect bug',
      });
      await client.next((frame) => (
        frame.event === 'session.title' && frame.payload?.generating === true
      ));
      // A failure must not leave the throbber running.
      await expect(client.next((frame) => (
        frame.event === 'session.title' && frame.payload?.generating === false
      ))).resolves.toMatchObject({ payload: { generating: false } });
    });

    it('announces nothing when the switch is off', async () => {
      const { client } = await start({ titles: false });
      await client.request('sessions.prompt', {
        sessionId: 'pi-session-new',
        text: 'Fix the login redirect bug',
      });
      await tick();
      expect(client.seen().filter((frame) => frame.event === 'session.title')).toEqual([]);
    });

    it('keeps the turn and the derived title when generation fails', async () => {
      const { client, runtime, calls } = await start({
        generate: async () => {
          const error = new Error('Small-model generation timed out');
          error.code = 'SMALL_MODEL_TIMEOUT';
          throw error;
        },
      });
      const derived = client.next((frame) => (
        frame.event === 'session.updated' && frame.payload?.title === 'Fix the login redirect bug'
      ));
      const prompt = await client.request('sessions.prompt', {
        sessionId: 'pi-session-new',
        text: 'Fix the login redirect bug',
      });
      // The failure is the daemon's to log, never the user's prompt's to pay for.
      expect(prompt.error).toBeUndefined();
      expect(prompt.result).toBeDefined();
      await expect(derived).resolves.toMatchObject({ payload: { title: 'Fix the login redirect bug' } });
      await tick();
      expect(calls).toHaveLength(1);
      // A failed generation leaves whatever title the session showed.
      expect(runtime.session.names).toEqual([]);
    });

    // One try per session: the next prompt neither pays for another run nor
    // titles the session from a later message.
    it('does not retry a failed automatic title on the next prompt', async () => {
      const { client, runtime, calls } = await start({
        generate: async () => {
          const error = new Error('The small model returned no usable title');
          error.code = 'SMALL_MODEL_FAILED';
          throw error;
        },
      });
      await client.request('sessions.prompt', { sessionId: 'pi-session-new', text: 'Fix the login redirect bug' });
      await tick();
      runtime.session.isStreaming = false;
      await client.request('sessions.prompt', { sessionId: 'pi-session-new', text: 'And the logout one' });
      await tick();
      expect(calls).toHaveLength(1);
      expect(runtime.session.names).toEqual([]);
    });

    it('does not let one failing session block another', async () => {
      const { client, runtime } = await start({
        generate: async (request) => {
          if (request.conversation[0].text.includes('Failing')) {
            const error = new Error('The small model returned no usable title');
            error.code = 'SMALL_MODEL_FAILED';
            throw error;
          }
          return 'A working title';
        },
      });
      await client.request('sessions.prompt', { sessionId: 'pi-session-new', text: 'Failing session prompt' });
      await tick();
      await runtime.newSession(undefined, 'pi-session-other');
      const second = await client.request('sessions.prompt', { sessionId: 'pi-session-other', text: 'Working session prompt' });
      expect(second.error).toBeUndefined();
      const generated = await client.next((frame) => (
        frame.event === 'session.updated' && frame.payload?.title === 'A working title'
      ));
      expect(generated.payload.title).toBe('A working title');
    });

    it('keeps a name the user set while the model was answering', async () => {
      let answer;
      const answered = new Promise((resolve) => { answer = resolve; });
      const { client, runtime, calls } = await start({ generate: () => answered });
      const started = client.next((frame) => frame.event === 'session.title' && frame.payload?.generating === true);
      await client.request('sessions.prompt', { sessionId: 'pi-session-new', text: 'Fix the login redirect bug' });
      await started;
      runtime.session.setSessionName('My title');
      answer('Fix the login redirect');
      await client.next((frame) => frame.event === 'session.title' && frame.payload?.generating === false);
      expect(calls).toHaveLength(1);
      expect(runtime.session.names).toEqual(['My title']);
    });

    // A sandbox daemon cannot read the data folder, so the server pushes the
    // settings; a pushed value wins over the file.
    it('uses the title settings the server pushed', async () => {
      const { client, runtime } = await start({ titles: false });
      const configured = await client.request('titles.configure', { autoGenerateTitles: true, model: SMALL_MODEL });
      expect(configured.result).toEqual({});
      const generated = client.next((frame) => (
        frame.event === 'session.updated' && frame.payload?.title === 'Fix the login redirect'
      ));
      await client.request('sessions.prompt', { sessionId: 'pi-session-new', text: 'Fix the login redirect bug' });
      await generated;
      expect(runtime.session.names).toEqual(['Fix the login redirect']);
    });

    it('rejects malformed pushed title settings', async () => {
      const { client } = await start();
      const result = await client.request('titles.configure', { autoGenerateTitles: 'yes', model: null });
      expect(result.error).toMatchObject({ code: 'INVALID_ARGUMENT' });
    });

    it('writes nothing and announces nothing when there is no model at all', async () => {
      const { client, runtime, calls } = await start({ model: null });
      const derived = client.next((frame) => (
        frame.event === 'session.updated' && frame.payload?.title === 'Fix the login redirect bug'
      ));
      await client.request('sessions.prompt', { sessionId: 'pi-session-new', text: 'Fix the login redirect bug' });
      await expect(derived).resolves.toMatchObject({ payload: { title: 'Fix the login redirect bug' } });
      await tick();
      expect(calls).toEqual([]);
      expect(runtime.session.names).toEqual([]);
      expect(client.seen().filter((frame) => frame.event === 'session.title')).toEqual([]);
    });

    it('uses the session model when no small model is picked', async () => {
      const { client, runtime, calls } = await start({ model: null });
      runtime.session.model = { provider: 'openai', id: 'gpt-session' };
      const generated = client.next((frame) => (
        frame.event === 'session.updated' && frame.payload?.title === 'Fix the login redirect'
      ));
      await client.request('sessions.prompt', { sessionId: 'pi-session-new', text: 'Fix the login redirect bug' });
      await generated;
      expect(calls.map((call) => call.model)).toEqual([{ providerId: 'openai', modelId: 'gpt-session' }]);
    });

    it('uses the picked small model over the session model', async () => {
      const { client, runtime, calls } = await start();
      runtime.session.model = { provider: 'openai', id: 'gpt-session' };
      const generated = client.next((frame) => (
        frame.event === 'session.updated' && frame.payload?.title === 'Fix the login redirect'
      ));
      await client.request('sessions.prompt', { sessionId: 'pi-session-new', text: 'Fix the login redirect bug' });
      await generated;
      expect(calls.map((call) => call.model)).toEqual([SMALL_MODEL]);
    });
  });

  describe('manual regeneration', () => {
    it('rewrites the title of a session that already has one', async () => {
      const { client, runtime } = await start();
      runtime.session.setSessionName('Old name');
      runtime.session.messages.push({ role: 'user', content: 'Fix the login redirect bug' });
      const updated = client.next((frame) => (
        frame.event === 'session.updated' && frame.payload?.title === 'Fix the login redirect'
      ));
      const result = await client.request('sessions.generateTitle', { sessionId: 'pi-session-new' });
      expect(result.result).toEqual({ title: 'Fix the login redirect' });
      await expect(updated).resolves.toMatchObject({ payload: { title: 'Fix the login redirect' } });
      expect(runtime.session.names).toEqual(['Old name', 'Fix the login redirect']);
    });

    // The same announcement covers an explicit regeneration, so another
    // device watching the session throbs for it too.
    it('announces a manual regeneration as well', async () => {
      const { client, runtime } = await start();
      runtime.session.messages.push({ role: 'user', content: 'Fix the login redirect bug' });
      const started = client.next((frame) => (
        frame.event === 'session.title' && frame.payload?.generating === true
      ));
      const result = await client.request('sessions.generateTitle', { sessionId: 'pi-session-new' });
      expect(result.result).toEqual({ title: 'Fix the login redirect' });
      await expect(started).resolves.toMatchObject({ payload: { generating: true } });
      await expect(client.next((frame) => (
        frame.event === 'session.title' && frame.payload?.generating === false
      ))).resolves.toMatchObject({ payload: { generating: false } });
    });

    // Two devices pressing regenerate together: the throbber starts once and
    // ends only after the last run.
    it('announces overlapping runs as one', async () => {
      const answers = [];
      const { client, runtime } = await start({
        generate: () => new Promise((resolve) => { answers.push(resolve); }),
      });
      runtime.session.messages.push({ role: 'user', content: 'Fix the login redirect bug' });
      const other = connectClient(testDaemonEndpoint(join(runtime.cwd, '..')));
      await other.authenticate();
      clients.push(other);
      const first = client.request('sessions.generateTitle', { sessionId: 'pi-session-new' });
      const second = other.request('sessions.generateTitle', { sessionId: 'pi-session-new' });
      while (answers.length < 2) await new Promise((resolve) => setTimeout(resolve, 5));
      answers[0]('First title');
      await first;
      const titleFrames = () => client.seen().filter((frame) => frame.event === 'session.title').map((frame) => frame.payload.generating);
      expect(titleFrames()).toEqual([true]);
      answers[1]('Second title');
      await second;
      await client.next((frame) => frame.event === 'session.title' && frame.payload?.generating === false);
      expect(titleFrames()).toEqual([true, false]);
    });

    it('regenerates from the conversation, against the current name', async () => {
      const { client, runtime, calls } = await start();
      runtime.session.setSessionName('Old name');
      runtime.session.messages.push(
        { role: 'user', content: 'The oldest ask' },
        { role: 'assistant', content: [{ type: 'thinking', thinking: 'Hidden' }, { type: 'text', text: 'An answer' }] },
        { role: 'user', content: 'The newest ask' },
      );
      const result = await client.request('sessions.generateTitle', { sessionId: 'pi-session-new' });
      expect(result.error).toBeUndefined();
      expect(calls).toHaveLength(1);
      expect(calls[0].conversation).toEqual([
        { role: 'user', text: 'The oldest ask' },
        { role: 'assistant', text: 'An answer' },
        { role: 'user', text: 'The newest ask' },
      ]);
      expect(calls[0].currentTitle).toBe('Old name');
    });

    // The name the create stored is a placeholder for the first prompt, so
    // there is no title yet to ask the model to differ from.
    it('does not treat the creation placeholder as a current title', async () => {
      const { client, runtime, calls } = await start({ title: 'Fix the login redirect bug' });
      runtime.session.messages.push({ role: 'user', content: 'Fix the login redirect bug' });
      const result = await client.request('sessions.generateTitle', { sessionId: 'pi-session-new' });
      expect(result.error).toBeUndefined();
      expect(calls[0].currentTitle).toBe('');
    });

    it('reports a session with no prompt instead of writing an empty title', async () => {
      const { client, runtime } = await start();
      runtime.session.setSessionName('Named, but never asked');
      const result = await client.request('sessions.generateTitle', { sessionId: 'pi-session-new' });
      expect(result.error).toMatchObject({ code: 'INVALID_SESSION' });
      expect(runtime.session.names).toEqual(['Named, but never asked']);
    });

    it('reports an unconfigured small model so the route can say so', async () => {
      const { client, runtime } = await start({ model: null });
      runtime.session.messages.push({ role: 'user', content: 'Fix the login redirect bug' });
      const result = await client.request('sessions.generateTitle', { sessionId: 'pi-session-new' });
      expect(result.error).toMatchObject({ code: 'SMALL_MODEL_UNCONFIGURED' });
      expect(runtime.session.names).toEqual([]);
    });

    // After the user went back to an earlier answer, the newest turns in the
    // file sit on an abandoned branch; the title follows the current one.
    it('titles a persisted session from its current branch', async () => {
      const root = await mkdtemp(join(tmpdir(), 'pichamber-titles-branch-'));
      dirs.push(root);
      const endpoint = testDaemonEndpoint(root);
      const projectDir = join(root, 'project');
      await mkdir(projectDir, { recursive: true });
      const sessionFile = join(projectDir, 'branched.jsonl');
      const at = (second) => `2026-01-01T00:00:0${second}.000Z`;
      const message = (id, parentId, second, role, text, model) => JSON.stringify({
        type: 'message', id, parentId, timestamp: at(second),
        message: { role, content: [{ type: 'text', text }], timestamp: Date.parse(at(second)), ...model },
      });
      await writeFile(sessionFile, [
        JSON.stringify({ type: 'session', version: 3, id: 'pi-session-branched', timestamp: at(0), cwd: projectDir }),
        message('u1', null, 1, 'user', 'Kept ask'),
        message('a1', 'u1', 2, 'assistant', 'An answer', { provider: 'openai', model: 'gpt-kept' }),
        message('u2', 'a1', 3, 'user', 'Abandoned ask'),
        message('a2', 'u2', 4, 'assistant', 'Another answer', { provider: 'openai', model: 'gpt-abandoned' }),
        JSON.stringify({ type: 'session_info', id: 'n1', parentId: 'a1', timestamp: at(5), name: 'Renamed' }),
        '',
      ].join('\n'), 'utf8');
      const calls = [];

      daemon = createSessionDaemon({
        endpoint,
        credential,
        cwd: projectDir,
        createRuntime: async () => new FakeRuntime({ cwd: projectDir, session: new FakeSession('pi-session-new') }),
        // No small model picked: the session's model on its current branch writes the title.
        readTitleSettings: async () => ({ autoGenerateTitles: false, model: null }),
        titleGenerator: async (request) => { calls.push(request); return 'Kept title'; },
        listSessions: async () => [{
          path: sessionFile,
          id: 'pi-session-branched',
          cwd: projectDir,
          created: new Date(at(0)),
          modified: new Date(at(5)),
          messageCount: 4,
          firstMessage: 'Kept ask',
        }],
        renamePersistedSession: () => {},
      });
      await daemon.start();

      const client = connectClient(endpoint);
      await client.authenticate();
      clients.push(client);
      const result = await client.request('sessions.generateTitle', { sessionId: 'pi-session-branched' });
      expect(result.result).toEqual({ title: 'Kept title' });
      expect(calls.map((call) => call.conversation)).toEqual([[
        { role: 'user', text: 'Kept ask' },
        { role: 'assistant', text: 'An answer' },
      ]]);
      expect(calls.map((call) => call.currentTitle)).toEqual(['Renamed']);
      expect(calls.map((call) => call.model)).toEqual([{ providerId: 'openai', modelId: 'gpt-kept' }]);
    });

    it('persists through the session log when no runtime is resident', async () => {
      const root = await mkdtemp(join(tmpdir(), 'pichamber-titles-persisted-'));
      dirs.push(root);
      const endpoint = testDaemonEndpoint(root);
      const projectDir = join(root, 'project');
      await mkdir(projectDir, { recursive: true });
      const sessionFile = join(projectDir, 'persisted.jsonl');
      await writeFile(sessionFile, [
        JSON.stringify({ type: 'session', id: 'pi-session-persisted', cwd: projectDir }),
        JSON.stringify({ type: 'message', message: { role: 'user', content: 'Fix the login redirect bug' } }),
        '',
      ].join('\n'), 'utf8');
      const renamed = [];

      daemon = createSessionDaemon({
        endpoint,
        credential,
        cwd: projectDir,
        createRuntime: async () => new FakeRuntime({ cwd: projectDir, session: new FakeSession('pi-session-new') }),
        readTitleSettings: async () => ({ autoGenerateTitles: false, model: SMALL_MODEL }),
        titleGenerator: async () => 'Fix the login redirect',
        listSessions: async () => [{
          path: sessionFile,
          id: 'pi-session-persisted',
          cwd: projectDir,
          created: new Date('2026-01-01T00:00:00.000Z'),
          modified: new Date('2026-01-01T00:00:01.000Z'),
          messageCount: 1,
          firstMessage: 'Fix the login redirect bug',
        }],
        renamePersistedSession: ({ sessionFile: file, title }) => renamed.push({ file, title }),
      });
      await daemon.start();

      const client = connectClient(endpoint);
      await client.authenticate();
      clients.push(client);
      const updated = client.next((frame) => (
        frame.event === 'session.updated' && frame.payload?.title === 'Fix the login redirect'
      ));
      const result = await client.request('sessions.generateTitle', { sessionId: 'pi-session-persisted' });
      expect(result.result).toEqual({ title: 'Fix the login redirect' });
      expect(renamed).toEqual([{ file: sessionFile, title: 'Fix the login redirect' }]);
      await expect(updated).resolves.toMatchObject({ payload: { title: 'Fix the login redirect' } });
    });
  });
});