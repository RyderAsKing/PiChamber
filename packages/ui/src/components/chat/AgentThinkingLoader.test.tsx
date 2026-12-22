import { mount } from '@/test-kit/page';
import { expect, test } from 'bun:test';
import { AgentThinkingLoader } from './AgentThinkingLoader';

test.each<[string, number | null | undefined, RegExp]>([
  ['counts from when Pi started, not from when it was drawn', Date.now() - 65_000, /^Working1m \d/],
  ['counts from now without a start', undefined, /^Working0\.\ds$/],
  ['claims no time while the start is not known yet', null, /^Working$/],
])('%s', async (_, startedAt, said) => {
  const page = await mount(<AgentThinkingLoader text="Working" startedAt={startedAt} />);
  // Once: the shimmer over the label is not text.
  expect(page.text()).toMatch(said);
});
