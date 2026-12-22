/**
 * What a session left behind by going back in its conversation. Pi only moves
 * its active leaf, so this keeps the messages for the dock and redo. In memory,
 * and dropped with the session or the server it belongs to.
 */

import { create } from 'zustand';

type RevertedMessage = {
  id: string;
  role: 'user' | 'assistant';
  /** One line for the dock. */
  preview: string;
};

type RevertNavigation = {
  targetEntryId: string;
  /** Where redo goes back to. */
  previousLeafId: string | null;
  abandoned: RevertedMessage[];
};

const useRevertNavigationStore = create<{ bySession: ReadonlyMap<string, RevertNavigation> }>(() => ({
  bySession: new Map(),
}));

export const getRevertNavigation = (sessionId: string): RevertNavigation | undefined => (
  useRevertNavigationStore.getState().bySession.get(sessionId)
);

export const setRevertNavigation = (sessionId: string, navigation: RevertNavigation): void => {
  useRevertNavigationStore.setState(({ bySession }) => ({ bySession: new Map(bySession).set(sessionId, navigation) }));
};

export const clearRevertNavigation = (sessionId: string): void => {
  if (!getRevertNavigation(sessionId)) return;
  const bySession = new Map(useRevertNavigationStore.getState().bySession);
  bySession.delete(sessionId);
  useRevertNavigationStore.setState({ bySession });
};

export const clearAllRevertNavigations = (): void => {
  useRevertNavigationStore.setState({ bySession: new Map() });
};

export const useRevertNavigation = (sessionId: string | null): RevertNavigation | undefined => (
  useRevertNavigationStore(({ bySession }) => bySession.get(sessionId ?? ''))
);
