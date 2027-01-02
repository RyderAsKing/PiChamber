import { mount, settle, wholePage } from '@/test-kit/page';
import { beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import React from 'react';
import * as fsApi from '@/lib/fsApi';
import { FakeFiles } from '@/components/views/files/__tests__/fake-files';
import { useDirectoryStore } from '@/stores/useDirectoryStore';
import { useFilesViewTabsStore } from '@/stores/useFilesViewTabsStore';
import { useGitStore } from '@/stores/useGitStore';
import { useUIStore } from '@/stores/useUIStore';

let toasts: string[] = [];
const say = (title: string) => { toasts.push(title); };
mock.module('@/components/ui', () => ({ toast: { success: say, error: say, info: say } }));

const { SidebarFilesTree } = await import('./SidebarFilesTree');
const { EditorTreeColumn } = await import('./context-panel/EditorTreeColumn');
const { FileDocument } = await import('@/components/views/files/fileDocument');
const { RuntimeAPIContext } = await import('@/contexts/runtimeAPIContext');

let files: FakeFiles;
let page: Awaited<ReturnType<typeof mount>>;
const open = async () => {
  page = await mount(<RuntimeAPIContext value={{ files } as never}><SidebarFilesTree /></RuntimeAPIContext>);
  await settle(20);
};
const rows = () => page.lines();
const click = async (row: string) => { await page.click(row); await settle(20); };
const showGit = (changed: unknown[]) => settle(() => useGitStore.setState({ directories: new Map([['/repo', { status: { files: changed } }]]) as never }));
const openTabs = () => useUIStore.getState().contextPanelByDirectory['/repo']?.tabs.map((tab) => tab.targetPath);

beforeEach(() => {
  files = new FakeFiles({ '/repo/a.ts': 'one', '/repo/b.ts': 'bee', '/repo/src/lib/deep.ts': 'deep', '/repo/.git/config': '', '/repo/node_modules/x.js': '' });
  toasts = [];
  localStorage.clear();
  useFilesViewTabsStore.setState({ byRoot: {} });
  useDirectoryStore.setState({ currentDirectory: '/repo' });
  useGitStore.setState({ directories: new Map() });
  useUIStore.setState({ contextPanelByDirectory: {}, fileTreeReveal: null });
});

describe('the tree', () => {
  test('uses Escape to fold away from over the file, and leaves the next one to the panel', async () => {
    const left: boolean[] = [];
    const Column = () => {
      const [shown, setShown] = React.useState(true);
      return (
        <div onKeyDown={(event) => left.push(!event.defaultPrevented)}>
          <EditorTreeColumn tree={{ shown, fillsPanel: false, overlay: true, toggle: () => {}, dismiss: () => setShown(false) }} />
        </div>
      );
    };
    page = await mount(<RuntimeAPIContext value={{ files } as never}><Column /></RuntimeAPIContext>);
    await settle(20);
    await page.press('Search files', 'Escape');
    await page.press('Search files', 'Escape');
    expect(left).toEqual([false, true]);
  });

  test('shows folders first, opens them on demand, and leaves out what is never yours', async () => {
    await open();
    expect(rows()).toEqual(['src', 'a.ts', 'b.ts']);
    await click('src');
    await click('lib');
    await click('deep.ts');
    expect(openTabs()).toEqual(['/repo/src/lib/deep.ts']);
    await click('src');
    expect(rows()).toEqual(['src', 'a.ts', 'b.ts']);
  });

  test('marks what git changed and what is only open, and lists files as they come and go', async () => {
    await open();
    await click('b.ts');
    await click('a.ts');
    files.put('/repo/new.ts', '');
    files.remove('/repo/src');
    await showGit([{ path: 'a.ts', index: ' ', working_dir: 'M' }, { path: 'new.ts', index: '?', working_dir: '?' }]);
    await settle(20);
    expect(rows()).toEqual(['a.ts', 'M', 'b.ts', 'new.ts', 'A']);
    expect(page.all('Open in a tab')).toHaveLength(1);
    files.put('/repo/src/x.ts', '');
    await showGit([{ path: 'src/x.ts', index: 'M', working_dir: ' ' }, { path: 'src/y/z.ts', index: 'A', working_dir: ' ' }]);
    await settle(20);
    expect(page.has('1 modified, 1 new file')).toBe(true);
    expect(page.has('Modified')).toBe(false);
  });

  test('is there at once when opened again, then catches up', async () => {
    await open();
    await page.unmount();
    files.put('/repo/c.ts', '');
    const release = files.hold();
    await open();
    expect(rows()).toEqual(['src', 'a.ts', 'b.ts']);
    await settle(release);
    await settle(20);
    expect(rows()).toEqual(['src', 'a.ts', 'b.ts', 'c.ts']);
  });

  test('a folder that cannot be read says so, and Refresh reads it again', async () => {
    files.put('/repo/locked/key.ts', '');
    await open();
    files.failing.listDirectory = 'No permission';
    await click('locked');
    expect(rows()).toEqual(['locked', 'No permission', 'Refresh', 'src', 'a.ts', 'b.ts']);
    files.failing = {};
    await page.click(page.all('Refresh').at(-1)!);
    await settle(20);
    expect(rows()).toEqual(['locked', 'key.ts', 'src', 'a.ts', 'b.ts']);
  });

  test('opens to the folder asked for from the path bar', async () => {
    await open();
    await settle(() => useUIStore.getState().revealInFileTree('/repo/src/lib'));
    await settle(20);
    expect(rows()).toEqual(['src', 'lib', 'deep.ts', 'a.ts', 'b.ts']);
    expect(useUIStore.getState().fileTreeReveal).toBeNull();
  });

  test('a search shows its hits with their folders, a dead end, and a failure', async () => {
    const search = spyOn(fsApi, 'searchFiles').mockImplementation(async (query) => {
      if (query === 'boom') throw new Error('offline');
      return [...files.names()].filter((path) => path.includes(query))
        .map((path) => ({ name: path.split('/').at(-1)!, path, relativePath: path.slice('/repo/'.length) }));
    });
    await open();
    const look = async (query: string) => { await page.type('Search files', query); const first = rows(); await settle(220); return [first, rows()]; };
    const [before, hits] = await look('deep');
    expect(before).toContain('Searching...');
    expect(hits).toEqual(['.ts', 'deep', 'src/lib']);
    expect((await look('con'))[1]).toEqual(['No files match “con”.']);
    expect((await look('boom'))[1]).toEqual(['Search failed. Edit the search to try again.']);
    await look('deep');
    await page.click(page.select('[title="src/lib/deep.ts"]')[0]!);
    await settle(20);
    expect(openTabs()).toEqual(['/repo/src/lib/deep.ts']);
    await page.click('Clear search');
    await settle(20);
    // The tree is back, open at the file.
    expect(rows()).toEqual(['src', 'lib', 'deep.ts', 'a.ts', 'b.ts']);
    search.mockRestore();
  });
});

describe('changing files', () => {
  const answer = async (name: string, button = 'Confirm') => {
    if (name) await wholePage.type(wholePage.has('New name') ? 'New name' : 'Name', name);
    await wholePage.click(button);
    await settle(20);
  };
  const choose = async (row: string, item: string) => {
    if (row) await page.fire(page.find(row), 'contextmenu');
    else await page.click('File actions');
    await settle(20);
    await wholePage.click(item);
    await settle(20);
  };

  test('a new file and a new folder appear in the tree, and never replace one that is there', async () => {
    await open();
    await choose('', 'New file');
    await answer('c.ts');
    await choose('', 'New folder');
    await answer('docs');
    expect(rows()).toEqual(['docs', 'src', 'a.ts', 'b.ts', 'c.ts']);
    await choose('', 'New file');
    await answer('a.ts');
    expect(toasts).toEqual(['File created', 'Folder created', 'File already exists']);
    expect(files.content('/repo/a.ts')).toBe('one');
  });

  test('renaming and deleting close what was open there', async () => {
    await open();
    await click('a.ts');
    await click('b.ts');
    await click('src');
    await click('lib');
    await click('deep.ts');
    await choose('b.ts', 'Rename');
    await answer('z.ts');
    expect([files.content('/repo/b.ts'), files.content('/repo/z.ts')]).toEqual([undefined, 'bee']);
    expect(openTabs()).toEqual(['/repo/a.ts', '/repo/src/lib/deep.ts']);
    await choose('src', 'Delete');
    await answer('', 'Delete');
    expect(rows()).toEqual(['a.ts', 'z.ts']);
    expect(openTabs()).toEqual(['/repo/a.ts']);
    files.failing.delete = 'The disk is busy';
    await choose('a.ts', 'Delete');
    await answer('', 'Delete');
    expect(toasts).toEqual(['Renamed successfully', 'Deleted successfully', 'The disk is busy']);
    expect(files.content('/repo/a.ts')).toBe('one');
  });

  test('a file with edits is not renamed under them', async () => {
    const document = FileDocument.of(files, '/repo', '/repo/src/lib/deep.ts');
    document.open();
    await settle(20);
    document.edit('mine');
    await open();
    await choose('src', 'Rename');
    await answer('lib2');
    expect(toasts).toEqual(['Save your edits to deep.ts before renaming it']);
    await document.save();
    await answer('lib2');
    expect(files.content('/repo/lib2/lib/deep.ts')).toBe('mine');
  });
});
