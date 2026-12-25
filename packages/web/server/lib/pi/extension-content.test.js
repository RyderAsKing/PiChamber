import { describe, expect, it } from 'vitest';

import { normalizeBlocks } from './extension-blocks.js';
import { cardEntryAnchor, collapseCardEntries, normalizeExtensionCard } from './extension-card.js';
import { normalizeExtensionCommandArgs, parseExtensionCommandName, parseExtensionCommandText } from './extension-commands.js';
import {
  isValidCustomInputItems,
  projectCustomDismiss,
  projectCustomFrame,
  projectCustomSurface,
  sanitizeExtensionFormFields,
  validateExtensionChoiceAnswer,
  validateExtensionFormValues,
} from './extension-protocol.js';

// What extensions may put on screen, and what may come back from it.

const markdown = { component: 'markdown', props: { body: 'Hi' } };
const section = (blocks, title = 'Runs') => ({ component: 'section', props: { title, blocks } });
const items = (list) => ({ component: 'items', props: { items: list } });
const item = (fields = {}) => ({ id: 'a', title: 'A', ...fields });
const actions = (list) => ({ component: 'actions', props: { actions: list } });
const many = (count, value) => Array.from({ length: count }, (_, index) => (typeof value === 'function' ? value(index) : value));
const rows = (prefix, count) => items(many(count, (index) => ({ id: `${prefix}${index}`, title: 'Run' })));
const nested = (depth) => many(depth).reduce((inner) => section([inner]), markdown);

describe('blocks', () => {
  it.each([
    ['a card component as it is, without unknown fields', { component: 'kv', props: { rows: 'unchecked' }, title: 'x' }, { component: 'kv', props: { rows: 'unchecked' } }],
    ['a block without props', { component: 'code' }, { component: 'code', props: {} }],
    [
      'a section, cut to length',
      { component: 'section', props: { title: ` ${'S'.repeat(100)} `, count: 3, collapsed: true, extra: 1, blocks: [markdown] } },
      { component: 'section', props: { title: 'S'.repeat(80), count: 3, collapsed: true, blocks: [markdown] } },
    ],
    [
      'an item, cut to length and to one line',
      items([item({
        title: 'Scout\nrun', description: 'd'.repeat(300), meta: 'm'.repeat(50), status: { label: 's'.repeat(30), tone: 'success' },
        progress: 1.2, step: 'read', detail: [markdown], extra: true,
      })]),
      items([item({
        title: 'Scout run', description: 'd'.repeat(200), meta: 'm'.repeat(40), status: { label: 's'.repeat(24), tone: 'success' },
        progress: 1, step: 'read', detail: [markdown],
      })]),
    ],
    [
      'an item\'s icon, number and state',
      items([item({ icon: 'robot-2', number: 1, status: { state: 'done' } }), item({ id: 'b', icon: { provider: 'anthropic', extra: 1 }, number: 0 })]),
      items([item({ icon: 'robot-2', number: 1, status: { state: 'done' } }), item({ id: 'b', icon: { provider: 'anthropic' }, number: 0 })]),
    ],
    [
      'actions, where opening a panel wins over a command',
      actions([
        { label: 'Stop', command: '/stop', args: ' all\nnow ', variant: 'huge' },
        { label: 'Open', command: 'x', open: { panel: 'crew', item: 'run.1' } },
      ]),
      actions([{ label: 'Stop', command: 'stop', args: 'all now' }, { label: 'Open', open: { panel: 'crew', item: 'run.1' } }]),
    ],
  ])('keep %s', (_name, block, expected) => {
    expect(normalizeBlocks([block])).toEqual({ blocks: [expected] });
  });

  it.each([
    ['200 blocks, counted through sections', [section(many(199, markdown))], [section(many(200, markdown))], /200 blocks/],
    ['200 blocks, counted through item details', many(200, markdown), [...many(199, markdown), items([item({ detail: [markdown] })])], /200 blocks/],
    ['500 items in all', [rows('a', 200), rows('b', 200), rows('c', 100)], [rows('a', 200), rows('b', 200), rows('c', 101)], /500 items/],
    ['200 items in one block', [rows('a', 200)], [rows('a', 201)], /up to 200/],
    ['8 actions in one block', [actions(many(8, { label: 'A', command: 'a' }))], [actions(many(9, { label: 'A', command: 'a' }))], /up to 8/],
    ['4 levels', [nested(3)], [nested(4)], /4 deep/],
    ['4 levels, counted through item details', [items([item({ detail: [nested(1)] })])], [items([item({ detail: [nested(3)] })])], /4 deep/],
  ])('hold at most %s', (_name, fits, tooMuch, reason) => {
    expect(normalizeBlocks(fits).blocks).toHaveLength(fits.length);
    expect(normalizeBlocks(tooMuch).error).toMatch(reason);
  });

  it.each([
    [/list of blocks/, 'blocks'],
    [/object/, [null]],
    [/component/, [{ component: 'chart' }]],
    [/props/, [{ component: 'kv', props: [] }]],
    [/title/, [section([], '')]],
    [/count/, [{ component: 'section', props: { title: 'S', count: -1, blocks: [] } }]],
    [/list of blocks/, [{ component: 'section', props: { title: 'S' } }]],
    [/twice/, [items([item(), item()])]],
    ...[
      [/id/, { id: 'Bad' }],
      [/title/, { title: ' ' }],
      [/status/, { status: { tone: 'error' } }],
      [/status/, { status: { state: 'exploded' } }],
      [/icon/, { icon: '../x' }],
      [/icon/, { icon: { provider: 'Open AI' } }],
      [/number/, { number: 1.5 }],
      [/number/, { number: 10_000 }],
      [/progress/, { progress: 'half' }],
    ].map(([reason, fields]) => [reason, [items([item(fields)])]]),
    ...[
      [/command/, { label: 'A', command: 'a;b' }],
      [/label/, { command: 'run' }],
      [/args/, { label: 'A', command: 'run', args: 3 }],
      [/panel id/, { label: 'A', open: 'crew' }],
      [/panel id/, { label: 'A', open: { panel: 'Crew' } }],
      [/item id/, { label: 'A', open: { panel: 'crew', item: 'Run' } }],
    ].map(([reason, action]) => [reason, [actions([action])]]),
  ])('are refused with a reason: %s (%#)', (reason, blocks) => {
    expect(normalizeBlocks(blocks).error).toMatch(reason);
  });
});

