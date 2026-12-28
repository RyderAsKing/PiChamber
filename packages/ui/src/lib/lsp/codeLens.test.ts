import { describe, expect, test } from 'bun:test';
import { EditorState, StateEffect, type Extension, type TransactionSpec } from '@codemirror/state';
import { EditorView, showPanel, type ViewUpdate } from '@codemirror/view';
import {
  codeLensAction,
  codeLensExtension,
  runCodeLensAction,
  type LspCodeLens,
  type LspPosition,
  type LspRange,
} from './codeLens';
import type { LspLocation } from './navigation';

// codeLensExtension() renders block widgets and drives debounced per-plugin
// requests through CodeMirror's view lifecycle. This suite runs without a DOM:
// it covers the pure contract helpers, checks the extension value is valid
// CodeMirror state, and drives the plugin through a fake EditorView backed by
// a real EditorState to observe request counts and dispatched lens lines.
// Widget DOM rendering, CodeMirror's own update loop, and real LSP servers are
// left to real-app verification.

const pos = (line: number, character: number): LspPosition => ({ line, character });

const rangeAt = (start: LspPosition, end: LspPosition = start): LspRange => ({ start, end });

const lensWithArguments = (command: string, args?: unknown): LspCodeLens => ({
  range: rangeAt(pos(3, 4), pos(3, 8)),
  command: {
    title: 'lens title',
    command,
    ...(args === undefined ? {} : { arguments: args as unknown[] }),
  },
});

const lensOnLine = (line: number, character: number, command?: string): LspCodeLens => ({
  range: rangeAt(pos(line, character), pos(line, character + 1)),
  ...(command === undefined ? {} : { command: { title: command, command } }),
});

describe('codeLensAction', () => {
  test('returns null when the lens has no command', () => {
    expect(codeLensAction({ range: rangeAt(pos(1, 0)) })).toBeNull();
  });

  test('returns null when the command string is empty', () => {
    const lens: LspCodeLens = {
      range: rangeAt(pos(1, 0)),
      command: { title: 'Empty', command: '' },
    };
    expect(codeLensAction(lens)).toBeNull();
  });

  test('returns null without throwing for malformed lenses', () => {
    const malformed: unknown[] = [
      null,
      undefined,
      {},
      { range: null, command: null },
      { range: rangeAt(pos(1, 0)), command: null },
    ];

    for (const lens of malformed) {
      expect(codeLensAction(lens as LspCodeLens)).toBeNull();
    }
  });

  test('does not throw for a malformed non-string command', () => {
    const lens = {
      range: rangeAt(pos(1, 0)),
      command: { title: 'Broken', command: 42 },
    } as unknown as LspCodeLens;
    expect(() => codeLensAction(lens)).not.toThrow();
  });

  test('extracts target uri, position and arguments for editor.action.showReferences', () => {
    const lens = lensWithArguments('editor.action.showReferences', [
      'file:///workspace/demo.php',
      { line: 12, character: 7 },
      null,
    ]);

    expect(codeLensAction(lens)).toEqual({
      kind: 'references',
      uri: 'file:///workspace/demo.php',
      position: { line: 12, character: 7 },
      arguments: ['file:///workspace/demo.php', { line: 12, character: 7 }, null],
      locations: null,
    });
  });

  test('accepts zero line and character in editor.action.showReferences arguments', () => {
    const lens = lensWithArguments('editor.action.showReferences', [
      'file:///workspace/demo.php',
      { line: 0, character: 0 },
      null,
    ]);

    expect(codeLensAction(lens)).toEqual({
      kind: 'references',
      uri: 'file:///workspace/demo.php',
      position: { line: 0, character: 0 },
      arguments: ['file:///workspace/demo.php', { line: 0, character: 0 }, null],
      locations: null,
    });
  });

  test('falls back to range.start when editor.action.showReferences has no arguments', () => {
    const lens: LspCodeLens = {
      range: rangeAt(pos(3, 4), pos(3, 8)),
      command: { title: '1 reference', command: 'editor.action.showReferences' },
    };

    expect(codeLensAction(lens)).toEqual({
      kind: 'references',
      uri: '',
      position: { line: 3, character: 4 },
      arguments: [],
      locations: null,
    });
  });

  test('falls back to range.start when editor.action.showReferences position is invalid', () => {
    const invalidArguments: unknown[][] = [
      [],
      ['file:///workspace/demo.php'],
      ['file:///workspace/demo.php', null, null],
      ['file:///workspace/demo.php', undefined, null],
      ['file:///workspace/demo.php', { line: -1, character: 0 }, null],
      ['file:///workspace/demo.php', { line: 0, character: -1 }, null],
      ['file:///workspace/demo.php', { line: 1.5, character: 0 }, null],
      ['file:///workspace/demo.php', { line: 0, character: 2.5 }, null],
      ['file:///workspace/demo.php', { line: '0', character: 0 }, null],
      ['file:///workspace/demo.php', { line: 0, character: '0' }, null],
      ['file:///workspace/demo.php', { line: 0 }, null],
      ['file:///workspace/demo.php', { character: 0 }, null],
      ['file:///workspace/demo.php', [0, 0], null],
      ['file:///workspace/demo.php', '12:7', null],
    ];

    for (const args of invalidArguments) {
      const lens = lensWithArguments('editor.action.showReferences', args);
      const result = codeLensAction(lens);
      const expectedUri =
        typeof args[0] === 'string' && args[0].length > 0 ? args[0] : '';
      expect({ args, result }).toEqual({
        args,
        result: {
          kind: 'references',
          uri: expectedUri,
          position: { line: 3, character: 4 },
          arguments: args,
          locations: null,
        },
      });
    }
  });

  test('falls back to range.start when editor.action.showReferences arguments are malformed', () => {
    const malformedArguments: unknown[] = [null, 'not-an-array', { line: 1, character: 2 }, 17];

    for (const args of malformedArguments) {
      const lens = lensWithArguments('editor.action.showReferences', args);
      expect(codeLensAction(lens)).toEqual({
        kind: 'references',
        uri: '',
        position: { line: 3, character: 4 },
        arguments: [],
        locations: null,
      });
    }
  });

  test('keeps the original editor.action.showReferences arguments array by identity', () => {
    const args: unknown[] = ['file:///workspace/demo.php', { line: 2, character: 3 }, null];
    const lens = lensWithArguments('editor.action.showReferences', args);

    const action = codeLensAction(lens, 'file:///workspace/owner.ts');
    expect(action?.kind).toBe('references');
    if (action?.kind !== 'references') throw new Error('expected a references action');
    expect(action.arguments).toBe(args);
    expect(args).toEqual(['file:///workspace/demo.php', { line: 2, character: 3 }, null]);
  });

  test('uses the owner uri when editor.action.showReferences argument 0 is not a non-empty string', () => {
    const ownerUri = 'file:///workspace/owner.ts';
    const argumentSets: unknown[][] = [
      [undefined, { line: 2, character: 3 }, null],
      ['', { line: 2, character: 3 }, null],
      [null, { line: 2, character: 3 }, null],
      [42, { line: 2, character: 3 }, null],
      [{ uri: 'file:///workspace/demo.php' }, { line: 2, character: 3 }, null],
    ];

    for (const args of argumentSets) {
      const lens = lensWithArguments('editor.action.showReferences', args);
      expect(codeLensAction(lens, ownerUri)).toEqual({
        kind: 'references',
        uri: ownerUri,
        position: { line: 2, character: 3 },
        arguments: args,
        locations: null,
      });
    }
  });

  test('returns null when editor.action.showReferences has no derivable position', () => {
    const lenses: unknown[] = [
      {
        range: { start: { line: -1, character: 0 }, end: { line: 0, character: 0 } },
        command: {
          title: '1 reference',
          command: 'editor.action.showReferences',
          arguments: ['file:///workspace/demo.php', null, null],
        },
      },
      {
        range: null,
        command: {
          title: '1 reference',
          command: 'editor.action.showReferences',
          arguments: ['file:///workspace/demo.php', { line: -1, character: 0 }, null],
        },
      },
      {
        command: { title: '1 reference', command: 'editor.action.showReferences' },
      },
    ];

    for (const lens of lenses) {
      expect(() =>
        codeLensAction(lens as LspCodeLens, 'file:///workspace/owner.ts'),
      ).not.toThrow();
      expect(codeLensAction(lens as LspCodeLens, 'file:///workspace/owner.ts')).toBeNull();
    }
  });

  test('normalizes valid editor.action.showReferences argument-2 locations', () => {
    const location = {
      uri: 'file:///workspace/owner.ts',
      range: rangeAt(pos(1, 2), pos(1, 6)),
    };
    const selection = rangeAt(pos(4, 3), pos(4, 7));
    const args: unknown[] = [
      'file:///workspace/demo.php',
      { line: 2, character: 3 },
      [
        location,
        {
          targetUri: 'file:///workspace/other.ts',
          targetRange: rangeAt(pos(4, 0), pos(4, 9)),
          targetSelectionRange: selection,
        },
        null,
        { uri: 'file:///workspace/broken.ts', range: 'not-a-range' },
      ],
    ];
    const lens = lensWithArguments('editor.action.showReferences', args);

    expect(codeLensAction(lens, 'file:///workspace/owner.ts')).toEqual({
      kind: 'references',
      uri: 'file:///workspace/demo.php',
      position: { line: 2, character: 3 },
      arguments: args,
      locations: [location, { uri: 'file:///workspace/other.ts', range: selection }],
    });
  });

  test('returns null locations when editor.action.showReferences argument-2 is empty or malformed', () => {
    const malformedLocations: unknown[] = [
      null,
      [],
      'not-a-location-list',
      { uri: '', range: rangeAt(pos(0, 0), pos(0, 1)) },
      7,
      [
        null,
        42,
        { uri: '', range: rangeAt(pos(0, 0), pos(0, 1)) },
        { uri: 'file:///x.ts' },
      ],
    ];

    for (const locations of malformedLocations) {
      const args = ['file:///workspace/demo.php', { line: 2, character: 3 }, locations];
      const lens = lensWithArguments('editor.action.showReferences', args);
      expect(codeLensAction(lens, 'file:///workspace/owner.ts')).toEqual({
        kind: 'references',
        uri: 'file:///workspace/demo.php',
        position: { line: 2, character: 3 },
        arguments: args,
        locations: null,
      });
    }
  });

  test('returns a command action with empty arguments by default', () => {
    const lens: LspCodeLens = {
      range: rangeAt(pos(3, 4)),
      command: { title: 'Run test', command: 'phpunit.runTest' },
    };

    expect(codeLensAction(lens)).toEqual({
      kind: 'command',
      command: 'phpunit.runTest',
      arguments: [],
    });
  });

  test('returns a command action with empty arguments when arguments is explicitly undefined', () => {
    const lens: LspCodeLens = {
      range: rangeAt(pos(3, 4)),
      command: { title: 'Run test', command: 'phpunit.runTest', arguments: undefined },
    };

    expect(codeLensAction(lens)).toEqual({
      kind: 'command',
      command: 'phpunit.runTest',
      arguments: [],
    });
  });

  test('returns a command action preserving explicit arguments', () => {
    const args = [{ file: 'a.php' }, 1, null];
    const lens = lensWithArguments('phpunit.runTest', args);

    const action = codeLensAction(lens);
    expect(action).toEqual({
      kind: 'command',
      command: 'phpunit.runTest',
      arguments: args,
    });
    if (action?.kind !== 'command') throw new Error('expected a command action');
    expect(action.arguments).toBe(args);
  });

  test('treats command names that only resemble editor.action.showReferences as plain commands', () => {
    const lens = lensWithArguments('editor.action.showReferencesOther', [
      'file:///workspace/demo.php',
      { line: 9, character: 2 },
      null,
    ]);

    expect(codeLensAction(lens)).toEqual({
      kind: 'command',
      command: 'editor.action.showReferencesOther',
      arguments: ['file:///workspace/demo.php', { line: 9, character: 2 }, null],
    });
  });

  test('does not throw for malformed arguments on other commands', () => {
    const malformedArguments: unknown[] = [null, 'not-an-array', { limit: 5 }, 3];

    for (const args of malformedArguments) {
      const lens = lensWithArguments('my.command', args);
      expect(() => codeLensAction(lens)).not.toThrow();
      const action = codeLensAction(lens);
      expect(action?.kind).toBe('command');
      if (action?.kind === 'command') {
        expect(action.command).toBe('my.command');
      }
    }
  });
});

