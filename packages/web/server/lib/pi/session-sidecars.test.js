// What PiChamber keeps about sessions beside Pi's own files: the archive, the
// snooze shelf, sidebar folders, and the user's themes.
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createPiArchiveStore } from './archive-store.js';
import { listPiCustomThemes } from './custom-themes.js';
import { createPiSessionFoldersStore } from './session-folders-store.js';
import { createPiSessionShelfStore } from './session-shelf-store.js';

let root;
let archiveFile;
let shelfFile;
let archive;
let shelf;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: 1_000 });
  root = await mkdtemp(join(tmpdir(), 'pichamber-sidecars-'));
  archiveFile = join(root, 'pi', 'session-archive.json');
  shelfFile = join(root, 'pi', 'session-shelf.json');
  await mkdir(join(root, 'pi'));
  archive = createPiArchiveStore({ file: archiveFile });
  shelf = createPiSessionShelfStore({ file: shelfFile, archiveStore: archive });
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

const save = (file, value) => writeFile(file, typeof value === 'string' ? value : JSON.stringify(value));
const load = async (file) => JSON.parse(await readFile(file, 'utf8'));
const snoozed = (until, at) => ({ snoozedUntil: until, snoozedAt: at });

describe('the archive', () => {
  it('holds when each session was archived, until it is brought back', async () => {
    expect(await archive.read()).toEqual({});
    await Promise.all([archive.set('s1', true), archive.set('s2', true)]);
    expect(await archive.read()).toEqual({ s1: 1_000, s2: 1_000 });
    await archive.set('s1', false);
    expect(await archive.read()).toEqual({ s2: 1_000 });
    await archive.archiveMissing({ s2: 5, s3: 7 });
    expect(await archive.read()).toEqual({ s2: 1_000, s3: 7 });
  });

  it('refuses malformed changes, and never reads a broken file as empty', async () => {
    for (const bad of [archive.set('', true), archive.set('s1', 'yes'), archive.archiveMissing({ s1: -1 }), archive.archiveMissing([])]) {
      await expect(bad).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    }
    for (const broken of ['not-json', '[]']) {
      await save(archiveFile, broken);
      await expect(archive.read()).rejects.toMatchObject({ code: 'ARCHIVE_METADATA_INVALID' });
      await expect(archive.set('s1', true)).rejects.toMatchObject({ code: 'ARCHIVE_METADATA_INVALID' });
      expect(await readFile(archiveFile, 'utf8')).toBe(broken);
    }
  });
});

