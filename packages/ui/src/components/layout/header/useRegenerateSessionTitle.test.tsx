import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';

type GenerateInput = { sessionId: string; directory?: string };
type Failure = 'unconfigured' | 'failed' | null;

let generateImpl: (input: GenerateInput) => Promise<{ title: string }>;
const generateCalls: GenerateInput[] = [];

// The hook tells an unconfigured small model apart by `instanceof`, so the
// stub must be a class. `mock.module` factories are plain JavaScript, so this
// is declared outside it.
class StubPiRequestError extends Error {
  code: string;
  status?: number;
  constructor(code: string, message?: string, status?: number) {
    super(message ?? `Pi request failed: ${code}`);
    this.name = 'PiRequestError';
    this.code = code;
    if (status !== undefined) this.status = status;
  }
}

mock.module('@/lib/pi/client', () => ({
  piClient: {
    generateSessionTitle: (input: GenerateInput) => {
      generateCalls.push(input);
      return generateImpl(input);
    },
  },
  PiRequestError: StubPiRequestError,
}));

/**
 * Stands in for the daemon's own `session.title` announcements: what the
 * catalog reports while a generation is running, including one this client did
 * not start. A generation on a new chat's first prompt is only known this way.
 */
let daemonGenerating = false;
const setDaemonGenerating = (value: boolean): void => { daemonGenerating = value; };

mock.module('@/sync/sync-context', () => ({
  useSessionTitleGenerating: (sessionId: string) => (sessionId ? daemonGenerating : false),
}));

const { useRegenerateSessionTitle } = await import('./useRegenerateSessionTitle');
const { PiRequestError } = await import('@/lib/pi/client');

type Snapshot = {
  isRegenerating: boolean;
  regenerate: () => Promise<Failure>;
};

/** The props the probe renders with; tests change these and re-render. */
let props: { sessionId: string | null; directory?: string } = { sessionId: 'session-1', directory: '/srv/app' };
let snapshots: Snapshot[] = [];

const Probe = () => {
  snapshots = [useRegenerateSessionTitle(props.sessionId, props.directory)];
  return null;
};

const installMinimalDom = () => {
  const descriptors = new Map<string, PropertyDescriptor | undefined>();
  const setGlobal = (name: string, value: unknown) => {
    descriptors.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  };

  class ElementStub {}
  const documentStub: Record<string, unknown> = {
    nodeType: 9,
    defaultView: globalThis,
    activeElement: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  };
  const container = {
    nodeType: 1,
    tagName: 'DIV',
    nodeName: 'DIV',
    namespaceURI: 'http://www.w3.org/1999/xhtml',
    ownerDocument: documentStub,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  };
  documentStub.documentElement = container;
  documentStub.body = container;
  setGlobal('document', documentStub);
  setGlobal('window', globalThis);
  setGlobal('Element', ElementStub);
  setGlobal('HTMLElement', ElementStub);
  setGlobal('HTMLIFrameElement', ElementStub);
  setGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  return {
    restore: () => {
      for (const [name, descriptor] of descriptors) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    },
  };
};

let root: Root | null = null;
let restoreDom: (() => void) | null = null;

const render = async (): Promise<void> => {
  await act(async () => { root!.render(React.createElement(Probe)); });
};

const mount = async (): Promise<void> => {
  restoreDom = installMinimalDom().restore;
  const container = (globalThis as unknown as { document: { body: unknown } }).document.body as unknown as Element;
  root = createRoot(container);
  await render();
};

const unmount = async (): Promise<void> => {
  if (root) await act(async () => { root!.unmount(); });
  root = null;
  restoreDom?.();
  restoreDom = null;
};

/** Let a pending promise settle without advancing time. */
const flush = async (): Promise<void> => {
  await act(async () => {});
};

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};

const current = (): Snapshot => {
  const snapshot = snapshots[snapshots.length - 1];
  if (!snapshot) throw new Error('The probe never rendered');
  return snapshot;
};