describe('cards', () => {
  const action = { label: 'Focus', command: '/focus', args: 'src' };
  it.each([
    { given: { component: 'markdown' }, card: { component: 'markdown', props: {} } },
    {
      given: { id: 'build', protocol: 'x', version: 1, title: 'Build', component: 'progress', props: { value: 4 }, actions: [action] },
      card: { id: 'build', title: 'Build', component: 'progress', props: { value: 4 }, actions: [action] },
    },
    { given: { id: 'run', title: 'Run', blocks: [items([item()])] }, card: { id: 'run', title: 'Run', blocks: [items([item()])] } },
  ])('keep what the browser reads (%#)', ({ given, card }) => {
    expect(normalizeExtensionCard(given)).toEqual({ card });
  });

  it.each([
    null,
    [],
    { component: 'chart' },
    { component: 'section' },
    { component: 'kv', props: [] },
    { component: 'kv', title: 3 },
    { component: 'kv', id: 'Build' },
    { component: 'kv', actions: many(9, action) },
    { component: 'kv', actions: [{ label: ' ', command: 'a' }] },
    { blocks: [] },
    { blocks: 'x' },
    { blocks: [markdown], component: 'kv' },
    { blocks: [markdown], props: {} },
    { blocks: [{ component: 'chart' }] },
    { blocks: many(51, markdown) },
  ])('are refused with a reason (%#)', (card) => {
    expect(normalizeExtensionCard(card).error).toEqual(expect.any(String));
  });

  it('with an id show once, where they first appeared, as they were last saved', () => {
    const saved = (entryId, id, body) => ({
      type: 'custom', id: entryId, timestamp: entryId, customType: 'pichamber.card', data: { ...(id ? { id } : {}), component: 'markdown', props: { body } },
    });
    const first = saved('e1', 'run', 'Started');
    const others = [saved('e2', undefined, 'Note'), { type: 'message', id: 'e3' }, saved('e4', undefined, 'Note'), saved('e5', 'other', 'Run')];
    const last = saved('e6', 'run', 'Done');
    expect(collapseCardEntries([first, ...others, last])).toEqual([{ ...first, data: last.data }, ...others]);
    expect(first.data.props.body).toBe('Started');
    expect(cardEntryAnchor([first, ...others, last], last)).toBe(first);
    expect(cardEntryAnchor([first, ...others], last)).toBe(first);
    expect(cardEntryAnchor([first, ...others], others[0])).toBe(others[0]);
  });
});

