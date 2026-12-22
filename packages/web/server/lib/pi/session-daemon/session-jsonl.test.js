import { execFileSync } from 'node:child_process';
import { appendFile, mkdir, mkdtemp, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  createPiSessionJsonlListCache,
  findPiSessionJsonlById,
  getPiSessionDirectory,
  listPiSessionJsonlDirectory,
  readPiSessionJsonlHeader,
  validatePiSessionJsonlDirectory,
  validatePiSessionJsonlFile,
} from './session-jsonl.js';

let root;
let cwd;
let agentDir;
let folder;
let file;
let cache;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'pichamber-pi-jsonl-'));
  cwd = join(root, 'project');
  agentDir = join(root, 'agent');
  folder = getPiSessionDirectory({ cwd, agentDir });
  file = join(folder, '2026-01-01T00-00-00-000Z_session-1.jsonl');
  cache = createPiSessionJsonlListCache();
  await mkdir(folder, { recursive: true });
});
afterEach(() => rm(root, { recursive: true, force: true }));

const header = (id = 'session-1') => ({ type: 'session', version: 3, id, timestamp: '2026-01-01T00:00:00.000Z', cwd });
const prompt = (text) => ({ type: 'message', message: { role: 'user', content: [{ type: 'text', text }] } });
const renamed = (name) => ({ type: 'session_info', name });
const replies = (count) => Array.from({ length: count }, () => ({ type: 'message', message: { role: 'assistant', content: 'x'.repeat(10_000) } }));
const lines = (...entries) => entries.map((entry) => `${JSON.stringify(entry)}\n`).join('');
const list = () => listPiSessionJsonlDirectory({ cwd, agentDir, cache });
const MALFORMED = { code: 'MALFORMED_SESSION_JSONL' };
const UNREADABLE = { code: 'SESSION_JSONL_UNREADABLE' };

it.each([
  ['linux', '/home/ryder/project', '--home-ryder-project--'],
  ['win32', 'C:\\Users\\name\\project', '--C--Users-name-project--'],
  ['win32', '/c/Users/name/project', '--C--Users-name-project--'],
  ['win32', '/cygdrive/d/code', '--D--code--'],
  ['win32', '/mnt/e/repo', '--E--repo--'],
  ['linux', '/mnt/e/repo', '--mnt-e-repo--'],
])('on %s keeps the sessions of %s where Pi does', (platform, folderPath, name) => {
  expect(getPiSessionDirectory({ cwd: folderPath, agentDir: '/agent', platform, resolvePath: (path) => path })).toBe(join('/agent/sessions', name));
});

describe('reading a transcript', () => {
  // Raw U+2028, U+2029 and U+0085 are legal inside JSON strings.
  it('splits it on newlines only, like Pi (#309)', async () => {
    cwd = join(root, 'project\u2028folder');
    const entry = JSON.stringify({ type: 'message', text: 'Best Regards,\u2028Team\u2029Signed\u0085Done' });
    await writeFile(file, `${JSON.stringify(header())}\r\n${entry}\n\n${entry}`);
    await expect(validatePiSessionJsonlFile(file)).resolves.toBeUndefined();
    await expect(readPiSessionJsonlHeader(file)).resolves.toEqual(header());
  });

  it.each([
    ['a missing file', undefined, UNREADABLE, UNREADABLE],
    ['an empty file', '', MALFORMED, MALFORMED],
    ['another first entry', '{"type":"message"}\n', MALFORMED, MALFORMED],
    ['a header that is not JSON', 'not-json\n', MALFORMED, MALFORMED],
    ['a later line that is not JSON', '{"type":"session","id":"a","cwd":"/a"}\nnot-json\n', MALFORMED, undefined],
    ['a later line that is no entry', '{"type":"session","id":"a","cwd":"/a"}\n[]\n', MALFORMED, undefined],
  ])('reports %s', async (_case, text, opening, headerOnly) => {
    if (text !== undefined) await writeFile(file, text);
    await expect(validatePiSessionJsonlFile(file)).rejects.toMatchObject(opening);
    if (headerOnly) await expect(readPiSessionJsonlHeader(file)).rejects.toMatchObject(headerOnly);
    else await expect(readPiSessionJsonlHeader(file)).resolves.toMatchObject({ id: 'a' });
  });

  // A sandboxed project's session folder is writable from inside its sandbox.
  it.skipIf(process.platform === 'win32')('refuses a FIFO instead of waiting on it', async () => {
    execFileSync('mkfifo', [file]);
    await expect(readPiSessionJsonlHeader(file)).rejects.toMatchObject(UNREADABLE);
    await expect(validatePiSessionJsonlFile(file)).rejects.toMatchObject(UNREADABLE);
  });

  it('finds one by its id, not by a longer id or another file\'s name', async () => {
    await writeFile(join(folder, '2026_session-10.jsonl'), lines(header('session-10')));
    await writeFile(join(folder, 'named-otherwise.jsonl'), lines(header()));
    await writeFile(join(folder, '2025_session-1.jsonl'), lines(header('someone-else')));
    expect(await findPiSessionJsonlById({ sessionId: 'session-1', agentDir })).toBeNull();
    await writeFile(file, lines(header()));
    expect(await findPiSessionJsonlById({ sessionId: 'session-1', agentDir })).toEqual({ id: 'session-1', path: file, cwd });
    await writeFile(join(folder, 'bare.jsonl'), lines(header('bare')));
    expect(await findPiSessionJsonlById({ sessionId: 'bare', agentDir })).toMatchObject({ id: 'bare' });
  });
});

