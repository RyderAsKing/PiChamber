import type { PiSessionEvent } from '@/lib/pi/protocol';
import { deriveSessionTitle } from '@/lib/chat/deriveSessionTitle';
import {
  applyLifecycleChange,
  applyPendingInputObservation,
  applyTitleChange,
  applyTitleGenerating,
  touchRecordUpdatedAt,
  upsertStubRecord,
  type PiSessionCatalogState,
} from '@/sync/pi-session-catalog';
import { catalogLifecycleFromReducer, lifecycleFromEvent } from './helpers';
import type { SessionStoreModules } from './modules';

const LIFECYCLE_EVENT_NAMES = new Set(['session.snapshot', 'session.interrupted', 'session.deleted']);

export const affectsCatalogLifecycle = (event: PiSessionEvent): boolean => (
  lifecycleFromEvent(event) !== undefined || LIFECYCLE_EVENT_NAMES.has(event.name)
);

const applyTitle = (catalog: PiSessionCatalogState, event: PiSessionEvent): PiSessionCatalogState => {
  const { sessionId, directory } = event;
  // Title generation is reported only as events, so a client that missed its
  // end while detached clears the mark with the next snapshot.
  if (event.name === 'session.snapshot') return applyTitleGenerating(catalog, sessionId, false);
  if (event.name === 'session.title') return applyTitleGenerating(catalog, sessionId, event.payload.generating === true);
  if (event.name === 'session.updated') {
    const row = catalog.byId.get(sessionId);
    const title = event.payload.title?.trim();
    // Pi cleared the name: back to the title from the first prompt.
    if (!title) return row ? applyTitleChange(catalog, sessionId, deriveSessionTitle(row.preview ?? ''), row.updatedAt) : catalog;
    const listed = upsertStubRecord(catalog, sessionId, directory, 'idle');
    return applyTitleChange(listed, sessionId, title, listed.byId.get(sessionId)!.updatedAt);
  }
  if (event.name === 'assistant.message.start' && event.payload.role === 'user') {
    const touched = touchRecordUpdatedAt(catalog, sessionId, Date.now(), { directory, lifecycle: 'busy' });
    const row = touched.byId.get(sessionId)!;
    const title = deriveSessionTitle(event.payload.text ?? '');
    return title && !row.title.trim() ? applyTitleChange(touched, sessionId, title, row.updatedAt) : touched;
  }
  return catalog;
};

/**
 * The catalog after a batch of accepted events: lifecycle, titles, pending
 * input, and the recency a user message gives. A session no folder listing has
 * named yet gets a stub row when it runs or waits for the user.
 */
export const mirrorIntoCatalog = (
  core: SessionStoreModules['core'],
  pendingInput: SessionStoreModules['pendingInput'],
  events: readonly PiSessionEvent[],
): PiSessionCatalogState => {
  let { catalog } = core.state;
  for (const event of events) {
    const { sessionId, directory } = event;
    if (core.isDeleted(sessionId)) continue;
    const session = core.state.reducer.bySession.get(sessionId);
    const eventLifecycle = lifecycleFromEvent(event);
    if (eventLifecycle !== undefined) catalog = upsertStubRecord(catalog, sessionId, directory, eventLifecycle);
    // A resident transcript knows the lifecycle. Otherwise the reducer may hold
    // only what a stray delta left, idle by default, so just events about the
    // lifecycle count. A retry ends with the first output, which is no such
    // event: the reducer turns busy and the row follows.
    const isRetryOver = session?.lifecycle === 'busy' && catalog.byId.get(sessionId)?.lifecycle === 'retry';
    if (session && (core.isHydrated(sessionId) || affectsCatalogLifecycle(event) || isRetryOver)) {
      catalog = applyLifecycleChange(catalog, sessionId, catalogLifecycleFromReducer(session.lifecycle), session.retry);
    }
    // An older daemon's snapshot has no `inputState`, which leaves the value as it is.
    const inputState = event.name === 'session.input'
      ? event.payload
      : event.name === 'session.snapshot' ? event.payload.snapshot.inputState : undefined;
    if (inputState && pendingInput.accept(sessionId, event.sequence)) {
      catalog = applyPendingInputObservation(catalog, sessionId, directory, inputState.pending);
    }
    catalog = applyTitle(catalog, event);
  }
  return catalog;
};