describe('commands an extension names', () => {
  it.each([
    ['review', 'review'],
    ['/review', 'review'],
    ['agents:run', 'agents:run'],
    ['a'.repeat(128), 'a'.repeat(128)],
    ...['', '/', '//review', 'a/b', '..etc', '.hidden', 'run now', 'a'.repeat(129), 3, undefined].map((bad) => [bad, null]),
  ])('%s is the command %s', (value, name) => {
    expect(parseExtensionCommandName(value)).toBe(name);
  });

  it.each([['/plan on', 'plan on'], ['plan', 'plan'], [' plan   on\n', 'plan on'], ['a/b on', null], [3, null]])('%j with its arguments is %j', (text, expected) => {
    expect(parseExtensionCommandText(text)).toBe(expected);
  });

  it('get their arguments as one line of at most 2,000 characters', () => {
    expect(normalizeExtensionCommandArgs('  one\ntwo\t')).toBe('one two');
    expect(normalizeExtensionCommandArgs('x'.repeat(3000))).toHaveLength(2000);
    expect(normalizeExtensionCommandArgs(undefined)).toBe('');
  });
});

describe('forms', () => {
  const fields = sanitizeExtensionFormFields([
    { id: 'name', label: 'Name', type: 'text', required: true, placeholder: 'x'.repeat(300) },
    { id: 'mode', label: 'Mode', type: 'select', options: ['fast', 'safe', 3] },
    { id: 'count', label: 'Count', type: 'number', min: 1, max: 3 },
    { id: 'enabled', label: 'Enabled', type: 'checkbox' },
    { id: 'other', label: 'Other', type: 'file' },
    { id: '', label: 'No id' },
  ]);

  it('keep usable fields only, cut to length', () => {
    expect(fields).toEqual([
      { id: 'name', label: 'Name', type: 'text', required: true, placeholder: 'x'.repeat(256) },
      { id: 'mode', label: 'Mode', type: 'select', options: ['fast', 'safe'] },
      { id: 'count', label: 'Count', type: 'number', min: 1, max: 3 },
      { id: 'enabled', label: 'Enabled', type: 'checkbox' },
      { id: 'other', label: 'Other', type: 'text' },
    ]);
  });

  it.each([
    [{ mode: 'safe', count: '2', enabled: 'true' }, true],
    [{ mode: '' }, true],
    [{ name: '' }, false],
    [{ unknown: 'x' }, false],
    [{ mode: 'turbo' }, false],
    [{ count: '4' }, false],
    [{ count: '0' }, false],
    [{ count: 'two' }, false],
    [{ enabled: 'yes' }, false],
  ])('take the answer %j: %s', (answer, valid) => {
    expect(validateExtensionFormValues(fields, { name: 'worker', ...answer })).toBe(valid);
  });
});

it.each([
  [['a', '\x1b[B'], true],
  [many(256, 'a'), true],
  [many(257, 'a'), false],
  [['x'.repeat(65_536)], true],
  [['x'.repeat(65_536), 'y'], false],
  [[''], false],
  [[1], false],
  ['abc', false],
])('limits what is typed into an extension\'s surface at once (%#)', (typed, valid) => {
  expect(isValidCustomInputItems(typed)).toBe(valid);
});

