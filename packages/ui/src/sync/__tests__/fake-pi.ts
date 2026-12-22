import { PiSessionStore } from '@/apps/pi-session-store';
import { PiRequestError, piClient } from '@/lib/pi/client';
import type { PiSessionEvent, PiSessionListItem, PiSessionShelfEntry } from '@/lib/pi/protocol';
import { observePiStreamEpoch, resetPiRuntimeHealthCache } from '@/lib/pi/transport';
import { getRuntimeKey } from '@/lib/runtime-switch';
import { useNotificationStore } from '@/sync/notification-store';
import { clearAllRevertNavigations } from '@/sync/revert-navigation-store';
import { getSafeStorage } from '@/stores/utils/safeStorage';
import { resetSessionActivityTiming } from '@/sync/session-activity-timing';
import { resetSessionOrdering } from '@/sync/session-ordering';

export interface FakeMessage {
  id: string;
  role: 'user' | 'assistant' | 'extension';
  text: string;
  /** What it is made of, when that is more than its text. */
  parts?: Array<Record<string, unknown>>;
  [field: string]: unknown;
}

export interface FakeSession {
  id: string;
  directory: string;
  title: string;
  archived?: boolean;
  timeArchived?: number;
  createdAt: number;
  updatedAt: number;
  parentId?: string;
  model?: { providerId: string; modelId: string };
  thinking?: string;
  /** The branch a detail request returns. */
  messages: FakeMessage[];
  /** Messages before `messages`, served fifty at a time as the daemon does. */
  older: FakeMessage[];
  lifecycle: 'idle' | 'busy' | 'retry' | 'error';
  lastSequence: number;
  /** Left out of its folder's listing, as a session written a moment ago can be. */
  unlisted?: boolean;
  /** Extra fields for its list row, such as `live`, `inputState`, `preview`. */
  row: Record<string, unknown>;
  /** Extra fields for its detail response, such as `runStartedAt`. */
  detail: Record<string, unknown>;
}

/** The daemon of one sandboxed project, behind the same server and event stream. */
export interface FakeBox {
  stream: string;
  /** Undefined while it is not running: its sessions are history read from disk. */
  epoch: string | undefined;
  sequence: number;
  /** Why it is not running. */
  reason?: string;
}

interface HeldAnswer {
  /** Deliver the answer the server had when the request arrived. */
  release: () => Promise<void>;
  fail: (error: unknown) => Promise<void>;
}

const answered = [
  'selectProject', 'listProjects', 'listSessions', 'listPendingInput', 'getSession', 'getSessionMessages',
  'health', 'getSettings', 'getSessionTree', 'createSession', 'renameSession', 'archiveSession', 'deleteSession',
  'navigateSession', 'sendPrompt', 'sendSteer', 'sendFollowUp',
  'forkSession', 'setSessionModel', 'setSessionThinking', 'uploadAttachment', 'deleteAttachment',
  'runBash', 'abortSession', 'compactSession', 'updateExtensionDraft',
  'respondToExtensionDialog', 'sendExtensionSurface', 'getSessionShelf', 'setSessionShelf',
] as const;
type RequestName = typeof answered[number];

/** Lets pending promises, stream reads and event delivery run. */
export const settle = async (): Promise<void> => {
  for (let round = 0; round < 4; round += 1) await new Promise((resolve) => setImmediate(resolve));
};

/** The sessions of the shown folder, the most recent first. */
export const listedIds = (store: PiSessionStore): string[] => {
  const { catalog, directory } = store.getState();
  return [...catalog.byId.values()]
    .filter((row) => row.directory === directory)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .map((row) => row.id);
};

