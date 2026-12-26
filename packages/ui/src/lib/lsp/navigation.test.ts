import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { EditorState, type TransactionSpec } from '@codemirror/state';
import { keymap, type EditorView } from '@codemirror/view';
import type { LspPosition, LspRange } from './codeLens';
import type { LspLocation, NavigationDecision, RevealLocation } from './navigation';

// This suite runs without a DOM. It covers the pure contract helpers and drives
// `navigateSymbol` / `navigationExtension` through a fake CodeMirror view plus a
// mocked `@acode.app/lsp-client` module, so request ordering, the reference vs
// definition decision, the workspace fallback and the stale-response guard are
// observable here. The mocked `jumpToDefinition` command models the library's
// second `textDocument/definition` request so the old duplicate-request flow
// would still be detected.
//
// Left to real-app verification: actual key/mouse delivery by CodeMirror and
// the browser, `view.posAtCoords` geometry, selection scrolling/focus, the real
// LSP servers' `textDocument/definition` responses, the reference panel UI, and
// which files a real workspace's `displayFile` can show.

type DisplayFileStub = (uri: string) => Promise<unknown>;

type FakeLspPlugin = {
  uri: string;
  view: unknown;
  featureEnabled: (feature: string) => boolean;
  toPosition: (offset: number, doc?: unknown) => LspPosition;
  fromPosition: (position: LspPosition, doc?: unknown) => number;
  reportError: (message: string, error: unknown) => void;
  clear: () => void;
  client: {
    /** Absent when a test models a client without the capability probe. */
    hasCapability?: (capability: string) => boolean | null;
    sync: () => void;
    request: (method: string, params: unknown) => Promise<unknown>;
    /** Absent when a test models a client without a workspace. */
    workspace?: { displayFile: (uri: string) => Promise<unknown> };
  };
};

/** `owner` is the plugin whose client asked for the view, so routing is observable. */
type DisplayFileCall = { uri: string; owner: string };

type DefinitionRequest = {
  method: string;
  params: unknown;
  /** URI of the plugin whose client issued the request, so the owner is visible. */
  uri: string;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
};

type CommandCall = {
  command: 'findReferences' | 'jumpToDefinition';
  view: unknown;
};

const lookups: Array<{ view: unknown; feature: string }> = [];
const events: string[] = [];
const definitionRequests: DefinitionRequest[] = [];
const commandCalls: CommandCall[] = [];
const displayFileCalls: DisplayFileCall[] = [];
let pluginsByFeature: Record<string, FakeLspPlugin | null> = {};
let syncCalls = 0;
// The real `jumpToDefinition(view)` issues its own `textDocument/definition`
// request. The mock models that second request so a regression back to the
// library command shows up as an extra definition request.
let jumpToDefinitionRequestsDefinition = true;

// Plugins attached to one specific view, in descending priority order, so a test
// can model several servers on one editor or one server per editor.
const attachedByView = new Map<unknown, FakeLspPlugin[]>();

const attachPlugins = (view: unknown, plugins: FakeLspPlugin[]): void => {
  for (const plugin of plugins) {
    // The library binds a plugin to the view it was created for.
    if (plugin.view === undefined) plugin.view = view;
  }
  attachedByView.set(view, plugins);
};

/** Attached plugins eligible for a feature, highest priority first. */
const eligiblePlugins = (view: unknown, feature?: string): FakeLspPlugin[] => {
  const attached = attachedByView.get(view);
  if (attached) {
    return feature === undefined
      ? [...attached]
      : attached.filter((plugin) => plugin.featureEnabled(feature));
  }
  if (feature === undefined) {
    const unique: FakeLspPlugin[] = [];
    for (const candidate of Object.values(pluginsByFeature)) {
      if (candidate && !unique.includes(candidate)) unique.push(candidate);
    }
    return unique;
  }
  const plugin = pluginsByFeature[feature] ?? null;
  return plugin ? [plugin] : [];
};

mock.module('@acode.app/lsp-client', () => ({
  LSPPlugin: {
    getForFeature: (view: unknown, feature: string) => {
      lookups.push({ view, feature });
      return eligiblePlugins(view, feature)[0] ?? null;
    },
    getAll: (view: unknown, feature?: string) => {
      if (feature !== undefined) lookups.push({ view, feature });
      return eligiblePlugins(view, feature);
    },
    syncAll: () => {
      syncCalls += 1;
      events.push('sync');
    },
  },
  findReferences: (view: unknown) => {
    commandCalls.push({ command: 'findReferences', view });
    return true;
  },
  jumpToDefinition: (view: unknown) => {
    commandCalls.push({ command: 'jumpToDefinition', view });
    if (jumpToDefinitionRequestsDefinition) {
      events.push('request:textDocument/definition');
    }
    return true;
  },
}));

const { decideNavigation, navigateSymbol, navigationExtension, normalizeDefinitionResult, rangeContainsPosition } =
  await import('./navigation');

const pos = (line: number, character: number): LspPosition => ({ line, character });

const span = (start: LspPosition, end: LspPosition): LspRange => ({ start, end });

const location = (uri: string, range: LspRange): LspLocation => ({ uri, range });

const freezeRange = (range: LspRange): LspRange => {
  Object.freeze(range.start);
  Object.freeze(range.end);
  return Object.freeze(range);
};

const freezeLocation = (entry: LspLocation): LspLocation => {
  freezeRange(entry.range);
  return Object.freeze(entry);
};

