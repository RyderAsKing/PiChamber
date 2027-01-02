import { afterEach, beforeEach, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createPiModelConfigStore } from './model-config-store.js';

const ENDPOINT = { baseUrl: 'https://api.example.test/v1', api: 'openai-completions' };
const INVALID = { code: 'PI_MODEL_CONFIG_INVALID' };
const custom = (models, extra) => ({ name: 'Custom', ...ENDPOINT, models, ...extra });
const edit = (models, extra) => ({ providerId: 'custom', label: 'Custom', ...ENDPOINT, models, ...extra });

let root;
let file;
let store;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'pichamber-pi-models-'));
  file = join(root, 'models.json');
  store = createPiModelConfigStore({ file });
});
afterEach(() => rm(root, { recursive: true, force: true }));

const save = (providers) => writeFile(file, JSON.stringify({ providers }));
const saved = async () => JSON.parse(await readFile(file, 'utf8')).providers;

it('saves a provider for this user only, and never shows its key reference or headers', async () => {
  await save({ builtin: { baseUrl: 'https://proxy.test', api: 'openai-completions' } });
  const model = {
    id: 'model-1', name: 'Model 1', reasoning: true, thinkingLevelMap: { high: 'high-effort' },
    input: ['text', 'image'], contextWindow: 128_000, maxTokens: 8_192,
  };
  const answer = await store.update(edit([model], { headers: { 'X-Client': 'PiChamber' }, apiKeyReference: '{env:CUSTOM_API_KEY}' }));
  const { name, reasoning, ...shown } = model;
  const shownProvider = { providerId: 'custom', label: 'Custom', ...ENDPOINT, models: [{ ...shown, providerId: 'custom', label: name, supportsThinking: reasoning }] };
  expect(answer).toEqual(shownProvider);
  expect(await store.get('custom')).toEqual(shownProvider);
  expect(await store.get('missing')).toBeNull();
  expect(await saved()).toEqual({
    builtin: { baseUrl: 'https://proxy.test', api: 'openai-completions' },
    custom: custom([model], { headers: { 'X-Client': 'PiChamber' }, apiKey: '{env:CUSTOM_API_KEY}' }),
  });
  expect((await stat(file)).mode & 0o777).toBe(0o600);
});

it('keeps what the editor does not show when a provider is edited', async () => {
  const hidden = {
    api: 'openai-responses', baseUrl: 'https://override.test', headers: { 'X-Hidden': 'value' }, compat: { supportsStrictMode: true },
    cost: { input: 1 }, samplingParams: { temperature: 0.2 }, customMetadata: true,
  };
  // A decision model may share the id of a chat model.
  const decision = { type: 'classifier', id: 'model-1', api: 'typesafe-system-one' };
  // Written by hand and not finished. The editor cannot show it, so it must not delete it.
  const unfinished = { type: 'image', name: 'No id yet' };
  await save({ custom: custom([{ id: 'model-1', name: 'Old', maxTokens: 4096, reasoning: true, ...hidden }, decision, { id: 'gone' }, unfinished], { apiKey: '{env:KEPT}', customMetadata: true }) });
  expect((await store.get('custom')).models.map(({ id }) => id)).toEqual(['model-1', 'gone']);
  const answer = await store.update(edit([{ id: 'model-1', name: 'Edited', maxTokens: 8192 }]));
  expect((await saved()).custom).toEqual(custom([{ id: 'model-1', name: 'Edited', maxTokens: 8192, ...hidden }, decision, unfinished], { apiKey: '{env:KEPT}', customMetadata: true }));
  expect(JSON.stringify(answer)).not.toMatch(/X-Hidden|KEPT|classifier|No id yet/);
});

