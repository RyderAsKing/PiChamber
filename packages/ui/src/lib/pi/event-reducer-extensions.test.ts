import { afterEach, describe, expect, test } from 'bun:test';

import { piMessageToRecord } from '@/lib/chat/pi-to-renderable';
import { mergeHydratedSession } from '@/sync/pi-session-store-helpers';
import { hasSameTranscriptInputs, shouldReuseUserHistory } from '@/sync/suspend-live-tail-records';

import { readSession, SessionFeed, stored } from './__tests__/session-feed';
import { dismissExtensionDialog, dropExtensionSurface } from './event-reducer';
import { PI_BASH_OUTPUT_MAX_CHARS } from './protocol';
import type { PiBashExecution, PiExtensionSurfaceMeta } from './protocol';

// What extensions add to a session: status lines, widgets, dialogs, controls,
// panels, drawn surfaces, notices, their own transcript rows, and `!` commands.

const realNow = Date.now;
afterEach(() => { Date.now = realNow; });

/** Everything a snapshot or a session read can restore, in plain form. */
const liveState = (session: SessionFeed['session']) => ({
  statuses: [...session.extensionStatuses],
  widgets: [...session.extensionWidgets],
  dialogs: session.extensionDialogs.map((dialog) => dialog.requestId),
  title: session.extensionTitle,
  working: session.extensionWorking,
  draftTracked: session.extensionDraftTracked,
  shells: session.bashExecutions?.map((execution) => execution.id),
});

describe('attaching to a session', () => {
  const sent = {
    extensionStatuses: [{ key: 'mode', text: 'economy' }],
    extensionWidgets: [{ key: 'todo', lines: ['one'], placement: 'belowEditor' }],
    extensionDialogs: [{ requestId: 'r1', method: 'form', title: 'Spawn', fields: [{ id: 'name', label: 'Name', type: 'text' }] }],
    extensionTitle: 'Economy mode',
    extensionWorking: { message: 'Indexing', visible: true },
    extensionDraftTracked: true,
    bashExecutions: [{ id: 'bash-1', command: 'ls', phase: 'running', startedAt: 1 }],
  };
  const restored = {
    statuses: [['mode', 'economy']],
    widgets: [['todo', { lines: ['one'], placement: 'belowEditor' }]],
    dialogs: ['r1'],
    title: 'Economy mode',
    working: { message: 'Indexing', visible: true },
    draftTracked: true,
    shells: ['bash-1'],
  };

  test('restores the live state from a snapshot or from the session itself', () => {
    const feed = new SessionFeed();
    feed.snapshot(sent);
    expect(liveState(feed.session)).toEqual(restored as never);
    expect(feed.session.extensionDialogs[0].fields).toHaveLength(1);
    expect(liveState(readSession(sent as never))).toEqual(restored as never);
  });

  test('a later snapshot replaces what it names; what it leaves out is kept or over', () => {
    const feed = new SessionFeed();
    feed.snapshot(sent);
    feed.snapshot({ extensionDialogs: [], bashExecutions: [{ ...sent.bashExecutions[0], id: 'bash-2' }] });
    expect(liveState(feed.session)).toEqual({
      ...restored, dialogs: [], title: undefined, working: undefined, draftTracked: undefined, shells: ['bash-2'],
    } as never);
    feed.snapshot();
    expect(feed.session.bashExecutions).toHaveLength(1);
    feed.snapshot({ bashExecutions: [] });
    expect(feed.session.bashExecutions).toBeUndefined();
  });

  test('a read answered before newer live events does not undo them', () => {
    const feed = new SessionFeed({ lastSequence: 10 });
    feed.start('u1', 'user');
    feed.send('session.bash', { bash: { id: 'new', command: 'ls', phase: 'running', startedAt: 1 } });
    feed.send('extension.notify', { message: 'only live', level: 'info' });
    const merged = mergeHydratedSession(readSession({ lastSequence: 4 }), feed.session);
    expect(merged.bashExecutions?.map((execution) => execution.id)).toEqual(['new']);
    // Notices are never part of a snapshot or a read, so neither removes one.
    feed.snapshot();
    expect(mergeHydratedSession(readSession({ lastSequence: 99 }), feed.session).extensionNotices).toHaveLength(1);
  });
});

