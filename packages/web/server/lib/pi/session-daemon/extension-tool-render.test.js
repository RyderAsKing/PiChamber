import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createExtensionTheme } from './extension-theme.js';
import {
  MAX_TOOL_RENDER_LINE_CHARS,
  MAX_TOOL_RENDER_LINES,
  TOOL_RENDER_THROTTLE_MS,
  TOOL_RENDER_WIDTH,
  createExtensionToolRenderer,
  installExtensionGlobalTheme,
} from './extension-tool-render.js';

const theme = createExtensionTheme();
const lines = (...content) => ({ render: () => content });

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

/** One tool call of an extension that draws itself, and what it published late. */
const startTool = (definition) => {
  const renderer = createExtensionToolRenderer({ theme });
  const published = [];
  const call = { sessionId: 's1', toolCallId: 't1', definition, args: { query: 'test' }, cwd: '/work' };
  return {
    renderer,
    published,
    start: () => renderer.onStart(call),
    update: (partialResult) => renderer.onUpdate({ ...call, partialResult, publish: (render) => published.push(render) }),
    end: (result = {}) => renderer.onEnd({ ...call, result, isError: false }),
    live: () => renderer.getLiveRender('s1', 't1'),
    settled: (result = {}) => renderer.renderSettled(definition, { ...call, result, isError: false }),
  };
};

it('gives extensions the shared theme under both of Pi\'s names, unless Pi set one', () => {
  const names = ['@earendil-works/pi-coding-agent:theme', '@mariozechner/pi-coding-agent:theme'].map((name) => Symbol.for(name));
  const before = names.map((name) => globalThis[name]);
  try {
    for (const name of names) delete globalThis[name];
    installExtensionGlobalTheme(theme);
    installExtensionGlobalTheme({ name: 'later' });
    for (const name of names) expect(globalThis[name]).toBe(theme);
  } finally {
    names.forEach((name, index) => {
      if (before[index] === undefined) delete globalThis[name];
      else globalThis[name] = before[index];
    });
  }
});

it('finds only tools that draw themselves', () => {
  const tools = { call: { renderCall() {} }, result: { renderResult() {} }, plain: {}, missing: null };
  const session = {
    extensionRunner: {
      getToolDefinition: (name) => {
        if (name === 'broken') throw new Error('boom');
        return tools[name];
      },
    },
  };
  const { resolve } = createExtensionToolRenderer({ theme });
  for (const name of ['call', 'result']) expect(resolve(session, name)).toBe(tools[name]);
  for (const name of ['plain', 'missing', 'broken']) expect(resolve(session, name)).toBeUndefined();
  expect(resolve(undefined, 'call')).toBeUndefined();
});

describe('one render', () => {
  it('gets Pi\'s context and width, and hints without terminal keys', () => {
    const seen = [];
    const draw = (context, text) => {
      seen.push(context);
      return { render: (width) => [`${text} at ${width}`] };
    };
    const tool = startTool({
      renderCall: (args, _theme, context) => draw(context, `${args.query} [${context.keyText('app.tools.expand')}]`),
      renderResult: (_result, { expanded }, _theme, context) => draw(context, context.keyHint('app.tools.expand', expanded ? 'to collapse' : 'to expand')),
    });
    const call = [`test [] at ${TOOL_RENDER_WIDTH}`];
    const rendered = {
      call,
      result: [`${theme.fg('muted', 'to expand')} at ${TOOL_RENDER_WIDTH}`],
      resultExpanded: [`${theme.fg('muted', 'to collapse')} at ${TOOL_RENDER_WIDTH}`],
    };
    expect(tool.start()).toEqual({ call });
    expect(tool.end()).toEqual(rendered);
    expect(tool.settled()).toEqual(rendered);
    for (const context of seen) {
      expect(context).toMatchObject({
        args: { query: 'test' }, toolCallId: 't1', cwd: '/work', state: {}, invalidate: expect.any(Function),
        executionStarted: true, argsComplete: true, showImages: false, isPartial: false, isError: false,
      });
    }
  });

  it('is cut to a bounded number and length of lines, without padding', () => {
    const tool = startTool({
      renderCall: () => lines('x'.repeat(MAX_TOOL_RENDER_LINE_CHARS + 500), 'padded   ', undefined),
      renderResult: () => lines(...Array.from({ length: MAX_TOOL_RENDER_LINES + 50 }, (_, index) => `line ${index}`)),
    });
    expect(tool.start().call).toEqual(['x'.repeat(MAX_TOOL_RENDER_LINE_CHARS), 'padded', '']);
    expect(tool.end().result).toHaveLength(MAX_TOOL_RENDER_LINES);
  });

  it.each([
    ['the renderer throws', () => { throw new Error('boom'); }],
    ['the component throws', () => ({ render() { throw new Error('boom'); } })],
    ['nothing was drawn', () => lines()],
    ['no lines come back', () => ({ render: () => 'not an array' })],
    ['there is no component', () => undefined],
  ])('is left out when %s', (_name, draw) => {
    const tool = startTool({ renderCall: draw, renderResult: draw });
    expect(tool.start()).toBeUndefined();
    expect(tool.end()).toBeUndefined();
    expect(tool.settled()).toBeUndefined();
  });

  it('of a finished call is made once per result', () => {
    const renderCall = vi.fn(() => lines('call'));
    const tool = startTool({ renderCall, renderResult: () => lines('result') });
    const result = {};
    expect(tool.settled(result)).toBe(tool.settled(result));
    expect(renderCall).toHaveBeenCalledTimes(1);
    tool.settled({});
    expect(renderCall).toHaveBeenCalledTimes(2);
  });
});

