import { describe, expect, test } from 'bun:test';

import {
  MAX_EXTENSION_BLOCKS,
  findExtensionItem,
  hasExtensionToolView,
  parseExtensionBlocks,
  parseExtensionPanel,
  parseExtensionToolView,
} from './extension-blocks';

describe('parseExtensionBlocks', () => {
  test('keeps card components and parses section, items and actions', () => {
    const blocks = parseExtensionBlocks([
      { component: 'markdown', props: { body: 'Hello' } },
      {
        component: 'section',
        props: {
          title: 'Working',
          count: 2,
          blocks: [{
            component: 'items',
            props: {
              layout: 'cards',
              items: [
                { id: 'run-1', title: 'scout', status: { label: 'Working', tone: 'info' }, progress: 1.4, detail: [{ component: 'code', props: { code: 'ls' } }] },
                { id: 'run-1', title: 'duplicate id' },
                { id: 'Bad Id', title: 'bad id' },
                { id: 'run-2', title: '' },
              ],
            },
          }],
        },
      },
      { component: 'actions', props: { actions: [{ label: 'Open', open: { panel: 'crew', item: 'run-1' } }, { label: 'Rerun', command: 'crew-rerun', args: '7f2a' }] } },
    ]);
    expect(blocks.map((block) => block.component)).toEqual(['markdown', 'section', 'actions']);
    const section = blocks[1];
    if (section?.component !== 'section') throw new Error('expected a section');
    expect(section.count).toBe(2);
    const items = section.blocks[0];
    if (items?.component !== 'items') throw new Error('expected items');
    expect(items.layout).toBe('cards');
    expect(items.items.map((item) => item.id)).toEqual(['run-1']);
    expect(items.items[0]?.progress).toBe(1);
    expect(items.items[0]?.detail?.[0]?.component).toBe('code');
    const actions = blocks[2];
    if (actions?.component !== 'actions') throw new Error('expected actions');
    expect(actions.actions).toEqual([
      { label: 'Open', open: { panel: 'crew', item: 'run-1' } },
      { label: 'Rerun', command: 'crew-rerun', args: '7f2a' },
    ]);
  });

  test('an unknown component becomes one placeholder, and the rest still parse', () => {
    const blocks = parseExtensionBlocks([
      { component: 'chart', props: {} },
      { component: 'badges', props: { items: [{ label: 'ok', tone: 'success' }] } },
      'not a block',
    ]);
    expect(blocks).toEqual([
      { component: 'unknown', name: 'chart' },
      { component: 'badges', items: [{ label: 'ok', tone: 'success' }] },
    ]);
  });

  test('counts blocks through sections and stops nesting past the depth limit', () => {
    const many = Array.from({ length: MAX_EXTENSION_BLOCKS + 50 }, () => ({ component: 'markdown', props: { body: 'x' } }));
    expect(parseExtensionBlocks(many)).toHaveLength(MAX_EXTENSION_BLOCKS);
    const nest = (depth: number): unknown => (depth === 0
      ? { component: 'markdown', props: { body: 'deep' } }
      : { component: 'section', props: { title: `level ${depth}`, blocks: [nest(depth - 1)] } });
    const [top] = parseExtensionBlocks([nest(5)]);
    // Four levels of blocks: the fourth section's own blocks are past the limit.
    const sections = (block: unknown): number => {
      const record = block as { component: string; blocks?: unknown[] };
      return record.component === 'section' ? 1 + (record.blocks?.[0] ? sections(record.blocks[0]) : 0) : 0;
    };
    expect(sections(top)).toBe(4);
  });

  test('reads an item\'s icon, number and status state, filling in what a state implies', () => {
    const blocks = parseExtensionBlocks([{
      component: 'items',
      props: {
        items: [
          { id: 'a', title: 'scout', icon: { provider: 'anthropic' }, number: 1, status: { state: 'done' } },
          { id: 'b', title: 'tester', icon: 'robot-2', number: 2, status: { state: 'working', label: 'Reading', tone: 'warning' } },
          { id: 'c', title: 'odd', icon: 'Not An Icon', number: -1, status: { state: 'exploded' } },
        ],
      },
    }]);
    const items = blocks[0]?.component === 'items' ? blocks[0].items : [];
    expect(items[0]).toMatchObject({ icon: { provider: 'anthropic' }, number: 1, status: { label: 'Done', tone: 'success', state: 'done' } });
    expect(items[1]).toMatchObject({ icon: { name: 'robot-2' }, number: 2, status: { label: 'Reading', tone: 'warning', state: 'working' } });
    expect(items[2]).toEqual({ id: 'c', title: 'odd' });
  });

  test('draws at most 500 items in a body, across blocks', () => {
    const rows = (prefix: string) => ({ component: 'items', props: { items: Array.from({ length: 200 }, (_, index) => ({ id: `${prefix}${index}`, title: 'Run' })) } });
    const blocks = parseExtensionBlocks([rows('a'), rows('b'), rows('c')]);
    const counts = blocks.map((block) => (block.component === 'items' ? block.items.length : 0));
    expect(counts).toEqual([200, 200, 100]);
  });
});