describe('extension state', () => {
  test('statuses and widgets are set and cleared by key', () => {
    const feed = new SessionFeed();
    feed.send('extension.status', { key: 'a', text: 'one' });
    feed.send('extension.status', { key: 'b', text: 'two' });
    feed.send('extension.status', { key: 'a' });
    feed.send('extension.widget', { key: 'todo', lines: ['x'], placement: 'belowEditor' });
    feed.send('extension.widget', { key: 'gone', lines: ['y'] });
    feed.send('extension.widget', { key: 'gone' });
    expect(liveState(feed.session)).toMatchObject({
      statuses: [['b', 'two']], widgets: [['todo', { lines: ['x'], placement: 'belowEditor' }]],
    });
  });

  test('the title, draft tracking and working line take each new value whole', () => {
    const feed = new SessionFeed();
    feed.send('extension.title', { title: 'Plan mode' });
    expect(feed.session.extensionTitle).toBe('Plan mode');
    feed.send('extension.title', {});
    expect(feed.session.extensionTitle).toBeUndefined();
    feed.send('extension.editor.track', { enabled: true });
    expect(feed.session.extensionDraftTracked).toBe(true);
    feed.send('extension.editor.track', { enabled: false });
    expect(feed.session.extensionDraftTracked).toBeUndefined();
    for (const [working, shown] of [
      [{ message: 'Analyzing', visible: true }, { message: 'Analyzing', visible: true }],
      [{ visible: true }, { visible: true }],
      [{ message: 'Testing' }, { message: 'Testing' }],
      [{ message: '' }, undefined],
      [{ visible: false }, { visible: false }],
      [{}, undefined],
    ] as const) {
      feed.send('extension.working', working);
      expect(feed.session.extensionWorking).toEqual(shown as never);
    }
  });

  test('a changed catalog or session tree tells its readers to load it again', () => {
    const feed = new SessionFeed();
    for (const revision of [1, 2]) {
      feed.send('extension.catalog', { commands: true });
      feed.send('session.tree.updated', {});
      expect(feed.session).toMatchObject({ extensionCatalogRevision: revision, sessionTreeRevision: revision });
    }
  });

  test('pastes into the composer wait in order, and setting its text drops those before', () => {
    const feed = new SessionFeed();
    const waiting = () => feed.session.extensionEditorOps?.map((op) => [op.mode, op.text]);
    feed.send('extension.editor', { text: 'first' });
    feed.send('extension.editor', { text: ' and', mode: 'paste' });
    feed.send('extension.editor', { text: ' more', mode: 'paste' });
    expect(waiting()).toEqual([['set', 'first'], ['paste', ' and'], ['paste', ' more']]);
    expect(feed.session.extensionEditor).toEqual({ text: ' more', mode: 'paste', sequence: 3 });
    feed.send('extension.editor', { text: 'new', mode: 'set' });
    expect(waiting()).toEqual([['set', 'new']]);
  });

  test('a dialog waits once under its id until it is answered here or ends elsewhere', () => {
    const feed = new SessionFeed();
    const waiting = () => feed.session.extensionDialogs.map((dialog) => dialog.requestId);
    for (const requestId of ['r1', 'r2', 'r1']) feed.send('extension.dialog', { requestId, method: 'confirm', title: 'Sure?' });
    expect(waiting().sort()).toEqual(['r1', 'r2']);
    feed.send('extension.dialog.dismiss', { requestId: 'r1', reason: 'timeout' });
    expect(waiting()).toEqual(['r2']);
    expect(dismissExtensionDialog(feed.state, 's1', 'missing')).toBe(feed.state);
    feed.state = dismissExtensionDialog(feed.state, 's1', 'r2');
    expect(waiting()).toEqual([]);
  });

  test('entries and messages are transcript rows, live and when read back', () => {
    const rows = [
      { id: 'e1', customType: 'pichamber.ui', data: { component: 'progress' }, createdAt: 100 },
      { id: 'm1', customType: 'my-ext', text: 'note', details: { a: 1 }, createdAt: 200 },
    ];
    const live = new SessionFeed();
    live.send('extension.entry', rows[0] as never);
    live.send('extension.message', rows[1] as never);
    const read = new SessionFeed({ messages: rows.map(({ id, ...fields }) => stored(id, 'extension', fields)) });
    for (const feed of [live, read]) {
      expect(feed.shown).toMatchObject(rows.map((row) => ({ ...row, role: 'extension' })));
    }
  });

  // The daemon draws a message with the extension's own renderer. A drawing
  // that is not lines of text is dropped, and the message shows its text.
  test.each([
    [{ message: ['done', '  3 files'], messageExpanded: ['done', 'a.ts'] }, { message: ['done', '  3 files'], messageExpanded: ['done', 'a.ts'] }],
    ...['text', [], [null]].map((messageExpanded) => [{ message: ['done'], messageExpanded }, { message: ['done'] }] as [unknown, unknown]),
    ...[undefined, 'text', 42, { message: 'text' }, { message: [] }, { message: [42] }].map((render) => [render, undefined] as [unknown, unknown]),
  ])('a message drawn as %j shows %j, live and when read back', (render: unknown, shown: unknown) => {
    const fields = { customType: 'my-ext', text: 'note', createdAt: 1, ...(render ? { render } : {}) };
    const live = new SessionFeed();
    live.send('extension.message', { id: 'm1', ...fields } as never);
    const read = new SessionFeed({ messages: [stored('m1', 'extension', fields)] });
    for (const feed of [live, read]) {
      const { info } = piMessageToRecord(feed.shown[0], 's1');
      expect((info as { render?: unknown }).render).toEqual(shown);
      expect('render' in info).toBe(shown !== undefined);
    }
  });
});