describe('a running tool', () => {
  const stepping = () => {
    let calls = 0;
    return startTool({
      renderCall: () => lines(`call ${calls += 1}`),
      renderResult: ({ step }, { expanded }) => lines(`${step} ${expanded ? 'open' : 'closed'}`),
    });
  };
  // The call is drawn once; only its result changes.
  const at = (step) => ({ call: ['call 1'], result: [`${step} closed`], resultExpanded: [`${step} open`] });

  it('draws the first update at once and then the latest one per interval', () => {
    const { update, published } = stepping();
    expect(update({ step: 1 })).toEqual(at(1));
    vi.advanceTimersByTime(50);
    expect(update({ step: 2 })).toBeUndefined();
    vi.advanceTimersByTime(50);
    expect(update({ step: 3 })).toBeUndefined();
    vi.advanceTimersByTime(TOOL_RENDER_THROTTLE_MS - 101);
    expect(published).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(published).toEqual([at(3)]);
    vi.advanceTimersByTime(TOOL_RENDER_THROTTLE_MS);
    expect(update({ step: 4 })).toEqual(at(4));
    expect(published).toHaveLength(1);
  });

  it('draws again when its component asks to', () => {
    let draws = 0;
    let invalidate;
    const { update, published } = startTool({
      renderResult: (_result, _options, _theme, context) => {
        invalidate = context.invalidate;
        return lines(`draw ${draws += 1}`);
      },
    });
    update({});
    invalidate();
    vi.advanceTimersByTime(TOOL_RENDER_THROTTLE_MS);
    expect(published).toEqual([{ result: ['draw 3'], resultExpanded: ['draw 4'] }]);
  });

  it('shows its latest render to a client that opens the session, until it ends', () => {
    const { start, update, end, live } = stepping();
    expect(live()).toBeUndefined();
    start();
    expect(live()).toEqual({ call: ['call 1'] });
    vi.advanceTimersByTime(TOOL_RENDER_THROTTLE_MS);
    update({ step: 1 });
    expect(live()).toEqual(at(1));
    expect(end({ step: 2 })).toEqual(at(2));
    expect(live()).toBeUndefined();
  });

  it.each([
    ['it ends', ({ end }) => end()],
    ['its session closes', ({ renderer }) => renderer.clearSession('s1')],
    ['the daemon stops', ({ renderer }) => renderer.dispose()],
  ])('publishes nothing more once %s', (_name, stop) => {
    const tool = stepping();
    tool.update({ step: 1 });
    tool.update({ step: 2 });
    tool.renderer.clearSession('another session');
    expect(vi.getTimerCount()).toBe(1);
    stop(tool);
    expect(vi.getTimerCount()).toBe(0);
    expect(tool.live()).toBeUndefined();
  });
});
