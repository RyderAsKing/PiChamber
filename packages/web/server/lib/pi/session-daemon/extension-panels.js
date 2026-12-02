// Panels declared by Pi extensions.
//
// An extension puts a panel on PiChamber's rail with
// `pichamber.panel(ctx, panel)`. Panels are live state of one running session:
// never written to the session file, sent in every snapshot, and gone when
// the session ends.
//
//   pichamber.panel(ctx, { id: 'crew', title: 'Crew', count: 2, body: { blocks } });
//   pichamber.panel(ctx, { id: 'board', title: 'Board', body: { html, data } });
//   pichamber.panel(ctx, { id: 'crew', count: 0 });      // given top-level fields replace
//   pichamber.panel(ctx, { id: 'board', body: { data } }); // new data, same page
//   pichamber.panel(ctx, { id: 'crew', remove: true });
//
// Ids are per session (the daemon cannot tell which extension called), so a
// second declaration of an id updates the first. Blocks follow the vocabulary
// cards share (`../extension-blocks.js`); an HTML body is drawn by the
// browser in a sandboxed frame, and this module checks only its size.

import {
  ICON_PATTERN,
  PANEL_ID_PATTERN,
  cleanLine,
  isRecord,
  normalizeBlocks,
} from '../extension-blocks.js';

const ATTENTION = new Set(['warning', 'error']);
export const MAX_PANELS_PER_SESSION = 8;
const MAX_PANEL_BYTES = 256 * 1024;
const PANEL_PUBLISH_DELAY_MS = 100;
export const PANEL_CALLS_PER_SECOND = 10;
export const PANEL_CALL_BURST = 60;
const PANEL_STALE_GRACE_MS = 3_000;
// Top-level fields an update may clear with `null`.
const CLEARABLE = ['icon', 'badge', 'count', 'attention', 'body'];

const panelBytes = (panel) => Buffer.byteLength(JSON.stringify(panel), 'utf8');

/**
 * Check one `pichamber.panel` payload. Returns `{ remove: true, id }`,
 * `{ patch }` (the fields given, cleaned; `null` clears an optional field),
 * or `{ error }` naming the problem.
 */
export const parseExtensionPanelPatch = (raw) => {
  if (!isRecord(raw)) return { error: 'a panel is an object' };
  if (typeof raw.id !== 'string' || !PANEL_ID_PATTERN.test(raw.id)) {
    return { error: '`id` is lowercase letters, digits and dashes, up to 40' };
  }
  const id = raw.id;
  if (raw.remove === true) return { remove: true, id };
  const patch = { id };
  if (raw.title !== undefined) {
    const title = cleanLine(raw.title, 40);
    if (!title) return { error: '`title` is a string of up to 40 characters' };
    patch.title = title;
  }
  for (const field of CLEARABLE) if (raw[field] === null) patch[field] = null;
  if (raw.icon !== undefined && raw.icon !== null) {
    if (typeof raw.icon !== 'string' || !ICON_PATTERN.test(raw.icon)) return { error: '`icon` is an icon name: lowercase letters, digits and dashes' };
    patch.icon = raw.icon;
  }
  if (raw.badge !== undefined && raw.badge !== null) {
    if (typeof raw.badge !== 'string') return { error: '`badge` is a string of up to 24 characters' };
    const badge = cleanLine(raw.badge, 24);
    patch.badge = badge || null;
  }
  if (raw.count !== undefined && raw.count !== null) {
    if (!Number.isInteger(raw.count) || raw.count < 0 || raw.count > 999) return { error: '`count` is a whole number from 0 to 999' };
    patch.count = raw.count;
  }
  if (raw.attention !== undefined && raw.attention !== null) {
    if (!ATTENTION.has(raw.attention)) return { error: '`attention` is \'warning\', \'error\', or null to clear it' };
    patch.attention = raw.attention;
  }
  if (raw.body !== undefined && raw.body !== null) {
    const body = parsePanelBody(raw.body);
    if (body.error) return body;
    patch.body = body.body;
  }
  return { patch };
};

