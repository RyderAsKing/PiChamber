import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { beforeEach, expect, it, vi } from 'vitest';

import { afterTest } from '../http.test-kit.js';
import { createDownloadStore } from './downloads.js';

let folder;
let serverDownloads;
let sent;
let store;
beforeEach(() => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), 'pichamber-downloads-test-'));
  serverDownloads = path.join(folder, 'home', 'Downloads');
  sent = [];
  store = createDownloadStore({ broadcast: (key, message) => sent.push({ key, ...message }), tmpRoot: folder, serverDownloadsDir: () => serverDownloads });
  afterTest(async () => {
    await store.dispose();
    fs.rmSync(folder, { recursive: true, force: true });
  });
});

const address = (filename) => `https://files.example/${filename}`;

/** A page in `tab` starts downloading; `finish` ends it as Playwright reports it. */
const start = (filename = 'report.pdf', tab = 'tab-a') => {
  let settle;
  const failure = new Promise((resolve) => { settle = resolve; });
  const done = store.add(tab, {
    url: () => address(filename),
    suggestedFilename: () => filename,
    failure: () => failure,
    saveAs: (target) => fs.promises.writeFile(target, 'file body'),
    delete: async () => {},
    cancel: async () => settle('canceled'),
  });
  const { id } = sent.at(-1);
  return { id, finish: async (reason = null) => { settle(reason); await done; return sent.findLast((message) => message.id === id); } };
};

it('keeps a finished file under its own name, for its owner only, until PiChamber stops', async () => {
  const download = start();
  expect(sent).toEqual([expect.objectContaining({ key: 'tab-a', state: 'inProgress', filename: 'report.pdf', path: null })]);
  start('other.txt', 'tab-b');
  const done = await download.finish();
  expect(done).toMatchObject({ state: 'completed', receivedBytes: 9, totalBytes: 9, savedPath: null });
  expect(path.basename(done.path)).toBe('report.pdf');
  expect(fs.readFileSync(done.path, 'utf8')).toBe('file body');
  expect([done.path, path.dirname(done.path)].map((file) => fs.statSync(file).mode & 0o777)).toEqual([0o600, 0o700]);
  expect(store.get(done.id)).toEqual({ path: done.path, filename: 'report.pdf' });
  expect(store.messagesFor('tab-a').map(({ id }) => id)).toEqual([done.id]);
  await store.dispose();
  expect(fs.readdirSync(folder)).toEqual([]);
});

it.each([
  ['..', 'file'],
  ['../../etc/passwd', 'passwd'],
  ['a:b?.txt', 'a_b_.txt'],
])('names a download called %j %j', (filename, expected) => {
  start(filename);
  expect(sent.at(-1).filename).toBe(expected);
});

it('reports progress, whichever of Chrome and Playwright reports a download first', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  afterTest(() => vi.useRealTimers());
  const progress = (filename, update) => store.progress('tab-a', { guid: filename, ...update });
  const bytes = () => sent.filter(({ key }) => key === 'tab-a').map(({ filename, receivedBytes, totalBytes }) => [filename, receivedBytes, totalBytes]);
  progress('a.zip', { url: address('a.zip') });
  progress('a.zip', { receivedBytes: 10, totalBytes: 100, state: 'inProgress' });
  start('a.zip', 'tab-b');
  start('a.zip');
  expect(bytes().at(-1)).toEqual(['a.zip', 10, 100]);
  start('b.zip');
  progress('b.zip', { url: address('b.zip') });
  sent.length = 0;
  // Paced: many updates go out as one, with the newest numbers.
  for (const receivedBytes of [20, 40, 50]) progress('b.zip', { receivedBytes, totalBytes: 200, state: 'inProgress' });
  await vi.advanceTimersByTimeAsync(1_000);
  expect(bytes()).toEqual([['b.zip', 50, 200]]);
  expect(store.messagesFor('tab-b')).toEqual([expect.objectContaining({ receivedBytes: 0 })]);
});

it('tells a canceled download from a broken one, and serves neither', async () => {
  const canceled = start('one.bin');
  expect(await store.cancel(canceled.id)).toBe(true);
  expect(await canceled.finish()).toMatchObject({ state: 'canceled', path: null });
  const broken = await start('two.bin').finish('net::ERR_FAILED');
  expect(broken).toMatchObject({ state: 'failed', path: null });
  expect([canceled.id, broken.id].map((id) => store.get(id))).toEqual([null, null]);
});

it('saves one copy to the server Downloads folder, numbering a taken name', async () => {
  fs.mkdirSync(serverDownloads, { recursive: true });
  fs.writeFileSync(path.join(serverDownloads, 'report.pdf'), 'older');
  const { id, path: held } = await start().finish();
  const copy = { path: path.join(serverDownloads, 'report (1).pdf') };
  expect(await Promise.all([store.saveToServer(id), store.saveToServer(id)])).toEqual([copy, copy]);
  expect(await store.saveToServer(id)).toEqual(copy);
  expect(fs.readdirSync(serverDownloads).map((name) => fs.readFileSync(path.join(serverDownloads, name), 'utf8')).sort()).toEqual(['file body', 'older']);
  expect(sent.at(-1)).toMatchObject({ id, savedPath: copy.path });
  // Still there for Save to this device.
  expect(fs.existsSync(held)).toBe(true);
  expect(await store.saveToServer('missing')).toBeNull();
});

it('keeps the newest 50, and tells viewers which one is gone', async () => {
  const oldest = await start().finish();
  await Promise.all(Array.from({ length: 50 }, (_, index) => start(`file-${index}.txt`).finish()));
  expect(sent.filter(({ type }) => type === 'download-removed')).toEqual([{ key: 'tab-a', type: 'download-removed', id: oldest.id }]);
  expect(store.get(oldest.id)).toBeNull();
  await expect.poll(() => fs.existsSync(oldest.path)).toBe(false);
});
