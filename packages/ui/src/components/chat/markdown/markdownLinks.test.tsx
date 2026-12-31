import { mount, setGlobal, settle } from '@/test-kit/page';
import { beforeEach, expect, mock, test } from 'bun:test';
import React from 'react';
import type { RuntimeAPIs } from '@/lib/api/types';

let said: string[];
const toast = Object.fromEntries(['error', 'info'].map((kind) => [kind, (title: string, options?: { description?: string }) => said.push(`${title}: ${options?.description}`)]));
mock.module('@/components/ui', () => ({ toast }));
let opened: string[];
mock.module('../openRequestActions', () => ({ openChatLink: (url: string) => opened.push(url) }));

const { useMarkdownLinks } = await import('./markdownLinks');
const { registerRuntimeAPIs } = await import('@/contexts/runtimeAPIRegistry');
const { useUIStore } = await import('@/stores/useUIStore');
const { useFilesViewTabsStore } = await import('@/stores/useFilesViewTabsStore');

/** What the server says about each path; anything else is missing. */
let files: Record<string, number>;
let asked: string[];
beforeEach(() => {
  [said, opened, asked, files] = [[], [], [], { '/repo/src/a.ts': 200, '/repo/broken.ts': 500, '/etc/hosts': 400, '/shared/a.md': 200 }];
  setGlobal('fetch', async (input: string | URL | Request) => {
    const path = new URL(String(input instanceof Request ? input.url : input), 'http://localhost').searchParams.get('path')!;
    asked.push(path);
    return Response.json({ exists: path in files }, { status: files[path] ?? 200 });
  });
  useUIStore.setState({
    openContextFile: (directory, path) => opened.push(`${directory} ${path}`),
    openContextFileAtLine: (directory, path, line, column) => opened.push(`${directory} ${path}:${line}:${column}`),
  });
});

const Message = ({ children }: React.PropsWithChildren) => {
  const ref = React.useRef<HTMLDivElement>(null);
  useMarkdownLinks(ref, '/repo');
  return <div ref={ref}>{children}</div>;
};
const code = (text: string) => <code data-markdown="inline-code">{text}</code>;

test.each<[string, React.ReactNode, opened: string[], said: string[]]>([
  ['a file in the project', <a data-pichamber-local-path="/repo/src/a.ts">a</a>, ['/repo /repo/src/a.ts'], []],
  ['at its line', <a data-pichamber-local-path="src/a.ts" data-pichamber-local-line="4">a</a>, ['/repo /repo/src/a.ts:4:1'], []],
  ['that is gone', <a data-pichamber-local-path="src/b.ts">b</a>, [], ['File not found: /repo/src/b.ts']],
  ['the server cannot check', <a data-pichamber-local-path="broken.ts">b</a>, [], ['Couldn\'t open the file: /repo/broken.ts']],
  ['outside the project', <a href="file:///etc/hosts">hosts</a>, [], ['This file is outside the project: /etc/hosts']],
  ['in an extra folder of the project', <a href="file:///shared/a.md">a</a>, ['/repo /shared/a.md'], []],
  ['on the web', <a href="https://example.com/x">x</a>, ['https://example.com/x'], []],
  ['within the page', <a href="#intro">intro</a>, [], []],
  ['spelled in code', code('src/a.ts:3'), ['/repo /repo/src/a.ts:3:1'], []],
  ['spelled in code that only looks like a file', code('React.memo'), [], []],
])('a click on a link to something %s', async (_name, link, wentTo, told) => {
  const page = await mount(<Message>{link}</Message>);
  await page.click(page.select('a, code')[0]!);
  await settle(5);
  expect([opened, said]).toEqual([wentTo, told]);
});

test('an editor opens files outside the project too', async () => {
  registerRuntimeAPIs({ editor: {} } as RuntimeAPIs);
  const page = await mount(<Message><a href="file:///etc/hosts">hosts</a></Message>);
  await page.click(page.select('a')[0]!);
  await settle(5);
  registerRuntimeAPIs(null);
  expect([opened, said]).toEqual([['/repo /etc/hosts'], []]);
});

const slowLink = <a href="file:///shared/a.md">a</a>;
test.each<[string, pick: (press: (index: number) => Promise<void>) => Promise<unknown>, wentTo: string[], clicked?: React.ReactNode]>([
  ['another link was clicked', (press) => press(1), ['/repo /shared/b.md']],
  ['another link was clicked after code', (press) => press(1), ['/repo /shared/b.md'], code('src/a.md')],
  ['another link was clicked, even to say it is gone', (press) => press(1), ['/repo /shared/b.md'], <a href="file:///shared/gone-a.md">a</a>],
  ['another tab was picked', async () => {
    const ui = useUIStore.getState();
    ui.setActiveContextPanelTab('/repo', ui.contextPanelByDirectory['/repo']!.tabs[0]!.id);
  }, []],
  ['another tab was opened', async () => useUIStore.getState().openContextSurface('/repo', 'terminal'), []],
  ['the server was switched', async () => useFilesViewTabsStore.getState().resetForRuntimeSwitch('elsewhere'), []],
  ['a file was opened elsewhere', async () => useUIStore.getState().openContextFile('/repo', '/repo/tree.ts'), ['/repo /repo/tree.ts']],
])('a link still being checked does not open once %s', async (_name, pick, wentTo, clicked = slowLink) => {
  useUIStore.setState(useUIStore.getInitialState());
  useUIStore.getState().openContextOverview('/repo');
  useUIStore.getState().openContextPanelTab('/repo', { mode: 'git' });
  const { activeRuntimeKey } = useFilesViewTabsStore.getState();
  const unsubscribe = useUIStore.subscribe(({ pendingFileFocusPath }) => { if (pendingFileFocusPath) opened.push(`/repo ${pendingFileFocusPath}`); });
  let answer!: () => void;
  const slow = new Promise<void>((resolve) => { answer = resolve; });
  setGlobal('fetch', async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes('a.md')) await slow;
    return Response.json({ exists: !url.includes('gone') });
  });
  const page = await mount(<Message>{clicked}<a href="file:///shared/b.md">b</a></Message>);
  const press = async (index: number) => { await page.click(page.select('a, code')[index]!); await settle(5); };
  await press(0);
  await pick(press);
  answer();
  await settle(5);
  unsubscribe();
  useFilesViewTabsStore.setState({ activeRuntimeKey });
  expect([opened, said]).toEqual([wentTo, []]);
});

test('code becomes a link once the pointer rests on it, if the file is there', async () => {
  const page = await mount(<Message>{code('src/a.ts')}{code('src/b.ts')}{code('npm test')}</Message>);
  const looks = async (index: number) => {
    const element = page.select('code')[index]!;
    await page.fire(element, 'pointerover');
    await settle(100);
    return element.hasAttribute('data-pichamber-file-link');
  };
  expect([await looks(0), await looks(1), await looks(2)]).toEqual([true, false, false]);
  expect(asked).toEqual(['/repo/src/a.ts', '/repo/src/b.ts']);
});