/**
 * `data` for an HTML body: anything JSON can carry. Returns `{ data }` (a
 * copy, so the extension's own object can change afterwards) or `{ error }`.
 */
const parsePanelData = (raw) => {
  if (raw === undefined) return { data: undefined };
  let json;
  try {
    json = JSON.stringify(raw);
  } catch {
    return { error: '`body.data` is not JSON (a cycle, or a BigInt)' };
  }
  return { data: json === undefined ? undefined : JSON.parse(json) };
};

/**
 * A body is `{ blocks }`, `{ html, data? }`, or `{ data }` alone, which keeps
 * the panel's current HTML (the merge in `apply` checks it has some).
 */
const parsePanelBody = (raw) => {
  if (!isRecord(raw)) return { error: '`body` is `{ blocks }` or `{ html, data? }`' };
  if (raw.blocks !== undefined && (raw.html !== undefined || raw.data !== undefined)) {
    return { error: '`body` is `{ blocks }` or `{ html, data? }`, not both' };
  }
  if (raw.html !== undefined || raw.data !== undefined) {
    if (raw.html !== undefined && (typeof raw.html !== 'string' || raw.html.trim() === '')) return { error: '`body.html` is a string of HTML' };
    const data = parsePanelData(raw.data);
    if (data.error) return data;
    return {
      body: {
        ...(raw.html !== undefined ? { html: raw.html } : {}),
        ...(data.data !== undefined ? { data: data.data } : {}),
      },
    };
  }
  const checked = normalizeBlocks(raw.blocks, { where: '`body.blocks`' });
  if (checked.error) return { error: checked.error };
  return { body: { blocks: checked.blocks } };
};

/** Apply a patch: given fields replace, `null` clears, missing fields stay. */
const mergePanel = (current, patch) => {
  const next = { ...(current ?? {}) };
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete next[key];
    else next[key] = value;
  }
  // Stable field order, so equal panels serialize equally.
  return {
    id: next.id,
    title: next.title,
    ...(next.icon !== undefined ? { icon: next.icon } : {}),
    ...(next.badge !== undefined ? { badge: next.badge } : {}),
    ...(next.count !== undefined ? { count: next.count } : {}),
    ...(next.attention !== undefined ? { attention: next.attention } : {}),
    ...(next.body !== undefined ? { body: next.body } : {}),
  };
};

/**
 * Check a whole panel, as published or in a snapshot (the server's route
 * checks every frame with this). Returns the cleaned panel or null.
 */
export const normalizeExtensionPanel = (raw) => {
  const parsed = parseExtensionPanelPatch(raw);
  if (!parsed.patch || !parsed.patch.title) return null;
  // A whole panel's HTML body has its HTML; `{ data }` alone is an update.
  if (parsed.patch.body && !parsed.patch.body.blocks && parsed.patch.body.html === undefined) return null;
  const panel = mergePanel(undefined, parsed.patch);
  return panelBytes(panel) <= MAX_PANEL_BYTES ? panel : null;
};

/**
 * Check one published `extension.panel` payload (the server's route checks
 * every frame with this). Returns the cleaned payload or null:
 * `{ id, removed: true }`, `{ panel }`, `{ panel, keepBody: true }` (no
 * body: clients keep theirs), or `{ panel, keepHtml: true }` (a body with
 * `data` only: clients keep their HTML).
 */
export const normalizeExtensionPanelEvent = (payload) => {
  if (!isRecord(payload)) return null;
  if (payload.removed === true) {
    if (typeof payload.id !== 'string' || !PANEL_ID_PATTERN.test(payload.id)) return null;
    return { id: payload.id, removed: true };
  }
  if (!isRecord(payload.panel)) return null;
  if (payload.keepHtml === true) {
    const { body, ...header } = payload.panel;
    const panel = normalizeExtensionPanel(header);
    if (!panel || !isRecord(body) || body.html !== undefined || body.blocks !== undefined) return null;
    const data = parsePanelData(body.data);
    if (data.error) return null;
    const withData = { ...panel, body: data.data !== undefined ? { data: data.data } : {} };
    return panelBytes(withData) <= MAX_PANEL_BYTES ? { panel: withData, keepHtml: true } : null;
  }
  const panel = normalizeExtensionPanel(payload.panel);
  if (!panel) return null;
  if (payload.keepBody === true && panel.body === undefined) return { panel, keepBody: true };
  return { panel };
};

