import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createComposerControls, parseComposerControl } from './extension-controls.js';
import {
  createExtensionPanels,
  normalizeExtensionPanel,
  normalizeExtensionPanelEvent,
  parseExtensionPanelPatch,
} from './extension-panels.js';

const BODY = { blocks: [{ component: 'markdown', props: { body: 'Two agents working.' } }] };
const TOO_BIG = { blocks: Array.from({ length: 100 }, () => ({ component: 'code', props: { code: 'x'.repeat(3_000) } })) };
const OK = { ok: true };

describe('one panel call', () => {
  it.each([
    ['cleans its text', { id: 'crew', title: ` Crew\nboard ${'x'.repeat(50)}`, icon: 'robot-2', badge: ` ${'b'.repeat(30)} `, count: 2, attention: 'warning', body: BODY, extra: 1 },
      { patch: { id: 'crew', title: `Crew board ${'x'.repeat(29)}`, icon: 'robot-2', badge: 'b'.repeat(24), count: 2, attention: 'warning', body: BODY } }],
    ['keeps a zero count', { id: 'crew', count: 0 }, { patch: { id: 'crew', count: 0 } }],
    ['clears with null', { id: 'crew', attention: null, badge: null }, { patch: { id: 'crew', attention: null, badge: null } }],
    ['removes, whatever else it says', { id: 'crew', remove: true, title: 'ignored' }, { remove: true, id: 'crew' }],
    ['carries a page with data', { id: 'crew', body: { html: '<p>Hi</p>', data: { n: 1, skip: undefined } } },
      { patch: { id: 'crew', body: { html: '<p>Hi</p>', data: { n: 1 } } } }],
    ['carries data alone', { id: 'crew', body: { data: [1, 2] } }, { patch: { id: 'crew', body: { data: [1, 2] } } }],
  ])('%s', (_name, call, parsed) => {
    expect(parseExtensionPanelPatch(call)).toEqual(parsed);
  });

  it.each([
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
  ])('names what is wrong (%#)', (call, reason) => {
    expect(parseExtensionPanelPatch(call).error).toMatch(reason);
  });
});

// The server's route checks every panel a daemon sends with these.
describe('a panel on its way to a client', () => {
  const page = { id: 'board', title: 'Board', body: { html: '<p>' } };
  const header = { id: 'board', title: 'Board' };
  const withData = (data) => ({ ...header, body: { data } });

  it.each([
    [{ ...page, extra: 1 }, page],
    [{ id: 'board', count: 1 }, null],
    [{ id: 'board', remove: true }, null],
    [withData(1), null],
    [{ ...header, body: TOO_BIG }, null],
  ])('is whole, clean and small enough (%#)', (sent, passed) => {
    expect(normalizeExtensionPanel(sent)).toEqual(passed);
  });

  it.each([
    [{ panel: page }, { panel: page }],
    [{ id: 'board', removed: true }, { id: 'board', removed: true }],
    [{ id: 'Bad', removed: true }, null],
    [{ panel: header, keepBody: true }, { panel: header, keepBody: true }],
    [{ panel: page, keepBody: true }, { panel: page }],
    [{ panel: withData({ n: 2 }), keepHtml: true }, { panel: withData({ n: 2 }), keepHtml: true }],
    [{ panel: page, keepHtml: true }, null],
    [{ panel: withData('x'.repeat(300_000)), keepHtml: true }, null],
    [{ panel: 'board' }, null],
  ])('is an event of a known shape (%#)', (sent, passed) => {
    expect(normalizeExtensionPanelEvent(sent)).toEqual(passed);
  });
});

