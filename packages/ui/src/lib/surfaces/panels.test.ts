import { describe, expect, test } from 'bun:test';

import type { ExtensionPanel } from '@/lib/pi/extension-blocks';
import {
  MAX_EXTENSION_RAIL_ITEMS,
  buildRailPanels,
  parseRailPanelId,
  reorderRailGroup,
  resolvePanelIcon,
  type NativeRailPanel,
} from './panels';

const live = (id: string, extra: Partial<ExtensionPanel> = {}): ExtensionPanel => ({ id, title: id.toUpperCase(), blocks: [], ...extra });
const agents = (available: boolean): NativeRailPanel => ({
  railId: 'plugin:subagents/agents',
  label: 'Agents',
  icon: 'robot-2',
  description: 'Sub-agent runs',
  available,
});
const base = { native: [] as NativeRailPanel[], live: [] as ExtensionPanel[], railOrder: [] as string[], hidden: [] as string[], showing: null };

describe('parseRailPanelId', () => {
  test('names extension and native panels', () => {
    expect(parseRailPanelId('ext:crew')).toEqual({ kind: 'extension', panelId: 'crew' });
    expect(parseRailPanelId('plugin:subagents/agents')).toEqual({ kind: 'native', pluginId: 'subagents', panelId: 'agents' });
    expect(parseRailPanelId('git')).toBeNull();
    expect(parseRailPanelId('ext:')).toBeNull();
    expect(parseRailPanelId('plugin:subagents/')).toBeNull();
  });
});

describe('buildRailPanels', () => {
  test('a hidden native panel moves to the overflow unless it is showing', () => {
    const hidden = { ...base, native: [agents(true)], hidden: ['plugin:subagents/agents'] };
    expect(buildRailPanels(hidden).rail).toEqual([]);
    expect(buildRailPanels(hidden).overflow.map((panel) => panel.railId)).toEqual(['plugin:subagents/agents']);
    const open = { ...hidden, showing: { railId: 'plugin:subagents/agents', label: 'Agents' } };
    expect(buildRailPanels(open).rail.map((panel) => panel.railId)).toEqual(['plugin:subagents/agents']);
  });

  test('a native panel shows with content, or while it is showing', () => {
    expect(buildRailPanels({ ...base, native: [agents(false)] }).rail).toEqual([]);
    expect(buildRailPanels({ ...base, native: [agents(true)] }).rail.map((panel) => panel.railId)).toEqual(['plugin:subagents/agents']);
    const [showing] = buildRailPanels({
      ...base,
      native: [agents(false)],
      showing: { railId: 'plugin:subagents/agents', label: 'Agents' },
    }).rail;
    expect(showing).toMatchObject({ railId: 'plugin:subagents/agents', absent: true, description: 'Not running in this session' });
  });

  test('a session without sub-agent runs drops Agents, though another session left its tab open', () => {
    // Tabs are per folder; only the panel showing now pins a rail item.
    expect(buildRailPanels({ ...base, native: [agents(false)], showing: null }).rail).toEqual([]);
    expect(buildRailPanels({ ...base, native: [agents(false)], showing: { railId: 'ext:crew', label: 'Crew' } }).rail
      .map((panel) => panel.railId)).toEqual(['ext:crew']);
  });

  test('extension panels past the limit and hidden ones go to the overflow', () => {
    const panels = ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => live(id));
    const result = buildRailPanels({ ...base, live: panels, hidden: ['ext:b'] });
    expect(result.rail.map((panel) => panel.railId)).toEqual(['ext:a', 'ext:c', 'ext:d', 'ext:e']);
    expect(result.rail).toHaveLength(MAX_EXTENSION_RAIL_ITEMS);
    expect(result.overflow.map((panel) => panel.railId)).toEqual(['ext:b', 'ext:f']);
  });

  test('the showing panel stays on the rail when hidden, or when this session does not run it', () => {
    const hiddenShowing = buildRailPanels({ ...base, live: [live('a')], hidden: ['ext:a'], showing: { railId: 'ext:a', label: 'A' } });
    expect(hiddenShowing.rail.map((panel) => [panel.railId, panel.absent ?? false])).toEqual([['ext:a', false]]);
    const gone = buildRailPanels({ ...base, live: [live('a')], showing: { railId: 'ext:gone', label: 'Gone' } });
    expect(gone.rail.map((panel) => [panel.railId, panel.label])).toEqual([['ext:a', 'A'], ['ext:gone', 'Gone']]);
    expect(gone.rail[1]).toMatchObject({ description: 'Not running in this session', absent: true });
    // Not showing: a hidden panel goes to the overflow, and one the session lacks is gone.
    const idle = buildRailPanels({ ...base, live: [live('a')], hidden: ['ext:a'] });
    expect(idle.rail).toEqual([]);
    expect(idle.overflow.map((panel) => panel.railId)).toEqual(['ext:a']);
  });

  test('a hidden panel the session does not run is still listed, so it can be shown again', () => {
    const result = buildRailPanels({
      ...base,
      native: [agents(false)],
      live: [live('a')],
      hidden: ['ext:a', 'ext:gone', 'plugin:subagents/agents', 'plugin:removed/panel', 'git'],
    });
    expect(result.rail).toEqual([]);
    expect(result.overflow.map((panel) => panel.railId)).toEqual(['ext:a']);
    expect(result.hiddenElsewhere.map((panel) => [panel.railId, panel.label, panel.native, panel.absent])).toEqual([
      ['ext:gone', 'gone', false, true],
      ['plugin:subagents/agents', 'Agents', true, true],
    ]);
  });

  test('saved rail order places panels, native or not; unplaced ones follow in their own order', () => {
    const result = buildRailPanels({
      ...base,
      native: [agents(true)],
      live: [live('a'), live('b'), live('c')],
      railOrder: ['git', 'ext:c', 'plugin:subagents/agents', 'ext:gone'],
    });
    expect(result.rail.map((panel) => panel.railId)).toEqual(['ext:c', 'plugin:subagents/agents', 'ext:a', 'ext:b']);
  });

  test('carries count and attention, and falls back to the puzzle icon', () => {
    const [panel] = buildRailPanels({ ...base, live: [live('a', { count: 3, attention: 'error', icon: 'not-an-icon', badge: '3 left' })] }).rail;
    expect(panel).toMatchObject({ count: 3, attention: 'error', icon: 'puzzle', description: '3 left', native: false });
    expect(resolvePanelIcon('robot-2')).toBe('robot-2');
  });
});

describe('reorderRailGroup', () => {
  test('moves within the group and keeps ids outside it', () => {
    expect(reorderRailGroup(['git', 'ext:gone', 'ext:a'], ['ext:a', 'ext:b'], 'ext:b', 'ext:a'))
      .toEqual(['git', 'ext:gone', 'ext:b', 'ext:a']);
    expect(reorderRailGroup([], ['ext:a'], 'ext:a', 'ext:x')).toBeNull();
  });

  test('an absent panel between two present ones keeps its place', () => {
    expect(reorderRailGroup(['ext:a', 'ext:gone', 'ext:b'], ['ext:a', 'ext:b'], 'ext:b', 'ext:a'))
      .toEqual(['ext:b', 'ext:gone', 'ext:a']);
  });
});
