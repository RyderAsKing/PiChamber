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
const PANEL_CALLS_PER_SECOND = 10;
const PANEL_CALL_BURST = 60;
const PANEL_STALE_GRACE_MS = 3_000;

const isWithinLimit = (json) => Buffer.byteLength(json, 'utf8') <= MAX_PANEL_BYTES;
const isPanelId = (id) => typeof id === 'string' && PANEL_ID_PATTERN.test(id);
/** `body: { data }` alone is an update: the panel keeps the page it has. */
const isDataOnly = (body) => isRecord(body) && body.html === undefined && body.blocks === undefined;

// What an update may set, in the order a panel is written. Every field but
// the title is optional, and an update clears it with `null`.
const FIELDS = {
  title: {
    read: (value) => cleanLine(value, 40) || undefined,
    error: '`title` is a string of up to 40 characters',
  },
  icon: {
    read: (value) => (typeof value === 'string' && ICON_PATTERN.test(value) ? value : undefined),
    error: '`icon` is an icon name: lowercase letters, digits and dashes',
  },
  badge: {
    read: (value) => (typeof value === 'string' ? cleanLine(value, 24) || null : undefined),
    error: '`badge` is a string of up to 24 characters',
  },
  count: {
    read: (value) => (Number.isInteger(value) && value >= 0 && value <= 999 ? value : undefined),
    error: '`count` is a whole number from 0 to 999',
  },
  attention: {
    read: (value) => (ATTENTION.has(value) ? value : undefined),
    error: '`attention` is \'warning\', \'error\', or null to clear it',
  },
};

const checkPanelCall = (raw) => {
  if (!isRecord(raw)) return { error: 'a panel is an object' };
  return isPanelId(raw.id) ? {} : { error: '`id` is lowercase letters, digits and dashes, up to 40' };
};

/**
 * Check one `pichamber.panel` payload. Returns `{ remove: true, id }`,
 * `{ patch }` (the fields given, cleaned; `null` clears an optional field),
 * or `{ error }` naming the problem.
 */
export const parseExtensionPanelPatch = (raw) => {
  const checked = checkPanelCall(raw);
  if (checked.error) return checked;
  const { id } = raw;
  if (raw.remove === true) return { remove: true, id };
  const patch = { id };
  for (const [field, { read, error }] of Object.entries(FIELDS)) {
    if (raw[field] === undefined) continue;
    patch[field] = raw[field] === null && field !== 'title' ? null : read(raw[field]);
    if (patch[field] === undefined) return { error };
  }
  if (raw.body === null) patch.body = null;
  else if (raw.body !== undefined) {
    const { body, error } = parsePanelBody(raw.body);
    if (error) return { error };
    patch.body = body;
  }
  return { patch };
};

/**
 * `data` for an HTML body: anything JSON can carry. Returns `{ data }` (a
 * copy, so the extension's own object can change afterwards) or `{ error }`.
 */
const parsePanelData = (raw) => {
  try {
    const json = JSON.stringify(raw);
    return { data: json === undefined ? undefined : JSON.parse(json) };
  } catch {
    return { error: '`body.data` is not JSON (a cycle, or a BigInt)' };
  }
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
    const { html } = raw;
    return { body: { ...(html === undefined ? {} : { html }), ...(data.data === undefined ? {} : data) } };
  }
  const checked = normalizeBlocks(raw.blocks, { where: '`body.blocks`' });
  return checked.error ? checked : { body: { blocks: checked.blocks } };
};

/** Apply a patch: given fields replace, `null` clears, missing fields stay. The field order is fixed, so equal panels serialize equally. */
const mergePanel = (current, patch) => {
  const next = { ...current, ...patch };
  return Object.fromEntries(['id', ...Object.keys(FIELDS), 'body']
    .filter((field) => next[field] !== undefined && next[field] !== null)
    .map((field) => [field, next[field]]));
};

/**
 * Check a whole panel, as published or in a snapshot (the server's route
 * checks every frame with this). Returns the cleaned panel or null.
 */