const createFakePlugin = (
  options: {
    uri?: string;
    /** Whether this plugin's own options enable the `definition` feature. */
    supportsDefinition?: boolean;
    /** Whether this plugin's own options enable the `references` feature. */
    supportsReferences?: boolean;
    /**
     * Whether the server advertises `definitionProvider`; `null` models the
     * library's uninitialized answer while `serverCapabilities` is unset.
     */
    definitionProvider?: boolean | null;
    /** Same as `definitionProvider` for `referencesProvider`. */
    referencesProvider?: boolean | null;
    /** Set to false to model a client that exposes no capability probe. */
    hasCapabilityProbe?: boolean;
    /** Answer for the owning client's workspace; resolves null (no view) by default. */
    displayFile?: DisplayFileStub;
    /** Set to false to model a client without a workspace. */
    hasWorkspace?: boolean;
  } = {},
): FakeLspPlugin => {
  const supportsDefinition = options.supportsDefinition ?? true;
  const supportsReferences = options.supportsReferences ?? true;
  const capabilities: Record<string, boolean | null> = {
    definitionProvider: options.definitionProvider === undefined ? true : options.definitionProvider,
    referencesProvider: options.referencesProvider === undefined ? true : options.referencesProvider,
  };
  const hasCapabilityProbe = options.hasCapabilityProbe ?? true;
  const capabilityValue = (capability: string): boolean | null => {
    const value = capabilities[capability];
    return value === undefined ? true : value;
  };
  const hasWorkspace = options.hasWorkspace ?? true;
  const displayFile = options.displayFile ?? (() => Promise.resolve(null));
  const uri = options.uri ?? 'file:///workspace/demo.ts';
  return {
    uri,
    view: undefined,
    featureEnabled: (feature: string) => {
      if (feature === 'definition') return supportsDefinition;
      if (feature === 'references') return supportsReferences;
      return true;
    },
    toPosition: (offset: number) => ({ line: 0, character: offset }),
    fromPosition: (position: LspPosition) => position.character,
    reportError: () => undefined,
    clear: () => {
      events.push('clear');
    },
    client: {
      ...(hasCapabilityProbe ? { hasCapability: capabilityValue } : {}),
      sync: () => {
        syncCalls += 1;
        events.push('sync');
      },
      request: (method: string, params: unknown) => {
        events.push(`request:${method}`);
        return new Promise<unknown>((resolve, reject) => {
          definitionRequests.push({ method, params, uri, resolve, reject });
        });
      },
      ...(hasWorkspace
        ? {
            workspace: {
              displayFile: (targetUri: string) => {
                displayFileCalls.push({ uri: targetUri, owner: uri });
                return displayFile(targetUri);
              },
            },
          }
        : {}),
    },
  };
};

const DOCUMENT = 'const x = 1;\nfoo();\n';
/** Offset of the `o` in `foo()` on the second line. */
const CURSOR_OFFSET = 15;

const createFakeView = (options: { head?: number; posAtCoords?: number | null; doc?: string } = {}) => {
  let state = EditorState.create({
    doc: options.doc ?? DOCUMENT,
    selection: { anchor: options.head ?? 0 },
  });
  const dispatches: unknown[] = [];
  const posAtCoordsResult = options.posAtCoords === undefined ? CURSOR_OFFSET : options.posAtCoords;
  const view = {
    get state() {
      return state;
    },
    dispatch: (spec: unknown) => {
      dispatches.push(spec);
      state = state.update(spec as TransactionSpec).state;
    },
    posAtCoords: () => posAtCoordsResult,
    focus: () => undefined,
  };
  return { view, dispatches, currentState: () => state };
};

/** Let chained promise callbacks settle without touching real timers. */
const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 8; turn += 1) await Promise.resolve();
};

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
};

const createDeferred = <T,>(): Deferred<T> => {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const createMouseEvent = (
  options: { button?: number; ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean } = {},
) => {
  const state = { defaultPrevented: false, preventCount: 0 };
  const event = {
    button: options.button ?? 0,
    ctrlKey: options.ctrlKey ?? false,
    metaKey: options.metaKey ?? false,
    altKey: options.altKey ?? false,
    shiftKey: false,
    clientX: 10,
    clientY: 20,
    preventDefault: () => {
      state.defaultPrevented = true;
      state.preventCount += 1;
    },
    stopPropagation: () => undefined,
  };
  return { event, state };
};

// `EditorView.domEventHandlers` keeps the handler on the plugin it returns, so
// the mousedown contract is observable without a DOM by scanning the extension.
type MouseDownHandler = (event: unknown, view: unknown) => boolean;

const findMousedownHandler = (extension: unknown): MouseDownHandler | null => {
  const seen = new Set<unknown>();
  const visit = (value: unknown, depth: number): MouseDownHandler | null => {
    if (value === null || typeof value !== 'object' || depth > 5 || seen.has(value)) return null;
    seen.add(value);
    try {
      const handlers = (value as { domEventHandlers?: Record<string, unknown> }).domEventHandlers;
      if (handlers && typeof handlers.mousedown === 'function') {
        return handlers.mousedown as MouseDownHandler;
      }
    } catch {
      return null;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        const found = visit(item, depth + 1);
        if (found) return found;
      }
      return null;
    }
    for (const key of Object.keys(value)) {
      let child: unknown;
      try {
        child = (value as Record<string, unknown>)[key];
      } catch {
        continue;
      }
      const found = visit(child, depth + 1);
      if (found) return found;
    }
    return null;
  };
  return visit(extension, 0);
};

beforeEach(() => {
  lookups.length = 0;
  events.length = 0;
  definitionRequests.length = 0;
  commandCalls.length = 0;
  displayFileCalls.length = 0;
  pluginsByFeature = {};
  attachedByView.clear();
  syncCalls = 0;
  jumpToDefinitionRequestsDefinition = true;
});

