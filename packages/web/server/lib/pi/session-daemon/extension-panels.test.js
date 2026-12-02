import { describe, expect, it } from 'vitest';

import {
  MAX_PANELS_PER_SESSION,
  PANEL_CALL_BURST,
  createExtensionPanels,
  normalizeExtensionPanel,
  normalizeExtensionPanelEvent,
  parseExtensionPanelPatch,
} from './extension-panels.js';

const BODY = { blocks: [{ component: 'markdown', props: { body: 'Two agents working.' } }] };

// A clock and timers the test moves by hand.
const createFakeTimers = () => {
  let time = 0;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => time,
    setTimer: (callback, ms) => {
      const id = nextId;
      nextId += 1;
      timers.set(id, { at: time + ms, callback });
      return id;
    },
    clearTimer: (id) => { timers.delete(id); },
    advance(ms) {
      const until = time + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, timer]) => timer.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        time = due[1].at;
        due[1].callback();
      }
      time = until;
    },
    pending: () => timers.size,
  };
};

const setup = () => {
  const timers = createFakeTimers();
  const events = [];
  const panels = createExtensionPanels({
    publish: (sessionId, payload) => events.push({ sessionId, ...payload }),
    now: timers.now,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });
  return { timers, events, panels };
};

describe('parseExtensionPanelPatch', () => {
  it('cleans the fields given and leaves the rest out', () => {
    expect(parseExtensionPanelPatch({ id: 'crew', title: ` Crew\nboard ${'x'.repeat(50)}`, icon: 'robot-2', badge: ` ${'b'.repeat(30)} `, count: 2, attention: 'warning', body: BODY, extra: 1 }))
      .toEqual({ patch: { id: 'crew', title: `Crew board ${'x'.repeat(29)}`, icon: 'robot-2', badge: 'b'.repeat(24), count: 2, attention: 'warning', body: BODY } });
    expect(parseExtensionPanelPatch({ id: 'crew', count: 0 })).toEqual({ patch: { id: 'crew', count: 0 } });
    expect(parseExtensionPanelPatch({ id: 'crew', attention: null, badge: null })).toEqual({ patch: { id: 'crew', attention: null, badge: null } });
    expect(parseExtensionPanelPatch({ id: 'crew', remove: true, title: 'ignored' })).toEqual({ remove: true, id: 'crew' });
  });

  it('names what is wrong', () => {
    for (const [bad, reason] of [
      [null, /object/],
      [{ id: 'Crew' }, /`id`/],
      [{ id: 'x'.repeat(41) }, /`id`/],
      [{ id: 'crew', title: ' ' }, /`title`/],
      [{ id: 'crew', icon: '../x' }, /`icon`/],
      [{ id: 'crew', badge: 3 }, /`badge`/],
      [{ id: 'crew', count: 1000 }, /`count`/],
      [{ id: 'crew', count: 1.5 }, /`count`/],
      [{ id: 'crew', attention: 'info' }, /`attention`/],
      [{ id: 'crew', body: [] }, /`body`/],
      [{ id: 'crew', body: { html: '' } }, /`body.html`/],
      [{ id: 'crew', body: { html: 3 } }, /`body.html`/],
      [{ id: 'crew', body: { html: '<p>', blocks: [] } }, /not both/],
      [{ id: 'crew', body: { html: '<p>', data: { n: 1n } } }, /JSON/],
      [{ id: 'crew', body: { blocks: [{ component: 'chart' }] } }, /component/],
    ]) {
      expect(parseExtensionPanelPatch(bad).error).toMatch(reason);
    }
  });
});

