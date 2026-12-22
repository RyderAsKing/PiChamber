import {
  dismissExtensionDialog,
  dropExtensionSurface,
  type PiReducerState,
} from '@/lib/pi/event-reducer';
import { piClient, type PiClientScope } from '@/lib/pi/client';
import type { PiEvent } from '@/lib/pi/protocol';
import { setPiSessionStreamEpochResolver } from '@/lib/pi/transport';
import type { PiSessionId, PiThinkingLevel } from '@/lib/pi/types';
import { getRuntimeKey, subscribeRuntimeEndpointChanged } from '@/lib/runtime-switch';
import { getPiSessionCatalogCache, type PiSessionCatalogCache } from '@/sync/pi-session-catalog-cache';
import { Connection } from '@/sync/pi-session/connection';
import { SessionStoreCore, withSession } from '@/sync/pi-session/core';
import { DaemonResets } from '@/sync/pi-session/daemon-resets';
import { DirectoryLists } from '@/sync/pi-session/directory-lists';
import { DraftEvents, type DraftEventListener } from '@/sync/pi-session/draft-events';
import { Events, type ExtensionSurfaceDismissal } from '@/sync/pi-session/events';
import { Focus, type StartOptions } from '@/sync/pi-session/focus';
import type { SessionStoreModules } from '@/sync/pi-session/modules';
import { PendingInputs, type PendingInputTransition } from '@/sync/pi-session/pending-input';
import { Prompts, type PromptDelivery, type PromptOptions } from '@/sync/pi-session/prompts';
import { SessionActivity } from '@/sync/pi-session/session-activity';
import { SessionChanges, type CreateSessionOptions } from '@/sync/pi-session/session-changes';
import { SessionTracks } from '@/sync/pi-session/session-tracks';
import { StreamEpochs } from '@/sync/pi-session/stream-epochs';
import { SyncRecovery } from '@/sync/pi-session/sync-recovery';
import { Transcripts } from '@/sync/pi-session/transcripts';
import {
  TOPIC_BROADCAST,
  TOPIC_CATALOG,
  TOPIC_CHROME,
  TOPIC_DIALOGS,
  type Listener,
  type PiConnectionState,
  type PiSessionsListStatus,
  type PiSessionStoreState,
  type PiSessionTopic,
} from '@/sync/pi-session/types';
import { clearAllRevertNavigations } from '@/sync/revert-navigation-store';

export { TOPIC_CATALOG, TOPIC_CHROME, TOPIC_DIALOGS };
export type { PiConnectionState, PiSessionsListStatus, PiSessionStoreState, PiSessionTopic };
export type { DraftEventListener, ExtensionSurfaceDismissal, PendingInputTransition };

/**
 * The sessions of one connected Pi runtime: a single event stream, the open
 * transcripts, the catalog of every known session, and which folder and session
 * are shown. All of it lives until the runtime changes, or `clear()` or
 * `dispose()` is called; showing another folder keeps the stream and the
 * transcripts. An answer that arrives after a change of runtime commits nothing.
 *
 * This file builds the parts in `sync/pi-session/` and is what the app calls.
 */
export class PiSessionStore {
  private readonly modules: SessionStoreModules;
  private readonly stopListening: Array<() => void>;

  constructor(private readonly catalogCache: PiSessionCatalogCache = getPiSessionCatalogCache()) {
    // The parts refer to each other, so each looks the others up when it runs.
    const modules = {} as SessionStoreModules;
    this.modules = Object.assign(modules, {
      core: new SessionStoreCore(catalogCache),
      tracks: new SessionTracks(),
      epochs: new StreamEpochs(modules),
      activity: new SessionActivity(modules),
      drafts: new DraftEvents(modules),
      pendingInput: new PendingInputs(modules),
      resets: new DaemonResets(modules),
      recovery: new SyncRecovery(modules),
      lists: new DirectoryLists(modules),
      transcripts: new Transcripts(modules),
      events: new Events(modules),
      changes: new SessionChanges(modules),
      prompts: new Prompts(modules),
      connection: new Connection(modules),
      focus: new Focus(modules),
    } satisfies SessionStoreModules);
    this.stopListening = [
      // A send to a session on a project daemon carries that daemon's epoch.
      setPiSessionStreamEpochResolver((runtimeKey, sessionId) => (
        runtimeKey === getRuntimeKey() ? modules.epochs.projectEpochOf(sessionId) : undefined
      )),
      subscribeRuntimeEndpointChanged(({ runtimeKey, previousRuntimeKey }) => {
        if (runtimeKey === previousRuntimeKey) {
          modules.connection.reconnectAfterTransportSwitch();
          return;
        }
        this.catalogCache.flush();
        modules.drafts.reset();
        this.forgetRuntime();
        modules.core.reset('cache');
      }),
    ];
  }

