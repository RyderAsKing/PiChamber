import { act, mount, setGlobal, settle, wholePage } from '@/test-kit/page';
import { pass } from '@/test-kit/clock';
import { beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import React from 'react';
import { EditorState } from '@codemirror/state';
import * as fsApi from '@/lib/fsApi';
import { getDefaultTheme } from '@/lib/theme/themes';
import { useDirectoryStore } from '@/stores/useDirectoryStore';
import { useFileSearchStore } from '@/stores/useFileSearchStore';
import { useFilesViewTabsStore } from '@/stores/useFilesViewTabsStore';
import { useGitStore } from '@/stores/useGitStore';
import { useUIStore } from '@/stores/useUIStore';
import { FakeFiles } from './files/__tests__/fake-files';

let toasts: string[] = [];
const say = (title: string) => { toasts.push(title); };
const toast = { success: say, error: say, info: say, warning: say };
mock.module('@/components/ui', () => ({ toast }));

/** The editor, the diagram and the code view need a real browser; these hold the text they are given. */
let caret: number | null = null;
mock.module('@/components/ui/CodeMirrorEditor', () => ({
  CodeMirrorEditor: ({ value, onChange, readOnly, onViewReady, onViewDestroy }: {
    value: string; onChange: (value: string) => void; readOnly: boolean; onViewReady: (view: unknown) => void; onViewDestroy: () => void;
  }) => {
    const [view] = React.useState(() => ({
      state: EditorState.create({ doc: value }),
      dispatch(change: { selection: { anchor: number } }) {
        view.state = view.state.update({ selection: change.selection }).state;
        caret = change.selection.anchor;
      },
      focus() {},
    }));
    if (view.state.doc.toString() !== value) view.state = EditorState.create({ doc: value });
    React.useEffect(() => { onViewReady(view); return onViewDestroy; }, [view, onViewReady, onViewDestroy]);
    return <textarea aria-label="Editor" value={value} readOnly={readOnly} onChange={(event) => onChange(event.target.value)} />;
  },
}));
mock.module('@/components/diagram/DiagramEditor', () => ({
  DiagramEditor: ({ xml, onChange, ref }: { xml: string; onChange: (xml: string) => void; ref: React.Ref<unknown> }) => {
    const current = React.useRef(xml);
    React.useImperativeHandle(ref, () => ({ getXml: () => current.current }), []);
    return <textarea aria-label="Diagram" defaultValue={xml} onChange={(event) => { current.current = event.target.value; onChange(event.target.value); }} />;
  },
}));
mock.module('@pierre/diffs/react', () => ({ File: ({ file }: { file: { contents: string } }) => <pre>{file.contents}</pre> }));
mock.module('@/components/chat/MarkdownRenderer', () => ({ SimpleMarkdownRenderer: ({ content }: { content: string }) => <article>{content}</article> }));
mock.module('@/components/chat/markdown/markdown-worker', () => ({ highlightLinesInWorker: async () => [], highlightTokensInWorker: async () => null, highlightCodeInWorker: async () => null }));
const theme = { currentTheme: getDefaultTheme(false), availableThemes: [], lightThemeId: '', darkThemeId: '' };
mock.module('@/contexts/useThemeSystem', () => ({ useThemeSystem: () => theme, useOptionalThemeSystem: () => null }));

const { FilesView } = await import('./FilesView');
const { RuntimeAPIContext } = await import('@/contexts/runtimeAPIContext');

let files: FakeFiles;
let page: Awaited<ReturnType<typeof mount>>;
type Props = React.ComponentProps<typeof FilesView>;

const view = (props: Props = {}) => (
  <RuntimeAPIContext value={{ files, runtime: { platform: 'web', isDesktop: false } } as never}><FilesView {...props} /></RuntimeAPIContext>
);
/** The Files page on `/repo`, with these files open in tabs, the last one in front. */
const open = async (paths: string[] = [], props: Props = {}) => {
  for (const path of paths) useFilesViewTabsStore.getState().setSelectedPath('/repo', `/repo/${path}`);
  page = await mount(view(props));
  await settle(20);
};
const editor = () => page.find('Editor') as unknown as HTMLTextAreaElement;
const edit = (text: string) => page.type('Editor', text);
const save = async () => {
  await act(async () => { window.dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }), { key: 's', ctrlKey: true })); });
  await settle(20);
};
const onDisk = (path: string) => files.content(`/repo/${path}`);