describe('HTML bodies', () => {
  it('takes { html, data? }, and data alone as an update', () => {
    expect(parseExtensionPanelPatch({ id: 'board', title: 'Board', body: { html: '<p>Hi</p>', data: { n: 1, skip: undefined } } }))
      .toEqual({ patch: { id: 'board', title: 'Board', body: { html: '<p>Hi</p>', data: { n: 1 } } } });
    expect(parseExtensionPanelPatch({ id: 'board', body: { data: [1, 2] } })).toEqual({ patch: { id: 'board', body: { data: [1, 2] } } });
    // A whole panel needs its page.
    expect(normalizeExtensionPanel({ id: 'board', title: 'Board', body: { html: '<p>' } })).toEqual({ id: 'board', title: 'Board', body: { html: '<p>' } });
    expect(normalizeExtensionPanel({ id: 'board', title: 'Board', body: { data: 1 } })).toBeNull();
  });

  it('keeps the page for a data-only update, and sends the data alone while the page is unchanged', () => {
    const { timers, events, panels } = setup();
    expect(panels.set('s1', { id: 'board', title: 'Board', body: { data: 1 } }).error).toMatch(/no `body.html`/);
    panels.set('s1', { id: 'board', title: 'Board', body: { html: '<p>Page</p>', data: { n: 1 } } });
    timers.advance(100);
    panels.set('s1', { id: 'board', body: { data: { n: 2 } } });
    timers.advance(100);
    panels.set('s1', { id: 'board', count: 3 });
    timers.advance(100);
    panels.set('s1', { id: 'board', body: { html: '<p>New</p>' } });
    timers.advance(100);
    expect(events).toEqual([
      { sessionId: 's1', panel: { id: 'board', title: 'Board', body: { html: '<p>Page</p>', data: { n: 1 } } } },
      { sessionId: 's1', panel: { id: 'board', title: 'Board', body: { data: { n: 2 } } }, keepHtml: true },
      { sessionId: 's1', panel: { id: 'board', title: 'Board', count: 3 }, keepBody: true },
      { sessionId: 's1', panel: { id: 'board', title: 'Board', count: 3, body: { html: '<p>New</p>' } } },
    ]);
    // Snapshots are always whole.
    expect(panels.snapshot('s1')[0].body).toEqual({ html: '<p>New</p>' });
  });

  it('a data-only update held behind a page keeps that page', () => {
    const { timers, panels } = setup();
    for (let index = 0; index < PANEL_CALL_BURST; index += 1) panels.set('s1', { id: 'other', title: 'Other', count: index });
    panels.set('s1', { id: 'board', title: 'Board', body: { html: '<p>Page</p>', data: 1 } });
    panels.set('s1', { id: 'board', body: { data: 2 } });
    timers.advance(100);
    expect(panels.snapshot('s1').find((panel) => panel.id === 'board').body).toEqual({ html: '<p>Page</p>', data: 2 });
  });
});

describe('normalizeExtensionPanelEvent', () => {
  it('checks each event shape', () => {
    const panel = { id: 'board', title: 'Board', body: { html: '<p>' } };
    expect(normalizeExtensionPanelEvent({ panel })).toEqual({ panel });
    expect(normalizeExtensionPanelEvent({ id: 'board', removed: true })).toEqual({ id: 'board', removed: true });
    expect(normalizeExtensionPanelEvent({ id: 'Bad', removed: true })).toBeNull();
    expect(normalizeExtensionPanelEvent({ panel: { id: 'board', title: 'Board' }, keepBody: true })).toEqual({ panel: { id: 'board', title: 'Board' }, keepBody: true });
    expect(normalizeExtensionPanelEvent({ panel, keepBody: true })).toEqual({ panel });
    expect(normalizeExtensionPanelEvent({ panel: { id: 'board', title: 'Board', body: { data: { n: 2 } } }, keepHtml: true }))
      .toEqual({ panel: { id: 'board', title: 'Board', body: { data: { n: 2 } } }, keepHtml: true });
    // keepHtml carries data only.
    expect(normalizeExtensionPanelEvent({ panel, keepHtml: true })).toBeNull();
    expect(normalizeExtensionPanelEvent({ panel: { id: 'board', title: 'Board', body: { data: 'x'.repeat(300_000) } }, keepHtml: true })).toBeNull();
  });
});

