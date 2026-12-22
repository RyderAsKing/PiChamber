import type {
  PiExtensionSurfaceFrame,
  PiExtensionSurfaceFullFrame,
  PiExtensionSurfaceLineCells,
  PiExtensionSurfaceMeta,
  PiExtensionSurfaceSnapshot,
} from '../protocol';
import type { PiSessionId } from '../types';
import { withSession } from './reducerHelpers';
import type { PiReducerSessionState, PiReducerState } from './reducerTypes';

/** The current frame of a `ctx.ui.custom()` surface. */
export interface PiExtensionSurfaceLiveFrame extends Omit<PiExtensionSurfaceFullFrame, 'cells'> {
  /** Wide cells per line, `undefined` for lines without any. */
  cells: Array<PiExtensionSurfaceLineCells | undefined>;
}

/** A surface in reducer state: metadata plus its latest frame. */
export interface PiExtensionSurfaceState extends PiExtensionSurfaceMeta {
  frame: PiExtensionSurfaceLiveFrame | null;
  /**
   * Set when a patch did not apply to the frame held here (a missed live
   * frame). The UI asks for a full frame; the next full frame clears it.
   */
  stale?: boolean;
}

const liveFrameOf = (frame: PiExtensionSurfaceFullFrame): PiExtensionSurfaceLiveFrame => ({
  ...frame,
  cells: frame.lines.map((_line, index) => frame.cells?.[index]),
});

/** The open surfaces, or `undefined` when none are. */
export const surfacesFromSnapshot = (
  entries: PiExtensionSurfaceSnapshot[] = [],
): Map<string, PiExtensionSurfaceState> | undefined => (
  entries.length === 0 ? undefined : new Map(entries.map((entry) => (
    [entry.surfaceId, { ...entry, frame: entry.frame ? liveFrameOf(entry.frame) : null }]
  )))
);

const writeSurface = (session: PiReducerSessionState, surface: PiExtensionSurfaceState): void => {
  session.extensionSurfaces = new Map(session.extensionSurfaces).set(surface.surfaceId, surface);
};

export const reduceExtensionSurface = (session: PiReducerSessionState, meta: PiExtensionSurfaceMeta): void => {
  const current = session.extensionSurfaces?.get(meta.surfaceId);
  writeSurface(session, { ...meta, frame: current?.frame ?? null, stale: current?.stale });
};

/**
 * Applies a full frame or a patch. A patch whose `base` is not the frame
 * held here marks the surface stale instead of drawing a wrong frame.
 * Frames for surfaces this client does not know are ignored: metadata
 * always arrives first, live or from the snapshot.
 */
export const reduceExtensionSurfaceFrame = (
  session: PiReducerSessionState,
  frame: PiExtensionSurfaceFrame,
): void => {
  const current = session.extensionSurfaces?.get(frame.surfaceId);
  if (!current || (current.frame && frame.version <= current.frame.version)) return;
  if ('lines' in frame) {
    writeSurface(session, { ...current, frame: liveFrameOf(frame), stale: false });
    return;
  }
  const { base, changes, ...shared } = frame;
  if (current.frame?.version !== base) {
    if (!current.stale) writeSurface(session, { ...current, stale: true });
    return;
  }
  const { frame: previous } = current;
  const lines = Array.from({ length: frame.length }, (_, index) => previous.lines[index] ?? '');
  const cells = Array.from({ length: frame.length }, (_, index) => previous.cells[index]);
  for (const change of changes) {
    lines[change.index] = change.line;
    cells[change.index] = change.cells;
  }
  writeSurface(session, { ...current, frame: { ...shared, lines, cells }, stale: false });
};

export const reduceExtensionSurfaceDismiss = (session: PiReducerSessionState, surfaceId: string): void => {
  if (!session.extensionSurfaces?.has(surfaceId)) return;
  const surfaces = new Map(session.extensionSurfaces);
  surfaces.delete(surfaceId);
  session.extensionSurfaces = surfaces.size > 0 ? surfaces : undefined;
};

/**
 * Drops a surface the server reported as not open (a missed dismiss).
 * Returns the same state when there is nothing to drop.
 */
export const dropExtensionSurface = (
  state: PiReducerState,
  sessionId: PiSessionId,
  surfaceId: string,
): PiReducerState => {
  const session = state.bySession.get(sessionId);
  if (!session?.extensionSurfaces?.has(surfaceId)) return state;
  const next = { ...session };
  reduceExtensionSurfaceDismiss(next, surfaceId);
  return withSession(state, next);
};
