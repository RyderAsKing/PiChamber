import { expect, test } from 'bun:test';
import { mount } from '@/test-kit/page';
import { NumberInput } from './number-input';

// The parent keeps its old value until the test hands over the new one, as a
// store does for a moment after a quick click.
const open = async (value: number, { min = 0, max = 200 } = {}) => {
  const sent: number[] = [];
  const element = (current: number) => (
    <NumberInput aria-label="Size" value={current} min={min} max={max} step={5} onValueChange={(next) => sent.push(next)} />
  );
  const page = await mount(element(value));
  return { ...page, sent, catchUp: () => page.render(element(sent.at(-1) ?? value)) };
};

const minus = 'Decrease value';
const plus = 'Increase value';

test('quick clicks build on each other before the parent catches up', async () => {
  const input = await open(100);
  for (const button of [minus, plus, plus, minus, minus]) await input.click(button);
  expect(input.sent).toEqual([95, 100, 105, 100, 95]);
});

test('a typed value is clamped, sent once, and is what the buttons step from', async () => {
  const input = await open(100, { min: 50 });
  for (const [typed, sent] of [['110', 110], ['20', 50]] as const) {
    input.sent.length = 0;
    await input.type('Size', typed);
    await input.catchUp();
    await input.fire('Size', 'focusout');
    expect(input.sent).toEqual([sent]);
  }
  expect(input.find(minus).disabled).toBe(true);
  await input.click(minus);
  await input.click(plus);
  expect(input.sent).toEqual([50, 55]);
});
