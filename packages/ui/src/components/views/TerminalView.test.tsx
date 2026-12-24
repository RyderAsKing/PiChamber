import { mount, setGlobal, settle, wholePage } from '@/test-kit/page';
import { beforeEach, expect, mock, test } from 'bun:test';
import React from 'react';
import { getDefaultTheme } from '@/lib/theme/themes';
import { FakeShells } from './terminal/__tests__/fake-shells';

let shells: FakeShells;
/** The terminal itself needs a real browser; this one shows its text and counts how often each was built. */
let built: string[];
mock.module('@/components/terminal/TerminalViewport', () => ({
  TerminalViewport: ({ sessionKey, chunks, onInput, onResize, isVisible, ref }: {
    sessionKey: string; chunks: { data: string }[]; onInput: (data: string) => void; onResize: (cols: number, rows: number) => void; isVisible: boolean; ref: React.Ref<unknown>;
  }) => {
    React.useEffect(() => { built.push(sessionKey); }, [sessionKey]);
    React.useImperativeHandle(ref, () => ({ focus() {}, fit() { onResize(100, 30); }, getSelection: () => null }), [onResize]);
    return <textarea aria-label={isVisible ? 'Shell' : 'Hidden shell'} value={chunks.map((chunk) => chunk.data).join('')} onChange={(event) => onInput(event.target.value)} />;
  },
}));
const runtime = { platform: 'web', isDesktop: true };
mock.module('@/hooks/useRuntimeAPIs', () => ({ useRuntimeAPIs: () => ({ terminal: shells, runtime }) }));
const theme = { currentTheme: getDefaultTheme(false) };
mock.module('@/contexts/useThemeSystem', () => ({ useThemeSystem: () => theme, useOptionalThemeSystem: () => theme }));
mock.module('@/hooks/useEffectiveDirectory', () => ({ useEffectiveDirectory: () => '/repo' }));

const { TerminalView } = await import('./TerminalView');
const { useTerminalStore } = await import('@/stores/useTerminalStore');
const { useSessionUIStore } = await import('@/sync/session-ui-store');
const { useUIStore } = await import('@/stores/useUIStore');
const { resetTerminalTransport } = await import('@/lib/terminalApi');

beforeEach(() => {
  shells = new FakeShells();
  built = [];
  setGlobal('fetch', async () => Response.json({ ok: true }));
  useTerminalStore.getState().clearAll();
  useSessionUIStore.setState({ currentSessionId: 's' });
  useUIStore.setState({ showTerminalQuickKeysOnDesktop: false });
});

const start = async () => {
  const page = await mount(<TerminalView visible />);
  await settle(10);
  const shown = () => (page.find('Shell') as unknown as HTMLTextAreaElement).value;
  const choose = async (item: string) => { await page.click(page.select('button').find((button) => button.getAttribute('title')?.startsWith('Switch terminal'))!); await settle(10); await wholePage.click(item); await settle(10); };
  const press = async (name: string) => { await page.click(name); await settle(10); };
  return { ...page, shown, choose, press };
};
const prompt = (sessionId: string, data = '$ ', sequence = 1) => shells.send(sessionId, { type: 'snapshot', data, sequence, status: 'running' });

test('opens a shell in the session’s folder, sized to the view, and carries what is typed and printed', async () => {
  const page = await start();
  const [first, ...sizes] = shells.asked();
  expect([first, new Set(sizes)]).toEqual(['start in /repo', new Set(['shell-1 100x30'])]);
  await prompt('shell-1');
  await page.type('Shell', 'ls\r');
  await shells.send('shell-1', { type: 'data', data: 'a.ts', sequence: 2 });
  await shells.send('shell-1', { type: 'data', data: 'a.ts', sequence: 2 });
  expect([shells.asked(), page.shown()]).toEqual([['shell-1 < "ls\\r"'], '$ a.ts']);
});

test('each tab keeps its own shell running while another is shown, and closing one ends it', async () => {
  const page = await start();
  await prompt('shell-1', 'first');
  await page.press('New tab');
  await prompt('shell-2', 'second');
  await shells.send('shell-1', { type: 'data', data: ' goes on', sequence: 2 });
  expect(page.shown()).toBe('second');
  await page.choose('Terminal');
  expect(page.shown()).toBe('first goes on');
  // Switching never rebuilds a terminal: a full-screen program would lose its screen.
  expect(built).toHaveLength(2);
  await page.choose('Close tab');
  expect([shells.open, page.shown()]).toEqual([['shell-2'], 'second']);
});