beforeEach(async () => {
  files = new FakeFiles({ '/repo/a.ts': 'one\ntwo\nthree', '/repo/b.ts': 'bee', '/repo/src/lib/deep.ts': 'deep', '/repo/.git/config': '', '/repo/node_modules/x.js': '' });
  setGlobal('fetch', async () => Response.json({ token: 'pass', expiresAt: Date.now() + 600_000 }));
  toasts = [];
  caret = null;
  localStorage.clear();
  useFilesViewTabsStore.setState({ byRoot: {} });
  useFileSearchStore.setState({ cache: {}, cacheKeys: [], inFlight: {} });
  useDirectoryStore.setState({ currentDirectory: '/repo' });
  useUIStore.setState({ autoSaveEnabled: false, pendingFileNavigation: null });
  spyOn(console, 'error').mockImplementation(() => {});
});

/** What the tree lists. With no file open, only the note saying so follows it. */
const rows = () => page.lines().filter((line) => !['Select a file', 'Pick a file from the tree.'].includes(line));

describe('the tree', () => {

  test('shows folders first, opens them on demand, and leaves out what is never yours', async () => {
    await open();
    expect(rows()).toEqual(['src', 'a.ts', 'b.ts']);
    await page.click('src');
    await settle();
    await page.click('lib');
    await settle();
    await page.click('deep.ts');
    await settle(20);
    expect(editor().value).toBe('deep');
    // Clicking the file is what opens it, and its folder leads back here.
    expect(useFilesViewTabsStore.getState().byRoot['/repo']?.selectedPath).toBe('/repo/src/lib/deep.ts');
    await page.click(page.all('src')[0]!);
    expect(rows().slice(0, 3)).toEqual(['src', 'a.ts', 'b.ts']);
  });

  test('marks what git changed, and what is only open', async () => {
    const setStatus = (gitFiles: unknown[]) => useGitStore.setState({
      directories: new Map([['/repo', { status: { files: gitFiles } }]]) as never,
    });
    setStatus([{ path: 'a.ts', index: ' ', working_dir: 'M' }, { path: 'src/lib/deep.ts', index: 'A', working_dir: ' ' }, { path: 'src/x.ts', index: 'M', working_dir: ' ' }]);
    await open(['b.ts']);
    expect(page.has('Modified')).toBe(true);
    expect(page.has('Open in a tab')).toBe(true);
    expect(page.has('1 modified, 1 new file')).toBe(true);
    await settle(() => setStatus([]));
    expect(page.has('Modified')).toBe(false);
  });

  test('a folder that cannot be read says so, and Refresh reads it again', async () => {
    files.failing.listDirectory = 'No permission';
    await open();
    expect(rows()).toContain('No permission');
    files.failing = {};
    await page.click(page.all('Refresh').at(-1)!);
    await settle();
    expect(rows()).toContain('a.ts');
  });

  test('a search shows its hits with their folders, a dead end, and a failure', async () => {
    const search = spyOn(fsApi, 'searchFiles').mockImplementation(async (query) => {
      if (query === 'boom') throw new Error('offline');
      return [...files.names()].filter((path) => path.includes(query))
        .map((path) => ({ name: path.split('/').at(-1)!, path, relativePath: path.slice('/repo/'.length) }));
    });
    await open();
    const look = async (query: string) => { await page.type('Search files...', query); const first = rows(); await settle(220); return [first, rows()]; };
    const [before, hits] = await look('deep');
    expect(before).toContain('Searching...');
    expect(hits).toEqual(['.ts', 'deep', 'src/lib']);
    expect((await look('con'))[1]).toContain('No files match “con”.');
    expect((await look('boom'))[1]).toContain('Search failed. Edit the search to try again.');
    await look('deep');
    await page.click(page.select('[title="src/lib/deep.ts"]')[0]!);
    await settle(20);
    expect(editor().value).toBe('deep');
    await page.click('Clear search');
    await settle(220);
    // The tree is back, open at the file.
    expect(rows()).toContain('lib');
    search.mockRestore();
  });
});