describe('rangeContainsPosition', () => {
  const range = span(pos(2, 4), pos(2, 9));

  test('treats both range boundaries as inside', () => {
    expect(rangeContainsPosition(range, pos(2, 4))).toBe(true);
    expect(rangeContainsPosition(range, pos(2, 6))).toBe(true);
    expect(rangeContainsPosition(range, pos(2, 9))).toBe(true);
  });

  test('rejects positions before the start and after the end on the same line', () => {
    expect(rangeContainsPosition(range, pos(2, 3))).toBe(false);
    expect(rangeContainsPosition(range, pos(2, 10))).toBe(false);
  });

  test('compares the line before the character', () => {
    // Same character as the range end, but an earlier line.
    expect(rangeContainsPosition(range, pos(1, 9))).toBe(false);
    // Earlier character than the range start, but a later line.
    expect(rangeContainsPosition(range, pos(3, 0))).toBe(false);

    const multiLine = span(pos(1, 5), pos(3, 2));
    // Any character on a line strictly between start and end belongs to the range.
    expect(rangeContainsPosition(multiLine, pos(2, 0))).toBe(true);
    expect(rangeContainsPosition(multiLine, pos(2, 99))).toBe(true);
    expect(rangeContainsPosition(multiLine, pos(1, 4))).toBe(false);
    expect(rangeContainsPosition(multiLine, pos(3, 3))).toBe(false);
    expect(rangeContainsPosition(multiLine, pos(0, 6))).toBe(false);
    expect(rangeContainsPosition(multiLine, pos(4, 0))).toBe(false);
  });

  test('accepts a zero-length range only at its own position', () => {
    const empty = span(pos(0, 0), pos(0, 0));
    expect(rangeContainsPosition(empty, pos(0, 0))).toBe(true);
    expect(rangeContainsPosition(empty, pos(0, 1))).toBe(false);
    expect(rangeContainsPosition(empty, pos(1, 0))).toBe(false);
  });

  test('returns false for malformed ranges without throwing', () => {
    const position = pos(1, 2);
    const malformedRanges: unknown[] = [
      null,
      undefined,
      'range',
      42,
      {},
      { start: pos(1, 0) },
      { end: pos(1, 4) },
      { start: null, end: pos(1, 4) },
      { start: pos(1, 0), end: null },
      { start: { line: 1 }, end: pos(1, 4) },
      { start: { line: 1, character: '0' }, end: pos(1, 4) },
      { start: pos(1, 0), end: { line: 1, character: '4' } },
      { start: pos(-1, 0), end: pos(1, 4) },
      { start: pos(1, -1), end: pos(1, 4) },
      { start: pos(1.5, 0), end: pos(2, 0) },
      { start: pos(1, 0.5), end: pos(2, 0) },
      { start: pos(Number.NaN, 0), end: pos(2, 0) },
    ];

    for (const candidate of malformedRanges) {
      expect(() => rangeContainsPosition(candidate as LspRange, position)).not.toThrow();
      expect(rangeContainsPosition(candidate as LspRange, position)).toBe(false);
    }
  });

  test('returns false for malformed positions without throwing', () => {
    const target = span(pos(1, 0), pos(1, 4));
    const malformedPositions: unknown[] = [
      null,
      undefined,
      'position',
      42,
      {},
      { line: 1 },
      { character: 2 },
      { line: '1', character: 2 },
      { line: 1, character: '2' },
      { line: 1, character: 2.5 },
      { line: 1.5, character: 2 },
      { line: -1, character: 0 },
      { line: 1, character: -1 },
      { line: Number.NaN, character: 0 },
      { line: 1, character: Number.NaN },
    ];

    for (const candidate of malformedPositions) {
      expect(() => rangeContainsPosition(target, candidate as LspPosition)).not.toThrow();
      expect(rangeContainsPosition(target, candidate as LspPosition)).toBe(false);
    }
  });

  test('does not mutate its inputs', () => {
    const frozenRange = freezeRange(span(pos(2, 4), pos(2, 9)));
    const frozenPosition = Object.freeze(pos(2, 6));

    expect(rangeContainsPosition(frozenRange, frozenPosition)).toBe(true);
    expect(frozenRange).toEqual(span(pos(2, 4), pos(2, 9)));
    expect(frozenPosition).toEqual(pos(2, 6));
  });
});

describe('normalizeDefinitionResult', () => {
  const first = location('file:///workspace/a.ts', span(pos(0, 0), pos(0, 5)));
  const second = location('file:///workspace/b.ts', span(pos(3, 2), pos(3, 8)));

  test('returns an empty list for null and undefined', () => {
    expect(normalizeDefinitionResult(null)).toEqual([]);
    expect(normalizeDefinitionResult(undefined)).toEqual([]);
  });

  test('accepts a single Location', () => {
    expect(normalizeDefinitionResult(first)).toEqual([first]);
  });

  test('keeps an array of Locations in input order', () => {
    expect(normalizeDefinitionResult([second, first])).toEqual([second, first]);
  });

  test('accepts a single LocationLink and uses targetSelectionRange', () => {
    const link = {
      targetUri: 'file:///workspace/c.ts',
      targetSelectionRange: span(pos(4, 1), pos(4, 6)),
      targetRange: span(pos(4, 0), pos(6, 1)),
    };

    expect(normalizeDefinitionResult(link)).toEqual([
      location('file:///workspace/c.ts', span(pos(4, 1), pos(4, 6))),
    ]);
  });

  test('falls back to targetRange when a LocationLink has no targetSelectionRange', () => {
    const link = {
      targetUri: 'file:///workspace/c.ts',
      targetRange: span(pos(4, 0), pos(6, 1)),
    };

    expect(normalizeDefinitionResult(link)).toEqual([
      location('file:///workspace/c.ts', span(pos(4, 0), pos(6, 1))),
    ]);
  });

  test('normalizes a mixed array of Locations and LocationLinks in input order', () => {
    const link = {
      targetUri: 'file:///workspace/c.ts',
      targetSelectionRange: span(pos(1, 1), pos(1, 4)),
      targetRange: span(pos(0, 0), pos(9, 0)),
    };
    const plainLink = {
      targetUri: 'file:///workspace/d.ts',
      targetRange: span(pos(7, 0), pos(7, 3)),
    };

    expect(normalizeDefinitionResult([first, link, second, plainLink])).toEqual([
      first,
      location('file:///workspace/c.ts', span(pos(1, 1), pos(1, 4))),
      second,
      location('file:///workspace/d.ts', span(pos(7, 0), pos(7, 3))),
    ]);
  });

  test('drops malformed entries while keeping valid ones in input order', () => {
    const validRange = span(pos(1, 0), pos(1, 3));
    const input: unknown[] = [
      first,
      null,
      undefined,
      'file:///workspace/x.ts',
      42,
      {},
      [],
      [first],
      { uri: 'file:///workspace/x.ts' },
      { uri: 42, range: validRange },
      { uri: 'file:///workspace/x.ts', range: null },
      { uri: 'file:///workspace/x.ts', range: { start: pos(1, 0) } },
      { uri: 'file:///workspace/x.ts', range: { start: pos(1, 0), end: { line: 1 } } },
      { targetUri: 'file:///workspace/y.ts' },
      { targetUri: 'file:///workspace/y.ts', targetRange: null },
      { targetUri: 'file:///workspace/y.ts', targetSelectionRange: null },
      { targetUri: 7, targetRange: validRange },
      { targetUri: 'file:///workspace/y.ts', targetSelectionRange: span(pos(2, 1), pos(2, 4)) },
      second,
    ];

    expect(normalizeDefinitionResult(input)).toEqual([
      first,
      location('file:///workspace/y.ts', span(pos(2, 1), pos(2, 4))),
      second,
    ]);
  });

  test('returns an empty list for non-object input', () => {
    for (const candidate of ['text', 42, true, () => undefined]) {
      expect(normalizeDefinitionResult(candidate)).toEqual([]);
    }
  });

  test('never throws for malformed input', () => {
    const candidates: unknown[] = [
      null,
      undefined,
      'text',
      42,
      true,
      {},
      [],
      [null, undefined, 17, 'x', [], {}],
      { uri: 'file:///workspace/x.ts', range: 'broken' },
      { targetUri: 'file:///workspace/y.ts', targetSelectionRange: 5, targetRange: 6 },
      Symbol('location'),
    ];

    for (const candidate of candidates) {
      expect(() => normalizeDefinitionResult(candidate)).not.toThrow();
    }
  });

  test('does not mutate the input array or its entries', () => {
    const frozenLocation = freezeLocation(
      location('file:///workspace/a.ts', span(pos(0, 0), pos(0, 5))),
    );
    const linkRange = freezeRange(span(pos(1, 1), pos(1, 4)));
    const linkTargetRange = freezeRange(span(pos(0, 0), pos(9, 0)));
    const frozenLink = Object.freeze({
      targetUri: 'file:///workspace/c.ts',
      targetSelectionRange: linkRange,
      targetRange: linkTargetRange,
    });
    const input = Object.freeze([frozenLocation, frozenLink]);
    const snapshot = [structuredClone(frozenLocation), structuredClone(frozenLink)];

    const normalized = normalizeDefinitionResult(input);

    expect(input).toEqual(snapshot);
    expect(normalized).toEqual([
      frozenLocation,
      location('file:///workspace/c.ts', span(pos(1, 1), pos(1, 4))),
    ]);
  });
});