describe('controls and panels', () => {
  const kinds = {
    control: {
      field: 'extensionControls',
      make: (id: string, label = id) => ({ id, kind: 'toggle', label, value: false, command: id }),
      send: (feed: SessionFeed, payload: Record<string, unknown>) => feed.send('extension.control', payload as never),
    },
    panel: {
      field: 'extensionPanels',
      make: (id: string, label = id) => ({ id, title: label }),
      send: (feed: SessionFeed, payload: Record<string, unknown>) => feed.send('extension.panel', payload as never),
    },
  } as const;

  for (const [kind, { field, make, send }] of Object.entries(kinds)) {
    test(`a ${kind} is set, replaced in place and removed by id, and a snapshot's list is the whole set`, () => {
      const feed = new SessionFeed();
      const shown = () => [...feed.session[field]?.values() ?? []].map((item) => [item.id, 'title' in item ? item.title : item.label]);
      send(feed, { [kind]: make('mode') });
      send(feed, { [kind]: make('plan') });
      send(feed, { [kind]: make('mode', 'Mode 2') });
      expect(shown()).toEqual([['mode', 'Mode 2'], ['plan', 'plan']]);
      send(feed, { id: 'plan', removed: true });
      send(feed, { id: 'never-there', removed: true });
      expect(shown()).toEqual([['mode', 'Mode 2']]);
      feed.snapshot({ [field]: [make('new')] });
      feed.snapshot();
      expect(shown()).toEqual([['new', 'new']]);
      feed.snapshot({ [field]: [] });
      expect(shown()).toEqual([]);
    });
  }

  test('a panel update may leave out blocks or a page this client already has', () => {
    const feed = new SessionFeed();
    const send = (panel: Record<string, unknown>, keep: Record<string, unknown> = {}) => feed.send('extension.panel', { panel, ...keep } as never);
    const panel = (id: string) => feed.session.extensionPanels?.get(id);
    const crew = { id: 'crew', title: 'Crew' };
    send({ ...crew, count: 2, body: { blocks: [{ component: 'items', props: { items: [{ id: 'run-1', title: 'scout' }] } }] } });
    const blocks = panel('crew')!.blocks;
    expect(blocks[0]).toMatchObject({ component: 'items', layout: 'list' });
    send({ ...crew, count: 1, attention: 'warning' }, { keepBody: true });
    expect(panel('crew')).toMatchObject({ count: 1, attention: 'warning' });
    expect(panel('crew')!.blocks).toBe(blocks);

    const board = { id: 'board', title: 'Board' };
    send({ ...board, body: { html: '<p>Board</p>', data: { n: 1 } } });
    expect(panel('board')).toMatchObject({ html: '<p>Board</p>', data: { n: 1 }, blocks: [] });
    send({ ...board, body: { data: { n: 2 } } }, { keepHtml: true });
    send({ ...board, count: 4 }, { keepBody: true });
    expect(panel('board')).toMatchObject({ html: '<p>Board</p>', data: { n: 2 }, count: 4 });
    send({ id: 'untitled', title: '' });
    expect(panel('untitled')).toBeUndefined();
    // Data for a page this client never got waits for the next snapshot.
    send({ id: 'other', title: 'Other', body: { data: 1 } }, { keepHtml: true });
    expect(panel('other')).toBeUndefined();
  });
});