describe('changing files', () => {
  const answer = async (name: string, button = 'Confirm') => {
    if (name) await wholePage.type(wholePage.has('New name') ? 'New name' : 'Name', name);
    await wholePage.click(button);
    await settle(20);
  };
  const menu = async (row: string, item: string) => {
    await page.fire(page.find(row), 'contextmenu');
    await settle(20);
    await wholePage.click(item);
    await settle(20);
  };

  test('a new file and a new folder appear in the tree, and never replace one that is there', async () => {
    await open();
    await page.click('New file');
    await answer('c.ts');
    await page.click('New folder');
    await answer('docs');
    expect(rows()).toEqual(['docs', 'src', 'a.ts', 'b.ts', 'c.ts']);
    await page.click('New file');
    await answer('a.ts');
    expect(toasts).toEqual(['File created', 'Folder created', 'File already exists']);
    expect(onDisk('a.ts')).toBe('one\ntwo\nthree');
  });

  test('renaming and deleting close what was open there', async () => {
    await open(['a.ts', 'src/lib/deep.ts']);
    await menu('b.ts', 'Rename');
    await answer('z.ts');
    expect([onDisk('b.ts'), onDisk('z.ts')]).toEqual([undefined, 'bee']);
    expect(editor().value).toBe('deep');
    await menu('src', 'Delete');
    await answer('', 'Delete');
    expect(page.has('src')).toBe(false);
    expect(useFilesViewTabsStore.getState().byRoot['/repo']?.openPaths).toEqual(['/repo/a.ts']);
    files.failing.delete = 'busy';
    await menu('a.ts', 'Delete');
    await answer('', 'Delete');
    expect(toasts).toEqual(['Renamed successfully', 'Deleted successfully', 'Operation failed']);
    expect(page.has('a.ts')).toBe(true);
  });
});