describe('a session\'s panels', () => {
  let events;
  let panels;
  const set = (panel, sessionId = 's1') => panels.set(sessionId, panel);
  const published = () => events.splice(0);
  const settle = (ms = 100) => {
    vi.advanceTimersByTime(ms);
    return published();
  };
  /** Use up the 60 calls a session may make at once. */
  const spendBurst = (panel) => {
    for (let index = 0; index < 60; index += 1) set(panel);
  };
  const fill = () => {
    for (let index = 0; index < 8; index += 1) expect(set({ id: `p${index}`, title: `P${index}` })).toEqual(OK);
  };

  beforeEach(() => {
    vi.useFakeTimers();
    events = [];
    panels = createExtensionPanels({ publish: (sessionId, payload) => events.push({ sessionId, ...payload }) });
  });
  afterEach(() => vi.useRealTimers());

  it('merge field by field, and publish the latest state once per 100 ms', () => {
    expect(set({ id: 'crew', title: 'Crew', badge: '2 working', count: 2, body: BODY })).toEqual(OK);
    expect(set({ id: 'crew', count: 1, attention: 'error' })).toEqual(OK);
    const crew = { id: 'crew', title: 'Crew', badge: '2 working', count: 1, attention: 'error', body: BODY };
    expect(panels.snapshot('s1')).toEqual([crew]);
    expect(settle(99)).toEqual([]);
    expect(settle(1)).toEqual([{ sessionId: 's1', panel: crew }]);
    set({ id: 'crew', attention: null, body: null });
    expect(settle()).toEqual([{ sessionId: 's1', panel: { id: 'crew', title: 'Crew', badge: '2 working', count: 1 } }]);
    // The same state again is no news.
    set({ id: 'crew', count: 1 });
    expect(settle()).toEqual([]);
  });

  it('send only what changed of a body, while snapshots stay whole', () => {
    const board = { id: 'board', title: 'Board' };
    expect(set({ ...board, body: { data: 1 } }).error).toMatch(/no `body.html`/);
    const page = { ...board, body: { html: '<p>Page</p>', data: { n: 1 } } };
    set(page);
    expect(settle()).toEqual([{ sessionId: 's1', panel: page }]);
    set({ id: 'board', body: { data: { n: 2 } } });
    expect(settle()).toEqual([{ sessionId: 's1', panel: { ...board, body: { data: { n: 2 } } }, keepHtml: true }]);
    set({ id: 'board', count: 3 });
    expect(settle()).toEqual([{ sessionId: 's1', panel: { ...board, count: 3 }, keepBody: true }]);
    expect(panels.snapshot('s1')).toEqual([{ ...board, count: 3, body: { html: '<p>Page</p>', data: { n: 2 } } }]);
    set({ id: 'board', body: BODY });
    expect(settle()).toEqual([{ sessionId: 's1', panel: { ...board, count: 3, body: BODY } }]);
  });

  it('go at once when removed, with the update that was waiting', () => {
    set({ id: 'crew', title: 'Crew' });
    settle();
    set({ id: 'crew', count: 4 });
    expect(set({ id: 'crew', remove: true })).toEqual(OK);
    expect(published()).toEqual([{ sessionId: 's1', id: 'crew', removed: true }]);
    expect(set({ id: 'ghost', remove: true })).toEqual(OK);
    expect(settle(1_000)).toEqual([]);
    expect(panels.snapshot('s1')).toBeUndefined();
  });

  it('are at most 8, titled, and 256 KB each', () => {
    expect(set({ id: 'crew', count: 1 }).error).toMatch(/needs a `title`/);
    fill();
    expect(set({ id: 'ninth', title: 'Ninth' }).error).toMatch(/up to 8 panels/);
    expect(set({ id: 'p0', count: 3, body: BODY })).toEqual(OK);
    expect(set({ id: 'ninth', title: 'Ninth' }, 's2')).toEqual(OK);
    expect(set({ id: 'p0', body: TOO_BIG }).error).toMatch(/256 KB/);
    expect(panels.snapshot('s1')[0]).toEqual({ id: 'p0', title: 'P0', count: 3, body: BODY });
  });

  it('do not change with the extension\'s own objects', () => {
    const blocks = [{ component: 'markdown', props: { body: 'First.' } }];
    set({ id: 'crew', title: 'Crew', body: { blocks } });
    blocks[0].props.body = 'x'.repeat(300_000);
    blocks.push({ component: 'markdown', props: { body: 'Second.' } });
    expect(panels.snapshot('s1')[0].body).toEqual({ blocks: [{ component: 'markdown', props: { body: 'First.' } }] });
  });

  // 10 calls a second with bursts of 60: the last state always lands.
  describe('past the call limit', () => {
    const crew = { id: 'crew', title: 'Crew', count: 1, badge: 'Old' };

    it.each([
      ['merge the held calls', [{ id: 'crew', count: 900, badge: 'Working' }, { id: 'crew', badge: 'Done' }], { ...crew, count: 900, badge: 'Done' }],
      ['start over after a held removal', [{ id: 'crew', count: 2 }, { id: 'crew', remove: true }, { id: 'crew', title: 'Again' }], { id: 'crew', title: 'Again' }],
      ['keep a held page for the data after it', [{ id: 'crew', body: { html: '<p>', data: 1 } }, { id: 'crew', body: { data: 2 } }], { ...crew, body: { html: '<p>', data: 2 } }],
    ])('%s', (_name, held, result) => {
      spendBurst(crew);
      for (const call of held) expect(set(call)).toEqual(OK);
      // A malformed call still fails at once, and other sessions have their own limit.
      expect(set({ id: 'Bad Id' }).error).toMatch(/`id`/);
      expect(set(crew, 's2')).toEqual(OK);
      expect(panels.snapshot('s1')).toEqual([crew]);
      vi.advanceTimersByTime(100);
      expect(panels.snapshot('s1')).toEqual([result]);
      expect(settle().findLast((event) => event.sessionId === 's1').panel).toEqual(result);
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  it('end with the session, and leave no timer', () => {
    set({ id: 'a', title: 'A' });
    set({ id: 'b', title: 'B' });
    panels.clear('s1');
    expect(published()).toEqual([{ sessionId: 's1', id: 'a', removed: true }, { sessionId: 's1', id: 'b', removed: true }]);
    expect([vi.getTimerCount(), panels.snapshot('s1'), panels.sessionIds()]).toEqual([0, undefined, []]);
  });

  describe('while extensions start again', () => {
    beforeEach(() => {
      set({ id: 'a', title: 'A' });
      set({ id: 'b', title: 'B' });
      settle();
      panels.markStale('s1');
    });

    it('stay until 3 s after session_start, and go then unless declared again', () => {
      expect(panels.snapshot('s1')).toHaveLength(2);
      set({ id: 'a', count: 2 });
      panels.sessionStarted('s1');
      expect(settle(2_999)).toEqual([{ sessionId: 's1', panel: { id: 'a', title: 'A', count: 2 } }]);
      expect(settle(1)).toEqual([{ sessionId: 's1', id: 'b', removed: true }]);
      // With nothing stale, a start needs no timer.
      panels.sessionStarted('s1');
      expect(vi.getTimerCount()).toBe(0);
    });

    it('wait for the latest start when extensions start again meanwhile', () => {
      panels.sessionStarted('s1');
      settle(2_000);
      panels.markStale('s1');
      expect(settle(2_000)).toEqual([]);
      panels.sessionStarted('s1');
      settle(2_000);
      panels.sessionStarted('s1');
      expect(settle(2_999)).toEqual([]);
      expect(settle(1)).toHaveLength(2);
    });

    it('count as declared when nothing about them changed', () => {
      panels.sessionStarted('s1');
      settle(1_000);
      set({ id: 'a', title: 'A' });
      set({ id: 'b', title: 'B' });
      expect(settle(5_000)).toEqual([]);
      expect(panels.snapshot('s1')).toHaveLength(2);
    });

    it('go once when the session closes meanwhile', () => {
      panels.sessionStarted('s1');
      panels.clear('s1');
      expect(settle(5_000)).toHaveLength(2);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('go at once for a session that did not come back', () => {
      set({ id: 'c', title: 'C' }, 'gone');
      panels.markStale('gone');
      panels.removeStaleWhere((sessionId) => sessionId === 'gone');
      expect(panels.snapshot('gone')).toBeUndefined();
      expect(panels.snapshot('s1')).toHaveLength(2);
    });

    it('give up their place to a new panel at the limit', () => {
      for (let index = 0; index < 6; index += 1) set({ id: `n${index}`, title: 'N' });
      set({ id: 'a', count: 1 });
      expect(set({ id: 'renamed', title: 'Renamed' })).toEqual(OK);
      const ids = panels.snapshot('s1').map((panel) => panel.id);
      expect(ids).toEqual(['a', 'n0', 'n1', 'n2', 'n3', 'n4', 'n5', 'renamed']);
    });
  });
});

describe('composer controls', () => {
  const option = (value, command = value) => ({ value, label: value, command });
  const item = (id) => ({ id, label: id, command: id });
  const MODES = { id: 'mode', kind: 'cycle', label: 'Mode', value: 'balance', options: [option('economy'), option('balance', '/balance'), option('premium')] };
  const PLAN = { id: 'plan', kind: 'toggle', label: 'Plan', command: 'plan', value: false };
  const REVIEW = { id: 'review', kind: 'action', label: 'Review', command: 'review --staged' };
  const TOOLS = {
    id: 'tools',
    kind: 'menu',
    label: 'Tools',
    items: [
      { separator: true },
      { id: 'review', label: 'Review', command: '/review --staged', description: 'Staged changes only' },
      { separator: true },
      { separator: true },
      { ...item('deploy'), disabled: true },
      { separator: true },
    ],
  };
  const TOOL_ITEMS = [{ ...TOOLS.items[1], command: 'review --staged' }, { separator: true }, { ...item('deploy'), disabled: true }];

  it.each([
    ['a cycle, without the slash of its commands', MODES, { ...MODES, options: ['economy', 'balance', 'premium'].map((value) => option(value)) }],
    ['no value a cycle does not offer', { ...MODES, value: 'turbo', options: [option('a'), option('b')] }, { id: 'mode', kind: 'cycle', label: 'Mode', options: [option('a'), option('b')] }],
    ['a toggle with its extras, off unless it says on', { ...PLAN, value: 'yes', icon: 'list-check-3', description: 'Read only' }, { ...PLAN, icon: 'list-check-3', description: 'Read only' }],
    ['one clean line of text, and no bad icon', { ...PLAN, value: true, label: ' Plan\nmode ', icon: '../x' }, { ...PLAN, value: true, label: 'Plan mode' }],
    ['an action', REVIEW, REVIEW],
    ['a menu, with single separators between items only', TOOLS, { ...TOOLS, items: TOOL_ITEMS }],
    ['12 menu items', { ...TOOLS, items: [...'abcdefghijkl'].map(item) }, { ...TOOLS, items: [...'abcdefghijkl'].map(item) }],
    ['a removal', { id: 'mode', remove: true }, { id: 'mode', remove: true }],
  ])('keep %s', (_name, sent, kept) => {
    expect(parseComposerControl(sent)).toEqual(kept);
  });

  it.each([
    [null],
    ['mode'],
    [{ id: 'mode', removed: true }],
    [{ ...MODES, id: 'Mode' }],
    [{ ...MODES, id: 'x'.repeat(41) }],
    [{ ...MODES, kind: 'slider' }],
    [{ ...MODES, label: '  ' }],
    [{ ...MODES, options: 'all' }],
    [{ ...MODES, options: [option('a')] }],
    [{ ...MODES, options: [option('a'), option('a')] }],
    [{ ...MODES, options: [option('a'), option('x', '')] }],
    [{ ...PLAN, command: undefined }],
    [{ ...PLAN, command: 'bad;name' }],
    [{ ...REVIEW, command: '/' }],
    [{ ...TOOLS, items: undefined }],
    [{ ...TOOLS, items: [{ separator: true }] }],
    [{ ...TOOLS, items: [item('a'), { id: 'b', label: 'B' }] }],
    [{ ...TOOLS, items: [item('a'), item('a')] }],
    [{ ...TOOLS, items: [...'abcdefghijklm'].map(item) }],
  ])('refuse %j', (sent) => {
    expect(parseComposerControl(sent)).toBeNull();
  });

  const setup = () => {
    const published = [];
    const controls = createComposerControls({ publish: (sessionId, payload) => published.push([sessionId, payload]) });
    return { controls, published };
  };

  it('are replaced, removed and cleared per session, and clients hear of each', () => {
    const { controls, published } = setup();
    controls.set('s1', PLAN);
    controls.set('s1', { ...PLAN, value: true });
    controls.set('s1', REVIEW);
    controls.set('s2', PLAN);
    expect(controls.snapshot('s1')).toEqual([{ ...PLAN, value: true }, REVIEW]);
    expect(controls.set('s1', { id: 'review', remove: true })).toBe(true);
    expect(controls.set('s1', { id: 'review', remove: true })).toBe(false);
    controls.clear('s1');
    controls.clear('s1');
    expect(controls.snapshot('s1')).toBeUndefined();
    expect(controls.sessionIds()).toEqual(['s2']);
    expect(published).toEqual([
      ['s1', { control: PLAN }],
      ['s1', { control: { ...PLAN, value: true } }],
      ['s1', { control: REVIEW }],
      ['s2', { control: PLAN }],
      ['s1', { id: 'review', removed: true }],
      ['s1', { id: 'plan', removed: true }],
    ]);
  });

  it('are at most 16 per session, and ignored when unusable', () => {
    const { controls, published } = setup();
    for (let index = 0; index < 16; index += 1) expect(controls.set('s1', { ...REVIEW, id: `a${index}` })).toBe(true);
    expect(controls.set('s1', REVIEW)).toBe(false);
    expect(controls.set('s1', { id: 'a0' })).toBe(false);
    expect(controls.set('', REVIEW)).toBe(false);
    expect(controls.set('s1', { ...REVIEW, id: 'a0', label: 'New' })).toBe(true);
    expect(published).toHaveLength(17);
  });

  // `null`: the control already shows what the click asks for, or is disabled.
  it.each([
    ['mode', 'premium', { command: 'premium' }],
    ['mode', 'balance', { command: null }],
    ['mode', 'turbo', { error: 'INVALID_ARGUMENT' }],
    ['plan', true, { command: 'plan' }],
    ['plan', false, { command: null }],
    ['plan', 'yes', { error: 'INVALID_ARGUMENT' }],
    ['review', undefined, { command: 'review --staged' }],
    ['tools', 'review', { command: 'review --staged' }],
    ['tools', 'deploy', { command: null }],
    ['tools', 'other', { error: 'INVALID_ARGUMENT' }],
    ['tools', undefined, { error: 'INVALID_ARGUMENT' }],
    ['gone', true, { error: 'CONTROL_NOT_FOUND' }],
  ])('turn a click on %s asking for %s into %j', (id, value, answer) => {
    const { controls } = setup();
    for (const control of [MODES, PLAN, REVIEW, TOOLS]) controls.set('s1', control);
    expect(controls.resolve('s1', id, value)).toMatchObject(answer);
    expect(controls.resolve('s2', id, value)).toEqual({ error: 'CONTROL_NOT_FOUND' });
  });
});
