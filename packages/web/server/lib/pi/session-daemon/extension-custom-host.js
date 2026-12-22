// Hosts Pi `ctx.ui.custom()` components for PiChamber sessions.
//
// Components render on the daemon exactly as Pi would render them; browsers
// receive the rendered lines and send keys back. One module owns the whole
// surface lifetime: factory, focus, overlay layout, input, terminal size,
// frames, and every way a surface can end.
//
// Pi has one terminal; PiChamber has two sizes. Inline surfaces replace the
// composer and render at the composer column width. Overlays lay out on the
// "screen", the whole chat pane, with Pi's own `resolveOverlayLayout`, so an
// edge-anchored overlay can use the empty space beside the chat column.
// `tui.terminal` reports the screen, as it does in Pi.
//
// Several devices can watch one session, each with its own size. One client
// drives the size: the last one that acted (typed, clicked, focused, closed,
// or claimed on open); before anyone acts, the first one that reports. Other
// clients' sizes are kept but ignored, so idle screens never make the layout
// flap between sizes.

import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';

import {
  MAX_CUSTOM_FRAME_LINES as MAX_FRAME_LINES,
  MAX_CUSTOM_LINE_CHARS as MAX_LINE_CHARS,
} from '../extension-protocol.js';

const MAX_SURFACES_PER_SESSION = 16;
const MAX_TITLE_CHARS = 128;
const MAX_BLOCKED_MESSAGE_CHARS = 256;
const MAX_CLIENTS_PER_SESSION = 16;
const FRAME_INTERVAL_MS = 33;
const SIZE_SETTLE_MS = 150;

const clampInt = (value, min, max) => Math.max(min, Math.min(max, Math.floor(value)));

/** Clamped viewport, or `undefined` when the value is not a viewport. */
export const normalizeCustomViewport = (value) => {
  const { columns, rows, screenColumns } = value ?? {};
  if (!Number.isFinite(columns) || !Number.isFinite(rows)) return undefined;
  return {
    columns: clampInt(columns, 20, 200),
    screenColumns: clampInt(Number.isFinite(screenColumns) ? screenColumns : columns, 20, 400),
    rows: clampInt(rows, 10, 80),
  };
};

