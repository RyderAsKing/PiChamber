import { act, mount, settle } from '@/test-kit/page';
import { beforeEach, expect, mock, test } from 'bun:test';
import React from 'react';

mock.module('@/components/icons/FileTypeIcon', () => ({ FileTypeIcon: () => null }));

/** The files of the project, or null when the search fails. */
let disk: string[] | null;
const searched: string[] = [];
const { piClient } = await import('@/lib/pi/client');
const fsApi = await import('@/lib/fsApi');
mock.module('@/lib/fsApi', () => ({
  ...fsApi,
  searchFiles: async (query: string, { directory, type }: { directory: string; type: string }) => {
    if (type === 'file') searched.push(query);
    if (!disk) throw new Error('offline');
    const paths = type === 'file' ? disk : [...new Set(disk.map((path) => path.slice(0, path.lastIndexOf('/'))).filter(Boolean))];
    return paths.filter((path) => path.includes(query)).map((relativePath) => ({ name: relativePath.split('/').pop(), path: `${directory}/${relativePath}`, relativePath }));
  },
}));

const { ComposerAutocompletePopups } = await import('./ComposerAutocompletePopups');
const { useDirectoryStore } = await import('@/stores/useDirectoryStore');
const { invalidateCommandCatalog } = await import('@/stores/useCommandCatalogStore');
const { useFileSearchStore } = await import('@/stores/useFileSearchStore');
const { useFilesViewTabsStore } = await import('@/stores/useFilesViewTabsStore');
const { useSnippetsStore, invalidateSnippetsLoadCache } = await import('@/stores/useSnippetsStore');
const { useUIStore } = await import('@/stores/useUIStore');
const { useSessionUIStore } = await import('@/sync/session-ui-store');

let picked: string[];
let page: Awaited<ReturnType<typeof mount>>;
let listbox: { listboxId: string; activeOptionId?: string } | null;
const keys = React.createRef<{ handleKeyDown: (key: string) => boolean }>();
const close = () => { picked.push('closed'); };
const pickCommand = ({ invocationName }: { invocationName: string }) => { picked.push(invocationName); };
const pickSnippet = (trigger: string) => { picked.push(trigger); };
const pickFile = ({ relativePath }: { relativePath: string }) => { picked.push(relativePath); };
const report = (next: typeof listbox) => { listbox = next; };
const popup = (open: 'command' | 'snippet' | 'mention' | null, query: string) => (
  <ComposerAutocompletePopups ref={keys} open={open} query={query} onClose={close} onCommandSelect={pickCommand} onSnippetSelect={pickSnippet} onFileSelect={pickFile} onListboxChange={report} />
);
const show = async (open: 'command' | 'snippet' | 'mention', query = '') => {
  page = await mount(popup(open, query));
  await settle(200);
};
const retype = async (open: 'command' | 'snippet' | 'mention', query: string) => { await page.render(popup(open, query)); await settle(200); };
/** The rows, with the selected one marked. */
const rows = () => page.select('[role=option]').map((row) => `${row.getAttribute('aria-selected') === 'true' ? '>' : ''}${row.textContent}`);
const press = async (...pressed: string[]) => {
  const used: boolean[] = [];
  for (const key of pressed) await act(async () => { used.push(keys.current!.handleKeyDown(key)); });
  return used;
};

beforeEach(() => {
  picked = [];
  listbox = null;
  disk = ['src/billing.ts', 'src/lib/dates.ts', 'README.md'];
  searched.length = 0;
  piClient.listCommands = (async () => ({ commands: [
    { name: 'review', source: 'prompt', description: 'Read the diff' },
    { name: 'review', source: 'extension', description: 'Review with a crew' },
    { name: 'skill:review', source: 'skill' },
    { name: 'undo', source: 'extension', description: 'Not this one' },
    { name: 'deploy', source: 'prompt' },
  ] })) as never;
  piClient.listSnippets = (async () => ({ file: '', snippets: [
    { id: 'a', name: 'header', content: 'A  header', aliases: ['hd'], scope: 'global' },
    { id: 'b', name: 'zone', content: 'x', description: 'Time zone', aliases: [], scope: 'project' },
    { id: 'c', name: 'new-snippet', content: 'y', aliases: [], scope: 'global' },
  ] })) as never;
  invalidateCommandCatalog();
  invalidateSnippetsLoadCache();
  useFileSearchStore.getState().invalidateDirectory();
  useDirectoryStore.setState({ currentDirectory: '/repo' });
  useSessionUIStore.setState({ currentSessionId: 's1', newSessionDraft: null } as never);
  useUIStore.setState({ isMobile: false, isSettingsDialogOpen: false });
  useFilesViewTabsStore.setState({ byRoot: {} });
});

