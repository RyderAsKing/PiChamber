import { useDirectoryStore } from '@/stores/useDirectoryStore';
import { markStartupTrace } from '@/lib/startupTrace';
import { toDirectoryKey } from './directoryScope';
import type { ConfigStore } from './configTypes';
import type { UseBoundStore, StoreApi } from 'zustand';

let unsubscribeConfigStoreDirectoryChanges: (() => void) | null = null;

export const setupConfigStoreSubscribers = (
  store: UseBoundStore<StoreApi<ConfigStore>>
): void => {
  if (typeof window !== 'undefined') {
    window.__zustand_config_store__ = store;
  }

  if (typeof window !== 'undefined' && !unsubscribeConfigStoreDirectoryChanges) {
    unsubscribeConfigStoreDirectoryChanges = useDirectoryStore.subscribe(
      (state, prevState) => {
        const nextKey = toDirectoryKey(state.currentDirectory);
        const prevKey = toDirectoryKey(prevState.currentDirectory);
        if (nextKey === prevKey) {
          return;
        }

        markStartupTrace('directoryStore:changed', {
          previous: prevKey,
          next: nextKey,
        });
        void store.getState().activateDirectory(state.currentDirectory);
      }
    );
  }
};
