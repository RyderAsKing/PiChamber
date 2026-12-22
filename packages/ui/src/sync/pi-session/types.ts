import type { PiRequestError } from '@/lib/pi/client';
import type { PiReducerState } from '@/lib/pi/event-reducer';
import type { PiSessionCatalogState } from '@/sync/pi-session-catalog';
import type { PiSessionId } from '@/lib/pi/types';

export type PiSessionTopic =
  | `session:${PiSessionId}`
  | 'catalog'
  | 'chrome'
  | 'dialogs'
  | '*';

export const TOPIC_BROADCAST = '*';
export const TOPIC_CATALOG = 'catalog';
export const TOPIC_DIALOGS = 'dialogs';
export const TOPIC_CHROME = 'chrome';

export type PiConnectionState = 'loading' | 'ready' | 'unavailable' | 'error';
export type PiSessionsListStatus = 'idle' | 'loading' | 'ready' | 'failed';

export interface PiSessionStoreState {
  /** Currently focused project directory. Switching folders updates this without
   *  disposing the live event stream or clearing the resident session cluster. */
  directory: string | null;
  selectedSessionId: PiSessionId | null;
  reducer: PiReducerState;
  connection: PiConnectionState;
  error: PiRequestError | null;
  /** Sessions whose transcript was read from the server and is resident in `reducer`. */
  hydratedSessionIds: ReadonlySet<PiSessionId>;
  /**
   * Per-session hydrate failures. A missing or unreadable session must not
   * take the cluster to `connection: 'error'` (that looks like a daemon
   * outage) and must not leave the chat on the PiChamber logo forever.
   * `useSessionMessageLoadState` maps this to the existing
   * "Session could not be loaded" block.
   */
  sessionLoadErrorById: ReadonlyMap<PiSessionId, PiRequestError>;
  /** True while a `focusProject` is in flight (between pointer swap and
   *  list/hydrate settle or fail). Chat uses this to keep the existing
   *  chat visible — the PiChamber logo replaces an empty draft on a cold
   *  transition, but the bare `ChatEmptyState` must never appear. */
  focusPending: boolean;
  /** Whether the *focused folder* was listed. `ready` covers a folder that
   *  has no sessions; `failed` shows a Try-again block in the chat instead
   *  of an empty success. */
  sessionsListStatus: PiSessionsListStatus;
  /** Runtime-scoped live catalog — metadata for every Pi session this
   *  runtime has surfaced, kept in lockstep with the SSE event stream
   *  and per-directory listings. Transcripts stay in `reducer.bySession`
   *  (LRU-capped); the catalog is metadata-only. See
   *  `pi-session-catalog.ts` for membership, lifecycle, and reference-
   *  hygiene rules. */
  catalog: PiSessionCatalogState;
}

export type Listener = () => void;

/** Soft cap for resident transcripts kept in `reducer.bySession`. Idle
 *  transcripts can be evicted; `lastSequence` survives the eviction so
 *  reconnect/rehydrate resumes without rewinding past accepted events. */
export const PI_TRANSCRIPT_EVICTION_SOFT_CAP = 16;

/** How many folders are listed, or open sessions reread, at the same time. */
export const BACKGROUND_REQUEST_CONCURRENCY = 2;

/** Bounded automatic retry passes per recovery cycle. A scope that keeps
 *  failing stays recorded as an obligation and is retried on the next
 *  stream-health signal or reconnect instead of looping forever. */
export const PI_SYNC_RECOVERY_MAX_ATTEMPTS = 5;

/** Single automatic retry delay for transient focus-list failures. Short
 *  enough that the chat loader does not visibly stall, long enough that we
 *  do not pile onto a 5xx storm. */
export const FOCUS_RETRY_DELAY_MS = 300;

export const RECOVERABLE_CONNECTION_CODES = new Set([
  'DAEMON_UNAVAILABLE',
  'DAEMON_TIMEOUT',
  'DAEMON_STARTING',
  'DAEMON_START_TIMEOUT',
  'DAEMON_SPAWN_FAILED',
  'DAEMON_REQUEST_FAILED',
]);
