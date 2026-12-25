import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createPiAttachmentStore } from './attachment-store.js';

let root;
let directory;
let store;
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: 0 });
  root = await mkdtemp(join(tmpdir(), 'pichamber-pi-attachments-'));
  directory = join(root, 'uploads');
  store = createPiAttachmentStore({ directory });
});
afterEach(async () => {
  vi.useRealTimers();
  await store.dispose();
  await rm(root, { recursive: true, force: true });
});

const upload = (extra) => store.create({ filename: 'note.txt', mime: 'text/plain', base64: Buffer.from('hello').toString('base64'), ...extra });
const missing = { code: 'ATTACHMENT_MISSING' };
const failed = { code: 'ATTACHMENT_FAILED' };

it('stores an upload under its own id, and tells the client no path', async () => {
  const stream = (async function* chunks() { yield Buffer.from('hel'); yield 'lo'; })();
  const uploads = [await upload({ filename: '../../notes?.txt' }), await store.createFromStream({ filename: '.stream.txt', mime: 'Text/Plain', stream })];
  expect(uploads).toEqual(['notes_.txt', 'stream.txt'].map((name) => ({ id: expect.any(String), name, mime: 'text/plain', size: 5, expiresAt: 3_600_000 })));
  for (const { id, path } of await store.resolve(uploads.map((entry) => entry.id))) {
    expect(path).toBe(join(directory, `pi-clipboard-${id}.txt`));
    expect(await readFile(path, 'utf8')).toBe('hello');
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  }
  expect((await stat(directory)).mode & 0o777).toBe(0o700);
});

it('keeps a sent file for the daemon until it expires, and deletes a removed one at once', async () => {
  const sent = await upload();
  const removed = await upload();
  await store.consume([sent.id]);
  expect(await store.remove(sent.id)).toBe(false);
  expect(await store.remove(removed.id)).toBe(true);
  await expect(store.resolve([removed.id])).rejects.toMatchObject(missing);
  expect(await store.resolve([sent.id])).toHaveLength(1);
  expect(await readdir(directory)).toHaveLength(1);
  vi.setSystemTime(3_600_000);
  await expect(store.resolve([sent.id])).rejects.toMatchObject(missing);
  expect(await readdir(directory)).toEqual([]);
});

it('holds 32 unsent files', async () => {
  const uploads = await Promise.all(Array.from({ length: 32 }, () => upload()));
  await expect(upload()).rejects.toMatchObject({ code: 'ATTACHMENT_LIMIT_REACHED' });
  await store.consume([uploads[0].id]);
  await upload();
  await expect(store.resolve(uploads.slice(0, 21).map(({ id }) => id))).rejects.toMatchObject(failed);
  await store.dispose();
  expect(await readdir(directory)).toEqual([]);
});

it.each([
  ['text that is not base64', () => upload({ base64: 'not base64!' })],
  ['an empty file', () => upload({ base64: '' })],
  ['a program', () => upload({ filename: 'bad.exe', mime: 'application/x-msdownload' })],
  ['no type', () => upload({ mime: undefined })],
  ['an empty stream', () => store.createFromStream({ filename: 'a', mime: 'text/plain', stream: (async function* none() {})() })],
  ['no stream', () => store.createFromStream({ filename: 'a', mime: 'text/plain' })],
])('refuses %s and leaves nothing behind', async (_case, send) => {
  await expect(send()).rejects.toMatchObject(failed);
  expect(await readdir(directory).catch(() => [])).toEqual([]);
});