test('a shell that ends says how, and Restart starts another in its place', async () => {
  const page = await start();
  await prompt('shell-1');
  await shells.send('shell-1', { type: 'exit', exitCode: 1, signal: 9 });
  expect(page.shown()).toBe('$ \r\n[Process exited with code 1 (signal 9)]\r\n');
  expect(page.has('Terminal session ended')).toBe(true);
  await page.press('Restart terminal');
  await prompt('shell-2', 'again');
  expect([page.shown(), page.has('Terminal session ended'), shells.open]).toEqual(['again', false, ['shell-2']]);

  shells.failing = 'No more shells';
  await page.press('Restart terminal');
  expect([page.has('No more shells'), page.shown()]).toEqual([true, 'again']);
});

test('a shell that could not start, or was lost, can be started again', async () => {
  shells.failing = 'No shell here';
  const page = await start();
  expect(page.has('No shell here')).toBe(true);
  shells.failing = null;
  await page.press('Restart terminal');
  await prompt('shell-1');
  expect([page.shown(), page.has('No shell here')]).toEqual(['$ ', false]);

  await shells.fail('shell-1', 'refused');
  expect(page.has('Connection failed: refused')).toBe(true);
  await page.press('Restart terminal');
  await prompt('shell-2', 'new');
  expect(page.shown()).toBe('new');
  // One the server no longer knows, after it restarted, is replaced without a word.
  await shells.fail('shell-2', 'gone', 'SESSION_NOT_FOUND');
  await settle(10);
  await prompt('shell-3', 'newer');
  expect(page.shown()).toBe('newer');
});

test('a terminal opened again after its shell could not start tries once more', async () => {
  shells.failing = 'No shell here';
  const first = await start();
  expect([first.has('No shell here'), shells.asked()]).toEqual([true, ['start in /repo']]);
  await first.unmount();
  shells.failing = null;
  const again = await start();
  await prompt('shell-1');
  expect(again.shown()).toBe('$ ');
});

test('after a new connection every tab listens again, and nothing typed meanwhile is sent', async () => {
  const page = await start();
  await prompt('shell-1');
  await page.press('New tab');
  await prompt('shell-2');
  const before = new Map(shells.listeners);
  shells.asked();
  await settle(() => resetTerminalTransport());
  expect([...shells.listeners.keys()].sort()).toEqual(['shell-1', 'shell-2']);
  expect(shells.asked().sort()).toEqual(['shell-1 100x30', 'shell-2 100x30']);
  await page.type('Shell', 'lost');
  await settle(() => before.get('shell-2')!.onEvent({ type: 'data', data: 'late', sequence: 9 }));
  await prompt('shell-2', '$ back', 2);
  await page.type('Shell', 'kept');
  expect([shells.asked(), page.shown(), built.length]).toEqual([['shell-2 < "kept"'], '$ back', 2]);
});

test('a tab closed while its shell was starting leaves none behind', async () => {
  const page = await start();
  let release!: () => void;
  shells.held = new Promise((resolve) => { release = resolve; });
  await page.press('New tab');
  await settle(() => useTerminalStore.getState().closeTab('/repo', useTerminalStore.getState().getDirectoryState('/repo')!.activeTabId!));
  await settle(release);
  expect(shells.open).toEqual(['shell-1']);
});

test('a dev server’s address, once it answers, gets a Preview button', async () => {
  const page = await start();
  await prompt('shell-1');
  await shells.send('shell-1', { type: 'data', data: 'Local: http://localhost:51', sequence: 2 });
  await shells.send('shell-1', { type: 'data', data: '73/\r\n', sequence: 3 });
  await settle(10);
  await page.press('Open preview pane');
  const panel = useUIStore.getState().contextPanelByDirectory['/repo'];
  expect(JSON.stringify(panel)).toContain('http://localhost:5173/');
});

test('quick keys send what the key would, once with Ctrl or Alt held', async () => {
  useUIStore.setState({ showTerminalQuickKeysOnDesktop: true });
  const page = await start();
  await prompt('shell-1');
  shells.asked();
  await page.press('Esc');
  await page.press('Ctrl');
  await page.type('Shell', 'c');
  await page.type('Shell', 'cc');
  expect(shells.asked()).toEqual(['shell-1 < "\\u001b"', 'shell-1 < "\\u0003"', 'shell-1 < "cc"']);
});

test('without a session there is no terminal', async () => {
  useSessionUIStore.setState({ currentSessionId: null, newSessionDraft: { open: false } as never });
  const page = await start();
  expect([page.text(), shells.log]).toEqual(['Select a session to open the terminal.', []]);
});
