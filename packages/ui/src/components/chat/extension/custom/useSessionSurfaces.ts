import * as React from 'react';

import type { PiExtensionSurfaceState } from '@/lib/pi/reducers/customSurfaceReducers';
import { usePiSessionSnapshot } from '@/sync/pi-session-context';

const NONE: PiExtensionSurfaceState[] = [];

/** The session's open surfaces by id, in the order they opened. */
export const useSessionSurfaceMap = (sessionId: string | null | undefined) => usePiSessionSnapshot(
  (state) => (sessionId ? state.reducer.bySession.get(sessionId)?.extensionSurfaces : undefined),
  Object.is,
  sessionId ? `session:${sessionId}` : '*',
  sessionId ?? '',
);

/** The session's open surfaces, the topmost last. */
export const useSessionSurfaces = (sessionId: string | null | undefined): PiExtensionSurfaceState[] => {
  const surfaces = useSessionSurfaceMap(sessionId);
  return React.useMemo(() => (surfaces ? [...surfaces.values()].sort((a, b) => a.z - b.z) : NONE), [surfaces]);
};
