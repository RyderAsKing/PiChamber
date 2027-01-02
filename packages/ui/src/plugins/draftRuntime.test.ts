import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { create } from 'zustand';

import type { PiComposerControl, PiSessionCreateInput, PiSessionEvent } from '@/lib/pi/protocol';

// Everything the draft runtime talks to is a fake: the Pi client, the
// shared session store's draft-event feed, health, and the composer config.

type DraftListener = { onEvent: (event: PiSessionEvent) => void; onReset: () => void };
const listeners = new Set<DraftListener>();
const calls: Array<[string, unknown]> = [];
const runDirectories: Array<string | undefined> = [];
let capabilities = ['sessions.discardDraft'];
let healthState = 'ready';
// Controls of created sessions in the (fake) shared session store.
const sessionControls = new Map<string, Map<string, PiComposerControl>>();
let createImpl: (input: PiSessionCreateInput) => Promise<unknown>;
let runImpl: (input: { sessionId: string; id: string; value?: unknown }) => Promise<{ ran: boolean }> = async () => ({ ran: true });
let modelImpl: () => Promise<void> = async () => {};
const toasts: string[] = [];

const mode = (value: string): PiComposerControl => ({
  id: 'mode',
  kind: 'cycle',
  label: 'Mode',
  value,
  options: [
    { value: 'economy', label: 'Economy', command: 'economy' },
    { value: 'balance', label: 'Balance', command: 'balance' },
  ],
});

const detail = (id: string, controls: PiComposerControl[] = [mode('economy')]) => ({
  session: { id, directory: '/work', createdAt: 1, updatedAt: 1, model: { providerId: 'p', modelId: 'm1' }, thinking: 'low' },
  messages: [],
  lastSequence: 5,
  extensionControls: controls,
});

mock.module('@/lib/pi/client', () => ({
  piClient: {
    createSession: (input: PiSessionCreateInput) => {
      calls.push(['create', input]);
      return createImpl(input);
    },
    discardDraftSession: async (sessionId: string) => {
      calls.push(['discard', sessionId]);
      return true;
    },
    setSessionModel: async (input: unknown) => {
      calls.push(['model', input]);
      return modelImpl();
    },
    setSessionThinking: async (input: unknown) => {
      calls.push(['thinking', input]);
    },
    runExtensionControl: async (input: { sessionId: string; id: string; value?: unknown }, scope?: { directory?: string }) => {
      calls.push(['run', input]);
      runDirectories.push(scope?.directory);
      return runImpl(input);
    },
  },
}));
mock.module('@/lib/pi/transport', () => ({
  fetchPiRuntimeHealth: async () => (healthState === 'ready'
    ? { state: 'ready', protocolVersion: 1, capabilities }
    : { state: healthState, capabilities: [] }),
}));
mock.module('@/apps/pi-session-store', () => ({
  getPiSessionStore: () => ({
    getState: () => ({
      directory: '/work',
      reducer: { bySession: new Map([...sessionControls].map(([id, controls]) => [id, { extensionControls: controls }])) },
    }),
    subscribeDraftEvents: (listener: DraftListener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  }),
}));
mock.module('@/lib/runtime-switch', () => ({ getRuntimeKey: () => 'runtime-1' }));
mock.module('@/lib/pi/tab-client-id', () => ({ getTabClientId: () => 'tab-1' }));
mock.module('@/components/ui', () => ({ toast: { error: (message: string) => toasts.push(message) } }));

interface FakeConfig {
  currentProviderId: string;
  currentModelId: string;
  currentVariant: string | undefined;
  providers: Array<{ id: string; models: Array<{ id: string }> }>;
  selectModel: (providerId: string, modelId: string) => void;
  setCurrentVariant: (variant: string | undefined) => void;
  getCurrentModelVariants: () => string[];
}
// m3 thinks only at max, as some models do.
const VARIANTS: Record<string, string[]> = { m1: ['off', 'low', 'high'], m2: ['off', 'low', 'high'], m3: ['max'] };
const useFakeConfig = create<FakeConfig>((set, get) => ({
  currentProviderId: 'p',
  currentModelId: 'm1',
  currentVariant: 'low',
  providers: [{ id: 'p', models: [{ id: 'm1' }, { id: 'm2' }, { id: 'm3' }] }],
  selectModel: (currentProviderId, currentModelId) => set({ currentProviderId, currentModelId }),
  setCurrentVariant: (variant) => set({ currentVariant: variant }),
  getCurrentModelVariants: () => VARIANTS[get().currentModelId] ?? [],
}));
mock.module('@/stores/useConfigStore', () => ({ useConfigStore: useFakeConfig }));

const useFakeSessionUi = create(() => ({
  newSessionDraft: { open: false, id: '', directoryOverride: null as string | null },
  currentSessionId: null as string | null,
  sendingNewSessionDraftId: null as string | null,
}));
mock.module('@/sync/session-ui-store', () => ({ useSessionUIStore: useFakeSessionUi }));
mock.module('@/sync/pi-session-context', () => ({
  usePiSessionSnapshot: (select: (state: unknown) => unknown) => select({ directory: '/work' }),
}));

const { mountHook } = await import('@/test-kit/page');
const { useDraftRuntime } = await import('./useDraftRuntime');
const runtime = await import('./draftRuntime');
const {
  applyDraftControlPicks,
  consumeDraftRuntime,
  draftRuntimeTargetOf,
  ensureDraftRuntime,
  pickDraftControl,
  releaseDraftRuntime,
  resetDraftRuntimeForTests,
  settleDraftPicks,
} = runtime;
const { useDraftRuntimeStore } = await import('./draftRuntimeState');

const entry = () => useDraftRuntimeStore.getState().entry;
/** The clicks the composer still draws. */
const drawn = () => Object.fromEntries(Object.entries(useDraftRuntimeStore.getState().picks?.values ?? {}).filter(([, pick]) => !pick.settled));
const target = { draftId: 'draft-1', directory: '/work' };
const event = (name: string, payload: unknown, sessionId = 'pi-draft'): PiSessionEvent => ({
  protocolVersion: 1,
  kind: 'event',
  name,
  sequence: 9,
  sessionId,
  directory: '/work',
  payload,
  draft: true,
} as unknown as PiSessionEvent);
const emit = (value: PiSessionEvent) => {
  for (const listener of listeners) listener.onEvent(value);
};
const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  resetDraftRuntimeForTests();
  calls.length = 0;
  runDirectories.length = 0;
  toasts.length = 0;
  capabilities = ['sessions.discardDraft'];
  healthState = 'ready';
  sessionControls.clear();
  modelImpl = async () => {};
  createImpl = async () => detail('pi-draft');
  runImpl = async () => ({ ran: true });
  useFakeConfig.setState({ currentProviderId: 'p', currentModelId: 'm1', currentVariant: 'low' });
});

