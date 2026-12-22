import { expect, test } from 'bun:test';

import { formatPiModelRef, hasLegacyUiModelDefaultsPatch, legacyUiModelDefaultsPatch } from './session-defaults';

const gpt = { providerId: 'openai', modelId: 'gpt-5' };
const mini = { providerId: 'openai', modelId: 'org/mini' };
const saved = { defaultModel: 'openai/gpt-5', smallModelUseDefault: false, smallModelOverride: 'openai/org/mini' };

test.each([
  ['are moved to the server', saved, {}, { defaultModel: gpt, smallModel: mini }],
  ['do not replace what the server has', saved, { defaultModel: mini }, { smallModel: mini }],
  ['leave out a small model that follows the default', { ...saved, smallModelUseDefault: true }, {}, { defaultModel: gpt }],
  ['leave out a name that is no model', { defaultModel: 'nopath' }, {}, {}],
  ['may not exist', null, {}, {}],
])('model defaults an older app saved %s', (_name, settings, current, patch) => {
  expect(legacyUiModelDefaultsPatch(settings, current)).toEqual(patch);
  expect(hasLegacyUiModelDefaultsPatch(patch)).toBe(Object.keys(patch).length > 0);
});

test('a model is written as provider/model', () => {
  expect([mini, { providerId: ' ', modelId: 'x' }, null].map(formatPiModelRef)).toEqual(['openai/org/mini', undefined, undefined]);
});