describe('notices', () => {
  test('use the daemon id and time, or this device\'s when they are missing or unusable', () => {
    Date.now = () => 5_000;
    const feed = new SessionFeed();
    feed.send('extension.notify', { id: 'n7', message: 'deployed', level: 'warning', createdAt: 1_700 });
    feed.send('extension.notify', { message: 'first', level: 'info' });
    feed.send('extension.notify', { id: 'n8', message: 'second', level: 'info', createdAt: Number.NaN });
    expect(feed.session.extensionNotices).toMatchObject([
      { id: 'n7', message: 'deployed', level: 'warning', createdAt: 1_700 },
      { message: 'first', createdAt: 5_000 },
      { id: 'n8', createdAt: 5_000 },
    ]);
    expect(feed.session.extensionNotices[1].id.length).toBeGreaterThan(0);
  });

  test('that are replayed change nothing but the position in the stream', () => {
    const feed = new SessionFeed();
    feed.send('extension.notify', { id: 'n1', message: 'deployed', level: 'info' });
    const { bySession } = feed.state;
    expect(feed.send('extension.notify', { id: 'n1', message: 'again', level: 'error' })).toBe(true);
    expect(feed.state.bySession).toBe(bySession);
    expect(feed.state.lastSequence.get('s1')).toBe(2);
  });

  test('keep the newest fifty, and errors have their own list', () => {
    const feed = new SessionFeed();
    for (let index = 0; index < 55; index += 1) feed.send('extension.notify', { message: `n${index}`, level: 'info' });
    feed.send('extension.error', { source: 's', message: 'boom' });
    expect(feed.session.extensionNotices).toHaveLength(50);
    expect(feed.session.extensionNotices[0].message).toBe('n5');
    expect(feed.session.extensionErrors).toMatchObject([{ source: 's', message: 'boom' }]);
  });
});

describe('shell commands', () => {
  const running: PiBashExecution = { id: 'bash-1', command: 'ls', phase: 'running', startedAt: 100 };
  const recorded = { id: 'entry-1', createdAt: 2_000, customType: 'pichamber.bash', details: { command: 'ls', output: 'a\nb\n', exitCode: 0 } } as const;
  const start = () => {
    const feed = new SessionFeed();
    feed.start('u1', 'user');
    feed.send('session.bash', { bash: running });
    return feed;
  };

  test('stream their output, then become one transcript row', () => {
    const feed = start();
    const before = feed.session;
    feed.send('session.bash.output', { id: 'bash-1', delta: 'a\n' });
    feed.send('session.bash.output', { id: 'bash-1', delta: 'b\n' });
    // Output must not make the transcript render again.
    expect(hasSameTranscriptInputs(before, feed.session)).toBe(true);
    expect(shouldReuseUserHistory(before, feed.session)).toBe(true);
    feed.send('session.bash', { bash: { ...running, phase: 'completed', exitCode: 0, completedAt: 150 } });
    expect(feed.session.bashExecutions).toMatchObject([{ phase: 'completed', output: 'a\nb\n' }]);
    feed.send('session.bash.recorded', { id: 'bash-1', message: recorded });
    expect(feed.session.bashExecutions).toBeUndefined();
    expect(feed.shown.at(-1)).toMatchObject({ role: 'extension', ...recorded });
    expect(hasSameTranscriptInputs(before, feed.session)).toBe(false);
  });

  test('keep the end of long output, and start over on a reset', () => {
    const feed = start();
    const output = () => feed.session.bashExecutions![0].output!;
    feed.send('session.bash.output', { id: 'bash-1', delta: 'x'.repeat(PI_BASH_OUTPUT_MAX_CHARS) });
    feed.send('session.bash.output', { id: 'bash-1', delta: 'tail' });
    expect(output()).toHaveLength(PI_BASH_OUTPUT_MAX_CHARS);
    expect(output().endsWith('xtail')).toBe(true);
    feed.send('session.bash.output', { id: 'bash-1', output: 'fresh', reset: true });
    expect(output()).toBe('fresh');
  });

  test('this client never saw add nothing until they are recorded', () => {
    const feed = start();
    const before = feed.session.bashExecutions;
    feed.send('session.bash.output', { id: 'other', delta: 'x' });
    expect(feed.session.bashExecutions).toBe(before);
    feed.send('session.bash.recorded', { message: recorded });
    expect(feed.shown.map((message) => message.id)).toEqual(['u1', 'entry-1']);
  });
});

