import { mount, settle, until } from '@/test-kit/page';
import { FakePi } from '@/sync/__tests__/fake-pi';
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';

const toasts: string[] = [];
const toast = Object.fromEntries(['error', 'info', 'success'].map((kind) => [kind, (text: string) => { toasts.push(text); }]));
mock.module('@/components/ui', () => ({ toast }));
mock.module('@/components/ui/toast', () => ({ toast }));
const device = { hasTouchOnlyPointer: false };
mock.module('@/lib/device', () => ({ useDeviceInfo: () => device }));

const { getPiSessionStore } = await import('@/apps/pi-session-store');
const { PiRequestError } = await import('@/lib/pi/client');
const { getTabClientId } = await import('@/lib/pi/tab-client-id');
const { blockRunStyle, splitBlockRuns } = await import('./blockGlyphs');
const { ExtensionPromptDock } = await import('../../ExtensionPromptDock');
const { ExtensionSurfaceOverlays } = await import('./ExtensionOverlays');
const { ExtensionSurfaceComposer } = await import('./ExtensionSurfaces');
const { paletteStyle, textPaletteStyle } = await import('./extensionPalette');
const { titleTabSpot } = await import('./overlayStacks');
const { claimSurfaceSize, reportSurfaceViewport, resetSurfaceViewport } = await import('./surfaceTransport');
const { fitScale } = await import('./useFitScale');
const { cellAt, wheelSteps } = await import('./useSurfacePointer');

let pi: FakePi;
let page: Awaited<ReturnType<typeof mount>>;

beforeEach(async () => {
  pi = new FakePi();
  toasts.length = 0;
  device.hasTouchOnlyPointer = false;
  localStorage.clear();
  getPiSessionStore().clear();
  pi.add('s1');
  await getPiSessionStore().start({ directory: '/repo', sessionId: 's1' });
  page = await mount(
    <div data-composer-bound>
      <ExtensionPromptDock sessionId="s1" />
      <ExtensionSurfaceComposer sessionId="s1"><textarea placeholder="Draft" /></ExtensionSurfaceComposer>
      <ExtensionSurfaceOverlays sessionId="s1" />
    </div>,
  );
});
afterEach(async () => {
  await page.unmount();
  resetSurfaceViewport('s1');
  pi.dispose();
});

let version = 0;
type Frame = { lines: string[]; layout: object | null; visible: boolean; cells: object };
/** The extension opens a surface, or changes one. */
const show = (surfaceId: string, fields: object = {}, frame: Partial<Frame> = {}) => settle(async () => {
  await pi.emit('extension.custom', 's1', {
    surfaceId, title: '/pick', mode: 'inline', capturing: true, hidden: false, focused: true, z: 1, ...fields,
  });
  const lines = frame.lines ?? ['\x1b[1mPick one\x1b[22m  ', '> alpha', ''];
  await pi.emit('extension.custom.frame', 's1', {
    surfaceId, version: version += 1, length: lines.length, lines, cursor: null, layout: null, visible: true, columns: 80, screenColumns: 120, rows: 30, ...frame,
  });
});
const box = { row: 4, col: 10, width: 30, height: 2 };
const overlay = (surfaceId: string, fields: object = {}, frame: Partial<Frame> = {}) =>
  show(surfaceId, { mode: 'overlay', z: 2, ...fields }, { layout: box, ...frame });
const closes = (surfaceId: string, reason: string) => settle(() => pi.emit('extension.custom.dismiss', 's1', { surfaceId, reason }));

