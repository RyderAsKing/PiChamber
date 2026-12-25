import { deferred, setGlobal, settle } from '@/test-kit/page';
import { pass } from '@/test-kit/clock';
import { beforeEach, expect, test } from 'bun:test';
import { getFilesystemHome, getFilesystemHomeState, pickLocalDirectory, resetFilesystemCaches, searchFiles } from './fsApi';
import { switchRuntimeEndpoint } from './runtime-switch';

let asked: string[];
let answer: () => Response | Promise<Response>;
const homeIs = (home: string | null, pichamberDataDir?: string) => { answer = () => Response.json({ home, pichamberDataDir }); };
const breaks = () => { answer = () => new Response(null, { status: 500 }); };

beforeEach(() => {
  resetFilesystemCaches();
  asked = [];
  homeIs('/home/me', '/data');
  setGlobal('fetch', async (url: string) => {
    asked.push(decodeURIComponent(String(url)));
    return answer();
  });
});

test('startup asks for the home once, with the data folder in the same answer', async () => {
  expect(await Promise.all([getFilesystemHome(), getFilesystemHome()])).toEqual(['/home/me', '/home/me']);
  expect(await getFilesystemHomeState()).toEqual({ home: '/home/me', pichamberDataDir: '/data' });
  expect(asked).toHaveLength(1);
});

test('no answer, or one without a home, is asked for again', async () => {
  breaks();
  expect(await getFilesystemHome()).toBeNull();
  homeIs(null);
  expect(await getFilesystemHome()).toBeNull();
  homeIs('/home/me');
  expect(await getFilesystemHome()).toBe('/home/me');
  expect(asked).toHaveLength(3);
});

test('a fresh read leaves the shared answer alone', async () => {
  await getFilesystemHome();
  homeIs('/home/other');
  expect(await getFilesystemHome({ fresh: true })).toBe('/home/other');
  breaks();
  expect(await getFilesystemHome({ fresh: true })).toBeNull();
  expect(await getFilesystemHome()).toBe('/home/me');
});

test('each server has its own home and searches, forgotten on the way out', async () => {
  await getFilesystemHome();
  switchRuntimeEndpoint({ apiBaseUrl: 'https://other.example', clientToken: null });
  homeIs('/home/other');
  expect(await getFilesystemHome()).toBe('/home/other');
  resetFilesystemCaches();
  homeIs('/home/new');
  expect(await getFilesystemHome()).toBe('/home/new');
});

const search = (text: string, directory = '/repo') =>
  searchFiles(text, { directory, limit: 10, includeHidden: false, respectGitignore: true, type: 'file' });
const finds = (name: string) => { answer = () => Response.json({ files: [{ name, path: `/repo/${name}`, relativePath: name }] }); };

test('the same search is asked once in half a minute, a failed one again at once', async () => {
  breaks();
  await expect(search('a')).rejects.toThrow('File search failed');
  finds('a.ts');
  expect((await search('a')).map(({ name }) => name)).toEqual(['a.ts']);
  finds('b.ts');
  expect((await search(' a '))[0].name).toBe('a.ts');
  expect((await search('a', '/elsewhere'))[0].name).toBe('b.ts');
  await pass(31_000);
  expect((await search('a'))[0].name).toBe('b.ts');
  expect(asked).toHaveLength(4);
  expect(asked[1]).toContain('directory=/repo&limit=10&includeHidden=false&respectGitignore=true&type=file&query=a');
});

test('a search from before the caches were cleared does not come back', async () => {
  const slow = deferred<Response>();
  answer = () => slow.promise;
  const before = search('a');
  resetFilesystemCaches();
  finds('new.ts');
  await search('a');
  await settle(() => slow.resolve(new Response(null, { status: 500 })));
  await expect(before).rejects.toThrow();
  expect((await search('a'))[0].name).toBe('new.ts');
  expect(asked).toHaveLength(2);
});

test.each([
  ['a folder', { path: ' /srv/app ' }, 200, '/srv/app'],
  ['nothing', { cancelled: true }, 200, null],
  ['no dialog there', { error: 'No screen' }, 501, 'No screen'],
  ['an empty answer', {}, 200, 'Failed to select directory.'],
])('the server’s folder dialog: %s', async (_, body, status, result) => {
  answer = () => Response.json(body, { status });
  expect(await pickLocalDirectory('/srv').catch((error: Error) => error.message)).toBe(result);
});
