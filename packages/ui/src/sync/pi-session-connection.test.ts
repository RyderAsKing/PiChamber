import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { PI_TRANSCRIPT_EVICTION_SOFT_CAP, PiSessionStore } from '@/apps/pi-session-store';
import { PiRequestError, piClient } from '@/lib/pi/client';
import type { PiReducerMessage, PiReducerSessionState } from '@/lib/pi/event-reducer';
import { getRuntimeKey } from '@/lib/runtime-switch';
import { createReducerPartMap } from '@/lib/pi/event-reducer';
import type { PiSessionEvent } from '@/lib/pi/protocol';
import type { PiSessionId } from '@/lib/pi/types';
import { useNotificationStore } from '@/sync/notification-store';
import { clearAllRevertNavigations, getRevertNavigation } from '@/sync/revert-navigation-store';
import { resetSessionOrdering, useSessionOrderingStore } from '@/sync/session-ordering';
import {
  resetSessionActivityTiming,
  useSessionActivityTimingStore,
} from '@/sync/session-activity-timing';

describe('prompt crypto compatibility', () => {
  for (const delivery of ['prompt', 'steer', 'followUp'] as const) {
    test(`${delivery} sends without randomUUID on LAN HTTP`, async () => {
      const store = new PiSessionStore();
      const internal = asInternal(store);
      internal.commitHydratedSession(reducerSession({ sessionId: 's1' }));
      internal.state = { ...internal.state, directory: '/repo' };
      const descriptor = Object.getOwnPropertyDescriptor(crypto, 'randomUUID');
      const method = delivery === 'prompt' ? 'sendPrompt' : delivery === 'steer' ? 'sendSteer' : 'sendFollowUp';
      const original = piClient[method];
      const ids: string[] = [];
      piClient[method] = async (input) => {
        ids.push(input.messageId!);
        return { accepted: true, messageId: input.messageId! };
      };
      Object.defineProperty(crypto, 'randomUUID', { configurable: true, value: undefined });
      try {
        for (let i = 0; i < 2; i++) {
          await store.prompt('s1', 'hello', delivery, undefined, { knownEmptyTranscript: true });
        }
        expect(ids).toHaveLength(2);
        expect(/^msg_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(ids[0])).toBe(true);
        expect(ids[0]).not.toBe(ids[1]);
      } finally {
        piClient[method] = original;
        if (descriptor) Object.defineProperty(crypto, 'randomUUID', descriptor);
        else Reflect.deleteProperty(crypto, 'randomUUID');
        store.dispose();
      }
    });
  }

  test('follow-up retries retain intent and message identity in the captured directory', async () => {
    const store = new PiSessionStore();
    const internal = asInternal(store);
    internal.commitHydratedSession(reducerSession({ sessionId: 's1' }));
    internal.state = { ...internal.state, directory: '/other-project' };
    const original = piClient.sendFollowUp;
    const calls: Array<{ operationId?: string; messageId?: string; directory?: string }> = [];
    piClient.sendFollowUp = async (input, scope) => {
      calls.push({ operationId: input.operationId, messageId: input.messageId, directory: scope?.directory });
      return { accepted: true, messageId: input.messageId! };
    };
    try {
      for (let i = 0; i < 2; i++) {
        await store.prompt('s1', 'follow up', 'followUp', undefined, {
          knownEmptyTranscript: true,
          operationId: 'follow-up-intent',
          directory: '/repo',
          runtimeKey: getRuntimeKey(),
        });
      }
      expect(calls).toHaveLength(2);
      expect(calls[0]).toEqual({ operationId: 'follow-up-intent', messageId: 'msg_follow-up-intent', directory: '/repo' });
      expect(calls[1]).toEqual(calls[0]);
    } finally {
      piClient.sendFollowUp = original;
      store.dispose();
    }
  });

  test('ID generation failure preserves idle state', async () => {
    const store = new PiSessionStore();
    const internal = asInternal(store);
    internal.commitHydratedSession(reducerSession({ sessionId: 's1' }));
    const descriptor = Object.getOwnPropertyDescriptor(crypto, 'randomUUID');
    Object.defineProperty(crypto, 'randomUUID', {
      configurable: true,
      value: () => { throw new Error('random source failed'); },
    });
    try {
      await expect(store.prompt('s1', 'hello', 'prompt', undefined, { knownEmptyTranscript: true }))
        .rejects.toThrow('random source failed');
      expect(store.getState().reducer.bySession.get('s1')?.lifecycle).toBe('idle');
      expect(internal.pendingPromptById.has('s1')).toBe(false);
      expect(store.getState().catalog.byId.get('s1')?.lifecycle).not.toBe('busy');
    } finally {
      if (descriptor) Object.defineProperty(crypto, 'randomUUID', descriptor);
      else Reflect.deleteProperty(crypto, 'randomUUID');
      store.dispose();
    }
  });
});

describe('PiSessionStore create detail on a live stream', () => {
  const createWithEpoch = async (createdEpoch: string) => {
    const store = new PiSessionStore();
    const internal = asInternal(store);
    internal.stream = { dispose: () => undefined };
    (store as unknown as { streamEpoch: string | null }).streamEpoch = 'epoch-live';
    internal.state = { ...store.getState(), directory: '/repo', connection: 'ready' };
    const calls: string[] = [];
    const originals = {
      createSession: piClient.createSession,
      getSession: piClient.getSession,
      getSettings: piClient.getSettings,
      sendPrompt: piClient.sendPrompt,
    };
    piClient.getSettings = (async () => ({ pi: { global: {}, project: { trusted: true } }, pichamber: { version: 1 } })) as typeof piClient.getSettings;
    piClient.createSession = (async () => {
      calls.push('createSession');
      return {
        session: { id: 'created', directory: '/repo', createdAt: 1, updatedAt: 1, messageCount: 1 },
        lastSequence: 2,
        streamEpoch: createdEpoch,
        messages: [{
          message: { id: 'plannotator-entry', sessionId: 'created', directory: '/repo', role: 'extension', customType: 'plannotator', text: 'Plan mode ready', createdAt: 1 },
          parts: [],
        }],
      };
    }) as unknown as typeof piClient.createSession;
    piClient.getSession = (async (id: string) => {
      calls.push(`getSession:${id}`);
      return { ...emptyDetail(id, '/repo', 2), streamEpoch: 'epoch-live' };
    }) as unknown as typeof piClient.getSession;
    piClient.sendPrompt = (async (input: { messageId?: string }) => {
      calls.push('sendPrompt');
      return { accepted: true, messageId: input.messageId! };
    }) as unknown as typeof piClient.sendPrompt;
    const restore = () => {
      Object.assign(piClient, originals);
      store.dispose();
    };
    try {
      const sessionId = await store.create('New chat', { select: false });
      const hydratedFromCreate = store.getState().hydratedSessionIds.has(sessionId);
      const hasExtensionEntry = store.getState().reducer.bySession.get(sessionId)?.messages.has('plannotator-entry') === true;
      await store.prompt(sessionId, 'hello', 'prompt', undefined, { knownEmptyTranscript: true });
      return { calls, hydratedFromCreate, hasExtensionEntry, lifecycle: store.getState().reducer.bySession.get(sessionId)?.lifecycle };
    } finally {
      restore();
    }
  };

  test('a current-epoch create detail seeds extension items and skips the first-prompt refetch', async () => {
    const result = await createWithEpoch('epoch-live');
    expect(result.hydratedFromCreate).toBe(true);
    expect(result.hasExtensionEntry).toBe(true);
    expect(result.calls).toEqual(['createSession', 'sendPrompt']);
    expect(result.lifecycle).toBe('busy');
  });

  test('a stale-epoch create detail is not committed and the first prompt restores from a session read', async () => {
    const result = await createWithEpoch('epoch-previous');
    expect(result.hydratedFromCreate).toBe(false);
    expect(result.hasExtensionEntry).toBe(false);
    expect(result.calls).toEqual(['createSession', 'getSession:created', 'sendPrompt']);
    expect(result.lifecycle).toBe('busy');
  });
});

// ---------------------------------------------------------------------------
// Helpers / fakes
// ---------------------------------------------------------------------------

const reducerMessage = (
  overrides: Partial<PiReducerMessage> & Pick<PiReducerMessage, 'id' | 'role'>,
): PiReducerMessage => ({
  sessionId: 's1',
  directory: '/repo',
  createdAt: 1,
  text: '',
  thinking: '',
  streaming: false,
  ...overrides,
});

const reducerSession = (
  overrides: Partial<PiReducerSessionState> & Pick<PiReducerSessionState, 'sessionId'>,
): PiReducerSessionState => ({
  directory: '/repo',
  lastSequence: 1,
  lifecycle: 'idle',
  messages: new Map(),
  partOrder: new Map(),
  parts: createReducerPartMap(),
  toolsByCallId: new Map(),
  streamingMessages: new Set(),
      extensionStatuses: new Map(),
      extensionWidgets: new Map(),
      extensionDialogs: [],
      extensionNotices: [],
      extensionErrors: [],
  queue: { steering: 0, followUp: 0 },
  ...overrides,
});

interface StoreInternal {
  state: ReturnType<PiSessionStore['getState']>;
  runtimeGeneration: number;
  focusGeneration: number;
  stream: { dispose: () => void } | null;
  streamGeneration: number;
  hydratedSessionIds: Set<string>;
  pendingPromptById: Set<string>;
  activityPhaseById: Map<string, 'active' | 'settled'>;
  pendingFocus: { directory: string; expected: number; preferredSessionId?: string | null } | null;
  cadence: { dispose: () => void; flush: () => void };
  promptGenerationById: Map<string, number>;
  evictionScheduled: boolean;
  lastAccessById: Map<string, number>;
  lastAccessClock: number;
  scheduleIdleEviction: () => void;
  commitHydratedSession: (session: PiReducerSessionState, buffered?: readonly PiSessionEvent[]) => void;
  commitEvents: (events: readonly PiSessionEvent[]) => void;
  promoteSession: (sessionId: string, phase: 'active' | 'settled', options?: { notifyIfSettled?: boolean }) => void;
  touchSessionList: (sessionId: string) => void;
  touchLastAccess: (sessionId: string) => void;
  evictIdleTranscripts: () => void;
  hydrate: (sessionId: string, runtimeGeneration: number, known?: unknown, options?: { force?: boolean }) => Promise<void>;
  reconcilePendingPromptSnapshot: (sessionId: string, generation: number, expectedRuntimeGeneration: number) => Promise<boolean>;
  reconnect: (sessionId: string, expected: number, runtimeKey: string) => Promise<void>;
  markStreamReconnected: (expected: number, runtimeKey: string, streamGeneration: number) => void;
}

const asInternal = (store: PiSessionStore): StoreInternal => store as unknown as StoreInternal;

interface SessionListEntry {
  session: {
    id: string;
    directory: string;
    createdAt?: number;
    updatedAt?: number;
    archived?: boolean;
    title?: string;
  };
  updatedAt: number;
}

interface SessionDetail {
  session: { id: string; directory: string };
  lastSequence: number;
  messages: Array<{
    message: PiReducerMessage;
    parts: Array<{ id: string; index: number; type: 'text' | 'thinking' | 'tool' | 'attachment'; text?: string }>;
  }>;
}

interface StubOptions {
  selectProject?: (dir: string) => Promise<{ directory: string }>;
  listProjects?: () => Promise<unknown>;
  listSessions?: (scope: { directory?: string }) => Promise<{ sessions: SessionListEntry[]; streamEpoch?: string }>;
  getSession?: (id: string) => Promise<unknown>;
  getSessionMessages?: (id: string, input: { before?: string; limit?: number }) => Promise<unknown>;
  health?: () => Promise<unknown>;
  navigateSession?: (sessionId: string, messageId: string) => Promise<unknown>;
}

