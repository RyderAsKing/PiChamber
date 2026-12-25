import express from 'express';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, expect, test } from 'vitest';

import { afterTest, serve } from '../http.test-kit.js';
import { registerWallpaperRoutes } from './routes.js';
import { createWallpaperImageStore } from './store.js';

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('rest of a png')]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('jpeg body')]);
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0, 0, 0, 0]), Buffer.from('WEBPVP8 ')]);

let dataDir;
let url;
beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'pc-wallpaper-'));
  afterTest(() => rm(dataDir, { recursive: true, force: true }));
  const app = express();
  // The server parses JSON bodies for every route; an image must pass through.
  app.use(express.json());
  registerWallpaperRoutes(app, { express, store: createWallpaperImageStore({ dataDir }) });
  url = `${await serve(app)}/api/wallpaper-image`;
});

const save = (body, type = 'image/png') => fetch(url, { method: 'PUT', headers: { 'content-type': type }, body });
const shownType = async () => {
  const answer = await fetch(url);
  await answer.arrayBuffer();
  return answer.ok ? answer.headers.get('content-type') : answer.status;
};

test.each([['image/png', PNG], ['image/jpeg', JPEG], ['image/webp', WEBP]])('a %s is known by its bytes, not its header', async (type, picture) => {
  const saved = await (await save(picture, 'text/html')).json();
  expect(saved).toEqual({ type, version: expect.stringMatching(/^[0-9a-f]{16}$/) });
  const answer = await fetch(url);
  expect(Object.fromEntries(answer.headers)).toMatchObject({
    'content-type': type,
    'cache-control': 'private, no-cache',
    etag: `"${saved.version}"`,
    'x-wallpaper-version': saved.version,
    'x-content-type-options': 'nosniff',
  });
  expect(Buffer.from(await answer.arrayBuffer())).toEqual(picture);
});

test.each([
  ['an SVG', '<svg onload="alert(1)"/>', 415],
  ['a GIF', 'GIF89a', 415],
  ['nothing', '', 415],
  ['too much', Buffer.concat([PNG, Buffer.alloc(8 * 1024 * 1024)]), 413],
])('refuses %s and keeps the picture it had', async (_case, body, status) => {
  await save(JPEG);
  expect((await save(body)).status).toBe(status);
  expect(await shownType()).toBe('image/jpeg');
});

test('a removed picture is gone, and removing it again is fine', async () => {
  await save(PNG);
  for (let time = 0; time < 2; time += 1) {
    expect((await fetch(url, { method: 'DELETE' })).status).toBe(204);
    expect(await shownType()).toBe(404);
  }
});

test.each([
  ['picture', 'image', JPEG],
  ['record', 'image.json', '{not json'],
  ['record', 'image.json', JSON.stringify({ version: '../x', type: 'text/html' })],
])('a damaged %s reads as no picture', async (_case, file, content) => {
  await save(PNG);
  await writeFile(join(dataDir, 'wallpaper', file), content);
  expect(await shownType()).toBe(404);
});
