import { describe, expect, test } from 'bun:test';

import { findExtensionItem, hasExtensionToolView, parseExtensionBlocks, parseExtensionPanel, parseExtensionToolView } from './extension-blocks';

const markdown = (body = 'x') => ({ component: 'markdown', props: { body } });
const items = (list: unknown[], props = {}) => ({ component: 'items', props: { ...props, items: list } });

describe('blocks', () => {
  test('sections, items and buttons parse, and what cannot be read is left out', () => {
    expect(parseExtensionBlocks([
      markdown('Hello'),
      {
        component: 'section',
        props: {
          title: 'Working',
          count: 2,
          blocks: [items([
            { id: 'run-1', title: 'scout', icon: { provider: 'anthropic' }, number: 1, status: { state: 'done' }, progress: 1.4, detail: [{ component: 'code', props: { code: 'ls' } }] },
            { id: 'run-1', title: 'duplicate id' },
            { id: 'Bad Id', title: 'bad id' },
            { id: 'run-2', title: '' },
            { id: 'b', title: 'tester', icon: 'robot-2', number: 2, status: { state: 'working', label: 'Reading', tone: 'warning' } },
            { id: 'c', title: 'odd', icon: 'Not An Icon', number: -1, status: { state: 'exploded' } },
          ], { layout: 'cards' })],
        },
      },
      { component: 'chart', props: {} },
      'not a block',
      { component: 'actions', props: { actions: [{ label: 'Rerun', command: 'crew-rerun', args: '7f2a' }] } },
    ])).toEqual([
      { component: 'markdown', body: 'Hello' },
      {
        component: 'section',
        title: 'Working',
        count: 2,
        blocks: [{
          component: 'items',
          layout: 'cards',
          items: [
            { id: 'run-1', title: 'scout', icon: { provider: 'anthropic' }, number: 1, status: { label: 'Done', tone: 'success', state: 'done' }, progress: 1, detail: [{ component: 'code', code: 'ls' }] },
            { id: 'b', title: 'tester', icon: { name: 'robot-2' }, number: 2, status: { label: 'Reading', tone: 'warning', state: 'working' } },
            { id: 'c', title: 'odd' },
          ],
        }],
      },
      { component: 'unknown', name: 'chart' },
      { component: 'actions', actions: [{ label: 'Rerun', command: 'crew-rerun', args: '7f2a' }] },
    ] as never);
  });

  test('a body stops at 200 blocks, 500 items and four levels', () => {
    expect(parseExtensionBlocks(Array.from({ length: 200 + 50 }, () => markdown()))).toHaveLength(200);
    const rows = (prefix: string) => items(Array.from({ length: 200 }, (_, index) => ({ id: `${prefix}${index}`, title: 'Run' })));
    expect(parseExtensionBlocks([rows('a'), rows('b'), rows('c')]).map((block) => (block.component === 'items' ? block.items.length : 0))).toEqual([200, 200, 100]);
    const nest = (depth: number): unknown => (depth ? { component: 'section', props: { title: `level ${depth}`, blocks: [nest(depth - 1)] } } : markdown());
    expect(JSON.stringify(parseExtensionBlocks([nest(5)])).match(/level \d/g)).toEqual(['level 5', 'level 4', 'level 3', 'level 2']);
  });
});

test.each([
  [{ id: 'crew', title: 'Crew', icon: 'robot-2', badge: '2 working', count: 1200, attention: 'warning', body: { blocks: [markdown('hi')] } },
    { id: 'crew', title: 'Crew', icon: 'robot-2', badge: '2 working', count: 999, attention: 'warning', blocks: [{ component: 'markdown', body: 'hi' }] }],
  [{ id: 'crew', title: 'Crew', attention: 'loud' }, { id: 'crew', title: 'Crew', blocks: [] }],
  [{ id: 'board', title: 'Board', body: { html: '<p>', data: [1] } }, { id: 'board', title: 'Board', blocks: [], html: '<p>', data: [1] }],
  [{ id: '-crew', title: 'Crew' }, null],
])('the panel %j', (raw, panel) => {
  expect(parseExtensionPanel(raw)).toEqual(panel as never);
});

describe('tool views', () => {
  const read = (pichamber: unknown) => ({ has: hasExtensionToolView({ pichamber }), view: parseExtensionToolView({ pichamber }) });
  const crew = [items([{ id: 'run-1', title: 'scout' }])];

  test.each([
    ['blocks and where they open', { view: { title: 'Crew', meta: '2 runs', blocks: crew }, open: { panel: 'crew', item: 'run-1' } },
      { title: 'Crew', meta: '2 runs', blocks: [{ component: 'items', items: [{ id: 'run-1', title: 'scout' }] }], panel: 'crew', item: 'run-1' }],
    ['a page, which leaves blocks unread', { view: { title: 'Board', html: '<p>Hi</p>', data: { n: 1 }, blocks: crew }, open: { panel: 'board' } },
      { title: 'Board', blocks: [], html: '<p>Hi</p>', data: { n: 1 }, panel: 'board' }],
    ['a bad panel id is no link', { view: { blocks: [markdown()] }, open: { panel: 'Not OK', item: 'run-1' } }, { blocks: [{ component: 'markdown', body: 'x' }] }],
    ['a flat panel field is no link', { view: { blocks: [markdown()] }, panel: 'crew' }, { blocks: [{ component: 'markdown', body: 'x' }] }],
  ])('%s', (_name, pichamber, view) => {
    const parsed = read(pichamber);
    expect(parsed.has).toBe(true);
    expect(parsed.view).toMatchObject(view);
    expect(parsed.view?.panel).toBe((view as { panel?: string }).panel);
    expect(parsed.view?.item).toBe((view as { item?: string }).item);
  });

  test.each([
    ['nothing', undefined],
    ['a link alone', { open: { panel: 'crew' } }],
    ['no blocks', { view: { blocks: [] } }],
    ['a blank page', { view: { html: '   ' } }],
    ['blocks over 64 KB', { view: { blocks: [{ component: 'code', props: { code: 'x'.repeat(70_000) } }] } }],
    ['a page over 256 KB', { view: { html: 'x'.repeat(300_000) } }],
  ])('%s keeps the usual rendering', (_name, pichamber) => {
    expect(read(pichamber).view).toBeNull();
  });

  test('a page may be larger than blocks, and a call parses once', () => {
    const details = { pichamber: { view: { html: 'x'.repeat(100_000) } } };
    expect(parseExtensionToolView(details)?.html).toHaveLength(100_000);
    expect(parseExtensionToolView(details)).toBe(parseExtensionToolView(details));
    expect(findExtensionItem(parseExtensionBlocks([{ component: 'section', props: { title: 's', blocks: crew } }]), 'run-1')?.title).toBe('scout');
  });
});
