import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createExtensionCustomHost, normalizeCustomViewport } from './extension-custom-host.js';
import { MAX_CUSTOM_LINE_CHARS, projectCustomFrame, projectCustomSurface, projectCustomSurfaces } from '../extension-protocol.js';

const SESSION = 'session-1';
const DOWN = '\x1b[B';
const ENTER = '\r';
const ESC = '\x1b';
const DATABASES = ['PostgreSQL', 'SQLite', 'ClickHouse', 'DuckDB', 'MySQL', 'Redis'];
const PHONE = { columns: 44, rows: 40, screenColumns: 46 };
const DESKTOP = { columns: 120, rows: 40, screenColumns: 200 };

const flushPromises = async () => {
  for (let index = 0; index < 5; index += 1) await new Promise((resolve) => { setImmediate(resolve); });
};

/** A list like Pi's SelectList: arrows move, Enter picks, Escape cancels. */
const list = (items) => (_tui, _theme, _keybindings, done) => {
  let selected = 0;
  return {
    render: (width) => items.map((item, index) => `${index === selected ? '>' : ' '} ${item}`.padEnd(width).slice(0, width)),
    handleInput: (key) => {
      if (key === DOWN) selected = Math.min(items.length - 1, selected + 1);
      else if (key === ENTER) done(items[selected]);
      else if (key === ESC) done(undefined);
    },
  };
};
const component = (line, extra = {}) => ({ render: () => [line], ...extra });

/** A host with its clients' view of it: `show()` opens a surface and returns it. */
const createHost = (overrides = {}) => {
  const events = [];
  const frames = [];
  const pending = [];
  const errors = [];
  const settled = [];
  const host = createExtensionCustomHost({
    publish: (event, payload) => events.push({ event, payload }),
    publishTransient: (event, payload) => { if (event === 'extension.custom.frame') frames.push(payload); },
    pendingInput: {
      open: (entry) => pending.push({ op: 'open', ...entry }),
      close: (_sessionId, requestId) => pending.push({ op: 'close', requestId }),
    },
    directoryForSession: () => '/repo',
    theme: { fg: (_name, text) => text },
    describeOrigin: () => 'question',
    onSettled: (sessionId) => settled.push(sessionId),
    onError: (_sessionId, stage, error) => errors.push([stage, error.message]),
    ...overrides,
  });
  const metas = () => events.filter((entry) => entry.event === 'extension.custom').map((entry) => entry.payload);
  const ids = () => [...new Set(metas().map((meta) => meta.surfaceId))];
  const surface = (id, result) => ({
    id,
    result,
    meta: () => metas().filter((meta) => meta.surfaceId === id).at(-1),
    frames: () => frames.filter((frame) => frame.surfaceId === id),
    frame: () => frames.filter((frame) => frame.surfaceId === id).at(-1),
    press: (...items) => host.input({ sessionId: SESSION, surfaceId: id, items }),
    /** The Esc button on the surface. */
    close: () => host.close({ sessionId: SESSION, surfaceId: id }),
    /** Show or Hide, pressed by a client of this size. */
    reveal: (revealed, clientId = 'phone', viewport = PHONE) => {
      const answer = host.reveal({ sessionId: SESSION, surfaceId: id, clientId, viewport, revealed });
      vi.advanceTimersByTime(200);
      return answer;
    },
  });
  return {
    host,
    events,
    pending,
    errors,
    settled,
    ids,
    surface,
    dismissals: () => events.filter((entry) => entry.event === 'extension.custom.dismiss').map(({ payload }) => [payload.surfaceId, payload.reason]),
    isOpen: () => host.hasOpenSurfaces(SESSION),
    show: async (factory, options) => {
      const result = host.open(SESSION, factory, options);
      await flushPromises();
      return surface(ids().at(-1), result);
    },
    report: (clientId, viewport, claim) => {
      host.reportViewport({ sessionId: SESSION, clientId, viewport, ...(claim ? { claim } : {}) });
      vi.advanceTimersByTime(200);
    },
  };
};

// The first custom() loads pi-tui from the installed SDK.
beforeAll(async () => {
  const { host, ids } = createHost();
  const result = host.open(SESSION, list(['warm']));
  await vi.waitFor(() => expect(ids()).toHaveLength(1));
  host.clear(SESSION);
  await result;
});
beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }); });
afterEach(() => { vi.useRealTimers(); });

