import { describe, expect, test } from 'bun:test';

import { summarizePluginImpact } from './impact';

describe('summarizePluginImpact', () => {
  test('no agent half adds nothing', () => {
    expect(summarizePluginImpact(null)).toBe('Adds nothing to the agent');
    expect(summarizePluginImpact({ tools: [], hooks: [], commands: [] })).toBe('Adds nothing to the agent');
  });

  test('counts tools and commands and totals tokens', () => {
    expect(summarizePluginImpact({ tools: [{ name: 'render_html', exposure: 'direct', tokens: 210 }], hooks: [], commands: [] }))
      .toBe('1 tool · about 210 tokens per request');
    expect(summarizePluginImpact({
      tools: [{ name: 'a', exposure: 'direct', tokens: 150 }, { name: 'b', exposure: 'direct', tokens: 1000 }],
      hooks: ['context'],
      commands: ['agents'],
    })).toBe(`2 tools · 1 command · changes requests · about ${(1150).toLocaleString()} tokens per request`);
  });
});