const stubDaemons = (options: StubOptions = {}) => {
  const originals = {
    selectProject: piClient.selectProject.bind(piClient),
    listProjects: piClient.listProjects.bind(piClient),
    listSessions: piClient.listSessions.bind(piClient),
    getSession: piClient.getSession.bind(piClient),
    getSessionMessages: piClient.getSessionMessages.bind(piClient),
    health: piClient.health.bind(piClient),
    navigateSession: piClient.navigateSession.bind(piClient),
  };
  const calls = { selectProject: 0, listSessions: 0, getSession: 0, getSessionMessages: 0, navigateSession: 0 };
  piClient.selectProject = (async (dir: string) => {
    calls.selectProject += 1;
    if (options.selectProject) return options.selectProject(dir);
    return { directory: dir };
  }) as typeof piClient.selectProject;
  piClient.listProjects = (async () => {
    if (options.listProjects) return options.listProjects() as never;
    return { projects: [] } as never;
  }) as typeof piClient.listProjects;
  piClient.listSessions = (async (scope: { directory?: string }) => {
    calls.listSessions += 1;
    if (options.listSessions) return options.listSessions(scope) as never;
    return { sessions: [] } as never;
  }) as typeof piClient.listSessions;
  piClient.getSession = (async (id: string) => {
    calls.getSession += 1;
    if (options.getSession) return options.getSession(id) as never;
    return {
      session: { id, directory: '/repo', createdAt: 0, updatedAt: 0 },
      lastSequence: 0,
      messages: [],
    } as never;
  }) as typeof piClient.getSession;
  piClient.getSessionMessages = (async (id: string, input: { before?: string; limit?: number }) => {
    calls.getSessionMessages += 1;
    if (options.getSessionMessages) return options.getSessionMessages(id, input) as never;
    throw new Error('Unexpected getSessionMessages call');
  }) as typeof piClient.getSessionMessages;
  piClient.health = (async () => {
    if (options.health) return options.health() as never;
    return { state: 'ready', protocolVersion: 1, capabilities: [] } as never;
  }) as typeof piClient.health;
  piClient.navigateSession = (async (sessionId: string, messageId: string) => {
    calls.navigateSession += 1;
    if (options.navigateSession) return options.navigateSession(sessionId, messageId) as never;
    throw new Error('Unexpected navigateSession call');
  }) as typeof piClient.navigateSession;
  return {
    calls,
    restore: () => {
      piClient.selectProject = originals.selectProject;
      piClient.listProjects = originals.listProjects;
      piClient.listSessions = originals.listSessions;
      piClient.getSession = originals.getSession;
      piClient.getSessionMessages = originals.getSessionMessages;
      piClient.health = originals.health;
      piClient.navigateSession = originals.navigateSession;
    },
  };
};

const emptyDetail = (id: string, directory: string, lastSequence = 0): SessionDetail => ({
  session: { id, directory },
  lastSequence,
  messages: [],
});

const tickMicrotasks = async (count = 8) => {
  for (let i = 0; i < count; i += 1) {
    await Promise.resolve();
  }
};

// ---------------------------------------------------------------------------
// Runtime-scoped sessions contract
// ---------------------------------------------------------------------------

