import express from 'express';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, test, vi } from 'vitest';

import { afterTest, request, serve } from '../http.test-kit.js';
import { createFeaturedSource } from './featured.js';
import { createNpmRegistry } from './npm-registry.js';
import { registerMarketplaceRoutes } from './routes.js';
import { createMarketplaceService } from './service.js';

const HOUR = 60 * 60 * 1000;
const MINUTE = 60 * 1000;

let warn;
beforeEach(() => {
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  afterTest(() => warn.mockRestore());
});

const pkg = (name, fields = {}) => ({ name, version: '1.0.0', description: `The ${name} package`, keywords: ['pi-package'], ...fields });
const list = (fields = {}) => ({ version: 1, updated: '2026-01-01', featured: [], hidden: [], ...fields });

/**
 * A made-up npm, which also serves the remote featured list. Like npm, a
 * search ranks by the text but returns every package with the keyword.
 * `answer` replaces what npm says.
 */
const startNpm = async (packages) => {
  const npm = { packages, downloads: {}, remoteList: null, requests: [], answer: null };
  const app = express();
  app.use((req, res, next) => {
    npm.requests.push(decodeURIComponent(req.originalUrl));
    npm.userAgent = req.get('user-agent');
    if (npm.answer) npm.answer(req, res);
    else next();
  });
  app.get('/featured.json', (_req, res) => (npm.remoteList ? res.json(npm.remoteList) : res.sendStatus(503)));
  app.get('/-/v1/search', ({ query }, res) => {
    const words = query.text.split(' ');
    const keyword = words.pop().replace('keywords:', '');
    const text = words.join(' ');
    const hits = npm.packages.filter((entry) => entry.keywords.includes(keyword))
      .sort((a, b) => Number(b.name.includes(text)) - Number(a.name.includes(text)));
    const from = Number(query.from);
    res.json({
      total: hits.length,
      objects: hits.slice(from, from + Number(query.size)).map((entry) => ({ package: entry, downloads: { weekly: npm.downloads[entry.name] } })),
    });
  });
  app.get('/downloads/point/last-week/*name', ({ params }, res) => {
    const downloads = npm.downloads[params.name.join('/')];
    if (downloads === undefined) res.sendStatus(404);
    else res.json({ downloads });
  });
  app.get('/:name/latest', ({ params }, res) => {
    const found = npm.packages.find(({ name }) => name === params.name);
    if (found) res.json(found);
    else res.sendStatus(404);
  });
  npm.url = await serve(app);
  return npm;
};

/** The marketplace routes, reading the made-up npm. */
const startMarketplace = async ({ packages = [], builtin = list(), remote = false, bundled = [], cache, timeoutMs, offline = false } = {}) => {
  const npm = await startNpm(packages);
  const folder = await mkdtemp(join(tmpdir(), 'pichamber-marketplace-'));
  afterTest(() => rm(folder, { recursive: true, force: true, maxRetries: 3 }));
  const builtinPath = join(folder, 'builtin.json');
  const cachePath = join(folder, 'data', 'featured.json');
  await writeFile(builtinPath, JSON.stringify(builtin));
  if (cache) await writeFile(join(folder, 'cache.json'), cache);
  const clock = { now: Date.parse('2026-06-01') };
  const now = () => clock.now;
  const open = async () => {
    const app = express();
    const featuredSource = createFeaturedSource({
      builtinPath,
      cachePath: cache ? join(folder, 'cache.json') : cachePath,
      remoteUrl: remote && !offline ? `${npm.url}/featured.json` : null,
      now,
    });
    registerMarketplaceRoutes(app, {
      service: createMarketplaceService({
        registry: createNpmRegistry({ registryUrl: npm.url, downloadsUrl: npm.url, timeoutMs }),
        featuredSource,
        bundledPackageNames: async () => bundled,
        now,
        offline,
      }),
    });
    const base = await serve(app);
    return async (path) => {
      const { status, body } = await request(`${base}/api/pi/marketplace${path}`);
      return { status, body };
    };
  };
  const get = await open();
  return {
    npm,
    get,
    clock,
    /** The same data folder after a server restart. */
    restart: open,
    savedList: async () => JSON.parse(await readFile(cachePath, 'utf8')),
    names: async (path) => (await get(path)).body.packages.map(({ name }) => name),
    detail: async (name = 'pi-lens') => (await get(`/package?name=${name}`)).body,
  };
};
const failure = (status, code) => ({ status, body: { error: { code } } });
const INVALID = failure(400, 'INVALID_MARKETPLACE_REQUEST');
const NOT_FOUND = failure(404, 'MARKETPLACE_PACKAGE_NOT_FOUND');
const UNAVAILABLE = failure(502, 'MARKETPLACE_UNAVAILABLE');

