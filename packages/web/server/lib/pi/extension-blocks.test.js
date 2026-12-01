import { describe, expect, it } from 'vitest';

import {
  BLOCK_COMPONENTS,
  MAX_BODY_BLOCKS,
  MAX_BODY_ITEMS,
  normalizeBlockAction,
  normalizeBlocks,
} from './extension-blocks.js';

const markdown = (body = 'Hi') => ({ component: 'markdown', props: { body } });
const section = (blocks, title = 'Runs') => ({ component: 'section', props: { title, blocks } });

describe('normalizeBlocks', () => {
  it('keeps card components with their props unchecked, and drops unknown block fields', () => {
    expect(normalizeBlocks([{ component: 'kv', props: { rows: 'not checked here' }, title: 'dropped' }, { component: 'code' }]))
      .toEqual({ blocks: [{ component: 'kv', props: { rows: 'not checked here' } }, { component: 'code', props: {} }] });
  });

  it('cleans sections, items and actions to their lengths', () => {
    const { blocks } = normalizeBlocks([
      {
        component: 'section',
        props: { title: ` ${'S'.repeat(100)} `, count: 3, collapsed: true, extra: 1, blocks: [markdown()] },
      },
      {
        component: 'items',
        props: {
          layout: 'cards',
          items: [{
            id: 'run.1',
            title: 'Scout\nrun',
            description: 'd'.repeat(300),
            meta: 'm'.repeat(50),
            status: { label: 's'.repeat(30), tone: 'success' },
            progress: 1.2,
            step: 'read src/app.ts',
            detail: [markdown('Log')],
            extra: true,
          }],
        },
      },
      { component: 'actions', props: { actions: [{ label: 'Stop', command: '/stop', args: ' all\nnow ', variant: 'huge' }, { label: 'Open', open: { panel: 'crew', item: 'run.1' } }] } },
    ]);
    expect(blocks[0].props).toEqual({ title: 'S'.repeat(80), count: 3, collapsed: true, blocks: [markdown()] });
    expect(blocks[1].props.layout).toBe('cards');
    expect(blocks[1].props.items[0]).toEqual({
      id: 'run.1',
      title: 'Scout run',
      description: 'd'.repeat(200),
      meta: 'm'.repeat(40),
      status: { label: 's'.repeat(24), tone: 'success' },
      progress: 1,
      step: 'read src/app.ts',
      detail: [markdown('Log')],
    });
    expect(blocks[2].props.actions).toEqual([
      { label: 'Stop', command: 'stop', args: 'all now' },
      { label: 'Open', open: { panel: 'crew', item: 'run.1' } },
    ]);
  });

  it('keeps an item\'s icon, number and status state', () => {
    const { blocks } = normalizeBlocks([{
      component: 'items',
      props: {
        items: [
          { id: 'a', title: 'A', icon: 'robot-2', number: 1, status: { state: 'done' } },
          { id: 'b', title: 'B', icon: { provider: 'anthropic', extra: 1 }, number: 0, status: { state: 'working', label: 'Reading', tone: 'warning' } },
        ],
      },
    }]);
    expect(blocks[0].props.items).toEqual([
      { id: 'a', title: 'A', status: { state: 'done' }, icon: 'robot-2', number: 1 },
      { id: 'b', title: 'B', status: { label: 'Reading', state: 'working', tone: 'warning' }, icon: { provider: 'anthropic' }, number: 0 },
    ]);
  });

  it('counts blocks through sections and item details', () => {
    expect(normalizeBlocks(Array.from({ length: MAX_BODY_BLOCKS }, () => markdown())).blocks).toHaveLength(MAX_BODY_BLOCKS);
    expect(normalizeBlocks(Array.from({ length: MAX_BODY_BLOCKS + 1 }, () => markdown())).error).toMatch(/200 blocks/);
    // 1 section + 199 children = 200; one more inside an item detail is 201.
    const full = [section(Array.from({ length: 199 }, () => markdown()))];
    expect(normalizeBlocks(full).blocks).toBeDefined();
    const over = [section(Array.from({ length: 198 }, () => markdown())), { component: 'items', props: { items: [{ id: 'a', title: 'A', detail: [markdown()] }] } }];
    expect(normalizeBlocks(over).error).toMatch(/200 blocks/);
  });

  it('holds at most 500 items in a body, counted across blocks', () => {
    const rows = (prefix, count) => ({ component: 'items', props: { items: Array.from({ length: count }, (_, index) => ({ id: `${prefix}${index}`, title: 'Run' })) } });
    expect(normalizeBlocks([rows('a', 200), rows('b', 200), rows('c', 100)]).blocks).toHaveLength(3);
    expect(MAX_BODY_ITEMS).toBe(500);
    expect(normalizeBlocks([rows('a', 200), rows('b', 200), rows('c', 101)]).error).toMatch(/500 items/);
  });

  it('nests at most 4 deep', () => {
    expect(normalizeBlocks([section([section([section([markdown()])])])]).blocks).toBeDefined();
    expect(normalizeBlocks([section([section([section([section([markdown()])])])])]).error).toMatch(/4 deep/);
    // A run's section, its rows, a row's detail sections, and their blocks.
    const runDetail = [section([{ component: 'items', props: { items: [{ id: 'a', title: 'A', detail: [section([markdown()])] }] } }])];
    expect(normalizeBlocks(runDetail).blocks).toBeDefined();
    const itemDepth = [{ component: 'items', props: { items: [{ id: 'a', title: 'A', detail: [section([section([section([])])])] }] } }];
    expect(normalizeBlocks(itemDepth).error).toMatch(/4 deep/);
  });

  it('says why blocks cannot be used', () => {
    const items = (list) => [{ component: 'items', props: { items: list } }];
    for (const [bad, reason] of [
      ['blocks', /list of blocks/],
      [[null], /object/],
      [[{ component: 'chart' }], /component/],
      [[{ component: 'kv', props: [] }], /props/],
      [[{ component: 'section', props: { blocks: [] } }], /title/],
      [[{ component: 'section', props: { title: 'S', count: -1, blocks: [] } }], /count/],
      [[{ component: 'section', props: { title: 'S' } }], /list of blocks/],
      [items(Array.from({ length: 201 }, (_, index) => ({ id: `i${index}`, title: 'T' }))), /up to 200/],
      [items([{ id: 'Bad', title: 'T' }]), /id/],
      [items([{ id: 'a', title: ' ' }]), /title/],
      [items([{ id: 'a', title: 'A' }, { id: 'a', title: 'B' }]), /twice/],
      [items([{ id: 'a', title: 'A', status: { tone: 'error' } }]), /status/],
      [items([{ id: 'a', title: 'A', status: { state: 'exploded' } }]), /status/],
      [items([{ id: 'a', title: 'A', icon: '../x' }]), /icon/],
      [items([{ id: 'a', title: 'A', icon: { provider: 'Open AI' } }]), /icon/],
      [items([{ id: 'a', title: 'A', number: 1.5 }]), /number/],
      [items([{ id: 'a', title: 'A', number: 10_000 }]), /number/],
      [items([{ id: 'a', title: 'A', progress: 'half' }]), /progress/],
      [[{ component: 'actions', props: { actions: Array.from({ length: 9 }, () => ({ label: 'A', command: 'a' })) } }], /up to 8/],
      [[{ component: 'actions', props: { actions: [{ label: 'A', command: 'a;b' }] } }], /command/],
    ]) {
      expect(normalizeBlocks(bad).error).toMatch(reason);
    }
  });

  it('names every component', () => {
    expect(BLOCK_COMPONENTS).toEqual(['markdown', 'kv', 'list', 'table', 'progress', 'badges', 'code', 'steps', 'section', 'items', 'actions']);
  });
});

describe('normalizeBlockAction', () => {
  it('lets open win over command, and checks the target ids', () => {
    expect(normalizeBlockAction({ label: 'Open', command: 'x', open: { panel: 'crew' } })).toEqual({ action: { label: 'Open', open: { panel: 'crew' } } });
    expect(normalizeBlockAction({ label: 'Open', open: { panel: 'crew', item: 'Run' } }).error).toMatch(/item id/);
    expect(normalizeBlockAction({ label: 'Open', open: 'crew' }).error).toMatch(/panel id/);
    expect(normalizeBlockAction({ label: 'Run', command: 'run', args: 3 }).error).toMatch(/args/);
    expect(normalizeBlockAction({ command: 'run' }).error).toMatch(/label/);
  });
});
