import { mount, mountHook, settle, wholePage } from '@/test-kit/page';
import { FakeFiles } from '@/components/views/files/__tests__/fake-files';
import { FakePi } from '@/sync/__tests__/fake-pi';
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import React from 'react';

import { getPiSessionStore } from '@/apps/pi-session-store';
import { useConfigStore } from '@/stores/useConfigStore';
import { useDirectoryStore } from '@/stores/useDirectoryStore';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { useUIStore } from '@/stores/useUIStore';
import { useSessionUIStore } from '@/sync/session-ui-store';

const theme = { themeMode: 'light', setThemeMode: (mode: string) => { theme.themeMode = mode; } };
mock.module('@/contexts/useThemeSystem', () => ({ useThemeSystem: () => theme, useOptionalThemeSystem: () => null }));
mock.module('@/components/chat/markdown/markdown-worker', () => ({ highlightTokensInWorker: async () => null, highlightCodeInWorker: async () => null }));

const { ContextPanel } = await import('@/components/layout/ContextPanel');
const { RuntimeAPIContext } = await import('@/contexts/runtimeAPIContext');
const { useKeyboardShortcuts } = await import('./useKeyboardShortcuts');

const ui = () => useUIStore.getState();
const initial = [useUIStore, useSessionUIStore, useConfigStore, useDirectoryStore, useProjectsStore].map((store) => [store, store.getState()] as const);
let pi: FakePi;
let hook: { unmount: () => Promise<void> };

beforeEach(async () => {
  pi = new FakePi();
  getPiSessionStore().clear();
  for (const [store, state] of initial) (store.setState as (next: unknown, replace: true) => void)(state, true);
  pi.add('s1', { directory: '/repo' });
  await getPiSessionStore().start({ directory: '/repo', sessionId: 's1' });
  useDirectoryStore.setState({ currentDirectory: '/repo' });
  useSessionUIStore.setState({ currentSessionId: 's1', currentSessionDirectory: '/repo' });
  hook = await mountHook(useKeyboardShortcuts, undefined);
});
afterEach(async () => {
  await hook.unmount();
  pi.dispose();
});

const page = () => document.body as unknown as Parameters<typeof wholePage.press>[0];
/** Presses and releases, as `Ctrl+Shift+m`. */
const press = async (combo: string, init: Record<string, unknown> = {}) => {
  const keys = combo.split('+');
  const key = keys.pop()!;
  await wholePage.press(page(), key, { code: `Key${key.toUpperCase()}`, ctrlKey: keys.includes('Ctrl'), shiftKey: keys.includes('Shift'), altKey: keys.includes('Alt'), ...init });
  await wholePage.fire(page(), 'keyup', { key });
};
const railDirectory = () => ui().contextPanelByDirectory['/repo'];
const railMode = () => {
  const panel = railDirectory();
  return panel?.isOpen ? panel.tabs.find((tab) => tab.id === panel.activeTabId)?.mode : undefined;
};