/** What this page sent the extension, without the address and size it always sends. */
const sent = () => (pi.inputs.get('sendExtensionSurface') ?? []).map(([action, input]) => {
  const { sessionId, clientId, ...rest } = input as Record<string, unknown>;
  delete rest.viewport;
  expect(sessionId).toBe('s1');
  if (action !== 'refresh') expect(clientId).toBe(getTabClientId());
  return [action, ...Object.values(rest).flat()].join(' ');
});
const surfaces = () => page.select('[data-extension-surface]').map((element) => element.getAttribute('aria-label'));
/** The extension's lines, which take the keys. */
const screen = () => page.select('[data-extension-surface]').at(-1)!;
const dimmed = () => page.select('[aria-hidden=true]').some((element) => element.className.includes('bg-background/60'));
const draftHidden = () => page.find('Draft').closest('[hidden]') !== null;

describe('an inline surface', () => {
  test('takes the message box\'s place, keeps its draft, and gives it back', async () => {
    expect([draftHidden(), page.select('[role=dialog]').length]).toEqual([false, 0]);
    await page.type('Draft', 'half a thought');
    await show('a', { blocked: { kind: 'question', message: 'Waiting for you' } });
    expect(page.text()).toContain('Pick one');
    expect(page.text()).toContain('Waiting for you');
    expect(draftHidden()).toBe(true);
    await show('b', { title: '/next', z: 2 });
    expect(surfaces()).toEqual(['Extension: /next']);
    expect(page.has('1 more below')).toBe(true);
    await closes('b', 'done');
    await closes('a', 'done');
    expect(draftHidden()).toBe(false);
    expect(page.find('Draft').value).toBe('half a thought');
    expect(toasts).toEqual([]);
  });

  test('gets what is typed and pasted, but not a copy of selected text or a huge paste', async () => {
    await show('a');
    const paste = (text: string) => page.fire(screen(), 'paste', { clipboardData: { getData: () => text } });
    await page.press(screen(), 'j');
    await page.press(screen(), 'ArrowDown');
    await page.press(screen(), 'v', { ctrlKey: true });
    await paste('two\nlines');
    await paste('x'.repeat(64 * 1024));
    await page.click('Press Esc in /pick');
    expect(sent()).toEqual(['input a j', 'input a \x1b[B', 'input a \x1b[200~two\nlines\x1b[201~', 'close a']);
    expect(toasts).toEqual(['That paste is too long for the extension (64 KB at most).']);
  });

  test('sends keys in the order pressed, also around Esc, and drops those after an Esc that may be lost', async () => {
    await show('a');
    const slow = pi.hold('sendExtensionSurface:input');
    for (const key of ['a', 'Enter']) await page.press(screen(), key);
    await page.click('Press Esc in /pick');
    await page.press(screen(), 'y');
    expect(sent()).toEqual(['input a a']);
    await settle(slow.release);
    expect(sent()).toEqual(['input a a', 'input a \r', 'close a', 'input a y']);

    pi.inputs.clear();
    const lost = pi.hold('sendExtensionSurface:close');
    await page.click('Press Esc in /pick');
    await page.press(screen(), 'y');
    await settle(() => lost.fail(new Error('network')));
    expect(sent()).toEqual(['close a']);
    expect(toasts).toEqual(['Esc may not have reached the extension. Check it before you press Esc again.']);
  });

  test('that has already closed on the server goes away with the next key', async () => {
    await show('a');
    pi.fail('sendExtensionSurface', new PiRequestError('EXTENSION_SURFACE_NOT_OPEN', 'gone', 404));
    await page.press(screen(), 'j');
    await settle();
    expect(surfaces()).toEqual([]);
  });

  test('closed on another device says so; closed here, by itself, or with its command does not', async () => {
    for (const [surfaceId, reason, fields] of [['other', 'cancelled', {}], ['b', 'done', {}], ['c', 'session-closed', {}], ['d', 'cancelled', { parentId: 'a' }], ['e', 'cancelled', {}]] as const) {
      await show(surfaceId, { title: `/${surfaceId}`, ...fields });
      if (surfaceId === 'e') await page.click('Press Esc in /e');
      await closes(surfaceId, reason);
    }
    expect(toasts).toEqual(['/other was closed on another device.']);
  });

  test.each(['inline', 'overlay'])('%s gets the keys back once a question of its own is answered', async (mode) => {
    await (mode === 'inline' ? show('a') : overlay('a'));
    await settle(20);
    expect(document.activeElement === screen() as unknown).toBe(true);
    await settle(() => pi.emit('extension.dialog', 's1', { requestId: 'r1', method: 'input', title: 'Sure?' }));
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Sure?');
    await page.press('Sure?', 'Escape');
    await until(() => document.activeElement === screen() as unknown);
    expect(document.activeElement === screen() as unknown).toBe(true);
  });

  test('asks once for a whole frame after it missed one', async () => {
    await show('a');
    for (const base of [998, 999]) {
      await settle(() => pi.emit('extension.custom.frame', 's1', { surfaceId: 'a', version: base + 1, base, length: 1, changes: [], layout: null, visible: true, cursor: null }));
    }
    expect(sent()).toEqual(['refresh a']);
  });

  test('its footer copies the text and remembers the key buttons', async () => {
    let copied = '';
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text: string) => { copied = text; } } });
    await show('a');
    await page.click('Copy the text of /pick');
    expect(copied).toBe('Pick one\n> alpha');
    expect(page.has('Extension keys')).toBe(false);
    await page.click('Show key buttons');
    for (const key of ['Esc', 'Tab', 'Up', 'Enter']) await page.click(key === 'Esc' ? page.all('Esc').at(-1)! : key);
    expect(sent()).toEqual(['input a \x1b', 'input a \t', 'input a \x1b[A', 'input a \r']);
    // A keyboard is there, so nothing brings up a phone's.
    expect(page.has('Keyboard')).toBe(false);

    await closes('a', 'done');
    await show('b');
    expect(page.has('Hide key buttons')).toBe(true);
    await show('c', { capturing: false, focused: false, z: 2 }, { lines: [''] });
    expect([page.has('Hide key buttons'), page.find('Copy the text of /pick').disabled]).toEqual([false, true]);
  });

  test('on a phone has keys and a keyboard button, and sends what the keyboard writes', async () => {
    device.hasTouchOnlyPointer = true;
    await show('a');
    expect(page.has('Show key buttons')).toBe(false);
    await page.click('Keyboard');
    expect(page.find('Keyboard').getAttribute('aria-pressed')).toBe('true');
    // The input is never empty, so that Backspace has something to delete.
    await page.type('Type to the extension', `${page.find('Type to the extension').value}ok`);
    await page.type('Type to the extension', '');
    await page.press('Type to the extension', 'Enter');
    expect(sent()).toEqual(['input a ok', 'input a \x7f', 'input a \r']);
  });

  test('links web addresses only, and gives wide characters their cells', async () => {
    const link = (url: string, text: string) => `\x1b]8;;${url}\x1b\\${text}\x1b]8;;\x1b\\`;
    await show('a', {}, { lines: [link('https://auth.example/?a=1&b=2', 'sign in'), link('javascript:alert(1)', 'plain'), 'a😀b'], cells: { 2: { 1: 2 } } });
    expect(page.select('a').map((anchor) => [anchor.textContent, anchor.getAttribute('href'), anchor.getAttribute('rel')]))
      .toEqual([['sign in', 'https://auth.example/?a=1&b=2', 'noopener noreferrer']]);
    expect(page.text()).toContain('plain');
    expect(page.find('😀').style.width).toBe('2ch');
  });
});

