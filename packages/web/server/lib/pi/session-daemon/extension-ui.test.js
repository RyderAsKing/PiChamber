import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { THEME_BG_COLORS as UI_BACKGROUNDS, THEME_COLORS as UI_COLORS } from '../../../../../ui/src/lib/pi/ansi.ts';
import { createExtensionBridge } from './extension-bridge.js';
import { createExtensionMessageRenderer } from './extension-message-render.js';
import { createExtensionPaletteResolver } from './extension-palette.js';
import { THEME_BG_COLORS, THEME_COLORS, createExtensionTheme } from './extension-theme.js';
import { MAX_TOOL_RENDER_LINE_CHARS, MAX_TOOL_RENDER_LINES, TOOL_RENDER_WIDTH } from './extension-tool-render.js';
import { resolveExtensionMode } from './extension-ui-mode.js';
import { PICHAMBER_API, createPichamberApi } from './pichamber-api.js';

afterEach(() => vi.useRealTimers());

describe('what an extension put on screen', () => {
  const bind = (options) => {
    const published = [];
    const bridge = createExtensionBridge({
      publish: (event, payload, sessionId, directory) => published.push({ event, payload, sessionId, directory }),
      findRuntimeBySessionId: () => ({ cwd: '/work' }),
      getDefaultDirectory: () => '/elsewhere',
      ...options,
    });
    const { uiContext } = bridge.buildExtensionBindings({ sessionId: 's1' });
    return { bridge, ui: uiContext, take: () => published.splice(0).map(({ event, payload }) => [event, payload]), published };
  };

  it('goes away with the session, and a late redraw brings nothing back', () => {
    vi.useFakeTimers();
    const { bridge, ui, take, published } = bind();
    const render = vi.fn(() => ['drawn']);
    let tui;
    ui.setStatus('build', 'Running');
    ui.setWidget('todo', ['one'], { placement: 'belowEditor' });
    ui.setWidget('live', (host) => {
      tui = host;
      return { render };
    });
    ui.setTitle('Planner');
    ui.setWorkingMessage('Thinking');
    ui.getEditorText();
    expect(bridge.updateExtensionDraft('s1', 'typed', 1)).toEqual({ accepted: true });
    // Every event belongs to the session's own folder.
    expect(new Set(published.map((frame) => `${frame.sessionId} ${frame.directory}`))).toEqual(new Set(['s1 /work']));
    expect(bridge.getSnapshotState('s1')).toEqual({
      statuses: [{ key: 'build', text: 'Running' }],
      widgets: [{ key: 'todo', lines: ['one'], placement: 'belowEditor' }, { key: 'live', lines: ['drawn'], placement: 'aboveEditor' }],
      title: 'Planner',
      working: { message: 'Thinking' },
      draftTracked: true,
    });
    take();

    tui.requestRender();
    bridge.clearExtensionState('s1');
    tui.requestRender();
    vi.advanceTimersByTime(1_000);
    expect(take()).toEqual([
      ['extension.status', { key: 'build' }],
      ['extension.widget', { key: 'todo' }],
      ['extension.widget', { key: 'live' }],
      ['extension.title', {}],
      ['extension.working', {}],
      ['extension.editor.track', { enabled: false }],
    ]);
    expect(render).toHaveBeenCalledTimes(1);
    expect(bridge.getSnapshotState('s1')).toEqual({});
    expect(bridge.updateExtensionDraft('s1', 'late', 2)).toEqual({ accepted: false });
    // Asking for the draft again starts over.
    expect(ui.getEditorText()).toBe('');
    expect(take()).toEqual([['extension.editor.track', { enabled: true }]]);
  });

  it('keeps nothing for a session whose extensions put nothing there', () => {
    const { bridge, take } = bind();
    bridge.resetExtensionDraft('s1');
    bridge.clearExtensionState('s1');
    expect(take()).toEqual([]);
  });

  it.each([[null], [undefined], [[]]])('loses a widget set to %j', (content) => {
    const { bridge, ui, take } = bind();
    ui.setWidget('todo', ['one']);
    take();
    ui.setWidget('todo', content, { placement: 'belowEditor' });
    expect(take()).toEqual([['extension.widget', { key: 'todo' }]]);
    expect(bridge.getSnapshotState('s1')).toEqual({});
  });
});