describe('parseExtensionPanel', () => {
  test('reads the panel fields and its body blocks', () => {
    expect(parseExtensionPanel({
      id: 'crew',
      title: 'Crew',
      icon: 'robot-2',
      badge: '2 working',
      count: 1200,
      attention: 'warning',
      body: { blocks: [{ component: 'markdown', props: { body: 'hi' } }] },
    })).toEqual({
      id: 'crew',
      title: 'Crew',
      icon: 'robot-2',
      badge: '2 working',
      count: 999,
      attention: 'warning',
      blocks: [{ component: 'markdown', body: 'hi' }],
    });
    expect(parseExtensionPanel({ id: 'crew', title: 'Crew', attention: 'loud' })).toEqual({ id: 'crew', title: 'Crew', blocks: [] });
    expect(parseExtensionPanel({ id: 'board', title: 'Board', body: { html: '<p>', data: [1] } })).toEqual({ id: 'board', title: 'Board', blocks: [], html: '<p>', data: [1] });
    expect(parseExtensionPanel({ id: '-crew', title: 'Crew' })).toBeNull();
  });
});

describe('tool views', () => {
  test('reads details.pichamber.view with its open target', () => {
    const details = {
      results: [],
      pichamber: {
        view: { title: 'Crew', meta: '2 runs', blocks: [{ component: 'items', props: { items: [{ id: 'run-1', title: 'scout' }] } }] },
        open: { panel: 'crew', item: 'run-1' },
      },
    };
    expect(hasExtensionToolView(details)).toBe(true);
    const view = parseExtensionToolView(details);
    expect(view).toMatchObject({ title: 'Crew', meta: '2 runs', panel: 'crew', item: 'run-1' });
    // Cached per details object.
    expect(parseExtensionToolView(details)).toBe(view);
    expect(findExtensionItem(view!.blocks, 'run-1')?.title).toBe('scout');
  });

  test('no view, an empty view, or a bad panel id', () => {
    expect(hasExtensionToolView({ results: [] })).toBe(false);
    expect(parseExtensionToolView({ pichamber: { view: { blocks: [] } } })).toBeNull();
    const view = parseExtensionToolView({ pichamber: { view: { blocks: [{ component: 'markdown', props: { body: 'x' } }] }, open: { panel: 'Not OK', item: 'run-1' } } });
    expect(view?.panel).toBeUndefined();
    expect(view?.item).toBeUndefined();
  });

  test('a link without a view draws nothing, and the flat panel field is not a link', () => {
    const markdown = [{ component: 'markdown', props: { body: 'x' } }];
    expect(hasExtensionToolView({ pichamber: { open: { panel: 'crew' } } })).toBe(false);
    expect(parseExtensionToolView({ pichamber: { view: { blocks: markdown }, panel: 'crew' } })?.panel).toBeUndefined();
  });

  test('reads a page view, which may be up to 256 KB and leaves blocks unread', () => {
    const details = { pichamber: { view: { title: 'Board', html: '<p>Hi</p>', data: { n: 1 }, blocks: [{ component: 'markdown', props: { body: 'x' } }] }, open: { panel: 'board' } } };
    expect(parseExtensionToolView(details)).toEqual({ title: 'Board', blocks: [], html: '<p>Hi</p>', data: { n: 1 }, panel: 'board' });
    expect(parseExtensionToolView({ pichamber: { view: { html: `<p>${'x'.repeat(100_000)}</p>` } } })?.html).toBeDefined();
    expect(parseExtensionToolView({ pichamber: { view: { html: `<p>${'x'.repeat(300_000)}</p>` } } })).toBeNull();
    expect(parseExtensionToolView({ pichamber: { view: { html: '   ' } } })).toBeNull();
  });

  test('ignores a view over 64 KB, so the call keeps its usual rendering', () => {
    const big = { pichamber: { view: { blocks: [{ component: 'code', props: { code: 'x'.repeat(70_000) } }] } } };
    expect(parseExtensionToolView(big)).toBeNull();
    expect(hasExtensionToolView(big)).toBe(false);
  });
});
