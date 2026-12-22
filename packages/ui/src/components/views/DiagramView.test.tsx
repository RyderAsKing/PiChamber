import { beforeEach, expect, mock, test } from 'bun:test';
import { forwardRef, useImperativeHandle, useState, type ComponentProps, type Ref } from 'react';
import { deferred, mount, settle } from '@/test-kit/page';
import type { FileSaveConflictDialog as Dialog } from './files/FileSaveConflictDialog';

// A disk that refuses a write over a revision it no longer holds, as the server does.
type Saved = { content: string; revision: string };
let disk: Record<string, Saved>;
let runtime: string;
let runtimeChanged: Set<() => void>;
let beforeRead: (path: string) => unknown;
let beforeWrite: () => unknown;
let errors: string[];
let revision: number;
let editor: { shown: string; set: (xml: string) => void };

const put = (path: string, content: string) => { disk[path] = { content, revision: `rev-${(revision += 1)}` }; };
const files = {
  readFile: async (path: string) => { await beforeRead(path); return disk[path]; },
  writeFile: async (path: string, content: string, options: { expectedRevision?: string; overwrite?: boolean } = {}) => {
    const target = disk;
    await beforeWrite();
    if (!options.overwrite && options.expectedRevision !== target[path]?.revision) {
      throw Object.assign(new Error('changed'), {
        name: 'FileRevisionConflictError', reason: 'file-revision-conflict', filePath: path,
        currentRevision: target[path]?.revision ?? null, exists: Boolean(target[path]),
      });
    }
    target[path] = { content, revision: `rev-${(revision += 1)}` };
    return { success: true, path, revision: target[path].revision };
  },
};

mock.module('@/components/ui', () => ({ toast: { error: (message: string) => errors.push(message) } }));
mock.module('@/hooks/useRuntimeAPIs', () => ({ useRuntimeAPIs: () => ({ files }) }));
const runtimeSwitch = await import('@/lib/runtime-switch');
mock.module('@/lib/runtime-switch', () => ({
  ...runtimeSwitch,
  getRuntimeKey: () => runtime,
  subscribeRuntimeEndpointChanged: (listener: () => void) => {
    runtimeChanged.add(listener);
    return () => runtimeChanged.delete(listener);
  },
}));
mock.module('@/components/diagram/DiagramEditor', () => ({
  DiagramEditor: forwardRef(({ xml }: { xml: string }, ref: Ref<{ getXml: () => string }>) => {
    const [state] = useState({ given: xml, now: xml });
    if (state.given !== xml) Object.assign(state, { given: xml, now: xml });
    editor = { get shown() { return state.now; }, set: (next) => { state.now = next; } };
    useImperativeHandle(ref, () => ({ getXml: () => state.now }));
    return null;
  }),
}));
mock.module('./files/FileSaveConflictDialog', () => ({
  FileSaveConflictDialog: ({ conflict, open, showCompare, ...on }: ComponentProps<typeof Dialog>) => open && conflict && (
    <dialog>
      <p title="versions">{`${conflict.dirtyContent} vs ${conflict.exists ? conflict.currentContent : 'deleted'}`}</p>
      {showCompare && <p title="comparing" />}
      <button onClick={on.onToggleCompare}>Compare</button>
      <button onClick={on.onReload}>Reload</button>
      <button onClick={on.onOverwrite}>Overwrite</button>
      <button onClick={on.onClose}>Close</button>
    </dialog>
  ),
}));

const { DiagramView } = await import('./DiagramView');
const { useUIStore } = await import('@/stores/useUIStore');

const a = '/repo/a.drawio';
const b = '/repo/b.drawio';
const saveButton = 'Save diagram';
const open = (path: string) => settle(() => useUIStore.setState({ pendingDiagramFile: path }));

beforeEach(() => {
  disk = {};
  revision = 0;
  runtime = 'local';
  runtimeChanged = new Set();
  beforeRead = beforeWrite = () => {};
  errors = [];
  put(a, 'A1');
  put(b, 'B1');
});

const start = async () => {
  const page = await mount(<DiagramView />);
  await open(a);
  const save = async (xml: string) => { editor.set(xml); await page.click(saveButton); await settle(); };
  return { ...page, save, press: async (name: string) => { await page.click(name); await settle(); } };
};

