import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, expect, it } from 'vitest';

import { resolveEffectiveRetryLimit } from './session-retry-limits.js';

let dataDir;
const saveSettings = (text) => {
  dataDir = mkdtempSync(join(tmpdir(), 'pichamber-retry-'));
  mkdirSync(join(dataDir, 'pi'));
  if (text !== undefined) writeFileSync(join(dataDir, 'pi', 'settings.json'), text);
};
afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

it.each([
  ['the session\'s own limit', 7, '{"defaultRetryLimit":2}', 7],
  ['the saved default', undefined, '{"defaultRetryLimit":9}', 9],
  ['Pi\'s own with no settings file', undefined, undefined, undefined],
  ['Pi\'s own with no default saved', undefined, '{"version":1}', undefined],
  ['Pi\'s own with a cleared default', undefined, '{"defaultRetryLimit":null}', undefined],
])('uses %s', async (_case, payloadRetryLimit, saved, limit) => {
  saveSettings(saved);
  expect(await resolveEffectiveRetryLimit({ payloadRetryLimit, dataDir })).toBe(limit);
});

it.each([-1, 11, 2.5, 'five'])('refuses %j, asked for or saved', async (limit) => {
  saveSettings(JSON.stringify({ defaultRetryLimit: limit }));
  await expect(resolveEffectiveRetryLimit({ dataDir })).rejects.toThrow('between 0 and 10');
  await expect(resolveEffectiveRetryLimit({ payloadRetryLimit: limit, dataDir })).rejects.toThrow('between 0 and 10');
});

it('fails on a settings file that is not JSON', async () => {
  saveSettings('{ not json');
  await expect(resolveEffectiveRetryLimit({ dataDir })).rejects.toThrow(SyntaxError);
});