describe('draftRuntimeTargetOf', () => {
  const draft = { open: true, id: 'draft-1', directoryOverride: null };

  test('starts one for an open draft in its folder or the current one', () => {
    expect(draftRuntimeTargetOf(draft, '/work')).toEqual({ draftId: 'draft-1', directory: '/work' });
    expect(draftRuntimeTargetOf({ ...draft, directoryOverride: '/other' }, '/work')).toEqual({ draftId: 'draft-1', directory: '/other' });
  });

  test('none for a closed draft or a worktree or branch still to make', () => {
    expect(draftRuntimeTargetOf({ ...draft, open: false }, '/work')).toBeNull();
    expect(draftRuntimeTargetOf({ ...draft, worktreeIntent: {} as never }, '/work')).toBeNull();
    expect(draftRuntimeTargetOf({ ...draft, branchIntent: {} as never }, '/work')).toBeNull();
    expect(draftRuntimeTargetOf(draft, null)).toBeNull();
  });
});

describe('draft runtime', () => {
  test('starts a draft session with the composer\'s model and keeps its controls', async () => {
    await ensureDraftRuntime(target);
    expect(calls[0]).toEqual(['create', { cwd: '/work', draft: true, model: { providerId: 'p', modelId: 'm1' }, thinking: 'low' }]);
    expect(entry()).toMatchObject({ status: 'ready', sessionId: 'pi-draft', controls: [mode('economy')] });
    await ensureDraftRuntime(target);
    expect(calls.filter(([name]) => name === 'create')).toHaveLength(1);
  });

  test('a server without draft sessions is never asked to start one, until the server or daemon changes', async () => {
    capabilities = [];
    await ensureDraftRuntime(target);
    expect(calls).toEqual([]);
    expect(entry()).toMatchObject({ status: 'failed', unsupported: true });
    await ensureDraftRuntime({ draftId: 'draft-2', directory: '/work' });
    expect(calls).toEqual([]);

    for (const listener of listeners) listener.onReset();
    expect(entry()?.unsupported).toBe(false);
    capabilities = ['sessions.discardDraft'];
    await ensureDraftRuntime({ draftId: 'draft-2', directory: '/work' });
    expect(entry()).toMatchObject({ status: 'ready', sessionId: 'pi-draft' });
  });

  test('an unreachable daemon is a failure to retry, not a server without draft sessions', async () => {
    healthState = 'unavailable';
    await ensureDraftRuntime(target);
    expect(entry()).toMatchObject({ status: 'failed' });
    expect(entry()?.unsupported).toBeFalsy();
  });

  test('releasing discards it, and a start that lands after release is discarded too', async () => {
    await ensureDraftRuntime(target);
    releaseDraftRuntime();
    expect(calls.at(-1)).toEqual(['discard', 'pi-draft']);
    expect(entry()).toBeNull();

    const pending = deferred<unknown>();
    createImpl = () => pending.promise;
    const started = ensureDraftRuntime(target);
    await settle();
    releaseDraftRuntime();
    pending.resolve(detail('pi-late'));
    await started;
    expect(calls.at(-1)).toEqual(['discard', 'pi-late']);
    expect(entry()).toBeNull();
  });

  test('a failed start is reported as failed, not as a draft without controls', async () => {
    createImpl = async () => {
      throw new Error('daemon down');
    };
    await ensureDraftRuntime(target);
    expect(entry()).toMatchObject({ status: 'failed', sessionId: null, controls: null });
  });

  test('follows its events: controls, expiry, and a daemon restart', async () => {
    await ensureDraftRuntime(target);
    emit(event('extension.control', { control: mode('balance') }));
    expect(entry()?.controls).toEqual([mode('balance')]);
    emit(event('extension.control', { control: mode('economy') }, 'someone-else'));
    expect(entry()?.controls).toEqual([mode('balance')]);
    const plan: PiComposerControl = { id: 'plan', kind: 'toggle', label: 'Plan', value: false, command: 'plan' };
    emit(event('extension.control', { control: plan }));
    expect(entry()?.controls).toEqual([mode('balance'), plan]);
    emit(event('extension.control', { id: 'plan', removed: true }));
    emit(event('session.deleted', {}));
    expect(entry()).toMatchObject({ status: 'expired', sessionId: null, controls: [mode('balance')] });

    await ensureDraftRuntime(target);
    expect(entry()?.status).toBe('ready');
    for (const listener of listeners) listener.onReset();
    expect(entry()).toMatchObject({ status: 'expired', sessionId: null });
  });

  test('applies events that arrived while it started', async () => {
    const pending = deferred<unknown>();
    createImpl = () => pending.promise;
    const started = ensureDraftRuntime(target);
    await settle();
    emit({ ...event('extension.control', { control: mode('balance') }), sequence: 6 } as PiSessionEvent);
    emit({ ...event('extension.control', { control: mode('economy') }), sequence: 4 } as PiSessionEvent);
    pending.resolve(detail('pi-draft'));
    await started;
    expect(entry()?.controls).toEqual([mode('balance')]);
  });

  test('a click before it is ready waits, then runs there and shows until confirmed', async () => {
    const pending = deferred<unknown>();
    createImpl = () => pending.promise;
    const started = ensureDraftRuntime(target);
    await settle();
    pickDraftControl('draft-1', mode('economy'), 'balance');
    expect(calls.some(([name]) => name === 'run')).toBe(false);
    expect(drawn().mode).toEqual({ value: 'balance' });

    pending.resolve(detail('pi-draft'));
    await started;
    expect(calls.find(([name]) => name === 'run')).toEqual(['run', { sessionId: 'pi-draft', id: 'mode', value: 'balance', clientId: 'tab-1' }]);
    // The draft's folder routes it: nothing is on disk for the server to read.
    expect(runDirectories).toEqual(['/work']);
    expect(typeof drawn().mode?.sentAt).toBe('number');
    emit(event('extension.control', { control: mode('balance') }));
    expect(drawn()).toEqual({});
  });

  test('clicking back to the value the draft session reported asks for nothing', async () => {
    await ensureDraftRuntime(target);
    runImpl = () => new Promise(() => {});
    pickDraftControl('draft-1', mode('economy'), 'balance');
    // Settled by the extension's report, then back again.
    emit(event('extension.control', { control: mode('balance') }));
    pickDraftControl('draft-1', mode('balance'), 'economy');
    expect(drawn().mode?.value).toBe('economy');
  });

  test('a click on a remembered value is kept: it is no proof of the session\'s', async () => {
    // Before the draft session reported, the composer shows a remembered
    // "economy"; choosing it must still reach the new session.
    pickDraftControl('draft-1', mode('economy'), 'economy');
    expect(drawn().mode).toEqual({ value: 'economy' });
    sessionControls.set('pi-created', new Map([['mode', mode('balance')]]));
    await applyDraftControlPicks('draft-1', 'pi-created');
    expect(calls).toEqual([['run', { sessionId: 'pi-created', id: 'mode', value: 'economy', clientId: 'tab-1' }]]);
  });

  test('an action waits for nothing: it needs a ready draft session', () => {
    pickDraftControl('draft-1', { id: 'go', kind: 'action', label: 'Go', command: 'go' }, undefined);
    expect(drawn()).toEqual({});
  });

  test('a send adopts it only when it is ready in the same folder', async () => {
    await ensureDraftRuntime(target);
    expect(consumeDraftRuntime('draft-1', '/elsewhere')).toBeNull();
    expect(calls.at(-1)).toEqual(['discard', 'pi-draft']);

    await ensureDraftRuntime(target);
    expect(consumeDraftRuntime('draft-1', '/work')).toEqual({ sessionId: 'pi-draft', runtimeSelection: null });
    expect(entry()).toBeNull();
    expect(calls.at(-1)?.[0]).toBe('create');
  });

  test('clicks that never reached a draft session run on the created one', async () => {
    pickDraftControl('draft-1', mode('economy'), 'balance');
    await applyDraftControlPicks('draft-1', 'pi-created');
    expect(calls).toEqual([['run', { sessionId: 'pi-created', id: 'mode', value: 'balance', clientId: 'tab-1' }]]);
    expect(drawn()).toEqual({});

    pickDraftControl('draft-1', mode('economy'), 'balance');
    runImpl = async () => {
      throw new Error('gone');
    };
    await applyDraftControlPicks('draft-1', 'pi-created');
    expect(toasts).toEqual(['Could not apply a composer control to this session']);
  });

  test('the composer follows a model the runtime changed, but not its own echo', async () => {
    await ensureDraftRuntime(target);
    emit(event('session.model', { model: { providerId: 'p', modelId: 'm2' } }));
    expect(useFakeConfig.getState().currentModelId).toBe('m2');
    emit(event('session.thinking', { thinking: 'high' }));
    expect(useFakeConfig.getState().currentVariant).toBe('high');

    // An unknown model never replaces the composer's.
    emit(event('session.model', { model: { providerId: 'unknown', modelId: 'unknown' } }));
    expect(useFakeConfig.getState().currentModelId).toBe('m2');
  });

  test('a mode that changes model and thinking moves both, even from a model without that thinking', async () => {
    await ensureDraftRuntime(target);
    useFakeConfig.setState({ currentModelId: 'm3', currentVariant: 'max' });
    // Pi reports the thinking first: m3 cannot take it yet.
    emit(event('session.thinking', { thinking: 'low' }));
    expect(useFakeConfig.getState().currentVariant).toBe('max');
    emit(event('session.model', { model: { providerId: 'p', modelId: 'm2' } }));
    expect(useFakeConfig.getState()).toMatchObject({ currentModelId: 'm2', currentVariant: 'low' });
    // Nothing is pushed back: the composer now matches the runtime.
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(calls.some(([kind]) => kind === 'model' || kind === 'thinking')).toBe(false);
  });

  test('a model picked in the draft reaches its runtime', async () => {
    await ensureDraftRuntime(target);
    useFakeConfig.getState().selectModel('p', 'm2');
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(calls.at(-1)).toEqual(['model', { sessionId: 'pi-draft', model: { providerId: 'p', modelId: 'm2' } }]);
    // Its echo changes nothing.
    useFakeConfig.getState().selectModel('p', 'm1');
    emit(event('session.model', { model: { providerId: 'p', modelId: 'm2' } }));
    expect(useFakeConfig.getState().currentModelId).toBe('m1');
  });

  test('a value chosen on a draft session that expired is sent to the next one', async () => {
    await ensureDraftRuntime(target);
    pickDraftControl('draft-1', mode('economy'), 'balance');
    await settle();
    emit(event('extension.control', { control: mode('balance') }));
    expect(drawn()).toEqual({});
    emit(event('session.deleted', {}));
    calls.length = 0;
    createImpl = async () => detail('pi-draft-2');
    await ensureDraftRuntime(target);
    await settle();
    expect(calls.find(([name]) => name === 'run')).toEqual(['run', { sessionId: 'pi-draft-2', id: 'mode', value: 'balance', clientId: 'tab-1' }]);
  });

  test('a control declared after the draft session started gets the value chosen before', async () => {
    createImpl = async () => detail('pi-draft', []);
    // Clicked on the folder's remembered controls, before the session reported.
    pickDraftControl('draft-1', mode('economy'), 'balance');
    await ensureDraftRuntime(target);
    await settle();
    // The session does not have the control yet: nothing to run it on.
    expect(calls.filter(([name]) => name === 'run')).toEqual([]);
    emit(event('extension.control', { control: mode('economy') }));
    await settle();
    expect(calls.filter(([name]) => name === 'run'))
      .toEqual([['run', { sessionId: 'pi-draft', id: 'mode', value: 'balance', clientId: 'tab-1' }]]);
  });

  test('a click that failed is not applied to a session created without the draft session', async () => {
    await ensureDraftRuntime(target);
    runImpl = async () => {
      throw new Error('command failed');
    };
    pickDraftControl('draft-1', mode('economy'), 'balance');
    await settle();
    await settle();
    expect(toasts).toEqual(['Could not change Mode']);
    expect(drawn()).toEqual({});
    consumeDraftRuntime('draft-1', '/work');
    calls.length = 0;
    runImpl = async () => ({ ran: true });
    // The composer showed economy again, so the new session keeps economy.
    sessionControls.set('pi-new', new Map([['mode', mode('economy')]]));
    await applyDraftControlPicks('draft-1', 'pi-new', 'pi-draft');
    expect(calls).toEqual([]);
  });

  test('a model turn in the draft session hands it over: not discarded, and the draft starts no other', async () => {
    await ensureDraftRuntime(target);
    const first = deferred<{ ran: boolean }>();
    runImpl = () => first.promise;
    pickDraftControl('draft-1', mode('economy'), 'balance');
    await settle();
    // A command running without a turn changes nothing.
    emit(event('session.lifecycle', { state: 'busy', command: '/balance' }));
    expect(entry()).toMatchObject({ status: 'ready', sessionId: 'pi-draft' });
    // The command sent a message: the daemon made the session an ordinary one.
    emit(event('session.lifecycle', { state: 'busy' }));
    first.resolve({ ran: true });
    await settle();
    expect(entry()).toMatchObject({ status: 'failed', sessionId: null, turnStarted: true });
    expect(drawn()).toEqual({});
    expect(calls.filter(([name]) => name === 'discard')).toEqual([]);

    // Neither the window coming back nor a click starts another draft session.
    calls.length = 0;
    await ensureDraftRuntime(target);
    pickDraftControl('draft-1', mode('economy'), 'economy');
    await settle();
    expect(calls).toEqual([]);
    // The send creates as usual; the click that started the turn is not run
    // again, the one made afterwards is.
    expect(consumeDraftRuntime('draft-1', '/work')).toBeNull();
    sessionControls.set('pi-new', new Map([['mode', mode('balance')]]));
    runImpl = async () => ({ ran: true });
    await applyDraftControlPicks('draft-1', 'pi-new', null);
    expect(calls).toEqual([['run', { sessionId: 'pi-new', id: 'mode', value: 'economy', clientId: 'tab-1' }]]);
  });

  test('a send that could not adopt the draft session applies every chosen value the new session lacks', async () => {
    await ensureDraftRuntime(target);
    pickDraftControl('draft-1', mode('economy'), 'balance');
    await settle();
    emit(event('extension.control', { control: mode('balance') }));
    const consumed = consumeDraftRuntime('draft-1', '/work');
    calls.length = 0;
    // The daemon had dropped it: a new session with its own id.
    sessionControls.set('pi-new', new Map([['mode', mode('economy')]]));
    await applyDraftControlPicks('draft-1', 'pi-new', consumed?.sessionId ?? null);
    expect(calls).toEqual([['run', { sessionId: 'pi-new', id: 'mode', value: 'balance', clientId: 'tab-1' }]]);

    // Adopted: what the draft session confirmed is not run again.
    await ensureDraftRuntime({ draftId: 'draft-2', directory: '/work' });
    pickDraftControl('draft-2', mode('economy'), 'balance');
    await settle();
    emit(event('extension.control', { control: mode('balance') }));
    const adopted = consumeDraftRuntime('draft-2', '/work');
    calls.length = 0;
    await applyDraftControlPicks('draft-2', 'pi-draft', adopted?.sessionId ?? null);
    expect(calls).toEqual([]);
  });

  test('a click that did not run while the runtime shows another value restarts a dropped draft session', async () => {
    await ensureDraftRuntime(target);
    let first = true;
    runImpl = async () => {
      if (first) {
        first = false;
        return { ran: false };
      }
      return { ran: true };
    };
    createImpl = async () => detail('pi-draft-2');
    pickDraftControl('draft-1', mode('economy'), 'balance');
    await settle();
    await settle();
    expect(entry()).toMatchObject({ status: 'ready', sessionId: 'pi-draft-2' });
    expect(calls.filter(([name]) => name === 'run').map(([, input]) => (input as { sessionId: string }).sessionId))
      .toEqual(['pi-draft', 'pi-draft-2']);
    // Should the first still be there, it is not left running beside the new one.
    expect(calls.filter(([name]) => name === 'discard')).toEqual([['discard', 'pi-draft']]);
  });

  test('a push the daemon answers with an unknown session restarts the draft session', async () => {
    await ensureDraftRuntime(target);
    let gone = 1;
    modelImpl = async () => {
      if (gone-- > 0) throw Object.assign(new Error('gone'), { code: 'INVALID_SESSION' });
    };
    createImpl = async () => detail('pi-draft-2');
    useFakeConfig.getState().selectModel('p', 'm2');
    await new Promise((resolve) => setTimeout(resolve, 350));
    await settle();
    expect(entry()).toMatchObject({ status: 'ready', sessionId: 'pi-draft-2' });
    expect(calls.filter(([name]) => name === 'model')).toHaveLength(2);

    // One that keeps dropping them backs off instead of looping.
    modelImpl = async () => {
      throw Object.assign(new Error('gone'), { code: 'INVALID_SESSION' });
    };
    useFakeConfig.getState().selectModel('p', 'm1');
    await new Promise((resolve) => setTimeout(resolve, 350));
    await settle();
    expect(entry()).toMatchObject({ status: 'failed', sessionId: null });
  });

  test('clicks run one at a time', async () => {
    const plan: PiComposerControl = { id: 'plan', kind: 'toggle', label: 'Plan', value: false, command: 'plan' };
    createImpl = async () => detail('pi-draft', [mode('economy'), plan]);
    await ensureDraftRuntime(target);
    const first = deferred<{ ran: boolean }>();
    runImpl = () => first.promise;
    pickDraftControl('draft-1', mode('economy'), 'balance');
    pickDraftControl('draft-1', plan, true);
    await settle();
    expect(calls.filter(([name]) => name === 'run')).toHaveLength(1);
    runImpl = async () => ({ ran: true });
    first.resolve({ ran: true });
    await settle();
    await settle();
    expect(calls.filter(([name]) => name === 'run')).toHaveLength(2);
  });

  test('an older click\'s timer does not clear a newer click on the same control', async () => {
    await ensureDraftRuntime(target);
    const realSetTimeout = globalThis.setTimeout;
    const timers: Array<() => void> = [];
    globalThis.setTimeout = ((fn: () => void, ms?: number) => {
      if (ms === 8_000) {
        timers.push(fn);
        return 0 as unknown as ReturnType<typeof setTimeout>;
      }
      return realSetTimeout(fn, ms);
    }) as typeof setTimeout;
    try {
      pickDraftControl('draft-1', mode('economy'), 'balance');
      await settle();
      emit(event('extension.control', { control: mode('balance') }));
      pickDraftControl('draft-1', mode('balance'), 'economy');
      await settle();
      expect(timers).toHaveLength(2);
      timers[0]();
      expect(drawn().mode?.value).toBe('economy');
      timers[1]();
      expect(drawn()).toEqual({});
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
  });

  test('a send waits briefly for a click still running on the draft session', async () => {
    await ensureDraftRuntime(target);
    const run = deferred<{ ran: boolean }>();
    runImpl = () => run.promise;
    pickDraftControl('draft-1', mode('economy'), 'balance');
    await settle();
    let settled = false;
    const waiting = runtime.settleDraftPicks('draft-1').then(() => {
      settled = true;
    });
    await settle();
    expect(settled).toBe(false);
    run.resolve({ ran: true });
    emit(event('extension.control', { control: mode('balance') }));
    await waiting;
    expect(settled).toBe(true);
  });

  test('a click still waiting when the send closes the draft runs on the adopted session', async () => {
    const plan: PiComposerControl = { id: 'plan', kind: 'toggle', label: 'Plan', value: false, command: 'plan' };
    createImpl = async () => detail('pi-draft', [mode('economy'), plan]);
    useFakeSessionUi.setState({ newSessionDraft: { open: true, id: 'draft-1', directoryOverride: null } });
    const composer = await mountHook(useDraftRuntime, undefined);
    expect(entry()?.status).toBe('ready');
    await composer.unmount();
    const running = deferred<{ ran: boolean }>();
    runImpl = () => running.promise;
    pickDraftControl('draft-1', mode('economy'), 'balance');
    pickDraftControl('draft-1', plan, true);
    const adopted = consumeDraftRuntime('draft-1', '/work');
    useFakeSessionUi.setState({ newSessionDraft: { open: false, id: '', directoryOverride: null }, currentSessionId: 'pi-draft' });
    calls.length = 0;
    runImpl = async () => ({ ran: true });
    await applyDraftControlPicks('draft-1', 'pi-draft', adopted?.sessionId);
    expect(calls).toEqual([['run', { sessionId: 'pi-draft', id: 'plan', value: true, clientId: 'tab-1' }]]);
  });

  test('a click that did not run on the created session and is still not set is reported', async () => {
    pickDraftControl('draft-1', mode('economy'), 'balance');
    sessionControls.set('pi-created', new Map([['mode', mode('economy')]]));
    runImpl = async () => ({ ran: false });
    await applyDraftControlPicks('draft-1', 'pi-created');
    expect(toasts).toEqual(['Could not apply a composer control to this session']);
  });

  test('an unlisted model an extension set is not undone by the composer or the send', async () => {
    await ensureDraftRuntime(target);
    emit(event('session.model', { model: { providerId: 'ext', modelId: 'secret' } }));
    expect(entry()?.modelUnlisted).toBe(true);
    useFakeConfig.getState().setCurrentVariant('high');
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(calls.some(([kind]) => kind === 'model' || kind === 'thinking')).toBe(false);
    expect(consumeDraftRuntime('draft-1', '/work')).toEqual({
      sessionId: 'pi-draft',
      runtimeSelection: { model: { providerId: 'ext', modelId: 'secret' }, thinking: 'low' },
    });

    // A model the user picks clears it.
    await ensureDraftRuntime({ draftId: 'draft-2', directory: '/work' });
    emit(event('session.model', { model: { providerId: 'ext', modelId: 'secret' } }));
    useFakeConfig.getState().selectModel('p', 'm2');
    expect(entry()?.modelUnlisted).toBe(false);
  });

  test('a thinking echo the runtime clamped does not swallow a later change of its own', async () => {
    await ensureDraftRuntime(target);
    useFakeConfig.getState().setCurrentVariant('high');
    await new Promise((resolve) => setTimeout(resolve, 350));
    // Clamped: the answer carries another level, which the composer takes.
    emit(event('session.thinking', { thinking: 'off' }));
    expect(useFakeConfig.getState().currentVariant).toBe('off');
    // A runtime change to 'high' later is the runtime's own.
    emit(event('session.thinking', { thinking: 'high' }));
    expect(useFakeConfig.getState().currentVariant).toBe('high');
  });

  test('tracks draft blocking dialogs, pauses pending click timeout while open, and settles on idle or expiry', async () => {
    const toggle: PiComposerControl = { id: 'live-review', kind: 'toggle', label: 'Live Review', value: false, command: 'live-review-toggle' };
    createImpl = async () => detail('pi-draft', [toggle]);
    await ensureDraftRuntime(target);

    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    let nextTimerId = 1;
    const activeTimers = new Map<number, () => void>();
    const scheduledIds: number[] = [];
    globalThis.setTimeout = ((fn: () => void, ms?: number) => {
      if (ms === 8_000) {
        const id = nextTimerId++;
        activeTimers.set(id, fn);
        scheduledIds.push(id);
        return id as unknown as ReturnType<typeof setTimeout>;
      }
      return realSetTimeout(fn, ms);
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
      if (typeof id === 'number' && activeTimers.has(id)) {
        activeTimers.delete(id);
        return;
      }
      realClearTimeout(id);
    }) as typeof clearTimeout;
    const fireTimer = (id: number) => {
      const fn = activeTimers.get(id);
      if (!fn) return;
      activeTimers.delete(id);
      fn();
    };
    try {
      pickDraftControl('draft-1', toggle, true);
      await settle();
      emit(event('session.lifecycle', { state: 'busy', command: '/live-review-toggle' }));
      const formDialog = {
        requestId: 'req-form-1',
        method: 'form' as const,
        title: 'Live Reviewer Settings',
        fields: [{ id: 'reviewerModel', label: 'Reviewer model', type: 'text' as const, required: true }],
      };
      emit(event('extension.dialog', formDialog));
      expect(entry()?.dialogs).toEqual([formDialog]);
      // Duplicate dialog event is ignored; 8s timeout does not clear the pending click while the dialog stays open.
      emit(event('extension.dialog', formDialog));
      expect(entry()?.dialogs).toHaveLength(1);
      fireTimer(scheduledIds[0]!);
      expect(drawn()['live-review']?.sentAt).toBeDefined();

      // Dismissing the dialog re-arms a fresh safety timer, and idle settles a cancelled click and cancels that timer.
      emit(event('extension.dialog.dismiss', { requestId: 'req-form-1', reason: 'cancelled' }));
      expect(entry()?.dialogs).toEqual([]);
      expect(scheduledIds.length).toBe(2);
      expect(activeTimers.has(scheduledIds[1]!)).toBe(true);
      emit(event('session.lifecycle', { state: 'idle' }));
      expect(drawn()).toEqual({});
      expect(activeTimers.size).toBe(0);

      // Closing a dialog before the original timer fires cancels the stale timer so it cannot time out the pick early.
      pickDraftControl('draft-1', toggle, true);
      await settle();
      emit(event('session.lifecycle', { state: 'busy', command: '/live-review-toggle' }));
      const beforeDismissTimerId = scheduledIds.at(-1)!;
      emit(event('extension.dialog', formDialog));
      emit(event('extension.dialog.dismiss', { requestId: 'req-form-1', reason: 'answered' }));
      expect(activeTimers.has(beforeDismissTimerId)).toBe(false);
      const afterDismissTimerId = scheduledIds.at(-1)!;
      expect(afterDismissTimerId).not.toBe(beforeDismissTimerId);
      expect(activeTimers.has(afterDismissTimerId)).toBe(true);
      emit(event('session.lifecycle', { state: 'idle' }));
      expect(activeTimers.size).toBe(0);

      // Snapshot restoring and then clearing open dialogs also cancels the prior timer and re-arms, and delete clears dialogs.
      pickDraftControl('draft-1', toggle, true);
      await settle();
      emit(event('session.lifecycle', { state: 'busy', command: '/live-review-toggle' }));
      const beforeSnapshotTimerId = scheduledIds.at(-1)!;
      emit(event('session.snapshot', { snapshot: { extensionDialogs: [formDialog] } }));
      expect(entry()?.dialogs).toEqual([formDialog]);
      emit(event('session.snapshot', { snapshot: { extensionDialogs: [] } }));
      expect(entry()?.dialogs).toEqual([]);
      expect(activeTimers.has(beforeSnapshotTimerId)).toBe(false);
      const snapshotRearmedId = scheduledIds.at(-1)!;
      expect(snapshotRearmedId).not.toBe(beforeSnapshotTimerId);
      expect(activeTimers.has(snapshotRearmedId)).toBe(true);

      emit(event('session.snapshot', { snapshot: { extensionDialogs: [formDialog] } }));
      expect(entry()?.dialogs).toEqual([formDialog]);
      emit(event('session.deleted', {}));
      expect(entry()?.dialogs).toEqual([]);
    } finally {
      globalThis.setTimeout = realSetTimeout;
      globalThis.clearTimeout = realClearTimeout;
    }
  });

  test('an earlier command idle event does not settle a newer pending pick', async () => {
    const toggle: PiComposerControl = { id: 'live-review', kind: 'toggle', label: 'Live Review', value: false, command: 'live-review-toggle' };
    createImpl = async () => detail('pi-draft', [mode('economy'), toggle]);
    await ensureDraftRuntime(target);

    // Command A starts and reports its updated control value before finishing.
    pickDraftControl('draft-1', mode('economy'), 'balance');
    await settle();
    emit(event('session.lifecycle', { state: 'busy', command: '/balance' }));
    emit(event('extension.control', { control: mode('balance') }));

    // User sends pick B before command A's idle event arrives.
    pickDraftControl('draft-1', toggle, true);
    await settle();
    emit(event('session.lifecycle', { state: 'idle' }));
    expect(drawn()['live-review']?.sentAt).toBeDefined();
    expect(drawn()['live-review']?.value).toBe(true);

    // Once command B starts and later ends idle without changing its control, only B settles.
    emit(event('session.lifecycle', { state: 'busy', command: '/live-review-toggle' }));
    emit(event('session.lifecycle', { state: 'idle' }));
    expect(drawn()['live-review']).toBeUndefined();
  });

  test('sending while a draft dialog is unanswered discards the blocked draft without re-running its in-flight click', async () => {
    const toggle: PiComposerControl = { id: 'live-review', kind: 'toggle', label: 'Live Review', value: false, command: 'live-review-toggle' };
    createImpl = async () => detail('pi-draft', [mode('economy'), toggle]);
    await ensureDraftRuntime(target);

    // Earlier settled pick should survive onto the freshly created session.
    pickDraftControl('draft-1', mode('economy'), 'balance');
    await settle();
    emit(event('extension.control', { control: mode('balance') }));

    // A second click opens a blocking dialog that the user leaves unanswered before sending.
    pickDraftControl('draft-1', toggle, true);
    await settle();
    emit(event('extension.dialog', {
      requestId: 'req-abandoned',
      method: 'form',
      title: 'Live Reviewer Settings',
      fields: [{ id: 'reviewerModel', label: 'Reviewer model', type: 'text', required: true }],
    }));

    const start = Date.now();
    await settleDraftPicks('draft-1');
    expect(Date.now() - start).toBeLessThan(500);

    calls.length = 0;
    expect(consumeDraftRuntime('draft-1', '/work')).toBeNull();
    expect(calls).toEqual([['discard', 'pi-draft']]);

    calls.length = 0;
    await applyDraftControlPicks('draft-1', 'pi-fresh', null);
    expect(calls).toEqual([['run', { sessionId: 'pi-fresh', id: 'mode', value: 'balance', clientId: 'tab-1' }]]);
  });

  test('discarding a blocked draft drops its running command pick even after an early control report, while keeping newer unsent picks', async () => {
    const toggle = (value: boolean): PiComposerControl => ({
      id: 'live-review',
      kind: 'toggle',
      label: 'Live Review',
      value,
      command: 'live-review-toggle',
    });
    createImpl = async () => detail('pi-draft', [mode('economy'), toggle(false)]);
    await ensureDraftRuntime(target);

    // Earlier completed command survives discard.
    pickDraftControl('draft-1', mode('economy'), 'balance');
    await settle();
    emit(event('session.lifecycle', { state: 'busy', command: '/balance' }));
    emit(event('extension.control', { control: mode('balance') }));
    emit(event('session.lifecycle', { state: 'idle' }));

    // Toggle command starts, reports its new control value immediately, then blocks on a dialog.
    pickDraftControl('draft-1', toggle(false), true);
    await settle();
    emit(event('session.lifecycle', { state: 'busy', command: '/live-review-toggle' }));
    emit(event('extension.control', { control: toggle(true) }));
    emit(event('extension.dialog', {
      requestId: 'req-early-report',
      method: 'form',
      title: 'Live Reviewer Settings',
      fields: [{ id: 'reviewerModel', label: 'Reviewer model', type: 'text', required: true }],
    }));

    calls.length = 0;
    expect(consumeDraftRuntime('draft-1', '/work')).toBeNull();
    expect(calls).toEqual([['discard', 'pi-draft']]);

    calls.length = 0;
    await applyDraftControlPicks('draft-1', 'pi-fresh', null);
    expect(calls).toEqual([['run', { sessionId: 'pi-fresh', id: 'mode', value: 'balance', clientId: 'tab-1' }]]);

    // A newer unsent click on the same control made while the blocked command is still running survives discard.
    createImpl = async () => detail('pi-draft-2', [toggle(false)]);
    const pendingRun = deferred<{ ran: boolean }>();
    runImpl = () => pendingRun.promise;
    await ensureDraftRuntime({ draftId: 'draft-2', directory: '/work' });
    pickDraftControl('draft-2', toggle(false), true);
    await settle();
    emit(event('session.lifecycle', { state: 'busy', command: '/live-review-toggle' }, 'pi-draft-2'));
    emit(event('extension.control', { control: toggle(true) }, 'pi-draft-2'));
    emit(event('extension.dialog', {
      requestId: 'req-early-report-2',
      method: 'form',
      title: 'Live Reviewer Settings',
      fields: [{ id: 'reviewerModel', label: 'Reviewer model', type: 'text', required: true }],
    }, 'pi-draft-2'));
    // User queues a newer click while sendPicks is still awaiting the blocked command.
    pickDraftControl('draft-2', toggle(true), false);

    expect(consumeDraftRuntime('draft-2', '/work')).toBeNull();
    pendingRun.resolve({ ran: true });
    await settle();

    calls.length = 0;
    runImpl = async () => ({ ran: true });
    await applyDraftControlPicks('draft-2', 'pi-fresh-2', null);
    expect(calls).toEqual([['run', { sessionId: 'pi-fresh-2', id: 'live-review', value: false, clientId: 'tab-1' }]]);

    // Toggling off and back to the reported value creates a newer settled pick that must also survive discard.
    createImpl = async () => detail('pi-draft-3', [toggle(false)]);
    const pendingRun3 = deferred<{ ran: boolean }>();
    runImpl = () => pendingRun3.promise;
    await ensureDraftRuntime({ draftId: 'draft-3', directory: '/work' });
    pickDraftControl('draft-3', toggle(false), true);
    await settle();
    emit(event('session.lifecycle', { state: 'busy', command: '/live-review-toggle' }, 'pi-draft-3'));
    emit(event('extension.control', { control: toggle(true) }, 'pi-draft-3'));
    emit(event('extension.dialog', {
      requestId: 'req-early-report-3',
      method: 'form',
      title: 'Live Reviewer Settings',
      fields: [{ id: 'reviewerModel', label: 'Reviewer model', type: 'text', required: true }],
    }, 'pi-draft-3'));
    pickDraftControl('draft-3', toggle(true), false);
    pickDraftControl('draft-3', toggle(true), true);

    expect(consumeDraftRuntime('draft-3', '/work')).toBeNull();
    pendingRun3.resolve({ ran: true });
    await settle();

    calls.length = 0;
    runImpl = async () => ({ ran: true });
    await applyDraftControlPicks('draft-3', 'pi-fresh-3', null);
    expect(calls).toEqual([['run', { sessionId: 'pi-fresh-3', id: 'live-review', value: true, clientId: 'tab-1' }]]);

    // A busy snapshot re-announcing the same running command after an early control report keeps the binding intact.
    createImpl = async () => detail('pi-draft-4', [mode('economy'), toggle(false)]);
    await ensureDraftRuntime({ draftId: 'draft-4', directory: '/work' });
    pickDraftControl('draft-4', mode('economy'), 'balance');
    await settle();
    emit(event('session.lifecycle', { state: 'busy', command: '/balance' }, 'pi-draft-4'));
    emit(event('extension.control', { control: mode('balance') }, 'pi-draft-4'));
    emit(event('session.lifecycle', { state: 'idle' }, 'pi-draft-4'));

    pickDraftControl('draft-4', toggle(false), true);
    await settle();
    emit(event('session.lifecycle', { state: 'busy', command: '/live-review-toggle' }, 'pi-draft-4'));
    emit(event('extension.control', { control: toggle(true) }, 'pi-draft-4'));
    const snapDialog = {
      requestId: 'req-early-report-4',
      method: 'form' as const,
      title: 'Live Reviewer Settings',
      fields: [{ id: 'reviewerModel', label: 'Reviewer model', type: 'text' as const, required: true }],
    };
    emit(event('extension.dialog', snapDialog, 'pi-draft-4'));
    emit(event('session.snapshot', {
      snapshot: {
        lifecycle: 'busy',
        command: '/live-review-toggle',
        extensionControls: [mode('balance'), toggle(true)],
        extensionDialogs: [snapDialog],
      },
    }, 'pi-draft-4'));

    expect(consumeDraftRuntime('draft-4', '/work')).toBeNull();
    calls.length = 0;
    await applyDraftControlPicks('draft-4', 'pi-fresh-4', null);
    expect(calls).toEqual([['run', { sessionId: 'pi-fresh-4', id: 'mode', value: 'balance', clientId: 'tab-1' }]]);

    // Even when a live busy event was missed, a first busy snapshot carrying updated controls binds before settling.
    createImpl = async () => detail('pi-draft-5', [toggle(false)]);
    await ensureDraftRuntime({ draftId: 'draft-5', directory: '/work' });
    pickDraftControl('draft-5', toggle(false), true);
    await settle();
    emit(event('session.snapshot', {
      snapshot: {
        lifecycle: 'busy',
        command: '/live-review-toggle',
        extensionControls: [toggle(true)],
        extensionDialogs: [snapDialog],
      },
    }, 'pi-draft-5'));

    expect(consumeDraftRuntime('draft-5', '/work')).toBeNull();
    calls.length = 0;
    await applyDraftControlPicks('draft-5', 'pi-fresh-5', null);
    expect(calls).toEqual([]);
  });
});