describe('decideNavigation', () => {
  const uri = 'file:///workspace/demo.ts';
  const declarationRange = span(pos(4, 6), pos(4, 9));

  test('returns references when the cursor sits on a declaration in the same document', () => {
    const decision: NavigationDecision = decideNavigation({
      uri,
      position: pos(4, 7),
      locations: [location(uri, declarationRange)],
    });

    expect(decision).toBe('references');
  });

  test('returns references when the cursor is exactly at either range boundary', () => {
    expect(
      decideNavigation({
        uri,
        position: pos(4, 6),
        locations: [location(uri, declarationRange)],
      }),
    ).toBe('references');
    expect(
      decideNavigation({
        uri,
        position: pos(4, 9),
        locations: [location(uri, declarationRange)],
      }),
    ).toBe('references');
  });

  test('returns references when any of several locations contains the cursor', () => {
    const decision = decideNavigation({
      uri,
      position: pos(4, 7),
      locations: [
        location('file:///workspace/other.ts', span(pos(0, 0), pos(0, 3))),
        location(uri, span(pos(1, 0), pos(1, 4))),
        location(uri, declarationRange),
      ],
    });

    expect(decision).toBe('references');
  });

  test('returns definition when the same document has a location elsewhere', () => {
    const decision = decideNavigation({
      uri,
      position: pos(10, 0),
      locations: [location(uri, declarationRange)],
    });

    expect(decision).toBe('definition');
  });

  test('returns definition when only other documents have locations', () => {
    const decision = decideNavigation({
      uri,
      position: pos(4, 7),
      locations: [
        location('file:///workspace/other.ts', span(pos(0, 0), pos(0, 3))),
        location('file:///workspace/third.ts', span(pos(2, 2), pos(2, 6))),
      ],
    });

    expect(decision).toBe('definition');
  });

  test('returns definition when the same document location has a malformed range', () => {
    const malformedRange = { start: pos(4, 6), end: null } as unknown as LspRange;
    const decision = decideNavigation({
      uri,
      position: pos(4, 7),
      locations: [location(uri, malformedRange)],
    });

    expect(decision).toBe('definition');
  });

  test('returns none when there are no locations', () => {
    expect(decideNavigation({ uri, position: pos(4, 7), locations: [] })).toBe('none');
  });

  test('does not mutate the input locations', () => {
    const frozen = Object.freeze([
      freezeLocation(location(uri, span(pos(4, 6), pos(4, 9)))),
      freezeLocation(location('file:///workspace/other.ts', span(pos(0, 0), pos(0, 3)))),
    ]);
    const snapshot = frozen.map((entry) => structuredClone(entry));

    expect(decideNavigation({ uri, position: pos(4, 7), locations: frozen })).toBe('references');
    expect(frozen).toEqual(snapshot);
  });
});