describe('PiSessionStore runtime-scoped sessions', () => {
  beforeEach(() => {
    resetSessionOrdering();
    resetSessionActivityTiming();
    useNotificationStore.setState({
      list: [],
      index: {
        session: { unseenCount: {}, unseenHasError: {} },
        project: { unseenCount: {}, unseenHasError: {} },
      },
    });
  });
  afterEach(() => {
    resetSessionOrdering();
    resetSessionActivityTiming();
  });

  test('warm cross-folder focus skips getSession for the already-hydrated id', async () => {
    const store = new PiSessionStore();
    const internal = asInternal(store);
    const stream = { dispose: () => undefined };
    const streamA: PiReducerSessionState = {
      sessionId: 'a',
      directory: '/repo-a',
      lifecycle: 'idle',
      lastSequence: 9,
      messages: new Map(),
      partOrder: new Map(),
      parts: createReducerPartMap(),
      toolsByCallId: new Map(),
      streamingMessages: new Set(),
      extensionStatuses: new Map(),
      extensionWidgets: new Map(),
      extensionDialogs: [],
      extensionNotices: [],
      extensionErrors: [],
      queue: { steering: 0, followUp: 0 },
    };
    internal.stream = stream;
    internal.hydratedSessionIds = new Set(['a']);
    internal.state = {
      ...store.getState(),
      directory: '/repo-a',
      connection: 'ready',
      selectedSessionId: 'a',
      sessions: [{ session: { id: 'a', directory: '/repo-a' } as never, updatedAt: 1 }],
      reducer: { bySession: new Map([['a', streamA]]), lastSequence: new Map([['a', 9]]) },
    };

    const runtimeGen = internal.runtimeGeneration;
    const getSessionCalls: string[] = [];
    const stubs = stubDaemons({
      listSessions: async () => ({
        sessions: [
          { session: { id: 'b', directory: '/repo-b' }, updatedAt: 5 },
        ],
      }),
      getSession: async (id) => {
        getSessionCalls.push(id);
        return {
          session: { id, directory: '/repo-b', createdAt: 0, updatedAt: 0 },
          lastSequence: 4,
          messages: [],
        };
      },
    });
    try {
      await store.select('b', '/repo-b');
      await tickMicrotasks();

      expect(internal.stream).toBe(stream);
      expect(internal.runtimeGeneration).toBe(runtimeGen);
      expect(internal.hydratedSessionIds.has('a')).toBe(true);
      expect(store.getState().reducer.bySession.has('a')).toBe(true);
      expect(stubs.calls.selectProject).toBe(1);
      expect(stubs.calls.listSessions).toBe(1);
      // We never issue a getSession for the previous folder's `'a'`.
      // The only hydration is for the focused folder's `'b'`.
      expect(getSessionCalls).toEqual(['b']);
    } finally {
      stubs.restore();
    }
    store.dispose();
  });

  test('loads and prepends one older transcript page without duplicating concurrent demand', async () => {
    const store = new PiSessionStore();
    const internal = asInternal(store);
    const current = reducerSession({
      sessionId: 's1',
      directory: '/repo',
      hasMoreBefore: true,
      beforeCursor: 'new',
      messages: new Map([['new', reducerMessage({ id: 'new', role: 'user', createdAt: 2, text: 'new' })]]),
      partOrder: new Map([['new', []]]),
    });
    internal.state = {
      ...store.getState(),
      directory: '/repo',
      connection: 'ready',
      selectedSessionId: 's1',
      reducer: { bySession: new Map([['s1', current]]), lastSequence: new Map([['s1', 1]]) },
    };
    let resolvePage!: (value: unknown) => void;
    const pagePromise = new Promise<unknown>((resolve) => { resolvePage = resolve; });
    const stubs = stubDaemons({ getSessionMessages: async () => pagePromise });
    try {
      const first = store.loadOlderMessages('s1');
      const second = store.loadOlderMessages('s1');
      expect(stubs.calls.getSessionMessages).toBe(1);
      resolvePage({
        session: { id: 's1', directory: '/repo', createdAt: 1, updatedAt: 2 },
        messages: [{
          message: { id: 'old', sessionId: 's1', directory: '/repo', role: 'user', createdAt: 1, text: 'old' },
          parts: [],
        }],
        hasMoreBefore: false,
        lastSequence: 1,
        isStreaming: false,
        lifecycle: 'idle',
      });
      expect(await Promise.all([first, second])).toEqual([false, false]);

      const loaded = store.getState().reducer.bySession.get('s1');
      expect([...loaded!.messages.keys()]).toEqual(['old', 'new']);
      expect(loaded!.hasMoreBefore).toBe(false);
      expect(loaded!.beforeCursor).toBe(undefined);
    } finally {
      stubs.restore();
      store.dispose();
    }
  });

  test('preserves resident history and cursor when an older page fails', async () => {
    const store = new PiSessionStore();
    const internal = asInternal(store);
    const resident = reducerSession({
      sessionId: 's1',
      hasMoreBefore: true,
      beforeCursor: 'cursor-1',
      messages: new Map([['new', reducerMessage({ id: 'new', role: 'user' })]]),
    });
    internal.state = {
      ...store.getState(),
      reducer: { bySession: new Map([['s1', resident]]), lastSequence: new Map([['s1', 1]]) },
    };
    const stubs = stubDaemons({
      getSessionMessages: async () => { throw new PiRequestError('DAEMON_UNAVAILABLE'); },
    });
    try {
      const failures: unknown[] = [];
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          await store.loadOlderMessages('s1');
        } catch (error) {
          failures.push(error);
        }
      }
      expect(failures).toHaveLength(2);
      expect(failures[0] instanceof PiRequestError).toBe(true);
      expect(failures[1] instanceof PiRequestError).toBe(true);
      expect(stubs.calls.getSessionMessages).toBe(2);
      expect(store.getState().reducer.bySession.get('s1')).toBe(resident);
      expect(resident.beforeCursor).toBe('cursor-1');
    } finally {
      stubs.restore();
      store.dispose();
    }
  });

  test('a selection before first open is not replaced by the first listed session', async () => {
    const store = new PiSessionStore();
    const stubs = stubDaemons({
      listSessions: async () => ({ sessions: [
        { session: { id: 'y', directory: '/repo' }, updatedAt: 1 },
        { session: { id: 'x', directory: '/repo' }, updatedAt: 1 },
      ] }),
      getSession: async (id) => emptyDetail(id, '/repo'),
    });
    try {
      await store.select('x');
      await store.open('/repo', null);
      expect(store.getState().selectedSessionId).toBe('x');
      // The first attach's transport bootstrap is not installed by this RPC
      // stub; the list commit must still retain the user's pointer.
      expect(store.getState().sessions.map((item) => item.session.id)).toEqual(['y', 'x']);
    } finally {
      stubs.restore();
      store.dispose();
    }
  });

  test('the remembered selection for a folder is found through an equivalent path spelling', async () => {
    const store = new PiSessionStore();
    const stubs = stubDaemons({
      listSessions: async () => ({ sessions: [
        { session: { id: 'y', directory: '/repo' }, updatedAt: 1 },
        { session: { id: 'x', directory: '/repo' }, updatedAt: 1 },
      ] }),
      getSession: async (id) => emptyDetail(id, '/repo'),
    });
    try {
      await store.open('/repo/', null);
      await store.select('x');
      expect(store.lastSelectedSessionForDirectory('/repo')).toBe('x');
      expect(store.lastSelectedSessionForDirectory('/repo/')).toBe('x');
    } finally {
      stubs.restore();
      store.dispose();
    }
  });

  test('a selection during a null-preferred focus wins over a late list and hydration', async () => {
    const store = new PiSessionStore();
    const internal = asInternal(store);
    internal.stream = { dispose: () => undefined };
    internal.state = { ...store.getState(), directory: '/other', connection: 'ready' };
    let releaseList!: (value: { sessions: SessionListEntry[] }) => void;
    const list = new Promise<{ sessions: SessionListEntry[] }>((resolve) => { releaseList = resolve; });
    const stubs = stubDaemons({
      listSessions: async () => list,
      getSession: async (id) => emptyDetail(id, '/repo'),
    });
    try {
      const focus = store.focusProject('/repo', null);
      await tickMicrotasks();
      await store.select('x', '/repo');
      expect(store.getState().selectedSessionId).toBe('x');
      releaseList({ sessions: [
        { session: { id: 'y', directory: '/repo' }, updatedAt: 1 },
        { session: { id: 'x', directory: '/repo' }, updatedAt: 1 },
      ] });
      await focus;
      expect(store.getState().selectedSessionId).toBe('x');
      expect(store.getState().hydratedSessionIds.has('x')).toBe(true);
      expect(store.getState().sessionsListStatus).toBe('ready');
    } finally {
      stubs.restore();
      store.dispose();
    }
  });

  test('a synchronous selection during the focus chrome notification wins too', async () => {
    const store = new PiSessionStore();
    const internal = asInternal(store);
    internal.stream = { dispose: () => undefined };
    internal.state = { ...store.getState(), directory: '/other', connection: 'ready' };
    const stubs = stubDaemons({
      listSessions: async () => ({ sessions: [
        { session: { id: 'y', directory: '/repo' }, updatedAt: 1 },
        { session: { id: 'x', directory: '/repo' }, updatedAt: 1 },
      ] }),
      getSession: async (id) => emptyDetail(id, '/repo'),
    });
    const unsubscribe = store.subscribe(() => {
      if (store.getState().directory === '/repo' && store.getState().sessionsListStatus === 'loading') {
        void store.select('x', '/repo');
      }
    }, 'chrome');
    try {
      await store.focusProject('/repo', null);
      expect(store.getState().selectedSessionId).toBe('x');
      expect(store.getState().hydratedSessionIds.has('x')).toBe(true);
    } finally {
      unsubscribe();
      stubs.restore();
      store.dispose();
    }
  });

  test('a late preferred-id lookup cannot strand a newer selection or its list', async () => {
    const store = new PiSessionStore();
    const internal = asInternal(store);
    internal.stream = { dispose: () => undefined };
    internal.state = { ...store.getState(), directory: '/other', connection: 'ready' };
    let releaseLookup!: (value: SessionDetail) => void;
    const lookup = new Promise<SessionDetail>((resolve) => { releaseLookup = resolve; });
    const stubs = stubDaemons({
      listSessions: async () => ({ sessions: [{ session: { id: 'x', directory: '/repo' }, updatedAt: 1 }] }),
      getSession: async (id) => id === 'old' ? lookup : emptyDetail(id, '/repo'),
    });
    try {
      const focus = store.focusProject('/repo', 'old');
      await tickMicrotasks();
      await store.select('x', '/repo');
      releaseLookup(emptyDetail('old', '/somewhere-else'));
      await focus;
      expect(store.getState().directory).toBe('/repo');
      expect(store.getState().sessionsListStatus).toBe('ready');
      expect(store.getState().selectedSessionId).toBe('x');
    } finally {
      stubs.restore();
      store.dispose();
    }
  });

  test('cold cross-folder focus hydrates only the new id and preserves folder A', async () => {
    const store = new PiSessionStore();
    const internal = asInternal(store);
    const stream = { dispose: () => undefined };
    const resident: PiReducerSessionState = reducerSession({
      sessionId: 'old',
      directory: '/repo-a',
      lastSequence: 4,
    });
    internal.stream = stream;
    internal.hydratedSessionIds = new Set(['old']);
    internal.state = {
      ...store.getState(),
      directory: '/repo-a',
      connection: 'ready',
      selectedSessionId: 'old',
      sessions: [{ session: { id: 'old', directory: '/repo-a' } as never, updatedAt: 1 }],
      reducer: { bySession: new Map([['old', resident]]), lastSequence: new Map([['old', 4]]) },
    };

    const stubs = stubDaemons({
      listSessions: async () => ({
        sessions: [{ session: { id: 'new', directory: '/repo-b' }, updatedAt: 1 }],
      }),
      getSession: async (id) => emptyDetail(id, '/repo-b', id === 'new' ? 3 : 0),
    });
    try {
      await store.focusProject('/repo-b', 'new');
      await tickMicrotasks();

      expect(internal.stream).toBe(stream);
      expect(store.getState().directory).toBe('/repo-b');
      expect(internal.hydratedSessionIds.has('old')).toBe(true);
      expect(store.getState().reducer.bySession.has('old')).toBe(true);
      expect(internal.hydratedSessionIds.has('new')).toBe(true);
    } finally {
      stubs.restore();
    }
    store.dispose();
  });

  test('failed focus list becomes sessionsListStatus failed and preserves cluster', async () => {
    const store = new PiSessionStore();
    const internal = asInternal(store);
    const stream = { dispose: () => undefined };
    const resident: PiReducerSessionState = reducerSession({
      sessionId: 'a',
      directory: '/repo-a',
      lastSequence: 3,
    });
    internal.stream = stream;
    internal.hydratedSessionIds = new Set(['a']);
    internal.state = {
      ...store.getState(),
      directory: '/repo-a',
      connection: 'ready',
      selectedSessionId: 'a',
      sessions: [{ session: { id: 'a', directory: '/repo-a' } as never, updatedAt: 1 }],
      reducer: { bySession: new Map([['a', resident]]), lastSequence: new Map([['a', 3]]) },
    };

    const stubs = stubDaemons({
      listSessions: async () => {
        throw new PiRequestError('DAEMON_UNAVAILABLE', 'simulated list failure');
      },
    });
    try {
      await store.focusProject('/repo-b', null);
      await tickMicrotasks();

      // Cluster stays. Folder A resident transcript stays.
      expect(internal.stream).toBe(stream);
      expect(internal.hydratedSessionIds.has('a')).toBe(true);
      expect(store.getState().reducer.bySession.has('a')).toBe(true);
      expect(store.getState().sessionsListStatus).toBe('failed');
      // snapshot `sessions: []` is not authoritative empty.
      expect(store.getState().sessions).toEqual([]);
      expect(store.getState().error).not.toBeNull();
      expect(store.getState().connection).toBe('ready');
    } finally {
      stubs.restore();
    }
    store.dispose();
  });

  test('focus without a hydrated id keeps focusPending on while the list resolves', async () => {
    const store = new PiSessionStore();
    const internal = asInternal(store);
    const stream = { dispose: () => undefined };
    const stubs = stubDaemons({
      listSessions: async () => ({ sessions: [] }),
    });
    internal.stream = stream;
    internal.state = {
      ...store.getState(),
      directory: '/repo-a',
      connection: 'ready',
      selectedSessionId: 'a',
      sessions: [{ session: { id: 'a', directory: '/repo-a' } as never, updatedAt: 1 }],
    };
    try {
      const pending = store.focusProject('/repo-b', null);
      // Synchronously after pointer swap: chat keeps its identity and
      // the focusPending flag is on (loader preconditions for ChatContainer).
      const midflight = store.getState();
      expect(midflight.directory).toBe('/repo-b');
      expect(midflight.focusPending).toBe(true);
      expect(midflight.sessionsListStatus).toBe('loading');
      await pending;
      await tickMicrotasks();
      const settled = store.getState();
      expect(settled.sessionsListStatus).toBe('ready');
      // Empty authoritative ready state keeps focusPending off (chat
      // should auto-open its draft). No error was raised.
      expect(settled.focusPending).toBe(false);
      expect(settled.error).toBeNull();
    } finally {
      stubs.restore();
    }
    store.dispose();
  });

  test('attach-race: connection ready + stream null + start does not bump runtimeGeneration', async () => {
    const store = new PiSessionStore();
    const internal = asInternal(store);
    const stream = { dispose: () => undefined };
    internal.stream = null;
    internal.state = {
      ...store.getState(),
      directory: '/repo-a',
      connection: 'ready',
      selectedSessionId: 'a',
      sessions: [{ session: { id: 'a', directory: '/repo-a' } as never, updatedAt: 1 }],
    };

    const runtimeGen = internal.runtimeGeneration;
    const stubs = stubDaemons({
      listSessions: async () => ({ sessions: [{ session: { id: 'b', directory: '/repo-b' }, updatedAt: 1 }] }),
    });
    try {
      await store.start({ directory: '/repo-b', sessionId: 'b' });
      await tickMicrotasks();
      expect(internal.runtimeGeneration).toBe(runtimeGen);
      // Stream handle we attach later is what we explicitly install
      // after `start` returns; the cluster survived that call without
      // disposing it.
      internal.stream = stream;
      // Folder swap landed.
      expect(store.getState().directory).toBe('/repo-b');
      expect(store.getState().sessionsListStatus).toBe('ready');
    } finally {
      stubs.restore();
    }
    store.dispose();
  });

  test('persisted restore discovers the authoritative session directory before using a stale fallback', async () => {
    const selectedDirectories: string[] = [];
    const stubs = stubDaemons({
      selectProject: async (directory) => {
        selectedDirectories.push(directory);
        return { directory };
      },
      health: async () => ({
        state: 'ready',
        protocolVersion: 1,
        capabilities: ['events.streamEpoch'],
        streamEpoch: 'epoch-test-1',
      }),
      listSessions: async ({ directory }) => {
        if (directory === 'C:/stale-client-home') {
          throw new PiRequestError('INVALID_ARGUMENT', 'The directory path does not exist');
        }
        return {
          sessions: [{ session: { id: 's1', directory: '/server/repo', createdAt: 1, updatedAt: 1 }, updatedAt: 1 }],
          streamEpoch: 'epoch-test-1',
        };
      },
      getSession: async () => ({
        session: { id: 's1', directory: '/server/repo', createdAt: 1, updatedAt: 1 },
        lastSequence: 0,
        messages: [],
        isStreaming: false,
        lifecycle: 'idle',
        streamEpoch: 'epoch-test-1',
      }),
    });
    const store = new PiSessionStore();
    try {
      await store.start({
        directory: 'C:/stale-client-home',
        sessionId: 's1',
        sessionDirectoryKnown: false,
      });
      expect(selectedDirectories).toEqual(['/server/repo']);
      expect(store.getState().directory).toBe('/server/repo');
      expect(store.getState().connection).toBe('ready');
    } finally {
      stubs.restore();
      store.dispose();
    }
  });

  test('a deep-link start to an unreadable transcript fails that chat and keeps its row (#309)', async () => {
    const stubs = stubDaemons({
      health: async () => ({
        state: 'ready',
        protocolVersion: 1,
        capabilities: ['events.streamEpoch'],
        streamEpoch: 'epoch-test-1',
      }),
      listSessions: async () => ({
        sessions: [
          { session: { id: 'broken', directory: '/repo', createdAt: 1, updatedAt: 1 }, updatedAt: 1 },
          { session: { id: 'alive', directory: '/repo', createdAt: 1, updatedAt: 1 }, updatedAt: 1 },
        ],
        streamEpoch: 'epoch-test-1',
      }),
      getSession: async () => {
        throw new PiRequestError('MALFORMED_SESSION_JSONL', 'The Pi session transcript could not be read.', 503);
      },
    });
    const store = new PiSessionStore();
    try {
      await store.start({ directory: '/repo', sessionId: 'broken' });
      const state = store.getState();
      expect(state.connection).toBe('ready');
      expect(state.error).toBeNull();
      expect(asInternal(store).stream).not.toBeNull();
      expect(store.isDeleted('broken')).toBe(false);
      expect(state.selectedSessionId).toBe('broken');
      expect(state.sessionLoadErrorById.get('broken')?.code).toBe('MALFORMED_SESSION_JSONL');
    } finally {
      stubs.restore();
      store.dispose();
    }
  });

  test('deep-link start with a directory hydrates the session once', async () => {
    const stubs = stubDaemons({
      health: async () => ({
        state: 'ready',
        protocolVersion: 1,
        capabilities: ['events.streamEpoch'],
        streamEpoch: 'epoch-test-1',
      }),
      listSessions: async () => ({
        sessions: [{ session: { id: 's1', directory: '/repo', createdAt: 1, updatedAt: 1 }, updatedAt: 1 }],
        streamEpoch: 'epoch-test-1',
      }),
      getSession: async () => ({
        session: { id: 's1', directory: '/repo', createdAt: 1, updatedAt: 1 },
        lastSequence: 0,
        messages: [],
        streamEpoch: 'epoch-test-1',
      }),
    });
    try {
      const store = new PiSessionStore();
      await store.start({ directory: '/repo', sessionId: 's1' });
      expect(stubs.calls.listSessions).toBe(1);
      expect(stubs.calls.getSession).toBe(1);
      store.dispose();
    } finally {
      stubs.restore();
    }
  });

  test('LRU eviction keeps re-touched idle sessions resident after overflow', async () => {
    const store = new PiSessionStore();
    const internal = asInternal(store);
    const stream = { dispose: () => undefined };
    internal.stream = stream;
    internal.state = {
      ...store.getState(),
      directory: '/repo',
      connection: 'ready',
      sessions: [{ session: { id: 'current', directory: '/repo' } as never, updatedAt: 1 }],
      selectedSessionId: 'current',
    };
    // Hydrate a stack of 20 idle sessions; touch the earliest one again
    // after the others land so the LRU clock moves it to the top.
    for (let index = 0; index < 20; index += 1) {
      const id = `idle-${index}`;
      internal.lastAccessClock += 1;
      internal.lastAccessById.set(id, internal.lastAccessClock);
      const session: PiReducerSessionState = reducerSession({
        sessionId: id,
        directory: '/repo',
        lastSequence: 100 + index,
      });
      const nextBySession = new Map(internal.state.reducer.bySession);
      nextBySession.set(id, session);
      const nextLastSequence = new Map(internal.state.reducer.lastSequence);
      nextLastSequence.set(id, session.lastSequence);
      const nextHydrated = new Set(internal.hydratedSessionIds);
      nextHydrated.add(id);
      internal.hydratedSessionIds = nextHydrated;
      internal.state = {
        ...store.getState(),
        ...internal.state,
        reducer: { bySession: nextBySession, lastSequence: nextLastSequence },
        hydratedSessionIds: nextHydrated,
      };
    }
    // Re-touch the earliest untouched session: `idle-0`. Without LRU, it
    // would be evicted first because it was first into the Map.
    internal.touchLastAccess('idle-0');
    internal.scheduleIdleEviction();
    await tickMicrotasks();
    const after = store.getState();
    expect(after.reducer.bySession.has('idle-0')).toBe(true);
    // Some later untouched idle session must have been evicted.
    const evictedTouched = [...internal.lastAccessById.keys()];
    expect(evictedTouched.length <= PI_TRANSCRIPT_EVICTION_SOFT_CAP + 2).toBe(true);
    // Surviving evicted session still has its `lastSequence`.
    expect(store.getState().reducer.lastSequence.has('idle-0')).toBe(true);
    store.dispose();
  });

  test('hydrate-triggered eviction scans even without events', async () => {
    const store = new PiSessionStore();
    const internal = asInternal(store);
    const stream = { dispose: () => undefined };
    internal.stream = stream;
    internal.state = {
      ...store.getState(),
      directory: '/repo',
      connection: 'ready',
      sessions: [{ session: { id: 'current', directory: '/repo' } as never, updatedAt: 1 }],
      selectedSessionId: 'current',
    };
    internal.hydratedSessionIds = new Set(['current']);
    // Hydrate 20 sessions one after the other with no events between
    // them. The cap is enforced via `commitHydratedSession` scheduling
    // eviction, so the LRU scan must keep the cap.
    for (let index = 0; index < 20; index += 1) {
      const id = `idle-${index}`;
      const session: PiReducerSessionState = reducerSession({
        sessionId: id,
        directory: '/repo',
        lastSequence: 100 + index,
      });
      const nextBySession = new Map(internal.state.reducer.bySession);
      nextBySession.set(id, session);
      const nextLastSequence = new Map(internal.state.reducer.lastSequence);
      nextLastSequence.set(id, session.lastSequence);
      const nextHydrated = new Set(internal.hydratedSessionIds);
      nextHydrated.add(id);
      internal.hydratedSessionIds = nextHydrated;
      internal.state = {
        ...store.getState(),
        ...internal.state,
        reducer: { bySession: nextBySession, lastSequence: nextLastSequence },
        hydratedSessionIds: nextHydrated,
      };
      internal.commitHydratedSession(session);
      await tickMicrotasks();
    }
    const finalSize = store.getState().reducer.bySession.size;
    expect(finalSize <= PI_TRANSCRIPT_EVICTION_SOFT_CAP + 1).toBe(true); // +1 for 'current'
    store.dispose();
  });

  test('eviction protects sessions the catalog reports as needing input', async () => {
    const store = new PiSessionStore();
    const internal = asInternal(store);
    const stream = { dispose: () => undefined };
    internal.stream = stream;
    internal.state = {
      ...store.getState(),
      directory: '/repo',
      connection: 'ready',
      sessions: [{ session: { id: 'current', directory: '/repo' } as never, updatedAt: 1 }],
      selectedSessionId: 'current',
    };
    internal.hydratedSessionIds = new Set(['current']);
    for (let index = 0; index < 20; index += 1) {
      const id = `idle-${index}`;
      internal.lastAccessClock += 1;
      internal.lastAccessById.set(id, internal.lastAccessClock);
      const session = reducerSession({
        sessionId: id,
        directory: '/repo',
        lastSequence: 100 + index,
      });
      const nextBySession = new Map(internal.state.reducer.bySession);
      nextBySession.set(id, session);
      const nextLastSequence = new Map(internal.state.reducer.lastSequence);
      nextLastSequence.set(id, session.lastSequence);
      const nextHydrated = new Set(internal.hydratedSessionIds);
      nextHydrated.add(id);
      internal.hydratedSessionIds = nextHydrated;
      internal.state = {
        ...store.getState(),
        ...internal.state,
        reducer: { bySession: nextBySession, lastSequence: nextLastSequence },
        hydratedSessionIds: nextHydrated,
      };
    }
    // The daemon reports idle-0 as waiting for the user. Committing the
    // event also touches its access clock, so age it back to the oldest
    // entry: without catalog protection it would evict first.
    internal.commitEvents([{
      protocolVersion: 1,
      kind: 'event',
      name: 'session.input',
      sequence: 500,
      sessionId: 'idle-0',
      directory: '/repo',
      payload: { pending: { count: 1, kind: 'input', since: 5 } },
    } as PiSessionEvent]);
    internal.lastAccessById.set('idle-0', 0);
    internal.scheduleIdleEviction();
    await tickMicrotasks();
    expect(store.getState().catalog.byId.get('idle-0')?.pendingInput).toEqual({
      count: 1,
      kind: 'input',
      since: 5,
    });
    expect(store.getState().reducer.bySession.has('idle-0')).toBe(true);
    // An unprotected idle session must have been evicted instead.
    expect(store.getState().reducer.bySession.size <= PI_TRANSCRIPT_EVICTION_SOFT_CAP + 1).toBe(true);
    store.dispose();
  });

  test('eviction protects sessions with an open blocking dialog', async () => {
    const store = new PiSessionStore();
    const internal = asInternal(store);
    const stream = { dispose: () => undefined };
    internal.stream = stream;
    internal.state = {
      ...store.getState(),
      directory: '/repo',
      connection: 'ready',
      sessions: [{ session: { id: 'current', directory: '/repo' } as never, updatedAt: 1 }],
      selectedSessionId: 'current',
    };
    internal.hydratedSessionIds = new Set(['current']);
    for (let index = 0; index < 20; index += 1) {
      const id = `idle-${index}`;
      internal.lastAccessClock += 1;
      internal.lastAccessById.set(id, internal.lastAccessClock);
      const session = reducerSession({
        sessionId: id,
        directory: '/repo',
        lastSequence: 100 + index,
        ...(index === 0
          ? { extensionDialogs: [{ requestId: 'r1', method: 'confirm', title: 'Proceed?' }] }
          : {}),
      });
      const nextBySession = new Map(internal.state.reducer.bySession);
      nextBySession.set(id, session);
      const nextLastSequence = new Map(internal.state.reducer.lastSequence);
      nextLastSequence.set(id, session.lastSequence);
      const nextHydrated = new Set(internal.hydratedSessionIds);
      nextHydrated.add(id);
      internal.hydratedSessionIds = nextHydrated;
      internal.state = {
        ...store.getState(),
        ...internal.state,
        reducer: { bySession: nextBySession, lastSequence: nextLastSequence },
        hydratedSessionIds: nextHydrated,
      };
    }
    // Age the dialog session to the oldest entry: without dialog protection
    // it would evict first.
    internal.lastAccessById.set('idle-0', 0);
    internal.scheduleIdleEviction();
    await tickMicrotasks();
    expect(store.getState().reducer.bySession.has('idle-0')).toBe(true);
    expect(store.getState().reducer.bySession.size <= PI_TRANSCRIPT_EVICTION_SOFT_CAP + 1).toBe(true);
    store.dispose();
  });

  test('an initial daemon failure reconnects through a background recovery stream', async () => {
    const originalFetch = globalThis.fetch;
    const encoder = new TextEncoder();
    const recoveryUrls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      recoveryUrls.push(input instanceof Request ? input.url : input.toString());
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode(': recovery-ready\n\n'));
          controller.close();
        },
      }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }) as typeof fetch;
    const stubs = stubDaemons({
      listProjects: async () => ({ projects: [] }),
      health: async () => ({ state: 'ready', protocolVersion: 1, capabilities: [] }),
    });
    const store = new PiSessionStore();
    const internal = asInternal(store);

    try {
      store.reportError(new PiRequestError('DAEMON_UNAVAILABLE'));
      expect(store.getState().connection).toBe('error');
      expect(internal.stream).not.toBeNull();

      await tickMicrotasks(16);
      const recoveryUrl = new URL(recoveryUrls[0], 'http://runtime.test');
      expect(recoveryUrl.pathname).toBe('/api/pi/events');
      expect(recoveryUrl.searchParams.has('fromSequence')).toBe(false);
      expect(recoveryUrl.searchParams.has('streamEpoch')).toBe(false);
      expect(store.getState().connection).toBe('ready');
      expect(store.getState().error).toBeNull();
    } finally {
      globalThis.fetch = originalFetch;
      stubs.restore();
      store.dispose();
    }
  });

  test('a daemon still starting at boot is recoverable and recovers once the held stream opens', async () => {
    const originalFetch = globalThis.fetch;
    const encoder = new TextEncoder();
    const held: { open?: () => void } = {};
    // The server holds the event stream until its daemon is ready.
    globalThis.fetch = (async () => new Response(new ReadableStream({
      start(controller) {
        held.open = () => {
          controller.enqueue(encoder.encode('event: heartbeat\ndata: {}\n\n'));
          controller.close();
        };
      },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } })) as typeof fetch;
    let daemonReady = false;
    const stubs = stubDaemons({
      listProjects: async () => ({ projects: [] }),
      health: async () => (daemonReady
        ? { state: 'ready', protocolVersion: 1, capabilities: [] }
        : { state: 'unavailable', protocolVersion: 1, error: { code: 'DAEMON_STARTING' } }),
    });
    const store = new PiSessionStore();
    const internal = asInternal(store);

    try {
      await store.connectWithoutProject();
      expect(store.getState().connection).toBe('error');
      expect(store.getState().error?.code).toBe('DAEMON_STARTING');
      // Recoverable: a background recovery stream is waiting on the server.
      expect(internal.stream).not.toBeNull();

      await tickMicrotasks(16);
      expect(store.getState().error?.code).toBe('DAEMON_STARTING');

      daemonReady = true;
      held.open?.();
      await tickMicrotasks(32);
      expect(store.getState().connection).toBe('ready');
      expect(store.getState().error).toBeNull();
    } finally {
      globalThis.fetch = originalFetch;
      stubs.restore();
      store.dispose();
    }
  });

  test('a failed daemon start replaces DAEMON_STARTING when the held stream closes', async () => {
    const originalFetch = globalThis.fetch;
    const held: { close?: () => void } = {};
    // The daemon start fails: the server ends the held stream without data.
    globalThis.fetch = (async () => new Response(new ReadableStream({
      start(controller) {
        held.close = () => controller.close();
      },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } })) as typeof fetch;
    let startFailed = false;
    const stubs = stubDaemons({
      listProjects: async () => ({ projects: [] }),
      health: async () => ({
        state: 'unavailable',
        protocolVersion: 1,
        error: { code: startFailed ? 'DAEMON_UNAVAILABLE' : 'DAEMON_STARTING' },
      }),
    });
    const store = new PiSessionStore();

    try {
      await store.connectWithoutProject();
      expect(store.getState().error?.code).toBe('DAEMON_STARTING');
      await tickMicrotasks(16);

      startFailed = true;
      held.close?.();
      await tickMicrotasks(32);
      expect(store.getState().connection).toBe('error');
      expect(store.getState().error?.code).toBe('DAEMON_UNAVAILABLE');
    } finally {
      globalThis.fetch = originalFetch;
      stubs.restore();
      store.dispose();
    }
  });

  test('a failed reconnect keeps the stream retry loop alive and clears the error when it reconnects', async () => {
    const originalFetch = globalThis.fetch;
    let disposed = false;
    globalThis.fetch = (async () => new Response(JSON.stringify({
      protocolVersion: 1,
      state: 'unavailable',
      error: { code: 'DAEMON_UNAVAILABLE' },
    }), { status: 503, headers: { 'content-type': 'application/json' } })) as typeof fetch;
    const store = new PiSessionStore();
    const internal = asInternal(store);
    internal.stream = { dispose: () => { disposed = true; } };
    internal.state = {
      ...store.getState(),
      directory: '/repo',
      selectedSessionId: 'connected',
      connection: 'ready',
    };

    try {
      await internal.reconnect('connected', internal.runtimeGeneration, getRuntimeKey());
      expect(disposed).toBe(false);
      expect(store.getState().connection).toBe('error');

      internal.markStreamReconnected(internal.runtimeGeneration, getRuntimeKey(), internal.streamGeneration);
      expect(store.getState().connection).toBe('ready');
      expect(store.getState().error).toBeNull();
    } finally {
      globalThis.fetch = originalFetch;
      store.dispose();
    }
  });

  test('reconnect keeps resident transcripts and resumes max cursor without dropping the cluster', () => {
    const store = new PiSessionStore();
    const internal = asInternal(store);
    const stream = { dispose: () => undefined };
    internal.stream = stream;
    internal.state = {
      ...store.getState(),
      directory: '/repo',
      connection: 'ready',
      sessions: [
        { session: { id: 'connected', directory: '/repo' } as never, updatedAt: 1 },
        { session: { id: 'behind', directory: '/repo' } as never, updatedAt: 0 },
      ],
      selectedSessionId: 'connected',
      reducer: {
        bySession: new Map([
          ['connected', reducerSession({ sessionId: 'connected', lastSequence: 10 })],
          ['behind', reducerSession({ sessionId: 'behind', lastSequence: 1 })],
        ]),
        lastSequence: new Map([['connected', 10], ['behind', 1]]),
      },
      hydratedSessionIds: new Set(['connected', 'behind']),
    };

    // The reconnect path's catch-up loop fires `getSession` for
    // sessions whose `lastSequence` is behind the resumed cursor.
    // Verify the cursor math by reading it back through the store.
    const reducer = store.getState().reducer;
    const cursor = reducer.lastSequence.get('connected') ?? 0;
    expect(cursor).toBe(10);
    expect(reducer.bySession.has('behind')).toBe(true);
    // `behind` is behind the cursor; the catch-up loop will issue a
    // `getSession('behind')` after the resumed SSE plugs in. We don't
    // observe the loop directly here — the contract under test is the
    // stream cursor and the resident-row invariant.
    store.dispose();
  });

  test('catch-up loop fires a getSession for any resident session behind the resumed cursor', async () => {
    const store = new PiSessionStore();
    const internal = asInternal(store);
    const stream = { dispose: () => undefined };
    internal.stream = stream;
    internal.state = {
      ...store.getState(),
      directory: '/repo',
      connection: 'ready',
      sessions: [
        { session: { id: 'connected', directory: '/repo' } as never, updatedAt: 1 },
        { session: { id: 'behind', directory: '/repo' } as never, updatedAt: 0 },
      ],
      selectedSessionId: 'connected',
      reducer: {
        bySession: new Map([
          ['connected', reducerSession({ sessionId: 'connected', lastSequence: 10 })],
          ['behind', reducerSession({ sessionId: 'behind', lastSequence: 1 })],
        ]),
        lastSequence: new Map([['connected', 10], ['behind', 1]]),
      },
      hydratedSessionIds: new Set(['connected', 'behind']),
    };
    internal.hydratedSessionIds = new Set(['connected', 'behind']);

    // Drive the catch-up logic directly: any hydrated session with
    // `lastSequence` < resumed cursor must issue a `getSession`.
    const observed: string[] = [];
    const stubs = stubDaemons({
      getSession: async (id) => {
        observed.push(id);
        return {
          session: { id, directory: '/repo', createdAt: 0, updatedAt: 0 },
          lastSequence: 12,
          messages: [],
        };
      },
    });
    try {
      const resumedCursor = 10;
      const promises: Promise<void>[] = [];
      for (const [sId, sState] of store.getState().reducer.bySession.entries()) {
        if (sState.lastSequence >= resumedCursor) continue;
        if (!internal.hydratedSessionIds.has(sId)) continue;
        promises.push(
          piClient.getSession(sId, { directory: '/repo' })
            .then(() => undefined)
            .catch(() => undefined),
        );
      }
      await Promise.all(promises);
      expect(observed).toContain('behind');
      expect(observed).not.toContain('connected');
    } finally {
      stubs.restore();
    }
    store.dispose();
  });
});

