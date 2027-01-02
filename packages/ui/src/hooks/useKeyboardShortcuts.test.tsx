import { mount, mountHook, settle, wholePage } from '@/test-kit/page';
import { FakeFiles } from '@/components/views/files/__tests__/fake-files';
import { FakePi } from '@/sync/__tests__/fake-pi';
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';

import { getPiSessionStore } from '@/apps/pi-session-store';
import { resetSessionMru } from '@/lib/sessionMru';
import { useConfigStore } from '@/stores/useConfigStore';
import { useDirectoryStore } from '@/stores/useDirectoryStore';
import { useUIStore } from '@/stores/useUIStore';
import { useSessionUIStore } from '@/sync/session-ui-store';

const theme = { themeMode: 'light', setThemeMode: (mode: string) => { theme.themeMode = mode; } };
mock.module('@/contexts/useThemeSystem', () => ({ useThemeSystem: () => theme, useOptionalThemeSystem: () => null }));
mock.module('@/components/chat/markdown/markdown-worker', () => ({ highlightTokensInWorker: async () => null, highlightCodeInWorker: async () => null }));

const { ContextPanel } = await import('@/components/layout/ContextPanel');
const { RuntimeAPIContext } = await import('@/contexts/runtimeAPIContext');
const { useKeyboardShortcuts } = await import('./useKeyboardShortcuts');

const ui = () => useUIStore.getState();
const initial = [useUIStore, useSessionUIStore, useConfigStore, useDirectoryStore].map((store) => [store, store.getState()] as const);
let pi: FakePi;
let hook: { unmount: () => Promise<void> };

beforeEach(async () => {
  pi = new FakePi();
  resetSessionMru();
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

  test('Ctrl+Tab switches recent sessions on Desktop, yields to focused terminal, and stays unassigned on Web by default', async () => {
    pi.add('s2', { directory: '/repo', createdAt: 200, updatedAt: 200 });
    pi.add('s3', { directory: '/repo', createdAt: 100, updatedAt: 100 });
    await getPiSessionStore().refreshAllDirectoryCatalogs(['/repo']);
    await settle(() => useSessionUIStore.getState().setCurrentSession('s2', '/repo'));
    await settle(() => useSessionUIStore.getState().setCurrentSession('s3', '/repo'));

    // On Web (default), Ctrl+Tab is unassigned and does nothing.
    await wholePage.press(page(), 'Tab', { code: 'Tab', ctrlKey: true });
    expect(useSessionUIStore.getState().currentSessionId).toBe('s3');

    const win = window as unknown as { __PICHAMBER_ELECTRON__?: { runtime: string } };
    win.__PICHAMBER_ELECTRON__ = { runtime: 'electron' };
    try {
      // Quick tap Ctrl+Tab switches s3 -> s2 and commits on Control keyup.
      await wholePage.press(page(), 'Tab', { code: 'Tab', ctrlKey: true });
      expect(useSessionUIStore.getState().currentSessionId).toBe('s2');
      await wholePage.fire(page(), 'keyup', { key: 'Control' });

      // Next quick tap bounces right back s2 -> s3.
      await wholePage.press(page(), 'Tab', { code: 'Tab', ctrlKey: true });
      expect(useSessionUIStore.getState().currentSessionId).toBe('s3');
      await wholePage.fire(page(), 'keyup', { key: 'Control' });

      // Hold Ctrl across two taps walks deeper: s3 -> s2 -> s1.
      await wholePage.press(page(), 'Tab', { code: 'Tab', ctrlKey: true });
      expect(useSessionUIStore.getState().currentSessionId).toBe('s2');
      await wholePage.press(page(), 'Tab', { code: 'Tab', ctrlKey: true });
      expect(useSessionUIStore.getState().currentSessionId).toBe('s1');
      await wholePage.fire(page(), 'keyup', { key: 'Control' });

      // Embedded terminal keeps Ctrl+Tab when focused.
      const terminal = document.createElement('div');
      terminal.setAttribute('data-terminal-owner', 'dock');
      const termTarget = document.createElement('textarea');
      terminal.appendChild(termTarget);
      document.body.appendChild(terminal);
      try {
        await wholePage.press(termTarget as never, 'Tab', { code: 'Tab', ctrlKey: true });
        expect(useSessionUIStore.getState().currentSessionId).toBe('s1');
      } finally {
        terminal.remove();
      }
    } finally {
      delete win.__PICHAMBER_ELECTRON__;
    }
  });
});