describe('overlays', () => {
  test('are placed where Pi put them, inside the pane, and dim the chat only when they take the keys', async () => {
    await overlay('a');
    expect(page.select('[role=dialog]')[0]!.style).toMatchObject({
      left: 'max(0px, min(10ch, 100% - 30ch - 10px))', top: 'max(0px, min(72px, 100% - 46px))',
    });
    expect(dimmed()).toBe(true);
    expect(draftHidden()).toBe(false);
    await overlay('a', { capturing: false, focused: false });
    expect(dimmed()).toBe(false);
  });

  test.each([
    ['a screen too small', {}, { visible: false }, '/pick is hidden at this screen size.', true],
    ['the extension', { hidden: true }, {}, '/pick is hidden by the extension.', false],
  ])('hidden by %s say so in a row above the message box', async (_name, fields, frame, row, offersShow) => {
    await overlay('a', fields, frame);
    expect(surfaces()).toEqual([]);
    expect(page.has(row)).toBe(true);
    // A row for a command that still runs also says why messages wait.
    await settle(() => pi.emit('session.lifecycle', 's1', { state: 'busy', command: '/pick' }));
    expect(page.has(`${row} New messages wait until it closes.`)).toBe(true);
    expect(page.has('Show /pick')).toBe(offersShow);
    if (!offersShow) return;
    await page.click('Show /pick');
    await overlay('a', { revealed: true });
    expect([surfaces(), page.has(row)]).toEqual([['Extension: /pick'], false]);
    await page.click('Hide /pick');
    expect(sent()).toEqual(['reveal a true', 'reveal a false']);
  });

  test('the panels of one command stack as tabs, and the stack stays put while they close', async () => {
    const panel = (surfaceId: string, name: string, z: number, col: number, focused = false) => overlay(
      surfaceId, { parentId: 'command', capturing: false, focused, z },
      { lines: ['╭────────╮', name && `│ \x1b[31m${name}\x1b[39m visible │`], layout: { ...box, col } },
    );
    await overlay('command', { focused: false });
    await panel('p1', 'Alpha', 5, 4);
    expect(page.select('[role=tab]')).toEqual([]);
    await panel('p2', 'Beta', 3, 28, true);
    await panel('p3', '', 4, 52);
    // In the order they opened, named from their first words, else by place.
    expect(page.select('[role=tab]').map((tab) => [tab.textContent, tab.getAttribute('aria-selected')]))
      .toEqual([['Alpha', 'false'], ['Beta', 'true'], ['Panel 3', 'false']]);
    // Only the command's own overlay and the focused panel are drawn, with one Esc.
    expect(surfaces()).toHaveLength(2);
    expect(page.all('Press Esc in /pick')).toHaveLength(1);
    await page.click('Panel 3');
    await page.press(page.select('[role=tablist]')[0]!, 'Home');
    expect(sent()).toEqual(['focus p3', 'focus p1']);

    const place = () => page.select('[role=group]')[0]?.style.left;
    const first = place();
    expect(first).toContain('4ch');
    await closes('p1', 'done');
    await closes('p2', 'done');
    expect(place()).toBe(first);
    await closes('p3', 'done');
    expect(place()).toBeUndefined();
  });
});

