/**
 * Regression guard for the Vim file-editor keymap Escape exception.
 *
 * With the file editor keymap set to Vim, Escape inside an open file must
 * reach the CodeMirror vim extension (e.g. Insert → Normal) instead of
 * closing the context panel (desktop) or the mobile file sheet. Escape
 * still closes in every other case: the default keymap, or focus on
 * non-editor panel chrome even with the Vim keymap on.
 *
 * Companion to contextPanelEscapeClosesTerminal.test.ts (issue #2644),
 * whose terminal exception this mirrors.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const contextPanelSource = readFileSync(join(__dirname, '..', 'ContextPanel.tsx'), 'utf-8');
const mobileWorkspaceDrawerSource = readFileSync(
  join(__dirname, '..', '..', '..', 'apps', 'MobileWorkspaceDrawer.tsx'),
  'utf-8',
);

describe('Vim file-editor keymap: Escape in the editor must not close the context panel', () => {
  test('the capture handler exempts the CodeMirror editor when the Vim keymap is on', () => {
    const start = contextPanelSource.indexOf('const handlePanelKeyDownCapture = React.useCallback(');
    expect(start).toBeGreaterThan(-1);
    const end = contextPanelSource.indexOf('}, [fileEditorKeymap, handleClose]);', start);
    expect(end).toBeGreaterThan(start);
    const handler = contextPanelSource.slice(start, end);

    expect(handler).toContain("fileEditorKeymap === 'vim'");
    expect(handler).toContain("closest('.cm-editor')");

    // The guard must return before preventDefault/stopPropagation so the
    // CodeMirror vim extension receives Escape (Insert → Normal).
    const guardIndex = handler.indexOf("fileEditorKeymap === 'vim'");
    const preventIndex = handler.indexOf('event.preventDefault()');
    expect(guardIndex).toBeGreaterThan(-1);
    expect(preventIndex).toBeGreaterThan(guardIndex);
  });

  test('the handler reads fileEditorKeymap and depends on it', () => {
    expect(contextPanelSource).toContain('useUIStore((state) => state.fileEditorKeymap)');
    expect(contextPanelSource).toContain('}, [fileEditorKeymap, handleClose]);');
  });

  test('the mobile drawer exempts the CodeMirror editor when the Vim keymap is on', () => {
    const handlerStart = mobileWorkspaceDrawerSource.indexOf('const handleKeyDown = (event: KeyboardEvent) => {');
    expect(handlerStart).toBeGreaterThan(-1);
    const handler = mobileWorkspaceDrawerSource.slice(handlerStart, handlerStart + 800);

    expect(handler).toContain("fileEditorKeymap === 'vim'");
    expect(handler).toContain("closest('.cm-editor')");

    // The guard must return before handleClose so the sheet stays open.
    const guardIndex = handler.indexOf("fileEditorKeymap === 'vim'");
    const closeIndex = handler.indexOf('handleClose()');
    expect(guardIndex).toBeGreaterThan(-1);
    expect(closeIndex).toBeGreaterThan(guardIndex);

    // The effect must re-bind when the keymap setting changes.
    expect(mobileWorkspaceDrawerSource).toContain(
      '}, [fileEditorKeymap, handleClose, open, tab, variant]);',
    );
  });
});

type Listener = { capture: boolean; onEvent: (event: SimulatedEvent) => void };
type SimulatedEvent = {
  key: string;
  defaultPrevented: boolean;
  propagationStopped: boolean;
  target: SimNode;
  preventDefault(): void;
  stopPropagation(): void;
};

/** Root-first ancestor path (the node itself included), mirroring event pathing. */
const ancestorPath = (root: SimNode): SimNode[] => {
  const path: SimNode[] = [];
  let cursor: SimNode | null = root;
  while (cursor !== null) {
    path.push(cursor);
    cursor = cursor.parent;
  }
  path.reverse();
  return path;
};

class SimNode {
  readonly children: SimNode[] = [];
  readonly classes: ReadonlySet<string>;
  private listeners: Listener[] = [];
  parent: SimNode | null = null;

  constructor(classes: string[] = []) {
    this.classes = new Set(classes);
  }

  addListener(listener: Listener): void {
    this.listeners.push(listener);
  }

  attach(child: SimNode): void {
    child.parent = this;
    this.children.push(child);
  }

  /** Mirrors Element.closest for the '.cm-editor' selector the handlers use. */
  closest(selector: string): SimNode | null {
    expect(selector).toBe('.cm-editor');
    return ancestorPath(this).find((node) => node.classes.has('cm-editor')) ?? null;
  }

  dispatch(event: SimulatedEvent): SimulatedEvent {
    const path = ancestorPath(this);

    for (let i = 0; i < path.length; i += 1) {
      if (event.propagationStopped) return event;
      for (const listener of path[i].listeners) {
        if (!listener.capture) continue;
        listener.onEvent(event);
        if (event.propagationStopped) return event;
      }
    }
    for (let i = path.length - 1; i >= 0; i -= 1) {
      if (event.propagationStopped) return event;
      for (const listener of path[i].listeners) {
        if (listener.capture) continue;
        listener.onEvent(event);
        if (event.propagationStopped) return event;
      }
    }
    return event;
  }
}

