import React from 'react';

import type { Session } from '@/lib/chat/types';
import { useSessionPinnedStore } from '@/stores/useSessionPinnedStore';
import { createSessionLifecycleComparator, useSessionOrderingStore } from '@/sync/session-ordering';
import { useCatalogUiSessions } from '@/sync/sync-context';
import { useSessionPlaces, type SessionPlace } from './useSessionPlaces';

/** A session with its forks, as the session switchers list them. */
export interface SwitcherItem extends SessionPlace {
  session: Session;
  forks: SwitcherItem[];
}

/** The open sessions in the sidebar's order. */
export const useOrderedSessions = (): Session[] => {
  const sessions = useCatalogUiSessions({ archived: false });
  const pinnedIds = useSessionPinnedStore((state) => state.ids);
  const ranks = useSessionOrderingStore((state) => state.rankById);
  return React.useMemo(() => [...sessions].sort(createSessionLifecycleComparator(pinnedIds, ranks)), [pinnedIds, ranks, sessions]);
};

export const useSwitcherItems = (limit = 50): SwitcherItem[] => {
  const sessions = useOrderedSessions();
  const placeOf = useSessionPlaces();
  return React.useMemo(() => {
    const build = (session: Session): SwitcherItem => ({
      session,
      ...placeOf(session),
      forks: sessions.filter((fork) => fork.parentID === session.id).map(build),
    });
    return sessions.filter((session) => !session.parentID).slice(0, limit).map(build);
  }, [limit, placeOf, sessions]);
};