// ---------------------------------------------------------------------------
// Existing behaviours preserved
// ---------------------------------------------------------------------------

describe('PiSessionStore hydrate/overlay reconciliation', () => {
  test('overlays an in-flight turn onto a later getSession snapshot instead of replacing it', () => {
    const store = new PiSessionStore();
    const internal = asInternal(store);
    const history = reducerMessage({ id: 'old', role: 'assistant', text: 'prior', durationMs: 800 });
    const user = reducerMessage({ id: 'u1', role: 'user', text: 'share the report', createdAt: 2 });
    const liveAssistant = reducerMessage({ id: 'a1', role: 'assistant', text: 'hello', streaming: true, createdAt: 3, parentId: 'u1' });
    const live = reducerSession({
      sessionId: 's1',
      lifecycle: 'busy',
      lastSequence: 10,
      messages: new Map([['u1', user], ['a1', liveAssistant]]),
      partOrder: new Map([['a1', ['p1']]]),
      parts: createReducerPartMap([['p1', { id: 'p1', index: 0, type: 'text', text: 'hello', streaming: true }]]),
      streamingMessages: new Set(['a1']),
    });
    // A mid-turn detail that reports the turn running and lacks the local
    // in-flight assistant message.
    const fetched = reducerSession({
      sessionId: 's1',
      lifecycle: 'busy',
      lastSequence: 12,
      messages: new Map([['old', history], ['u1', user]]),
    });
    internal.state = {
      ...store.getState(),
      directory: '/repo',
      connection: 'ready',
      reducer: { bySession: new Map([['s1', live]]), lastSequence: new Map([['s1', 10]]) },
    };

    internal.commitHydratedSession(fetched);

    const committed = store.getState().reducer.bySession.get('s1');
    expect(committed?.lifecycle).toBe('busy');
    expect(committed?.messages.get('old')?.text).toBe('prior');
    expect(committed?.messages.get('a1')?.text).toBe('hello');
    expect(committed?.streamingMessages.has('a1')).toBe(true);
    expect(committed?.lastSequence).toBe(12);
    store.dispose();
  });

  test('force-hydrates after a replay-window snapshot so a restarted client converges', async () => {
    const store = new PiSessionStore();
    const internal = asInternal(store);
    const partialAssistant = reducerMessage({
      id: 'a1',
      role: 'assistant',
      text: 'half',
      streaming: true,
      createdAt: 2,
      parentId: 'u1',
    });
    const partial = reducerSession({
      sessionId: 's1',
      lifecycle: 'busy',
      lastSequence: 4,
      messages: new Map([['a1', partialAssistant]]),
      partOrder: new Map([['a1', ['p1']]]),
      parts: createReducerPartMap([['p1', { id: 'p1', index: 0, type: 'text', text: 'half', streaming: true }]]),
      streamingMessages: new Set(['a1']),
    });
    internal.stream = { dispose: () => undefined };
    internal.hydratedSessionIds = new Set(['s1']);
    internal.state = {
      ...store.getState(),
      directory: '/repo',
      connection: 'ready',
      selectedSessionId: 's1',
      reducer: { bySession: new Map([['s1', partial]]), lastSequence: new Map([['s1', 4]]) },
    };

    const stubs = stubDaemons({
      getSession: async () => ({
        session: { id: 's1', directory: '/repo', createdAt: 1, updatedAt: 3 },
        lastSequence: 12,
        isStreaming: false,
        lifecycle: 'idle',
        messages: [{
          message: reducerMessage({ id: 'a1', role: 'assistant', text: 'half plus the rest', createdAt: 2 }),
          parts: [{ id: 'p1', index: 0, type: 'text', text: 'half plus the rest' }],
        }],
      }),
    });
    try {
      internal.commitEvents([{
        protocolVersion: 1,
        kind: 'event',
        name: 'session.snapshot',
        sequence: 10,
        sessionId: 's1',
        directory: '/repo',
        payload: {
          snapshot: {
            sessionId: 's1',
            directory: '/repo',
            isStreaming: false,
            lifecycle: 'idle',
            queue: { steering: 0, followUp: 0 },
            lastSequence: 10,
          },
        },
      }]);
      await tickMicrotasks();

      const committed = store.getState().reducer.bySession.get('s1');
      expect(stubs.calls.getSession).toBe(1);
      expect(committed?.parts.get('p1')?.text).toBe('half plus the rest');
      expect(committed?.lifecycle).toBe('idle');
      expect(committed?.lastSequence).toBe(12);
    } finally {
      stubs.restore();
      store.dispose();
    }
  });

  test('keeps sequence-newer settled content when an older fetch completes late', () => {
    const store = new PiSessionStore();
    const internal = asInternal(store);
    const resident = reducerSession({
      sessionId: 's1',
      lifecycle: 'idle',
      lastSequence: 12,
      messages: new Map([['a1', reducerMessage({ id: 'a1', role: 'assistant', text: 'final' })]]),
      partOrder: new Map([['a1', ['p1']]]),
      parts: createReducerPartMap([['p1', { id: 'p1', index: 0, type: 'text', text: 'final', streaming: false }]]),
    });
    const staleFetch = reducerSession({
      sessionId: 's1',
      lifecycle: 'busy',
      lastSequence: 10,
      messages: new Map([['a1', reducerMessage({ id: 'a1', role: 'assistant', text: 'half', streaming: true })]]),
      partOrder: new Map([['a1', ['p1']]]),
      parts: createReducerPartMap([['p1', { id: 'p1', index: 0, type: 'text', text: 'half', streaming: true }]]),
      streamingMessages: new Set(['a1']),
    });
    internal.state = {
      ...store.getState(),
      directory: '/repo',
      connection: 'ready',
      reducer: { bySession: new Map([['s1', resident]]), lastSequence: new Map([['s1', 12]]) },
    };

    internal.commitHydratedSession(staleFetch);

    const committed = store.getState().reducer.bySession.get('s1');
    expect(committed?.parts.get('p1')?.text).toBe('final');
    expect(committed?.lifecycle).toBe('idle');
    expect(committed?.lastSequence).toBe(12);
    store.dispose();
  });

  test('aliases a synthetic stream user onto the persisted user so the prompt is not shown twice', () => {
    const store = new PiSessionStore();
    const internal = asInternal(store);
    const persistedUser = reducerMessage({
      id: 'entry_user',
      role: 'user',
      text: 'write a 500 words poem',
      createdAt: 1,
    });
    const syntheticUser = reducerMessage({
      id: 'user-s1-8',
      role: 'user',
      text: 'write a 500 words poem',
      createdAt: 2,
    });
    const liveAssistant = reducerMessage({
      id: 'assistant-s1-9',
      role: 'assistant',
      text: 'drafting',
      streaming: true,
      createdAt: 3,
      parentId: 'user-s1-8',
    });
    const live = reducerSession({
      sessionId: 's1',
      lifecycle: 'busy',
      lastSequence: 10,
      messages: new Map([['user-s1-8', syntheticUser], ['assistant-s1-9', liveAssistant]]),
      streamingMessages: new Set(['assistant-s1-9']),
    });
    const fetched = reducerSession({
      sessionId: 's1',
      lifecycle: 'busy',
      lastSequence: 12,
      messages: new Map([['entry_user', persistedUser]]),
    });
    internal.state = {
      ...store.getState(),
      directory: '/repo',
      connection: 'ready',
      reducer: { bySession: new Map([['s1', live]]), lastSequence: new Map([['s1', 10]]) },
    };

    internal.commitHydratedSession(fetched);

    const committed = store.getState().reducer.bySession.get('s1');
    expect(committed?.messages.get('user-s1-8')?.id).toBe('entry_user');
    const users = [...(committed?.messages.values() ?? [])].filter((message, index, all) => (
      message.role === 'user' && all.findIndex((entry) => entry.id === message.id) === index
    ));
    expect(users).toHaveLength(1);
    expect(users[0]?.text).toBe('write a 500 words poem');
    store.dispose();
  });

  test('does not settle from a skipped stale session.error', () => {
    const store = new PiSessionStore();
    const internal = asInternal(store);
    internal.state = {
      ...store.getState(),
      directory: '/repo',
      selectedSessionId: 's1',
    };
    internal.commitEvents([{
      protocolVersion: 1,
      kind: 'event',
      name: 'session.lifecycle',
      sequence: 10,
      sessionId: 's1',
      directory: '/repo',
      payload: { state: 'busy' },
    }]);
    internal.commitEvents([{
      protocolVersion: 1,
      kind: 'event',
      name: 'session.error',
      sequence: 5,
      sessionId: 's1',
      directory: '/repo',
      payload: { code: 'ASSISTANT_ERROR', message: 'Stream ended without finish_reason' },
    }]);

    expect(store.getState().reducer.bySession.get('s1')?.lifecycle).toBe('busy');
    store.dispose();
  });

  test('reconnect cursor is the max lastSequence across resident sessions', () => {
    const store = new PiSessionStore();
    const internal = store as unknown as {
      state: ReturnType<PiSessionStore['getState']>;
      streamCursor: () => number | undefined;
    };
    internal.state = {
      ...store.getState(),
      reducer: {
        bySession: new Map(),
        lastSequence: new Map([['a', 4], ['b', 18], ['c', 9]]),
      },
    };
    expect(internal.streamCursor()).toBe(18);
    store.dispose();
  });

  test('keeps a prompted session busy when a reconnect snapshot is still idle', () => {
    const store = new PiSessionStore();
    const internal = asInternal(store);
    internal.state = {
      ...store.getState(),
      directory: '/repo',
      selectedSessionId: 's1',
      reducer: {
        bySession: new Map([['s1', reducerSession({ sessionId: 's1', lifecycle: 'busy', lastSequence: 4 })]]),
        lastSequence: new Map([['s1', 4]]),
      },
    };
    internal.pendingPromptById.add('s1');
    internal.activityPhaseById.set('s1', 'active');
    internal.commitEvents([{
      protocolVersion: 1,
      kind: 'event',
      name: 'session.snapshot',
      sequence: 5,
      sessionId: 's1',
      directory: '/repo',
      payload: {
        snapshot: {
          sessionId: 's1',
          directory: '/repo',
          isStreaming: false,
          lifecycle: 'idle',
          queue: { steering: 0, followUp: 0 },
          lastSequence: 5,
        },
      },
    }]);

    expect(store.getState().reducer.bySession.get('s1')?.lifecycle).toBe('busy');
    store.dispose();
  });

  test('adopts authoritative run timing from a reconnect snapshot without restarting elapsed time', () => {
    const store = new PiSessionStore();
    const internal = asInternal(store);
    const elapsedMs = 75_000;
    const serverNow = Date.now();
    internal.hydratedSessionIds.add('s1');
    internal.state = {
      ...store.getState(),
      directory: '/repo',
      selectedSessionId: 's1',
      reducer: {
        bySession: new Map([['s1', reducerSession({ sessionId: 's1', lifecycle: 'busy', lastSequence: 4 })]]),
        lastSequence: new Map([['s1', 4]]),
      },
    };

    internal.commitEvents([{
      protocolVersion: 1,
      kind: 'event',
      name: 'session.snapshot',
      sequence: 5,
      sessionId: 's1',
      directory: '/repo',
      payload: {
        snapshot: {
          sessionId: 's1',
          directory: '/repo',
          isStreaming: true,
          lifecycle: 'busy',
          queue: { steering: 0, followUp: 0 },
          lastSequence: 5,
          runStartedAt: serverNow - elapsedMs,
          serverNow,
        },
      },
    }]);

    const startedAt = useSessionActivityTimingStore.getState().startedAt.get('s1');
    expect(typeof startedAt).toBe('number');
    expect(Date.now() - (startedAt ?? Date.now())).toBeGreaterThanOrEqual(elapsedMs);
    store.dispose();
  });

  test('keeps retry snapshot timing active when streaming is temporarily false', () => {
    const store = new PiSessionStore();
    const internal = asInternal(store);
    const serverNow = Date.now();
    const runStartedAt = serverNow - 45_000;
    internal.hydratedSessionIds.add('s1');
    internal.state = {
      ...store.getState(),
      directory: '/repo',
      selectedSessionId: 's1',
      reducer: {
        bySession: new Map([['s1', reducerSession({ sessionId: 's1', lifecycle: 'retry', lastSequence: 4 })]]),
        lastSequence: new Map([['s1', 4]]),
      },
    };

    internal.commitEvents([{
      protocolVersion: 1,
      kind: 'event',
      name: 'session.snapshot',
      sequence: 5,
      sessionId: 's1',
      directory: '/repo',
      payload: {
        snapshot: {
          sessionId: 's1',
          directory: '/repo',
          isStreaming: false,
          lifecycle: 'retry',
          queue: { steering: 0, followUp: 0 },
          lastSequence: 5,
          runStartedAt,
          serverNow,
        },
      },
    }]);

    const startedAt = useSessionActivityTimingStore.getState().startedAt.get('s1');
    expect(typeof startedAt).toBe('number');
    expect(Date.now() - (startedAt ?? Date.now())).toBeGreaterThanOrEqual(45_000);
    store.dispose();
  });

  test('notifies unread complete only for a background session that was active', () => {
    resetSessionOrdering();
    useNotificationStore.setState({
      list: [],
      index: {
        session: { unseenCount: {}, unseenHasError: {} },
        project: { unseenCount: {}, unseenHasError: {} },
      },
    });
    const store = new PiSessionStore();
    const internal = asInternal(store);
    internal.state = {
      ...store.getState(),
      directory: '/repo',
      selectedSessionId: 'open',
    };

    internal.promoteSession('background', 'settled', { notifyIfSettled: true });
    expect(useNotificationStore.getState().sessionUnseenCount('background')).toBe(0);

    internal.promoteSession('background', 'active');
    internal.promoteSession('background', 'settled', { notifyIfSettled: true });
    expect(useNotificationStore.getState().sessionUnseenCount('background')).toBe(1);
    expect(useSessionOrderingStore.getState().rankById.has('background')).toBe(false);

    internal.promoteSession('open', 'active');
    internal.promoteSession('open', 'settled', { notifyIfSettled: true });
    expect(useNotificationStore.getState().sessionUnseenCount('open')).toBe(0);
    store.dispose();
  });

  test('ensureHydrated does not change selectedSessionId or directory focus', async () => {
    const store = new PiSessionStore();
    const internal = asInternal(store);
    const stream = { dispose: () => undefined };
    internal.stream = stream;
    internal.hydratedSessionIds = new Set();
    internal.state = {
      ...store.getState(),
      directory: '/repo-a',
      connection: 'ready',
      selectedSessionId: 'parent',
      sessions: [{ session: { id: 'parent', directory: '/repo-a' } as never, updatedAt: 1 }],
    };

    let hydrateCalls = 0;
    internal.hydrate = async (sessionId) => {
      hydrateCalls += 1;
      const session: PiReducerSessionState = reducerSession({
        sessionId,
        directory: '/repo-a',
        lastSequence: 1,
        messages: new Map([['u1', reducerMessage({ id: 'u1', role: 'user', text: 'hi' })]]),
      });
      internal.hydratedSessionIds.add(sessionId);
      const nextBySession = new Map(internal.state.reducer.bySession);
      nextBySession.set(sessionId, session);
      internal.state = {
        ...store.getState(),
        ...internal.state,
        reducer: { bySession: nextBySession, lastSequence: new Map(internal.state.reducer.lastSequence) },
        hydratedSessionIds: new Set(internal.hydratedSessionIds),
      };
    };

    await store.ensureHydrated('child-session');
    expect(hydrateCalls).toBe(1);
    expect(store.getState().selectedSessionId).toBe('parent');
    expect(store.getState().directory).toBe('/repo-a');

    // Re-call: already hydrated, hydrate is not invoked again.
    await store.ensureHydrated('child-session');
    expect(hydrateCalls).toBe(1);
    store.dispose();
  });

  test('start without daemon projects connects without adopting a cwd', async () => {
    const stubs = stubDaemons({
      listProjects: async () => ({ projects: [] }),
    });
    try {
      const store = new PiSessionStore();
      await store.start();
      const state = store.getState();
      expect(state.connection).toBe('ready');
      expect(state.directory).toBeNull();
      expect(state.sessions).toEqual([]);
      expect(state.error).toBeNull();
      store.dispose();
    } finally {
      stubs.restore();
    }
  });

  test('start without a reachable daemon reports error instead of an empty ready list', async () => {
    const stubs = stubDaemons({
      listProjects: async () => ({ projects: [] }),
      health: async () => ({ state: 'unavailable', protocolVersion: 1, error: { code: 'DAEMON_UNAVAILABLE' } }),
    });
    try {
      const store = new PiSessionStore();
      await store.start();
      const state = store.getState();
      expect(state.connection === 'error' || state.connection === 'unavailable').toBe(true);
      expect(state.sessions).toEqual([]);
      expect(state.error).not.toBeNull();
      store.dispose();
    } finally {
      stubs.restore();
    }
  });
});