test('this window claims the size once it knows its own', async () => {
  const size = { columns: 44, screenColumns: 46, rows: 30 };
  const claims = () => (pi.inputs.get('sendExtensionSurface') ?? []).map(([, input]) => (input as { claim?: boolean }).claim ?? false);
  claimSurfaceSize('s1');
  expect(claims()).toEqual([]);
  reportSurfaceViewport('s1', size);
  reportSurfaceViewport('s1', size);
  claimSurfaceSize('s1');
  expect(claims()).toEqual([true, true]);
  // A claim waiting for a size goes when the surfaces it was for close.
  resetSurfaceViewport('s1');
  claimSurfaceSize('s1');
  resetSurfaceViewport('s1');
  reportSurfaceViewport('s1', size);
  expect(claims()).toEqual([true, true, false]);
});

describe('drawing', () => {
  test.each([
    ['above', { top: 200, layoutHeight: 100, height: 100 }],
    ['below', { top: 0, layoutHeight: 100, height: 100 }],
    ['inside', { top: 0, layoutHeight: 600, height: 600 }],
    // Drawn at 10 px: a tall box low on the screen is pushed up.
    ['inside', { top: 300, layoutHeight: 590, height: 590 }],
    // Scaled to half, it leaves room.
    ['below', { top: 0, layoutHeight: 800, height: 400 }],
  ])('the title goes %s a box at %p on a 600 px screen', (spot, at) => {
    expect(titleTabSpot(at, 600, 16)).toBe(spot as never);
  });

  test.each([
    [1, { width: 300, height: 200 }, { width: 400, height: 600 }],
    [1, { width: 300 }, { width: 0 }],
    [0.75, { width: 800 }, { width: 600 }],
    [0.75, { width: 400, height: 800 }, { width: 400, height: 600 }],
    [0.5, { width: 2000 }, { width: 400 }],
  ])('scale %p for %p in %p', (scale, content, available) => {
    expect(fitScale(content, available)).toBe(scale);
  });

  test.each([[100, 50, 0, 0], [123.9, 85.9, 2, 1], [40, 10, 0, 0], [900, 900, 19, 3]])('a press at %p,%p is on cell %p,%p', (x, y, col, row) => {
    expect(cellAt({ columns: 20, rows: 4, cellWidth: 8, lineHeight: 18 }, { left: 100, top: 50 }, x, y)).toEqual({ col, row });
  });

  test.each([
    ['pixels', 36, 0, 0, 2, 0], ['lines', -3, 1, 0, -3, 0], ['a page', 1, 2, 0, 4, 0],
    ['a small push', 6, 0, 0, 0, 1 / 3], ['the one that completes a line', 6, 0, 2 / 3, 1, 0], ['at most five', -2000, 0, 0, -5, undefined],
  ])('a wheel turn of %s', (_name, deltaY, deltaMode, before, steps, rest) => {
    const turned = wheelSteps({ deltaY, deltaMode }, before, 18, 4);
    expect(turned.steps).toBe(steps);
    if (rest !== undefined) expect(Math.round(turned.rest * 3) / 3).toBe(rest);
  });

  test('block characters are painted, so rows join', () => {
    expect(splitBlockRuns('hp ██▀ ok').map(({ text, block }) => (block ? `[${text}]` : text)).join('')).toBe('hp [██][▀] ok');
    expect(blockRunStyle('▀▀', { color: 'red', backgroundColor: 'blue', opacity: 0.65 }, 18)).toMatchObject({
      width: '2ch', height: 18, color: 'transparent', opacity: 0.65, backgroundImage: 'linear-gradient(red 50%, blue 50%)',
    });
    expect(blockRunStyle('▄', { color: 'red' }, 18).backgroundImage).toBe('linear-gradient(transparent 50%, red 50%)');
    expect(blockRunStyle('█', undefined, 18)).toMatchObject({ backgroundColor: 'var(--foreground)', backgroundImage: 'none' });
  });

  test('Pi\'s colours go over the terminal\'s, and chat text takes them only from a theme of the app\'s own brightness', () => {
    const terminal = { background: '#ffffff', foreground: '#111111', palette: Array.from({ length: 16 }, (_, index) => `#0000${10 + index}`) };
    const dark = { theme: 'dark', appearance: 'dark' as const, background: '#21252c', colors: { accent: '#a798d7', text: '#dee0e1' } };
    const read = (style: object) => ['background', 'foreground', 'accent', 'ansi-15'].map((name) => (style as Record<string, string>)[`--term-${name}`]);
    expect(read(paletteStyle(terminal, null))).toEqual(['#ffffff', '#111111', undefined, '#000025']);
    expect(read(paletteStyle(terminal, dark))).toEqual(['#21252c', '#dee0e1', '#a798d7', '#000025']);
    expect(read(textPaletteStyle(terminal, dark, 'dark'))).toEqual([undefined, undefined, '#a798d7', '#000025']);
    expect(read(textPaletteStyle(terminal, dark, 'light'))).toEqual([undefined, undefined, undefined, '#000025']);
  });
});
