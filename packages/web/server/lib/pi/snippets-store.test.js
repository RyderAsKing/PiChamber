import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';

import { createPiSnippetsStore } from './snippets-store.js';

let root;
let file;
let store;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'pichamber-snippets-'));
  file = join(root, 'pi', 'snippets.json');
  store = createPiSnippetsStore({ file });
});
afterEach(() => rm(root, { recursive: true, force: true }));

const add = async (name, extra) => {
  const snippets = await store.create({ name, content: `${name} text`, ...extra });
  return snippets.find((snippet) => snippet.name === name).id;
};
const inWork = { scope: 'project', directory: '/work' };
const names = async (directory) => (await store.list(directory)).map(({ name }) => name);
const refused = { code: 'INVALID_ARGUMENT' };
const missing = { code: 'SNIPPET_NOT_FOUND' };

it('creates, changes, and removes snippets, and keeps an emptied file', async () => {
  expect(await store.list()).toEqual([]);
  await expect(stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
  const [first] = await Promise.all([add('first', { description: 'About it' }), add('second')]);
  const { createdAt, updatedAt, ...stored } = (await store.list())[0];
  expect(stored).toEqual({ id: first, name: 'first', content: 'first text', description: 'About it', aliases: [], scope: 'global', directory: null });
  expect([createdAt > 0, updatedAt >= createdAt]).toEqual([true, true]);
  const changed = await store.update(first, { name: 'renamed', content: 'After', aliases: ['short', 'alt'] });
  expect(changed[0]).toMatchObject({ id: first, name: 'renamed', content: 'After', description: 'About it', aliases: ['short', 'alt'] });
  expect((await store.remove(first)).map(({ name }) => name)).toEqual(['second']);
  await expect(store.remove(first)).rejects.toMatchObject(missing);
  await expect(store.update(first, { content: 'x' })).rejects.toMatchObject(missing);
  await store.remove((await store.list())[0].id);
  expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ version: 1, snippets: [] });
});

it('shows and changes a project\'s snippets only from its folder', async () => {
  await add('everywhere');
  const id = await add('here', { scope: 'project', directory: '/work/child/..' });
  expect([await names(), await names('/work'), await names('/other')]).toEqual([['everywhere'], ['everywhere', 'here'], ['everywhere']]);
  for (const directory of [undefined, '/other']) {
    await expect(store.update(id, { content: 'After' }, directory)).rejects.toMatchObject(missing);
    await expect(store.remove(id, directory)).rejects.toMatchObject(missing);
  }
  await expect(store.list('relative/path')).rejects.toMatchObject(refused);
  expect((await store.update(id, { content: 'After' }, '/work')).at(-1)).toMatchObject({ scope: 'project', directory: '/work', content: 'After' });
  // Moved out of the project and back in.
  expect((await store.update(id, { scope: 'global' }, '/work')).at(-1)).toMatchObject({ scope: 'global', directory: null });
  expect(await names('/other')).toEqual(['everywhere', 'here']);
  await expect(store.update(id, { scope: 'project' })).rejects.toMatchObject(refused);
  await store.update(id, inWork);
  expect([await names(), await names('/work')]).toEqual([['everywhere'], ['everywhere', 'here']]);
  await store.remove(id, '/work');
  expect(await names('/work')).toEqual(['everywhere']);
});

it('keeps names and aliases apart within a project or the global list, whatever their case', async () => {
  await add('note', { aliases: ['shortcut'] });
  const other = await add('other');
  await add('review', inWork);
  await add('note', inWork);
  const before = await store.list('/work');
  for (const taken of [{ name: 'NOTE' }, { name: 'SHORTCUT' }, { name: 'new', aliases: ['Note'] }, { name: 'new', aliases: ['new'] }]) {
    await expect(store.create({ content: 'x', ...taken })).rejects.toMatchObject(refused);
    await expect(store.update(other, taken)).rejects.toMatchObject(refused);
  }
  await expect(store.update(other, { name: 'REVIEW', ...inWork }, '/work')).rejects.toMatchObject(refused);
  expect(await store.list('/work')).toEqual(before);
});

it.each([
  { name: 'bad name!' }, { content: '' }, { content: 'x'.repeat(200_001) }, { description: 'x'.repeat(4_001) },
  { aliases: ['fine', 'bad alias'] }, { aliases: ['twice', 'TWICE'] }, { aliases: Array.from({ length: 11 }, (_, index) => `alias-${index}`) },
  { scope: 'elsewhere' }, { scope: 'project', directory: 'relative' }, { unknown: true }, JSON.parse('{"__proto__":{}}'),
])('refuses a malformed snippet %#', async (change) => {
  const id = await add('kept');
  const before = await readFile(file, 'utf8');
  const input = Object.defineProperties({ name: 'new', content: 'Content' }, Object.getOwnPropertyDescriptors(change));
  await expect(store.create(input)).rejects.toMatchObject(refused);
  await expect(store.update(id, change)).rejects.toMatchObject(refused);
  expect(await readFile(file, 'utf8')).toBe(before);
});

it('reports a broken file instead of replacing it', async () => {
  await add('kept');
  const { snippets: [kept] } = JSON.parse(await readFile(file, 'utf8'));
  for (const broken of ['{ not json', '{"version":2,"snippets":[]}', JSON.stringify({ version: 1, snippets: [kept, kept] })]) {
    await writeFile(file, broken);
    await expect(store.list()).rejects.toMatchObject({ code: 'SNIPPETS_INVALID' });
    await expect(store.create({ name: 'new', content: 'x' })).rejects.toMatchObject({ code: 'SNIPPETS_INVALID' });
    expect(await readFile(file, 'utf8')).toBe(broken);
  }
});