describe('surfaces an extension draws', () => {
  const meta: PiExtensionSurfaceMeta = {
    surfaceId: 'c1', title: '/pick', mode: 'inline', capturing: true, hidden: false, focused: true, z: 1,
  };
  const frame = (fields: Record<string, unknown>) => ({
    surfaceId: 'c1', cursor: null, layout: null, visible: true, columns: 80, screenColumns: 120, rows: 30, ...fields,
  });
  const open = () => {
    const feed = new SessionFeed();
    feed.send('extension.custom', meta);
    feed.send('extension.custom.frame', frame({ version: 1, length: 3, lines: ['a', 'b', 'c'], cells: { 1: { 0: 2 } } }) as never);
    return feed;
  };
  const surface = (feed: SessionFeed, id = 'c1') => feed.session.extensionSurfaces?.get(id);

  test('take a patch on the frame it was made for, and keep the frame when only details change', () => {
    const feed = open();
    expect(surface(feed)?.frame?.cells).toEqual([undefined, { 0: 2 }, undefined]);
    feed.send('extension.custom.frame', frame({
      version: 2, base: 1, length: 4, changes: [{ index: 1, line: 'B' }, { index: 3, line: 'd' }],
    }) as never);
    feed.send('extension.custom', { ...meta, focused: false, revealed: true });
    expect(surface(feed)).toMatchObject({ focused: false, revealed: true, frame: { version: 2, lines: ['a', 'B', 'c', 'd'] } });
    expect(surface(feed)?.frame?.cells).toEqual([undefined, undefined, undefined, undefined]);
    feed.send('extension.custom', meta);
    expect(surface(feed)?.revealed).toBeUndefined();
  });

  test('are stale after a missed frame until a whole one arrives, and ignore older frames', () => {
    const feed = open();
    feed.send('extension.custom.frame', frame({ version: 3, base: 2, length: 3, changes: [{ index: 0, line: 'x' }] }) as never);
    expect(surface(feed)).toMatchObject({ stale: true, frame: { lines: ['a', 'b', 'c'] } });
    feed.send('extension.custom.frame', frame({ version: 4, length: 1, lines: ['fresh'] }) as never);
    feed.send('extension.custom.frame', frame({ version: 1, length: 1, lines: ['old'] }) as never);
    expect(surface(feed)).toMatchObject({ stale: false, frame: { lines: ['fresh'] } });
    feed.send('extension.custom.frame', frame({ surfaceId: 'unknown', version: 1, length: 1, lines: ['?'] }) as never);
    expect(surface(feed, 'unknown')).toBeUndefined();
  });

  for (const [situation, close] of [
    ['the extension closes it', (feed: SessionFeed) => { feed.send('extension.custom.dismiss', { surfaceId: 'c1', reason: 'done' }); }],
    ['a snapshot leaves it out', (feed: SessionFeed) => feed.snapshot()],
    ['this client closes it', (feed: SessionFeed) => { feed.state = dropExtensionSurface(feed.state, 's1', 'c1'); }],
  ] as const) {
    test(`a surface is gone when ${situation}`, () => {
      const feed = open();
      expect(dropExtensionSurface(feed.state, 's1', 'unknown')).toBe(feed.state);
      close(feed);
      expect(feed.session.extensionSurfaces).toBeUndefined();
    });
  }

  test('a snapshot brings the surfaces that are open now', () => {
    const feed = open();
    feed.snapshot({
      extensionSurfaces: [{ ...meta, surfaceId: 'c2', mode: 'overlay', frame: frame({ surfaceId: 'c2', version: 5, length: 1, lines: ['o'] }) }],
    });
    expect([...feed.session.extensionSurfaces!.keys()]).toEqual(['c2']);
    expect(surface(feed, 'c2')?.frame?.lines).toEqual(['o']);
  });
});
