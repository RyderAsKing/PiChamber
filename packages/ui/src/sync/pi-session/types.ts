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
  /** The folder that is shown. */
  directory: string | null;
  selectedSessionId: PiSessionId | null;
  reducer: PiReducerState;
  connection: PiConnectionState;
  error: PiRequestError | null;
  /** Sessions whose transcript was read from the server and is resident in `reducer`. */
  hydratedSessionIds: ReadonlySet<PiSessionId>;
  /**
   * Sessions that could not be read; their chat says so. It is not a
   * connection error, which would look like an outage in every other chat.
   */
  sessionLoadErrorById: ReadonlyMap<PiSessionId, PiRequestError>;
  /** Another folder is being opened: the chat shows its loader, never an empty state. */
  focusPending: boolean;
  /** Whether the shown folder was listed. `ready` also covers one without
   *  sessions; `failed` offers to try again in the chat. */
  sessionsListStatus: PiSessionsListStatus;
  /** Metadata of every session this runtime has named; see `pi-session-catalog.ts`. */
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