it('adds a model to a provider, once, also when two adds race', async () => {
  const first = { id: 'model-1', name: 'Model 1', cost: { input: 1 } };
  await save({ custom: custom([first], { customMetadata: true }), other: custom([{ id: 'other' }]), bare: { ...custom([]), models: undefined } });
  const add = (id) => store.addModel({ providerId: 'custom', model: { id, name: ' Model 2 ', contextWindow: 32_000 } });
  const [added, again] = await Promise.allSettled([add(' model-2 '), add('model-2')]);
  expect(added.value).toMatchObject({ providerId: 'custom', models: [{ id: 'model-1' }, { id: 'model-2', label: 'Model 2' }] });
  expect(again.reason).toMatchObject({ code: 'PI_MODEL_DUPLICATE' });
  await store.addModel({ providerId: 'bare', model: { id: 'model-1' } });
  expect(await saved()).toEqual({
    custom: custom([first, { id: 'model-2', name: 'Model 2', contextWindow: 32_000 }], { customMetadata: true }),
    other: custom([{ id: 'other' }]),
    bare: custom([{ id: 'model-1' }]),
  });
});

it('adds the first model of a provider only with the provider\'s details', async () => {
  const model = { id: 'm1', name: 'M1', reasoning: true };
  await expect(store.addModel({ providerId: 'custom', model })).rejects.toMatchObject(INVALID);
  const seed = { label: 'Custom', baseUrl: 'https://api.example.test/v1', api: 'openai-responses' };
  for (const bad of [{ label: ' ' }, { baseUrl: 'file:///etc' }, { api: 'made-up' }]) {
    await expect(store.addModel({ providerId: 'custom', model, seed: { ...seed, ...bad } })).rejects.toMatchObject(INVALID);
  }
  await store.addModel({ providerId: 'custom', model, seed });
  expect(await saved()).toEqual({ custom: custom([model], { api: 'openai-responses' }) });
});

it.each([
  { id: '' }, { id: 'm', name: ' ' }, { id: 'm', contextWindow: 0 }, { id: 'm', maxTokens: -1 }, { id: 'm', reasoning: 'yes' },
  { id: 'm', input: [] }, { id: 'm', input: ['audio'] }, { id: 'm', input: ['text', 'text'] },
  { id: 'm', thinkingLevelMap: { ultra: 'x' } }, { id: 'm', thinkingLevelMap: { low: 42 } }, { id: 'm', thinkingLevelMap: null },
])('refuses the model %j', async (model) => {
  await save({ custom: custom([]) });
  await expect(store.addModel({ providerId: 'custom', model })).rejects.toMatchObject(INVALID);
  await expect(store.update(edit([model]))).rejects.toMatchObject(INVALID);
  expect(await saved()).toEqual({ custom: custom([]) });
});

it.each([
  { providerId: '../up' }, { label: '' }, { baseUrl: 'ftp://host' }, { api: 'made-up' }, { models: [] }, { models: [{ id: 'm' }, { id: 'm' }] },
  // Only a reference to an environment variable: a key never enters the file.
  { apiKeyReference: 'made-up-literal-key' },
  { headers: { 'X-Client': 1 } }, { headers: JSON.parse('{"__proto__":"x"}') },
])('refuses a provider with %j', async (bad) => {
  await save({});
  await expect(store.update(edit([{ id: 'm' }], bad))).rejects.toMatchObject(INVALID);
  expect(await saved()).toEqual({});
});

it('reads a file with comments, and reports one it cannot read', async () => {
  await writeFile(file, '{ // note\n "providers": { /* mine */ "custom": { "baseUrl": "https://a.test//x", "models": [{ "id": "m" }] } } }');
  expect(await store.get('custom')).toEqual({ providerId: 'custom', baseUrl: 'https://a.test//x', models: [{ id: 'm', providerId: 'custom' }] });
  for (const broken of ['{ invalid', '{}']) {
    await writeFile(file, broken);
    await expect(store.get('custom')).rejects.toMatchObject(INVALID);
    await expect(store.addModel({ providerId: 'custom', model: { id: 'm' } })).rejects.toMatchObject(INVALID);
    expect(await readFile(file, 'utf8')).toBe(broken);
  }
  await save({ custom: { models: [] } });
  await expect(store.addModel({ providerId: 'custom', model: { id: 'm' } })).rejects.toMatchObject(INVALID);
});