test('commands: one row per name, picked by key or click', async () => {
  await show('command');
  // An extension's command runs before a prompt of the same name, and PiChamber's own before both.
  expect(rows()).toEqual([
    '>/compactSystemCompress session history using AI to reduce context size', '/deployPrompt', '/redoSystemRedo previously undone messages',
    '/reviewExtensionReview with a crew', '/skill:reviewSkill', '/timelineSystemOpen the conversation timeline', '/undoSystemUndo the last message',
  ]);
  expect(await press('ArrowUp', 'Enter', 'ArrowDown', 'ArrowDown', 'Tab')).toEqual([true, true, true, true, true]);
  await page.click(page.select('[role=option]')[3]!);
  expect(picked).toEqual(['undo', 'deploy', 'review']);

  await retype('command', 're');
  expect(rows().map((row) => row.split(/(?=[A-Z])/)[0])).toEqual(['>/redo', '/review', '/compact', '/skill:review']);
  await page.click('Skills');
  expect(rows()).toEqual(['>/skill:reviewSkill']);
  await page.unmount();
});

test('commands of PiChamber need an open session', async () => {
  useSessionUIStore.setState({ currentSessionId: null });
  await show('command');
  expect(rows()).toEqual(['>/deployPrompt', '/reviewExtensionReview with a crew', '/skill:reviewSkill', '/undoExtensionNot this one']);
  await page.unmount();
});

test('the editor announces the selected row, and Enter without one belongs to the message', async () => {
  await show('command');
  const list = page.find('Commands');
  await press('ArrowDown');
  expect([listbox!.listboxId, listbox!.activeOptionId]).toEqual([list.id, page.select('[role=option]')[1]!.id]);

  await retype('command', 'usr/bin');
  expect([rows(), page.select('[role=status]')[0]!.textContent, listbox!.activeOptionId]).toEqual([[], 'No commands found', undefined]);
  expect(await press('Tab', 'Enter', 'Escape')).toEqual([true, false, true]);
  expect(picked).toEqual(['closed', 'closed']);
  await page.unmount();
  expect(listbox).toBeNull();
});

test('snippets: the project\'s first, by name or alias, and a new one on request', async () => {
  await show('snippet');
  expect(rows()).toEqual(['Create a new snippetSave reusable text for the # picker', '>#zoneProjectTime zone', '#headerGlobalA  header', '#new-snippetGlobaly']);
  await retype('snippet', 'hd');
  await press('Enter');
  await retype('snippet', 'head');
  await press('Enter');
  expect(picked).toEqual(['hd', 'header']);

  // "fix #123" is a message, not a snippet to write.
  await retype('snippet', '123');
  expect(rows()).toEqual(['Create a new snippetSave reusable text for the # picker']);
  expect(await press('Enter')).toEqual([false]);
  expect(useUIStore.getState().isSettingsDialogOpen).toBe(false);
  await press('ArrowDown', 'Enter');
  expect([useUIStore.getState().isSettingsDialogOpen, useUIStore.getState().settingsPage, useSnippetsStore.getState().snippetDraft?.name]).toEqual([true, 'snippets', 'new-snippet-1']);
  await page.unmount();
});

test('files: folders, then the open ones, then the rest', async () => {
  useFilesViewTabsStore.setState({ byRoot: {
    '/repo': { openPaths: ['/repo/README.md', '/repo/src/billing.ts'], selectedPath: '/repo/README.md', expandedPaths: [] },
    '/other': { openPaths: ['/other/x.ts'], selectedPath: '/other/x.ts', expandedPaths: [] },
  } } as never);
  await show('mention');
  expect([rows(), searched]).toEqual([['>README.md', 'billing.tssrc'], []]);
  await retype('mention', './Src');
  expect(rows()).toEqual(['>src', 'libsrc', 'billing.tssrc', 'dates.tssrc/lib']);
  await press('ArrowUp', 'Enter');
  expect([picked, searched]).toEqual([['src/lib/dates.ts'], ['src']]);
  await page.unmount();
});

test('files: rows stay while the next ones are looked for, and a failed search says so', async () => {
  await show('mention');
  expect(page.select('[role=status]')[0]!.textContent).toBe('Type to search files');
  await retype('mention', 'src');
  await page.render(popup('mention', 'zzz'));
  expect(rows()).toHaveLength(4);
  await settle(200);
  expect(page.select('[role=status]')[0]!.textContent).toBe('No matches found');
  disk = null;
  await page.render(popup('mention', 'dates'));
  expect(await press('Enter')).toEqual([true]);
  await settle(200);
  expect([page.select('[role=status]')[0]!.textContent, await press('Enter')]).toEqual(['Files could not be searched', [false]]);
  await page.unmount();
});

test('a click elsewhere closes it, and a phone gets single lines', async () => {
  useUIStore.setState({ isMobile: true });
  await show('command', 'review');
  expect(rows()).toEqual(['>/reviewExtension', '/skill:reviewSkill']);
  await act(async () => { document.body.dispatchEvent(new Event('pointerdown', { bubbles: true })); });
  expect(picked).toEqual(['closed']);
  await page.unmount();
});