describe('the theme extensions draw with', () => {
  const theme = createExtensionTheme();
  const mark = (name) => `\x1b[38;2;1;1;${THEME_COLORS.indexOf(name)}m`;
  const markBg = (name) => `\x1b[48;2;1;1;${THEME_BG_COLORS.indexOf(name)}m`;

  // Marks carry a position in these lists, and the browser reads it back.
  it('marks colours the way the browser reads them', () => {
    expect(THEME_COLORS).toEqual(UI_COLORS);
    expect(THEME_BG_COLORS).toEqual(UI_BACKGROUNDS);
    expect([theme.name, theme.appearance, theme.getColorMode()]).toEqual(['pichamber', 'dark', 'truecolor']);
    expect([theme.getFgAnsi('success'), theme.getBgAnsi('selectedBg')]).toEqual([mark('success'), markBg('selectedBg')]);
  });

  it.each([
    [theme.fg('success', 'x'), `${mark('success')}x\x1b[39m`],
    [theme.bg('selectedBg', 'x'), `${markBg('selectedBg')}x\x1b[49m`],
    [theme.bold('x'), '\x1b[1mx\x1b[22m'],
    [theme.italic('x'), '\x1b[3mx\x1b[23m'],
    [theme.underline('x'), '\x1b[4mx\x1b[24m'],
    [theme.inverse('x'), '\x1b[7mx\x1b[27m'],
    [theme.strikethrough('x'), '\x1b[9mx\x1b[29m'],
    [theme.getThinkingBorderColor('high')('x'), `${mark('thinkingHigh')}x\x1b[39m`],
    [theme.getThinkingBorderColor('unheard-of')('x'), `${mark('thinkingOff')}x\x1b[39m`],
    [theme.getBashModeBorderColor()('x'), `${mark('bashMode')}x\x1b[39m`],
    [theme.style('x', { fg: 'success', bold: true }), `${mark('success')}\x1b[1mx\x1b[22m\x1b[39m`],
    [theme.style('x', { bg: 'selectedBg', italic: true, underline: true }), `${markBg('selectedBg')}\x1b[3m\x1b[4mx\x1b[24m\x1b[23m\x1b[49m`],
    [theme.style('x', { fg: theme.colors.success, bg: theme.colors.selectedBg }), `${mark('success')}${markBg('selectedBg')}x\x1b[49m\x1b[39m`],
    [theme.style('x', { fg: { kind: 'rgb', r: 255, g: 128, b: 0 } }), '\x1b[38;2;255;128;0mx\x1b[39m'],
    [theme.style('x', { bg: { kind: 'indexed', index: 42 } }), '\x1b[48;5;42mx\x1b[49m'],
    [theme.style('x', { dim: true, inverse: true, strikethrough: true }), '\x1b[2m\x1b[7m\x1b[9mx\x1b[29m\x1b[27m\x1b[22m'],
    // A colour nobody knows leaves the text plain.
    [theme.fg('nope', 'x') + theme.bg('nope', 'x') + theme.style('x', { fg: 'nope', bg: 'nope' }), 'xxx'],
  ])('styles text as Pi\'s own does (%#)', (styled, expected) => {
    expect(styled).toBe(expected);
  });
});