describe('an open file', () => {
  test('saves with the keyboard, keeping its line endings', async () => {
    files.put('/repo/a.ts', 'one\r\ntwo\r\n');
    await open(['a.ts']);
    expect(editor().value).toBe('one\ntwo\n');
    await edit('one\n2\n');
    await pass(10_000);
    expect(onDisk('a.ts')).toBe('one\r\ntwo\r\n');
    await save();
    expect(onDisk('a.ts')).toBe('one\r\n2\r\n');
    await edit('');
    await save();
    expect(onDisk('a.ts')).toBe('');
  });

  test('saves by itself a moment after typing stops, when that is on', async () => {
    useUIStore.setState({ autoSaveEnabled: true });
    await open(['a.ts']);
    await edit('fir');
    await pass(1_000);
    await edit('first');
    await pass(1_000);
    expect(onDisk('a.ts')).toBe('one\ntwo\nthree');
    await pass(600);
    expect(onDisk('a.ts')).toBe('first');
  });

  test('says when it cannot be saved, once, and keeps what was typed', async () => {
    useUIStore.setState({ autoSaveEnabled: true });
    files.failing.writeFile = 'Read-only file system';
    await open(['a.ts']);
    await edit('mine');
    await pass(10_000);
    expect(toasts).toEqual(['Read-only file system']);
    expect(editor().value).toBe('mine');
    files.failing = {};
    await edit('mine!');
    await pass(2_000);
    expect(onDisk('a.ts')).toBe('mine!');
  });

  test('follows a change made elsewhere, unless there are edits to lose', async () => {
    await open(['a.ts']);
    await settle();
    files.put('/repo/a.ts', 'theirs');
    await pass(2_000);
    await settle(20);
    expect(editor().value).toBe('theirs');
    await edit('mine');
    files.put('/repo/a.ts', 'theirs again');
    await pass(4_000);
    expect(editor().value).toBe('mine');
  });

  describe('that changed elsewhere asks before saving', () => {
    const conflict = async (gone = false) => {
      await open(['a.ts']);
      await edit('mine');
      if (gone) files.remove('/repo/a.ts');
      else files.put('/repo/a.ts', 'theirs');
      await save();
      await settle(20);
      expect(wholePage.has(gone ? 'File deleted on disk' : 'File changed on disk')).toBe(true);
    };

    test('and can show both, then keep mine', async () => {
      await conflict();
      expect(onDisk('a.ts')).toBe('theirs');
      await wholePage.click('Compare');
      expect(wholePage.lines()).toContain('theirs');
      await wholePage.click('Overwrite');
      await settle(20);
      expect(onDisk('a.ts')).toBe('mine');
      expect(wholePage.has('File changed on disk')).toBe(false);
      await edit('mine 2');
      await save();
      expect(onDisk('a.ts')).toBe('mine 2');
    });

    test('and can take theirs', async () => {
      await conflict();
      await wholePage.click('Reload');
      await settle(20);
      expect(editor().value).toBe('theirs');
    });

    test('and for a file that is gone, closes it or writes it again', async () => {
      await conflict(true);
      await wholePage.click('Discard edits');
      expect(page.has('Pick a file from the tree.')).toBe(true);
      await page.unmount();
      files.put('/repo/a.ts', 'back');
      await conflict(true);
      await wholePage.click('Overwrite');
      await settle(20);
      expect(onDisk('a.ts')).toBe('mine');
    });

    test('and is not asked again until something more is typed', async () => {
      useUIStore.setState({ autoSaveEnabled: true });
      await conflict();
      await wholePage.press(wholePage.find('File changed on disk'), 'Escape');
      await settle(20);
      await pass(10_000);
      expect(wholePage.has('File changed on disk')).toBe(false);
      expect(editor().value).toBe('mine');
      await edit('mine!');
      await pass(2_000);
      await settle(20);
      expect(wholePage.has('File changed on disk')).toBe(true);
    });
  });

  test('with edits asks before it is left', async () => {
    await open(['b.ts', 'a.ts']);
    await edit('mine');
    await page.click(page.all('b.ts').at(-1)!);
    expect(wholePage.has('Unsaved changes')).toBe(true);
    await wholePage.click('Save changes');
    await settle(20);
    expect([onDisk('a.ts'), editor().value]).toEqual(['mine', 'bee']);
    await edit('bee 2');
    await page.click('Close b.ts');
    await wholePage.click('Discard');
    await settle(20);
    expect([onDisk('b.ts'), editor().value]).toEqual(['bee', 'mine']);
  });

  test('a save that ends after another file was opened does not touch that file', async () => {
    await open(['b.ts', 'a.ts']);
    await edit('mine');
    const release = files.hold();
    await save();
    await settle(() => useFilesViewTabsStore.getState().setSelectedPath('/repo', '/repo/b.ts'));
    await settle(release);
    await settle(20);
    expect([onDisk('a.ts'), editor().value]).toEqual(['mine', 'bee']);
    await edit('bee 2');
    await save();
    expect([onDisk('a.ts'), onDisk('b.ts')]).toEqual(['mine', 'bee 2']);
  });

  test('opens at the line asked for', async () => {
    await open(['b.ts']);
    await settle(() => useUIStore.getState().setPendingFileNavigation({ path: '/repo/a.ts', line: 2, column: 3 }));
    await settle(80);
    expect(editor().value).toBe('one\ntwo\nthree');
    expect(caret).toBe('one\ntw'.length);
    expect(page.has('Opening file at change...')).toBe(false);
  });

  test('that is gone, or turns out to be a folder, gives way to the next one', async () => {
    await open(['a.ts', 'gone.ts']);
    expect(editor().value).toBe('one\ntwo\nthree');
    await settle(() => useFilesViewTabsStore.getState().setSelectedPath('/repo', '/repo/src'));
    await settle(20);
    expect(page.text()).not.toContain('not a file');
    expect(page.has('lib')).toBe(true);
  });

  test('that cannot be read says why', async () => {
    files.failing.readFile = 'No permission';
    await open(['a.ts']);
    expect(page.has('No permission')).toBe(true);
  });

  test.each([
    ['photo.png', '', 'an image', () => page.select('img[alt="photo.png"]')],
    ['paper.pdf', '', 'a PDF', () => page.select('iframe')],
    ['tool.exe', '', 'no preview', () => page.all('Cannot preview binary file')],
    ['data.txt', 'a\0\0\0b', 'no preview', () => page.all('Cannot preview binary file')],
  ])('%s with %j is shown as %s, and never fetched as text when its name says so', async (name, content, _shown, find) => {
    files.put(`/repo/${name}`, content);
    await open([name]);
    await settle(50);
    expect(find().length > 0).toBe(true);
    expect(page.has('Editor')).toBe(false);
    expect(files.asked.includes(`readFile /repo/${name}`)).toBe(content !== '');
  });

  test('too long to edit is cut, and cannot be saved short', async () => {
    files.put('/repo/log.ts', 'x'.repeat(200_001));
    await open(['log.ts']);
    expect(page.text()).toContain('… truncated …');
    await save();
    expect(onDisk('log.ts')).toHaveLength(200_001);
  });

  const choose = async (item: string) => { await page.click('File actions'); await settle(20); await wholePage.click(item); await settle(60); };

  test('a web page, a note, and data can be looked at as such, and stay that way', async () => {
    files.put('/repo/index.html', '<p>');
    files.put('/repo/note.md', '# Hi');
    files.put('/repo/data.json', '{"count":1}');
    await open(['index.html']);
    await choose('Show page preview');
    expect(page.select('iframe')[0]?.getAttribute('src')).toContain('index.html');
    await choose('Show source');
    expect(editor().value).toBe('<p>');
    await choose('Show page preview');
    await page.click('note.md');
    await settle(20);
    await page.click('Switch to preview mode');
    expect(page.select('article')[0]?.textContent).toBe('# Hi');
    await page.click('data.json');
    await settle(20);
    await choose('Show as tree');
    expect(page.text()).toContain('count');
    expect(page.has('Editor')).toBe(false);
    await page.click(page.all('index.html').at(-1)!);
    await settle(50);
    expect(page.select('iframe')).toHaveLength(1);
  });

  test('can be copied and downloaded from its menu', async () => {
    const copied: string[] = [];
    setGlobal('navigator', { ...navigator, clipboard: { writeText: async (text: string) => { copied.push(text); } } });
    await open(['src/lib/deep.ts']);
    await choose('Copy contents');
    await choose('Copy path');
    await choose('Download');
    expect(copied).toEqual(['deep', 'src/lib/deep.ts']);
    expect(files.asked).toContain('downloadFile /repo/src/lib/deep.ts');
  });

  test('a diagram is edited in its own editor and saved like any file', async () => {
    files.put('/repo/d.drawio', '<a/>');
    await open(['d.drawio']);
    await choose('Show diagram');
    await page.type('Diagram', '<b/>');
    await choose('Save diagram');
    expect(onDisk('d.drawio')).toBe('<b/>');
    await pass(2_000);
    await page.type('Diagram', '<mine/>');
    files.put('/repo/d.drawio', '<theirs/>');
    await choose('Save diagram');
    expect(wholePage.has('File changed on disk')).toBe(true);
    await wholePage.click('Compare');
    expect(wholePage.lines()).toContain('<mine/>');
    await wholePage.click('Overwrite');
    await settle(20);
    expect(onDisk('d.drawio')).toBe('<mine/>');
    await choose('Edit diagram source');
    expect(editor().value).toBe('<mine/>');
  });

  test('a diagram saves itself too, when that is on', async () => {
    useUIStore.setState({ autoSaveEnabled: true });
    files.put('/repo/d.drawio', '<a/>');
    await open(['d.drawio']);
    await choose('Show diagram');
    await page.type('Diagram', '<b/>');
    await pass(2_000);
    await settle(20);
    expect(onDisk('d.drawio')).toBe('<b/>');
  });

  test('of another server is never shown as this one’s', async () => {
    await open(['a.ts']);
    await edit('mine');
    files = new FakeFiles({ '/repo/a.ts': 'on the other server' });
    await settle(() => useFilesViewTabsStore.getState().resetForRuntimeSwitch('https://other.example'));
    await page.render(view());
    await settle(() => useFilesViewTabsStore.getState().setSelectedPath('/repo', '/repo/a.ts'));
    await settle(30);
    expect(editor().value).toBe('on the other server');
  });
});

describe('beside a chat', () => {
  test('only the file is shown, and no folder is read for it', async () => {
    await open(['src/lib/deep.ts'], { mode: 'editor-only' });
    expect(files.asked.some((request) => request.startsWith('listDirectory'))).toBe(false);
    await page.click('Show src/lib in the tree');
    expect(useUIStore.getState().fileTreeReveal).toMatchObject({ path: '/repo/src/lib' });
  });

  test('on a phone, folders are walked one at a time', async () => {
    await open([], { chrome: 'mobile', mode: 'editor-only' });
    expect(page.lines()).toEqual(['Project files', 'node_modules', 'src', 'a.ts', '13 B', 'b.ts', '3 B']);
    await page.click('src');
    await settle();
    await page.click('lib');
    await settle();
    expect(page.lines()).toEqual(['lib', 'Up one level', 'deep.ts', '4 B']);
    await page.click('Up one level');
    expect(page.lines()).toEqual(['src', 'Up one level', 'lib']);
    await page.click('Back to repo');
    await page.click('a.ts');
    await settle(20);
    expect(editor().value).toBe('one\ntwo\nthree');
    await page.click('Back');
    expect(page.has('Project files')).toBe(true);
  });
});