// Pi's TUI classes are not all exported from the package index: the overlay
// layout lives on `TuiBase` and the app keybindings in the SDK's
// `core/keybindings.js`. Both are loaded from the installed SDK so they are
// the same module instances the SDK and extensions use.
const loadPiTui = async (agentDir) => {
  const sdkDist = dirname(fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent')));
  const tuiEntry = createRequire(join(dirname(sdkDist), 'package.json')).resolve('@earendil-works/pi-tui');
  const [index, tui, { KeybindingsManager }] = await Promise.all([
    import(pathToFileURL(tuiEntry).href),
    import(pathToFileURL(join(dirname(tuiEntry), 'tui.js')).href),
    import(pathToFileURL(join(sdkDist, 'core', 'keybindings.js')).href),
  ]);
  const keybindings = agentDir ? KeybindingsManager.create(agentDir) : new KeybindingsManager();
  // pi-tui components (SelectList, Input, Editor) read the process-wide
  // keybindings, as they do under Pi's interactive mode.
  index.setKeybindings(keybindings);
  return {
    keybindings,
    visibleWidth: index.visibleWidth,
    sliceByColumn: index.sliceByColumn,
    cursorMarker: tui.CURSOR_MARKER,
    fakeCursorStart: tui.FAKE_CURSOR_START,
    fakeCursorEnd: tui.FAKE_CURSOR_END,
    resolveOverlayLayout: (...args) => tui.TuiBase.prototype.resolveOverlayLayout(...args),
    dispatchMouseEvent: tui.dispatchMouseEvent,
    retargetMouseEvent: tui.retargetMouseEvent,
  };
};

const OTHER_APC = /\x1b_[^\x07\x1b]*(?:\x07|\x1b\\)/g;
/** An escape sequence that is whole at the start of a string: CSI, OSC/APC/DCS with its terminator, or a two-byte escape. */
const WHOLE_ESCAPE = /^\x1b(?:\[[0-?]*[ -/]*[@-~]|[\]_P^X][^\x07\x1b]*(?:\x07|\x1b\\)|[ -OQ-WYZ\\`-~])/;

/**
 * A line cut to the frame cap. The cut never leaves half an escape sequence
 * behind, since the browser would show its tail as text.
 */
const capLine = (text) => {
  if (text.length <= MAX_LINE_CHARS) return text;
  let cut = text.slice(0, MAX_LINE_CHARS);
  const escape = cut.lastIndexOf('\x1b');
  if (escape !== -1 && !WHOLE_ESCAPE.test(cut.slice(escape))) cut = cut.slice(0, escape);
  // Nor half a surrogate pair.
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
};

// SGR mouse report, as a terminal sends it in mouse mode: ESC [ < button ;
// column ; row, then M (press or motion) or m (release); cells are 1-based.
const SGR_MOUSE = /^\x1b\[<(\d{1,3});(\d{1,4});(\d{1,4})([Mm])$/;
const MOUSE_BUTTONS = ['left', 'middle', 'right', 'none'];
// Pi's double-click window (pi-tui `DOUBLE_CLICK_INTERVAL_MS`).
const DOUBLE_CLICK_MS = 500;
const isMouseReport = (item) => item.startsWith('\x1b[<');

// The same escapes the browser's `parseAnsiSegments` drops (CSI, OSC, APC,
// DCS/SOS/PM strings, and two-character escapes), so grapheme indices in
// `cells` match the text the browser draws.
const ANSI = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|_[^\x07\x1b]*(?:\x07|\x1b\\)|[PX^_][^\x1b]*\x1b\\|[@-Z\\-_])/g;
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

// Browsers draw emoji and CJK at whatever width the font gives them; Pi
// counts them as two cells (or zero). The frame carries Pi's width for every
// grapheme that is not one cell wide, keyed by grapheme index, so the browser
// can draw fixed cell boxes and keep borders aligned.
const wideCellsFor = (line, visibleWidth) => {
  const plain = line.replace(ANSI, '');
  if (/^[\x20-\x7e]*$/.test(plain)) return undefined;
  let cells;
  let index = 0;
  for (const { segment } of graphemes.segment(plain)) {
    const width = visibleWidth(segment);
    if (width !== 1) (cells ??= {})[index] = width;
    index += 1;
  }
  return cells;
};

// Frames compare small plain values: a layout, a cursor, a line's wide cells.
const same = (a, b) => a === b || JSON.stringify(a) === JSON.stringify(b);

const plainText = (value, maxChars) => value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, maxChars);

const normalizeBlocked = (blocked) => {
  if (!['permission', 'question', 'auth'].includes(blocked?.kind)) return undefined;
  return { kind: blocked.kind, message: typeof blocked.message === 'string' ? plainText(blocked.message, MAX_BLOCKED_MESSAGE_CHARS) : '' };
};

/** Pi ignores errors from `dispose()`, and so does the daemon. */
export const disposeComponent = (component) => {
  try {
    component?.dispose?.();
  } catch {}
};

const nothing = () => {};
/** The parts of Pi's TUI that mean nothing without a terminal: extensions may still call them. */
export const TUI_WITHOUT_TERMINAL = Object.freeze({
  mode: 'regular',
  fullRedraws: 0,
  addChild: nothing,
  removeChild: nothing,
  clear: nothing,
  invalidate: nothing,
  getShowHardwareCursor: () => false,
  setShowHardwareCursor: nothing,
  getClearOnShrink: () => false,
  setClearOnShrink: nothing,
  addInputListener: () => nothing,
  removeInputListener: nothing,
  onTerminalColorSchemeChange: () => nothing,
  setTerminalColorSchemeNotifications: nothing,
  queryTerminalBackgroundColor: async () => undefined,
  queryTerminalColorScheme: async () => undefined,
});

const refuseTerminal = () => {
  throw new Error('PiChamber sessions do not hand the terminal to extensions.');
};

/**
 * Creates the per-daemon `custom()` host. `openerClientFor(sessionId)` names
 * the client that sent the session's latest prompt, which opened the surface.
 */
export const createExtensionCustomHost = ({
  publish,
  publishTransient,
  pendingInput,
  directoryForSession,
  redactLine = (line) => line,
  theme,
  agentDir,
  describeOrigin,
  openerClientFor = () => undefined,
  onSettled,
  onError,
}) => {
  /** sessionId -> session state */
  const sessions = new Map();
  let tui;

  const stateFor = (sessionId) => {
    let state = sessions.get(sessionId);
    if (!state) {
      state = {
        sessionId,
        surfaces: [],
        focus: null,
        viewport: { columns: 100, screenColumns: 140, rows: 30 },
        clients: new Map(),
        driver: null,
        opener: null,
        sizeTimer: undefined,
        renderTimer: undefined,
        lastFlushAt: 0,
        dirty: new Set(),
        z: 0,
        // The pointer gesture in progress (press target or capture), and the
        // last click, for click counts.
        mouse: null,
        lastClick: null,
      };
      sessions.set(sessionId, state);
    }
    return state;
  };

  const clearTimers = (state) => {
    clearTimeout(state.renderTimer);
    clearTimeout(state.sizeTimer);
    state.renderTimer = undefined;
    state.sizeTimer = undefined;
  };

  /** False once `clear()` dropped this state (the session closed or reloaded). */
  const isLive = (state) => sessions.get(state.sessionId) === state;
  const isOpen = (state, surface) => state.surfaces.includes(surface);
  const find = (sessionId, surfaceId) => {
    const state = sessions.get(sessionId);
    return { state, surface: state?.surfaces.find((surface) => surface.id === surfaceId) };
  };

  const send = (state, event, payload) => publish(event, payload, state.sessionId, directoryForSession(state.sessionId));
  const sendFrame = (state, payload) => {
    publishTransient('extension.custom.frame', payload, state.sessionId, directoryForSession(state.sessionId));
  };

  /**
   * The overlay options, called fresh like Pi does. An options function
   * that throws keeps the last options it returned: the extension's error
   * must never escape into a render timer, where it would end the daemon.
   */
  const resolveOptions = (state, surface) => {
    let { options } = surface;
    if (typeof options === 'function') {
      try {
        options = surface.lastOptions = options();
      } catch (error) {
        if (!surface.optionsFailed) onError(state.sessionId, 'overlayOptions', error);
        surface.optionsFailed = true;
        options = surface.lastOptions;
      }
    }
    return options && typeof options === 'object' ? options : undefined;
  };

  /** Whether an overlay's own `visible()` rule shows it at the driver's size. */
  const fitsScreen = (state, surface) => {
    if (!surface.overlay) return true;
    const visible = resolveOptions(state, surface)?.visible;
    if (typeof visible !== 'function') return true;
    try {
      return visible(state.viewport.screenColumns, state.viewport.rows) !== false;
    } catch {
      return true;
    }
  };

  /**
   * Shown, focusable and able to take input. The extension's own
   * `setHidden(true)` always hides; the size rule yields to the user's Show
   * (`reveal`).
   */
  const isVisible = (state, surface) => !surface.hidden && (surface.revealed || fitsScreen(state, surface));

  // ---------------------------------------------------------------- focus

  const setComponentFocused = (component, focused) => {
    if (!component || typeof component !== 'object' || !('focused' in component)) return;
    try {
      component.focused = focused;
    } catch {
      // A read-only focus flag only loses the cursor.
    }
  };

  const projectMeta = (state, surface) => ({
    surfaceId: surface.id,
    ...(surface.parentId ? { parentId: surface.parentId } : {}),
    title: surface.title,
    mode: surface.overlay ? 'overlay' : 'inline',
    capturing: surface.capturing,
    hidden: surface.hidden,
    ...(surface.revealed ? { revealed: true } : {}),
    focused: state.focus?.surface === surface,
    z: surface.z,
    ...(surface.blocked ? { blocked: surface.blocked } : {}),
  });
  const publishMeta = (state, surface) => send(state, 'extension.custom', projectMeta(state, surface));

  /** Gives a surface, or a component inside it, the keys. `null` takes them from all. */
  const focusSurface = (state, surface, component = surface?.component) => {
    const previous = state.focus;
    if (surface && !isOpen(state, surface)) return;
    if (previous?.surface === surface && previous?.component === component) return;
    setComponentFocused(previous?.component, false);
    state.focus = surface ? { surface, component } : null;
    setComponentFocused(component, true);
    // Focus moves the cursor, so both surfaces render again.
    for (const changed of new Set([previous?.surface, surface])) {
      if (!changed || !isOpen(state, changed)) continue;
      if (previous?.surface !== surface) publishMeta(state, changed);
      scheduleRender(state, changed);
    }
  };

  /** Focuses the topmost visible capturing overlay, else the top inline surface. */
  const focusTop = (state, except) => {
    const others = state.surfaces.filter((surface) => surface !== except);
    const [overlay] = others
      .filter((surface) => surface.overlay && surface.capturing && isVisible(state, surface))
      .sort((a, b) => b.z - a.z);
    focusSurface(state, overlay ?? others.findLast((surface) => !surface.overlay) ?? null);
  };

  /** Brings a surface to the front and gives it the keys. */
  const raiseSurface = (state, surface) => {
    state.z += 1;
    surface.z = state.z;
    focusSurface(state, surface);
  };

  // ---------------------------------------------------------------- frames

  const renderSurface = (state, surface) => {
    const { visibleWidth, sliceByColumn, cursorMarker, fakeCursorStart, fakeCursorEnd, resolveOverlayLayout } = tui;
    const { columns, screenColumns, rows } = state.viewport;
    const { overlay, component } = surface;
    // Pi falls back to the component's own width without options.
    const options = overlay
      ? resolveOptions(state, surface) ?? (Number.isFinite(component.width) ? { width: component.width } : undefined)
      : undefined;
    const sizing = overlay ? resolveOverlayLayout(options, 0, screenColumns, rows) : { width: columns };
    const width = Math.max(1, sizing.width);
    const raw = component.render(width);
    let cursor = null;
    const lines = (Array.isArray(raw) ? raw : []).slice(0, Math.min(MAX_FRAME_LINES, sizing.maxHeight ?? Infinity)).map((line, row) => {
      let text = capLine(String(line ?? ''));
      const marker = text.indexOf(cursorMarker);
      if (marker !== -1) {
        if (state.focus?.surface === surface) cursor ??= { row, col: visibleWidth(text.slice(0, marker)) };
        text = text.replaceAll(cursorMarker, '');
      }
      // Fake cursors (unfocused editors) become reverse video, as Pi draws
      // them; every other private APC marker is dropped.
      text = text.replaceAll(fakeCursorStart, '\x1b[7m').replaceAll(fakeCursorEnd, '\x1b[27m').replace(OTHER_APC, '');
      // Pi cuts overlay lines to the declared width before compositing.
      if (overlay && visibleWidth(text) > width) text = sliceByColumn(text, 0, width, true);
      return redactLine(text);
    });
    let layout = null;
    if (overlay) {
      const { row, col } = resolveOverlayLayout(options, lines.length, screenColumns, rows);
      layout = { row, col, width, height: lines.length };
    }
    return {
      lines,
      cells: lines.map((line) => wideCellsFor(line, visibleWidth)),
      // What every frame message carries, whether it holds all lines or a patch.
      shape: { length: lines.length, cursor, layout, visible: isVisible(state, surface), columns: width, screenColumns, rows },
    };
  };

  /** Full frame payload for a surface's current frame. */
  const fullFrame = ({ id, frame }) => {
    const cells = Object.fromEntries(Object.entries(frame.cells).filter(([, value]) => value));
    return {
      surfaceId: id,
      version: frame.version,
      ...frame.shape,
      lines: frame.lines,
      ...(Object.keys(cells).length > 0 ? { cells } : {}),
    };
  };

  const flushSurface = (state, surface) => {
    let next;
    try {
      next = renderSurface(state, surface);
    } catch (error) {
      onError(state.sessionId, 'render', error);
      // A component that cannot render is closed, never left half-shown.
      // Deferred so a failure during open still finds its owner.
      queueMicrotask(() => endSurface(state, surface, 'cancelled'));
      return;
    }
    const { lines, cells, shape } = next;
    const previous = surface.frame;
    const changes = previous ? lines.flatMap((line, index) => (
      previous.lines[index] === line && same(previous.cells[index], cells[index])
        ? []
        : [{ index, line, ...(cells[index] ? { cells: cells[index] } : {}) }]
    )) : [];
    if (previous && changes.length === 0 && same(previous.shape, shape)) return;
    surface.frame = { ...next, version: (previous?.version ?? 0) + 1 };
    const isSameSize = previous && ['columns', 'screenColumns', 'rows'].every((key) => previous.shape[key] === shape[key]);
    sendFrame(state, isSameSize && changes.length * 2 <= lines.length
      ? { surfaceId: surface.id, version: surface.frame.version, ...shape, base: previous.version, changes }
      : fullFrame(surface));
  };

  const flush = (state) => {
    state.renderTimer = undefined;
    state.lastFlushAt = Date.now();
    const dirty = [...state.dirty];
    state.dirty.clear();
    for (const surface of dirty) if (isOpen(state, surface)) flushSurface(state, surface);
  };

  function scheduleRender(state, surface) {
    if (!isOpen(state, surface)) return;
    state.dirty.add(surface);
    // The first change after a quiet spell draws on the next tick, so a key
    // shows at once; changes within 33 ms of the last draw wait out the rest
    // of it, so an animating component still sends about 30 frames a second.
    // Changes made in one turn (a batch of keys) still share one draw.
    state.renderTimer ??= setTimeout(() => flush(state), Math.max(0, FRAME_INTERVAL_MS - (Date.now() - state.lastFlushAt)));
  }

  // ---------------------------------------------------------------- surfaces

  /** Ends a surface that is still open: `custom()` resolves `undefined`. */
  const endSurface = (state, surface, reason) => {
    if (!isOpen(state, surface)) return;
    if (surface.settle) surface.settle(reason);
    else removeSurface(state, surface, reason);
  };

  const closePendingInput = (state, surface) => {
    if (!surface.waitsForUser) return;
    surface.waitsForUser = false;
    pendingInput.close(state.sessionId, surface.id);
  };

  const removeSurface = (state, surface, reason) => {
    if (!isOpen(state, surface)) return;
    // Nested overlays a component opened go with it.
    for (const child of state.surfaces.filter((candidate) => candidate.parentId === surface.id)) {
      removeSurface(state, child, reason);
    }
    state.surfaces.splice(state.surfaces.indexOf(surface), 1);
    state.dirty.delete(surface);
    closePendingInput(state, surface);
    send(state, 'extension.custom.dismiss', { surfaceId: surface.id, reason });
    if (state.focus?.surface === surface) {
      setComponentFocused(state.focus.component, false);
      state.focus = null;
      focusTop(state);
    }
    // The driver and client sizes stay: the next surface starts from the last
    // applied viewport.
    if (state.surfaces.length === 0) {
      clearTimers(state);
      state.opener = null;
    }
  };

  /** True for `root` and the overlays it opened; those never open others of their own. */
  const isWithin = (surface, root) => surface === root || surface.parentId === root.id;

  /**
   * Keys reach a capturing surface, or a non-capturing one while it or an
   * overlay it opened holds focus: in Pi `nonCapturing` only keeps an
   * overlay from taking focus when shown, and `handle.focus()` (or a click
   * the component answers with `focus`) gives it the keys.
   */
  const holdsFocus = (state, surface) => Boolean(state.focus && isWithin(state.focus.surface, surface));
  const takesKeys = (state, surface) => surface.capturing || holdsFocus(state, surface);

  /**
   * Overlays one `custom()` call opened through `tui.showOverlay`: children
   * of its surface, or, while its factory still runs, the ones it showed so
   * far. Never another call's overlays.
   */
  const ownedOverlays = (state, owner) => state.surfaces.filter((surface) => (
    owner.surface ? surface.parentId === owner.surface.id : owner.early.includes(surface)
  ));

  const addSurface = (state, { component, overlay, options, title, parentId, blocked, settle }) => {
    if (!isLive(state)) throw new Error('The session closed before the extension surface opened.');
    state.z += 1;
    const surface = {
      id: `custom-${randomUUID()}`,
      parentId,
      component,
      overlay,
      options,
      title,
      blocked,
      settle,
      hidden: false,
      revealed: false,
      z: state.z,
      frame: null,
      waitsForUser: false,
    };
    surface.capturing = !(overlay && resolveOptions(state, surface)?.nonCapturing === true);
    state.surfaces.push(surface);
    try {
      if (surface.capturing && !parentId) {
        surface.waitsForUser = true;
        pendingInput.open({
          sessionId: state.sessionId,
          directory: directoryForSession(state.sessionId),
          requestId: surface.id,
          kind: blocked?.kind === 'permission' ? 'approval' : 'input',
        });
      }
      // Focusing publishes the surface; otherwise publish it here.
      if (surface.capturing && isVisible(state, surface)) focusSurface(state, surface);
      else publishMeta(state, surface);
      flushSurface(state, surface);
    } catch (error) {
      // Never leave a surface half-open: it would hold its pending-input
      // entry and block idle disposal with nothing able to close it.
      removeSurface(state, surface, 'cancelled');
      throw error;
    }
    return surface;
  };

  const setHidden = (state, surface, hidden) => {
    if (surface.hidden === hidden || !isOpen(state, surface)) return;
    surface.hidden = hidden;
    if (hidden && state.focus?.surface === surface) focusTop(state, surface);
    if (!hidden && surface.capturing && isVisible(state, surface)) raiseSurface(state, surface);
    publishMeta(state, surface);
    scheduleRender(state, surface);
  };

  const makeHandle = (state, surface) => ({
    // Pi removes a hidden custom() overlay but leaves its promise to
    // `done()`. Keep the record so `done()` still settles it, and let
    // the user close it from the pending strip.
    hide: () => (surface.settle ? setHidden(state, surface, true) : removeSurface(state, surface, 'done')),
    setHidden: (hidden) => setHidden(state, surface, Boolean(hidden)),
    isHidden: () => surface.hidden,
    focus: () => {
      if (!isOpen(state, surface) || !isVisible(state, surface)) return;
      raiseSurface(state, surface);
      publishMeta(state, surface);
    },
    unfocus: (options) => {
      if (state.focus?.surface !== surface) return;
      const target = options?.target && state.surfaces.find((candidate) => candidate.component === options.target);
      if (target) focusSurface(state, target);
      else focusTop(state, surface);
    },
    isFocused: () => state.focus?.surface === surface,
    getBounds: () => {
      const layout = surface.frame?.shape.layout;
      return layout ? { ...layout } : undefined;
    },
  });

  /**
   * The TUI handed to one `custom()` call's factory. `owner` holds what that
   * call has opened: its surface, once it exists, and before that `early`,
   * the overlays its factory showed.
   */
  const createTui = (state, owner, title) => ({
    ...TUI_WITHOUT_TERMINAL,
    terminal: {
      get columns() { return state.viewport.screenColumns; },
      get rows() { return state.viewport.rows; },
      kittyProtocolActive: false,
      write: nothing,
    },
    children: [],
    render: () => [],
    requestRender: () => {
      if (owner.surface) scheduleRender(state, owner.surface);
      for (const surface of ownedOverlays(state, owner)) scheduleRender(state, surface);
    },
    setFocus: (component) => {
      if (!component) {
        focusSurface(state, null);
        return;
      }
      // A component that is no surface is a child of this one, such as an
      // Input inside a Container: keys go to it directly, as in Pi.
      const target = state.surfaces.find((surface) => surface.component === component) ?? owner.surface;
      if (target) focusSurface(state, target, component);
    },
    getFocusedComponent: () => state.focus?.component ?? null,
    showOverlay: (component, options) => {
      // After the session closed, or after this command ended (an
      // extension may keep its tui and call this from a timer), a late
      // overlay is never shown: its parent is gone. The handle stays
      // callable as one for a removed overlay.
      if (!isLive(state) || owner.settled) return makeHandle(state, { hidden: false, frame: null });
      const surface = addSurface(state, { component, overlay: true, options, title, parentId: owner.surface?.id });
      if (!owner.surface) owner.early.push(surface);
      return makeHandle(state, surface);
    },
    hideOverlay: () => {
      const [nested] = ownedOverlays(state, owner).sort((a, b) => b.z - a.z);
      if (nested) removeSurface(state, nested, 'done');
    },
    hasOverlay: () => state.surfaces.some((surface) => surface.overlay && isVisible(state, surface)),
    // The terminal is never handed to an extension.
    stop: refuseTerminal,
    start: refuseTerminal,
  });

  // ---------------------------------------------------------------- custom()

  /** `ctx.ui.custom()` for one session. */
  const open = async (sessionId, factory, options) => {
    if (typeof factory !== 'function') return undefined;
    tui ??= await loadPiTui(agentDir);
    const state = stateFor(sessionId);
    if (state.surfaces.filter((surface) => surface.settle).length >= MAX_SURFACES_PER_SESSION) {
      throw new Error('Too many extension surfaces are open in this session.');
    }
    const title = plainText(describeOrigin(sessionId) ?? '', MAX_TITLE_CHARS) || 'Extension';
    const owner = { surface: undefined, early: [], settled: false };
    const outcome = Promise.withResolvers();
    let component;
    const end = (reason, settle) => {
      if (owner.settled) return;
      owner.settled = true;
      for (const surface of owner.surface ? [owner.surface] : owner.early) removeSurface(state, surface, reason);
      disposeComponent(component);
      settle();
      onSettled(sessionId);
    };
    const finish = (result, reason) => end(reason, () => outcome.resolve(result));
    const show = async () => {
      component = await factory(createTui(state, owner, title), theme, tui.keybindings, (result) => finish(result, 'done'));
      // done() called during construction: Pi never shows the component.
      if (owner.settled) {
        disposeComponent(component);
        return;
      }
      // Nothing to draw, or the session closed or reloaded while an async
      // factory ran: resolve as the session closing would have.
      if (typeof component?.render !== 'function' || !isLive(state)) {
        finish(undefined, 'cancelled');
        return;
      }
      preferOpener(state);
      owner.surface = addSurface(state, {
        component,
        overlay: options?.overlay === true,
        options: options?.overlayOptions,
        title,
        blocked: normalizeBlocked(options?.blocked),
        settle: (reason) => finish(undefined, reason),
      });
      // A factory may show overlays before its own surface exists (Pi's
      // overlay focus demo does). They belong to that surface: its Close and
      // its end take them along, and keys sent to it reach them.
      for (const surface of owner.early.filter((early) => isOpen(state, early))) {
        surface.parentId = owner.surface.id;
        closePendingInput(state, surface);
        publishMeta(state, surface);
      }
      if (owner.surface.overlay && typeof options.onHandle === 'function') {
        try {
          options.onHandle(makeHandle(state, owner.surface));
        } catch (error) {
          onError(sessionId, 'onHandle', error);
        }
      }
    };
    show().catch((error) => end('cancelled', () => {
      onError(sessionId, 'factory', error);
      outcome.reject(error);
    }));
    return outcome.promise;
  };

  // ---------------------------------------------------------------- size

  /** Applies the driver's viewport once it settled. */
  const applyViewport = (state) => {
    clearTimeout(state.sizeTimer);
    state.sizeTimer = setTimeout(() => resizeTo(state), SIZE_SETTLE_MS);
  };

  const resizeTo = (state) => {
    clearTimeout(state.sizeTimer);
    state.sizeTimer = undefined;
    const next = state.clients.get(state.driver);
    if (!next || same(next, state.viewport)) return;
    state.viewport = next;
    for (const surface of [...state.surfaces]) {
      try {
        surface.component.invalidate?.();
      } catch {
        // A failing invalidate still renders at the new size.
      }
    }
    // An overlay the user asked to see that fits the new size is shown by
    // its own rule again, so a later, narrower size hides it as before.
    for (const surface of state.surfaces) {
      if (!surface.revealed || !fitsScreen(state, surface)) continue;
      surface.revealed = false;
      publishMeta(state, surface);
    }
    // `visible()` can change with the size; focus follows what is shown.
    if (!state.focus || !isVisible(state, state.focus.surface)) focusTop(state);
    for (const surface of state.surfaces) scheduleRender(state, surface);
  };

  const setDriver = (state, clientId) => {
    state.driver = clientId;
    state.opener = null;
  };

  const recordClient = (state, clientId, viewport, claim) => {
    if (!clientId) return;
    const normalized = normalizeCustomViewport(viewport);
    if (normalized) {
      state.clients.delete(clientId);
      state.clients.set(clientId, normalized);
      if (state.clients.size > MAX_CLIENTS_PER_SESSION) {
        const [oldest] = state.clients.keys();
        state.clients.delete(oldest);
        if (state.driver === oldest) state.driver = null;
      }
    }
    // The client whose prompt opened the surface drives once it reports
    // its size, unless another client acted first.
    if ((claim || !state.driver || state.opener === clientId) && state.clients.has(clientId)) setDriver(state, clientId);
    if (state.driver === clientId) applyViewport(state);
  };

  /**
   * A new top-level surface is drawn at the size of the client that sent
   * the prompt that opened it: the device that ran the command sees it at
   * its own width. Its size applies now if known, else when it reports.
   */
  const preferOpener = (state) => {
    const opener = openerClientFor(state.sessionId);
    if (!opener) return;
    if (!state.clients.has(opener)) state.opener = opener;
    else {
      const isNew = state.driver !== opener;
      setDriver(state, opener);
      if (isNew) applyViewport(state);
    }
  };

  // ------------------------------------------------------------------ mouse

  const clickCount = (state, component, x, y) => {
    const now = Date.now();
    const previous = state.lastClick;
    const count = previous && now - previous.at <= DOUBLE_CLICK_MS && previous.component === component
      && previous.x === x && previous.y === y
      ? (previous.count % 3) + 1
      : 1;
    state.lastClick = { at: now, count, component, x, y };
    return count;
  };

  /**
   * One SGR mouse report for a surface, routed the way pi-tui's
   * alternate-screen TUI routes it: a press goes to the component under the
   * pointer, which keeps the rest of the gesture; a release on the press
   * cell adds a click with its count; wheel steps carry `wheelDelta`.
   */
  const mouseItem = (state, surface, match) => {
    const code = Number(match[1]);
    const x = Math.max(0, Number(match[2]) - 1);
    const y = Math.max(0, Number(match[3]) - 1);
    const release = match[4] === 'm';
    const wheel = (code & 64) !== 0;
    if (wheel && release) return;

    let render = false;
    /**
     * Hands an event to the surface, or to the component that holds the
     * gesture, and applies the answer as pi-tui does: `focus` gives it the
     * keys (an overlay's own component, as Pi keeps overlays as focus
     * owners), `capture` routes the rest of the gesture to it.
     */
    const dispatch = (type, target, extra) => {
      // Coordinates are cells local to the surface's frame, which is also its
      // "screen": the browser reports them per surface. The width is the one
      // the component last rendered at, which containers compare against
      // their recorded child layout.
      const event = {
        type,
        button: wheel ? 'none' : MOUSE_BUTTONS[code & 3],
        x,
        y,
        screenX: x,
        screenY: y,
        width: Math.max(1, surface.frame?.shape.columns ?? 1),
        height: Math.max(1, surface.frame?.lines.length ?? 1),
        shift: (code & 4) !== 0,
        alt: (code & 8) !== 0,
        ctrl: (code & 16) !== 0,
        ...extra,
      };
      let result;
      try {
        result = target
          ? tui.dispatchMouseEvent(target.component, tui.retargetMouseEvent(event, target))
          : tui.dispatchMouseEvent(surface.component, event);
      } catch (error) {
        onError(state.sessionId, 'mouse', error);
      }
      if (!result) return undefined;
      if (type === 'press' && !target) state.mouse = { surface, target: result.target, x, y, moved: false };
      const focusBefore = state.focus;
      if (result.focus) {
        focusSurface(state, surface, surface.overlay ? undefined : (result.focusTarget ?? result.target?.component));
      }
      if (result.capture && state.mouse?.surface === surface) state.mouse.target = result.target ?? state.mouse.target;
      render ||= result.render ?? (state.focus !== focusBefore || ['press', 'click', 'drag', 'wheel'].includes(type));
      return result;
    };

    if (state.mouse?.surface !== surface) state.mouse = null;
    const gesture = state.mouse;
    const isMotion = (code & 32) !== 0;
    if (wheel) dispatch('wheel', undefined, { wheelDelta: code & 1 ? 1 : -1 });
    else {
      const motion = MOUSE_BUTTONS[code & 3] === 'none' ? 'move' : 'drag';
      const type = release ? 'release' : isMotion ? motion : 'press';
      const target = gesture?.target;
      if (target && (x !== gesture.x || y !== gesture.y)) {
        gesture.moved = true;
        state.lastClick = null;
      }
      dispatch(type, target);
      if (target && release) {
        if (!gesture.moved && isOpen(state, surface)) {
          dispatch('click', target, { clickCount: clickCount(state, target.component, x, y) });
        }
        state.mouse = null;
      }
    }
    // PiChamber sends no extension shortcuts (Pi's way back into a side
    // panel such as pi-btw's), so a press on a non-capturing overlay that
    // takes keys gives it focus when its component did not take it.
    if (!release && !wheel && !isMotion && typeof surface.component.handleInput === 'function'
      && isOpen(state, surface) && isVisible(state, surface) && !takesKeys(state, surface)) {
      raiseSurface(state, surface);
      publishMeta(state, surface);
      render = true;
    }
    if (render) scheduleRender(state, surface);
  };

  // ---------------------------------------------------------------- commands

  /** Pi's TUI renders after every key it hands to a component. False when the component threw. */
  const pressKey = (state, { surface, component }, key) => {
    try {
      component.handleInput?.(key);
      return true;
    } catch (error) {
      onError(state.sessionId, 'input', error);
      return false;
    } finally {
      scheduleRender(state, surface);
    }
  };

  /**
   * Keys and mouse reports from a client. Items are terminal byte sequences,
   * one key, one bracketed paste or one SGR mouse report each, already split
   * the way Pi's stdin buffer splits. Keys go to a capturing surface, which
   * takes focus first, as a click does in Pi; mouse reports go to any shown
   * surface and move focus only when the component asks for it.
   */
  const input = ({ sessionId, surfaceId, clientId, viewport, items }) => {
    const { state, surface } = find(sessionId, surfaceId);
    if (!surface) return { accepted: false };
    recordClient(state, clientId, viewport, true);
    // The surface is open but takes no input right now (hidden at the
    // driver's size, or non-capturing without focus and this is not the
    // mouse): drop it, as Pi's TUI would. It is still open, so this is not
    // the "not open" answer that makes a client drop the surface.
    if (!isVisible(state, surface) || (!takesKeys(state, surface) && !items.some(isMouseReport))) {
      return { accepted: true, delivered: false };
    }
    let focused = false;
    for (const item of items) {
      if (!isOpen(state, surface)) break;
      if (isMouseReport(item)) {
        // Pi's TUI never hands a mouse report to handleInput, even one it
        // cannot parse.
        const match = SGR_MOUSE.exec(item);
        if (match) mouseItem(state, surface, match);
        continue;
      }
      if (!takesKeys(state, surface)) continue;
      // Keys for a surface whose child component or nested overlay holds
      // focus go there; any other surface takes focus first.
      if (!focused) {
        focused = true;
        if (!holdsFocus(state, surface)) focusSurface(state, surface);
      }
      // Keys typed at this surface stay with it and the overlays it opened.
      // Once a key closed it (Enter on a confirm), the rest of the batch is
      // dropped rather than landing in whatever surface took focus next.
      if (!holdsFocus(state, surface)) break;
      pressKey(state, state.focus, item);
    }
    return { accepted: true };
  };

  /** A client's viewport. `claim` makes it the driver (open or focus). */
  const reportViewport = ({ sessionId, clientId, viewport, claim }) => {
    const state = sessions.get(sessionId);
    if (!state?.surfaces.length) return { accepted: false };
    recordClient(state, clientId, viewport, claim);
    return { accepted: true };
  };

  /**
   * The host Esc button (`extensions.custom.close`). Pi has no host Close:
   * components end on their own keys, and extensions that keep a handle to
   * their overlay (pi-btw) track it open until their Esc handler runs. So
   * the button presses Esc for the user, once per press, and does nothing a
   * typed Esc would not: it goes where a key typed at the surface would (an
   * overlay it opened and focused, such as a confirmation, else its own
   * component), even when the surface is non-capturing, unfocused, or
   * hidden, so it never reaches another surface or the session's turn. A
   * component that stays open (an Esc that only stopped a running answer,
   * or one it ignores) stays open, as in Pi. Only a target with no
   * `handleInput`, or whose Esc throws, can never take the key, so the
   * surface ends at once: `custom()` resolves `undefined`, nested overlays
   * go with it, and the dismissal is `cancelled`.
   */
  const close = ({ sessionId, surfaceId, clientId, viewport }) => {
    const { state, surface } = find(sessionId, surfaceId);
    if (!surface) return { closed: false };
    recordClient(state, clientId, viewport, true);
    const target = holdsFocus(state, surface) ? state.focus : { surface, component: surface.component };
    if (typeof target.component?.handleInput !== 'function' || !pressKey(state, target, '\x1b')) {
      endSurface(state, surface, 'cancelled');
    }
    return { closed: true };
  };

  /**
   * Brings a panel a command opened with `tui.showOverlay` to the front and
   * gives it the keys, as `handle.focus()` would: the browser's tab stack
   * calls this when the user picks a tab. Only nested overlays are offered
   * as tabs, so only they are accepted. The panel's family redraws, since
   * extensions read `isFocused()` while rendering.
   */
  const focus = ({ sessionId, surfaceId, clientId, viewport }) => {
    const { state, surface } = find(sessionId, surfaceId);
    if (!surface?.parentId || !isVisible(state, surface)) return { focused: false };
    recordClient(state, clientId, viewport, true);
    raiseSurface(state, surface);
    publishMeta(state, surface);
    for (const candidate of state.surfaces) {
      if (candidate.id === surface.parentId || candidate.parentId === surface.parentId) scheduleRender(state, candidate);
    }
    return { focused: true };
  };

  /**
   * The user's Show and Hide for an overlay its own `visible()` rule keeps
   * off the driver's screen (`extensions.custom.reveal`), such as a prompt
   * that asks for 80 columns, opened from a phone. Pi has no such switch: a
   * terminal that narrow goes without the overlay. Here the session may be
   * waiting on it, so the user can ask for it. While revealed it is laid
   * out, focused and takes input like any other overlay, at the size of the
   * client that asked (pi-tui clamps its width to that screen). Hide puts it
   * away again without ending it. Only a command's own overlay is offered,
   * as only it has a row in the browser, and `setHidden(true)` still hides
   * it: that is the extension's choice, not a size rule.
   */
  const reveal = ({ sessionId, surfaceId, clientId, viewport, revealed }) => {
    const { state, surface } = find(sessionId, surfaceId);
    if (!surface) return { accepted: false };
    recordClient(state, clientId, viewport, true);
    // A press, not a drag: a size waiting to settle applies now, so the rule
    // is judged at the screen the user is looking at, not the one it replaces.
    if (state.sizeTimer) resizeTo(state);
    // `invalidate()` is extension code and may have ended the surface.
    if (!isOpen(state, surface)) return { accepted: false };
    const next = revealed && surface.overlay && !surface.parentId && !fitsScreen(state, surface);
    if (surface.revealed === next) return { accepted: true };
    surface.revealed = next;
    // Focus follows what is shown, as with `setHidden`.
    const visible = isVisible(state, surface);
    if (visible && surface.capturing) raiseSurface(state, surface);
    if (!visible && state.focus?.surface === surface) focusTop(state, surface);
    publishMeta(state, surface);
    scheduleRender(state, surface);
    return { accepted: true };
  };

  /** Current full frames of a session, or of all of them, for a client that attached by replay. */
  const keyframes = (sessionId) => [...sessions.values()]
    .filter((state) => !sessionId || state.sessionId === sessionId)
    .flatMap((state) => state.surfaces
      .filter((surface) => surface.frame)
      .map((surface) => ({ sessionId: state.sessionId, payload: fullFrame(surface) })));

  /** Publishes full frames again, for a client that missed a patch. */
  const refresh = ({ sessionId, surfaceId }) => {
    const missed = keyframes(sessionId).filter(({ payload }) => !surfaceId || payload.surfaceId === surfaceId);
    for (const { payload } of missed) sendFrame(sessions.get(sessionId), payload);
    return { refreshed: missed.length > 0 };
  };

  /** Ends every surface of a session (or all sessions) with `reason`. */
  const clear = (sessionId, reason = 'session-closed') => {
    for (const state of [...sessions.values()]) {
      if (sessionId && state.sessionId !== sessionId) continue;
      for (const surface of [...state.surfaces].reverse()) endSurface(state, surface, reason);
      clearTimers(state);
      sessions.delete(state.sessionId);
    }
  };

  const hasOpenSurfaces = (sessionId) => Boolean(sessions.get(sessionId)?.surfaces.length);

  /** Surface stack with full frames, for snapshots and `sessions.open`. */
  const snapshot = (sessionId) => {
    if (!hasOpenSurfaces(sessionId)) return undefined;
    const state = sessions.get(sessionId);
    return state.surfaces.map((surface) => ({
      ...projectMeta(state, surface),
      ...(surface.frame ? { frame: fullFrame(surface) } : {}),
    }));
  };

  return { open, input, reportViewport, close, focus, reveal, refresh, clear, snapshot, keyframes, hasOpenSurfaces };
};