describe('one surface', () => {
  it('opens inline, sends changed rows after a key, and resolves with the result', async () => {
    const { host, show, pending, dismissals, isOpen, settled } = createHost();
    const picker = await show(list(DATABASES), { blocked: { kind: 'question', message: 'Pick a database' } });
    expect(picker.meta()).toMatchObject({ mode: 'inline', capturing: true, focused: true, title: 'question', blocked: { kind: 'question', message: 'Pick a database' } });
    expect(pending).toEqual([{ op: 'open', sessionId: SESSION, directory: '/repo', requestId: picker.id, kind: 'input' }]);
    const first = picker.frame();
    expect(first).toMatchObject({ columns: 100, lines: expect.arrayContaining([expect.stringMatching(/^> PostgreSQL/)]) });
    expect(first.lines).toHaveLength(6);

    expect(picker.press(DOWN)).toEqual({ accepted: true });
    vi.advanceTimersByTime(40);
    const patch = picker.frame();
    expect(patch.base).toBe(first.version);
    expect(patch.changes.map((change) => change.index)).toEqual([0, 1]);
    expect(projectCustomFrame(patch).changes).toHaveLength(2);
    expect(projectCustomFrame({ ...patch, base: patch.version })).toBeNull();
    // A client that joins now gets the whole screen, not the change.
    const snapshot = host.snapshot(SESSION);
    expect(snapshot).toMatchObject([{ frame: { version: 2, lines: { 1: expect.stringMatching(/^> SQLite/) } } }]);
    expect(projectCustomSurfaces(snapshot)).toMatchObject([{ surfaceId: picker.id, mode: 'inline', focused: true, frame: { lines: snapshot[0].frame.lines } }]);
    expect(host.keyframes(SESSION).map((keyframe) => projectCustomFrame(keyframe.payload).lines.length)).toEqual([6]);
    expect(host.snapshot('other')).toBeUndefined();

    picker.press(ENTER);
    await expect(picker.result).resolves.toBe('SQLite');
    expect(dismissals()).toEqual([[picker.id, 'done']]);
    expect(pending.at(-1)).toEqual({ op: 'close', requestId: picker.id });
    expect(isOpen()).toBe(false);
    expect(settled).toEqual([SESSION]);
    expect(picker.press('x')).toEqual({ accepted: false });
    expect(picker.close()).toEqual({ closed: false });
  });

  it('counts a permission prompt as an approval', async () => {
    const { show, pending } = createHost();
    await show(list(['Allow', 'Deny']), { blocked: { kind: 'permission', message: 'Run rm?' } });
    expect(pending[0].kind).toBe('approval');
  });

  it('draws a key at once after a quiet spell and holds busy redraws to 33 ms', async () => {
    const { show } = createHost();
    const picker = await show(list(DATABASES));
    vi.advanceTimersByTime(100);
    const quiet = picker.frames().length;
    const drawnAfter = (ms) => {
      vi.advanceTimersByTime(ms);
      return picker.frames().length - quiet;
    };
    picker.press(DOWN);
    expect(drawnAfter(0)).toBe(1);
    expect(drawnAfter(10)).toBe(1);
    picker.press(DOWN);
    expect(drawnAfter(22)).toBe(1);
    expect(drawnAfter(1)).toBe(2);
  });

  it('reports the cursor of the focused surface and strips private markers', async () => {
    const { show } = createHost();
    const { frame } = await show(() => ({
      focused: false,
      render: () => ['name: ab\x1b_pi:c\x07\x1b_pi:fc\x07c\x1b_pi:/fc\x07', '日本 ok'],
      handleInput: () => {},
    }));
    expect(frame()).toMatchObject({ cursor: { row: 0, col: 8 }, cells: { 1: { 0: 2, 1: 2 } } });
    expect(frame().lines[0]).toBe('name: ab\x1b[7mc\x1b[27m');
  });

  it('caps a long line without leaving half an escape sequence', async () => {
    const { show } = createHost();
    // pi-doom's half blocks: 24-bit foreground and background on every cell.
    const cell = (index) => `\x1b[38;2;${index % 256};12;34m\x1b[48;2;56;${index % 256};78m\u2580`;
    const line = `${Array.from({ length: 600 }, (_value, index) => cell(index)).join('')}\x1b[0m`;
    const [shown] = (await show(() => component(line))).frame().lines;
    expect(line.length).toBeGreaterThan(MAX_CUSTOM_LINE_CHARS);
    expect(shown.length).toBeLessThanOrEqual(MAX_CUSTOM_LINE_CHARS);
    expect(line.startsWith(shown)).toBe(true);
    // What is left is whole cells.
    expect(shown.replace(/\x1b\[[0-9;]*m/g, '')).toMatch(/^\u2580+$/);
  });

  it('keeps a batch of keys with the surface it was sent to', async () => {
    const { show } = createHost();
    const below = vi.fn();
    await show(() => component('below', { handleInput: below }));
    const confirm = await show(list(['Yes']));
    confirm.press(ENTER, 'x', 'y');
    await expect(confirm.result).resolves.toBe('Yes');
    expect(below).not.toHaveBeenCalled();
  });

  it('ends on reload, session close, and daemon stop, each with its reason', async () => {
    const { host, show, dismissals, ids } = createHost();
    const first = await show(list(['a']));
    const second = host.open('session-2', list(['b']));
    await flushPromises();
    first.press('x');
    first.press('x');
    host.clear(SESSION, 'reload');
    await expect(first.result).resolves.toBeUndefined();
    expect(dismissals()).toEqual([[first.id, 'reload']]);
    host.clear(undefined, 'daemon-stopped');
    await expect(second).resolves.toBeUndefined();
    expect(dismissals()).toEqual([[first.id, 'reload'], [ids()[1], 'daemon-stopped']]);
    // No redraw is left waiting for a surface that is gone.
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('a custom() call that goes wrong', () => {
  it('rejects when the factory throws, and shows nothing', async () => {
    const { host, ids, errors, pending } = createHost();
    await expect(host.open(SESSION, () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect([ids(), pending, errors]).toEqual([[], [], [['factory', 'boom']]]);
  });

  it('never shows a component whose factory already called done()', async () => {
    const { host, ids } = createHost();
    const dispose = vi.fn();
    const result = host.open(SESSION, (_tui, _theme, _keybindings, done) => {
      done('early');
      return component('x', { dispose });
    });
    await expect(result).resolves.toBe('early');
    expect(ids()).toEqual([]);
    expect(dispose).toHaveBeenCalledOnce();
  });

  it('shows nothing when an async factory resolves after its session closed', async () => {
    const { host, ids, pending, isOpen } = createHost();
    const dispose = vi.fn();
    let release;
    const result = host.open(SESSION, () => new Promise((resolve) => { release = () => resolve(component('late', { dispose })); }));
    await flushPromises();
    host.clear(SESSION, 'session-closed');
    release();
    await expect(result).resolves.toBeUndefined();
    expect(dispose).toHaveBeenCalled();
    expect([ids(), pending, isOpen()]).toEqual([[], [], false]);
  });

  it('closes a component whose render throws', async () => {
    const { show, errors, isOpen } = createHost();
    const { result } = await show(() => ({ render: () => { throw new Error('bad render'); } }));
    await expect(result).resolves.toBeUndefined();
    expect(errors[0]).toEqual(['render', 'bad render']);
    expect(isOpen()).toBe(false);
  });

  it('rejects and cleans up when the surface cannot be published', async () => {
    const { host, pending, isOpen } = createHost({ publish: () => { throw new Error('publish failed'); } });
    await expect(host.open(SESSION, list(['a']))).rejects.toThrow('publish failed');
    expect(isOpen()).toBe(false);
    expect(pending.map((entry) => entry.op)).toEqual(['open', 'close']);
  });

  // `overlayOptions()` runs again on every draw and resize, inside timers.
  it('keeps the last overlay options that worked, and stays open and closable', async () => {
    const { show, report, errors, isOpen, pending } = createHost();
    const overlayOptions = vi.fn(() => { throw new Error('options boom'); }).mockReturnValueOnce({ anchor: 'center', width: 30 });
    const overlay = await show(list(['a', 'b']), { overlay: true, overlayOptions });
    overlay.press(DOWN);
    expect(() => vi.advanceTimersByTime(40)).not.toThrow();
    expect(() => report('desk', { columns: 60, rows: 30, screenColumns: 80 }, true)).not.toThrow();
    expect(overlayOptions.mock.calls.length).toBeGreaterThan(2);
    expect(overlay.frame().layout.width).toBe(30);
    expect(isOpen()).toBe(true);
    expect(errors).toEqual([['overlayOptions', 'options boom']]);
    expect(overlay.close()).toEqual({ closed: true });
    await expect(overlay.result).resolves.toBeUndefined();
    expect(pending.map((entry) => entry.op)).toEqual(['open', 'close']);
  });
});

describe('Close (the Esc button)', () => {
  /**
   * An extension like pi-btw: it keeps its own "open" flag, clears it only
   * when its component's Esc handler calls done() (after an await), and
   * refuses to open again while the flag is set. Its overlay is non-capturing
   * and takes focus through its handle. While `streaming`, the first Esc only
   * aborts the answer.
   */
  const startBtw = async (client) => {
    const btw = { open: false, streaming: false, aborting: false };
    btw.run = async () => {
      if (btw.open) return false;
      btw.open = true;
      btw.surface = await client.show((_tui, _theme, _keybindings, done) => ({
        render: () => [btw.aborting ? 'Aborted. Press Esc again to dismiss.' : 'btw'],
        handleInput: (key) => {
          if (key !== ESC) return;
          if (btw.streaming && !btw.aborting) {
            btw.aborting = true;
            return;
          }
          void Promise.resolve().then(() => {
            btw.open = false;
            done();
          });
        },
      }), {
        overlay: true,
        overlayOptions: { nonCapturing: true, anchor: 'top-center', width: '78%' },
        onHandle: (handle) => {
          btw.handle = handle;
          handle.focus();
        },
      });
      return true;
    };
    await btw.run();
    return btw;
  };

  it.each([
    ['focused', () => {}],
    ['that lost focus', (btw) => btw.handle.unfocus()],
  ])('lets an extension close its own overlay %s, so it can open it again', async (_name, prepare) => {
    const client = createHost();
    const btw = await startBtw(client);
    prepare(btw);
    const { id, result } = btw.surface;
    expect(btw.surface.close()).toEqual({ closed: true });
    await expect(result).resolves.toBeUndefined();
    expect(client.dismissals()).toEqual([[id, 'done']]);
    expect(client.isOpen()).toBe(false);
    expect(await btw.run()).toBe(true);
    expect(btw.surface.id).not.toBe(id);
    expect(client.isOpen()).toBe(true);
  });

  it('presses Esc once per click: one that only stopped work leaves the overlay open', async () => {
    const client = createHost();
    const btw = await startBtw(client);
    btw.streaming = true;
    btw.surface.close();
    vi.advanceTimersByTime(5_000);
    await flushPromises();
    expect(btw).toMatchObject({ open: true, aborting: true });
    expect(client.isOpen()).toBe(true);
    expect(btw.surface.frame().lines[0]).toContain('Press Esc again');
    btw.surface.close();
    await expect(btw.surface.result).resolves.toBeUndefined();
    expect(client.dismissals()).toEqual([[btw.surface.id, 'done']]);
  });

  it('leaves open a component that ignores Esc, as Pi would', async () => {
    const { show, isOpen, dismissals } = createHost();
    const handleInput = vi.fn();
    const stubborn = await show(() => component('stubborn', { handleInput }));
    expect(stubborn.close()).toEqual({ closed: true });
    vi.advanceTimersByTime(5_000);
    expect(handleInput.mock.calls).toEqual([[ESC]]);
    expect(isOpen()).toBe(true);
    expect(dismissals()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
    stubborn.close();
    expect(handleInput).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['takes no keys', {}, []],
    ['throws on Esc', { handleInput: () => { throw new Error('esc boom'); } }, [['input', 'esc boom']]],
  ])('ends a component that %s at once', async (_name, extra, reported) => {
    const { show, dismissals, errors } = createHost();
    const dispose = vi.fn();
    const plain = await show(() => component('plain', { dispose, ...extra }));
    plain.close();
    await expect(plain.result).resolves.toBeUndefined();
    expect(dispose).toHaveBeenCalledOnce();
    expect(dismissals()).toEqual([[plain.id, 'cancelled']]);
    expect(errors).toEqual(reported);
  });

  it('sends the next press to a confirmation the first one opened', async () => {
    const { show, surface, ids, dismissals } = createHost();
    const editorKeys = [];
    const confirmKeys = [];
    const editor = await show((tui) => component('editor', {
      handleInput: (key) => {
        editorKeys.push(key);
        const confirm = tui.showOverlay(component('Discard?', {
          handleInput: (confirmKey) => {
            confirmKeys.push(confirmKey);
            confirm.hide();
          },
        }), { anchor: 'center', width: 20 });
      },
    }), { overlay: true });
    editor.close();
    const confirm = surface(ids().at(-1));
    expect(confirm.meta()).toMatchObject({ parentId: editor.id, focused: true });
    vi.advanceTimersByTime(5_000);
    expect(confirmKeys).toEqual([]);
    editor.close();
    expect([editorKeys, confirmKeys]).toEqual([[ESC], [ESC]]);
    expect(dismissals()).toEqual([[confirm.id, 'done']]);
  });
});

describe('overlays', () => {
  it('sizes and places a box by the component, then by its options', async () => {
    const { show, report } = createHost();
    const centred = await show(() => ({ width: 30, render: (width) => ['x'.repeat(width + 10), 'y'] }), { overlay: true });
    // 140 x 30 screen.
    expect(centred.frame().layout).toEqual({ row: 14, col: 55, width: 30, height: 2 });
    expect(centred.frame().lines[0]).toBe('x'.repeat(30));

    const side = await show(() => component('side'), {
      overlay: true,
      overlayOptions: () => ({ anchor: 'right-center', width: '25%', minWidth: 30, margin: { right: 1 }, visible: (columns) => columns >= 100 }),
    });
    expect(side.frame()).toMatchObject({ visible: true, layout: { col: 140 - 1 - 35, width: 35 } });
    report('phone', PHONE);
    // Its own rule hides it: no focus, no keys. It is still open, so the
    // answer is not the one that makes a client drop it.
    expect(side.frame()).toMatchObject({ visible: false, screenColumns: 46 });
    expect(side.meta().focused).toBe(false);
    expect(side.press('x')).toEqual({ accepted: true, delivered: false });
  });

  it('gives a nested overlay focus and its parent\'s keys, until it hides', async () => {
    const { show, surface, ids, dismissals } = createHost();
    let handle;
    let tui;
    const parent = await show((host, ...rest) => {
      tui = host;
      return list(['a'])(host, ...rest);
    }, { overlay: true, onHandle: (value) => { handle = value; } });
    expect(handle.isFocused()).toBe(true);
    expect(handle.getBounds()).toMatchObject({ width: 80, height: 1 });
    expect(tui.terminal.columns).toBe(140);
    expect(() => tui.stop()).toThrow();

    const keys = vi.fn();
    const nestedHandle = tui.showOverlay(component('nested', { handleInput: keys }), { anchor: 'top-left', width: 10 });
    const nested = surface(ids().at(-1));
    expect(nested.meta()).toMatchObject({ parentId: parent.id, focused: true });
    expect(parent.press(DOWN)).toEqual({ accepted: true });
    // Close on the nested one is its own Esc; the parent never sees it.
    expect(nested.close()).toEqual({ closed: true });
    expect(keys.mock.calls).toEqual([[DOWN], [ESC]]);
    nestedHandle.setHidden(true);
    expect(nested.meta()).toMatchObject({ hidden: true, focused: false });
    expect(handle.isFocused()).toBe(true);
    nestedHandle.hide();
    expect(dismissals()).toEqual([[nested.id, 'done']]);
    parent.press(ENTER);
    await expect(parent.result).resolves.toBe('a');
  });

  /** Pi's /overlay-focus demo: a controller whose constructor shows its panels. */
  const showController = async (client) => {
    const panels = {};
    const controls = { render: vi.fn(() => ['controller']) };
    const controller = await client.show((tui, _theme, _keybindings, done) => {
      controls.done = done;
      for (const label of ['alpha', 'beta']) {
        const keys = vi.fn();
        panels[label] = { keys, handle: tui.showOverlay(component(label, { handleInput: keys }), { nonCapturing: true, anchor: 'top-left', width: 12 }) };
      }
      return { render: controls.render };
    }, { overlay: true });
    const [alphaId, betaId] = client.ids();
    Object.assign(panels.alpha, client.surface(alphaId));
    Object.assign(panels.beta, client.surface(betaId));
    return { controller, controls, ...panels };
  };

  it('adopts overlays a factory shows before its own surface exists, and takes them along', async () => {
    const client = createHost();
    const { controller, controls, alpha, beta } = await showController(client);
    expect([alpha.meta().parentId, beta.meta().parentId]).toEqual([controller.id, controller.id]);
    alpha.handle.focus();
    expect(controller.press('x')).toEqual({ accepted: true });
    controller.close();
    expect(alpha.keys.mock.calls).toEqual([['x'], [ESC]]);
    controls.done(undefined);
    await expect(controller.result).resolves.toBeUndefined();
    expect(client.dismissals().map(([id]) => id).sort()).toEqual([alpha.id, beta.id, controller.id].sort());
    expect(client.isOpen()).toBe(false);
  });

  it('focuses a panel picked in the browser\'s tabs, as handle.focus() would', async () => {
    const client = createHost();
    const { controller, controls, alpha, beta } = await showController(client);
    const focus = (surfaceId) => client.host.focus({ sessionId: SESSION, surfaceId, clientId: 'desk' });
    controls.render.mockClear();
    expect(focus(beta.id)).toEqual({ focused: true });
    expect(beta.handle.isFocused()).toBe(true);
    expect(beta.meta().focused).toBe(true);
    expect(beta.meta().z).toBeGreaterThan(alpha.meta().z);
    // The controller may read isFocused() while it draws.
    vi.advanceTimersByTime(50);
    expect(controls.render).toHaveBeenCalled();
    controller.press('k');
    expect(beta.keys).toHaveBeenCalledWith('k');
    expect(alpha.keys).not.toHaveBeenCalled();
    // Only visible nested panels are tabs.
    alpha.handle.setHidden(true);
    for (const id of [controller.id, alpha.id, 'custom-missing']) expect(focus(id)).toEqual({ focused: false });
  });

  it('never lets a factory without a surface touch other overlays or leave its own behind', async () => {
    const { host, show, ids, dismissals, isOpen } = createHost();
    const other = await show(() => component('other', { handleInput: vi.fn() }), { overlay: true });
    const failing = host.open(SESSION, (tui) => {
      tui.hideOverlay();
      tui.showOverlay(component('orphan'), { width: 10 });
      throw new Error('factory failed');
    });
    await expect(failing).rejects.toThrow('factory failed');
    expect(ids()).toHaveLength(2);
    expect(dismissals().map(([id]) => id)).toEqual([ids().at(-1)]);
    expect(ids()[0]).toBe(other.id);
    expect(isOpen()).toBe(true);
  });

  // An extension may keep its tui and call showOverlay from a timer. The
  // overlay would point at a removed parent, and focusing it walked a parent
  // chain that never ends.
  it.each(['after', 'while'])('never shows an overlay of a command that ended %s it was built', async (when) => {
    const { host, ids, isOpen } = createHost();
    let tui;
    let finish;
    const result = host.open(SESSION, (value, _theme, _keybindings, done) => {
      tui = value;
      finish = done;
      if (when === 'while') done('a');
      return component('command');
    }, { overlay: true });
    await flushPromises();
    finish('a');
    await expect(result).resolves.toBe('a');
    const before = ids().length;
    const late = tui.showOverlay(component('late'), { width: 10 });
    expect(late.isFocused()).toBe(false);
    expect(ids()).toHaveLength(before);
    expect(isOpen()).toBe(false);
  });

  it('gives a non-capturing overlay keys only while it holds focus, and never a badge', async () => {
    const { show, pending, isOpen } = createHost();
    const keys = vi.fn();
    let handle;
    const chat = await show(() => component('side chat', { handleInput: keys }), {
      overlay: true,
      overlayOptions: { nonCapturing: true, anchor: 'top-center', width: 30 },
      onHandle: (value) => { handle = value; },
    });
    expect(chat.meta()).toMatchObject({ capturing: false, focused: false });
    expect(chat.press('x')).toEqual({ accepted: true, delivered: false });
    handle.focus();
    expect(chat.meta().focused).toBe(true);
    expect(chat.press('h', 'i')).toEqual({ accepted: true });
    handle.unfocus();
    expect(chat.meta().focused).toBe(false);
    expect(chat.press('x')).toEqual({ accepted: true, delivered: false });
    expect(keys.mock.calls).toEqual([['h'], ['i']]);
    expect(pending).toEqual([]);
    expect(isOpen()).toBe(true);
  });

  it.each([
    ['takes keys', { handleInput: () => {} }, true],
    ['asks for focus', { handleMouse: () => ({ focus: true }) }, true],
    ['only shows something', {}, false],
  ])('focuses a non-capturing overlay that %s when pressed: %s', async (_name, extra, focused) => {
    const { show } = createHost();
    const overlay = await show(() => component('side', extra), { overlay: true, overlayOptions: { nonCapturing: true, width: 20 } });
    expect(overlay.meta().focused).toBe(false);
    overlay.press('\x1b[<0;2;1M', '\x1b[<0;2;1m');
    expect(overlay.meta().focused).toBe(focused);
  });
});

describe('Show and Hide for an overlay its visible() rule hides', () => {
  /** A 64-column prompt that asks for 80 columns, driven by a phone. */
  const openOnPhone = async (client) => {
    let handle;
    const prompt = await client.show(list(DATABASES), {
      overlay: true,
      overlayOptions: { width: 64, anchor: 'center', visible: (columns) => columns >= 80 },
      onHandle: (value) => { handle = value; },
    });
    client.report('phone', PHONE);
    expect(prompt.frame().visible).toBe(false);
    return { ...prompt, handle };
  };

  it('shows it at the phone\'s size with focus, and hides it without ending it', async () => {
    const client = createHost();
    const prompt = await openOnPhone(client);
    expect(prompt.reveal(true)).toEqual({ accepted: true });
    expect(prompt.meta()).toMatchObject({ revealed: true, hidden: false, focused: true });
    const { layout, visible } = prompt.frame();
    expect(visible).toBe(true);
    expect(layout.col + layout.width).toBeLessThanOrEqual(PHONE.screenColumns);
    expect(prompt.press(DOWN)).toEqual({ accepted: true });

    expect(prompt.reveal(false)).toEqual({ accepted: true });
    expect(prompt.meta().revealed).toBeUndefined();
    expect(prompt.meta().focused).toBe(false);
    expect(prompt.frame().visible).toBe(false);
    expect(prompt.press(ENTER)).toEqual({ accepted: true, delivered: false });
    prompt.reveal(true);
    prompt.press(ENTER);
    await expect(prompt.result).resolves.toBe('SQLite');
  });

  it('lets the extension hide a revealed overlay', async () => {
    const prompt = await openOnPhone(createHost());
    prompt.reveal(true);
    prompt.handle.setHidden(true);
    vi.advanceTimersByTime(40);
    expect(prompt.meta()).toMatchObject({ hidden: true, focused: false });
    expect(prompt.frame().visible).toBe(false);
    expect(prompt.press(ENTER)).toEqual({ accepted: true, delivered: false });
  });

  it('goes back to the overlay\'s rule once a screen that fits takes over', async () => {
    const client = createHost();
    const prompt = await openOnPhone(client);
    prompt.reveal(true);
    client.report('desk', DESKTOP, true);
    expect(prompt.meta().revealed).toBeUndefined();
    expect(prompt.frame()).toMatchObject({ visible: true, screenColumns: 200 });
    client.report('phone', PHONE, true);
    expect(prompt.frame().visible).toBe(false);
  });

  it('judges the rule at the size of the client that asked', async () => {
    const client = createHost();
    const prompt = await openOnPhone(client);
    // A desktop that only watched presses Show: it fits by its own rule.
    expect(prompt.reveal(true, 'desk', DESKTOP)).toEqual({ accepted: true });
    expect(prompt.meta().revealed).toBeUndefined();
    expect(prompt.frame()).toMatchObject({ visible: true, screenColumns: 200, layout: { width: 64 } });
    // The phone's Show arrives while the desktop's size is still applied.
    expect(prompt.reveal(true)).toEqual({ accepted: true });
    expect(prompt.meta()).toMatchObject({ revealed: true, focused: true });
    expect(prompt.frame()).toMatchObject({ visible: true, screenColumns: 46 });
  });

  it('answers not-open for a surface that is gone, or that the resize ends', async () => {
    const client = createHost();
    let closeOnResize = false;
    const prompt = await client.show((_tui, _theme, _keybindings, done) => component('prompt', {
      invalidate: () => { if (closeOnResize) done('closed'); },
    }), { overlay: true, overlayOptions: { width: 64, visible: (columns) => columns >= 80 } });
    client.report('desk', DESKTOP, true);
    closeOnResize = true;
    expect(prompt.reveal(true)).toEqual({ accepted: false });
    await expect(prompt.result).resolves.toBe('closed');
    expect(client.isOpen()).toBe(false);
    expect(prompt.meta().revealed).toBeUndefined();
    expect(prompt.reveal(true)).toEqual({ accepted: false });
  });

  it('changes nothing for an inline surface or an overlay that fits', async () => {
    const { show } = createHost();
    const inline = await show(list(['a']));
    const fits = await show(() => component('fits'), { overlay: true, overlayOptions: { width: 20 } });
    for (const surface of [inline, fits]) {
      expect(surface.reveal(true)).toEqual({ accepted: true });
      expect(surface.meta().revealed).toBeUndefined();
    }
  });
});

describe('screen size', () => {
  it('belongs to one client: the last one that acted', async () => {
    const { host, show, report } = createHost();
    const picker = await show(list(['a']));
    report('desk', DESKTOP);
    report('phone', PHONE);
    report('phone', { ...PHONE, columns: 45 });
    expect(picker.frame().columns).toBe(120);
    host.input({ sessionId: SESSION, surfaceId: picker.id, clientId: 'phone', viewport: PHONE, items: [DOWN] });
    vi.advanceTimersByTime(200);
    expect(picker.frame()).toMatchObject({ columns: 44, lines: expect.any(Array) });
  });

  it('starts with the client whose prompt opened the surface, even one that has yet to report', async () => {
    let opener = 'desk';
    const { show, report } = createHost({ openerClientFor: () => opener });
    const openFor = async (clientId) => {
      opener = clientId;
      const picker = await show(list(['a']));
      vi.advanceTimersByTime(200);
      return picker;
    };
    const first = await openFor('desk');
    report('desk', DESKTOP);
    report('phone', PHONE);
    expect(first.frame().columns).toBe(120);
    first.close();
    const second = await openFor('phone');
    expect(second.frame().columns).toBe(44);
    second.close();
    const third = await openFor('tablet');
    report('desk', DESKTOP);
    report('tablet', { columns: 80, rows: 30, screenColumns: 90 });
    expect(third.frame().columns).toBe(80);
  });
});

describe('the mouse', () => {
  it('turns SGR reports into pi-tui events: press, click counts, drag, wheel', async () => {
    const { show } = createHost();
    const seen = [];
    const handleInput = vi.fn();
    const { press } = await show(() => ({
      render: (width) => ['one', 'two', 'three'].map((line) => line.padEnd(width)),
      handleInput,
      handleMouse: (event) => {
        seen.push(event);
        return { handled: true };
      },
    }));
    const eventsFor = (...reports) => {
      seen.length = 0;
      expect(press(...reports)).toEqual({ accepted: true });
      return seen.map((event) => [event.type, event.button, event.x, event.y, event.clickCount ?? event.wheelDelta]);
    };
    // Twice on one cell is a click, then a double click.
    for (const count of [1, 2]) {
      expect(eventsFor('\x1b[<0;3;2M', '\x1b[<0;3;2m'))
        .toEqual([['press', 'left', 2, 1, undefined], ['release', 'left', 2, 1, undefined], ['click', 'left', 2, 1, count]]);
    }
    expect(seen[0]).toMatchObject({ width: 100, height: 3, screenX: 2, screenY: 1, shift: false, alt: false, ctrl: false });
    // A drag to another cell is no click.
    expect(eventsFor('\x1b[<0;1;1M', '\x1b[<32;4;1M', '\x1b[<0;4;1m'))
      .toEqual([['press', 'left', 0, 0, undefined], ['drag', 'left', 3, 0, undefined], ['release', 'left', 3, 0, undefined]]);
    expect(eventsFor('\x1b[<65;2;3M', '\x1b[<64;2;3M', '\x1b[<22;1;1M'))
      .toEqual([['wheel', 'none', 1, 2, 1], ['wheel', 'none', 1, 2, -1], ['press', 'right', 0, 0, undefined]]);
    expect(seen[2]).toMatchObject({ shift: true, ctrl: true, alt: false });
    // A malformed report is not a key either.
    press('\x1b[<0;x;1M');
    expect(handleInput).not.toHaveBeenCalled();
  });

  it('reaches the child under the pointer through a Pi Container, which keeps the keys', async () => {
    const sdkEntry = fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent'));
    const requireFromSdk = createRequire(join(dirname(dirname(sdkEntry)), 'package.json'));
    const { Container } = await import(pathToFileURL(requireFromSdk.resolve('@earendil-works/pi-tui')).href);
    const { show } = createHost();
    const hits = [];
    const row = (name) => component(name, {
      handleMouse: (event) => {
        hits.push([name, event.type, event.y]);
        return event.type === 'press' ? { focus: true } : { handled: true };
      },
      invalidate: () => {},
    });
    const { press, result } = await show((_tui, _theme, _keybindings, done) => {
      const container = new Container();
      container.addChild(row('first'));
      container.addChild(row('second'));
      container.handleInput = (key) => { if (key === ENTER) done('picked'); };
      return container;
    });
    press('\x1b[<0;2;2M', '\x1b[<0;2;2m');
    // Local to the second child: its own row 0.
    expect(hits).toEqual([['second', 'press', 0], ['second', 'release', 0], ['second', 'click', 0]]);
    press(ENTER);
    await expect(result).resolves.toBe('picked');
  });
});

describe('client input checks', () => {
  it.each([
    [{ columns: 5, rows: 500 }, { columns: 20, screenColumns: 20, rows: 80 }],
    [{ columns: 90.7, rows: 30, screenColumns: 1000 }, { columns: 90, screenColumns: 400, rows: 30 }],
    [{ columns: 'wide', rows: 30 }, undefined],
    [null, undefined],
  ])('reads the viewport %j as %j', (viewport, expected) => {
    expect(normalizeCustomViewport(viewport)).toEqual(expected);
  });

  it('projects only surfaces of a known shape', () => {
    const overlay = { surfaceId: 'one', mode: 'overlay', z: 1 };
    expect(projectCustomSurface({ ...overlay, revealed: true })).toMatchObject({ revealed: true });
    expect(projectCustomSurface({ ...overlay, revealed: 'yes' }).revealed).toBeUndefined();
    expect(projectCustomSurface({ ...overlay, mode: 'floating' })).toBeNull();
  });
});