describe('normalizeExtensionPanel', () => {
  it('takes a whole panel and refuses one without a title or over 256 KB', () => {
    expect(normalizeExtensionPanel({ id: 'crew', title: 'Crew', count: 1, extra: 1 })).toEqual({ id: 'crew', title: 'Crew', count: 1 });
    expect(normalizeExtensionPanel({ id: 'crew', count: 1 })).toBeNull();
    expect(normalizeExtensionPanel({ id: 'crew', remove: true })).toBeNull();
    const big = { blocks: Array.from({ length: 100 }, () => ({ component: 'code', props: { code: 'x'.repeat(3_000) } })) };
    expect(normalizeExtensionPanel({ id: 'crew', title: 'Crew', body: big })).toBeNull();
  });
});

describe('createExtensionPanels', () => {
  it('merges top-level fields and publishes the latest state once per 100 ms', () => {
    const { timers, events, panels } = setup();
    expect(panels.set('s1', { id: 'crew', title: 'Crew', badge: '2 working', count: 2, body: BODY })).toEqual({ ok: true });
    expect(panels.set('s1', { id: 'crew', count: 1, attention: 'error' })).toEqual({ ok: true });
    // The snapshot is current at once; the event waits for the window.
    expect(panels.snapshot('s1')).toEqual([{ id: 'crew', title: 'Crew', badge: '2 working', count: 1, attention: 'error', body: BODY }]);
    expect(events).toEqual([]);
    timers.advance(99);
    expect(events).toEqual([]);
    timers.advance(1);
    expect(events).toEqual([{ sessionId: 's1', panel: { id: 'crew', title: 'Crew', badge: '2 working', count: 1, attention: 'error', body: BODY } }]);

    // `null` clears an optional field; missing fields stay.
    panels.set('s1', { id: 'crew', attention: null, body: null });
    timers.advance(100);
    expect(events.at(-1).panel).toEqual({ id: 'crew', title: 'Crew', badge: '2 working', count: 1 });
  });

  it('publishes a removal at once and drops the pending update', () => {
    const { timers, events, panels } = setup();
    panels.set('s1', { id: 'crew', title: 'Crew' });
    timers.advance(100);
    panels.set('s1', { id: 'crew', count: 4 });
    expect(panels.set('s1', { id: 'crew', remove: true })).toEqual({ ok: true });
    expect(events.at(-1)).toEqual({ sessionId: 's1', id: 'crew', removed: true });
    timers.advance(1_000);
    expect(events).toHaveLength(2);
    expect(panels.snapshot('s1')).toBeUndefined();
    // Removing an unknown panel is a no-op, not an error.
    expect(panels.set('s1', { id: 'ghost', remove: true })).toEqual({ ok: true });
    expect(events).toHaveLength(2);
  });

  it('needs a title for a new id, and keeps at most 8 panels', () => {
    const { panels } = setup();
    expect(panels.set('s1', { id: 'crew', count: 1 }).error).toMatch(/needs a `title`/);
    for (let index = 0; index < MAX_PANELS_PER_SESSION; index += 1) {
      expect(panels.set('s1', { id: `p${index}`, title: `P${index}` })).toEqual({ ok: true });
    }
    expect(panels.set('s1', { id: 'ninth', title: 'Ninth' }).error).toMatch(/up to 8 panels/);
    // An existing id still updates; another session has its own 8.
    expect(panels.set('s1', { id: 'p0', count: 3 })).toEqual({ ok: true });
    expect(panels.set('s2', { id: 'ninth', title: 'Ninth' })).toEqual({ ok: true });
  });

  it('refuses a panel over 256 KB and keeps the previous state', () => {
    const { panels } = setup();
    panels.set('s1', { id: 'crew', title: 'Crew', body: BODY });
    const big = { blocks: Array.from({ length: 100 }, () => ({ component: 'code', props: { code: 'x'.repeat(3_000) } })) };
    expect(panels.set('s1', { id: 'crew', body: big }).error).toMatch(/256 KB/);
    expect(panels.snapshot('s1')[0].body).toEqual(BODY);
  });

  it('holds calls past the meter and applies the latest merged state once it allows', () => {
    const { timers, events, panels } = setup();
    for (let index = 0; index < PANEL_CALL_BURST; index += 1) {
      expect(panels.set('s1', { id: 'crew', title: 'Crew', count: index })).toEqual({ ok: true });
    }
    // Over the meter: held, not rejected, and merged at the top level.
    expect(panels.set('s1', { id: 'crew', count: 900, badge: 'Working' })).toEqual({ ok: true });
    expect(panels.set('s1', { id: 'crew', badge: 'Done', attention: 'warning' })).toEqual({ ok: true });
    // A malformed call still rejects at once.
    expect(panels.set('s1', { id: 'Bad Id' }).error).toMatch(/`id`/);
    // Another session has its own meter.
    expect(panels.set('s2', { id: 'crew', title: 'Crew' })).toEqual({ ok: true });
    expect(panels.snapshot('s1')[0]).toEqual({ id: 'crew', title: 'Crew', count: PANEL_CALL_BURST - 1 });
    timers.advance(100);
    expect(panels.snapshot('s1')[0]).toEqual({ id: 'crew', title: 'Crew', badge: 'Done', count: 900, attention: 'warning' });
    timers.advance(100);
    expect(events.filter((event) => event.sessionId === 's1').at(-1)).toEqual({ sessionId: 's1', panel: { id: 'crew', title: 'Crew', badge: 'Done', count: 900, attention: 'warning' } });
    expect(timers.pending()).toBe(0);
  });

  it('a held removal replaces held updates, and an update held after it starts the panel over', () => {
    const { timers, panels } = setup();
    for (let index = 0; index < PANEL_CALL_BURST; index += 1) panels.set('s1', { id: 'crew', title: 'Crew', count: 1, badge: 'Old' });
    panels.set('s1', { id: 'crew', count: 2 });
    panels.set('s1', { id: 'crew', remove: true });
    panels.set('s1', { id: 'crew', title: 'Crew again' });
    timers.advance(100);
    expect(panels.snapshot('s1')).toEqual([{ id: 'crew', title: 'Crew again' }]);
  });

  it('sends an update that leaves the body as last sent without it', () => {
    const { timers, events, panels } = setup();
    panels.set('s1', { id: 'crew', title: 'Crew', count: 1, body: BODY });
    timers.advance(100);
    panels.set('s1', { id: 'crew', count: 2 });
    timers.advance(100);
    panels.set('s1', { id: 'crew', body: { blocks: [] } });
    timers.advance(100);
    expect(events).toEqual([
      { sessionId: 's1', panel: { id: 'crew', title: 'Crew', count: 1, body: BODY } },
      { sessionId: 's1', panel: { id: 'crew', title: 'Crew', count: 2 }, keepBody: true },
      { sessionId: 's1', panel: { id: 'crew', title: 'Crew', count: 2, body: { blocks: [] } } },
    ]);
    // Snapshots are always whole.
    expect(panels.snapshot('s1')[0].body).toEqual({ blocks: [] });
  });

  it('does not send an update that changes nothing', () => {
    const { timers, events, panels } = setup();
    panels.set('s1', { id: 'crew', title: 'Crew', body: BODY });
    timers.advance(100);
    panels.set('s1', { id: 'crew', title: 'Crew', body: BODY });
    timers.advance(100);
    expect(events).toHaveLength(1);
    expect(timers.pending()).toBe(0);
  });

  it('stores a copy, so changing the extension\'s objects afterwards changes nothing', () => {
    const { panels } = setup();
    const blocks = [{ component: 'markdown', props: { body: 'First.' } }];
    panels.set('s1', { id: 'crew', title: 'Crew', body: { blocks } });
    blocks[0].props.body = 'x'.repeat(300_000);
    blocks.push({ component: 'markdown', props: { body: 'Second.' } });
    expect(panels.snapshot('s1')[0].body).toEqual({ blocks: [{ component: 'markdown', props: { body: 'First.' } }] });
  });

  it('lets a new panel take the place of a stale one at the limit', () => {
    const { panels } = setup();
    for (let index = 0; index < MAX_PANELS_PER_SESSION; index += 1) panels.set('s1', { id: `p${index}`, title: `P${index}` });
    panels.markStale('s1');
    panels.set('s1', { id: 'p1', count: 1 });
    expect(panels.set('s1', { id: 'renamed', title: 'Renamed' })).toEqual({ ok: true });
    const ids = panels.snapshot('s1').map((panel) => panel.id);
    expect(ids).toHaveLength(MAX_PANELS_PER_SESSION);
    expect(ids).toContain('p1');
    expect(ids).toContain('renamed');
    expect(ids).not.toContain('p0');
  });

  it('clears a session: removals for each panel, no timers left', () => {
    const { timers, events, panels } = setup();
    panels.set('s1', { id: 'a', title: 'A' });
    panels.set('s1', { id: 'b', title: 'B' });
    panels.clear('s1');
    expect(events).toEqual([{ sessionId: 's1', id: 'a', removed: true }, { sessionId: 's1', id: 'b', removed: true }]);
    expect(timers.pending()).toBe(0);
    expect(panels.snapshot('s1')).toBeUndefined();
    expect(panels.sessionIds()).toEqual([]);
  });

  it('keeps stale panels through a recreation and removes those not declared again 3 s after session_start', () => {
    const { timers, events, panels } = setup();
    panels.set('s1', { id: 'a', title: 'A', count: 1 });
    panels.set('s1', { id: 'b', title: 'B' });
    timers.advance(100);
    events.length = 0;

    panels.markStale('s1');
    // Still in the snapshot, no removal: an open panel does not flash closed.
    expect(panels.snapshot('s1').map((panel) => panel.id)).toEqual(['a', 'b']);
    // The new runtime declares `a` again (merging onto the kept state).
    panels.set('s1', { id: 'a', count: 2 });
    panels.sessionStarted('s1');
    timers.advance(2_999);
    expect(events.filter((event) => event.removed)).toEqual([]);
    timers.advance(1);
    expect(events).toEqual([
      { sessionId: 's1', panel: { id: 'a', title: 'A', count: 2 } },
      { sessionId: 's1', id: 'b', removed: true },
    ]);
    expect(panels.snapshot('s1')).toEqual([{ id: 'a', title: 'A', count: 2 }]);
    expect(timers.pending()).toBe(0);
  });

  it('declared during the grace, a panel stays; a clear during it cancels the sweep', () => {
    const { timers, events, panels } = setup();
    panels.set('s1', { id: 'a', title: 'A' });
    timers.advance(100);
    panels.markStale('s1');
    panels.sessionStarted('s1');
    timers.advance(1_000);
    panels.set('s1', { id: 'a', count: 5 });
    timers.advance(5_000);
    expect(panels.snapshot('s1')).toEqual([{ id: 'a', title: 'A', count: 5 }]);
    expect(events.some((event) => event.removed)).toBe(false);

    panels.markStale('s1');
    panels.sessionStarted('s1');
    panels.clear('s1');
    expect(timers.pending()).toBe(0);
    expect(events.filter((event) => event.removed)).toEqual([{ sessionId: 's1', id: 'a', removed: true }]);
  });

  it('removes at once the stale panels of a session that did not come back', () => {
    const { events, panels } = setup();
    panels.set('gone', { id: 'a', title: 'A' });
    panels.set('back', { id: 'b', title: 'B' });
    panels.markStale('gone');
    panels.markStale('back');
    panels.removeStaleWhere((sessionId) => sessionId === 'gone');
    expect(events.filter((event) => event.removed)).toEqual([{ sessionId: 'gone', id: 'a', removed: true }]);
    expect(panels.snapshot('gone')).toBeUndefined();
    expect(panels.snapshot('back')).toHaveLength(1);
  });

  it('does nothing at session_start when no panel is stale', () => {
    const { timers, panels } = setup();
    panels.sessionStarted('s1');
    panels.set('s1', { id: 'a', title: 'A' });
    timers.advance(100);
    panels.sessionStarted('s1');
    expect(timers.pending()).toBe(0);
  });
});