describe('the shelf', () => {
  it('snoozes a session until it is woken, used or deleted', async () => {
    expect(await shelf.read()).toEqual({});
    expect(await shelf.update('s1', { snoozedUntil: 9_000 })).toEqual(snoozed(9_000, 1_000));
    vi.setSystemTime(2_000);
    expect(await shelf.update('s1', { snoozedUntil: 12_000 })).toEqual(snoozed(12_000, 2_000));
    for (const id of ['s2', 's3', 's4']) await shelf.update(id, { snoozedUntil: 9_000 });
    expect(await shelf.update('s1', { snoozedUntil: null })).toBeNull();
    expect(await shelf.clearForActivity('s2')).toBeNull();
    expect(await shelf.clearForActivity('missing')).toBeNull();
    await shelf.remove('s3');
    expect(await shelf.read()).toEqual({ s4: snoozed(9_000, 2_000) });
  });

  it.each([
    ['s1', {}], ['s1', { settled: 'settled' }], ['s1', { snoozedUntil: -1 }], ['s1', { snoozedUntil: 9_000, settled: 'active' }],
    ['__proto__', { snoozedUntil: 9_000 }],
  ])('refuses for %s the change %j', async (id, change) => {
    await expect(shelf.update(id, change)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it.each([['not-json'], [{ s1: { snoozedUntil: 9_000 } }], [{ s1: { settled: 'settled' } }]])('reports a broken file and leaves it: %j', async (broken) => {
    await save(shelfFile, broken);
    const before = await readFile(shelfFile, 'utf8');
    await expect(shelf.read()).rejects.toMatchObject({ code: 'SESSION_SHELF_INVALID' });
    await expect(shelf.update('s2', { snoozedUntil: 9_000 })).rejects.toMatchObject({ code: 'SESSION_SHELF_INVALID' });
    expect(await readFile(shelfFile, 'utf8')).toBe(before);
  });

  // Archive replaced an older Settle action, whose marks were kept here.
  it.each([
    ['a read', () => shelf.read(), {}],
    ['a write', () => shelf.update('new', { snoozedUntil: 9_000 }), { new: snoozed(9_000, 1_000) }],
  ])('moves settled sessions to the archive on %s, once', async (_case, use, added) => {
    await save(archiveFile, { archivedBefore: 300, other: 400 });
    await save(shelfFile, {
      settled: { settled: 'settled', settledAt: 500 },
      archivedBefore: { settled: 'settled', settledAt: 500 },
      active: { settled: 'active' },
      both: { settled: 'active', ...snoozed(9_000, 700) },
      snoozed: snoozed(9_000, 800),
    });
    await use();
    const left = { both: snoozed(9_000, 700), snoozed: snoozed(9_000, 800), ...added };
    expect(await shelf.read()).toEqual(left);
    expect(await load(shelfFile)).toEqual(left);
    expect(await archive.read()).toEqual({ settled: 500, archivedBefore: 300, other: 400 });
    await archive.set('settled', false);
    await shelf.read();
    expect(await archive.read()).toEqual({ archivedBefore: 300, other: 400 });
  });

  it('keeps settled marks until the archive can be written, except of sessions used meanwhile', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await save(archiveFile, 'broken');
    const legacy = {
      s1: { settled: 'settled', settledAt: 500 },
      s2: snoozed(9_000, 800),
      s4: { settled: 'settled', settledAt: 600, ...snoozed(9_500, 700) },
      s5: { settled: 'settled', settledAt: 650 },
    };
    await save(shelfFile, legacy);
    expect(await shelf.read()).toEqual({ s2: snoozed(9_000, 800), s4: snoozed(9_500, 700) });
    expect(await load(shelfFile)).toEqual(legacy);

    await shelf.update('s3', { snoozedUntil: 9_000 });
    await shelf.update('s1', { snoozedUntil: 8_000 });
    await shelf.update('s2', { snoozedUntil: null });
    await shelf.clearForActivity('s4');
    await shelf.remove('s5');
    expect(await load(shelfFile)).toEqual({ s1: { settled: 'settled', settledAt: 500, ...snoozed(8_000, 1_000) }, s3: snoozed(9_000, 1_000) });
    expect(warn).toHaveBeenCalled();

    await rm(archiveFile);
    expect(await shelf.read()).toEqual({ s1: snoozed(8_000, 1_000), s3: snoozed(9_000, 1_000) });
    expect(await archive.read()).toEqual({ s1: 500 });
    expect(await load(shelfFile)).toEqual({ s1: snoozed(8_000, 1_000), s3: snoozed(9_000, 1_000) });
  });
});

describe('sidebar folders', () => {
  const folder = { id: 'folder-1', name: 'Current', sessionIds: ['session-1'], createdAt: 1, parentId: null };
  const snapshot = { version: 1, foldersMap: { '/workspace': [folder] }, collapsedFolderIds: ['folder-1'], updatedAt: 2 };
  const withFolder = (change) => ({ ...snapshot, updatedAt: 3, foldersMap: { '/workspace': [{ ...folder, ...change }] } });

  it('are saved whole, and only over an older copy', async () => {
    const file = join(root, 'new', 'session-folders.json');
    const store = createPiSessionFoldersStore({ file });
    expect(await store.read()).toEqual({ exists: false });
    expect(await store.write(snapshot)).toEqual({ exists: true, ...snapshot });
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(await store.write(snapshot)).toEqual({ exists: true, ...snapshot });
    for (const stale of [{ ...snapshot, updatedAt: 1 }, { ...withFolder({ name: 'Conflicting' }), updatedAt: 2 }]) {
      await expect(store.write(stale)).rejects.toMatchObject({ code: 'SESSION_FOLDERS_STALE' });
    }
    const malformed = [
      withFolder({ id: '' }), withFolder({ name: 'x'.repeat(501) }), withFolder({ sessionIds: [1] }), withFolder({ parentId: 4 }),
      { ...snapshot, version: 2 }, { ...snapshot, collapsedFolderIds: [''] }, { ...snapshot, foldersMap: { constructor: [] } },
    ];
    for (const bad of malformed) await expect(store.write(bad)).rejects.toThrow('SESSION_FOLDERS_INVALID');
    expect(await load(file)).toEqual(snapshot);
    expect(await store.write(withFolder({ name: 'Newer' }))).toMatchObject({ updatedAt: 3 });
    await save(file, '{broken');
    await expect(store.read()).rejects.toThrow('SESSION_FOLDERS_INVALID');
    await expect(store.write(withFolder({}))).rejects.toThrow('SESSION_FOLDERS_INVALID');
  });
});

it('lists the user\'s themes, without the ones it cannot read', async () => {
  const directory = join(root, 'themes');
  expect(await listPiCustomThemes({ directory })).toEqual([]);
  await mkdir(directory);
  await save(join(directory, 'valid.json'), { metadata: { id: 'valid' } });
  await save(join(directory, 'broken.json'), '{broken');
  await save(join(directory, 'list.json'), []);
  await save(join(directory, 'notes.txt'), { metadata: { id: 'notes' } });
  expect(await listPiCustomThemes({ directory })).toEqual([{ metadata: { id: 'valid' } }]);
});