describe('keyboard shortcuts', () => {
  test('open and close what they are named for', async () => {
    await press('Ctrl+p');
    expect(ui().isCommandPaletteOpen).toBe(true);
    await press('Ctrl+p');
    await press('Ctrl+,');
    expect([ui().isCommandPaletteOpen, ui().isSettingsDialogOpen]).toEqual([false, true]);
    await press('Escape');
    expect(ui().isSettingsDialogOpen).toBe(false);
    await press('Ctrl+/');
    expect(theme.themeMode).toBe('dark');
  });

  test('the model list opens once per press, and not under a dialog', async () => {
    await press('Ctrl+Shift+m');
    expect(ui().isModelSelectorOpen).toBe(true);
    await press('Ctrl+Shift+m', { repeat: true });
    expect(ui().isModelSelectorOpen).toBe(true);
    ui().setModelSelectorOpen(false);
    ui().setSettingsDialogOpen(true);
    await press('Ctrl+Shift+m');
    expect(ui().isModelSelectorOpen).toBe(false);
  });

  test('digits open the panel at that place, and close it again', async () => {
    await press('Ctrl+2');
    const second = railMode();
    await press('Ctrl+3');
    expect([second, railMode()]).toEqual(['file', 'git']);
    await press('Ctrl+3');
    expect(railMode()).toBeUndefined();
    await press('Ctrl+9');
    expect(railMode()).toBeUndefined();
  });

  test('a phone has no panels to open', async () => {
    useUIStore.setState({ isMobile: true });
    for (const combo of ['Ctrl+2', 'Ctrl+j', 'Ctrl+b']) await press(combo);
    expect(railDirectory()?.isOpen ?? false).toBe(false);
  });

  test('favorite models are walked both ways', async () => {
    const favorites = ['one', 'two', 'three'].map((modelID) => ({ providerID: 'acme', modelID }));
    useUIStore.setState({ favoriteModels: favorites });
    const picked: string[] = [];
    useConfigStore.setState({
      currentProviderId: 'other',
      selectModel: (currentProviderId: string, currentModelId: string) => { picked.push(currentModelId); useConfigStore.setState({ currentProviderId, currentModelId }); },
    } as Partial<ReturnType<typeof useConfigStore.getState>>);
    for (const combo of ['Ctrl+[', 'Ctrl+]', 'Ctrl+]', 'Ctrl+[']) await press(combo);
    expect(picked).toEqual(['three', 'one', 'two', 'one']);
  });

  test('Escape stops the session only when pressed twice', async () => {
    await press('Escape');
    await press('Escape');
    expect(pi.requests).not.toContain('abortSession:s1');
    await settle(() => pi.emit('session.lifecycle', 's1', { state: 'busy' }));
    await press('Escape');
    expect(pi.requests).not.toContain('abortSession:s1');
    await press('Escape');
    expect(pi.requests).toContain('abortSession:s1');
  });

  test('Escape in the side panel is used there first, then closes it, and never stops the session', async () => {
    await settle(() => pi.emit('session.lifecycle', 's1', { state: 'busy' }));
    await press('Ctrl+2');
    const files = new FakeFiles({ '/repo/a.ts': 'one' });
    const panel = await mount(<RuntimeAPIContext value={{ files } as never}><ContextPanel /></RuntimeAPIContext>);
    await settle(20);
    const escape = async (label: string) => {
      await wholePage.press(label, 'Escape');
      return railMode();
    };
    await panel.type('Search files', 'b');
    expect(await escape('Search files')).toBe('file');
    expect(panel.find('Search files').value).toBe('');
    // A field that Escape takes away, as a comment being written, leaves the focus in the panel.
    const [aside] = panel.select('aside');
    const field = document.createElement('input');
    field.setAttribute('aria-label', 'Comment');
    field.addEventListener('keydown', (event) => { event.preventDefault(); field.remove(); });
    aside.appendChild(field as never);
    field.focus();
    expect(await escape('Comment')).toBe('file');
    await settle(40);
    expect(document.activeElement as unknown).toBe(aside);
    expect(await escape('Search files')).toBeUndefined();
    expect(pi.requests).not.toContain('abortSession:s1');
    await panel.unmount();
  });

  test('a command of one’s own runs, but never shadows a built-in one', async () => {
    useUIStore.setState({ commandTriggers: [
      { id: 'a', command: 'compact', combo: 'mod+p' }, { id: 'b', command: 'review', combo: 'mod+alt+r' },
    ] as ReturnType<typeof ui>['commandTriggers'] });
    await press('Ctrl+p');
    expect(pi.requests.filter((request) => request.startsWith('sendPrompt'))).toEqual([]);
    await press('Ctrl+Alt+r');
    expect(pi.requests.filter((request) => request.startsWith('sendPrompt'))).toHaveLength(1);
  });

  test('Alt+Up and Alt+Down step through visible sidebar sessions and honor overrides', async () => {
    pi.add('s2', { directory: '/repo', createdAt: 200, updatedAt: 200 });
    pi.add('s3', { directory: '/repo', createdAt: 100, updatedAt: 100 });
    useProjectsStore.setState({ projects: [{ id: 'repo', path: '/repo' }], activeProjectId: 'repo' });
    await getPiSessionStore().refreshAllDirectoryCatalogs(['/repo']);
    useUIStore.setState({ sidebarViewMode: 'threads' });
    useSessionUIStore.setState({ currentSessionId: 's1', currentSessionDirectory: '/repo' });

    await wholePage.press(page(), 'ArrowDown', { code: 'ArrowDown', altKey: true });
    expect(useSessionUIStore.getState().currentSessionId).toBe('s2');
    await wholePage.press(page(), 'ArrowDown', { code: 'ArrowDown', altKey: true });
    expect(useSessionUIStore.getState().currentSessionId).toBe('s3');
    await wholePage.press(page(), 'ArrowUp', { code: 'ArrowUp', altKey: true });
    expect(useSessionUIStore.getState().currentSessionId).toBe('s2');

    // Custom override replaces Alt+Down.
    useUIStore.setState({ shortcutOverrides: { next_session: 'mod+shift+j' } });
    await wholePage.press(page(), 'ArrowDown', { code: 'ArrowDown', altKey: true });
    expect(useSessionUIStore.getState().currentSessionId).toBe('s2');
    await press('Ctrl+Shift+j');
    expect(useSessionUIStore.getState().currentSessionId).toBe('s3');
  });

  test('Alt+Up and Alt+Down yield during IME composition, handled keys, modals, selects, terminals, file editors, and macOS multi-line inputs', async () => {
    pi.add('s2', { directory: '/repo', createdAt: 200, updatedAt: 200 });
    useProjectsStore.setState({ projects: [{ id: 'repo', path: '/repo' }], activeProjectId: 'repo' });
    await getPiSessionStore().refreshAllDirectoryCatalogs(['/repo']);
    useUIStore.setState({ sidebarViewMode: 'threads' });
    useSessionUIStore.setState({ currentSessionId: 's1', currentSessionDirectory: '/repo' });

    const withUserAgent = async (userAgent: string, run: () => Promise<void>) => {
      const prev = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
      Object.defineProperty(globalThis, 'navigator', { value: { userAgent }, configurable: true });
      try {
        await run();
      } finally {
        if (prev) Object.defineProperty(globalThis, 'navigator', prev);
        else delete (globalThis as Record<string, unknown>).navigator;
      }
    };

    const mounted = await mount(
      <div>
        <button type="button" aria-label="Plain button">Plain</button>
        <button type="button" aria-label="Handled button" onKeyDown={(event) => event.preventDefault()}>Handled</button>
        <select aria-label="Branch picker"><option>main</option></select>
        <div role="dialog"><button type="button" aria-label="Dialog button">OK</button></div>
        <div data-terminal-owner="dock"><textarea aria-label="Terminal input" /></div>
        <div className="cm-editor"><div className="cm-content" contentEditable aria-label="Editable file" /></div>
        <div className="cm-editor"><div className="cm-content" contentEditable={false} aria-label="Readonly file" /></div>
        <textarea aria-label="Single textarea" />
        <textarea aria-label="Multi textarea" />
        <div data-chat-input="true">
          <div className="cm-content" contentEditable suppressContentEditableWarning aria-label="Single composer">
            <div className="cm-line">first line</div>
          </div>
        </div>
        <div data-chat-input="true">
          <div className="cm-content" contentEditable suppressContentEditableWarning aria-label="Multi composer">
            <div className="cm-line">first line</div>
            <div className="cm-line">second line</div>
          </div>
        </div>
      </div>,
    );

    await mounted.type('Single textarea', 'single line');
    await mounted.type('Multi textarea', 'line 1\nline 2');

    const stepFrom = async (label: string, init: Record<string, unknown> = {}) => {
      await settle(() => useSessionUIStore.setState({ currentSessionId: 's1', currentSessionDirectory: '/repo' }));
      const target = mounted.find(label);
      target.focus();
      await wholePage.press(target, 'ArrowDown', { code: 'ArrowDown', altKey: true, ...init });
      return useSessionUIStore.getState().currentSessionId;
    };

    // Active IME composition (both isComposing and WebKit keyCode 229 fallback) yields.
    expect(await stepFrom('Plain button', { isComposing: true })).toBe('s1');
    expect(await stepFrom('Plain button', { keyCode: 229 })).toBe('s1');
    // Already-handled keys, selects, dialogs, terminals, editable file editors, and overlays yield.
    expect(await stepFrom('Handled button')).toBe('s1');
    expect(await stepFrom('Branch picker')).toBe('s1');
    expect(await stepFrom('Dialog button')).toBe('s1');
    expect(await stepFrom('Terminal input')).toBe('s1');
    expect(await stepFrom('Editable file')).toBe('s1');
    expect(await stepFrom('Readonly file')).toBe('s2');

    useUIStore.setState({ isCommandPaletteOpen: true });
    expect(await stepFrom('Plain button')).toBe('s1');
    useUIStore.setState({ isCommandPaletteOpen: false });

    // macOS Option+Arrow yields in multi-line inputs, allows single-line and custom non-Option bindings.
    await withUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', async () => {
      expect(await stepFrom('Single composer')).toBe('s2');
      expect(await stepFrom('Multi composer')).toBe('s1');
      expect(await stepFrom('Single textarea')).toBe('s2');
      expect(await stepFrom('Multi textarea')).toBe('s1');

      useUIStore.setState({ shortcutOverrides: { next_session: 'ctrl+alt+arrowdown' } });
      expect(await stepFrom('Multi composer', { ctrlKey: true })).toBe('s2');
      useUIStore.setState({ shortcutOverrides: {} });
    });

    // Non-macOS does not yield Alt+Arrow in multi-line inputs.
    await withUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64)', async () => {
      expect(await stepFrom('Multi composer')).toBe('s2');
      expect(await stepFrom('Multi textarea')).toBe('s2');
    });
  });
});