describe('search', () => {
  test('without a query every Pi package is listed, page by page', async () => {
    const packages = Array.from({ length: 45 }, (_, index) => pkg(`pi-${index}`));
    const { get, npm } = await startMarketplace({ packages });
    const pages = [];
    for (let from = 0; from !== null; from = pages.at(-1).nextFrom) pages.push((await get(`/search?from=${from}`)).body);
    expect(pages.map(({ total, nextFrom }) => [total, nextFrom])).toEqual([[45, 20], [45, 40], [45, null]]);
    expect(pages.flatMap((page) => page.packages.map(({ name }) => name))).toEqual(packages.map(({ name }) => name));
    expect(npm.userAgent).toBe('PiChamber');
  });

  test('a query keeps only what matches, and stops where npm starts padding', async () => {
    const lenses = Array.from({ length: 19 }, (_, index) => pkg(`pi-lens-${index}`));
    const { get } = await startMarketplace({ packages: [...lenses, ...Array.from({ length: 30 }, (_, index) => pkg(`pi-other-${index}`))] });
    const { body } = await get('/search?q=lens');
    expect(body.packages).toHaveLength(19);
    expect(body.nextFrom).toBeNull();
    expect(body).not.toHaveProperty('total');
  });

  test.each([
    ['keywords:other%20lens', 'lens'],
    ['le%00ns%20%20x', 'le ns x'],
    [`${'x'.repeat(120)}`, 'x'.repeat(100)],
  ])('the query %s reaches npm as plain text', async (query, text) => {
    const { get, npm } = await startMarketplace();
    await get(`/search?q=${query}`);
    expect(new URL(npm.requests[0], npm.url).searchParams.get('text')).toBe(`${text} keywords:pi-package`);
  });

  test('hidden and bundled packages, badly named ones, and ones without the right keywords, never show', async () => {
    const both = ['pi-package', 'pichamber'];
    const { names } = await startMarketplace({
      packages: [pkg('pi-good'), pkg('pi-ready', { keywords: both }), pkg('evil', { keywords: both }), pkg('own', { keywords: both }),
        pkg('claims-only', { keywords: ['pichamber'] }), pkg('../escape')],
      builtin: list({ hidden: ['evil'] }),
      bundled: ['own'],
    });
    expect(await names('/search')).toEqual(['pi-good', 'pi-ready']);
    expect(await names('/search?pichamber=1')).toEqual(['pi-ready']);
  });

  test('an answer is kept for five minutes, a failure not at all', async () => {
    const { get, npm, clock } = await startMarketplace({ packages: [pkg('pi-good')] });
    npm.answer = (_req, res) => res.sendStatus(500);
    expect(await get('/search')).toEqual(UNAVAILABLE);
    npm.answer = null;
    const [first, second] = await Promise.all([get('/search'), get('/search')]);
    expect(first).toEqual(second);
    clock.now += 4 * MINUTE;
    await get('/search');
    expect(npm.requests).toHaveLength(2);
    clock.now += 2 * MINUTE;
    await get('/search');
    expect(npm.requests).toHaveLength(3);
  });
});

test.each([
  '/search?from=abc', '/search?from=1.5', '/search?from=-1', '/search?pichamber=yes', `/search?q=${'x'.repeat(501)}`,
  '/package', '/package?name=Uppercase', '/package?name=../x', '/package?name=foo@1.0.0', '/package?name=npm:foo', `/package?name=${'a'.repeat(215)}`,
  '/versions', '/versions?names=Bad%20Name', `/versions?names=${Array.from({ length: 51 }, (_, index) => `pi-${index}`)}`,
])('%s is refused without asking npm', async (path) => {
  const { get, npm } = await startMarketplace();
  expect(await get(path)).toEqual(INVALID);
  expect(npm.requests).toEqual([]);
});

