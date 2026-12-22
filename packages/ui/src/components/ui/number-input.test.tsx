import { expect, test } from 'bun:test';
import { mount } from '@/test-kit/page';
import { NumberInput } from './number-input';

// The parent keeps its old value until the test hands over the new one, as a
// store does for a moment after a quick click.
const open = async (value: number | undefined, { min = 0, max = 200, step = 5, canClear = false } = {}) => {
  const sent: Array<number | 'cleared'> = [];
  const element = (current: number | undefined) => (
    <NumberInput
      aria-label="Size"
      value={current}
      min={min}
      max={max}
      step={step}
      onValueChange={(next) => sent.push(next)}
      onClear={canClear ? () => sent.push('cleared') : undefined}
    />
  );
  const page = await mount(element(value));
  return { ...page, sent, shows: () => page.find('Size').value, catchUp: () => page.render(element(sent.at(-1) as number)) };
};

const minus = 'Decrease value';
const plus = 'Increase value';

test('quick clicks build on each other before the parent catches up', async () => {
  const input = await open(100);
  for (const button of [minus, plus, plus, minus, minus]) await input.click(button);
  expect(input.sent).toEqual([95, 100, 105, 100, 95]);
});

test.each([
  ['a number', '14', { sent: [14], shows: '14' }],
  ['one below the least', '2', { sent: [9], shows: '9' }],
  ['one above the most', '300', { sent: [52], shows: '52' }],
  ['with more decimals than the step', '12.34', { sent: [12.3], shows: '12.3' }],
  ['the number it had', '13', { sent: [], shows: '13' }],
  ['not a number', '1x', { sent: [], shows: '13' }],
  ['nothing', '', { sent: [], shows: '13' }],
])('typing %s counts once the field is left', async (_what, typed, left) => {
  const input = await open(13, { min: 9, max: 52, step: 0.1 });
  for (let end = 1; end <= typed.length; end += 1) await input.type('Size', typed.slice(0, end));
  if (typed === '') await input.type('Size', '');
  expect({ sent: input.sent, shows: input.shows() }).toEqual({ sent: [], shows: typed });
  await input.fire('Size', 'focusout');
  expect({ sent: input.sent, shows: input.shows() }).toEqual(left);
});

test('Enter and closing the page count as leaving, and a field that can be empty is cleared', async () => {
  const input = await open(30, { canClear: true });
  await input.type('Size', '45');
  await input.press('Size', 'Enter');
  await input.catchUp();
  await input.fire('Size', 'focusout');
  expect(input.sent).toEqual([45]);
  await input.type('Size', '');
  await input.unmount();
  expect(input.sent).toEqual([45, 'cleared']);

  const untouched = await open(undefined, { canClear: true });
  await untouched.fire('Size', 'focusout');
  await untouched.unmount();
  expect(untouched.sent).toEqual([]);
});

test('the buttons step from a typed number and stop at the ends', async () => {
  const input = await open(100, { min: 50 });
  await input.type('Size', '20');
  await input.press('Size', 'Enter');
  await input.catchUp();
  expect(input.find(minus).disabled).toBe(true);
  await input.click(minus);
  await input.click(plus);
  expect(input.sent).toEqual([50, 55]);
});