/** For the few cases that wait on one of the client's own short timers. */
export const waitFor = async (condition: () => boolean, timeoutMs = 2_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for the condition');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

/**
 * A Pi daemon behind its server. It answers `piClient` requests from the
 * sessions it holds, and `emit` changes them and pushes the event over the
 * same SSE stream the store opens in the app. A case states the server's
 * situation, uses the store's public API, and checks what is left.
 */
export class FakePi {
  /** Undefined for a daemon too old to name one. */
  epoch: string | undefined = 'epoch-1';
  sequence = 0;
  /** Reported by health probes instead of `ready`. */
  unavailable: string | null = null;
  /** The server no longer accepts this client's login. */
  unauthorized = false;
  projects: Array<{ directory: string; selected?: boolean }> = [];
  settings: Record<string, unknown> = { version: 1 };
  pendingInput: Array<{ sessionId: string; directory: string; pending: unknown }> = [];
  /** Which sessions the server keeps snoozed. */
  shelf: Record<string, PiSessionShelfEntry> = {};
  /** Fields the daemon and its extensions give the next created session. */
  created: Partial<FakeSession> = {};
  readonly sessions = new Map<string, FakeSession>();
  /** Folders whose sessions another daemon runs. */
  readonly boxes = new Map<string, FakeBox>();
  /** Every request in order, as `name` or `name:subject`. */
  requests: string[] = [];
  /** Arguments of every request, by name. */
  readonly inputs = new Map<string, unknown[][]>();
  /** Event stream connections the client opened, newest last. */
  readonly streams: Array<{ url: URL; open: boolean; send: (text: string) => void; close: () => void }> = [];
  /** When true, a new event stream sends no first heartbeat. */
  holdStreams = false;

  private uploads = 0;
  private readonly stores = new Set<PiSessionStore>();
  private readonly originals = Object.fromEntries(answered.map((name) => [name, piClient[name]]));
  private readonly originalFetch = globalThis.fetch;
  private readonly failures = new Map<string, { error: unknown; once: boolean }>();
  /** Every message a session has had, so navigation can return to one. */
  private readonly branches = new Map<string, FakeMessage[]>();
  private readonly holds: Array<{ key: string; gate: Promise<unknown> }> = [];

  constructor() {
    this.resetClientState();
    observePiStreamEpoch(getRuntimeKey(), 'epoch-1');
    for (const name of answered) {
      Object.assign(piClient, { [name]: (...args: unknown[]) => this.request(name, args) });
    }
    globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input), 'http://pi.test');
      return url.protocol === 'data:' ? this.originalFetch(url, init) : this.fetch(url, init?.signal);
    }) as typeof fetch;
  }

  dispose(): void {
    for (const store of this.stores) store.dispose();
    Object.assign(piClient, this.originals);
    globalThis.fetch = this.originalFetch;
    this.resetClientState();
  }

  add(id: string, fields: Partial<FakeSession> = {}): FakeSession {
    const session: FakeSession = {
      id, directory: '/repo', title: id, createdAt: 1, updatedAt: 1,
      messages: [], older: [], lifecycle: 'idle', lastSequence: 0, row: {}, detail: {},
      ...fields,
    };
    this.sessions.set(id, session);
    return session;
  }

  /** A store that has not contacted the server yet. */
  newStore(): PiSessionStore {
    const store = new PiSessionStore();
    this.stores.add(store);
    return store;
  }

  /** A store attached to this server with its event stream open. */
  async attach(directory = '/repo', sessionId?: string): Promise<PiSessionStore> {
    const store = this.newStore();
    await store.start({ directory, sessionId });
    await settle();
    this.requests = [];
    this.inputs.clear();
    return store;
  }

  /** Fail matching requests (`name` or `name:subject`) until `recover`. */
  fail(key: string, error: unknown, once = false): void {
    this.failures.set(key, { error, once });
  }

  recover(key: string): void {
    this.failures.delete(key);
  }

  /** Hold the next matching request; its answer is decided when it arrives. */
  hold(key: string): HeldAnswer {
    let resolve!: () => void;
    let reject!: (error: unknown) => void;
    const gate = new Promise<void>((done, failed) => { resolve = done; reject = failed; });
    gate.catch(() => undefined);
    this.holds.push({ key, gate });
    return {
      release: async () => { resolve(); await settle(); },
      fail: async (error) => { reject(error); await settle(); },
    };
  }

  /** Change a session the way the daemon would and push the event. */
  async emit(
    name: string,
    sessionId: string,
    payload: Record<string, unknown>,
    fields: Record<string, unknown> = {},
  ): Promise<void> {
    const session = this.sessions.get(sessionId);
    const box = this.boxes.get(session?.directory ?? '/repo');
    const daemon = box ?? this;
    const sequence = typeof fields.sequence === 'number' ? fields.sequence : ++daemon.sequence;
    if (session) {
      session.lastSequence = Math.max(session.lastSequence, sequence);
      if (name === 'session.lifecycle') session.lifecycle = payload.state as FakeSession['lifecycle'];
      if (name === 'session.updated' && typeof payload.title === 'string') session.title = payload.title;
    }
    await this.push({
      protocolVersion: 1,
      kind: 'event',
      name,
      sequence,
      sessionId,
      directory: session?.directory ?? '/repo',
      streamEpoch: daemon.epoch,
      ...(box ? { stream: box.stream, cursor: `${box.stream}:${sequence}` } : {}),
      payload,
      ...fields,
    } as unknown as PiSessionEvent);
  }

  /** The snapshot the daemon sends when a client attaches or misses events. */
  emitSnapshot(sessionId: string, fields: Record<string, unknown> = {}): Promise<void> {
    const session = this.sessions.get(sessionId);
    const lifecycle = session?.lifecycle ?? 'idle';
    const daemon = this.boxes.get(session?.directory ?? '/repo') ?? this;
    daemon.sequence += 1;
    return this.emit('session.snapshot', sessionId, {
      snapshot: {
        sessionId,
        directory: session?.directory ?? '/repo',
        lifecycle,
        isStreaming: lifecycle === 'busy',
        queue: { steering: 0, followUp: 0 },
        lastSequence: daemon.sequence,
        ...fields,
      },
    }, { sequence: daemon.sequence });
  }

  /** Hand a folder's sessions to another daemon, or back to the main one. */
  async move(directory: string, box?: FakeBox): Promise<void> {
    if (box) this.boxes.set(directory, box);
    else this.boxes.delete(directory);
    for (const session of this.sessions.values()) {
      if (session.directory !== directory) continue;
      session.lastSequence = (box ?? this).sequence;
      await this.emit('session.moved', session.id, {}, { sequence: 0, streamEpoch: undefined, stream: undefined, cursor: undefined });
    }
  }

  async push(event: PiSessionEvent): Promise<void> {
    for (const stream of this.streams) if (stream.open) stream.send(`data: ${JSON.stringify(event)}\n\n`);
    await settle();
  }

  /** Open a stream that `holdStreams` kept silent. */
  async heartbeat(): Promise<void> {
    for (const stream of this.streams) if (stream.open) stream.send('event: heartbeat\ndata: {}\n\n');
    await settle();
  }

  async closeStreams(): Promise<void> {
    for (const stream of this.streams) if (stream.open) stream.close();
    await settle();
  }

  /** Drop the event stream and wait until the client has it back. */
  async reconnect(): Promise<void> {
    const opened = this.streams.length;
    await this.closeStreams();
    await waitFor(() => this.streams.length > opened);
    await settle();
  }

  /**
   * A new daemon process: another epoch, sequences from zero.
   * It greets the client with `sessionId`'s snapshot, or says nothing.
   */
  async restart(sessionId?: string): Promise<void> {
    this.epoch = 'epoch-2';
    this.sequence = 0;
    for (const session of this.sessions.values()) session.lastSequence = 0;
    if (sessionId) await this.emitSnapshot(sessionId);
  }

  listRow(session: FakeSession): PiSessionListItem {
    return { session: this.sessionOf(session), updatedAt: session.updatedAt, ...session.row } as PiSessionListItem;
  }

  private resetClientState(): void {
    resetPiRuntimeHealthCache();
    resetSessionOrdering();
    resetSessionActivityTiming();
    // Rows an earlier test's store saved for the next start.
    getSafeStorage().removeItem('pichamber.piSessionCatalog.v1');
    clearAllRevertNavigations();
    useNotificationStore.setState({ list: [], unseenCount: {} });
  }

  private async request(name: RequestName, args: unknown[]): Promise<unknown> {
    const subject = this.subjectOf(name, args);
    const keys = subject === undefined ? [name] : [`${name}:${subject}`, name];
    this.requests.push(keys[0]);
    // A client that retries without a pause would hang the test run: stop
    // answering, so the case fails on what it left behind.
    if (this.requests.length > 500) return new Promise(() => undefined);
    this.inputs.set(name, [...(this.inputs.get(name) ?? []), args]);
    let answer: () => unknown;
    const failureKey = keys.find((key) => this.failures.has(key));
    if (failureKey) {
      const { error, once } = this.failures.get(failureKey)!;
      if (once) this.failures.delete(failureKey);
      answer = () => { throw error; };
    } else {
      try {
        const value = structuredClone(this.respond(name, args));
        answer = () => value;
      } catch (error) {
        answer = () => { throw error; };
      }
    }
    const held = this.holds.findIndex((hold) => keys.includes(hold.key));
    if (held >= 0) await this.holds.splice(held, 1)[0].gate;
    return answer();
  }

  private subjectOf(name: RequestName, args: unknown[]): string | undefined {
    const [input] = args;
    if (typeof input === 'string') return input;
    const fields = (input ?? {}) as { directory?: string; sessionId?: string };
    if (name === 'listSessions') return fields.directory;
    return fields.sessionId;
  }

  private respond(name: RequestName, args: unknown[]): unknown {
    const [input] = args;
    const fields = (input ?? {}) as Record<string, unknown>;
    switch (name) {
      case 'selectProject':
        return { directory: input };
      case 'listProjects':
        return { projects: this.projects };
      case 'health':
        if (this.epoch && !this.unavailable) observePiStreamEpoch(getRuntimeKey(), this.epoch);
        return this.health();
      case 'getSettings':
        return { pi: { global: {}, project: { trusted: true } }, pichamber: this.settings };
      case 'listSessions':
        return {
          sessions: [...this.sessions.values()]
            .filter((session) => session.directory === fields.directory && !session.unlisted)
            .map((session) => this.listRow(session)),
          ...this.stampOf(fields.directory as string),
        };
      case 'listPendingInput':
        return { sessions: this.pendingInput, sequence: this.sequence, streamEpoch: this.epoch };
      case 'getSession':
        return this.detailOf(this.find(input as string));
      case 'getSessionMessages': {
        const session = this.find(input as string);
        const { before } = args[1] as { before?: string };
        const at = session.older.findIndex((message) => message.id === before);
        const end = at < 0 ? session.older.length : at;
        const start = Math.max(0, end - 50);
        return this.detailOf({ ...session, messages: session.older.slice(start, end), older: session.older.slice(0, start) });
      }
      case 'getSessionTree': {
        const nodes = this.find(input as string).messages.map(({ id, label }) => ({ entryId: id, parentId: null, label, updatedAt: 1, children: [] }));
        return { rootId: input, nodes };
      }
      case 'navigateSession':
        return this.navigate(this.find(input as string), args[1] as string);
      case 'createSession': {
        const created = this.add(`created-${this.sessions.size}`, {
          directory: fields.cwd as string,
          title: (fields.title as string | undefined) ?? 'Untitled',
          model: fields.model as FakeSession['model'],
          thinking: fields.thinking as string | undefined,
          ...this.created,
        });
        return this.detailOf(created);
      }
      case 'renameSession':
        return { session: this.sessionOf(Object.assign(this.find(fields.sessionId as string), { title: fields.title })) };
      case 'archiveSession': {
        const session = this.find(fields.sessionId as string);
        Object.assign(session, { archived: fields.archived, timeArchived: fields.archived ? Date.now() : 0 });
        return { session: this.sessionOf(session) };
      }
      case 'deleteSession':
        this.sessions.delete(input as string);
        return { session: { id: input } };
      case 'forkSession':
        return this.detailOf(this.add(`fork-${this.sessions.size}`, {
          ...this.find(fields.sessionId as string),
          id: `fork-${this.sessions.size}`,
        }));
      case 'setSessionModel':
        return this.detailOf(Object.assign(this.find(fields.sessionId as string), { model: fields.model }));
      case 'setSessionThinking':
        return this.detailOf(Object.assign(this.find(fields.sessionId as string), { thinking: fields.thinking }));
      case 'uploadAttachment':
        this.uploads += 1;
        return { id: `upload-${this.uploads}`, expiresAt: Date.now() + 60_000 };
      case 'deleteAttachment':
      case 'abortSession':
      case 'compactSession':
      case 'updateExtensionDraft':
      case 'respondToExtensionDialog':
      case 'sendExtensionSurface':
        return undefined;
      case 'getSessionShelf':
        return { sessions: this.shelf };
      case 'setSessionShelf':
        this.shelf[fields.sessionId as string] = fields.snoozedUntil ? { snoozedUntil: fields.snoozedUntil as number } : {};
        return this.shelf[fields.sessionId as string];
      case 'runBash':
        return { id: 'bash-1' };
      case 'sendPrompt':
      case 'sendSteer':
      case 'sendFollowUp':
        return { accepted: true, messageId: fields.messageId };
    }
  }

  private find(id: string): FakeSession {
    const session = this.sessions.get(id);
    if (!session) throw new PiRequestError('INVALID_SESSION', 'The Pi session does not exist.', 404);
    return session;
  }

  private health(): Record<string, unknown> {
    return this.unavailable
      ? { state: 'unavailable', protocolVersion: 1, error: { code: this.unavailable } }
      : { state: 'ready', protocolVersion: 1, capabilities: this.epoch ? ['events.streamEpoch'] : [], streamEpoch: this.epoch };
  }

  /** Pi keeps a chosen assistant message and drops a chosen user message. */
  private navigate(session: FakeSession, targetEntryId: string): Record<string, unknown> {
    const all = this.branches.get(session.id) ?? session.messages;
    this.branches.set(session.id, all);
    const target = all.findIndex((message) => message.id === targetEntryId);
    const previousLeafId = session.messages.at(-1)?.id ?? null;
    session.messages = all.slice(0, all[target].role === 'user' ? target : target + 1);
    return {
      ...this.detailOf(session),
      navigation: { targetEntryId, previousLeafId, newLeafId: session.messages.at(-1)?.id ?? null },
    };
  }

  private sessionOf(session: FakeSession) {
    const { id, directory, title, archived, timeArchived, createdAt, updatedAt, parentId, model, thinking } = session;
    return {
      id, directory, title, archived, timeArchived, createdAt, updatedAt, parentId, model, thinking,
      messageCount: session.messages.length,
      ...(this.boxes.has(directory) ? { sandboxed: true } : {}),
    };
  }

  detailOf(session: FakeSession): Record<string, unknown> {
    const box = this.boxes.get(session.directory);
    return {
      session: this.sessionOf(session),
      messages: session.messages.map((message, index) => ({
        message: { sessionId: session.id, directory: session.directory, createdAt: index + 1, ...message, parts: undefined },
        parts: (message.parts ?? [{ type: 'text', text: message.text }])
          .map((part, position) => ({ id: `${message.id}:${position}`, index: position, ...part })),
      })),
      lastSequence: session.lastSequence,
      lifecycle: session.lifecycle,
      isStreaming: session.lifecycle === 'busy',
      hasMoreBefore: session.older.length > 0,
      beforeCursor: session.older.length > 0 ? session.messages[0]?.id : undefined,
      ...this.stampOf(session.directory),
      ...(box && !box.epoch ? { readOnly: true, readOnlyReason: box.reason, lastSequence: -1, lifecycle: 'idle', isStreaming: false } : {}),
      ...session.detail,
    };
  }

  /** Which daemon an answer about this folder comes from. */
  private stampOf(directory: string): { streamEpoch?: string; stream?: string } {
    const box = this.boxes.get(directory);
    return box ? { streamEpoch: box.epoch, stream: box.stream } : { streamEpoch: this.epoch };
  }

  private async fetch(url: URL, signal?: AbortSignal | null): Promise<Response> {
    if (this.unauthorized) return new Response(null, { status: 401 });
    if (url.pathname === '/api/pi/runtime') {
      return Response.json(this.health(), { status: this.unavailable ? 503 : 200 });
    }
    if (url.pathname !== '/api/pi/events') return new Response(null, { status: 404 });
    signal?.throwIfAborted();
    const encoder = new TextEncoder();
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({ start: (value) => { controller = value; } });
    const stream = {
      url,
      open: true,
      send: (text: string) => controller.enqueue(encoder.encode(text)),
      close: () => { stream.open = false; controller.close(); },
    };
    signal?.addEventListener('abort', () => {
      if (stream.open) stream.close();
    });
    this.streams.push(stream);
    if (!this.holdStreams) stream.send(': ready\n\n');
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  }
}