describe('a package', () => {
  test('its page shows what the manifest says', async () => {
    const { get, npm } = await startMarketplace({
      packages: [pkg('@scope/lens', {
        version: '1.2.3',
        license: 'MIT',
        date: '2026-02-03',
        keywords: ['pi-package', 'PiChamber', 'pichamber'],
        maintainers: [{ username: 'alice' }],
        publisher: { username: 'GitHub Actions' },
        repository: { url: 'git+https://github.com/alice/lens.git' },
        homepage: 'https://lens.example.com',
        pi: { skills: ['./s'], extensions: ['./e.js'], themes: [] },
        pichamber: { apiVersion: 1 },
        readme: 'left out',
      })],
    });
    npm.downloads['@scope/lens'] = 42;
    expect(await get('/package?name=@scope/lens')).toEqual({
      status: 200,
      body: {
        name: '@scope/lens',
        version: '1.2.3',
        description: 'The @scope/lens package',
        keywords: ['pi-package', 'pichamber'],
        publisher: 'alice',
        date: '2026-02-03T00:00:00.000Z',
        weeklyDownloads: 42,
        license: 'MIT',
        contains: ['extensions', 'skills'],
        pichamber: true,
        pichamberKeyword: true,
        isPiPackage: true,
        links: {
          npm: 'https://www.npmjs.com/package/@scope/lens',
          repository: 'https://github.com/alice/lens',
          homepage: 'https://lens.example.com/',
        },
      },
    });
  });

  test.each([
    ['github:alice/lens', 'https://github.com/alice/lens'],
    ['git://example.com/lens', 'https://example.com/lens'],
    ['https://someone:hunter2@example.com/lens', 'https://example.com/lens'],
    ['javascript:alert(1)', undefined],
    ['file:///etc/passwd', undefined],
    ['not a url', undefined],
    [`https://example.com/${'x'.repeat(500)}`, undefined],
  ])('its repository %s is linked as %s', async (repository, link) => {
    const { detail } = await startMarketplace({ packages: [pkg('pi-lens', { repository })] });
    expect((await detail()).links.repository).toBe(link);
  });

  test.each([
    ['description', { description: 'a\u0000\u0001b\nc' }, 'a b c'],
    ['description', { description: 'x'.repeat(500) }, `${'x'.repeat(299)}…`],
    ['license', { license: 'MIT; rm -rf' }, undefined],
    ['version', { version: '1.0.0 <b>' }, undefined],
    ['publisher', { publisher: { username: 'GitHub Actions' } }, undefined],
    ['pichamber', { pichamber: { apiVersion: '1' } }, false],
    ['pichamber', { pichamber: true, keywords: ['pichamber'] }, false],
  ])('its %s is checked before it is shown: %j', async (field, manifest, shown) => {
    const { detail } = await startMarketplace({ packages: [pkg('pi-lens', manifest)] });
    expect((await detail())[field]).toEqual(shown);
  });

  test('a hidden, bundled or missing one is not found', async () => {
    const { get } = await startMarketplace({ packages: [pkg('evil'), pkg('own')], builtin: list({ hidden: ['evil'] }), bundled: ['own'] });
    for (const name of ['evil', 'own', 'missing']) expect(await get(`/package?name=${name}`)).toEqual(NOT_FOUND);
  });

  test.each([
    ['fails', (_req, res) => res.sendStatus(500)],
    ['hangs up', (req) => req.socket.destroy()],
    ['never answers', () => {}],
    ['sends broken JSON', (_req, res) => res.send('{oops')],
    ['answers about another package', (_req, res) => res.json(pkg('other'))],
    ['announces too much', (_req, res) => res.json(pkg('pi-lens', { readme: 'x'.repeat(600 * 1024) }))],
    ['sends too much', (_req, res) => {
      res.write('"');
      res.end(`${'x'.repeat(600 * 1024)}"`);
    }],
  ])('npm that %s is an error, not an empty answer', async (_case, answer) => {
    const { get, npm } = await startMarketplace({ timeoutMs: 300 });
    npm.answer = answer;
    expect(await get('/package?name=pi-lens')).toEqual(UNAVAILABLE);
  });
});

test('update checks answer the latest versions and leave out what npm does not know', async () => {
  const { get } = await startMarketplace({ packages: [pkg('pi-a', { version: '3.1.0' }), pkg('@scope/b')] });
  expect(await get('/versions?names=pi-a,gone,@scope/b,pi-a')).toEqual({ status: 200, body: { versions: { 'pi-a': '3.1.0', '@scope/b': '1.0.0' } } });
  expect((await get('/versions?names=')).body).toEqual({ versions: {} });
});

