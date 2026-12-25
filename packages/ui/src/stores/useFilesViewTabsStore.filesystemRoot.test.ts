import { beforeEach, describe, expect, test } from 'bun:test';
import { useFilesViewTabsStore } from './useFilesViewTabsStore';

describe('useFilesViewTabsStore filesystem roots', () => {
  beforeEach(() => {
    useFilesViewTabsStore.setState({ byRoot: {}, activeRuntimeKey: 'runtime-a', runtimeSnapshots: {} });
  });

  test('expands and collapses folders directly under /', () => {
    const store = useFilesViewTabsStore.getState();

    store.toggleExpandedPath('/', '/bin');
    expect(useFilesViewTabsStore.getState().byRoot['/']?.expandedPaths).toEqual(['/bin']);

    store.toggleExpandedPath('/', '/bin');
    expect(useFilesViewTabsStore.getState().byRoot['/']?.expandedPaths).toEqual([]);
  });

  test('opens and selects paths directly under /', () => {
    const store = useFilesViewTabsStore.getState();

    store.addOpenPath('/', '/bin/bash');
    store.expandPaths('/', ['/bin']);
    store.setSelectedPath('/', '/bin/bash');

    const state = useFilesViewTabsStore.getState().byRoot['/'];
    expect(state?.openPaths).toEqual(['/bin/bash']);
    expect(state?.expandedPaths).toEqual(['/bin']);
    expect(state?.selectedPath).toBe('/bin/bash');
  });

  test('filters expanded path batches to real children of /', () => {
    useFilesViewTabsStore.getState().expandPaths('/', ['/bin', '/etc', 'relative/path']);

    expect(useFilesViewTabsStore.getState().byRoot['/']?.expandedPaths).toEqual(['/bin', '/etc']);
  });

  test('removes expanded paths by prefix under / without closing other folders', () => {
    const store = useFilesViewTabsStore.getState();

    store.expandPaths('/', ['/bin', '/bin/sub', '/etc']);
    store.removeExpandedPathsByPrefix('/', '/bin');

    expect(useFilesViewTabsStore.getState().byRoot['/']?.expandedPaths).toEqual(['/etc']);
  });

  test('supports a Windows drive root without doubling its slash', () => {
    const store = useFilesViewTabsStore.getState();

    store.toggleExpandedPath('C:/', 'C:/Windows');
    store.addOpenPath('C:/', 'C:/Windows/notepad.exe');
    store.setSelectedPath('C:/', 'C:/Windows/notepad.exe');

    const state = useFilesViewTabsStore.getState().byRoot['C:/'];
    expect(state?.expandedPaths).toEqual(['C:/Windows']);
    expect(state?.openPaths).toEqual(['C:/Windows/notepad.exe']);
    expect(state?.selectedPath).toBe('C:/Windows/notepad.exe');
  });

  test('keeps / entries across runtime switches', () => {
    useFilesViewTabsStore.getState().addOpenPath('/', '/bin/bash');
    useFilesViewTabsStore.getState().toggleExpandedPath('/', '/bin');

    useFilesViewTabsStore.getState().resetForRuntimeSwitch('runtime-b');
    expect(useFilesViewTabsStore.getState().byRoot).toEqual({});

    useFilesViewTabsStore.getState().resetForRuntimeSwitch('runtime-a');
    const state = useFilesViewTabsStore.getState().byRoot['/'];
    expect(state?.openPaths).toEqual(['/bin/bash']);
    expect(state?.expandedPaths).toEqual(['/bin']);
  });
});
