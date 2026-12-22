import { describe, expect, test } from 'bun:test';

import {
  catalogThinkingLevels,
  configurableThinkingLevels,
  cycleThinkingLevel,
  nearestDiscreteIndex,
  resolveComposerThinkingForModel,
  resolveCreateThinking,
  resolveExistingSessionComposerSelection,
  thinkingLevelLabel,
} from './thinking';

describe('thinking levels', () => {
  test.each([
    [{ thinkingLevels: ['high', 'bad', 'low'] }, ['low', 'high'], ['low', 'high']],
    [{ thinkingLevels: ['off'] }, ['off'], []],
    [{ thinkingLevels: ['bad'] }, ['off'], []],
    [{ reasoning: true }, ['off', 'minimal', 'low', 'medium', 'high'], ['off', 'minimal', 'low', 'medium', 'high']],
    [{ supportsThinking: true, thinkingLevels: [] }, ['off', 'minimal', 'low', 'medium', 'high'], ['off', 'minimal', 'low', 'medium', 'high']],
    [null, ['off'], []],
  ])('the model %j has %j and offers %j', (model, levels, offered) => {
    expect(catalogThinkingLevels(model)).toEqual(levels as never);
    expect(configurableThinkingLevels(model)).toEqual(offered as never);
  });

  test.each([
    [['off', 'low', 'high'], [undefined, 'off', 'low', 'high']],
    [['off'], [undefined]],
  ])('cycling %j goes round Default and each level, both ways', (levels, order) => {
    order.forEach((level, index) => {
      const next = order[(index + 1) % order.length];
      expect(cycleThinkingLevel(levels, level, 1)).toBe(next as never);
      expect(cycleThinkingLevel(levels, next, -1)).toBe(level as never);
    });
    // A level this model lacks counts as Default.
    expect(cycleThinkingLevel(levels, 'xhigh', 1)).toBe(order[1 % order.length] as never);
  });

  test('names and slider ticks', () => {
    expect([undefined, 'xhigh', 'odd'].map(thinkingLevelLabel)).toEqual(['Default', 'Extra high', 'Odd']);
    expect([[0, 4], [1, 4], [0.5, 3], [2, 4], [-1, 4], [NaN, 4], [1, 1]].map(([ratio, count]) => nearestDiscreteIndex(ratio, count))).toEqual([0, 3, 1, 3, 0, 0, 0]);
  });

  test.each([
    [{ thinking: 'minimal' as const, defaultThinking: 'high' }, 'minimal'],
    [{ model: { providerId: 'p', modelId: 'm' }, defaultThinkingByModel: { 'p/m': 'high' }, defaultThinking: 'low' }, 'high'],
    [{ model: { providerId: 'p', modelId: 'other' }, defaultThinkingByModel: { 'p/m': 'high' }, defaultThinking: 'low' }, 'low'],
    [{ defaultThinking: 'bogus' }, undefined],
  ])('a new session with %j starts at %s', (options, level) => {
    expect(resolveCreateThinking(options)).toBe(level as never);
  });

  test.each([
    // A level the model lacks moves up first, then down.
    [{ thinkingLevels: ['off', 'low', 'medium'], previousThinking: 'xhigh' }, 'medium'],
    [{ thinkingLevels: ['off', 'high', 'xhigh'], previousThinking: 'low' }, 'high'],
    [{ thinkingLevels: ['off', 'low', 'high'], defaultThinkingByModel: { 'p/m': 'high' }, previousThinking: 'low' }, 'high'],
    [{ thinkingLevels: ['off', 'low', 'high'], defaultThinking: 'high', previousThinking: 'low' }, 'low'],
    [{ thinkingLevels: ['off', 'low', 'high'], defaultThinking: 'high' }, 'high'],
    [{ thinkingLevels: ['off', 'low', 'high'] }, undefined],
    [{ thinkingLevels: ['off'], previousThinking: 'high' }, undefined],
  ])('picking a model with %j selects %s', (options, level) => {
    expect(resolveComposerThinkingForModel({ providerId: 'p', modelId: 'm', ...options })).toBe(level as never);
  });

  const opus = { providerId: 'anthropic', modelId: 'opus' };
  const sonnet = { providerId: 'anthropic', modelId: 'sonnet' };
  const reply = (createdAt: number, model?: typeof opus, thinkingLevel?: string) => ({ role: 'assistant', createdAt, model, thinkingLevel });
  test.each([
    // A revert, a failed turn or a switch not prompted on yet: the last reply names a model the session has left.
    ['its live selection', { model: opus, thinking: 'low', messages: [reply(2, sonnet, 'max')] }, { model: opus, thinking: 'low' }],
    ['its newest reply when nothing is live', { messages: [{ role: 'user', createdAt: 1 }, reply(3, sonnet, 'max'), reply(2, opus, 'high'), reply(4)] }, { model: sonnet, thinking: 'max' }],
    ['the reply only for what is missing', { model: opus, messages: [reply(2, sonnet, 'max')] }, { model: opus, thinking: 'max' }],
    ['nothing it cannot read', { model: { providerId: ' ', modelId: 'x' }, messages: [reply(1, undefined, 'bogus')] }, {}],
  ])('an open session shows %s', (_name, session, selection) => {
    expect(resolveExistingSessionComposerSelection(session)).toEqual(selection as never);
  });
});
