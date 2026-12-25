/* eslint-disable react-refresh/only-export-components */
import React, { useCallback, useEffect, useRef, useSyncExternalStore, type ReactNode } from 'react';
import { getPiSessionStore, type PiSessionStore, type PiSessionStoreState, type PiSessionTopic } from '@/apps/pi-session-store';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { parseRoute } from '@/lib/router';
import { isNewSessionDraftActive } from '@/lib/router/session-intent';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { createSnapshotSelectorCache } from './select-snapshot';
import { readLastActiveSession } from '@/sync/last-session-cache';
import { getRuntimeKey } from '@/lib/runtime-switch';
import { isCapacitorMobileApp } from '@/apps/mobileNativeChrome';

const PiSessionContext = React.createContext<PiSessionStore | null>(null);

export const usePiSessionStore = (): PiSessionStore => {
  const store = React.useContext(PiSessionContext);
  return store ?? getPiSessionStore();
};

export const PiSessionProvider = ({ children, directory }: { children: ReactNode; directory?: string | null }) => {
  const store = React.useMemo(() => getPiSessionStore(), []);
  const activeProjectDirectory = useProjectsStore((state) => (
    state.projects.find((project) => project.id === state.activeProjectId)?.path ?? null
  ));
  const targetDirectory = directory?.trim() || activeProjectDirectory;

  // The store belongs to the connected runtime, not to the project in view:
  // once attached, `start` only moves the focus, and background runs of other
  // folders keep streaming.
  useEffect(() => {
    const { newSessionDraft, currentSessionId } = useSessionUIStore.getState();
    const isDraft = isNewSessionDraftActive(newSessionDraft, currentSessionId);
    const directory = targetDirectory ?? undefined;
    const { sessionId: routed } = parseRoute();
    if (routed && !isDraft) {
      const { selectedSessionId, connection } = store.getState();
      if (selectedSessionId !== routed || connection !== 'ready') void store.start({ directory, sessionId: routed });
      return;
    }
    // A folder visited before opens on its last session. After a full reload
    // only the last session overall is known, and its folder is a guess.
    // Native mobile restores that one itself, once it is in a list.
    const visited = isDraft ? null : store.lastSelectedSessionForDirectory(targetDirectory);
    const saved = isDraft || visited || isCapacitorMobileApp() ? null : readLastActiveSession(getRuntimeKey());
    if (saved) void store.start({ directory, sessionId: saved.sessionId, sessionDirectoryKnown: false });
    else if (directory) void store.start({ directory, sessionId: visited ?? undefined });
    else void store.connectWithoutProject();
  }, [store, targetDirectory]);
  return <PiSessionContext.Provider value={store}>{children}</PiSessionContext.Provider>;
};

/**
 * A value from the session store, read again when `topic` changes. The value is
 * cached per store state, not per selector: a selector that uses an id needs a
 * topic with that id (`session:<id>`) or that id as `cacheKey`, or it returns
 * the previous id's value.
 */
export function usePiSessionSnapshot<T>(
  selector: (state: PiSessionStoreState) => T,
  isEqual?: (a: T, b: T) => boolean,
  topic: PiSessionTopic = '*',
  cacheKey = '',
): T {
  const store = usePiSessionStore();
  const selectorRef = useRef(selector);
  selectorRef.current = selector;
  const isEqualRef = useRef(isEqual);
  isEqualRef.current = isEqual;
  const cacheRef = useRef<{
    key: string;
    select: ReturnType<typeof createSnapshotSelectorCache<PiSessionStoreState, T>>;
  } | null>(null);
  const key = `${topic}\u0000${cacheKey}`;
  if (cacheRef.current?.key !== key) {
    cacheRef.current = { key, select: createSnapshotSelectorCache<PiSessionStoreState, T>() };
  }

  const getSelection = useCallback(
    () => cacheRef.current!.select(store.getState(), selectorRef.current, isEqualRef.current),
    [store],
  );
  const subscribe = useCallback(
    (listener: () => void) => store.subscribe(listener, topic),
    [store, topic],
  );

  return useSyncExternalStore(subscribe, getSelection, getSelection);
}