describe('listing a folder', () => {
  it('lists every session, and fails when one has no header', async () => {
    const ids = Array.from({ length: 24 }, (_, index) => `s-${index}`);
    await Promise.all(ids.map((id) => writeFile(join(folder, `${id}.jsonl`), lines(header(id), prompt(`Prompt ${id}`)))));
    const listed = await list();
    expect(listed.map(({ id, firstMessage }) => [id, firstMessage]).sort()).toEqual(ids.map((id) => [id, `Prompt ${id}`]).sort());
    // Only opening a session reads all of it; one bad line does not lose the list.
    await appendFile(join(folder, 's-1.jsonl'), 'not-json\n');
    expect(await list()).toHaveLength(24);
    await expect(validatePiSessionJsonlDirectory({ cwd, agentDir })).resolves.toBeUndefined();
    await writeFile(join(folder, 'broken.jsonl'), '{"type":"not-a-session"}\n');
    await expect(list()).rejects.toMatchObject(MALFORMED);
    await expect(validatePiSessionJsonlDirectory({ cwd, agentDir })).rejects.toMatchObject(MALFORMED);
  });

  it('finds the last name wherever it is, and an empty one clears it', async () => {
    await writeFile(file, lines(header(), prompt('first prompt'), prompt('second'), renamed('Early'), ...replies(60)));
    expect(await list()).toEqual([{
      path: file, id: 'session-1', cwd, name: 'Early', firstMessage: 'first prompt',
      created: new Date('2026-01-01T00:00:00.000Z'), modified: (await stat(file)).mtime,
    }]);
    await appendFile(file, lines(...replies(2), renamed('Late')));
    expect(await list()).toMatchObject([{ name: 'Late', firstMessage: 'first prompt' }]);
    await appendFile(file, lines(renamed('  ')));
    expect((await list())[0]).not.toHaveProperty('name');
  });

  it('reads a line cut off mid-write once the rest arrives', async () => {
    const line = lines(renamed('Split'));
    await writeFile(file, lines(header(), prompt('first prompt')) + line.slice(0, 10));
    expect((await list())[0]).not.toHaveProperty('name');
    await appendFile(file, line.slice(10));
    expect(await list()).toMatchObject([{ name: 'Split' }]);
  });

  // The bytes changed behind its back show which ones it reads again.
  it('reads nothing of an unchanged file, and only what was added to a longer one', async () => {
    const at = new Date('2026-01-02T00:00:00.000Z');
    await writeFile(file, lines(header(), prompt('first prompt')));
    await utimes(file, at, at);
    await list();
    await writeFile(file, (await readFile(file, 'utf8')).replace('first', 'FIRST'));
    await utimes(file, at, at);
    expect(await list()).toMatchObject([{ firstMessage: 'first prompt' }]);
    await appendFile(file, lines(renamed('Added')));
    expect(await list()).toMatchObject([{ firstMessage: 'first prompt', name: 'Added' }]);
  });

  it('starts over with a shorter or replaced file, and forgets a deleted one', async () => {
    await writeFile(file, lines(header(), prompt('first prompt'), renamed('Old name'), ...replies(3)));
    await list();
    await writeFile(file, lines(header(), prompt('other prompt')));
    const [shorter] = await list();
    expect(shorter.firstMessage).toBe('other prompt');
    expect(shorter).not.toHaveProperty('name');
    await writeFile(join(folder, 'replacement.tmp'), lines(header(), prompt('third prompt'), renamed('New name'), ...replies(3)));
    await rename(join(folder, 'replacement.tmp'), file);
    expect(await list()).toMatchObject([{ firstMessage: 'third prompt', name: 'New name' }]);
    await rm(file);
    expect(await list()).toEqual([]);
    expect(cache.entries.size).toBe(0);
  });
});