/** Edits a file that something else has changed since it was opened. */
const startConflict = async () => {
  const page = await start();
  put(a, 'theirs');
  await page.save('mine');
  expect(page.find('versions').textContent).toBe('mine vs theirs');
  expect(editor.shown).toBe('mine');
  return page;
};

test('saves an edit once, and what is typed during the save stays for the next one', async () => {
  const page = await start();
  const writing = deferred();
  beforeWrite = () => writing.promise;
  await page.save('A2');
  editor.set('A3');
  await settle(writing.resolve);
  expect([disk[a]!.content, editor.shown]).toEqual(['A2', 'A3']);
  await page.save('A3');
  expect(disk[a]!.content).toBe('A3');
  const saved = disk[a];
  await page.save('A3');
  expect(disk[a]).toBe(saved);
  expect(errors).toEqual([]);
});

test('a file changed elsewhere is not overwritten until the person says so', async () => {
  const page = await startConflict();
  await page.press('Compare');
  expect(page.has('comparing')).toBe(true);
  expect(disk[a]!.content).toBe('theirs');

  editor.set('mine, later');
  const writing = deferred();
  beforeWrite = () => writing.promise;
  await page.press('Overwrite');
  await page.press('Close');
  expect(page.has('versions')).toBe(true);
  editor.set('even later');
  await settle(writing.resolve);
  expect(page.has('versions')).toBe(false);
  expect([disk[a]!.content, editor.shown]).toEqual(['mine, later', 'even later']);
  await page.save('even later');
  expect(disk[a]!.content).toBe('even later');
});

test.each(['theirs', 'A1'])('Reload takes the version on disk (%s) and can save again', async (onDisk) => {
  const page = await startConflict();
  beforeRead = () => { throw new Error('Disk unreachable'); };
  await page.press('Reload');
  expect([page.has('versions'), editor.shown, errors]).toEqual([true, 'mine', ['Disk unreachable']]);

  beforeRead = () => {};
  put(a, onDisk);
  await page.press('Reload');
  expect([page.has('versions'), editor.shown]).toEqual([false, onDisk]);
  await page.save('again');
  expect(disk[a]!.content).toBe('again');
});

test('Close keeps the edit; Reload of a deleted file returns to the picker', async () => {
  const page = await startConflict();
  await page.press('Close');
  expect([page.has('versions'), editor.shown]).toEqual([false, 'mine']);
  delete disk[a];
  await page.save('mine');
  expect(page.find('versions').textContent).toBe('mine vs deleted');
  await page.press('Reload');
  expect(page.text()).toBe('Pick a file from the tree.');
});

test.each([
  ['is missing', () => { delete disk[b]; }, 'Failed to read file'],
  ['cannot be read', () => { beforeRead = () => { throw new Error('Disk unreachable'); }; }, 'Disk unreachable'],
])('a file that %s opens no editor, so nothing can be saved over it', async (_, breakIt, message) => {
  const page = await start();
  breakIt();
  await open(b);
  expect([page.has(saveButton), errors]).toEqual([false, [message]]);

  beforeRead = () => {};
  put(b, 'B2');
  await open(b);
  await page.save('B3');
  expect(disk[b]!.content).toBe('B3');
});

const elsewhere = {
  'another file': async () => open(b),
  'the same path on another server': async () => {
    disk = {};
    put(a, 'B1');
    runtime = 'remote';
    await settle(() => runtimeChanged.forEach((listener) => listener()));
  },
};
test.each(Object.keys(elsewhere).flatMap((where) => ['succeeds', 'conflicts', 'fails'].map((how) => [how, where] as const)))(
  'a save that %s late does nothing to %s',
  async (how, where) => {
    const page = await start();
    const writing = deferred();
    beforeWrite = () => writing.promise;
    if (how === 'conflicts') put(a, 'theirs');
    await page.save('A2');
    await elsewhere[where as keyof typeof elsewhere]();
    expect(editor.shown).toBe('B1');
    await settle(() => (how === 'fails' ? writing.reject(new Error('Disk unreachable')) : writing.resolve()));
    expect([page.has('versions'), editor.shown, errors]).toEqual([false, 'B1', []]);

    beforeWrite = () => {};
    await page.save('B2');
    expect(disk[where === 'another file' ? b : a]!.content).toBe('B2');
  },
);
