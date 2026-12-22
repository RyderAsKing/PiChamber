// Shared by the session daemon tests: a stateful fake Pi with a disk, and a
// client that watches one daemon. Tests state a situation, send requests, and
// check what the daemon answered, published, and left behind.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { requestSessionDaemon, subscribeSessionDaemon } from './ipc-client.js';
import { createSessionDaemon } from './session-daemon.js';

export const credential = 'a-private-daemon-credential';
const CREATED = '2026-01-01T00:00:00.000Z';

export const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((accept, decline) => {
    resolve = accept;
    reject = decline;
  });
  return { promise, resolve, reject };
};

// Transcript entries, as Pi writes them to a session file.
export const entry = (id, message, timestamp = CREATED) => ({ type: 'message', id, parentId: null, timestamp, message });
export const userEntry = (id, content) => entry(id, { role: 'user', content });
export const assistantEntry = (id, content, extra = {}) => entry(id, { role: 'assistant', provider: 'test', model: 'model', content, ...extra });
export const toolCall = (id, name, args = {}) => ({ type: 'toolCall', id, name, arguments: args });
export const toolResultEntry = (id, toolCallId, text, extra = {}) => entry(id, { role: 'toolResult', toolCallId, content: [{ type: 'text', text }], isError: false, ...extra });

/** One Pi session. `record` is its file: entries and names outlive the runtime. */
class FakeSession {
  constructor(record) {
    this.record = record;
    this.sessionId = record.id;
    this.isStreaming = false;
    this.listeners = new Set();
    this.sent = [];
    this.aborted = 0;
    this.model = { provider: 'test', id: 'model' };
    this.thinkingLevel = 'low';
    this.modelRuntime = {
      getModel: (provider, id) => ({ provider, id }),
      getModels: () => [{ provider: 'test', id: 'model', name: 'Test model', contextWindow: 128_000, reasoning: true, thinkingLevelMap: { low: 1, high: null } }],
      getProvider: (id) => (id === 'test' ? { name: 'Test provider' } : undefined),
      getProviders: () => [],
      getProviderAuthStatus: () => ({ configured: true }),
      refresh: async () => {},
    };
    this.extensionRunner = { getExtensionPaths: () => [], getRegisteredCommands: () => [] };
    this.sessionManager = {
      getSessionFile: () => record.path,
      getHeader: () => ({ timestamp: CREATED }),
      getCwd: () => record.cwd,
      getEntries: () => record.entries,
      getBranch: () => record.entries,
      getEntry: (id) => record.entries.find((candidate) => candidate.id === id),
      getLeafId: () => 'fake-entry',
      getTree: () => [{ entry: { id: 'fake-entry', timestamp: CREATED }, label: 'checkpoint', labelTimestamp: CREATED, children: [] }],
      appendSessionInfo: (name) => record.names.push(name),
      getSessionName: () => record.names.at(-1),
    };
  }

  get sessionName() { return this.record.names.at(-1); }

  get entries() { return this.record.entries; }

  set entries(entries) { this.record.entries = entries; }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(type, fields = {}) {
    for (const listener of [...this.listeners]) listener({ type, ...fields });
  }

  setSessionName(name) {
    this.sessionManager.appendSessionInfo(name);
    this.emit('session_info_changed', { name });
  }

  async bindExtensions(bindings) { this.bindings = bindings; }

  /**
   * Replace `preflight` to decide whether and when Pi accepts a prompt, and as
   * what; replace `turn` to decide what happens after that.
   */
  async prompt(text, options = {}) {
    this.sent.push({ text, options });
    const outcome = this.preflight ? await this.preflight(text, options) : 'started';
    options.preflightResult?.(outcome);
    return this.turn?.(text, options);
  }

  async setModel(model) { this.model = model; }

  setThinkingLevel(level) {
    const changed = this.thinkingLevel !== level;
    this.thinkingLevel = level;
    if (changed) this.emit('thinking_level_changed', { level });
  }

  async abort() {
    this.aborted += 1;
    this.isStreaming = false;
  }

  async compact(instructions) { this.compactedWith = { instructions }; }

  async navigateTree(id) {
    this.navigatedTo = id;
    return { cancelled: false };
  }

  getSteeringMessages() { return []; }

  getFollowUpMessages() { return []; }
}

const cleanups = [];

/** Stop every daemon and delete every folder a test made. */
export const cleanUpPi = async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
};

/**
 * A machine with Pi on it. `prepare(session, runtime)` runs for every session
 * a runtime opens, before the daemon sees it. `start()` boots a daemon; calling
 * it again boots a second one next to it (see `options.name`). `patience` is
 * how long `watch().next()` waits, in milliseconds.
 */