  /** Forget everything that belongs to the runtime being left. */
  private forgetRuntime(): void {
    const { core, tracks, epochs, pendingInput, recovery, lists, events, changes, prompts, connection, focus } = this.modules;
    core.runtimeGeneration += 1;
    core.deletedSessionIds.clear();
    for (const part of [tracks, epochs, pendingInput, recovery, lists, events, changes, prompts, connection, focus]) part.clear();
    clearAllRevertNavigations();
  }

  clear(): void {
    this.forgetRuntime();
    this.modules.core.reset('empty', { connection: 'ready' });
  }

  dispose(): void {
    this.catalogCache.flush();
    this.forgetRuntime();
    for (const stop of this.stopListening) stop();
    this.modules.core.reset('empty');
    this.modules.core.dropListeners();
  }

  getState = (): PiSessionStoreState => this.modules.core.state;

  /** Advances with every change of runtime; work that started under another value is out of date. */
  getRuntimeGeneration = (): number => this.modules.core.runtimeGeneration;

  /**
   * Hear about changes to one topic. Hooks name theirs, so that a token in one
   * session does not wake every transcript; without one, every change counts.
   */
  subscribe = (listener: Listener, topic: string = TOPIC_BROADCAST): (() => void) => (
    this.modules.core.subscribe(listener, topic)
  );

  subscribeDraftEvents = (listener: DraftEventListener) => this.modules.drafts.subscribe(listener);
  subscribePendingInputTransitions = (listener: (transition: PendingInputTransition) => void) => (
    this.modules.pendingInput.subscribe(listener)
  );
  subscribeOpenRequests = (listener: (event: PiEvent<'session.openUrl'>) => void) => (
    this.modules.events.subscribeOpenRequests(listener)
  );
  /** Hears surfaces this tab held end (UI side effects such as toasts). */
  subscribeExtensionSurfaceDismissals = (listener: (dismissal: ExtensionSurfaceDismissal) => void) => (
    this.modules.events.subscribeSurfaceDismissals(listener)
  );

  reportError(error: unknown): void {
    this.modules.connection.reportError(error);
  }

  // Folder and session shown

  start(options: StartOptions = {}): Promise<void> {
    return this.modules.focus.start(options);
  }

  connectWithoutProject(): Promise<void> {
    return this.modules.focus.connectWithoutProject();
  }

  open(directory: string, sessionId?: PiSessionId | null): Promise<void> {
    return this.modules.focus.open(directory, sessionId);
  }

  focusProject(directory: string | null, sessionId?: PiSessionId | null): Promise<void> {
    return this.modules.focus.focusProject(directory, sessionId);
  }

  select(sessionId: PiSessionId, directory?: string): Promise<void> {
    return this.modules.focus.select(sessionId, directory);
  }

  /** The session last selected in this folder since the runtime was attached. */
  lastSelectedSessionForDirectory(directory: string | null): PiSessionId | null {
    return this.modules.focus.lastSelectedIn(directory);
  }

  refreshDirectoryCatalog(directory: string) {
    return this.modules.lists.refresh(directory);
  }

  refreshAllDirectoryCatalogs(directories: Iterable<string>): Promise<void> {
    return this.modules.lists.refreshAll(directories);
  }

  // Transcripts

  /** Read a transcript without selecting its session, unless it is resident already. */
  async ensureHydrated(sessionId: PiSessionId): Promise<void> {
    if (sessionId) await this.modules.transcripts.ensureHydrated(sessionId);
  }

  /**
   * Read a transcript again. One shown read-only because its sandbox could not
   * start is live once the sandbox works.
   */
  async reloadSession(sessionId: PiSessionId): Promise<void> {
    if (sessionId) await this.modules.transcripts.hydrate(sessionId, { force: true });
  }

  loadOlderMessages(sessionId: PiSessionId): Promise<boolean> {
    return this.modules.transcripts.loadOlder(sessionId);
  }

  navigate(sessionId: PiSessionId, messageId: string) {
    return this.modules.transcripts.navigate(sessionId, messageId);
  }

  // Whole sessions

  create(title?: string, options: CreateSessionOptions = {}): Promise<PiSessionId> {
    return this.modules.changes.create(title, options);
  }

  rename(sessionId: PiSessionId, title: string): Promise<void> {
    return this.modules.changes.rename(sessionId, title);
  }

  archive(sessionId: PiSessionId, archived: boolean, directory?: string): Promise<void> {
    return this.modules.changes.archive(sessionId, archived, directory);
  }

  fork(sessionId: PiSessionId, messageId?: string): Promise<void> {
    return this.modules.changes.fork(sessionId, messageId);
  }