describe('featured packages', () => {
  test('they keep their order and notes, also when npm cannot answer for one', async () => {
    const { get } = await startMarketplace({
      packages: [pkg('pi-a', { version: '2.0.0' })],
      builtin: list({ featured: [{ name: 'gone', note: 'Gone' }, { name: 'pi-a', note: 'First' }, { name: 'own' }] }),
      bundled: ['own'],
    });
    const { body } = await get('/featured');
    expect(body).toMatchObject({ updated: '2026-01-01', source: 'builtin' });
    expect(body.packages).toMatchObject([{ name: 'gone', note: 'Gone', unavailable: true }, { name: 'pi-a', version: '2.0.0', note: 'First' }]);
    expect(body.packages[1]).not.toHaveProperty('unavailable');
  });

  test('a list\'s bad, repeated, hidden and extra entries are skipped', async () => {
    const many = Array.from({ length: 30 }, (_, index) => ({ name: `pi-${index}` }));
    const { get } = await startMarketplace({
      builtin: list({
        featured: [{ name: 'pi-0', note: 'x'.repeat(121) }, { name: 'Bad Name' }, { name: '../x' }, 'text', { name: 'evil' }, ...many],
        hidden: ['evil', 'Bad Name'],
      }),
    });
    const { packages } = (await get('/featured')).body;
    expect(packages.map(({ name }) => name)).toEqual(many.slice(0, 24).map(({ name }) => name));
    expect(packages[0]).not.toHaveProperty('note');
  });

  test.each([
    ['another version', list({ version: 2 })],
    ['no real date', list({ updated: 'soon' })],
    ['no date in our form', list({ updated: '2026/01/01' })],
    ['no list', null],
  ])('a list with %s is not used', async (_case, builtin) => {
    const { get } = await startMarketplace({ builtin });
    expect((await get('/featured')).body).toEqual({ packages: [], updated: null, source: 'builtin' });
    expect(warn).toHaveBeenCalledWith('[marketplace] the built-in featured list is unreadable');
  });

  const updatedAndSource = async (get) => {
    const { updated, source } = (await get('/featured')).body;
    return [updated, source];
  };

  test('the repository\'s newer list is fetched in the background, kept, and refreshed every six hours', async () => {
    const { get, npm, clock, savedList, restart } = await startMarketplace({ remote: true });
    npm.remoteList = list({ updated: '2026-02-01' });
    expect(await updatedAndSource(get)).toEqual(['2026-01-01', 'builtin']);
    await vi.waitFor(async () => expect((await savedList()).list.updated).toBe('2026-02-01'));
    expect(await updatedAndSource(get)).toEqual(['2026-02-01', 'remote']);
    // After a restart the kept copy answers, with no new request.
    const again = await restart();
    expect(await updatedAndSource(again)).toEqual(['2026-02-01', 'remote']);
    expect(npm.requests).toEqual(['/featured.json']);
    npm.remoteList = list({ updated: '2026-03-01' });
    clock.now += 6 * HOUR + MINUTE;
    await again('/featured');
    await vi.waitFor(async () => expect(await updatedAndSource(again)).toEqual(['2026-03-01', 'remote']));
  });

  test.each([
    ['the same day', '2026-01-01', 'remote'],
    ['an older day', '2025-01-01', 'builtin'],
  ])('a fetched list from %s: %s is answered from the %s copy', async (_case, updated, source) => {
    const { get, npm, savedList } = await startMarketplace({ remote: true });
    npm.remoteList = list({ updated });
    await get('/featured');
    await vi.waitFor(savedList);
    expect(await updatedAndSource(get)).toEqual(['2026-01-01', source]);
  });

  test.each([
    ['cannot be fetched', null],
    ['is malformed', { version: 9 }],
    ['is too large', list({ updated: '2026-02-01', padding: 'x'.repeat(70 * 1024) })],
  ])('a list that %s changes nothing and is tried again ten minutes later', async (_case, remoteList) => {
    const { get, npm, clock } = await startMarketplace({ remote: true });
    npm.remoteList = remoteList;
    await get('/featured');
    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith('[marketplace] could not refresh the featured list', expect.any(String)));
    clock.now += 9 * MINUTE;
    expect(await updatedAndSource(get)).toEqual(['2026-01-01', 'builtin']);
    expect(npm.requests).toHaveLength(1);
    clock.now += 2 * MINUTE;
    await get('/featured');
    await vi.waitFor(() => expect(npm.requests).toHaveLength(2));
  });

  test('a broken kept copy is ignored', async () => {
    const { get } = await startMarketplace({ cache: '{broken' });
    expect(await updatedAndSource(get)).toEqual(['2026-01-01', 'builtin']);
  });
});

describe('offline mode', () => {
  test('fails closed with 503 MARKETPLACE_OFFLINE without contacting npm or logging a warning', async () => {
    const { get, npm } = await startMarketplace({
      offline: true,
      remote: true,
      builtin: list({ featured: [{ name: 'pi-first', note: 'Pick' }, { name: 'evil-pkg', note: 'Hidden' }], hidden: ['evil-pkg'] }),
    });

    expect(await get('/search?q=lens')).toEqual({ status: 503, body: { error: { code: 'MARKETPLACE_OFFLINE' } } });
    expect(await get('/package?name=pi-first')).toEqual({ status: 503, body: { error: { code: 'MARKETPLACE_OFFLINE' } } });
    expect(await get('/versions?names=pi-first')).toEqual({ status: 503, body: { error: { code: 'MARKETPLACE_OFFLINE' } } });
    expect(await get('/featured')).toEqual({
      status: 200,
      body: {
        packages: [{
          name: 'pi-first',
          keywords: [],
          pichamberKeyword: false,
          links: { npm: 'https://www.npmjs.com/package/pi-first' },
          note: 'Pick',
          unavailable: true,
        }],
        updated: '2026-01-01',
        source: 'builtin',
        offline: true,
      },
    });
    expect(npm.requests).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });
});
