import { expect, test } from 'bun:test';
import { classifyAuthoritativeComposerSelection } from './model-selection-sync';

type Selection = Parameters<typeof classifyAuthoritativeComposerSelection>[0]['composer'];
/** `a high` is model a, thinking high. */
const pick = (text: string) => {
  const [modelId, thinking] = text.split(' ');
  return { providerId: 'p', modelId, thinking } as Selection;
};

test.each<[string, session: string, before: string, composer: string, 'ignore' | 'observe' | 'apply', byExtension?: boolean]>([
  ['a changed model is taken over', 'b high', 'a high', 'a high', 'apply'],
  ['a changed thinking level is taken over', 'a max', 'a xhigh', 'a low', 'apply'],
  ['nothing new leaves an unsent model alone', 'b high', 'b high', 'a low', 'ignore'],
  ['nothing new leaves an unsent thinking level alone', 'a xhigh', 'a xhigh', 'a low', 'ignore'],
  ['a thinking echo does not bring back the model before an unsent one', 'b high', 'b low', 'a high', 'observe'],
  ['what the composer shows already is only noted', 'b high', 'a high', 'b high', 'observe'],
  ['an extension\'s choice replaces an unsent model', 'a high', 'a medium', 'b medium', 'apply', true],
  ['an extension\'s choice that was seen before still does', 'a high', 'a high', 'b medium', 'apply', true],
  ['an extension\'s choice the composer shows is only noted', 'a high', 'a medium', 'a high', 'observe', true],
])('%s', (_, session, before, composer, action, ...[extensionChoice]) => {
  expect(classifyAuthoritativeComposerSelection({ authoritative: pick(session), observed: pick(before), composer: pick(composer), extensionChoice })).toBe(action);
});