/**
 * Per-session panel state. `publish(sessionId, payload)` sends
 * `extension.panel` live: `{ panel }` (coalesced per panel, 100 ms trailing,
 * latest state wins; an update that changes nothing is not sent; one that
 * leaves the body as last sent goes without it, with `keepBody: true`) or
 * `{ id, removed: true }` (at once).
 *
 * Calls are metered per session: 10 a second with bursts of 60. A call over
 * the meter is held, not rejected: held calls for one panel merge like
 * updates do, and the merged update applies as soon as the meter allows, so
 * the last state an extension sends always lands. A held update that turns
 * out invalid is dropped, since its call has already resolved.
 *
 * A runtime recreation (extension reload, plugin or settings change) keeps a
 * session's panels and marks them stale (`markStale`). `sessionStarted`, once
 * the new runtime's `session_start` has run, gives the extensions 3 seconds
 * to declare them again; a panel still stale then is removed. A stale panel
 * does not hold a place against the limit: a new panel takes it.
 */
export const createExtensionPanels = ({
  publish,
  now = () => Date.now(),
  setTimer = (callback, ms) => setTimeout(callback, ms),
  clearTimer = (timer) => clearTimeout(timer),
}) => {
  // sessionId -> {
  //   panels: Map<id, { panel, json, stale, publishedBodyJson, publishedHtml }>, publishTimers: Map<id, timer>,
  //   staleTimer, meter: { tokens, at }, held: Map<id, { raw, replace }>, heldTimer,
  // }
  const bySession = new Map();

  const stateFor = (sessionId) => {
    let state = bySession.get(sessionId);
    if (!state) {
      state = {
        panels: new Map(),
        publishTimers: new Map(),
        staleTimer: undefined,
        meter: { tokens: PANEL_CALL_BURST, at: now() },
        held: new Map(),
        heldTimer: undefined,
      };
      bySession.set(sessionId, state);
    }
    return state;
  };

  const unref = (timer) => {
    timer?.unref?.();
    return timer;
  };

  const refill = (meter) => {
    const at = now();
    meter.tokens = Math.min(PANEL_CALL_BURST, meter.tokens + ((at - meter.at) * PANEL_CALLS_PER_SECOND) / 1000);
    meter.at = at;
  };

  const takeCall = (state) => {
    refill(state.meter);
    if (state.meter.tokens < 1) return false;
    state.meter.tokens -= 1;
    return true;
  };

  const dropIfEmpty = (sessionId, state) => {
    if (state.panels.size > 0 || state.publishTimers.size > 0 || state.staleTimer || state.held.size > 0) return;
    // The meter outlives an empty session only while it is still refilling.
    refill(state.meter);
    if (state.meter.tokens < PANEL_CALL_BURST) return;
    bySession.delete(sessionId);
  };

  // A body is most of a panel and usually unchanged when only the count,
  // badge or attention moves, so such an update is sent without it, marked
  // `keepBody`: clients keep the body they have. Snapshots are always whole.
  const schedulePublish = (sessionId, state, id) => {
    if (state.publishTimers.has(id)) return;
    state.publishTimers.set(id, unref(setTimer(() => {
      state.publishTimers.delete(id);
      const entry = state.panels.get(id);
      if (!entry) return;
      const body = entry.panel.body;
      const bodyJson = body === undefined ? undefined : JSON.stringify(body);
      const { body: _body, ...header } = entry.panel;
      if (bodyJson !== undefined && bodyJson === entry.publishedBodyJson) {
        publish(sessionId, { panel: header, keepBody: true });
        return;
      }
      entry.publishedBodyJson = bodyJson;
      // An HTML body whose page is unchanged sends its data alone: the
      // page stays loaded and gets the new data.
      if (body?.html !== undefined && body.html === entry.publishedHtml) {
        publish(sessionId, { panel: { ...header, body: body.data !== undefined ? { data: body.data } : {} }, keepHtml: true });
        return;
      }
      entry.publishedHtml = body?.html;
      publish(sessionId, { panel: entry.panel });
    }, PANEL_PUBLISH_DELAY_MS)));
  };

  const removePanel = (sessionId, state, id) => {
    const timer = state.publishTimers.get(id);
    if (timer !== undefined) {
      clearTimer(timer);
      state.publishTimers.delete(id);
    }
    if (!state.panels.delete(id)) return false;
    publish(sessionId, { id, removed: true });
    return true;
  };

  /** Check and apply one call that the meter let through. */
  const apply = (sessionId, state, raw) => {
    const parsed = parseExtensionPanelPatch(raw);
    if (parsed.error) return parsed;
    if (parsed.remove) {
      removePanel(sessionId, state, parsed.id);
      return { ok: true };
    }
    const current = state.panels.get(parsed.patch.id);
    if (!current) {
      if (!parsed.patch.title) return { error: `panel "${parsed.patch.id}" is new and needs a \`title\`` };
      if (state.panels.size >= MAX_PANELS_PER_SESSION) {
        // A stale panel gives up its place; a live one never does.
        const stale = [...state.panels.entries()].find(([, entry]) => entry.stale);
        if (!stale) return { error: `a session holds up to ${MAX_PANELS_PER_SESSION} panels; remove one first` };
        removePanel(sessionId, state, stale[0]);
      }
    }
    let patch = parsed.patch;
    if (patch.body && !patch.body.blocks && patch.body.html === undefined) {
      // `{ data }` alone keeps the page the panel has.
      const html = current?.panel.body?.html;
      if (html === undefined) return { error: `panel "${patch.id}" has no \`body.html\` to give \`data\` to` };
      patch = { ...patch, body: { html, ...patch.body } };
    }
    const merged = mergePanel(current?.panel, patch);
    const json = JSON.stringify(merged);
    if (Buffer.byteLength(json, 'utf8') > MAX_PANEL_BYTES) return { error: `a panel is at most ${MAX_PANEL_BYTES / 1024} KB as JSON` };
    if (current && current.json === json) {
      // Unchanged: clients already have it. A declaration after a runtime
      // recreation still clears the stale mark.
      current.stale = false;
      return { ok: true };
    }
    // Stored from its JSON, so later changes to the extension's own objects
    // never reach daemon state unchecked.
    state.panels.set(merged.id, {
      panel: JSON.parse(json),
      json,
      stale: false,
      publishedBodyJson: current?.publishedBodyJson,
      publishedHtml: current?.publishedHtml,
    });
    schedulePublish(sessionId, state, merged.id);
    return { ok: true };
  };

  const flushHeld = (sessionId) => {
    const state = bySession.get(sessionId);
    if (!state) return;
    state.heldTimer = undefined;
    for (const [id, entry] of [...state.held.entries()]) {
      if (!takeCall(state)) break;
      state.held.delete(id);
      if (entry.replace) removePanel(sessionId, state, id);
      apply(sessionId, state, entry.raw);
    }
    if (state.held.size > 0) scheduleHeld(sessionId, state);
    else dropIfEmpty(sessionId, state);
  };

  const scheduleHeld = (sessionId, state) => {
    if (state.heldTimer !== undefined) return;
    state.heldTimer = unref(setTimer(() => flushHeld(sessionId), Math.ceil(1000 / PANEL_CALLS_PER_SECOND)));
  };

  /**
   * Keep a call the meter turned away. Top-level fields merge the way
   * updates do; a removal replaces whatever was held, and an update held
   * after a removal re-creates the panel from that update alone.
   */
  const hold = (sessionId, state, id, raw) => {
    const previous = state.held.get(id);
    if (raw.remove === true) {
      state.held.set(id, { raw: { id, remove: true }, replace: false });
    } else if (previous?.raw.remove === true) {
      state.held.set(id, { raw: { ...raw }, replace: true });
    } else {
      const merged = { ...(previous?.raw ?? {}), ...raw };
      // `body: { data }` alone keeps the page; a page held before it stays.
      const before = previous?.raw.body;
      if (isRecord(raw.body) && raw.body.html === undefined && raw.body.blocks === undefined && isRecord(before) && typeof before.html === 'string') {
        merged.body = { html: before.html, ...raw.body };
      }
      state.held.set(id, { raw: merged, replace: previous?.replace ?? false });
    }
    scheduleHeld(sessionId, state);
  };

  /**
   * One `pichamber.panel` call. Returns `{ ok: true }` (applied, or held for
   * the meter) or `{ error }`; the caller rejects with a TypeError naming it.
   */
  const set = (sessionId, raw) => {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return { error: 'the session is no longer available' };
    // Checked before holding, so a malformed call still rejects.
    if (!isRecord(raw)) return { error: 'a panel is an object' };
    if (typeof raw.id !== 'string' || !PANEL_ID_PATTERN.test(raw.id)) {
      return { error: '`id` is lowercase letters, digits and dashes, up to 40' };
    }
    const state = stateFor(sessionId);
    // A panel with held calls keeps its order: later calls queue behind them.
    if (state.held.has(raw.id) || !takeCall(state)) {
      hold(sessionId, state, raw.id, raw);
      return { ok: true };
    }
    const result = apply(sessionId, state, raw);
    dropIfEmpty(sessionId, state);
    return result;
  };

  /** Drop a session's panels and timers, telling clients each one is gone. */
  const clear = (sessionId) => {
    const state = bySession.get(sessionId);
    if (!state) return;
    bySession.delete(sessionId);
    if (state.staleTimer !== undefined) clearTimer(state.staleTimer);
    if (state.heldTimer !== undefined) clearTimer(state.heldTimer);
    for (const timer of state.publishTimers.values()) clearTimer(timer);
    for (const id of state.panels.keys()) publish(sessionId, { id, removed: true });
  };

  /** The runtime is being recreated: keep the panels, marked stale. */
  const markStale = (sessionId) => {
    const state = bySession.get(sessionId);
    if (!state) return;
    if (state.staleTimer !== undefined) {
      clearTimer(state.staleTimer);
      state.staleTimer = undefined;
    }
    for (const entry of state.panels.values()) entry.stale = true;
  };

  const removeStale = (sessionId) => {
    const state = bySession.get(sessionId);
    if (!state) return;
    if (state.staleTimer !== undefined) {
      clearTimer(state.staleTimer);
      state.staleTimer = undefined;
    }
    for (const [id, entry] of [...state.panels.entries()]) if (entry.stale) removePanel(sessionId, state, id);
    dropIfEmpty(sessionId, state);
  };

  /** The new runtime's `session_start` has run: stale panels get 3 seconds. */
  const sessionStarted = (sessionId) => {
    const state = bySession.get(sessionId);
    if (!state || ![...state.panels.values()].some((entry) => entry.stale)) return;
    if (state.staleTimer !== undefined) clearTimer(state.staleTimer);
    state.staleTimer = unref(setTimer(() => {
      state.staleTimer = undefined;
      removeStale(sessionId);
    }, PANEL_STALE_GRACE_MS));
  };

  /**
   * After a recreation: a session that has no runtime now never gets a new
   * `session_start`, so its stale panels go at once.
   */
  const removeStaleWhere = (shouldRemove) => {
    for (const [sessionId, state] of [...bySession.entries()]) {
      if (![...state.panels.values()].some((entry) => entry.stale)) continue;
      if (shouldRemove(sessionId)) removeStale(sessionId);
    }
  };

  const snapshot = (sessionId) => {
    const state = bySession.get(sessionId);
    return state?.panels.size ? [...state.panels.values()].map((entry) => entry.panel) : undefined;
  };

  const sessionIds = () => [...bySession.keys()];

  return { set, clear, markStale, sessionStarted, removeStaleWhere, snapshot, sessionIds };
};
