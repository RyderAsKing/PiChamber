import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createPiSettingsStore } from './settings-store.js';
import { clampThinkingLevel, getSupportedThinkingLevels } from './thinking-levels.js';

describe('defaults for new sessions', () => {
  const model = { providerId: 'provider', modelId: 'model' };
  let root;
  let file;
  let store;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'pichamber-pi-settings-'));
    file = join(root, 'pi', 'settings.json');
    store = createPiSettingsStore({ file });
    await mkdir(join(root, 'pi'));
  });
  afterEach(() => rm(root, { recursive: true, force: true }));

  // Each step is a change and what is stored after it.
  it.each([
    ['models', [
      [{ defaultModel: model, smallModel: { providerId: ' provider ', modelId: 'small' } }, { defaultModel: model, smallModel: { providerId: 'provider', modelId: 'small' } }],
      [{ smallModel: null }, { defaultModel: model }],
      [{ defaultModel: null }, {}],
    ]],
    ['a thinking level, kept with the model it was picked for', [
      [{ defaultThinking: 'minimal' }, { defaultThinking: 'minimal' }],
      [{ defaultModel: model }, { defaultModel: model, defaultThinkingByModel: { 'provider/model': 'minimal' } }],
    ]],
    ['thinking levels per model, one at a time', [
      [{ defaultThinkingByModel: { 'provider/a': 'low', 'provider/b': 'high' } }, { defaultThinkingByModel: { 'provider/a': 'low', 'provider/b': 'high' } }],
      [{ defaultThinkingByModel: { 'provider/b': null, 'provider/c/d': 'max' } }, { defaultThinkingByModel: { 'provider/a': 'low', 'provider/c/d': 'max' } }],
      [{ defaultThinkingByModel: null }, {}],
    ]],
    ['a retry limit, zero included', [
      [{ defaultRetryLimit: 0 }, { defaultRetryLimit: 0 }],
      [{ defaultRetryLimit: 10 }, { defaultRetryLimit: 10 }],
    ]],
    ['the extension interface and title switch', [
      [{ extensionUi: 'dialogs', autoGenerateTitles: false }, { extensionUi: 'dialogs', autoGenerateTitles: false }],
      [{ extensionUi: 'terminal' }, { extensionUi: 'terminal', autoGenerateTitles: false }],
      [{ extensionUi: null, autoGenerateTitles: null }, {}],
    ]],
    ['nothing of a setting that was removed', [
      [{ walkthroughModel: model }, {}],
    ]],
  ])('keep %s', async (_case, steps) => {
    for (const [change, stored] of steps) {
      expect(await store.update(change)).toEqual({ version: 1, ...stored });
      expect(await store.read()).toEqual({ version: 1, ...stored });
      expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ version: 1, ...stored });
    }
  });

  it.each([
    { defaultModel: { providerId: 'provider' } },
    { defaultThinking: 'ultra' },
    { defaultThinkingByModel: { nopath: 'high' } },
    { defaultThinkingByModel: { 'provider/a': 'ultra' } },
    { defaultRetryLimit: -1 },
    { defaultRetryLimit: 11 },
    { defaultRetryLimit: 2.5 },
    { extensionUi: 'tui' },
    { autoGenerateTitles: 'yes' },
    [],
  ])('refuse %j and stay as they were', async (change) => {
    const before = await store.update({ defaultThinkingByModel: { 'provider/a': 'low' }, defaultRetryLimit: 3 });
    await expect(store.update(change)).rejects.toMatchObject({ code: 'PI_SETTINGS_INVALID' });
    expect(await store.read()).toEqual(before);
  });

  it('read an older file, and report a broken one instead of starting over', async () => {
    await writeFile(file, JSON.stringify({ version: 1, defaultModel: model, defaultThinking: 'max', walkthroughModel: model }));
    expect(await store.read()).toEqual({ version: 1, defaultModel: model, defaultThinkingByModel: { 'provider/model': 'max' } });
    await writeFile(file, '{not json');
    await expect(store.read()).rejects.toMatchObject({ code: 'PI_SETTINGS_INVALID' });
    await expect(store.update({ defaultRetryLimit: 1 })).rejects.toMatchObject({ code: 'PI_SETTINGS_INVALID' });
    expect(await readFile(file, 'utf8')).toBe('{not json');
  });
});

describe('thinking levels', () => {
  it.each([
    ['a model that does not reason', {}, ['off']],
    ['one that does', { reasoning: true }, ['off', 'minimal', 'low', 'medium', 'high']],
    ['one that hides and adds some', { reasoning: true, thinkingLevelMap: { low: 'l', high: null, xhigh: 'x' } }, ['off', 'minimal', 'low', 'medium', 'xhigh']],
  ])('of %s', (_case, model, levels) => {
    expect(getSupportedThinkingLevels(model)).toEqual(levels);
  });

  it.each([
    [['low', 'medium'], 'low', 'low'],
    [['off', 'high', 'xhigh'], 'low', 'high'],
    [['off', 'minimal', 'low', 'medium'], 'high', 'medium'],
    [['off', 'minimal'], 'bogus', 'off'],
  ])('among %j, %s becomes %s', (supported, requested, level) => {
    expect(clampThinkingLevel(supported, requested)).toBe(level);
  });
});