export const normalizeExtensionPanel = (raw) => {
  const { patch } = parseExtensionPanelPatch(raw);
  if (!patch?.title || isDataOnly(patch.body)) return null;
  const panel = mergePanel(undefined, patch);
  return isWithinLimit(JSON.stringify(panel)) ? panel : null;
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
  if (payload.removed === true) return isPanelId(payload.id) ? { id: payload.id, removed: true } : null;
  if (!isRecord(payload.panel)) return null;
  if (payload.keepHtml === true) {
    const { body, ...header } = payload.panel;
    const panel = normalizeExtensionPanel(header);
    if (!panel || !isDataOnly(body)) return null;
    const { data, error } = parsePanelData(body.data);
    if (error) return null;
    const withData = { ...panel, body: data === undefined ? {} : { data } };
    return isWithinLimit(JSON.stringify(withData)) ? { panel: withData, keepHtml: true } : null;
  }
  const panel = normalizeExtensionPanel(payload.panel);
  if (!panel) return null;
  return payload.keepBody === true && !panel.body ? { panel, keepBody: true } : { panel };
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
export const createExtensionPanels = ({ publish }) => {
  // sessionId -> {
  //   panels: Map<id, { panel, json, stale, publishTimer, publishedBodyJson, publishedHtml }>,
  //   held: Map<id, { raw, replace }>, heldTimer, staleTimer, meter: { tokens, at },
  // }
  const bySession = new Map();

  const stateFor = (sessionId) => {
    if (!bySession.has(sessionId)) {
      bySession.set(sessionId, { panels: new Map(), held: new Map(), meter: { tokens: PANEL_CALL_BURST, at: Date.now() } });
    }
    return bySession.get(sessionId);
  };

  const refill = (meter) => {
    const at = Date.now();
    meter.tokens = Math.min(PANEL_CALL_BURST, meter.tokens + ((at - meter.at) * PANEL_CALLS_PER_SECOND) / 1000);
    meter.at = at;
  };

  const takeCall = ({ meter }) => {
    refill(meter);
    if (meter.tokens < 1) return false;
    meter.tokens -= 1;
    return true;
  };

  const dropIfEmpty = (sessionId, state) => {
    if (state.panels.size > 0 || state.held.size > 0) return;
    // The meter outlives an empty session only while it is still refilling.
    refill(state.meter);
    if (state.meter.tokens < PANEL_CALL_BURST) return;
    clearTimeout(state.staleTimer);
    bySession.delete(sessionId);
  };

  // A body is most of a panel and usually unchanged when only the count,
  // badge or attention moves, so such an update is sent without it, marked
  // `keepBody`: clients keep the body they have. An HTML body whose page is
  // unchanged sends its data alone: the page stays loaded and gets the new
  // data. Snapshots are always whole.
  const publishPanel = (sessionId, entry) => {
    entry.publishTimer = undefined;
    const { body, ...header } = entry.panel;
    const bodyJson = body && JSON.stringify(body);
    if (body && bodyJson === entry.publishedBodyJson) {
      publish(sessionId, { panel: header, keepBody: true });
      return;
    }
    entry.publishedBodyJson = bodyJson;
    if (body?.html !== undefined && body.html === entry.publishedHtml) {
      const { html: _html, ...data } = body;
      publish(sessionId, { panel: { ...header, body: data }, keepHtml: true });
      return;
    }
    entry.publishedHtml = body?.html;
    publish(sessionId, { panel: entry.panel });
  };

  const removePanel = (sessionId, state, id) => {
    const entry = state.panels.get(id);
    if (!entry) return;
    clearTimeout(entry.publishTimer);
    state.panels.delete(id);
    publish(sessionId, { id, removed: true });
  };

  /** Check and apply one call that the meter let through. */
  const apply = (sessionId, state, raw) => {
    const { error, remove, id, patch } = parseExtensionPanelPatch(raw);
    if (error) return { error };
    if (remove) {
      removePanel(sessionId, state, id);
      return { ok: true };
    }
    let entry = state.panels.get(patch.id);
    if (!entry) {
      if (!patch.title) return { error: `panel "${patch.id}" is new and needs a \`title\`` };
      if (state.panels.size >= MAX_PANELS_PER_SESSION) {
        // A stale panel gives up its place; a live one never does.
        const stale = [...state.panels].find(([, { stale }]) => stale);
        if (!stale) return { error: `a session holds up to ${MAX_PANELS_PER_SESSION} panels; remove one first` };
        removePanel(sessionId, state, stale[0]);
      }
    }
    if (isDataOnly(patch.body)) {
      const html = entry?.panel.body?.html;
      if (html === undefined) return { error: `panel "${patch.id}" has no \`body.html\` to give \`data\` to` };
      patch.body = { html, ...patch.body };
    }
    const json = JSON.stringify(mergePanel(entry?.panel, patch));
    if (!isWithinLimit(json)) return { error: `a panel is at most ${MAX_PANEL_BYTES / 1024} KB as JSON` };
    if (!entry) {
      entry = {};
      state.panels.set(patch.id, entry);
    }
    // Any declaration after a runtime recreation clears the stale mark.
    entry.stale = false;
    if (entry.json === json) return { ok: true };
    // Stored from its JSON, so later changes to the extension's own objects
    // never reach daemon state unchecked.
    entry.json = json;
    entry.panel = JSON.parse(json);
    entry.publishTimer ??= setTimeout(() => publishPanel(sessionId, entry), PANEL_PUBLISH_DELAY_MS).unref();
    return { ok: true };
  };

  const scheduleHeld = (sessionId, state) => {
    state.heldTimer ??= setTimeout(() => {
      state.heldTimer = undefined;
      for (const [id, { raw, replace }] of state.held) {
        if (!takeCall(state)) break;
        state.held.delete(id);
        if (replace) removePanel(sessionId, state, id);
        apply(sessionId, state, raw);
      }
      if (state.held.size > 0) scheduleHeld(sessionId, state);
      else dropIfEmpty(sessionId, state);
    }, 1000 / PANEL_CALLS_PER_SECOND).unref();
  };

  /**
   * Keep a call the meter turned away. Top-level fields merge the way
   * updates do; a removal replaces whatever was held, and an update held
   * after a removal re-creates the panel from that update alone.
   */
  const hold = (sessionId, state, raw) => {
    const previous = state.held.get(raw.id);
    const isRemoval = raw.remove === true;
    const followsRemoval = previous?.raw.remove === true;
    const held = isRemoval || followsRemoval ? { ...raw } : { ...previous?.raw, ...raw };
    // A page held before new data for it stays.
    const html = followsRemoval ? undefined : previous?.raw.body?.html;
    if (!isRemoval && isDataOnly(raw.body) && typeof html === 'string') held.body = { html, ...raw.body };
    state.held.set(raw.id, { raw: held, replace: !isRemoval && (followsRemoval || Boolean(previous?.replace)) });
    scheduleHeld(sessionId, state);
  };

  /**
   * One `pichamber.panel` call. Returns `{ ok: true }` (applied, or held for
   * the meter) or `{ error }`; the caller rejects with a TypeError naming it.
   */
  const set = (sessionId, raw) => {
    if (!sessionId) return { error: 'the session is no longer available' };
    // Checked before holding, so a malformed call still rejects.
    const checked = checkPanelCall(raw);
    if (checked.error) return checked;
    const state = stateFor(sessionId);
    // A panel with held calls keeps its order: later calls queue behind them.
    if (state.held.has(raw.id) || !takeCall(state)) {
      hold(sessionId, state, raw);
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
    clearTimeout(state.staleTimer);
    clearTimeout(state.heldTimer);
    for (const id of state.panels.keys()) removePanel(sessionId, state, id);
  };

  /** The runtime is being recreated: keep the panels, marked stale. */
  const markStale = (sessionId) => {
    const state = bySession.get(sessionId);
    if (!state) return;
    clearTimeout(state.staleTimer);
    for (const entry of state.panels.values()) entry.stale = true;
  };

  const removeStale = (sessionId, state) => {
    clearTimeout(state.staleTimer);
    for (const [id, { stale }] of state.panels) if (stale) removePanel(sessionId, state, id);
    dropIfEmpty(sessionId, state);
  };
  const hasStale = (state) => [...state.panels.values()].some(({ stale }) => stale);

  /** The new runtime's `session_start` has run: stale panels get 3 seconds. */
  const sessionStarted = (sessionId) => {
    const state = bySession.get(sessionId);
    if (!state || !hasStale(state)) return;
    clearTimeout(state.staleTimer);
    state.staleTimer = setTimeout(() => removeStale(sessionId, state), PANEL_STALE_GRACE_MS).unref();
  };

  /**
   * After a recreation: a session that has no runtime now never gets a new
   * `session_start`, so its stale panels go at once.
   */
  const removeStaleWhere = (shouldRemove) => {
    for (const [sessionId, state] of bySession) if (hasStale(state) && shouldRemove(sessionId)) removeStale(sessionId, state);
  };

  const snapshot = (sessionId) => {
    const panels = [...bySession.get(sessionId)?.panels.values() ?? []];
    return panels.length > 0 ? panels.map(({ panel }) => panel) : undefined;
  };

  return { set, clear, markStale, sessionStarted, removeStaleWhere, snapshot, sessionIds: () => [...bySession.keys()] };
};