  remove(sessionId: PiSessionId, directory?: string): Promise<void> {
    return this.modules.changes.remove(sessionId, directory);
  }

  /** Whether the session was deleted on this runtime, here or by another client. */
  isDeleted(sessionId: PiSessionId): boolean {
    return this.modules.core.isDeleted(sessionId);
  }

  /** A session left the global list although no event said so. False when that was known. */
  commitMissedDeletion(sessionId: PiSessionId, directory: string): boolean {
    return this.modules.changes.commitDeletion(sessionId, directory);
  }

  // Sends and controls

  prompt(
    sessionId: PiSessionId,
    text: string,
    delivery: PromptDelivery = 'prompt',
    attachments?: Array<{ id: string }>,
    options: PromptOptions = {},
  ) {
    return this.modules.prompts.prompt(sessionId, text, delivery, attachments, options);
  }

  runBash(sessionId: PiSessionId, command: string, options?: { excludeFromContext?: boolean }) {
    return this.modules.prompts.runBash(sessionId, command, options);
  }

  private scope(): PiClientScope {
    return this.modules.core.scope();
  }

  abort = (sessionId: PiSessionId) => piClient.abortSession({ sessionId }, this.scope());
  abortBash = (sessionId: PiSessionId) => piClient.abortBash({ sessionId }, this.scope());
  compact = (sessionId: PiSessionId, customInstructions?: string) => piClient.compactSession({
    sessionId,
    ...(customInstructions ? { customInstructions } : {}),
  }, this.scope());
  setModel = (sessionId: PiSessionId, providerId: string, modelId: string) => (
    piClient.setSessionModel({ sessionId, model: { providerId, modelId } }, this.scope())
  );
  setThinking = (sessionId: PiSessionId, thinking: PiThinkingLevel) => (
    piClient.setSessionThinking({ sessionId, thinking }, this.scope())
  );
  tree = (sessionId: PiSessionId) => piClient.getSessionTree(sessionId, this.scope());
  uploadFile = (file: Blob, input: { filename: string; mime: string; signal?: AbortSignal }) => (
    piClient.uploadAttachment(file, input, this.scope())
  );
  deleteUpload = (id: string) => piClient.deleteAttachment(id, this.scope());

  // Extension UI held in the transcript state

  private commitReducer(sessionId: PiSessionId, reducer: PiReducerState, topics: readonly string[] = []): void {
    const { core } = this.modules;
    if (reducer !== core.state.reducer) core.commit({ reducer }, [`session:${sessionId}`, ...topics]);
  }

  /** Forget editor operations up to `sequence`, so that a remount does not apply them again. */
  consumeExtensionEditor(sessionId: PiSessionId, sequence: number): void {
    const { reducer } = this.getState();
    const session = reducer.bySession.get(sessionId);
    if (!session?.extensionEditorOps) return;
    const remaining = session.extensionEditorOps.filter((op) => op.sequence > sequence);
    this.commitReducer(sessionId, withSession(reducer, {
      ...session,
      extensionEditorOps: remaining.length > 0 ? remaining : undefined,
    }));
  }

  /** Remove an answered dialog from those that wait. */
  dismissExtensionDialog(sessionId: PiSessionId, requestId: string): void {
    this.commitReducer(sessionId, dismissExtensionDialog(this.getState().reducer, sessionId, requestId), [TOPIC_DIALOGS]);
  }

  /** Drop a custom() surface the server says is no longer open. */
  dropExtensionSurface(sessionId: PiSessionId, surfaceId: string): void {
    this.commitReducer(sessionId, dropExtensionSurface(this.getState().reducer, sessionId, surfaceId));
  }
}

let sharedStore: PiSessionStore | null = null;

export const getPiSessionStore = (): PiSessionStore => {
  sharedStore ??= new PiSessionStore();
  return sharedStore;
};

/** Hear what happens to sessions warmed for a new-session draft; see `DraftEvents`. */
export const subscribeDraftEvents = (listener: DraftEventListener): (() => void) => (
  getPiSessionStore().subscribeDraftEvents(listener)
);

/** Hear Open requests, live or replayed; listeners judge freshness from the payload. */
export const subscribeOpenRequests = (listener: (event: PiEvent<'session.openUrl'>) => void): (() => void) => (
  getPiSessionStore().subscribeOpenRequests(listener)
);

/** Hear when a session starts or stops waiting for the user; see `PendingInputTransition`. */
export const subscribePendingInputTransitions = (
  listener: (transition: PendingInputTransition) => void,
): (() => void) => getPiSessionStore().subscribePendingInputTransitions(listener);

const viteHot = (import.meta as ImportMeta & { hot?: { dispose: (cb: () => void) => void } }).hot;
viteHot?.dispose(() => {
  sharedStore?.dispose();
  sharedStore = null;
});
