import { beforeEach, describe, expect, test } from 'bun:test';

import { useUIStore } from '@/stores/useUIStore';

describe('setContextRailPanelHidden', () => {
  beforeEach(() => {
    useUIStore.setState({ contextRailHidden: [], contextPanelByDirectory: {} });
  });

  test('hiding a panel closes its open tab, so the rail item can go', () => {
    const store = useUIStore.getState();
    store.openContextRailPanel('/work', 'ext:crew', 'Crew', { toggle: false });
    store.openContextRailPanel('/other', 'ext:crew', 'Crew', { toggle: false });
    expect(useUIStore.getState().contextPanelByDirectory['/work']?.tabs.map((tab) => tab.id)).toEqual(['extension-panel:ext:crew']);

    useUIStore.getState().setContextRailPanelHidden('ext:crew', true);
    expect(useUIStore.getState().contextRailHidden).toEqual(['ext:crew']);
    expect(useUIStore.getState().contextPanelByDirectory['/work']?.tabs ?? []).toEqual([]);
    expect(useUIStore.getState().contextPanelByDirectory['/other']?.tabs ?? []).toEqual([]);
  });

  test('showing it again opens nothing', () => {
    useUIStore.setState({ contextRailHidden: ['ext:crew'] });
    useUIStore.getState().setContextRailPanelHidden('ext:crew', false);
    expect(useUIStore.getState().contextRailHidden).toEqual([]);
    expect(useUIStore.getState().contextPanelByDirectory).toEqual({});
  });
});

describe('closeContextRailPanel', () => {
  beforeEach(() => {
    useUIStore.setState({ contextRailHidden: [], contextPanelByDirectory: {} });
  });

  test('closes the tab in that folder only and hides nothing', () => {
    const store = useUIStore.getState();
    store.openContextRailPanel('/work', 'ext:crew', 'Crew', { toggle: false });
    store.openContextRailPanel('/other', 'ext:crew', 'Crew', { toggle: false });

    useUIStore.getState().closeContextRailPanel('/work', 'ext:crew');
    expect(useUIStore.getState().contextPanelByDirectory['/work']?.tabs ?? []).toEqual([]);
    expect(useUIStore.getState().contextPanelByDirectory['/other']?.tabs.map((tab) => tab.id)).toEqual(['extension-panel:ext:crew']);
    expect(useUIStore.getState().contextRailHidden).toEqual([]);
  });
});
