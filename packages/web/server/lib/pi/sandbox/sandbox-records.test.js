import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createSandboxedFoldersReader, createSandboxedFoldersStore, sandboxedFoldersFile } from './sandboxed-folders.js';
import { createTrustAskReader, createTrustAskStore, trustAskFile } from './trust-ask.js';
import { createWorktreeIdStore, ownWorktreeId, worktreeIdsFile } from './worktree-ids.js';

// The lists the server keeps about sandboxed projects. The main daemon reads
// them to decide what it may open, so a damaged one must never mean "none".

let dataDir;
beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'pichamber-records-'));
  await mkdir(join(dataDir, 'pi', 'sandbox'), { recursive: true });
});
afterEach(() => rm(dataDir, { recursive: true, force: true }));

const LISTS = {
  'sandboxed folders': {
    fileOf: sandboxedFoldersFile,
    record: (folders) => createSandboxedFoldersStore({ dataDir }).set(folders),
    createReader: () => createSandboxedFoldersReader({ file: sandboxedFoldersFile(dataDir) }),
  },
  'folders whose trust is asked again': {
    fileOf: trustAskFile,
    record: (folders) => createTrustAskStore({ dataDir }).add(folders),
    createReader: () => createTrustAskReader({ dataDir }),
  },
};

describe.each(Object.values(LISTS).map((list, index) => ({ name: Object.keys(LISTS)[index], ...list })))('$name', ({ fileOf, record, createReader }) => {
  it('hold what is inside them, by any spelling, as soon as they are recorded', async () => {
    const project = join(dataDir, 'project');
    await mkdir(join(project, 'src'), { recursive: true });
    await symlink(project, join(dataDir, 'alias'));
    const isListed = createReader();
    const places = ['project', 'project/src', 'alias', 'alias/src', 'project-2', 'elsewhere'].map((place) => join(dataDir, place));
    expect(places.map(isListed)).toEqual(places.map(() => false));
    await record([project]);
    expect(places.map(isListed)).toEqual([true, true, true, true, false, false]);
  });

  it.each(['not json', '{"directories":["relative"]}', '[]'])('are every folder while the record says %s', async (raw) => {
    await writeFile(fileOf(dataDir), raw);
    expect(createReader()('/anything')).toBe(true);
  });
});

describe('sandboxed folders', () => {
  it('are replaced as a whole, and written again when the file was deleted or changed', async () => {
    const file = sandboxedFoldersFile(dataDir);
    const store = createSandboxedFoldersStore({ dataDir });
    const saved = async () => JSON.parse(await readFile(file, 'utf8')).directories;
    await store.set(['/work/b', '/work/a', '/work/a']);
    expect(await saved()).toEqual(['/work/a', '/work/b']);
    await store.set(['/work/a']);
    expect(await saved()).toEqual(['/work/a']);
    for (const tamper of [() => rm(file), () => writeFile(file, '{"version":1,"directories":[]}'), () => writeFile(file, 'not json')]) {
      await tamper();
      await store.set(['/work/a']);
      expect(await saved()).toEqual(['/work/a']);
    }
    const tooMany = Array.from({ length: 4097 }, (_, index) => `/work/${index}`);
    await expect(store.set(tooMany)).rejects.toMatchObject({ code: 'SANDBOXED_FOLDERS_FULL' });
    expect(await saved()).toEqual(['/work/a']);
    await store.set([]);
    expect(await saved()).toEqual([]);
  });
});

describe('folders whose trust is asked again', () => {
  it('are kept until each is decided', async () => {
    const store = createTrustAskStore({ dataDir });
    expect(await store.list()).toEqual([]);
    await Promise.all([store.add(['/work/a', '/work/b']), store.add(['/work/a', 'relative'])]);
    expect(await store.list()).toEqual(['/work/a', '/work/b']);
    await store.remove('/work/a');
    expect(await store.list()).toEqual(['/work/b']);
  });

  it('include one that is not there yet, by a linked spelling', async () => {
    await symlink(dataDir, join(dataDir, 'alias'));
    await createTrustAskStore({ dataDir }).add([join(dataDir, 'project')]);
    expect(createTrustAskReader({ dataDir })(join(dataDir, 'alias', 'project', 'new'))).toBe(true);
  });

  it('are not written over a record that cannot be read', async () => {
    await writeFile(trustAskFile(dataDir), 'not json');
    const store = createTrustAskStore({ dataDir });
    for (const use of [() => store.list(), () => store.add(['/work/c']), () => store.remove('/work/c')]) {
      await expect(use()).rejects.toMatchObject({ code: 'TRUST_ASK_UNREADABLE' });
    }
    expect(await readFile(trustAskFile(dataDir), 'utf8')).toBe('not json');
  });
});

describe('the worktree id of a project', () => {
  const [A, B] = ['a'.repeat(40), 'b'.repeat(64)];
  let store;
  beforeEach(() => { store = createWorktreeIdStore({ dataDir }); });

  it('is the first one seen, whatever is offered later', async () => {
    expect(await Promise.all([store.remember('/code/app', A), store.remember('/code/app', B)])).toEqual([A, A]);
    expect(await store.remember('/code/app/', null)).toBe(A);
    expect(await store.remember('/code/other', B)).toBe(B);
    expect(JSON.parse(await readFile(worktreeIdsFile(dataDir), 'utf8'))).toEqual({ version: 1, projects: { '/code/app': A, '/code/other': B } });
  });

  it.each([null, '', '../../etc', 'A'.repeat(40), 'a'.repeat(39)])('is one of its own in place of %j', async (id) => {
    expect(await store.remember('/code/app', id)).toBe(ownWorktreeId('/code/app'));
    expect(ownWorktreeId('/code/app')).toMatch(/^[0-9a-f]{64}$/);
    expect(ownWorktreeId('/code/app')).not.toBe(ownWorktreeId('/code/app-1'));
  });

  it('is never one another project uses, sandboxed or not', async () => {
    await store.remember('/code/app', A);
    expect(await store.remember('/code/clone', A)).toBe(ownWorktreeId('/code/clone'));
    expect(await store.remember('/code/third', B, { taken: [B] })).toBe(ownWorktreeId('/code/third'));
  });

  it.each(['{', '[]', JSON.stringify({ projects: { 'code/app': A } }), '{"projects":{"/code/app":"../x"}}'])('is unknown, not new, while the record says %s', async (raw) => {
    await writeFile(worktreeIdsFile(dataDir), raw);
    await expect(store.read()).rejects.toMatchObject({ code: 'SANDBOX_WORKTREE_IDS_UNREADABLE' });
    await expect(store.remember('/code/app', A)).rejects.toMatchObject({ code: 'SANDBOX_WORKTREE_IDS_UNREADABLE' });
  });

  it('is refused for a new project once the record is full, and still known for the others', async () => {
    const projects = Object.fromEntries(Array.from({ length: 4096 }, (_, index) => [`/code/p${index}`, A]));
    await writeFile(worktreeIdsFile(dataDir), JSON.stringify({ version: 1, projects }));
    await expect(store.remember('/code/new', B)).rejects.toMatchObject({ code: 'SANDBOX_WORKTREE_IDS_FULL' });
    expect(await store.remember('/code/p0', B)).toBe(A);
    expect(JSON.parse(await readFile(worktreeIdsFile(dataDir), 'utf8')).projects).toEqual(projects);
  });
});