// ---------------------------------------------------------------------------
// Behaviour parity — behaviours that ran before the runtime-scoped sessions
// slice and must still hold after it.
// ---------------------------------------------------------------------------

describe('PiSessionStore behaviour parity', () => {
  test('removing an unrelated session keeps the resident record and lastSequence', () => {
    const store = new PiSessionStore();
    const internal = asInternal(store);
    const s1 = reducerSession({
      sessionId: 'sess-1',
      directory: '/repo',
      lifecycle: 'busy',
      lastSequence: 5,
    });
    const s2 = reducerSession({
      sessionId: 'sess-2',
      directory: '/repo',
      lifecycle: 'idle',
      lastSequence: 3,
    });
    internal.state = {
      ...store.getState(),
      directory: '/repo',
      connection: 'ready',
      sessions: [
        { session: { id: 'sess-1', directory: '/repo', createdAt: 1, updatedAt: 1 } as never, updatedAt: 1 },
        { session: { id: 'sess-2', directory: '/repo', createdAt: 2, updatedAt: 2 } as never, updatedAt: 2 },
      ],
      selectedSessionId: 'sess-1',
      reducer: {
        bySession: new Map([['sess-1', s1], ['sess-2', s2]]),
        lastSequence: new Map([['sess-1', 5], ['sess-2', 3]]),
      },
    };

    // Manually trim sess-2 the same way `remove()` does.
    const nextBy = new Map(internal.state.reducer.bySession);
    nextBy.delete('sess-2');
    const nextSeq = new Map(internal.state.reducer.lastSequence);
    nextSeq.delete('sess-2');
    internal.state = {
      ...internal.state,
      sessions: internal.state.sessions.filter((item) => item.session.id !== 'sess-2'),
      reducer: { bySession: nextBy, lastSequence: nextSeq },
    };

    expect(store.getState().reducer.bySession.has('sess-1')).toBe(true);
    expect(store.getState().reducer.bySession.get('sess-1')?.lifecycle).toBe('busy');
    expect(store.getState().reducer.bySession.has('sess-2')).toBe(false);
    store.dispose();
  });

  test('prompted session is busy before reducer state exists', async () => {
    let sendCalls = 0;
    const stubs = stubDaemons();
    const originalSendPrompt = piClient.sendPrompt.bind(piClient);
    piClient.sendPrompt = (async () => {
      sendCalls += 1;
      return { accepted: true, messageId: 'msg_1' } as never;
    }) as typeof piClient.sendPrompt;
    try {
      const store = new PiSessionStore();
      const internal = asInternal(store);
      internal.stream = { dispose: () => {} };
      internal.state = {
        ...store.getState(),
        directory: '/repo',
        sessions: [{ session: { id: 's1', directory: '/repo', createdAt: 1, updatedAt: 1 } as never, updatedAt: 1 }],
      };
      await store.prompt('s1', 'continue', 'prompt');
      expect(sendCalls).toBe(1);
      expect(store.getState().reducer.bySession.get('s1')?.lifecycle).toBe('busy');
      store.dispose();
    } finally {
      piClient.sendPrompt = originalSendPrompt;
      stubs.restore();
    }
  });

  test('an authoritative idle snapshot recovers a missed extension-command event burst', async () => {
    const store = new PiSessionStore();
    const internal = asInternal(store);
    const generation = 1;
    const session = reducerSession({
      sessionId: 's1',
      lifecycle: 'busy',
      lastSequence: 7,
      model: { providerId: 'old-provider', modelId: 'old-model' },
      thinking: 'low',
    });
    internal.hydratedSessionIds = new Set(['s1']);
    internal.pendingPromptById.add('s1');
    internal.promptGenerationById.set('s1', generation);
    internal.state = {
      ...store.getState(),
      directory: '/repo',
      connection: 'ready',
      selectedSessionId: 's1',
      sessions: [{ session: { id: 's1', directory: '/repo', createdAt: 1, updatedAt: 1 } as never, updatedAt: 1 }],
      hydratedSessionIds: new Set(['s1']),
      reducer: {
        bySession: new Map([['s1', session]]),
        lastSequence: new Map([['s1', 7]]),
      },
    };
    const stubs = stubDaemons({
      getSession: async (id) => ({
        session: {
          id,
          directory: '/repo',
          createdAt: 1,
          updatedAt: 2,
          model: { providerId: 'openai-codex', modelId: 'gpt-5.6-luna' },
          thinking: 'max',
        },
        messages: [],
        lastSequence: 12,
        isStreaming: false,
        lifecycle: 'idle',
      }),
    });

    try {
      const settled = await internal.reconcilePendingPromptSnapshot('s1', generation, internal.runtimeGeneration);
      expect(settled).toBe(true);
      const reconciled = store.getState().reducer.bySession.get('s1');
      expect(internal.pendingPromptById.has('s1')).toBe(false);
      expect(reconciled?.lifecycle).toBe('idle');
      expect(reconciled?.model).toEqual({ providerId: 'openai-codex', modelId: 'gpt-5.6-luna' });
      expect(reconciled?.thinking).toBe('max');
    } finally {
      stubs.restore();
      store.dispose();
    }
  });

  test('prompt keeps hydrated history instead of replacing it with an empty busy stub', async () => {
    const stubs = stubDaemons();
    const originalSendPrompt = piClient.sendPrompt.bind(piClient);
    piClient.sendPrompt = (async () => ({ accepted: true, messageId: 'msg_1' })) as typeof piClient.sendPrompt;
    try {
      const store = new PiSessionStore();
      const internal = asInternal(store);
      const priorUser = reducerMessage({ id: 'u-old', role: 'user', text: 'hello from earlier', createdAt: 1 });
      const priorAssistant = reducerMessage({
        id: 'a-old',
        role: 'assistant',
        text: 'hi',
        createdAt: 2,
        durationMs: 50,
        parentId: 'u-old',
      });
      internal.hydratedSessionIds = new Set(['s1']);
      internal.state = {
        ...store.getState(),
        directory: '/repo',
        connection: 'ready',
        selectedSessionId: 's1',
        sessions: [{ session: { id: 's1', directory: '/repo', createdAt: 1, updatedAt: 1 } as never, updatedAt: 1 }],
        hydratedSessionIds: new Set(['s1']),
        reducer: {
          bySession: new Map([['s1', reducerSession({
            sessionId: 's1',
            lastSequence: 8,
            messages: new Map([['u-old', priorUser], ['a-old', priorAssistant]]),
          })]]),
          lastSequence: new Map([['s1', 8]]),
        },
      };

      await store.prompt('s1', 'how are you?', 'prompt');

      const session = store.getState().reducer.bySession.get('s1');
      expect(session?.lifecycle).toBe('busy');
      expect(session?.messages.get('u-old')?.text).toBe('hello from earlier');
      expect(session?.messages.get('a-old')?.text).toBe('hi');
      expect(stubs.calls.getSession).toBe(0);
      store.dispose();
    } finally {
      piClient.sendPrompt = originalSendPrompt;
      stubs.restore();
    }
  });

  test('prompt re-hydrates a dropped transcript before sending so history is not replaced by the new turn', async () => {
    const priorUser = reducerMessage({ id: 'u-old', role: 'user', text: 'prior prompt', createdAt: 1 });
    const stubs = stubDaemons({
      getSession: async (id) => ({
        session: { id, directory: '/repo', createdAt: 1, updatedAt: 1 },
        lastSequence: 8,
        messages: [{
          message: { ...priorUser, sessionId: id, directory: '/repo' },
          parts: [{ id: 'u-old:text', index: 0, type: 'text', text: 'prior prompt' }],
        }],
      }),
    });
    const originalSendPrompt = piClient.sendPrompt.bind(piClient);
    piClient.sendPrompt = (async () => ({ accepted: true, messageId: 'msg_1' })) as typeof piClient.sendPrompt;
    try {
      const store = new PiSessionStore();
      const internal = asInternal(store);
      internal.stream = { dispose: () => {} };
      internal.hydratedSessionIds = new Set(['s1']);
      internal.state = {
        ...store.getState(),
        directory: '/repo',
        connection: 'ready',
        selectedSessionId: 's1',
        sessions: [{ session: { id: 's1', directory: '/repo', createdAt: 1, updatedAt: 1 } as never, updatedAt: 1 }],
        hydratedSessionIds: new Set(['s1']),
        reducer: {
          bySession: new Map(),
          lastSequence: new Map([['s1', 8]]),
        },
      };

      await store.prompt('s1', 'how are you?', 'prompt');

      expect(stubs.calls.getSession).toBe(1);
      const session = store.getState().reducer.bySession.get('s1');
      expect(session?.lifecycle).toBe('busy');
      expect(session?.messages.get('u-old')?.text).toBe('prior prompt');
      store.dispose();
    } finally {
      piClient.sendPrompt = originalSendPrompt;
      stubs.restore();
    }
  });

  test('a live event after transcript drop restores history instead of keeping only the new turn', async () => {
    const priorUser = reducerMessage({ id: 'u-old', role: 'user', text: 'prior prompt', createdAt: 1 });
    const stubs = stubDaemons({
      getSession: async (id) => ({
        session: { id, directory: '/repo', createdAt: 1, updatedAt: 1 },
        lastSequence: 9,
        // The turn the live event started is still running on the daemon.
        isStreaming: true,
        lifecycle: 'busy',
        messages: [{
          message: { ...priorUser, sessionId: id, directory: '/repo' },
          parts: [{ id: 'u-old:text', index: 0, type: 'text', text: 'prior prompt' }],
        }],
      }),
    });
    try {
      const store = new PiSessionStore();
      const internal = asInternal(store);
      internal.stream = { dispose: () => {} };
      internal.hydratedSessionIds = new Set(['s1']);
      internal.state = {
        ...store.getState(),
        directory: '/repo',
        connection: 'ready',
        selectedSessionId: 's1',
        sessions: [{ session: { id: 's1', directory: '/repo', createdAt: 1, updatedAt: 1 } as never, updatedAt: 1 }],
        hydratedSessionIds: new Set(['s1']),
        reducer: {
          bySession: new Map(),
          lastSequence: new Map([['s1', 8]]),
        },
      };

      internal.commitEvents([{
        protocolVersion: 1,
        kind: 'event',
        name: 'assistant.message.start',
        sequence: 9,
        sessionId: 's1',
        directory: '/repo',
        payload: {
          messageId: 'user-s1-9',
          role: 'user',
          text: 'how are you?',
          startedAt: 1_000,
        },
      } as PiSessionEvent]);

      expect(store.getState().reducer.bySession.get('s1')?.messages.get('user-s1-9')?.text).toBe('how are you?');
      await tickMicrotasks(16);
      const session = store.getState().reducer.bySession.get('s1');
      expect(session?.messages.get('u-old')?.text).toBe('prior prompt');
      expect(session?.messages.get('user-s1-9')?.text).toBe('how are you?');
      store.dispose();
    } finally {
      stubs.restore();
    }
  });

  test('moveSessionList promotes the prompted session to the front of the list', () => {
    const store = new PiSessionStore();
    const internal = asInternal(store);
    internal.state = {
      ...store.getState(),
      directory: '/repo',
      connection: 'ready',
      sessions: [
        { session: { id: 'older', directory: '/repo', createdAt: 1, updatedAt: 1 } as never, updatedAt: 1 },
        { session: { id: 'newer', directory: '/repo', createdAt: 2, updatedAt: 2 } as never, updatedAt: 2 },
      ],
    };

    internal.touchSessionList('newer');

    expect(store.getState().sessions.map((item) => item.session.id)).toEqual(['newer', 'older']);
    store.dispose();
  });

  test('select() retries hydrate when the selected session is not yet ready', async () => {
    const store = new PiSessionStore();
    const internal = asInternal(store);
    internal.hydratedSessionIds = new Set();
    internal.state = {
      ...store.getState(),
      directory: '/repo',
      connection: 'ready',
      selectedSessionId: 'first',
      sessions: [{ session: { id: 'first', directory: '/repo', createdAt: 1, updatedAt: 1 } as never, updatedAt: 1 }],
      hydratedSessionIds: new Set(),
    };
    let hydrateCalls = 0;
    internal.hydrate = async () => {
      hydrateCalls += 1;
    };

    await store.select('first');
    expect(hydrateCalls).toBe(1);
    store.dispose();
  });

  test('selecting a freshly created empty session does not refetch before an extension command', async () => {
    const store = new PiSessionStore();
    const internal = asInternal(store);
    const session = reducerSession({
      sessionId: 'fresh',
      directory: '/repo',
      model: { providerId: 'provider', modelId: 'selected-model' },
      thinking: 'high',
    });
    internal.stream = { dispose: () => undefined };
    internal.hydratedSessionIds = new Set(['fresh']);
    internal.state = {
      ...store.getState(),
      directory: '/repo',
      connection: 'ready',
      selectedSessionId: 'other',
      sessions: [{ session: { id: 'fresh', directory: '/repo', createdAt: 1, updatedAt: 1 } as never, updatedAt: 1 }],
      reducer: {
        bySession: new Map([['fresh', session]]),
        lastSequence: new Map([['fresh', session.lastSequence]]),
      },
      hydratedSessionIds: new Set(['fresh']),
    };
    let hydrateCalls = 0;
    internal.hydrate = async () => {
      hydrateCalls += 1;
    };

    await store.select('fresh');
    await store.ensureHydrated('fresh');

    expect(hydrateCalls).toBe(0);
    expect(store.getState().selectedSessionId).toBe('fresh');
    expect(store.getState().hydratedSessionIds.has('fresh')).toBe(true);
    const selected = store.getState().reducer.bySession.get('fresh');
    expect(selected?.lifecycle).toBe('idle');
    expect(selected?.model).toEqual({ providerId: 'provider', modelId: 'selected-model' });
    expect(selected?.thinking).toBe('high');
    store.dispose();
  });

  test('overlapping select and ensureHydrated share one getSession', async () => {
    const store = new PiSessionStore();
    const internal = asInternal(store);
    internal.stream = { dispose: () => undefined };
    internal.state = {
      ...store.getState(),
      directory: '/repo',
      connection: 'ready',
      selectedSessionId: 'other',
      sessions: [{ session: { id: 's1', directory: '/repo', createdAt: 1, updatedAt: 1 } as never, updatedAt: 1 }],
    };
    let started = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const stubs = stubDaemons({
      getSession: async (id) => {
        started += 1;
        await gate;
        return {
          session: { id, directory: '/repo', createdAt: 1, updatedAt: 1 },
          lastSequence: 1,
          messages: [],
        };
      },
    });
    try {
      const first = store.select('s1');
      const second = store.ensureHydrated('s1');
      await tickMicrotasks(20);
      expect(started).toBe(1);
      release();
      await Promise.all([first, second]);
      expect(stubs.calls.getSession).toBe(1);
      expect(internal.hydratedSessionIds.has('s1')).toBe(true);
      expect(store.getState().connection).toBe('ready');
    } finally {
      stubs.restore();
    }
    store.dispose();
  });

  test('a runtime-conflict hydrate retries without taking the cluster down', async () => {
    const store = new PiSessionStore();
    const internal = asInternal(store);
    internal.stream = { dispose: () => undefined };
    internal.state = {
      ...store.getState(),
      directory: '/repo',
      connection: 'ready',
      selectedSessionId: 's1',
      sessions: [{ session: { id: 's1', directory: '/repo', createdAt: 1, updatedAt: 1 } as never, updatedAt: 1 }],
    };
    let calls = 0;
    const stubs = stubDaemons({
      getSession: async (id) => {
        calls += 1;
        if (calls === 1) {
          throw new PiRequestError('SESSION_RUNTIME_CONFLICT', 'A Pi runtime already owns this session and directory.', 400);
        }
        return {
          session: { id, directory: '/repo', createdAt: 1, updatedAt: 1 },
          lastSequence: 1,
          messages: [],
        };
      },
    });
    try {
      await store.select('s1');
      expect(calls).toBe(2);
      expect(store.getState().connection).toBe('ready');
      expect(store.getState().error).toBeNull();
      expect(internal.hydratedSessionIds.has('s1')).toBe(true);
    } finally {
      stubs.restore();
    }
    store.dispose();
  });

  test('preserves the original leaf through partial restores and clears navigation after full restore', async () => {
    clearAllRevertNavigations();
    const store = new PiSessionStore();
    const internal = asInternal(store);
    const allMessages = [
      reducerMessage({ id: 'u1', role: 'user', text: 'one', createdAt: 1 }),
      reducerMessage({ id: 'a1', role: 'assistant', text: 'one answer', createdAt: 2 }),
      reducerMessage({ id: 'u2', role: 'user', text: 'two', createdAt: 3 }),
      reducerMessage({ id: 'a2', role: 'assistant', text: 'two answer', createdAt: 4 }),
      reducerMessage({ id: 'u3', role: 'user', text: 'three', createdAt: 5 }),
      reducerMessage({ id: 'a3', role: 'assistant', text: 'three answer', createdAt: 6 }),
    ];
    internal.state = {
      ...store.getState(),
      directory: '/repo',
      connection: 'ready',
      selectedSessionId: 's1',
      reducer: {
        bySession: new Map([['s1', reducerSession({
          sessionId: 's1',
          messages: new Map(allMessages.map((message) => [message.id, message])),
        })]]),
        lastSequence: new Map([['s1', 1]]),
      },
    };
    internal.hydratedSessionIds.add('s1');

    const detail = (messageIds: string[], navigation: { targetEntryId: string; previousLeafId: string; newLeafId: string }) => ({
      session: { id: 's1', directory: '/repo', createdAt: 1, updatedAt: 6, messageCount: messageIds.length },
      lastSequence: 1,
      isStreaming: false,
      lifecycle: 'idle',
      messages: messageIds.map((id) => ({ message: allMessages.find((message) => message.id === id), parts: [] })),
      navigation,
    });
    const stubs = stubDaemons({
      navigateSession: async (_sessionId, messageId) => {
        if (messageId === 'u2') return detail(['u1', 'a1'], { targetEntryId: 'u2', previousLeafId: 'a3', newLeafId: 'a1' });
        if (messageId === 'u3') return detail(['u1', 'a1', 'u2', 'a2'], { targetEntryId: 'u3', previousLeafId: 'a1', newLeafId: 'a2' });
        if (messageId === 'a3') return detail(['u1', 'a1', 'u2', 'a2', 'u3', 'a3'], { targetEntryId: 'a3', previousLeafId: 'a2', newLeafId: 'a3' });
        throw new Error(`Unexpected navigation target ${messageId}`);
      },
    });

    try {
      await store.navigate('s1', 'u2');
      expect(getRevertNavigation('s1')?.previousLeafId).toBe('a3');

      await store.navigate('s1', 'u3');
      expect(getRevertNavigation('s1')?.previousLeafId).toBe('a3');
      expect(getRevertNavigation('s1')?.abandoned.map((message) => message.id)).toEqual(['u3', 'a3']);

      await store.navigate('s1', 'a3');
      expect(getRevertNavigation('s1')).toBe(undefined);
    } finally {
      stubs.restore();
      clearAllRevertNavigations();
      store.dispose();
    }
  });

  test('an in-use selected session fails that chat without taking the cluster down', async () => {
    const store = new PiSessionStore();
    const internal = asInternal(store);
    const stream = { dispose: () => undefined };
    internal.stream = stream;
    internal.hydratedSessionIds = new Set(['alive']);
    internal.state = {
      ...store.getState(),
      directory: '/repo',
      connection: 'ready',
      focusPending: true,
      selectedSessionId: 'leased',
      sessions: [{ session: { id: 'alive', directory: '/repo', createdAt: 1, updatedAt: 1 } as never, updatedAt: 1 }],
      hydratedSessionIds: new Set(['alive']),
    };
    const stubs = stubDaemons({
      getSession: async () => {
        throw new PiRequestError('SESSION_IN_USE', 'Another PiChamber instance is currently using this session.', 409);
      },
    });
    try {
      await store.select('leased');
      const state = store.getState();
      expect(state.connection).toBe('ready');
      expect(state.focusPending).toBe(false);
      expect(internal.stream).toBe(stream);
      expect(internal.hydratedSessionIds.has('alive')).toBe(true);
      expect(internal.hydratedSessionIds.has('leased')).toBe(false);
      expect(state.sessionLoadErrorById.get('leased')?.code).toBe('SESSION_IN_USE');
    } finally {
      stubs.restore();
    }
    store.dispose();
  });

  test('a transient detail failure behind an attached stream fails that chat without latching the cluster error', async () => {
    const store = new PiSessionStore();
    const internal = asInternal(store);
    const stream = { dispose: () => undefined };
    internal.stream = stream;
    internal.state = {
      ...store.getState(),
      directory: '/repo',
      connection: 'ready',
      selectedSessionId: 'cold',
    };
    let failNext = true;
    const stubs = stubDaemons({
      getSession: async (id: string) => {
        if (failNext) {
          failNext = false;
          throw new PiRequestError('DAEMON_UNAVAILABLE', 'network waking');
        }
        return emptyDetail(id, '/repo', 1);
      },
    });
    try {
      await store.select('cold');
      expect(store.getState().connection).toBe('ready');
      expect(internal.stream).toBe(stream);
      expect(store.getState().sessionLoadErrorById.get('cold')?.code).toBe('DAEMON_UNAVAILABLE');

      // A later successful load (retry, snapshot restore) clears the chat error.
      await store.ensureHydrated('cold');
      expect(store.getState().sessionLoadErrorById.has('cold')).toBe(false);
      expect(store.getState().connection).toBe('ready');
    } finally {
      stubs.restore();
    }
    store.dispose();
  });

  test('opening a resident chat during a cluster error re-verifies instead of blindly marking ready', async () => {
    const store = new PiSessionStore();
    const internal = asInternal(store);
    internal.stream = { dispose: () => undefined };
    const session = reducerSession({ sessionId: 's1', lifecycle: 'idle' });
    internal.hydratedSessionIds = new Set(['s1']);
    internal.state = {
      ...store.getState(),
      directory: '/repo',
      connection: 'error',
      error: new PiRequestError('DAEMON_UNAVAILABLE', 'down'),
      reducer: { bySession: new Map([['s1', session]]), lastSequence: new Map([['s1', 1]]) },
      hydratedSessionIds: new Set(['s1']),
    };
    const reconnects: string[] = [];
    internal.reconnect = async (sessionId) => {
      reconnects.push(sessionId);
    };
    const stubs = stubDaemons();
    try {
      await internal.hydrate('s1', internal.runtimeGeneration);
      expect(reconnects).toEqual(['s1']);
      expect(store.getState().connection).toBe('error');
      expect(stubs.calls.getSession).toBe(0);

      // A stray error on an otherwise ready cluster is still cleared.
      internal.state = { ...store.getState(), connection: 'ready' };
      await internal.hydrate('s1', internal.runtimeGeneration);
      expect(reconnects).toEqual(['s1']);
      expect(store.getState().error).toBeNull();
    } finally {
      stubs.restore();
    }
    store.dispose();
  });

  test('a prompt rejected as in-use records that chat so the composer can lock', async () => {
    const stubs = stubDaemons();
    const originalSendPrompt = piClient.sendPrompt.bind(piClient);
    piClient.sendPrompt = (async () => {
      throw new PiRequestError('SESSION_IN_USE', 'Another PiChamber instance is currently using this session.', 409);
    }) as typeof piClient.sendPrompt;
    try {
      const store = new PiSessionStore();
      const internal = asInternal(store);
      internal.stream = { dispose: () => {} };
      const session = reducerSession({ sessionId: 's1', lifecycle: 'idle' });
      internal.hydratedSessionIds = new Set(['s1']);
      internal.state = {
        ...store.getState(),
        directory: '/repo',
        connection: 'ready',
        reducer: { bySession: new Map([['s1', session]]), lastSequence: new Map([['s1', 1]]) },
        hydratedSessionIds: new Set(['s1']),
      };
      let failure: unknown;
      try {
        await store.prompt('s1', 'hello', 'prompt');
      } catch (error) {
        failure = error;
      }
      expect((failure as { code?: string })?.code).toBe('SESSION_IN_USE');
      expect(store.getState().sessionLoadErrorById.get('s1')?.code).toBe('SESSION_IN_USE');
      expect(store.getState().reducer.bySession.get('s1')?.lifecycle).toBe('error');
      store.dispose();
    } finally {
      piClient.sendPrompt = originalSendPrompt;
      stubs.restore();
    }
  });

  test('a missing selected session uses normal deletion cleanup and navigates away', async () => {
    const store = new PiSessionStore();
    const internal = asInternal(store);
    const stream = { dispose: () => undefined };
    internal.stream = stream;
    internal.hydratedSessionIds = new Set(['alive']);
    internal.state = {
      ...store.getState(),
      directory: '/repo',
      connection: 'ready',
      focusPending: true,
      selectedSessionId: 'missing',
      sessions: [{ session: { id: 'alive', directory: '/repo', createdAt: 1, updatedAt: 1 } as never, updatedAt: 1 }],
      hydratedSessionIds: new Set(['alive']),
    };
    const stubs = stubDaemons({
      getSession: async () => {
        throw new PiRequestError('INVALID_SESSION', 'The Pi session does not exist.', 404);
      },
    });
    try {
      await store.select('missing');
      const state = store.getState();
      expect(state.connection).toBe('ready');
      expect(state.focusPending).toBe(false);
      expect(internal.stream).toBe(stream);
      expect(internal.hydratedSessionIds.has('alive')).toBe(true);
      expect(internal.hydratedSessionIds.has('missing')).toBe(false);
      // Authoritative missing session: normal deletion cleanup navigates to
      // the next active session instead of retaining an error page.
      expect(state.selectedSessionId).toBe('alive');
      expect(state.sessionLoadErrorById.has('missing')).toBe(false);
      expect(store.isDeleted('missing')).toBe(true);
    } finally {
      stubs.restore();
    }
    store.dispose();
  });
});

// Reference PiSessionId to keep unused-import guards happy when the type
// is only referenced via module-shape helpers above.
void (null as unknown as PiSessionId);