describe('useRegenerateSessionTitle', () => {
  beforeEach(async () => {
    generateCalls.length = 0;
    generateImpl = async () => ({ title: 'A new title' });
    setDaemonGenerating(false);
    props = { sessionId: 'session-1', directory: '/srv/app' };
    snapshots = [];
    await mount();
  });

  afterEach(async () => {
    await unmount();
  });

  test('reports the request in flight, then settles', async () => {
    expect(current().isRegenerating).toBe(false);
    const pending = deferred<{ title: string }>();
    generateImpl = () => pending.promise;

    let failure: Failure = 'failed';
    await act(async () => {
      void current().regenerate().then((result) => { failure = result; });
      await flush();
    });

    // The button's disabled state is this flag.
    expect(current().isRegenerating).toBe(true);
    expect(generateCalls).toEqual([{ sessionId: 'session-1', directory: '/srv/app' }]);

    await act(async () => {
      pending.resolve({ title: 'A new title' });
      await flush();
    });

    expect(current().isRegenerating).toBe(false);
    expect(failure).toBeNull();
  });

  test('ignores a second press while one is in flight', async () => {
    const pending = deferred<{ title: string }>();
    generateImpl = () => pending.promise;

    let second: Failure = 'failed';
    await act(async () => {
      const first = current().regenerate();
      second = await current().regenerate();
      pending.resolve({ title: 'A new title' });
      await first;
      await flush();
    });

    expect(second).toBeNull();
    expect(generateCalls).toHaveLength(1);
    expect(current().isRegenerating).toBe(false);
  });

  test('names a missing small model apart from a failed generation', async () => {
    generateImpl = async () => {
      throw new PiRequestError('SMALL_MODEL_UNCONFIGURED', 'No small model is configured', 409);
    };
    let failure: Failure = null;
    await act(async () => { failure = await current().regenerate(); });
    expect(failure).toBe('unconfigured');
    expect(current().isRegenerating).toBe(false);
  });

  test('treats every other failure as a failed generation', async () => {
    for (const error of [
      new PiRequestError('SMALL_MODEL_TIMEOUT', 'Timed out', 503),
      new PiRequestError('DAEMON_UNAVAILABLE', 'Down', 503),
      new Error('not a Pi request'),
    ]) {
      generateImpl = async () => { throw error; };
      let failure: Failure = null;
      await act(async () => { failure = await current().regenerate(); });
      expect(failure).toBe('failed');
      expect(current().isRegenerating).toBe(false);
    }
  });

  test('does not let one session\'s late answer end another\'s in-flight state', async () => {
    const first = deferred<{ title: string }>();
    generateImpl = () => first.promise;
    await act(async () => {
      void current().regenerate();
      await flush();
    });
    expect(current().isRegenerating).toBe(true);

    // The user opens another session and asks for its title.
    const second = deferred<{ title: string }>();
    props = { sessionId: 'session-2', directory: '/srv/other' };
    generateImpl = () => second.promise;
    await render();
    await act(async () => {
      void current().regenerate();
      await flush();
    });
    expect(current().isRegenerating).toBe(true);

    // The first session's answer arrives late and must not clear the second's.
    await act(async () => {
      first.resolve({ title: 'A late title' });
      await flush();
    });
    expect(current().isRegenerating).toBe(true);

    await act(async () => {
      second.resolve({ title: 'Another title' });
      await flush();
    });
    expect(current().isRegenerating).toBe(false);
    expect(generateCalls.map((call) => call.sessionId)).toEqual(['session-1', 'session-2']);
  });

  test('sends no request for a session that has no id yet', async () => {
    props = { sessionId: null, directory: '/srv/app' };
    await render();
    expect(current().isRegenerating).toBe(false);
    expect(await current().regenerate()).toBeNull();
    expect(generateCalls).toEqual([]);
  });

  // The automatic case: a new chat's first prompt generates a title the
  // client never asked for, so only the daemon can say a run is happening.
  test('throbs for a generation the daemon started on its own', async () => {
    setDaemonGenerating(true);
    await render();
    expect(current().isRegenerating).toBe(true);

    // A press while it runs adds nothing: one generation per session.
    expect(await current().regenerate()).toBeNull();
    expect(generateCalls).toEqual([]);
  });

  test('stops throbbing when the daemon reports the run ended', async () => {
    setDaemonGenerating(true);
    await render();
    expect(current().isRegenerating).toBe(true);

    setDaemonGenerating(false);
    await render();
    expect(current().isRegenerating).toBe(false);
  });

  test('still throbs for its own request once the daemon flag has cleared', async () => {
    setDaemonGenerating(true);
    await render();
    const pending = deferred<{ title: string }>();
    generateImpl = () => pending.promise;
    setDaemonGenerating(false);
    await render();
    await act(async () => {
      void current().regenerate();
      await flush();
    });
    expect(current().isRegenerating).toBe(true);
    await act(async () => {
      pending.resolve({ title: 'A new title' });
      await flush();
    });
    expect(current().isRegenerating).toBe(false);
  });

  test('omits the folder when the session has none', async () => {
    props = { sessionId: 'session-1' };
    await render();
    await act(async () => { await current().regenerate(); });
    expect(generateCalls).toEqual([{ sessionId: 'session-1' }]);
  });
});

const testDir = dirname(fileURLToPath(import.meta.url));

describe('the header title affordance', () => {
  const button = readFileSync(join(testDir, 'RegenerateSessionTitleButton.tsx'), 'utf8');
  const header = readFileSync(join(testDir, '..', 'Header.tsx'), 'utf8');

  test('is a named action that disables and shows the working mark while it runs', () => {
    expect(button).toContain('disabled={isRegenerating}');
    expect(button).toContain('aria-label={label}');
    expect(button).toContain("isRegenerating ? 'Regenerating title' : 'Regenerate title'");
    expect(button).toContain('isRegenerating ? <WorkingMark');
    expect(button).not.toContain('animate-spin');
  });

  test('names the two failures differently in its toast', () => {
    expect(button).toContain('Choose a model to generate titles');
    expect(button).toContain('Could not generate a title');
  });

  test('is offered only for an open, non-draft session', () => {
    const gate = header.indexOf('{currentSessionId && !isNewSessionDraftOpen ? (');
    const affordance = header.indexOf('<RegenerateSessionTitleButton');
    expect(gate).toBeGreaterThan(-1);
    expect(affordance).toBeGreaterThan(gate);
    expect(affordance - gate).toBeLessThan(200);
  });
});