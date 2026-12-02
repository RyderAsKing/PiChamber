import { describe, expect, test } from 'bun:test';

import type { PiComposerControl } from '@/lib/pi/protocol';

import {
  controlAccessibleName,
  controlHintText,
  controlPillText,
  controlHasValue,
  controlOpensList,
  controlSettled,
  nextControlValue,
  sameControls,
  shownControlValue,
} from './extensionControls';

const mode: PiComposerControl = {
  id: 'mode',
  kind: 'cycle',
  label: 'Mode',
  value: 'balance',
  options: [
    { value: 'economy', label: 'Economy', command: 'economy' },
    { value: 'balance', label: 'Balance', command: 'balance' },
    { value: 'premium', label: 'Premium', command: 'premium' },
  ],
};
const plan: PiComposerControl = { id: 'plan', kind: 'toggle', label: 'Plan', value: false, command: 'plan' };
const review: PiComposerControl = { id: 'review', kind: 'action', label: 'Review', command: 'review --staged' };

const tools: PiComposerControl = {
  id: 'tools',
  kind: 'menu',
  label: 'Tools',
  items: [{ id: 'review', label: 'Review', command: 'review' }, { separator: true }, { id: 'deploy', label: 'Deploy', command: 'deploy' }],
};
const effort: PiComposerControl = {
  ...mode,
  id: 'effort',
  options: [...mode.options, { value: 'max', label: 'Max', command: 'max' }],
};

describe('extension composer controls', () => {
  test('a menu, and a cycle past 3 options, open a list; others run or step at once', () => {
    expect(controlOpensList(tools)).toBe(true);
    expect(controlOpensList(effort)).toBe(true);
    expect(controlOpensList(mode)).toBe(false);
    expect(controlOpensList(plan)).toBe(false);
    expect(controlOpensList(review)).toBe(false);
    expect(controlHintText(effort, 'balance')).toBe('Click to choose');
  });

  test('a menu keeps no value: it has no next one and settles at once', () => {
    expect(controlHasValue(tools)).toBe(false);
    expect(controlHasValue(review)).toBe(false);
    expect(controlHasValue(mode)).toBe(true);
    expect(nextControlValue(tools, undefined)).toBeUndefined();
    expect(shownControlValue(tools, 'review')).toBeUndefined();
    expect(controlPillText(tools, undefined)).toBe('Tools');
    expect(controlSettled(tools, 'review')).toBe(true);
  });

  test('a click flips a toggle and walks a cycle, wrapping after the last option', () => {
    expect(nextControlValue(plan, false)).toBe(true);
    expect(nextControlValue(plan, true)).toBe(false);
    expect(nextControlValue(mode, 'economy')).toBe('balance');
    expect(nextControlValue(mode, 'premium')).toBe('economy');
    // No known value yet: the first option.
    expect(nextControlValue(mode, undefined)).toBe('economy');
    expect(nextControlValue(review, undefined)).toBeUndefined();
  });

  test('shows the value on its way, else the extension\'s own', () => {
    expect(shownControlValue(mode, undefined)).toBe('balance');
    expect(shownControlValue(mode, 'premium')).toBe('premium');
    expect(shownControlValue(plan, true)).toBe(true);
    expect(shownControlValue(review, 'x')).toBeUndefined();
  });

  test('names the current option and what a click does', () => {
    expect(controlPillText(mode, 'balance')).toBe('Balance');
    expect(controlPillText({ ...mode, value: undefined }, undefined)).toBe('Mode');
    expect(controlPillText(plan, true)).toBe('Plan');
    expect(controlAccessibleName(mode, 'premium')).toBe('Mode: Premium');
    expect(controlAccessibleName(plan, false)).toBe('Plan');
    expect(controlHintText(mode, 'balance')).toBe('Next: Premium');
    expect(controlHintText(plan, false)).toBe('Off. Click to turn on');
    expect(controlHintText(review, undefined)).toBe('Runs /review --staged');
  });

  test('a click settles once the extension reports the asked value, or the control is gone', () => {
    expect(controlSettled(mode, 'premium')).toBe(false);
    expect(controlSettled({ ...mode, value: 'premium' }, 'premium')).toBe(true);
    expect(controlSettled(undefined, 'premium')).toBe(true);
  });

  test('compares control lists by identity and order', () => {
    expect(sameControls([mode, plan], [mode, plan])).toBe(true);
    expect(sameControls([mode, plan], [plan, mode])).toBe(false);
    expect(sameControls([mode], [{ ...mode }])).toBe(false);
  });
});
