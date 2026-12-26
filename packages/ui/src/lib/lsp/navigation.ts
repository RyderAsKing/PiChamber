import type { Extension } from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';
import type { Command } from '@codemirror/view';
import { findReferences, LSPPlugin } from '@acode.app/lsp-client';
import type { LspPosition, LspRange } from './codeLens';

export type LspLocation = { uri: string; range: LspRange };
export type NavigationDecision = 'definition' | 'references' | 'none';

export type RevealLocation = (uri: string, position: LspPosition) => boolean;
export type NavigationOptions = { revealLocation?: RevealLocation };

type DefinitionParams = {
  textDocument: { uri: string };
  position: LspPosition;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

const toPosition = (value: unknown): LspPosition | null => {
  if (!isRecord(value)) return null;
  const { line, character } = value;
  if (typeof line !== 'number' || !Number.isInteger(line) || line < 0) return null;
  if (typeof character !== 'number' || !Number.isInteger(character) || character < 0) return null;
  return { line, character };
};

const toRange = (value: unknown): LspRange | null => {
  if (!isRecord(value)) return null;
  const start = toPosition(value.start);
  const end = toPosition(value.end);
  if (!start || !end) return null;
  return { start, end };
};

const toLocation = (value: unknown): LspLocation | null => {
  if (!isRecord(value)) return null;

  const uri = value.uri;
  if (typeof uri === 'string' && uri.length > 0) {
    const range = toRange(value.range);
    if (!range) return null;
    return { uri, range };
  }

  const targetUri = value.targetUri;
  if (typeof targetUri === 'string' && targetUri.length > 0) {
    // A LocationLink prefers the selection range and falls back to the full target.
    const range = toRange(value.targetSelectionRange) ?? toRange(value.targetRange);
    if (!range) return null;
    return { uri: targetUri, range };
  }

  return null;
};

/** Inclusive range membership; malformed coordinates never throw, they are not inside. */
export const rangeContainsPosition = (range: LspRange, position: LspPosition): boolean => {
  const start = isRecord(range) ? toPosition(range.start) : null;
  const end = isRecord(range) ? toPosition(range.end) : null;
  const target = toPosition(position);
  if (!start || !end || !target) return false;

  if (target.line < start.line || target.line > end.line) return false;
  if (target.line === start.line && target.character < start.character) return false;
  if (target.line === end.line && target.character > end.character) return false;
  return true;
};

/**
 * Accept every shape `textDocument/definition` may answer with (Location,
 * Location[], LocationLink, LocationLink[], null) and return clean locations in
 * input order. Malformed entries are dropped instead of throwing; inputs stay
 * untouched.
 */
export const normalizeDefinitionResult = (value: unknown): LspLocation[] => {
  const entries = Array.isArray(value) ? value : [value];
  const locations: LspLocation[] = [];
  for (const entry of entries) {
    const location = toLocation(entry);
    if (location) locations.push(location);
  }
  return locations;
};

/**
 * Choose the navigation action: a definition that lands on the cursor's own
 * declaration means the user wants its references; any other location is a
 * definition jump.
 */
export const decideNavigation = (input: {
  uri: string;
  position: LspPosition;
  locations: readonly LspLocation[];
}): NavigationDecision => {
  let hasLocation = false;
  for (const location of input.locations) {
    if (!location || typeof location.uri !== 'string' || location.uri.length === 0) continue;
    hasLocation = true;
    if (location.uri === input.uri && rangeContainsPosition(location.range, input.position)) {
      return 'references';
    }
  }
  return hasLocation ? 'definition' : 'none';
};

// Each editor view's latest navigation supersedes that view's earlier in-flight
// definition requests; other views keep their own in-flight navigation.
const navigationGenerations = new WeakMap<EditorView, number>();

const nextGeneration = (view: EditorView): number => {
  const generation = (navigationGenerations.get(view) ?? 0) + 1;
  navigationGenerations.set(view, generation);
  return generation;
};

const isCurrentGeneration = (view: EditorView, generation: number): boolean =>
  navigationGenerations.get(view) === generation;

type CapabilityProbe = { hasCapability: (capability: string) => boolean | null };

const isCapabilityProbe = (value: unknown): value is CapabilityProbe =>
  isRecord(value) && typeof value.hasCapability === 'function';

/** A client without the capability probe is treated as able to serve. */
const advertisesCapability = (plugin: LSPPlugin, capability: string): boolean => {
  const client: unknown = plugin.client;
  if (!isCapabilityProbe(client)) return true;
  return client.hasCapability(capability) === true;
};

type NavigationTarget = { plugin: LSPPlugin; servesDefinition: boolean };

const selectNavigationTarget = (view: EditorView): NavigationTarget | null => {
  for (const plugin of LSPPlugin.getAll(view, 'definition')) {
    if (advertisesCapability(plugin, 'definitionProvider')) {
      return { plugin, servesDefinition: true };
    }
  }

  for (const plugin of LSPPlugin.getAll(view, 'references')) {
    if (advertisesCapability(plugin, 'referencesProvider')) {
      return { plugin, servesDefinition: false };
    }
  }

  return null;
};

/**
 * Clamp the server position onto the document: an out-of-date server can point
 * past the end of a line, and a throwing dispatch would silently lose the
 * navigation.
 */
export const dispatchClampedSelection = (view: EditorView, position: LspPosition): void => {
  const doc = view.state.doc;
  const lineNumber = Math.min(Math.max(position.line + 1, 1), doc.lines);
  const line = doc.line(lineNumber);
  const character = Math.min(Math.max(position.character, 0), line.length);
  view.dispatch({
    selection: { anchor: line.from + character },
    scrollIntoView: true,
  });
};

type DisplayFileWorkspace = {
  displayFile: (uri: string) => Promise<EditorView | null>;
};

const getWorkspace = (plugin: LSPPlugin): DisplayFileWorkspace | null => {
  const client: unknown = plugin.client;
  if (!isRecord(client)) return null;
  const workspace = client.workspace;
  if (!isRecord(workspace) || typeof workspace.displayFile !== 'function') return null;
  return workspace as unknown as DisplayFileWorkspace;
};

const applyDefinitionResult = async (
  view: EditorView,
  plugin: LSPPlugin,
  position: LspPosition,
  generation: number,
  result: unknown,
  revealLocation?: RevealLocation,
): Promise<void> => {
  if (!isCurrentGeneration(view, generation)) return;

  const locations = normalizeDefinitionResult(result);
  const decision = decideNavigation({ uri: plugin.uri, position, locations });
  if (decision === 'references') {
    findReferences(view);
    return;
  }
  if (decision !== 'definition') return;

  const target = locations[0];
  if (!target) return;

  // A same-file target only needs the cursor moved.
  if (target.uri === plugin.uri) {
    dispatchClampedSelection(view, target.range.start);
    return;
  }

  // Another file is handed to the host first so it can open the file before the
  // editor exists.
  if (revealLocation && revealLocation(target.uri, target.range.start)) return;

  // Without a host hand-off, fall back to the owning client's workspace using
  // only this first response, never a second definition request.
  const workspace = getWorkspace(plugin);
  if (!workspace) return;
  let targetView: EditorView | null;
  try {
    targetView = await workspace.displayFile(target.uri);
  } catch {
    // A failed or throwing workspace stays contained so editing keeps working.
    return;
  }
  if (!targetView) return;
  // A newer gesture in the source view supersedes the pending fallback.
  if (!isCurrentGeneration(view, generation)) return;
  dispatchClampedSelection(targetView, target.range.start);
};

const runDefinitionNavigation = async (
  view: EditorView,
  plugin: LSPPlugin,
  position: LspPosition,
  generation: number,
  request: Promise<unknown>,
  revealLocation?: RevealLocation,
): Promise<void> => {
  try {
    const result = await request;
    await applyDefinitionResult(view, plugin, position, generation, result, revealLocation);
  } catch {
    // A failed definition request stays contained so editing keeps working.
  }
};

const startDefinitionNavigation = (
  view: EditorView,
  plugin: LSPPlugin,
  generation: number,
  revealLocation?: RevealLocation,
): boolean => {
  try {
    plugin.client.sync();
    const position = plugin.toPosition(view.state.selection.main.head);
    const request = plugin.client.request<DefinitionParams, unknown>('textDocument/definition', {
      textDocument: { uri: plugin.uri },
      position,
    });
    void runDefinitionNavigation(view, plugin, position, generation, request, revealLocation);
    return true;
  } catch {
    // A failed request setup stays contained so editing keeps working.
    return false;
  }
};

const runNavigation = (view: EditorView, revealLocation?: RevealLocation): boolean => {
  const target = selectNavigationTarget(view);
  if (!target) return false;

  const generation = nextGeneration(view);
  if (!target.servesDefinition) {
    return findReferences(view);
  }

  return startDefinitionNavigation(view, target.plugin, generation, revealLocation);
};

export const navigateSymbol: Command = (view: EditorView): boolean => runNavigation(view);

const handleMouseDown = (
  event: MouseEvent,
  view: EditorView,
  revealLocation?: RevealLocation,
): boolean => {
  if (event.button !== 0 || (!event.ctrlKey && !event.metaKey)) return false;
  // Only take over the gesture when a language server can serve it; otherwise
  // CodeMirror's default Ctrl/Cmd+click (add a selection range) must survive.
  if (
    LSPPlugin.getAll(view, 'definition').length === 0
    && LSPPlugin.getAll(view, 'references').length === 0
  ) return false;

  const position = view.posAtCoords({ x: event.clientX, y: event.clientY });
  if (position === null) return false;

  view.dispatch({ selection: { anchor: position }, scrollIntoView: true });
  view.focus();
  runNavigation(view, revealLocation);
  event.preventDefault();
  return true;
};

/**
 * Mod-b and Ctrl/Cmd+left click navigate to the symbol's definition or show
 * its references. Without an attached LSP plugin both stay inert.
 * `revealLocation` lets the host open a definition that lives in another file;
 * when it is absent or declines, the owning client's workspace shows the file.
 */
export const navigationExtension = (options: NavigationOptions = {}): Extension => {
  const revealLocation = options.revealLocation;
  const navigation: Command = revealLocation
    ? (view: EditorView): boolean => runNavigation(view, revealLocation)
    : navigateSymbol;
  return [
    keymap.of([{ key: 'Mod-b', run: navigation }]),
    EditorView.domEventHandlers({
      mousedown: (event: MouseEvent, view: EditorView): boolean =>
        handleMouseDown(event, view, revealLocation),
    }),
  ];
};