describe('codeLensExtension', () => {
  test('returns an extension accepted by EditorState', () => {
    const extension: Extension = codeLensExtension();
    expect(extension).not.toBeUndefined();
    expect(extension).not.toBeNull();

    const state = EditorState.create({ doc: '<?php\n', extensions: extension });
    expect(state.doc.toString()).toBe('<?php\n');
  });
});

type CodeLensRequest = {
  method: string;
  params: unknown;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
};

type FakeCodeLensProvider = { resolveProvider?: boolean };

type FakeLspPlugin = {
  uri: string;
  client: {
    connected: boolean;
    serverCapabilities: { codeLensProvider: FakeCodeLensProvider };
    sync: () => void;
    request: (method: string, params: unknown) => Promise<unknown>;
  };
};

type RenderedLine = {
  lineNumber: number;
  from: number;
  entries: Array<{ lens: LspCodeLens }>;
};

type CodeLensInstance = {
  update: (update: ViewUpdate) => void;
  destroy: () => void;
};

const FAKE_URI = 'file:///workspace/demo.ts';

/**
 * Read the block decorations actually present in an EditorState from the same
 * `EditorView.decorations` facet the editor renders. Function-valued providers
 * are evaluated with a minimal view carrying just the state.
 */
const renderedLensDecorationRanges = (
  state: EditorState,
): Array<{ from: number; block: boolean }> => {
  const ranges: Array<{ from: number; block: boolean }> = [];
  const stubView = { state } as unknown as EditorView;
  for (const entry of state.facet(EditorView.decorations)) {
    const decorations = typeof entry === 'function' ? entry(stubView) : entry;
    for (let cursor = decorations.iter(); cursor.value; cursor.next()) {
      if (cursor.value.spec?.block === true) {
        ranges.push({ from: cursor.from, block: true });
      }
    }
  }
  return ranges;
};