export const createPi = async ({ prepare = () => {}, patience = 4_000 } = {}) => {
  // Short, since macOS allows a socket path of about 100 bytes.
  const root = await mkdtemp(join(tmpdir(), 'pc-pi-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const pi = {
    root,
    project: join(root, 'project'),
    agentDir: join(root, 'agent'),
    records: [],
    /** Every runtime the daemon started, in order: `{ options, cwd, session, disposed }`. */
    runtimes: [],
    get session() { return pi.runtimes.at(-1)?.session; },
    folder: async (name) => {
      const folder = join(root, name);
      await mkdir(folder, { recursive: true });
      return folder;
    },
    /** Write a session's file, as Pi does with its first message. */
    save: async (record) => {
      await writeFile(record.path, `${JSON.stringify({ type: 'session', id: record.id, cwd: record.cwd, timestamp: CREATED })}\n`);
      record.saved = true;
    },
    /** A session already on disk. */
    addSession: async (id, { cwd = pi.project, entries = [], ...info } = {}) => {
      const record = { id, cwd, entries, names: [], path: join(cwd, `${id}.jsonl`), info };
      pi.records.push(record);
      await pi.save(record);
      return record;
    },
    newRecord: (cwd) => {
      const id = `new-session-${pi.records.length + 1}`;
      const record = { id, cwd, entries: [], names: [], path: join(cwd, `${id}.jsonl`), info: {} };
      pi.records.push(record);
      return record;
    },
    createRuntime: async (options, hooks) => {
      const runtime = {
        options,
        cwd: options.cwd,
        disposed: 0,
        setRebindSession: (rebind) => { runtime.rebind = rebind; },
        open: async (record) => {
          runtime.session = new FakeSession(record);
          prepare(runtime.session, runtime);
          if (hooks?.createExtensionBindings) await runtime.session.bindExtensions(hooks.createExtensionBindings(runtime.session));
        },
        replaceSession: async (record) => {
          await runtime.open(record);
          await runtime.rebind?.(runtime.session);
          return { cancelled: false };
        },
        newSession: async ({ setup } = {}) => {
          await runtime.open(pi.newRecord(options.cwd));
          await setup?.(runtime.session.sessionManager);
          await runtime.rebind?.(runtime.session);
          return { cancelled: false };
        },
        fork: async (entryId) => {
          runtime.forkedFrom = entryId;
          return runtime.replaceSession(pi.newRecord(options.cwd));
        },
        dispose: async () => { runtime.disposed += 1; },
      };
      const record = pi.records.find((candidate) => candidate.path === options.sessionFile) ?? pi.newRecord(options.cwd);
      await runtime.open(record);
      pi.runtimes.push(runtime);
      return runtime;
    },
    listSessions: async ({ cwd }) => pi.records.filter((record) => record.saved && record.cwd === cwd).map((record) => ({
      path: record.path,
      id: record.id,
      cwd,
      created: new Date(CREATED),
      modified: new Date(CREATED),
      messageCount: record.entries.length,
      ...record.info,
    })),
    start: async ({ name = 'daemon', ...options } = {}) => {
      const endpoint = pi.endpointFor(name);
      const daemon = createSessionDaemon({
        endpoint,
        credential,
        cwd: pi.project,
        agentDir: pi.agentDir,
        createRuntime: pi.createRuntime,
        listSessions: pi.listSessions,
        ...options,
      });
      cleanups.push(() => daemon.stop());
      await daemon.start();
      return { ...connect(endpoint, patience), daemon, endpoint, stop: () => daemon.stop() };
    },
    endpointFor: (name) => (process.platform === 'win32'
      ? `\\\\.\\pipe\\pichamber-test-${createHash('sha1').update(join(root, name)).digest('hex').slice(0, 16)}`
      : join(root, `${name}.sock`)),
  };
  await mkdir(pi.project);
  await mkdir(pi.agentDir);
  return pi;
};

const connect = (endpoint, patience) => {
  /** One request on its own connection. Rejects with the daemon's error code. */
  const request = (command, payload = {}) => requestSessionDaemon({ endpoint, credential, command, payload });
  let markers = 0;

  /** Subscribe like a device does. A cursor (`fromSequence`) asks for a replay. */
  const watch = async (cursor = {}) => {
    const frames = [];
    const checks = new Set();
    const close = subscribeSessionDaemon({
      endpoint,
      credential,
      ...cursor,
      onEvent: (frame) => {
        frames.push(frame);
        for (const check of [...checks]) check();
      },
    });
    cleanups.push(close);
    const all = (event) => frames.filter((frame) => frame.event === event);
    /** The first frame of this event, past or future, whose payload matches. */
    const next = (event, matches = () => true) => new Promise((resolve, reject) => {
      const check = () => {
        const found = all(event).find((frame) => matches(frame.payload, frame));
        if (!found) return;
        clearTimeout(timer);
        checks.delete(check);
        resolve(found);
      };
      const timer = setTimeout(() => {
        checks.delete(check);
        reject(new Error(`No matching ${event} among: ${frames.map((frame) => frame.event).join(', ')}`));
      }, patience);
      checks.add(check);
      check();
    });
    const watcher = {
      frames,
      all,
      next,
      close,
      forget: () => { frames.length = 0; },
      /** Resolves once everything published so far has arrived. */
      caughtUp: async () => {
        const marker = `marker-${markers += 1}`;
        await request('archive.publish', { sessionId: marker, archived: true });
        await next('session.archive', (payload) => payload.sessionId === marker);
        return watcher;
      },
    };
    if (cursor.fromSequence === undefined) watcher.snapshot = (await next('session.snapshot')).payload;
    return watcher;
  };

  return { request, watch, create: async (payload = {}) => (await request('sessions.create', payload)).session.id };
};