describe('navigateSymbol', () => {
  test('returns false and requests nothing when no LSP plugin is attached', () => {
    const { view } = createFakeView({ head: CURSOR_OFFSET });

    const handled = navigateSymbol(view as unknown as EditorView);

    expect(handled).toBe(false);
    expect(definitionRequests).toHaveLength(0);
    expect(commandCalls).toHaveLength(0);
    expect(lookups.map((entry) => entry.feature)).toEqual(['definition', 'references']);
  });

  test('requests textDocument/definition for the selection head after syncing', async () => {
    const plugin = createFakePlugin();
    pluginsByFeature = { definition: plugin };
    const { view } = createFakeView({ head: CURSOR_OFFSET });

    const handled = navigateSymbol(view as unknown as EditorView);
    expect(handled).toBe(true);
    await settle();

    expect(lookups[0]?.feature).toBe('definition');
    expect(lookups[0]?.view).toBe(view);
    expect(definitionRequests).toHaveLength(1);
    expect(definitionRequests[0].method).toBe('textDocument/definition');
    expect(definitionRequests[0].params).toEqual({
      textDocument: { uri: plugin.uri },
      position: { line: 0, character: CURSOR_OFFSET },
    });
    expect(syncCalls).toBeGreaterThan(0);
    expect(events.indexOf('sync')).toBeGreaterThanOrEqual(0);
    expect(events.indexOf('sync')).toBeLessThan(
      events.indexOf('request:textDocument/definition'),
    );
  });

  test('hands another-document definition to the owning workspace instead of jumping', async () => {
    const plugin = createFakePlugin();
    pluginsByFeature = { definition: plugin };
    const { view, dispatches } = createFakeView({ head: CURSOR_OFFSET });

    expect(navigateSymbol(view as unknown as EditorView)).toBe(true);
    await settle();
    definitionRequests[0].resolve([
      location('file:///workspace/other.ts', span(pos(0, 0), pos(0, 3))),
    ]);
    await settle();

    expect(displayFileCalls).toEqual([{ uri: 'file:///workspace/other.ts', owner: plugin.uri }]);
    expect(dispatches).toHaveLength(0);
    expect(commandCalls).toHaveLength(0);
    expectSingleDefinitionRequest();
  });

  test('shows references when the server returns the declaration under the cursor', async () => {
    const plugin = createFakePlugin();
    pluginsByFeature = { definition: plugin };
    const { view } = createFakeView({ head: CURSOR_OFFSET });

    expect(navigateSymbol(view as unknown as EditorView)).toBe(true);
    await settle();
    definitionRequests[0].resolve([location(plugin.uri, span(pos(0, 10), pos(0, 20)))]);
    await settle();

    expect(commandCalls.map((call) => call.command)).toEqual(['findReferences']);
    expect(commandCalls[0]?.view).toBe(view);
  });

  test('normalizes a LocationLink before deciding what to run', async () => {
    const plugin = createFakePlugin();
    pluginsByFeature = { definition: plugin };
    const { view } = createFakeView({ head: CURSOR_OFFSET });

    expect(navigateSymbol(view as unknown as EditorView)).toBe(true);
    await settle();
    definitionRequests[0].resolve({
      targetUri: plugin.uri,
      targetSelectionRange: span(pos(0, 13), pos(0, 16)),
      targetRange: span(pos(0, 0), pos(0, 20)),
    });
    await settle();

    expect(commandCalls.map((call) => call.command)).toEqual(['findReferences']);
  });

  test('does nothing when the definition result is empty or malformed', async () => {
    const plugin = createFakePlugin();
    pluginsByFeature = { definition: plugin };

    for (const value of [null, undefined, [], 'not-a-location']) {
      definitionRequests.length = 0;
      commandCalls.length = 0;
      displayFileCalls.length = 0;
      events.length = 0;
      const { view, dispatches } = createFakeView({ head: CURSOR_OFFSET });

      expect(navigateSymbol(view as unknown as EditorView)).toBe(true);
      await settle();
      expect(definitionRequests).toHaveLength(1);
      definitionRequests[0].resolve(value);
      await settle();

      expect(dispatches).toHaveLength(0);
      expect(displayFileCalls).toHaveLength(0);
      expect(commandCalls).toHaveLength(0);
      expectSingleDefinitionRequest();
    }
  });

  test('falls back to findReferences when only references are available', async () => {
    const plugin = createFakePlugin({ supportsDefinition: false });
    pluginsByFeature = { references: plugin };
    const { view } = createFakeView({ head: CURSOR_OFFSET });

    expect(navigateSymbol(view as unknown as EditorView)).toBe(true);
    await settle();

    expect(definitionRequests).toHaveLength(0);
    expect(commandCalls.map((call) => call.command)).toEqual(['findReferences']);
    expect(commandCalls[0]?.view).toBe(view);
    expect(lookups.map((entry) => entry.feature)).toEqual(['definition', 'references']);
  });

  test('ignores a stale definition response from an earlier navigation', async () => {
    const plugin = createFakePlugin();
    pluginsByFeature = { definition: plugin };
    const { view, dispatches, currentState } = createFakeView({ head: CURSOR_OFFSET });

    expect(navigateSymbol(view as unknown as EditorView)).toBe(true);
    await settle();
    expect(navigateSymbol(view as unknown as EditorView)).toBe(true);
    await settle();
    expect(definitionRequests).toHaveLength(2);

    // The newer navigation resolves first and wins.
    definitionRequests[1].resolve([location(plugin.uri, span(pos(0, 3), pos(0, 5)))]);
    await settle();
    expect(currentState().selection.main.head).toBe(3);

    // The older response would have chosen references; it must be dropped.
    definitionRequests[0].resolve([location(plugin.uri, span(pos(0, 10), pos(0, 20)))]);
    await settle();

    expect(currentState().selection.main.head).toBe(3);
    expect(dispatches).toHaveLength(1);
    expect(commandCalls).toHaveLength(0);
  });

  test('contains a rejected definition request without running a command', async () => {
    const plugin = createFakePlugin();
    pluginsByFeature = { definition: plugin };
    const { view, dispatches } = createFakeView({ head: CURSOR_OFFSET });

    expect(navigateSymbol(view as unknown as EditorView)).toBe(true);
    await settle();
    definitionRequests[0].reject(new Error('server unavailable'));
    await settle();

    expect(dispatches).toHaveLength(0);
    expect(displayFileCalls).toHaveLength(0);
    expect(commandCalls).toHaveLength(0);
  });
});

describe('navigationExtension', () => {
  test('returns an extension accepted by EditorState', () => {
    const state = EditorState.create({ doc: DOCUMENT, extensions: navigationExtension() });
    expect(state.doc.toString()).toBe(DOCUMENT);
  });

  test('binds Mod-b to navigateSymbol', () => {
    const state = EditorState.create({ doc: DOCUMENT, extensions: navigationExtension() });
    const bindings = state.facet(keymap).flatMap((group) => [...group]);
    const modB = bindings.find((binding) => binding.key === 'Mod-b');

    expect(modB).toBeDefined();
    expect(modB?.run).toBe(navigateSymbol);
  });

  test('handles Ctrl+left click by moving the selection and running navigateSymbol', async () => {
    const plugin = createFakePlugin();
    pluginsByFeature = { definition: plugin };
    const { view, dispatches, currentState } = createFakeView({
      head: 0,
      posAtCoords: CURSOR_OFFSET,
    });
    const handler = findMousedownHandler(navigationExtension());
    if (!handler) throw new Error('navigationExtension() has no mousedown handler');
    const { event, state } = createMouseEvent({ button: 0, ctrlKey: true });

    expect(handler(event, view)).toBe(true);
    await settle();

    expect(state.defaultPrevented).toBe(true);
    expect(dispatches.length).toBeGreaterThan(0);
    expect(currentState().selection.main.head).toBe(CURSOR_OFFSET);
    expect(definitionRequests).toHaveLength(1);
    expect(definitionRequests[0].params).toEqual({
      textDocument: { uri: plugin.uri },
      position: { line: 0, character: CURSOR_OFFSET },
    });
  });

  test('handles Cmd+left click the same way', async () => {
    const plugin = createFakePlugin();
    pluginsByFeature = { definition: plugin };
    const { view, currentState } = createFakeView({ head: 0, posAtCoords: CURSOR_OFFSET });
    const handler = findMousedownHandler(navigationExtension());
    if (!handler) throw new Error('navigationExtension() has no mousedown handler');
    const { event, state } = createMouseEvent({ button: 0, metaKey: true });

    expect(handler(event, view)).toBe(true);
    await settle();

    expect(state.defaultPrevented).toBe(true);
    expect(currentState().selection.main.head).toBe(CURSOR_OFFSET);
    expect(definitionRequests).toHaveLength(1);
  });

  test('ignores clicks without Ctrl/Cmd or without the left button', () => {
    const handler = findMousedownHandler(navigationExtension());
    if (!handler) throw new Error('navigationExtension() has no mousedown handler');

    const ignoredClicks = [
      { button: 0, ctrlKey: false, metaKey: false },
      { button: 2, ctrlKey: true, metaKey: false },
      { button: 2, ctrlKey: false, metaKey: true },
      { button: 0, ctrlKey: false, metaKey: false, altKey: true },
    ];

    for (const options of ignoredClicks) {
      const { view, dispatches, currentState } = createFakeView({
        head: 0,
        posAtCoords: CURSOR_OFFSET,
      });
      const { event, state } = createMouseEvent(options);

      expect(handler(event, view)).toBe(false);
      expect(state.defaultPrevented).toBe(false);
      expect(dispatches).toHaveLength(0);
      expect(currentState().selection.main.head).toBe(0);
      expect(definitionRequests).toHaveLength(0);
      expect(commandCalls).toHaveLength(0);
    }
  });
});

