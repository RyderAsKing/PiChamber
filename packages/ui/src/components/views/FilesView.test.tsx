import { act, mount, setGlobal, settle, wholePage } from '@/test-kit/page';
import { pass } from '@/test-kit/clock';
import { beforeEach, describe, expect, mock, setSystemTime, spyOn, test } from 'bun:test';
import React from 'react';
import { EditorState } from '@codemirror/state';
import { acquireRuntimeUrlAuthToken, setRuntimeBearerToken } from '@/lib/runtime-auth';
import { getRuntimeKey, switchRuntimeEndpoint } from '@/lib/runtime-switch';
import { getDefaultTheme } from '@/lib/theme/themes';
import { useDirectoryStore } from '@/stores/useDirectoryStore';
import { useFilesViewTabsStore } from '@/stores/useFilesViewTabsStore';
import { useUIStore } from '@/stores/useUIStore';
import { FakeFiles } from './files/__tests__/fake-files';

let toasts: string[] = [];
const say = (title: string) => { toasts.push(title); };
const toast = { success: say, error: say, info: say, warning: say };
mock.module('@/components/ui', () => ({ toast }));

/** The editor, the diagram and the code view need a real browser; these hold the text they are given. */
let caret: number | null = null;
mock.module('@/components/ui/CodeMirrorEditor', () => ({
  CodeMirrorEditor: ({ value, onChange, onViewReady, onViewDestroy }: {
    value: string; onChange: (value: string) => void; onViewReady: (view: unknown) => void; onViewDestroy: () => void;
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
    return <textarea aria-label="Editor" value={value} onChange={(event) => onChange(event.target.value)} />;
  },
}));
mock.module('@/components/diagram/DiagramEditor', () => ({
  DiagramEditor: ({ xml, onChange }: { xml: string; onChange: (xml: string) => void }) => (
    <textarea aria-label="Diagram" value={xml} onChange={(event) => onChange(event.target.value)} />
  ),
}));
mock.module('@pierre/diffs/react', () => ({ File: ({ file }: { file: { contents: string } }) => <pre>{file.contents}</pre> }));
mock.module('@/components/chat/MarkdownRenderer', () => ({ MarkdownRenderer: ({ content }: { content: string }) => <article>{content}</article> }));
mock.module('@/components/chat/markdown/markdown-worker', () => ({ highlightTokensInWorker: async () => null, highlightCodeInWorker: async () => null }));
const theme = { currentTheme: getDefaultTheme(false), availableThemes: [], lightThemeId: '', darkThemeId: '' };
mock.module('@/contexts/useThemeSystem', () => ({ useThemeSystem: () => theme, useOptionalThemeSystem: () => null }));

const { FilesView } = await import('./FilesView');
const { discardEdits } = await import('./files/fileDocument');
const { RuntimeAPIContext } = await import('@/contexts/runtimeAPIContext');

let files: FakeFiles;
let page: Awaited<ReturnType<typeof mount>>;
type Props = React.ComponentProps<typeof FilesView>;

const view = (props: Props = {}) => (
  <RuntimeAPIContext value={{ files, runtime: { platform: 'web', isDesktop: false } } as never}><FilesView {...props} /></RuntimeAPIContext>
);
const select = (path: string) => settle(() => useFilesViewTabsStore.getState().setSelectedPath('/repo', path.startsWith('/') ? path : `/repo/${path}`, { allowOutsideRoot: path.startsWith('/') }));
/** The editor for `/repo`, with these files open in tabs, the last one in front. */
const open = async (paths: string[] = [], props: Props = {}) => {
  const target = (path: string) => path.startsWith('/') ? path : `/repo/${path}`;
  for (const path of paths) useUIStore.getState().openContextFile('/repo', target(path));
  for (const path of paths) useFilesViewTabsStore.getState().setSelectedPath('/repo', target(path), { allowOutsideRoot: path.startsWith('/') });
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
  discardEdits('/repo', '/repo');
  toasts = [];
  caret = null;
  localStorage.clear();
  useFilesViewTabsStore.setState({ byRoot: {} });
  useDirectoryStore.setState({ currentDirectory: '/repo' });
  useUIStore.setState({ autoSaveEnabled: false, pendingFileNavigation: null, contextPanelByDirectory: {} });
  spyOn(console, 'error').mockImplementation(() => {});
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

  test('with edits can be left and is as it was on return', async () => {
    await open(['b.ts', 'a.ts']);
    await edit('mine');
    expect(page.has('Unsaved')).toBe(true);
    await select('b.ts');
    await settle(20);
    expect([editor().value, page.has('Unsaved')]).toEqual(['bee', false]);
    await select('a.ts');
    await settle(20);
    expect([editor().value, onDisk('a.ts')]).toEqual(['mine', 'one\ntwo\nthree']);
    // Closing its tab keeps the edits too, and says so.
    await settle(() => useUIStore.getState().closeFiles('/repo', '/repo/a.ts'));
    expect([editor().value, toasts]).toEqual(['bee', ['Your edits to a.ts are not saved. Open it again to go on with them.']]);
    await page.unmount();
    await open(['a.ts']);
    expect(editor().value).toBe('mine');
    await save();
    expect(onDisk('a.ts')).toBe('mine');
  });

  test('is saved on leaving it, when that is on', async () => {
    useUIStore.setState({ autoSaveEnabled: true });
    await open(['b.ts', 'a.ts']);
    await edit('mine');
    await select('b.ts');
    await settle(20);
    expect([onDisk('a.ts'), editor().value]).toEqual(['mine', 'bee']);
  });

  test('does not take shortcuts while hidden', async () => {
    await open(['a.ts']);
    await edit('mine');
    await page.render(view({ isVisible: false }));
    await save();
    expect(onDisk('a.ts')).toBe('one\ntwo\nthree');
  });

  test('a save that ends after another file was opened does not touch that file', async () => {
    await open(['b.ts', 'a.ts']);
    await edit('mine');
    const release = files.hold();
    await save();
    await select('b.ts');
    await settle(release);
    await settle(20);
    expect([onDisk('a.ts'), editor().value]).toEqual(['mine', 'bee']);
    await edit('bee 2');
    await save();
    expect([onDisk('a.ts'), onDisk('b.ts')]).toEqual(['mine', 'bee 2']);
  });

  test.each(['edit', 'preview'])('opens at the line asked for when last shown in %s', async (mode) => {
    files.put('/repo/n.md', 'one\ntwo\nthree');
    localStorage.setItem('pichamber:files:md-viewer-mode', mode);
    await open(['b.ts']);
    await settle(() => useUIStore.getState().setPendingFileNavigation({ path: '/repo/n.md', line: 2, column: 3 }));
    await settle(80);
    expect(editor().value).toBe('one\ntwo\nthree');
    expect(caret).toBe('one\ntw'.length);
  });

  test('that is gone, or turns out to be a folder, closes with its tab', async () => {
    await open(['a.ts', 'gone.ts']);
    await settle(20);
    expect([editor().value, toasts]).toEqual(['one\ntwo\nthree', ['gone.ts is no longer there']]);
    const shownTabs = () => useUIStore.getState().contextPanelByDirectory['/repo']?.tabs.map((tab) => tab.targetPath);
    expect(shownTabs()).toEqual(['/repo/a.ts']);
    await select('src');
    await settle(20);
    expect(editor().value).toBe('one\ntwo\nthree');
    // The last one leaves the panel open on the tree.
    files.remove('/repo/a.ts');
    await page.unmount();
    page = await mount(view());
    await settle(20);
    expect(page.has('Pick a file from the tree.')).toBe(true);
    expect([shownTabs(), useUIStore.getState().contextPanelByDirectory['/repo']?.isOpen]).toEqual([[null], true]);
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

  test('in an extra folder is edited only where the project may write, and never shown as a page', async () => {
    files.put('/repo/docs/a.txt', 'read me');
    files.put('/repo/shared/a.txt', 'one');
    files.put('/repo/shared/page.html', '<p>hi</p>');
    files.extraFolders = { '/repo/docs': 'read', '/repo/shared': 'readWrite' };
    await open(['shared/page.html', 'shared/a.txt', 'docs/a.txt']);
    expect([page.has('Read only'), page.all('Editor').length, page.has('read me')]).toEqual([true, 0, true]);
    await select('shared/a.txt');
    await settle(20);
    expect(page.has('Read only')).toBe(false);
    await edit('two');
    await save();
    expect(onDisk('shared/a.txt')).toBe('two');
    // The setting can change while the file, which it does not touch, is open.
    for (const access of ['read', 'readWrite'] as const) {
      files.extraFolders['/repo/shared'] = access;
      await pass(2_500);
      expect([page.has('Read only'), page.all('Editor').length]).toEqual(access === 'read' ? [true, 0] : [false, 1]);
    }
    await select('shared/page.html');
    await settle(20);
    await choose('Show page preview');
    expect(page.has('This page is outside the project, so only its source can be shown.')).toBe(true);
  });

  test('a writable extra folder outside the project keeps editing access', async () => {
    files.put('/shared/a.txt', 'one');
    files.extraFolders = { '/shared': 'readWrite' };
    await open(['/shared/a.txt']);
    expect(page.has('Read only')).toBe(false);
    await edit('two');
    await save();
    expect(files.content('/shared/a.txt')).toBe('two');
  });

  test('a web page, a note, and data can be looked at as such, and stay that way', async () => {
    files.put('/repo/index.html', '<p>');
    files.put('/repo/note.md', '# Hi');
    files.put('/repo/data.json', '{"count":1}');
    await open(['note.md', 'data.json', 'index.html']);
    await choose('Show page preview');
    const address = page.select('iframe')[0]?.getAttribute('src');
    expect(address).toContain(`/api/fs/serve/${Buffer.from('/repo').toString('base64url')}/index.html`);
    // The page's scripts could read it there.
    expect(address).not.toContain('oc_url_token');
    expect(address).not.toContain('pass');
    await choose('Show source');
    expect(editor().value).toBe('<p>');
    await choose('Show page preview');
    await select('note.md');
    await settle(20);
    await page.click('Switch to preview mode');
    expect(page.select('article')[0]?.textContent).toBe('# Hi');
    await select('data.json');
    await settle(20);
    await choose('Show as tree');
    expect(page.text()).toContain('count');
    expect(page.has('Editor')).toBe(false);
    await select('index.html');
    await settle(50);
    expect(page.select('iframe')).toHaveLength(1);
  });

  test.each([['index.html', 'iframe'], ['photo.png', 'img'], ['paper.pdf', 'iframe']])('%s is loaded again when it changes, and only then', async (name, element) => {
    files.put(`/repo/${name}`, '1');
    localStorage.setItem('pichamber:files:html-viewer-mode', 'preview');
    await open([name]);
    await settle(50);
    const address = () => page.select(element)[0]?.getAttribute('src');
    const before = address();
    await pass(4_000);
    expect(address()).toBe(before);
    files.put(`/repo/${name}`, '2');
    await pass(4_000);
    await settle(20);
    const after = address();
    expect(after).toBeTruthy();
    expect(after).not.toBe(before);
    await pass(4_000);
    expect(address()).toBe(after);
  });

  test('a page has a pass for its project in its address where a cookie cannot sign it in', async () => {
    setRuntimeBearerToken('device-token');
    let answer = () => Response.json({ pass: 'page-pass' });
    const asked: string[] = [];
    setGlobal('fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
      if (!String(url).includes('/auth/page-pass')) return Response.json({ token: 'pass', expiresAt: Date.now() + 600_000 });
      asked.push(`${init?.body} ${new Headers(init?.headers).get('authorization')}`);
      return answer();
    });
    files.put('/repo/site/index.html', '<p>');
    localStorage.setItem('pichamber:files:html-viewer-mode', 'preview');
    await open(['site/index.html']);
    await settle(50);
    const address = () => page.select('iframe')[0]?.getAttribute('src');
    const project = Buffer.from('/repo').toString('base64url');
    expect(address()).toContain(`/api/fs/serve/${project}.page-pass/site/index.html`);
    expect(asked).toEqual(['{"directory":"/repo"} Bearer device-token']);

    // A server without passes, then one that refuses.
    answer = () => new Response('', { status: 404 });
    files.put('/repo/site/index.html', '<b>');
    await pass(4_000);
    await settle(20);
    expect(address()).toContain(`/api/fs/serve/${project}/site/index.html`);
    answer = () => new Response('', { status: 401 });
    files.put('/repo/site/index.html', '<i>');
    await pass(4_000);
    await settle(20);
    expect([address(), page.text().includes('The server refused to show this page (401)')]).toEqual([undefined, true]);
    setRuntimeBearerToken(null);
  });

  test('a PDF is not loaded again when the pass in its address is replaced', async () => {
    let passes = 0;
    setGlobal('fetch', async () => Response.json({ token: `pass-${passes += 1}`, expiresInMs: 60_000 }));
    // The pass of an earlier test is too old by now.
    setSystemTime(Date.now() + 3_600_000);
    files.put('/repo/paper.pdf', '1');
    await open(['paper.pdf']);
    await settle(50);
    const address = () => page.select('iframe')[0]?.getAttribute('src');
    expect(address()).toContain('oc_url_token=pass-1');
    // Something else, the Browser panel say, keeps a fresh pass at hand.
    const release = acquireRuntimeUrlAuthToken();
    await pass(200_000);
    await settle(20);
    release();
    expect(passes).toBeGreaterThan(1);
    expect(address()).toContain('oc_url_token=pass-1');
  });

  test('can be saved while its preview shows', async () => {
    files.put('/repo/todo.md', 'one');
    await open(['todo.md']);
    await edit('two');
    await page.click('Switch to preview mode');
    await choose('Save now');
    expect(onDisk('todo.md')).toBe('two');
    await page.click('Switch to edit mode');
    await edit('three');
    await page.click('Switch to preview mode');
    await save();
    expect(onDisk('todo.md')).toBe('three');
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
    await choose('Save now');
    expect(onDisk('d.drawio')).toBe('<b/>');
    await pass(2_000);
    await page.type('Diagram', '<mine/>');
    files.put('/repo/d.drawio', '<theirs/>');
    await choose('Save now');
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
    const here = files;
    files = new FakeFiles({ '/repo/a.ts': 'on the other server' });
    await settle(() => {
      switchRuntimeEndpoint({ apiBaseUrl: 'https://other.example' });
      useFilesViewTabsStore.getState().resetForRuntimeSwitch(getRuntimeKey());
    });
    await page.render(view());
    await select('a.ts');
    await settle(30);
    expect(editor().value).toBe('on the other server');
    expect(here.content('/repo/a.ts')).toBe('one\ntwo\nthree');
  });
});

describe('beside a chat', () => {
  test('only the file is shown, and no folder is read for it', async () => {
    await open(['src/lib/deep.ts']);
    expect(files.asked.some((request) => request.startsWith('listDirectory'))).toBe(false);
    await page.click('Show src/lib in the tree');
    expect(useUIStore.getState().fileTreeReveal).toMatchObject({ path: '/repo/src/lib' });
  });

  test('on a phone, folders are walked one at a time', async () => {
    await open([], { chrome: 'mobile' });
    expect(page.lines()).toEqual(['Project files', 'node_modules', 'src', 'a.ts', '13 B', 'b.ts', '3 B']);
    await page.click('src');
    await settle();
    await page.click('lib');
    await settle();
    expect(page.lines()).toEqual(['lib', 'Up one level', 'deep.ts', '4 B']);
    await page.click(page.all('Up one level').at(-1)!);
    expect(page.lines()).toEqual(['src', 'Up one level', 'lib']);
    await page.click('Back to Project files');
    await page.click('a.ts');
    await settle(20);
    expect(editor().value).toBe('one\ntwo\nthree');
    await page.click('Back');
    expect(page.has('Project files')).toBe(true);
    // From a tool row in the chat, and again after going back.
    for (let times = 0; times < 2; times += 1) {
      await settle(() => useUIStore.getState().openContextFile('/repo', '/repo/b.ts'));
      await settle(20);
      expect(editor().value).toBe(onDisk('b.ts')!);
      await page.click('Back');
      expect(page.has('Editor')).toBe(false);
    }
  });

  test.each<[string, wanted: boolean, ask: () => void]>([
    ['this project', true, () => useUIStore.getState().openContextFile('/repo', '/repo/b.ts')],
    ['this project, at a line', true, () => useUIStore.getState().openContextFileAtLine('/repo', '/repo/b.ts', 1, 1)],
    ['the home folder, by its name', true, () => {
      useDirectoryStore.setState({ homeDirectory: '/repo', isHomeReady: true });
      useUIStore.getState().openContextFile('~', '/repo/b.ts');
    }],
    ['another project', false, () => useUIStore.getState().openContextFile('/other', '/other/b.ts')],
    ['another project, at a line', false, () => useUIStore.getState().openContextFileAtLine('/other', '/other/b.ts', 1, 1)],
    ['another server', false, () => {
      useUIStore.getState().openContextFile('/repo', '/repo/b.ts');
      useFilesViewTabsStore.getState().resetForRuntimeSwitch('elsewhere');
    }],
    ['another server, before its project is known', false, () => {
      useUIStore.getState().openContextFile('/repo', '/repo/b.ts');
      useFilesViewTabsStore.getState().resetForRuntimeSwitch('elsewhere');
      useDirectoryStore.setState({ currentDirectory: '' });
    }],
  ])('on a phone, a file asked for before the view loaded opens only in its place: %s', async (_name, wanted, ask) => {
    const { activeRuntimeKey } = useFilesViewTabsStore.getState();
    const { homeDirectory, isHomeReady } = useDirectoryStore.getState();
    files.put('/other/b.ts', 'other');
    ask();
    await open([], { chrome: 'mobile' });
    expect(useFilesViewTabsStore.getState().byRoot['/repo']?.openPaths ?? []).toEqual(wanted ? ['/repo/b.ts'] : []);
    expect(page.has('Editor')).toBe(wanted);
    expect(useUIStore.getState()).toMatchObject({ pendingFileFocusPath: null, pendingFileNavigation: null });
    useFilesViewTabsStore.setState({ activeRuntimeKey });
    useDirectoryStore.setState({ homeDirectory, isHomeReady });
  });
});
