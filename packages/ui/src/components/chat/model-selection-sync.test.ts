import { expect, test } from 'bun:test';
import { replacesComposerSelection } from './model-selection-sync';

type Selection = Parameters<typeof replacesComposerSelection>[0]['composer'];
/** `a high` is model a, thinking high. */
const pick = (text: string) => {
  const [modelId, thinking] = text.split(' ');
  return { providerId: 'p', modelId, thinking } as Selection;
};

test.each<[string, session: string, before: string, composer: string, replaces: boolean, byExtension?: boolean]>([
  ['a changed model is taken over', 'b high', 'a high', 'a high', true],
  ['a changed thinking level is taken over', 'a max', 'a xhigh', 'a low', true],
  ['nothing new leaves an unsent model alone', 'b high', 'b high', 'a low', false],
  ['nothing new leaves an unsent thinking level alone', 'a xhigh', 'a xhigh', 'a low', false],
  ['a thinking echo does not bring back the model before an unsent one', 'b high', 'b low', 'a high', false],
  ['what the composer shows already is only noted', 'b high', 'a high', 'b high', false],
  ['an extension\'s choice replaces an unsent model', 'a high', 'a medium', 'b medium', true, true],
  ['an extension\'s choice that was seen before still does', 'a high', 'a high', 'b medium', true, true],
  ['an extension\'s choice the composer shows is only noted', 'a high', 'a medium', 'a high', false, true],
])('%s', (_, session, before, composer, replaces, ...[byExtension = false]) => {
  expect(replacesComposerSelection({ session: pick(session), seen: pick(before), composer: pick(composer), byExtension })).toBe(replaces);
});