describe('navigateSymbol plugin selection', () => {
  test('sends the definition request to the highest-priority plugin that advertises definition support', async () => {
    // Both servers are attached to the same editor. `incapable` wins priority
    // for the definition feature, but its server never advertised
    // `definitionProvider`, so the request must go to `capable` instead.
    const incapable = createFakePlugin({
      uri: 'file:///workspace/incapable.ts',
      definitionProvider: false,
      referencesProvider: false,
    });
    const capable = createFakePlugin({ uri: 'file:///workspace/capable.ts' });
    const { view } = createFakeView({ head: CURSOR_OFFSET });
    attachPlugins(view, [incapable, capable]);

    expect(navigateSymbol(view as unknown as EditorView)).toBe(true);
    await settle();

    expect(definitionRequests).toHaveLength(1);
    expect(definitionRequests[0].uri).toBe(capable.uri);
    expect(definitionRequests[0].uri).not.toBe(incapable.uri);

    definitionRequests[0].resolve([
      location('file:///workspace/other.ts', span(pos(0, 0), pos(0, 3))),
    ]);
    await settle();

    // The fallback must ask the plugin that served the request, not another server.
    expect(displayFileCalls).toEqual([{ uri: 'file:///workspace/other.ts', owner: capable.uri }]);
    expect(commandCalls).toHaveLength(0);
  });

  test('does not consume the gesture when no attached plugin can serve definition or references', () => {
    const incapable = createFakePlugin({
      uri: 'file:///workspace/incapable.ts',
      definitionProvider: false,
      referencesProvider: false,
    });
    const { view } = createFakeView({ head: CURSOR_OFFSET });
    attachPlugins(view, [incapable]);

    expect(navigateSymbol(view as unknown as EditorView)).toBe(false);
    expect(definitionRequests).toHaveLength(0);
    expect(commandCalls).toHaveLength(0);
  });

  test('falls back to a references-capable plugin when no attached plugin can serve definitions', async () => {
    const definitionless = createFakePlugin({
      uri: 'file:///workspace/definitionless.ts',
      definitionProvider: false,
      referencesProvider: false,
    });
    const referencesOnly = createFakePlugin({
      uri: 'file:///workspace/references.ts',
      supportsDefinition: false,
      definitionProvider: false,
      referencesProvider: true,
    });
    const { view } = createFakeView({ head: CURSOR_OFFSET });
    attachPlugins(view, [definitionless, referencesOnly]);

    expect(navigateSymbol(view as unknown as EditorView)).toBe(true);
    await settle();

    expect(definitionRequests).toHaveLength(0);
    expect(commandCalls.map((call) => call.command)).toEqual(['findReferences']);
    expect(commandCalls[0]?.view).toBe(view);
  });

  test('skips a higher-priority plugin whose definition capability is not yet known', async () => {
    // The library answers `null` while the server's capabilities are unset. The
    // uninitialized server must not steal the gesture from a ready server.
    const uninitialized = createFakePlugin({
      uri: 'file:///workspace/uninitialized.ts',
      definitionProvider: null,
      referencesProvider: null,
    });
    const ready = createFakePlugin({ uri: 'file:///workspace/ready.ts' });
    const { view } = createFakeView({ head: CURSOR_OFFSET });
    attachPlugins(view, [uninitialized, ready]);

    expect(navigateSymbol(view as unknown as EditorView)).toBe(true);
    await settle();

    expect(definitionRequests).toHaveLength(1);
    expect(definitionRequests[0].uri).toBe(ready.uri);
    expect(definitionRequests[0].uri).not.toBe(uninitialized.uri);
    expect(definitionRequests[0].method).toBe('textDocument/definition');
    expect(definitionRequests[0].params).toEqual({
      textDocument: { uri: ready.uri },
      position: { line: 0, character: CURSOR_OFFSET },
    });
  });

  test('does not consume the gesture when every attached plugin answers null for both capabilities', () => {
    const uninitializedDefinition = createFakePlugin({
      uri: 'file:///workspace/uninitialized-a.ts',
      definitionProvider: null,
      referencesProvider: null,
    });
    const uninitializedReferences = createFakePlugin({
      uri: 'file:///workspace/uninitialized-b.ts',
      definitionProvider: null,
      referencesProvider: null,
    });
    const { view } = createFakeView({ head: CURSOR_OFFSET });
    attachPlugins(view, [uninitializedDefinition, uninitializedReferences]);

    expect(navigateSymbol(view as unknown as EditorView)).toBe(false);
    expect(definitionRequests).toHaveLength(0);
    expect(commandCalls).toHaveLength(0);
  });

  test('keeps permissive navigation for a client without a capability probe', async () => {
    const legacy = createFakePlugin({
      uri: 'file:///workspace/legacy.ts',
      hasCapabilityProbe: false,
    });
    const { view } = createFakeView({ head: CURSOR_OFFSET });
    attachPlugins(view, [legacy]);

    expect(navigateSymbol(view as unknown as EditorView)).toBe(true);
    await settle();

    expect(definitionRequests).toHaveLength(1);
    expect(definitionRequests[0].uri).toBe(legacy.uri);
  });
});