it.each([
  ['a', undefined, { id: 'a' }],
  ['a', '  because ', { id: 'a', note: 'because' }],
  ['a', '  ', { id: 'a' }],
  ['a', 'x'.repeat(100_000), null],
  ['a', 3, null],
  ['c', undefined, null],
  [undefined, undefined, null],
])('takes the choice %j', (value, note, answer) => {
  const choices = [{ id: 'a' }, { id: 'b' }];
  expect(validateExtensionChoiceAnswer({ choices, allowNote: true }, value, note)).toEqual(answer);
  expect(validateExtensionChoiceAnswer({ choices }, value, note)).toEqual(note === undefined ? answer : null);
  expect(validateExtensionChoiceAnswer({}, value, note)).toBeNull();
});

// What a daemon says about a surface is checked again before a browser gets it.
describe('an extension\'s surface', () => {
  const place = { row: 0, col: 2, width: 40, height: 2 };
  const frame = {
    surfaceId: 's', version: 2, length: 2, cursor: { row: 1, col: 3 }, layout: place, visible: true, columns: 80, screenColumns: 100, rows: 24,
    lines: ['one', '日本'], cells: { 1: { 0: 2, 1: 2 } },
  };
  const { lines: _lines, cells: _cells, ...common } = frame;
  const patch = { ...common, base: 1, changes: [{ index: 0, line: 'uno' }, { index: 1, line: '本', cells: { 0: 2 } }] };
  const surface = { surfaceId: 's', title: 'Ask', mode: 'overlay', capturing: true, hidden: true, focused: true, z: 0 };

  it('reaches the browser as sent, without what no browser should see', () => {
    for (const sent of [frame, patch, { ...frame, visible: false }]) expect(projectCustomFrame({ ...sent, path: '/secret' })).toEqual(sent);
    expect(projectCustomFrame({ ...frame, cursor: { row: -1, col: 0 }, layout: { row: 0 }, cells: { 1: { 0: 9 }, 2: { 0: 1 } } }))
      .toEqual({ ...common, cursor: null, layout: null, lines: frame.lines });
    const full = { ...surface, parentId: 'p', revealed: true, blocked: { kind: 'permission', message: 'Run it?' } };
    for (const sent of [surface, full]) expect(projectCustomSurface({ ...sent, path: '/secret' })).toEqual(sent);
    expect(projectCustomSurface({ surfaceId: 's', mode: 'inline', z: 1, title: '\n', blocked: { kind: 'other' } }))
      .toEqual({ surfaceId: 's', title: 'Extension', mode: 'inline', capturing: false, hidden: false, focused: false, z: 1 });
    expect(projectCustomDismiss({ surfaceId: 's', reason: 'done', path: '/secret' })).toEqual({ surfaceId: 's', reason: 'done' });
  });

  it.each([
    ['frame', { surfaceId: '' }], ['frame', { version: 0 }], ['frame', { length: 201 }], ['frame', { length: 1 }], ['frame', { columns: 401 }],
    ['frame', { lines: ['one', 2] }], ['frame', { lines: ['one', 'x'.repeat(16_385)] }],
    ['patch', { base: 0 }], ['patch', { base: 2 }], ['patch', { changes: 'all' }], ['patch', { changes: [null] }],
    ['patch', { changes: [{ index: 2, line: '' }] }], ['patch', { changes: [{ index: -1, line: '' }] }], ['patch', { changes: [{ index: 0 }] }],
    ['surface', { surfaceId: 'x'.repeat(129) }], ['surface', { mode: 'window' }], ['surface', { z: -1 }],
    ['dismiss', { surfaceId: 3 }], ['dismiss', { reason: 'other' }],
  ])('is dropped when its %s has %j', (kind, change) => {
    const [project, sent] = {
      frame: [projectCustomFrame, frame],
      patch: [projectCustomFrame, patch],
      surface: [projectCustomSurface, surface],
      dismiss: [projectCustomDismiss, { surfaceId: 's', reason: 'done' }],
    }[kind];
    expect(project(null)).toBeNull();
    expect(project({ ...sent, ...change })).toBeNull();
  });
});