const renderedLensDecorationCount = (state: EditorState): number =>
  renderedLensDecorationRanges(state).length;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const waitFor = async (
  predicate: () => boolean,
  timeoutMs: number,
  description: string,
): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for ${description}`);
    }
    await sleep(10);
  }
};

const createCodeLensHarness = (
  initialDoc: string,
  codeLensProvider: FakeCodeLensProvider = {},
) => {
  // Mount the extension on the state so the code-lens StateField (which owns
  // the rendered decorations) is active in every transaction the harness makes.
  const extensions = codeLensExtension();
  let state = EditorState.create({ doc: initialDoc, extensions });
  const requests: CodeLensRequest[] = [];
  const dispatches: TransactionSpec[] = [];

  const plugin: FakeLspPlugin = {
    uri: FAKE_URI,
    client: {
      connected: true,
      serverCapabilities: { codeLensProvider },
      sync: () => undefined,
      request: (method, params) =>
        new Promise((resolve, reject) => {
          requests.push({ method, params, resolve, reject });
        }),
    },
  };

  const view = {
    get state() {
      return state;
    },
    plugin: () => ({ getAll: () => [plugin] }),
    dispatch: (spec: TransactionSpec) => {
      dispatches.push(spec);
      state = state.update(spec).state;
    },
  };

  // The lens rendering lives in a StateField (block decorations may not come
  // from a ViewPlugin), so the extension is a tuple: pick its ViewPlugin.
  // Both the StateField and the ViewPlugin expose `create`; the plugin is the
  // last entry of the tuple.
  const lensPlugin = (Array.isArray(extensions) ? extensions : [extensions])
    .filter((entry) => typeof (entry as { create?: unknown }).create === 'function')
    .pop() as unknown as { create(view: EditorView): CodeLensInstance } | undefined;
  if (!lensPlugin) throw new Error('code lens view plugin was not found in the extension');
  const instance = lensPlugin.create(view as unknown as EditorView);

  const applyDocEdit = (insert: string): void => {
    const transaction = state.update({ changes: { from: 0, insert } });
    state = transaction.state;
    instance.update({
      docChanged: true,
      changes: transaction.changes,
      transactions: [transaction],
    } as unknown as ViewUpdate);
  };

  // Reconfigure the root extensions with the same code-lens extension so the
  // update models a real CodeMirror reconfiguration (transaction.reconfigured)
  // while the StateField stays active afterwards.
  const applyReconfigure = (): void => {
    const transaction = state.update({
      effects: StateEffect.reconfigure.of(extensions),
    });
    state = transaction.state;
    instance.update({
      docChanged: false,
      changes: transaction.changes,
      transactions: [transaction],
    } as unknown as ViewUpdate);
  };

  const renderedDecorationCount = (): number => renderedLensDecorationCount(state);

  // CodeLensView publishes what it renders by dispatching its line model to
  // the view; read the published models from dispatch history.
  const renderedLineDispatches = (): RenderedLine[][] => {
    const models: RenderedLine[][] = [];
    for (const spec of dispatches) {
      const effects =
        spec.effects === undefined
          ? []
          : Array.isArray(spec.effects)
            ? spec.effects
            : [spec.effects];
      for (const effect of effects) {
        const value: unknown = effect.value;
        if (!Array.isArray(value)) continue;
        const looksLikeLines = value.every(
          (line) =>
            typeof line === 'object' &&
            line !== null &&
            Array.isArray((line as { entries?: unknown }).entries),
        );
        if (looksLikeLines) models.push(value as RenderedLine[]);
      }
    }
    return models;
  };

  const renderedTitles = (): string[] => {
    const models = renderedLineDispatches();
    const latest = models.length > 0 ? models[models.length - 1] : null;
    if (!latest) return [];
    return latest.flatMap((line) =>
      line.entries.map((entry) => entry.lens.command?.title ?? ''),
    );
  };

  const renderedLineModels = (): Array<{
    lineNumber: number;
    from: number;
    titles: string[];
    characters: number[];
  }> => {
    const models = renderedLineDispatches();
    const latest = models.length > 0 ? models[models.length - 1] : [];
    return latest.map((line) => ({
      lineNumber: line.lineNumber,
      from: line.from,
      titles: line.entries.map((entry) => entry.lens.command?.title ?? ''),
      characters: line.entries.map((entry) => entry.lens.range.start.character),
    }));
  };

  const renderedDecorationPositions = (): number[] =>
    renderedLensDecorationRanges(state).map((range) => range.from);

  const renderPublishCount = (): number => renderedLineDispatches().length;

  return {
    requests,
    instance,
    applyDocEdit,
    applyReconfigure,
    renderedDecorationCount,
    renderedDecorationPositions,
    renderedLineModels,
    renderedTitles,
    renderPublishCount,
  };
};

describe('codeLensExtension rendering freshness', () => {
  test('drops rendered lenses on edit and renders only the fresh title after the debounced request', async () => {
    const harness = createCodeLensHarness('line0\nline1\n');
    try {
      await waitFor(
        () => harness.requests.length >= 1,
        1000,
        'the initial codeLens request',
      );
      const initial = harness.requests[0];
      if (!initial) throw new Error('initial codeLens request was not issued');
      expect(initial.method).toBe('textDocument/codeLens');

      initial.resolve([
        {
          range: rangeAt(pos(0, 0), pos(0, 5)),
          command: { title: 'old lens', command: 'demo.old' },
        },
      ]);
      await waitFor(
        () =>
          harness.renderedDecorationCount() > 0 &&
          harness.renderedTitles().includes('old lens'),
        500,
        'the initial lens to render',
      );
      expect(harness.renderedDecorationCount()).toBeGreaterThan(0);
      expect(harness.renderedTitles()).toEqual(['old lens']);

      harness.applyDocEdit('edited\n');
      // No stale lens may stay clickable while the debounced refresh waits for
      // fresh positions; assert synchronously in the edit's update window.
      expect(harness.renderedDecorationCount()).toBe(0);

      await waitFor(
        () => harness.requests.length >= 2,
        2000,
        'the debounced post-edit codeLens request',
      );
      const postEdit = harness.requests[1];
      if (!postEdit) throw new Error('post-edit codeLens request was not issued');
      expect(postEdit.method).toBe('textDocument/codeLens');

      postEdit.resolve([
        {
          range: rangeAt(pos(1, 0), pos(1, 5)),
          command: { title: 'fresh lens', command: 'demo.fresh' },
        },
      ]);
      await waitFor(
        () =>
          harness.renderedDecorationCount() > 0 &&
          harness.renderedTitles().includes('fresh lens'),
        500,
        'the fresh post-edit lens to render',
      );
      expect(harness.renderedDecorationCount()).toBeGreaterThan(0);
      expect(harness.renderedTitles()).toEqual(['fresh lens']);
      expect(harness.renderedTitles()).not.toContain('old lens');
      expect(harness.requests).toHaveLength(2);
    } finally {
      harness.instance.destroy();
    }
  }, 8000);

  test('drops rendered lenses immediately on reconfigure and re-renders the identical fresh result', async () => {
    const harness = createCodeLensHarness('line0\nline1\n');
    try {
      await waitFor(
        () => harness.requests.length >= 1,
        1000,
        'the initial codeLens request',
      );
      const initial = harness.requests[0];
      if (!initial) throw new Error('initial codeLens request was not issued');
      expect(initial.method).toBe('textDocument/codeLens');

      initial.resolve([
        {
          range: rangeAt(pos(0, 0), pos(0, 5)),
          command: { title: 'same lens', command: 'demo.same' },
        },
      ]);
      await waitFor(
        () =>
          harness.renderedDecorationCount() > 0 &&
          harness.renderedTitles().includes('same lens'),
        500,
        'the pre-reconfigure lens to render',
      );
      expect(harness.renderedDecorationCount()).toBeGreaterThan(0);

      harness.applyReconfigure();
      expect(harness.renderedDecorationCount()).toBe(0);

      // Reconfiguration schedules refresh at 0ms, unlike the 500ms edit debounce.
      await waitFor(
        () => harness.requests.length >= 2,
        300,
        'the immediate post-reconfigure codeLens request',
      );
      expect(harness.requests).toHaveLength(2);
      const postReconfigure = harness.requests[1];
      if (!postReconfigure) {
        throw new Error('post-reconfigure codeLens request was not issued');
      }
      expect(postReconfigure.method).toBe('textDocument/codeLens');

      postReconfigure.resolve([
        {
          range: rangeAt(pos(0, 0), pos(0, 5)),
          command: { title: 'same lens', command: 'demo.same' },
        },
      ]);
      await waitFor(
        () =>
          harness.renderedDecorationCount() > 0 &&
          harness.renderedTitles().includes('same lens'),
        500,
        'the identical post-reconfigure lens to re-render',
      );
      expect(harness.renderedDecorationCount()).toBeGreaterThan(0);
      expect(harness.renderedTitles()).toEqual(['same lens']);
      expect(harness.requests).toHaveLength(2);
    } finally {
      harness.instance.destroy();
    }
  }, 8000);

  test('publishes a fresh render for an identical lens after reconfiguration', async () => {
    const harness = createCodeLensHarness('line0\nline1\n');
    try {
      await waitFor(
        () => harness.requests.length >= 1,
        1000,
        'the initial codeLens request',
      );
      const initial = harness.requests[0];
      if (!initial) throw new Error('initial codeLens request was not issued');
      expect(initial.method).toBe('textDocument/codeLens');

      const lens: LspCodeLens = {
        range: rangeAt(pos(0, 0), pos(0, 5)),
        command: { title: 'same lens', command: 'demo.same' },
      };
      initial.resolve([lens]);
      await waitFor(
        () =>
          harness.renderedDecorationCount() > 0 &&
          harness.renderedTitles().includes('same lens'),
        500,
        'the initial lens to render',
      );
      const publishesBefore = harness.renderPublishCount();

      harness.applyReconfigure();
      await waitFor(
        () => harness.requests.length >= 2,
        300,
        'the immediate post-reconfigure codeLens request',
      );
      const postReconfigure = harness.requests[1];
      if (!postReconfigure) {
        throw new Error('post-reconfigure codeLens request was not issued');
      }

      // Give the server an equal-valued but freshly parsed lens object.
      postReconfigure.resolve([
        {
          range: rangeAt(pos(0, 0), pos(0, 5)),
          command: { title: 'same lens', command: 'demo.same' },
        },
      ]);
      await waitFor(
        () => harness.renderPublishCount() > publishesBefore,
        500,
        'the identical fresh lens to re-render after reconfigure',
      );
      expect(harness.renderPublishCount()).toBeGreaterThan(publishesBefore);
      expect(harness.renderedDecorationCount()).toBeGreaterThan(0);
      expect(harness.renderedTitles()).toEqual(['same lens']);
    } finally {
      harness.instance.destroy();
    }
  }, 8000);

  test('ignores an in-flight codeLens response superseded by reconfiguration', async () => {
    const harness = createCodeLensHarness('line0\nline1\n');
    try {
      await waitFor(
        () => harness.requests.length >= 1,
        1000,
        'the initial codeLens request',
      );
      const initial = harness.requests[0];
      if (!initial) throw new Error('initial codeLens request was not issued');
      expect(initial.method).toBe('textDocument/codeLens');

      harness.applyReconfigure();
      initial.resolve([
        {
          range: rangeAt(pos(0, 0), pos(0, 5)),
          command: { title: 'stale reconfigure lens', command: 'demo.stale' },
        },
      ]);
      await sleep(50);
      expect(harness.renderedDecorationCount()).toBe(0);
      expect(harness.renderedTitles()).not.toContain('stale reconfigure lens');

      await waitFor(
        () => harness.requests.length >= 2,
        300,
        'the post-reconfigure codeLens request',
      );
      expect(harness.requests).toHaveLength(2);
      const postReconfigure = harness.requests[1];
      if (!postReconfigure) {
        throw new Error('post-reconfigure codeLens request was not issued');
      }
      expect(postReconfigure.method).toBe('textDocument/codeLens');

      postReconfigure.resolve([
        {
          range: rangeAt(pos(1, 0), pos(1, 5)),
          command: { title: 'fresh reconfigure lens', command: 'demo.fresh' },
        },
      ]);
      await waitFor(
        () =>
          harness.renderedDecorationCount() > 0 &&
          harness.renderedTitles().includes('fresh reconfigure lens'),
        500,
        'the post-reconfigure lens to render',
      );
      expect(harness.renderedDecorationCount()).toBeGreaterThan(0);
      expect(harness.renderedTitles()).toEqual(['fresh reconfigure lens']);
      expect(harness.renderedTitles()).not.toContain('stale reconfigure lens');
      expect(harness.requests).toHaveLength(2);
    } finally {
      harness.instance.destroy();
    }
  }, 8000);
});

describe('codeLensExtension request lifecycle', () => {
  test('requests fresh lenses after an edit while a codeLens request is in flight', async () => {
    const harness = createCodeLensHarness('line0\nline1\n');
    try {
      await waitFor(
        () => harness.requests.length >= 1,
        1000,
        'the initial codeLens request',
      );
      const initial = harness.requests[0];
      if (!initial) throw new Error('initial codeLens request was not issued');
      expect(initial.method).toBe('textDocument/codeLens');

      // Change the document while the initial request is still unanswered,
      // then let the old request answer with lenses computed for the old text.
      harness.applyDocEdit('edited\n');
      initial.resolve([
        {
          range: rangeAt(pos(0, 0), pos(0, 5)),
          command: { title: 'stale lens', command: 'demo.stale' },
        },
      ]);
      await Promise.resolve();

      await waitFor(
        () => harness.requests.length >= 2,
        2000,
        'a new codeLens request after the document edit',
      );
      expect(harness.requests).toHaveLength(2);
      const postEdit = harness.requests[1];
      if (!postEdit) throw new Error('post-edit codeLens request was not issued');
      expect(postEdit.method).toBe('textDocument/codeLens');
      expect(postEdit.params).toEqual({ textDocument: { uri: FAKE_URI } });

      postEdit.resolve([
        {
          range: rangeAt(pos(1, 0), pos(1, 5)),
          command: { title: 'fresh lens', command: 'demo.fresh' },
        },
      ]);
      await waitFor(
        () => harness.renderedTitles().includes('fresh lens'),
        500,
        'the post-edit lens to render',
      );
      expect(harness.renderedTitles()).toEqual(['fresh lens']);
      expect(harness.renderedTitles()).not.toContain('stale lens');
      expect(harness.requests).toHaveLength(2);
    } finally {
      harness.instance.destroy();
    }
  }, 8000);

  test('retries a null codeLens response and renders the later array result', async () => {
    const harness = createCodeLensHarness('line0\nline1\n');
    try {
      await waitFor(
        () => harness.requests.length >= 1,
        1000,
        'the initial codeLens request',
      );
      const initial = harness.requests[0];
      if (!initial) throw new Error('initial codeLens request was not issued');

      // gopls answers null while it is still loading packages: that is not an
      // authoritative empty result, so it must not be cached.
      initial.resolve(null);

      await waitFor(
        () => harness.requests.length >= 2,
        2500,
        'a retry after the null codeLens response',
      );
      // Give a buggy implementation room to fire extra retries immediately.
      await sleep(100);
      expect(harness.requests).toHaveLength(2);
      const retried = harness.requests[1];
      if (!retried) throw new Error('retried codeLens request was not issued');
      expect(retried.method).toBe('textDocument/codeLens');
      expect(retried.params).toEqual({ textDocument: { uri: FAKE_URI } });

      retried.resolve([
        {
          range: rangeAt(pos(1, 0), pos(1, 5)),
          command: { title: 'ready lens', command: 'demo.ready' },
        },
      ]);
      await waitFor(
        () => harness.renderedTitles().includes('ready lens'),
        500,
        'the retried lens to render',
      );
      expect(harness.renderedTitles()).toEqual(['ready lens']);

      // An array response is authoritative and ends the retry chain.
      await sleep(1200);
      expect(harness.requests).toHaveLength(2);
    } finally {
      harness.instance.destroy();
    }
  }, 12000);

  test('treats an empty array codeLens response as authoritative and does not retry', async () => {
    const harness = createCodeLensHarness('line0\nline1\n');
    try {
      await waitFor(
        () => harness.requests.length >= 1,
        1000,
        'the initial codeLens request',
      );
      const initial = harness.requests[0];
      if (!initial) throw new Error('initial codeLens request was not issued');

      initial.resolve([]);

      // Longer than the first backoff step: an empty array must stay cached.
      await sleep(1500);
      expect(harness.requests).toHaveLength(1);
      expect(harness.renderedTitles()).toEqual([]);
    } finally {
      harness.instance.destroy();
    }
  }, 8000);

  test('cancels the pending retry after a null response when destroyed', async () => {
    const harness = createCodeLensHarness('line0\nline1\n');
    try {
      await waitFor(
        () => harness.requests.length >= 1,
        1000,
        'the initial codeLens request',
      );
      const initial = harness.requests[0];
      if (!initial) throw new Error('initial codeLens request was not issued');

      initial.resolve(null);
      // Let the null answer schedule its backoff retry before destroying.
      await sleep(50);
      harness.instance.destroy();

      await sleep(1500);
      expect(harness.requests).toHaveLength(1);
    } finally {
      harness.instance.destroy();
    }
  }, 8000);

  test('retries a rejected codeLens request and renders the later result', async () => {
    const harness = createCodeLensHarness('line0\nline1\n');
    try {
      await waitFor(
        () => harness.requests.length >= 1,
        1000,
        'the initial codeLens request',
      );
      const failed = harness.requests[0];
      if (!failed) throw new Error('initial codeLens request was not issued');
      expect(failed.method).toBe('textDocument/codeLens');

      failed.reject(new Error('server unavailable'));

      await waitFor(
        () => harness.requests.length >= 2,
        3500,
        'a retried codeLens request after the rejected response',
      );
      expect(harness.requests).toHaveLength(2);
      const retried = harness.requests[1];
      if (!retried) throw new Error('retried codeLens request was not issued');
      expect(retried.method).toBe('textDocument/codeLens');

      retried.resolve([
        {
          range: rangeAt(pos(1, 0), pos(1, 5)),
          command: { title: 'recovered lens', command: 'demo.recovered' },
        },
      ]);
      await waitFor(
        () => harness.renderedTitles().includes('recovered lens'),
        500,
        'the recovered lens to render',
      );
      expect(harness.renderedTitles()).toEqual(['recovered lens']);
      expect(harness.requests).toHaveLength(2);
    } finally {
      harness.instance.destroy();
    }
  }, 10000);
});

describe('codeLensExtension resolveProvider contract', () => {
  test('does not resolve a command-less lens when resolveProvider is omitted', async () => {
    const harness = createCodeLensHarness('line0\nline1\n', {});
    try {
      await waitFor(
        () => harness.requests.length >= 1,
        1000,
        'the initial codeLens request',
      );
      const initial = harness.requests[0];
      if (!initial) throw new Error('initial codeLens request was not issued');
      expect(initial.method).toBe('textDocument/codeLens');

      initial.resolve([{ range: rangeAt(pos(0, 0), pos(0, 1)) }]);

      // An omitted resolveProvider means the server cannot resolve lenses.
      await sleep(150);
      expect(harness.requests.map((request) => request.method)).toEqual([
        'textDocument/codeLens',
      ]);
      expect(harness.renderedTitles()).toEqual([]);
      expect(harness.renderedDecorationCount()).toBe(0);
    } finally {
      harness.instance.destroy();
    }
  }, 8000);

  test('does not resolve a command-less lens when resolveProvider is false', async () => {
    const harness = createCodeLensHarness('line0\nline1\n', { resolveProvider: false });
    try {
      await waitFor(
        () => harness.requests.length >= 1,
        1000,
        'the initial codeLens request',
      );
      const initial = harness.requests[0];
      if (!initial) throw new Error('initial codeLens request was not issued');
      expect(initial.method).toBe('textDocument/codeLens');

      initial.resolve([{ range: rangeAt(pos(0, 0), pos(0, 1)) }]);

      await sleep(150);
      expect(harness.requests.map((request) => request.method)).toEqual([
        'textDocument/codeLens',
      ]);
      expect(harness.renderedTitles()).toEqual([]);
      expect(harness.renderedDecorationCount()).toBe(0);
    } finally {
      harness.instance.destroy();
    }
  }, 8000);

  test('resolves a command-less lens exactly once when resolveProvider is true', async () => {
    const harness = createCodeLensHarness('line0\nline1\n', { resolveProvider: true });
    try {
      await waitFor(
        () => harness.requests.length >= 1,
        1000,
        'the initial codeLens request',
      );
      const initial = harness.requests[0];
      if (!initial) throw new Error('initial codeLens request was not issued');
      expect(initial.method).toBe('textDocument/codeLens');

      const lensWithoutCommand: LspCodeLens = { range: rangeAt(pos(0, 0), pos(0, 1)) };
      initial.resolve([lensWithoutCommand]);

      await waitFor(
        () => harness.requests.length >= 2,
        1000,
        'the codeLens/resolve request',
      );
      expect(harness.requests.map((request) => request.method)).toEqual([
        'textDocument/codeLens',
        'codeLens/resolve',
      ]);
      const resolveRequest = harness.requests[1];
      if (!resolveRequest) throw new Error('codeLens/resolve request was not issued');
      expect(resolveRequest.params).toEqual(lensWithoutCommand);

      resolveRequest.resolve({
        range: lensWithoutCommand.range,
        command: { title: 'resolved lens', command: 'demo.resolved' },
      });
      await waitFor(
        () => harness.renderedTitles().includes('resolved lens'),
        500,
        'the resolved command to render',
      );
      expect(harness.renderedTitles()).toEqual(['resolved lens']);
      await sleep(100);
      expect(harness.requests).toHaveLength(2);
    } finally {
      harness.instance.destroy();
    }
  }, 8000);

  test('never resolves a lens that already carries a command', async () => {
    const providers: FakeCodeLensProvider[] = [
      {},
      { resolveProvider: true },
      { resolveProvider: false },
    ];
    for (const codeLensProvider of providers) {
      const harness = createCodeLensHarness('line0\nline1\n', codeLensProvider);
      try {
        await waitFor(
          () => harness.requests.length >= 1,
          1000,
          'the initial codeLens request',
        );
        const initial = harness.requests[0];
        if (!initial) throw new Error('initial codeLens request was not issued');
        expect(initial.method).toBe('textDocument/codeLens');

        initial.resolve([
          {
            range: rangeAt(pos(0, 0), pos(0, 1)),
            command: { title: 'existing lens', command: 'demo.existing' },
          },
        ]);

        await waitFor(
          () => harness.renderedTitles().includes('existing lens'),
          500,
          'the existing command to render',
        );
        await sleep(100);
        expect(harness.requests.map((request) => request.method)).toEqual([
          'textDocument/codeLens',
        ]);
        expect(harness.renderedTitles()).toEqual(['existing lens']);
      } finally {
        harness.instance.destroy();
      }
    }
  }, 12000);
});

describe('codeLensExtension grouping and clamping', () => {
  const DOC_WITH_THREE_LINES = 'line0\nline1\nline2';

  const resolveInitialLenses = async (
    harness: ReturnType<typeof createCodeLensHarness>,
    lenses: LspCodeLens[],
  ): Promise<void> => {
    await waitFor(
      () => harness.requests.length >= 1,
      1000,
      'the initial codeLens request',
    );
    const initial = harness.requests[0];
    if (!initial) throw new Error('initial codeLens request was not issued');
    expect(initial.method).toBe('textDocument/codeLens');
    initial.resolve(lenses);
  };

  test('clamps an out-of-range server line onto the last document line', async () => {
    const harness = createCodeLensHarness(DOC_WITH_THREE_LINES);
    try {
      await resolveInitialLenses(harness, [lensOnLine(99, 0, 'past-end lens')]);
      await waitFor(
        () => harness.renderPublishCount() >= 1,
        500,
        'the clamped lens line to render',
      );

      expect(harness.renderedLineModels()).toEqual([
        { lineNumber: 3, from: 12, titles: ['past-end lens'], characters: [0] },
      ]);
      expect(harness.renderedDecorationPositions()).toEqual([12]);
      expect(harness.renderedDecorationCount()).toBe(1);
    } finally {
      harness.instance.destroy();
    }
  }, 8000);

  test('clamps a negative server line onto the first document line', async () => {
    const harness = createCodeLensHarness(DOC_WITH_THREE_LINES);
    try {
      await resolveInitialLenses(harness, [lensOnLine(-10, 0, 'negative-line lens')]);
      await waitFor(
        () => harness.renderPublishCount() >= 1,
        500,
        'the clamped lens line to render',
      );

      expect(harness.renderedLineModels()).toEqual([
        { lineNumber: 1, from: 0, titles: ['negative-line lens'], characters: [0] },
      ]);
      expect(harness.renderedDecorationPositions()).toEqual([0]);
      expect(harness.renderedDecorationCount()).toBe(1);
    } finally {
      harness.instance.destroy();
    }
  }, 8000);

  test('skips lenses without an action and renders only actionable lenses', async () => {
    const providers: FakeCodeLensProvider[] = [{}, { resolveProvider: false }];
    for (const provider of providers) {
      const harness = createCodeLensHarness(DOC_WITH_THREE_LINES, provider);
      try {
        await resolveInitialLenses(harness, [
          lensOnLine(1, 0),
          lensOnLine(0, 2, 'actionable lens'),
        ]);
        await waitFor(
          () => harness.renderPublishCount() >= 1,
          500,
          'the actionable lens line to render',
        );

        expect(harness.requests.map((request) => request.method)).toEqual([
          'textDocument/codeLens',
        ]);
        expect(harness.renderedLineModels()).toEqual([
          { lineNumber: 1, from: 0, titles: ['actionable lens'], characters: [2] },
        ]);
        expect(harness.renderedDecorationPositions()).toEqual([0]);
        expect(harness.renderedDecorationCount()).toBe(1);
      } finally {
        harness.instance.destroy();
      }
    }
  }, 8000);

  test('keeps server response order for lenses on the same line', async () => {
    const harness = createCodeLensHarness(DOC_WITH_THREE_LINES);
    try {
      await resolveInitialLenses(harness, [
        lensOnLine(0, 8, 'first'),
        lensOnLine(0, 1, 'second'),
        lensOnLine(0, 5, 'third'),
      ]);
      await waitFor(
        () => harness.renderPublishCount() >= 1,
        500,
        'the same-line lenses to render',
      );

      expect(harness.renderedLineModels()).toEqual([
        {
          lineNumber: 1,
          from: 0,
          titles: ['first', 'second', 'third'],
          characters: [8, 1, 5],
        },
      ]);
      expect(harness.renderedDecorationPositions()).toEqual([0]);
    } finally {
      harness.instance.destroy();
    }
  }, 8000);

  test('orders rendered lines by document position with per-line entries preserved', async () => {
    const harness = createCodeLensHarness(DOC_WITH_THREE_LINES);
    try {
      await resolveInitialLenses(harness, [
        lensOnLine(2, 0, 'line-three-a'),
        lensOnLine(0, 0, 'line-one'),
        lensOnLine(2, 4, 'line-three-b'),
        lensOnLine(1, 0, 'line-two'),
      ]);
      await waitFor(
        () => harness.renderPublishCount() >= 1,
        500,
        'the ordered lens lines to render',
      );

      expect(harness.renderedLineModels()).toEqual([
        { lineNumber: 1, from: 0, titles: ['line-one'], characters: [0] },
        { lineNumber: 2, from: 6, titles: ['line-two'], characters: [0] },
        {
          lineNumber: 3,
          from: 12,
          titles: ['line-three-a', 'line-three-b'],
          characters: [0, 4],
        },
      ]);
      expect(harness.renderedDecorationPositions()).toEqual([0, 6, 12]);
      expect(harness.renderedDecorationCount()).toBe(3);
    } finally {
      harness.instance.destroy();
    }
  }, 8000);
});

const OWNER_URI = 'file:///workspace/owner.ts';
const OTHER_URI = 'file:///workspace/other.ts';

type ReferencesRequest = {
  method: string;
  params: unknown;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
};

type FakeActionPlugin = {
  uri: string;
  fromPosition: (position: LspPosition, doc: EditorState['doc']) => number;
  toPosition: (offset: number) => LspPosition;
  client: {
    hasCapability: (capability: string) => boolean | null;
    sync: () => void;
    request: (method: string, params: unknown) => Promise<unknown>;
    // Present so the library `findReferences(view)` would really issue its
    // provider-selected request: a regression back to it is then observable.
    workspaceMapping: () => { destroy: () => void };
  };
};

type ReferenceActionModel = {
  kind: 'references';
  uri: string;
  position: LspPosition;
  arguments: unknown[];
  locations: LspLocation[] | null;
};

type CommandActionModel = {
  kind: 'command';
  command: string;
  arguments: unknown[];
};

type LensActionModel = ReferenceActionModel | CommandActionModel;

type ReferenceListModel = { plugin: FakeActionPlugin; locations: LspLocation[] };

const mapPositionToOffset = (position: LspPosition, doc: EditorState['doc']): number => {
  const lineNumber = Math.min(Math.max(position.line + 1, 1), doc.lines);
  const line = doc.line(lineNumber);
  return line.from + Math.min(Math.max(position.character, 0), line.length);
};

const referencesAction = (input: {
  uri: string;
  position: LspPosition;
  arguments?: unknown[];
  locations?: LspLocation[] | null;
}): ReferenceActionModel => ({
  kind: 'references',
  uri: input.uri,
  position: input.position,
  arguments: input.arguments ?? [],
  locations: input.locations ?? null,
});

/**
 * A fake click target backed by a real EditorState carrying the code-lens
 * extension. The owner plugin is the one that produced the lens; a
 * higher-priority plugin is also attached to the view so a regression back to
 * library provider selection shows up as a request or sync on the wrong plugin.
 */
const createActionHarness = (doc = 'line0\nline1\n') => {
  const extensions = codeLensExtension();
  let state = EditorState.create({ doc, extensions });
  const dispatches: TransactionSpec[] = [];
  const ownerRequests: ReferencesRequest[] = [];
  const otherRequests: ReferencesRequest[] = [];
  let ownerSyncCalls = 0;
  let otherSyncCalls = 0;
  let focusCalls = 0;

  const recordRequest =
    (requests: ReferencesRequest[]) =>
    (method: string, params: unknown): Promise<unknown> =>
      new Promise((resolve, reject) => {
        requests.push({ method, params, resolve, reject });
      });

  const ownerPlugin: FakeActionPlugin = {
    uri: OWNER_URI,
    fromPosition: mapPositionToOffset,
    toPosition: (offset) => ({ line: 0, character: offset }),
    client: {
      hasCapability: () => true,
      sync: () => {
        ownerSyncCalls += 1;
      },
      request: recordRequest(ownerRequests),
      workspaceMapping: () => ({ destroy: () => undefined }),
    },
  };

  const otherPlugin: FakeActionPlugin = {
    uri: OTHER_URI,
    fromPosition: mapPositionToOffset,
    toPosition: (offset) => ({ line: 0, character: offset }),
    client: {
      hasCapability: () => true,
      sync: () => {
        otherSyncCalls += 1;
      },
      request: recordRequest(otherRequests),
      workspaceMapping: () => ({ destroy: () => undefined }),
    },
  };

  const view = {
    get state() {
      return state;
    },
    // Higher-priority plugin first, exactly as the library orders attachments.
    plugin: () => ({ getAll: () => [otherPlugin, ownerPlugin] }),
    dispatch: (spec: TransactionSpec) => {
      dispatches.push(spec);
      state = state.update(spec).state;
    },
    focus: () => {
      focusCalls += 1;
    },
  };

  // The reference-list model lives in a private StateField inside the code-lens
  // extension; observe it through the effect values the action dispatches.
  const referenceModels = (): Array<ReferenceListModel | null> => {
    const models: Array<ReferenceListModel | null> = [];
    for (const spec of dispatches) {
      const effects =
        spec.effects === undefined
          ? []
          : Array.isArray(spec.effects)
            ? spec.effects
            : [spec.effects];
      for (const effect of effects) {
        const value: unknown = (effect as { value?: unknown }).value;
        if (value === null) {
          models.push(null);
          continue;
        }
        if (
          typeof value === 'object' &&
          value !== null &&
          'plugin' in value &&
          Array.isArray((value as { locations?: unknown }).locations)
        ) {
          models.push(value as ReferenceListModel);
        }
      }
    }
    return models;
  };

  const latestReferenceModel = (): ReferenceListModel | null | undefined => {
    const models = referenceModels();
    return models.length > 0 ? models[models.length - 1] : undefined;
  };

  const latestModelOrFail = (): ReferenceListModel => {
    const models = referenceModels();
    expect(models.length).toBeGreaterThan(0);
    const latest = models[models.length - 1] ?? null;
    expect(latest).not.toBeNull();
    return latest as ReferenceListModel;
  };

  const selectionDispatches = (): TransactionSpec[] =>
    dispatches.filter((spec) => spec.selection !== undefined);

  // The reference-list panel is offered through CodeMirror's `showPanel`
  // facet; `null` entries are ignored by the facet contract.
  const activePanelProviders = (): unknown[] =>
    view.state.facet(showPanel).filter((provider) => provider !== null);

  return {
    view,
    ownerPlugin,
    otherPlugin,
    dispatches,
    ownerRequests,
    otherRequests,
    ownerSyncCalls: () => ownerSyncCalls,
    otherSyncCalls: () => otherSyncCalls,
    focusCalls: () => focusCalls,
    referenceModels,
    latestReferenceModel,
    latestModelOrFail,
    selectionDispatches,
    activePanelProviders,
  };
};

/** Yield microtasks without failing so red phases report assertion diffs. */
const observeUntil = async (predicate: () => boolean): Promise<void> => {
  for (let turn = 0; turn < 50; turn += 1) {
    if (predicate()) return;
    await Promise.resolve();
  }
};

const runAction = (
  harness: ReturnType<typeof createActionHarness>,
  action: LensActionModel,
): Promise<void> =>
  Promise.resolve(
    runCodeLensAction(
      harness.view as unknown as Parameters<typeof runCodeLensAction>[0],
      harness.ownerPlugin as unknown as Parameters<typeof runCodeLensAction>[1],
      action,
    ),
  );

describe('runCodeLensAction references routing', () => {
  test('requests references on the owner client with the preserved uri and position', async () => {
    const harness = createActionHarness('line0\nline1\n');
    const lens: LspCodeLens = {
      range: rangeAt(pos(0, 0), pos(0, 4)),
      command: {
        title: '2 references',
        command: 'editor.action.showReferences',
        arguments: ['file:///workspace/target.ts', { line: 1, character: 2 }, null],
      },
    };
    const action = codeLensAction(lens, OWNER_URI);
    expect(action?.kind).toBe('references');
    if (!action) throw new Error('expected a references action');

    const run = runAction(harness, action);
    await observeUntil(() => harness.ownerRequests.length > 0);

    expect(harness.otherRequests.map((request) => request.method)).toEqual([]);
    expect(harness.ownerRequests.map((request) => request.method)).toEqual([
      'textDocument/references',
    ]);
    expect(harness.ownerRequests[0]?.params).toEqual({
      textDocument: { uri: 'file:///workspace/target.ts' },
      position: { line: 1, character: 2 },
      context: { includeDeclaration: true },
    });
    expect(harness.ownerSyncCalls()).toBe(1);

    // The click still moves the cursor to the clamped target and takes focus.
    const selections = harness.selectionDispatches();
    expect(selections).toHaveLength(1);
    expect(selections[0]?.selection).toEqual({ anchor: 8 });
    expect(selections[0]?.scrollIntoView).toBe(true);
    expect(harness.focusCalls()).toBe(1);

    harness.ownerRequests[0]?.resolve([]);
    await run;
  });

  test('normalizes requested locations into a reference list model owned by the owner plugin', async () => {
    const harness = createActionHarness();
    const action = referencesAction({
      uri: 'file:///workspace/target.ts',
      position: pos(1, 2),
    });
    const run = runAction(harness, action);
    await observeUntil(() => harness.ownerRequests.length > 0);

    const request = harness.ownerRequests[0];
    if (!request) throw new Error('expected a textDocument/references request');
    expect(request.method).toBe('textDocument/references');

    const ownerRange = rangeAt(pos(1, 2), pos(1, 6));
    const selectionRange = rangeAt(pos(4, 3), pos(4, 7));
    request.resolve([
      { uri: 'file:///workspace/owner.ts', range: ownerRange },
      {
        targetUri: 'file:///workspace/other.ts',
        targetRange: rangeAt(pos(4, 0), pos(4, 9)),
        targetSelectionRange: selectionRange,
      },
      null,
      42,
    ]);
    await run;

    const model = harness.latestModelOrFail();
    expect(model.plugin).toBe(harness.ownerPlugin);
    expect(model.locations).toEqual([
      { uri: 'file:///workspace/owner.ts', range: ownerRange },
      { uri: 'file:///workspace/other.ts', range: selectionRange },
    ]);
  });

  test('uses supplied action locations without issuing a references request', async () => {
    const harness = createActionHarness();
    const suppliedRange = rangeAt(pos(2, 1), pos(2, 5));
    const lens: LspCodeLens = {
      range: rangeAt(pos(0, 0), pos(0, 4)),
      command: {
        title: '1 reference',
        command: 'editor.action.showReferences',
        arguments: [
          'file:///workspace/target.ts',
          { line: 1, character: 2 },
          [{ uri: OWNER_URI, range: suppliedRange }],
        ],
      },
    };
    const action = codeLensAction(lens, OWNER_URI);
    if (!action) throw new Error('expected a references action');

    await runAction(harness, action);

    expect(harness.ownerRequests.map((request) => request.method)).toEqual([]);
    expect(harness.otherRequests.map((request) => request.method)).toEqual([]);
    const model = harness.latestModelOrFail();
    expect(model.plugin).toBe(harness.ownerPlugin);
    expect(model.locations).toEqual([{ uri: OWNER_URI, range: suppliedRange }]);
  });

  test('replaces the previous reference list when a new action supplies locations', async () => {
    const harness = createActionHarness();
    const firstRange = rangeAt(pos(2, 1), pos(2, 5));
    const secondRange = rangeAt(pos(3, 2), pos(3, 6));

    await runAction(
      harness,
      referencesAction({
        uri: 'file:///workspace/first.ts',
        position: pos(0, 0),
        locations: [{ uri: OWNER_URI, range: firstRange }],
      }),
    );
    expect(harness.latestModelOrFail().locations).toEqual([
      { uri: OWNER_URI, range: firstRange },
    ]);

    await runAction(
      harness,
      referencesAction({
        uri: 'file:///workspace/second.ts',
        position: pos(0, 0),
        locations: [{ uri: OTHER_URI, range: secondRange }],
      }),
    );
    const latest = harness.latestModelOrFail();
    expect(latest.plugin).toBe(harness.ownerPlugin);
    expect(latest.locations).toEqual([{ uri: OTHER_URI, range: secondRange }]);
    expect(harness.ownerRequests).toHaveLength(0);
  });
});

describe('runCodeLensAction reference list clearing', () => {
  const seedRange = rangeAt(pos(2, 1), pos(2, 5));

  const seedReferenceList = async (
    harness: ReturnType<typeof createActionHarness>,
  ): Promise<void> => {
    await runAction(
      harness,
      referencesAction({
        uri: 'file:///workspace/seed.ts',
        position: pos(0, 0),
        locations: [{ uri: OWNER_URI, range: seedRange }],
      }),
    );
    expect(harness.latestModelOrFail().locations).toEqual([
      { uri: OWNER_URI, range: seedRange },
    ]);
  };

  const emptyOutcomes: Array<{
    name: string;
    settle: (request: ReferencesRequest) => void;
  }> = [
    { name: 'an empty array result', settle: (request) => request.resolve([]) },
    { name: 'a null result', settle: (request) => request.resolve(null) },
    {
      name: 'a malformed result',
      settle: (request) =>
        request.resolve([
          null,
          42,
          { uri: '', range: rangeAt(pos(0, 0), pos(0, 1)) },
          { uri: 'file:///x.ts', range: 'not-a-range' },
        ]),
    },
    {
      name: 'a rejected request',
      settle: (request) => request.reject(new Error('references failed')),
    },
  ];

  for (const outcome of emptyOutcomes) {
    test(`clears the reference list immediately and leaves it cleared for ${outcome.name}`, async () => {
      const harness = createActionHarness();
      await seedReferenceList(harness);

      const run = runAction(
        harness,
        referencesAction({
          uri: 'file:///workspace/target.ts',
          position: pos(1, 2),
          arguments: ['file:///workspace/target.ts', { line: 1, character: 2 }, null],
        }),
      );
      // Starting a new action drops the previous list before the request can answer.
      expect(harness.latestReferenceModel()).toBeNull();

      await observeUntil(() => harness.ownerRequests.length > 0);
      const request = harness.ownerRequests[0];
      if (!request) throw new Error('expected a textDocument/references request');
      outcome.settle(request);

      await run;
      expect(harness.latestReferenceModel()).toBeNull();
      expect(harness.ownerRequests.map((entry) => entry.method)).toEqual([
        'textDocument/references',
      ]);
    });
  }
});

describe('codeLensExtension reference list panel provider', () => {
  test('starts without an active panel provider', () => {
    const state = EditorState.create({
      doc: 'line0\nline1\n',
      extensions: codeLensExtension(),
    });
    expect(state.facet(showPanel).filter(Boolean)).toHaveLength(0);
  });

  test('adds exactly one panel provider after a references action supplies locations', async () => {
    const harness = createActionHarness();
    expect(harness.activePanelProviders()).toHaveLength(0);

    await runAction(
      harness,
      referencesAction({
        uri: OWNER_URI,
        position: pos(0, 0),
        locations: [{ uri: OWNER_URI, range: rangeAt(pos(1, 0), pos(1, 2)) }],
      }),
    );

    expect(harness.latestModelOrFail().locations).toHaveLength(1);
    const providers = harness.activePanelProviders();
    expect(providers).toHaveLength(1);
    expect(typeof providers[0]).toBe('function');
  });

  const clearingOutcomes: Array<{
    name: string;
    settle: (request: ReferencesRequest) => void;
  }> = [
    { name: 'an empty array result', settle: (request) => request.resolve([]) },
    { name: 'a null result', settle: (request) => request.resolve(null) },
    {
      name: 'a malformed result',
      settle: (request) =>
        request.resolve([
          null,
          42,
          { uri: '', range: rangeAt(pos(0, 0), pos(0, 1)) },
          { uri: 'file:///x.ts', range: 'not-a-range' },
        ]),
    },
    {
      name: 'a rejected request',
      settle: (request) => request.reject(new Error('references failed')),
    },
  ];

  for (const outcome of clearingOutcomes) {
    test(`clears the panel provider immediately for a new action and keeps it absent for ${outcome.name}`, async () => {
      const harness = createActionHarness();
      await runAction(
        harness,
        referencesAction({
          uri: 'file:///workspace/seed.ts',
          position: pos(0, 0),
          locations: [{ uri: OWNER_URI, range: rangeAt(pos(2, 1), pos(2, 5)) }],
        }),
      );
      expect(harness.activePanelProviders()).toHaveLength(1);

      const run = runAction(
        harness,
        referencesAction({
          uri: 'file:///workspace/target.ts',
          position: pos(1, 2),
          arguments: ['file:///workspace/target.ts', { line: 1, character: 2 }, null],
        }),
      );
      // The new action drops the previous list before its request can answer.
      expect(harness.activePanelProviders()).toHaveLength(0);

      await observeUntil(() => harness.ownerRequests.length > 0);
      const request = harness.ownerRequests[0];
      if (!request) throw new Error('expected a textDocument/references request');
      outcome.settle(request);

      await run;
      expect(harness.activePanelProviders()).toHaveLength(0);
      expect(harness.latestReferenceModel()).toBeNull();
    });
  }

  test('keeps exactly one panel provider when a supplied-locations result replaces the list', async () => {
    const harness = createActionHarness();
    const firstRange = rangeAt(pos(1, 1), pos(1, 4));
    const secondRange = rangeAt(pos(2, 2), pos(2, 6));

    await runAction(
      harness,
      referencesAction({
        uri: OWNER_URI,
        position: pos(0, 0),
        locations: [{ uri: OWNER_URI, range: firstRange }],
      }),
    );
    expect(harness.activePanelProviders()).toHaveLength(1);
    expect(harness.latestModelOrFail().locations).toEqual([
      { uri: OWNER_URI, range: firstRange },
    ]);

    await runAction(
      harness,
      referencesAction({
        uri: OTHER_URI,
        position: pos(0, 0),
        locations: [{ uri: OTHER_URI, range: secondRange }],
      }),
    );
    const providers = harness.activePanelProviders();
    expect(providers).toHaveLength(1);
    expect(typeof providers[0]).toBe('function');
    expect(harness.latestModelOrFail().locations).toEqual([
      { uri: OTHER_URI, range: secondRange },
    ]);
  });
});

describe('runCodeLensAction command actions', () => {
  test('executes the command on the owner client with preserved arguments and contains rejections', async () => {
    const harness = createActionHarness();
    const args = [{ file: 'a.php' }, 1, null];
    const run = runAction(harness, {
      kind: 'command',
      command: 'phpunit.runTest',
      arguments: args,
    });
    await observeUntil(() => harness.ownerRequests.length > 0);

    expect(harness.otherRequests.map((request) => request.method)).toEqual([]);
    const request = harness.ownerRequests[0];
    if (!request) throw new Error('expected a workspace/executeCommand request');
    expect(request.method).toBe('workspace/executeCommand');
    expect(request.params).toEqual({ command: 'phpunit.runTest', arguments: args });

    request.reject(new Error('command failed'));
    await run;
  });
});