describe('navigateSymbol per-view staleness scope', () => {
  test('keeps view A navigation alive when view B starts its own navigation', async () => {
    const pluginA = createFakePlugin({ uri: 'file:///workspace/a.ts' });
    const pluginB = createFakePlugin({ uri: 'file:///workspace/b.ts' });
    const viewA = createFakeView({ head: CURSOR_OFFSET });
    const viewB = createFakeView({ head: CURSOR_OFFSET });
    attachPlugins(viewA.view, [pluginA]);
    attachPlugins(viewB.view, [pluginB]);

    // View A starts a navigation that stays pending while view B navigates too.
    expect(navigateSymbol(viewA.view as unknown as EditorView)).toBe(true);
    await settle();
    expect(navigateSymbol(viewB.view as unknown as EditorView)).toBe(true);
    await settle();
    expect(definitionRequests).toHaveLength(2);

    const requestA = definitionRequests.find((request) => request.uri === pluginA.uri);
    const requestB = definitionRequests.find((request) => request.uri === pluginB.uri);
    if (!requestA || !requestB) throw new Error('each view must have requested a definition');

    requestA.resolve([location(pluginA.uri, span(pos(0, 3), pos(0, 5)))]);
    await settle();

    // View B's navigation must not supersede view A's in-flight request.
    expect(viewA.currentState().selection.main.head).toBe(3);
    expect(viewB.currentState().selection.main.head).toBe(CURSOR_OFFSET);

    // View B's own response still applies once it resolves.
    requestB.resolve([location(pluginB.uri, span(pos(0, 3), pos(0, 5)))]);
    await settle();

    expect(viewA.currentState().selection.main.head).toBe(3);
    expect(viewB.currentState().selection.main.head).toBe(3);
    expect(commandCalls).toHaveLength(0);
  });
});

const definitionRequestEvents = (): number =>
  events.filter((event) => event === 'request:textDocument/definition').length;

/**
 * One gesture, one `textDocument/definition` request. The mocked
 * `jumpToDefinition` command is armed to issue a second request (see the module
 * mock), so a regression that reaches it makes the event count disagree with the
 * request count.
 */
const expectSingleDefinitionRequest = (): void => {
  expect(definitionRequests).toHaveLength(1);
  expect(definitionRequestEvents()).toBe(1);
};

type GestureStarted = {
  plugin: FakeLspPlugin;
  view: unknown;
  dispatches: unknown[];
  currentState: () => EditorState;
  /** Dispatches the gesture itself produced; a result must not add any. */
  gestureDispatchCount: number;
};

/** Run a Ctrl+click gesture and leave its definition request pending. */
const startGesture = async (options: {
  revealLocation?: RevealLocation;
  displayFile?: DisplayFileStub;
  hasWorkspace?: boolean;
  doc?: string;
} = {}): Promise<GestureStarted> => {
  const plugin = createFakePlugin({
    displayFile: options.displayFile,
    hasWorkspace: options.hasWorkspace,
  });
  pluginsByFeature = { definition: plugin };
  const { view, dispatches, currentState } = createFakeView({
    head: CURSOR_OFFSET,
    posAtCoords: CURSOR_OFFSET,
    doc: options.doc,
  });
  const extension = navigationExtension(
    options.revealLocation ? { revealLocation: options.revealLocation } : undefined,
  );
  const handler = findMousedownHandler(extension);
  if (!handler) throw new Error('navigationExtension() has no mousedown handler');
  const { event } = createMouseEvent({ button: 0, ctrlKey: true });

  expect(handler(event, view)).toBe(true);
  await settle();
  expect(definitionRequests).toHaveLength(1);
  return { plugin, view, dispatches, currentState, gestureDispatchCount: dispatches.length };
};

/** Run a gesture and resolve its definition request with the given result. */
const runGesture = async (options: {
  revealLocation?: RevealLocation;
  displayFile?: DisplayFileStub;
  hasWorkspace?: boolean;
  doc?: string;
  resolve: (plugin: FakeLspPlugin) => unknown;
}): Promise<GestureStarted> => {
  const started = await startGesture(options);
  definitionRequests[0].resolve(options.resolve(started.plugin));
  await settle();
  return started;
};

describe('navigationExtension revealLocation', () => {
  test('reveals the first location in another file instead of jumping', async () => {
    const revealCalls: Array<{ uri: string; position: LspPosition }> = [];
    const revealLocation: RevealLocation = (uri, position) => {
      revealCalls.push({ uri, position });
      return true;
    };
    const target = location('file:///workspace/other.ts', span(pos(2, 3), pos(2, 6)));
    const later = location('file:///workspace/third.ts', span(pos(0, 0), pos(0, 2)));

    const { dispatches, gestureDispatchCount } = await runGesture({
      revealLocation,
      resolve: () => [target, later],
    });

    expect(revealCalls).toEqual([{ uri: target.uri, position: target.range.start }]);
    expect(dispatches).toHaveLength(gestureDispatchCount);
    expect(displayFileCalls).toHaveLength(0);
    expect(commandCalls).toHaveLength(0);
    expectSingleDefinitionRequest();
  });

  test("falls back to the owning client's workspace when revealLocation returns false", async () => {
    const revealCalls: Array<{ uri: string; position: LspPosition }> = [];
    const revealLocation: RevealLocation = (uri, position) => {
      revealCalls.push({ uri, position });
      return false;
    };
    // The target document is much shorter than the server's position, so the
    // clamp applied to the returned view is observable.
    const targetView = createFakeView({ doc: 'alpha\nbeta' });
    const target = location('file:///workspace/other.ts', span(pos(9, 40), pos(9, 44)));
    const later = location('file:///workspace/third.ts', span(pos(0, 0), pos(0, 2)));

    const { plugin, dispatches, gestureDispatchCount } = await runGesture({
      revealLocation,
      displayFile: () => Promise.resolve(targetView.view),
      resolve: () => [target, later],
    });

    expect(revealCalls).toEqual([{ uri: target.uri, position: target.range.start }]);
    expect(displayFileCalls).toEqual([{ uri: target.uri, owner: plugin.uri }]);
    expect(dispatches).toHaveLength(gestureDispatchCount);
    // `pos(9, 40)` clamps onto the end of the target document's last line.
    expect(targetView.currentState().selection.main.head).toBe(10);
    expect(targetView.dispatches).toHaveLength(1);
    const [selectionSpec] = targetView.dispatches as Array<{ scrollIntoView?: boolean }>;
    expect(selectionSpec.scrollIntoView).toBe(true);
    expect(commandCalls).toHaveLength(0);
    expectSingleDefinitionRequest();
  });

  test('moves the selection for a definition in the same file instead of jumping', async () => {
    const revealCalls: Array<{ uri: string; position: LspPosition }> = [];
    const revealLocation: RevealLocation = (uri, position) => {
      revealCalls.push({ uri, position });
      return true;
    };

    const { dispatches, currentState, gestureDispatchCount } = await runGesture({
      revealLocation,
      // Same document, but the range does not contain the cursor, so this is a
      // definition jump rather than a references request.
      resolve: (plugin) => [location(plugin.uri, span(pos(0, 3), pos(0, 5)))],
    });

    expect(revealCalls).toHaveLength(0);
    expect(commandCalls).toHaveLength(0);
    expect(displayFileCalls).toHaveLength(0);
    expectSingleDefinitionRequest();
    expect(dispatches).toHaveLength(gestureDispatchCount + 1);
    // The fake plugin maps a position to its character offset.
    expect(currentState().selection.main.head).toBe(3);
    const lastDispatch = dispatches[dispatches.length - 1] as { scrollIntoView?: boolean };
    expect(lastDispatch.scrollIntoView).toBe(true);
  });

  test('still opens references when the server returns the declaration under the cursor', async () => {
    const revealCalls: Array<{ uri: string; position: LspPosition }> = [];
    const revealLocation: RevealLocation = (uri, position) => {
      revealCalls.push({ uri, position });
      return true;
    };

    await runGesture({
      revealLocation,
      resolve: (plugin) => [location(plugin.uri, span(pos(0, 10), pos(0, 20)))],
    });

    expect(revealCalls).toHaveLength(0);
    expect(commandCalls.map((call) => call.command)).toEqual(['findReferences']);
  });
});