// These run against the installed Pi, so a Pi update that moves its theme
// modules fails here rather than silently in the app.
describe('the palette of an extension screen', () => {
  const resolve = createExtensionPaletteResolver();
  const colours = '#100f0f #af3029 #66800b #ad8301 #205ea6 #a02f6f #24837b #f2f0e5 #575653 #d14d41 #879a39 #d0a215 #4385be #ce5d97 #3aa99f #fffcf0';
  const light = { background: '#fffcf0', foreground: '#100f0f', palette: colours.split(' ') };
  const dark = { ...light, background: '#100f0f', foreground: '#cecdc3' };

  it.each([
    [undefined, light, { theme: 'system', appearance: 'light' }],
    [undefined, dark, { theme: 'system', appearance: 'dark' }],
    ['dark', light, { theme: 'dark', appearance: 'dark', background: '#21252c', colors: { accent: '#a798d7' } }],
    ['light/dark', light, { theme: 'light', appearance: 'light' }],
    ['light/dark', dark, { theme: 'dark', appearance: 'dark' }],
    ['no-such-theme', light, { theme: 'system' }],
  ])('for the theme setting %s', async (themeSetting, terminal, expected) => {
    const palette = await resolve({ themeSetting, terminal });
    expect(palette).toMatchObject(expected);
    if (expected.theme === 'system') expect(palette).not.toHaveProperty('background');
    expect(palette.colors.accent).toBeDefined();
    for (const color of Object.values(palette.colors)) expect(color).toMatch(/^#[0-9a-f]{6}$/);
  });

  it.each([[null], [{ ...light, background: 'red' }], [{ ...light, palette: light.palette.slice(1) }]])('needs a whole terminal (%#)', async (terminal) => {
    await expect(resolve({ terminal })).rejects.toThrow(TypeError);
  });

  it('leaves out what a theme leaves to the terminal, and unreadable backgrounds', async () => {
    let pageBg = '#123';
    const loadModules = async () => ({
      system: { SYSTEM_THEME_NAME: 'system', terminalAppearance: () => 'dark' },
      toHex: (value) => (value === '#123' ? '#112233' : value),
      theme: {
        resolveThemeSetting: (setting) => setting,
        getAvailableThemes: () => ['custom'],
        // Pi fills the two it leaves to the terminal with a guess.
        getResolvedThemeColors: () => ({ accent: '#AA00BB', text: '#e5e5e7', selectedBg: '#000000' }),
        getThemeByName: () => ({ defaultForegroundTokens: ['text'], defaultBackgroundTokens: ['selectedBg'] }),
        getThemeExportColors: () => ({ pageBg }),
        isLightTheme: () => false,
      },
    });
    const custom = createExtensionPaletteResolver({ loadModules });
    const expected = { theme: 'custom', appearance: 'dark', colors: { accent: '#aa00bb' } };
    expect(await custom({ themeSetting: 'custom', terminal: light })).toEqual({ ...expected, background: '#112233' });
    pageBg = 'not a colour';
    expect(await custom({ themeSetting: 'custom', terminal: light })).toEqual(expected);
  });

  it('tries Pi\'s modules again after a failed load', async () => {
    const loadModules = vi.fn(async () => { throw new Error('moved'); });
    const failing = createExtensionPaletteResolver({ loadModules });
    for (const _attempt of [1, 2]) await expect(failing({ terminal: light })).rejects.toThrow('moved');
    expect(loadModules).toHaveBeenCalledTimes(2);
  });
});

describe('an extension\'s own message renderer', () => {
  const theme = { fg: (color, text) => `<${color}>${text}` };
  const renderer = createExtensionMessageRenderer({ theme, redactAttachmentPaths: (line) => line.replaceAll('/secret/path', '[attachment]') });
  const sessionWith = (render) => ({ extensionRunner: { getMessageRenderer: (type) => (type === 'note' ? render : undefined) } });
  const message = { role: 'custom', customType: 'note', content: 'hello', display: true, details: { count: 1 }, timestamp: 1_700_000_000_000 };
  const lines = (...text) => ({ render: () => text });
  /** Lines for the folded message, and for the unfolded one. */
  const drawing = (folded, unfolded) => (_message, { expanded }) => (expanded ? unfolded() : folded());
  const fail = () => { throw new Error('render boom'); };

  it('draws folded and unfolded with Pi\'s arguments, and hints without terminal keys', () => {
    const render = vi.fn((_message, { expanded, keyText, keyHint }) => ({
      render: (width) => [`${width}[${keyText('app.tools.expand')}] ${keyHint('app.tools.expand', expanded ? 'to collapse' : 'to expand')}`],
    }));
    expect(renderer.renderMessage(sessionWith(render), message)).toEqual({
      message: [`${TOOL_RENDER_WIDTH}[] <muted>to expand`],
      messageExpanded: [`${TOOL_RENDER_WIDTH}[] <muted>to collapse`],
    });
    expect(render.mock.calls[0]).toEqual([message, { expanded: false, outputPad: 0, keyText: expect.any(Function), keyHint: expect.any(Function) }, theme]);
  });

  it.each([
    ['one copy of equal lines', drawing(() => lines('same'), () => lines('same')), { message: ['same'] }],
    ['the folded lines when unfolding fails', drawing(() => lines('folded'), fail), { message: ['folded'] }],
    ['the folded lines when unfolded is empty', drawing(() => lines('folded'), () => lines()), { message: ['folded'] }],
    ['no attachment path and no padding', () => lines('see /secret/path   '), { message: ['see [attachment]'] }],
    ['nothing from a renderer that throws', fail, undefined],
    ['nothing without a component', () => undefined, undefined],
    ['nothing from a component without lines', () => lines(), undefined],
    ['nothing from an odd component', () => ({ render: () => 'not-an-array' }), undefined],
    ['nothing without a renderer', undefined, undefined],
  ])('keeps %s', (_name, render, kept) => {
    expect(renderer.renderMessage(sessionWith(render), message)).toEqual(kept);
  });

  it('is bounded, and optional everywhere', () => {
    const long = Array.from({ length: MAX_TOOL_RENDER_LINES + 50 }, () => 'x'.repeat(MAX_TOOL_RENDER_LINE_CHARS + 500));
    const drawn = renderer.renderMessage(sessionWith(() => lines(...long)), message).message;
    expect([drawn.length, drawn[0].length]).toEqual([MAX_TOOL_RENDER_LINES, MAX_TOOL_RENDER_LINE_CHARS]);
    for (const session of [undefined, {}, { extensionRunner: {} }, { extensionRunner: { getMessageRenderer: fail } }]) {
      expect(renderer.renderMessage(session, message)).toBeUndefined();
    }
    expect(renderer.renderMessage(sessionWith(() => lines('x')), { ...message, customType: 'other' })).toBeUndefined();
    expect(createExtensionMessageRenderer().renderMessage(sessionWith((_m, options) => lines(options.keyHint('id', 'plain'))), message))
      .toEqual({ message: ['plain'] });
  });

  it('gets a saved message as it got the live one, once per session', () => {
    const { role, timestamp, ...saved } = message;
    const entry = { ...saved, type: 'custom_message', id: 'note-1', timestamp: new Date(timestamp).toISOString() };
    const render = vi.fn(() => lines('drawn'));
    const session = sessionWith(render);
    const first = renderer.renderEntry(session, entry);
    expect(first).toEqual({ message: ['drawn'] });
    expect(render.mock.calls[0][0]).toEqual({ ...saved, role, timestamp });
    expect(renderer.renderEntry(session, entry)).toBe(first);
    expect(render).toHaveBeenCalledTimes(2);
    renderer.renderEntry(sessionWith(render), entry);
    expect(render).toHaveBeenCalledTimes(4);
    expect(renderer.renderEntry(session, null)).toBeUndefined();
  });
});

describe('the Extension interface setting', () => {
  it.each([
    [undefined, 'tui'],
    ['{"version":1}', 'tui'],
    ['{"extensionUi":"terminal"}', 'tui'],
    ['{"extensionUi":"dialogs"}', 'rpc'],
    ['{"extensionUi":"rpc"}', 'tui'],
    ['{not json', 'tui'],
  ])('%s makes extensions see %s', async (settings, mode) => {
    const dataDir = await mkdtemp(join(tmpdir(), 'pichamber-extension-ui-'));
    await mkdir(join(dataDir, 'pi'));
    if (settings !== undefined) await writeFile(join(dataDir, 'pi', 'settings.json'), settings);
    expect(resolveExtensionMode({ dataDir })).toBe(mode);
  });
});

// Node ends the daemon, and every session in it, on an unhandled rejection.
it('a failing pichamber call that nobody awaits harms nobody', async () => {
  const api = createPichamberApi();
  const unhandled = vi.fn();
  process.on('unhandledRejection', unhandled);
  try {
    const ctx = { ui: { [PICHAMBER_API]: { panel: () => { throw new TypeError('bad panel'); }, card: (...args) => args } } };
    void api.panel(ctx, {});
    void api.card({ ui: {} }, {});
    await new Promise((resolve) => { setTimeout(resolve, 5); });
    expect(unhandled).not.toHaveBeenCalled();
    await expect(api.panel(ctx, {})).rejects.toThrow('bad panel');
    expect(await api.card(ctx, 'a', 'b')).toEqual(['a', 'b']);
  } finally {
    process.off('unhandledRejection', unhandled);
  }
});
