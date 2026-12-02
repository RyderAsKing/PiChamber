import { describe, expect, it } from 'vitest';

import { BLOCK_COMPONENTS } from './extension-blocks.js';
import { cardEntryAnchor, collapseCardEntries, normalizeExtensionCard } from './extension-card.js';

describe('normalizeExtensionCard', () => {
  it('keeps what the browser reads and drops the rest', () => {
    const actions = [{ label: 'Focus', command: '/focus', args: 'src' }];
    expect(normalizeExtensionCard({ id: 'build', protocol: 'x', version: 1, title: 'Build', component: 'progress', props: { value: 4 }, actions }))
      .toEqual({ card: { id: 'build', title: 'Build', component: 'progress', props: { value: 4 }, actions } });
    expect(normalizeExtensionCard({ component: 'markdown' })).toEqual({ card: { component: 'markdown', props: {} } });
  });

  it('says why a card cannot be shown', () => {
    for (const bad of [
      null,
      [],
      { component: 'chart' },
      { component: 'kv', props: [] },
      { component: 'kv', title: 3 },
      { component: 'kv', id: 'Build' },
      { component: 'kv', id: 3 },
      { component: 'kv', actions: Array.from({ length: 9 }, () => ({ label: 'A', command: 'a' })) },
      { component: 'kv', actions: [{ label: ' ', command: 'a' }] },
      { component: 'kv', actions: [{ label: 'Run', command: 'bad;name' }] },
      { component: 'kv', actions: [{ label: 'Run', command: 'run', args: 3 }] },
    ]) {
      expect(normalizeExtensionCard(bad).error).toEqual(expect.any(String));
    }
  });

  it('takes an action that opens a panel, and refuses a bad target', () => {
    const open = [{ label: 'Open', open: { panel: 'crew', item: 'run.1' } }];
    expect(normalizeExtensionCard({ component: 'markdown', actions: open }).card.actions).toEqual(open);
    expect(normalizeExtensionCard({ component: 'markdown', actions: [{ label: 'Open', open: { panel: 'Crew' } }] }).error).toMatch(/panel id/);
    expect(normalizeExtensionCard({ component: 'markdown', actions: [{ label: 'Open', open: { panel: 'crew', item: 'A' } }] }).error).toMatch(/item id/);
  });

  it('takes blocks instead of a component, checked like a panel body', () => {
    const blocks = [{ component: 'items', props: { items: [{ id: 'a', title: 'scout', status: { state: 'working' } }] } }];
    expect(normalizeExtensionCard({ id: 'run', title: 'Run', blocks }))
      .toEqual({ card: { id: 'run', title: 'Run', blocks: [{ component: 'items', props: { items: [{ id: 'a', title: 'scout', status: { state: 'working' } }] } }] } });
    for (const bad of [
      { blocks: [] },
      { blocks: 'x' },
      { blocks, component: 'kv' },
      { blocks, props: {} },
      { blocks: [{ component: 'chart' }] },
      { blocks: [{ component: 'items', props: { items: [{ id: 'A', title: 'x' }] } }] },
      { blocks: Array.from({ length: 51 }, () => ({ component: 'markdown', props: { body: 'x' } })) },
    ]) {
      expect(normalizeExtensionCard(bad).error).toEqual(expect.any(String));
    }
  });

  it('lists the components the types file declares', async () => {
    const { readFile } = await import('node:fs/promises');
    const types = await readFile(new URL('../../../pichamber.d.ts', import.meta.url), 'utf8');
    const declared = [...new Set([...types.matchAll(/\{ component: '([a-z]+)'/g)].map((match) => match[1]))];
    expect(declared.sort()).toEqual([...BLOCK_COMPONENTS].sort());
  });
});

const card = (id, entryId, body) => ({
  type: 'custom', id: entryId, timestamp: `2026-11-30T10:00:0${entryId.slice(-1)}Z`, customType: 'pichamber.card',
  data: { ...(id ? { id } : {}), component: 'markdown', props: { body } },
});

describe('cards with an id', () => {
  const first = card('run-1', 'e1', 'Started');
  const other = card(undefined, 'e2', 'A note');
  const message = { type: 'message', id: 'e3' };
  const second = card('run-1', 'e4', 'Done');

  it('show once, where the first appeared, with the latest card', () => {
    const shown = collapseCardEntries([first, other, message, second]);
    expect(shown.map((entry) => entry.id)).toEqual(['e1', 'e2', 'e3']);
    expect(shown[0]).toMatchObject({ id: 'e1', timestamp: first.timestamp, data: second.data });
    expect(first.data.props.body).toBe('Started');
  });

  it('leave cards without an id, and other ids, alone', () => {
    const entries = [first, other, card('run-2', 'e5', 'Other run'), card(undefined, 'e6', 'Another note')];
    expect(collapseCardEntries(entries)).toEqual(entries);
  });

  it('update the card already shown when saved again', () => {
    expect(cardEntryAnchor([first, other, message, second], second)).toBe(first);
    expect(cardEntryAnchor([first, other, message], second)).toBe(first);
    expect(cardEntryAnchor([first, other], first)).toBe(first);
    expect(cardEntryAnchor([first, other], other)).toBe(other);
  });
});