describe('definition fallback without a reveal hook', () => {
  test('clamps a same-file definition onto the current document', async () => {
    const plugin = createFakePlugin();
    pluginsByFeature = { definition: plugin };
    const cases: Array<{ start: LspPosition; expectedHead: number }> = [
      // A character past the end of line 2 (`foo();`, length 6) clamps to it.
      { start: pos(1, 99), expectedHead: 19 },
      // A line past the end of the document lands on the last (empty) line.
      { start: pos(50, 3), expectedHead: 20 },
    ];

    for (const { start, expectedHead } of cases) {
      definitionRequests.length = 0;
      commandCalls.length = 0;
      displayFileCalls.length = 0;
      events.length = 0;
      const { view, dispatches, currentState } = createFakeView({ head: CURSOR_OFFSET });

      expect(navigateSymbol(view as unknown as EditorView)).toBe(true);
      await settle();
      expect(definitionRequests).toHaveLength(1);
      definitionRequests[0].resolve([
        location(plugin.uri, span(start, pos(start.line, start.character + 2))),
      ]);
      await settle();

      expect(currentState().selection.main.head).toBe(expectedHead);
      expect(dispatches).toHaveLength(1);
      const [spec] = dispatches as Array<{ scrollIntoView?: boolean }>;
      expect(spec.scrollIntoView).toBe(true);
      expect(displayFileCalls).toHaveLength(0);
      expect(commandCalls).toHaveLength(0);
      expectSingleDefinitionRequest();
    }
  });

  test('does nothing for another-file definition when no view can be displayed', async () => {
    const target = location('file:///workspace/other.ts', span(pos(2, 3), pos(2, 6)));
    const unavailable: Array<{
      displayFile?: DisplayFileStub;
      hasWorkspace?: boolean;
      expectDisplayFile: boolean;
    }> = [
      { displayFile: () => Promise.resolve(null), expectDisplayFile: true },
      { hasWorkspace: false, expectDisplayFile: false },
    ];

    for (const { displayFile, hasWorkspace, expectDisplayFile } of unavailable) {
      definitionRequests.length = 0;
      commandCalls.length = 0;
      displayFileCalls.length = 0;
      events.length = 0;

      const { plugin, dispatches, gestureDispatchCount } = await runGesture({
        displayFile,
        hasWorkspace,
        resolve: () => [target],
      });

      expect(dispatches).toHaveLength(gestureDispatchCount);
      expect(displayFileCalls).toEqual(
        expectDisplayFile ? [{ uri: target.uri, owner: plugin.uri }] : [],
      );
      expect(commandCalls).toHaveLength(0);
      expectSingleDefinitionRequest();
    }
  });

  test('drops a workspace fallback that resolves after a newer gesture superseded it', async () => {
    const pendingDisplayFile = createDeferred<unknown>();
    const targetView = createFakeView({ doc: 'alpha\nbeta' });

    const { view, plugin, dispatches, currentState, gestureDispatchCount } = await startGesture({
      displayFile: () => pendingDisplayFile.promise,
    });
    definitionRequests[0].resolve([
      location('file:///workspace/other.ts', span(pos(1, 2), pos(1, 4))),
    ]);
    await settle();
    expect(displayFileCalls).toHaveLength(1);
    expect(targetView.dispatches).toHaveLength(0);

    // A second gesture in the same view supersedes the pending fallback.
    expect(navigateSymbol(view as unknown as EditorView)).toBe(true);
    await settle();
    expect(definitionRequests).toHaveLength(2);

    pendingDisplayFile.resolve(targetView.view);
    await settle();

    expect(targetView.dispatches).toHaveLength(0);
    expect(dispatches).toHaveLength(gestureDispatchCount);
    expect(commandCalls).toHaveLength(0);

    // The newer gesture still applies its own definition.
    definitionRequests[1].resolve([location(plugin.uri, span(pos(0, 3), pos(0, 5)))]);
    await settle();
    expect(currentState().selection.main.head).toBe(3);
  });

  test('contains a rejected or throwing workspace displayFile', async () => {
    const target = location('file:///workspace/other.ts', span(pos(2, 3), pos(2, 6)));
    const failures: Array<{ displayFile: DisplayFileStub }> = [
      { displayFile: () => Promise.reject(new Error('workspace unavailable')) },
      {
        displayFile: () => {
          throw new Error('workspace unavailable');
        },
      },
    ];

    for (const { displayFile } of failures) {
      definitionRequests.length = 0;
      commandCalls.length = 0;
      displayFileCalls.length = 0;
      events.length = 0;

      const unhandled: unknown[] = [];
      const note = (error: unknown) => unhandled.push(error);
      process.on('unhandledRejection', note);
      const { plugin, view, dispatches, currentState, gestureDispatchCount } = await runGesture({
        displayFile,
        resolve: () => [target],
      });
      await settle();
      process.off('unhandledRejection', note);

      expect(unhandled).toEqual([]);
      expect(displayFileCalls).toEqual([{ uri: target.uri, owner: plugin.uri }]);
      expect(dispatches).toHaveLength(gestureDispatchCount);
      expect(commandCalls).toHaveLength(0);
      expectSingleDefinitionRequest();

      // The editor stays usable: a later gesture still navigates.
      expect(navigateSymbol(view as unknown as EditorView)).toBe(true);
      await settle();
      definitionRequests[1].resolve([location(plugin.uri, span(pos(0, 3), pos(0, 5)))]);
      await settle();
      expect(currentState().selection.main.head).toBe(3);
    }
  });
});