const makeEscapeEvent = (target: SimNode): SimulatedEvent => {
  const event: SimulatedEvent = {
    key: 'Escape',
    defaultPrevented: false,
    propagationStopped: false,
    target,
    preventDefault() {
      event.defaultPrevented = true;
    },
    stopPropagation() {
      event.propagationStopped = true;
    },
  };
  return event;
};

/** Mirrors the fixed ContextPanel capture handler (terminal case aside). */
const panelCaptureHandler = (fileEditorKeymap: 'default' | 'vim', calls: string[]) =>
  (event: SimulatedEvent) => {
    if (event.key !== 'Escape') return;
    if (
      fileEditorKeymap === 'vim' &&
      event.target.closest('.cm-editor') !== null
    ) {
      calls.push('panel-capture-skipped');
      return;
    }
    calls.push('panel-capture-closed');
    event.preventDefault();
    event.stopPropagation();
  };

/** Mirrors the fixed MobileWorkspaceDrawer document keydown handler. */
const drawerEscapeHandler = (
  fileEditorKeymap: 'default' | 'vim',
  tab: string,
  calls: string[],
) =>
  (event: SimulatedEvent) => {
    if (event.key !== 'Escape') return;
    if (tab === 'terminal') return;
    if (
      fileEditorKeymap === 'vim' &&
      event.target.closest('.cm-editor') !== null
    ) {
      calls.push('sheet-skipped');
      return;
    }
    calls.push('sheet-closed');
  };

const buildEditorDom = () => {
  const panel = new SimNode();
  const editor = new SimNode(['cm-editor']);
  const editorContent = new SimNode();
  panel.attach(editor);
  editor.attach(editorContent);
  return { panel, editor, editorContent };
};

describe('fixed Escape propagation for the Vim file editor', () => {
  test('with the Vim keymap, Escape inside the editor reaches CodeMirror and keeps the panel open', () => {
    const { panel, editor, editorContent } = buildEditorDom();
    const calls: string[] = [];

    panel.addListener({ capture: true, onEvent: panelCaptureHandler('vim', calls) });
    // CodeMirror's vim key handling listens on the editor DOM (bubble phase).
    editor.addListener({ capture: false, onEvent: () => calls.push('codeMirror-vim') });

    const event = makeEscapeEvent(editorContent);
    editorContent.dispatch(event);

    expect(calls).toEqual(['panel-capture-skipped', 'codeMirror-vim']);
    expect(event.propagationStopped).toBe(false);
    expect(event.defaultPrevented).toBe(false);
  });

  test('with the default keymap, Escape inside the editor still closes the panel', () => {
    const { panel, editor, editorContent } = buildEditorDom();
    const calls: string[] = [];

    panel.addListener({ capture: true, onEvent: panelCaptureHandler('default', calls) });
    editor.addListener({ capture: false, onEvent: () => calls.push('codeMirror-vim') });

    const event = makeEscapeEvent(editorContent);
    editorContent.dispatch(event);

    expect(calls).toEqual(['panel-capture-closed']);
    expect(event.propagationStopped).toBe(true);
    expect(event.defaultPrevented).toBe(true);
  });

  test('with the Vim keymap, Escape on non-editor panel chrome still closes the panel', () => {
    const panel = new SimNode();
    const headerButton = new SimNode();
    panel.attach(headerButton);

    const calls: string[] = [];
    panel.addListener({ capture: true, onEvent: panelCaptureHandler('vim', calls) });

    const event = makeEscapeEvent(headerButton);
    headerButton.dispatch(event);

    expect(calls).toEqual(['panel-capture-closed']);
    expect(event.propagationStopped).toBe(true);
    expect(event.defaultPrevented).toBe(true);
  });
});

describe('fixed Escape handling for the mobile file sheet', () => {
  const buildSheetDom = () => {
    const documentRoot = new SimNode();
    const sheet = new SimNode();
    const editor = new SimNode(['cm-editor']);
    const editorContent = new SimNode();
    const headerButton = new SimNode();
    documentRoot.attach(sheet);
    sheet.attach(editor);
    editor.attach(editorContent);
    sheet.attach(headerButton);
    return { documentRoot, editorContent, headerButton };
  };

  test('with the Vim keymap, Escape inside the editor keeps the sheet open', () => {
    const { documentRoot, editorContent } = buildSheetDom();
    const calls: string[] = [];
    documentRoot.addListener({ capture: false, onEvent: drawerEscapeHandler('vim', 'files', calls) });

    const event = makeEscapeEvent(editorContent);
    editorContent.dispatch(event);

    expect(calls).toEqual(['sheet-skipped']);
    expect(event.propagationStopped).toBe(false);
  });

  test('with the default keymap, Escape inside the editor closes the sheet', () => {
    const { documentRoot, editorContent } = buildSheetDom();
    const calls: string[] = [];
    documentRoot.addListener({ capture: false, onEvent: drawerEscapeHandler('default', 'files', calls) });

    const event = makeEscapeEvent(editorContent);
    editorContent.dispatch(event);

    expect(calls).toEqual(['sheet-closed']);
  });

  test('with the Vim keymap, Escape on non-editor sheet chrome still closes the sheet', () => {
    const { documentRoot, headerButton } = buildSheetDom();
    const calls: string[] = [];
    documentRoot.addListener({ capture: false, onEvent: drawerEscapeHandler('vim', 'files', calls) });

    const event = makeEscapeEvent(headerButton);
    headerButton.dispatch(event);

    expect(calls).toEqual(['sheet-closed']);
  });
});