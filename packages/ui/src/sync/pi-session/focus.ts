import { piClient, PiRequestError } from '@/lib/pi/client';
import type { PiSessionDetailResponse, PiSessionListItem } from '@/lib/pi/protocol';
import type { PiSessionId } from '@/lib/pi/types';
import { normalizePath } from '@/lib/pathNormalization';
import { getRuntimeKey } from '@/lib/runtime-switch';
import { asError, isInvalidSessionError } from './helpers';
import type { SessionStoreModules } from './modules';
import { FOCUS_RETRY_DELAY_MS, TOPIC_CATALOG, TOPIC_CHROME } from './types';

export interface StartOptions {
  directory?: string | null;
  sessionId?: PiSessionId | null;
  /** False when `directory` is a guess kept from an earlier visit: the session is asked where it is first. */
  sessionDirectoryKnown?: boolean;
}

const isSameDirectory = (left: string | null | undefined, right: string | null | undefined): boolean => (
  normalizePath(left) === normalizePath(right)
);

/** Whether a request can succeed a moment later. A 4xx other than 408 and 429 cannot. */
const isPassing = (error: unknown): boolean => {
  if (!(error instanceof PiRequestError) || error.code === 'DAEMON_UNAVAILABLE') return true;
  const status = error.status ?? 0;
  return (status >= 500 && status < 600) || status === 408 || status === 429;
};

/** Which folder and which session are shown, and attaching to a runtime through the first of them. */
export class Focus {
  /** The newest folder request; an older one commits nothing. */
  private request: object = {};
  /** The session wanted once the folder is listed. */
  private wanted: PiSessionId | null = null;
  /** The user's last choice of a session, counted so that a slow list can tell it is newer. */
  private choice: { sessionId: PiSessionId; directory: string | null } | null = null;
  private choiceCount = 0;
  private readonly lastByDirectory = new Map<string, PiSessionId>();

  constructor(
    private readonly store: Pick<
      SessionStoreModules,
      'core' | 'tracks' | 'events' | 'pendingInput' | 'lists' | 'transcripts' | 'changes' | 'connection'
    >,
  ) {}

  forgetConnection(): void {
    this.request = {};
    this.lastByDirectory.clear();
  }

  clear(): void {
    this.forgetConnection();
    this.wanted = null;
    this.choice = null;
  }

  lastSelectedIn(directory: string | null): PiSessionId | null {
    return (directory && this.lastByDirectory.get(normalizePath(directory) ?? directory)) || null;
  }

  /** The session chosen in this folder after `count` choices, if any. */
  private chosenSince(count: number, directory: string): PiSessionId | null {
    const { choice } = this;
    if (!choice || this.choiceCount <= count) return null;
    return !choice.directory || isSameDirectory(choice.directory, directory) ? choice.sessionId : null;
  }

  async start({ directory, sessionId, sessionDirectoryKnown }: StartOptions): Promise<void> {
    const { connection } = this.store;
    if (connection.isUsable()) {
      await this.focusProject(directory ?? null, sessionId ?? null);
      return;
    }
    try {
      const requested = directory?.trim() ? directory : null;
      // The server can have changed, or can use another file system, since a
      // guess was saved.
      const isGuess = Boolean(sessionId) && sessionDirectoryKnown === false;
      if (requested && !isGuess) {
        await this.open(requested, sessionId);
        return;
      }
      if (sessionId) {
        const detail = await piClient.getSession(sessionId, { runtimeKey: getRuntimeKey() }).catch(() => null);
        if (detail?.session?.directory) {
          await this.open(detail.session.directory, sessionId, detail);
          return;
        }
      }
      // A session that was not found is not carried into another folder.
      const fallbackSessionId = isGuess ? undefined : sessionId;
      if (requested) {
        await this.open(requested, fallbackSessionId);
        return;
      }
      const { projects } = await piClient.listProjects({ runtimeKey: getRuntimeKey() });
      const project = projects.find(({ selected }) => selected) ?? projects[0];
      if (project?.directory) await this.open(project.directory, fallbackSessionId);
      else await this.connectWithoutProject();
    } catch (error) {
      connection.reportError(error);
    }
  }

  /** Attach to a runtime that has no folder yet, so the app does not wait for one. */
  async connectWithoutProject(): Promise<void> {
    const { core, connection, pendingInput } = this.store;
    if (connection.isUsable()) {
      await this.focusProject(null, null);
      return;
    }
    core.runtimeGeneration += 1;
    const { runtimeGeneration } = core;
    this.request = {};
    this.wanted = null;
    const noProject = {
      directory: null,
      selectedSessionId: null,
      sessionsListStatus: 'idle',
      focusPending: false,
      error: null,
    } as const;
    core.commit({ ...noProject, connection: 'loading' });
    try {
      if (!await connection.checkHealth({ runtimeKey: getRuntimeKey() })) return;
      core.patch({ ...noProject, connection: 'ready' });
      connection.attach();
      core.emit([TOPIC_CHROME, TOPIC_CATALOG]);
      pendingInput.refresh();
    } catch (error) {
      if (runtimeGeneration === core.runtimeGeneration) connection.reportError(error);
    }
  }

  /**
   * Show another folder. The stream and the transcripts of other folders stay.
   * A wanted session that is resident is shown at once and the folder listed
   * behind it; otherwise `focusPending` keeps the chat from showing an empty
   * state while the list and the transcript load.
   */
  async focusProject(directory: string | null, sessionId: PiSessionId | null = null): Promise<void> {
    const { core, tracks, connection } = this.store;
    const next = directory?.trim() || null;
    if (isSameDirectory(next, core.state.directory)) {
      if (sessionId && sessionId !== core.state.selectedSessionId) await this.select(sessionId);
      return;
    }
    if (next && !connection.isUsable()) {
      await this.open(next, sessionId);
      return;
    }
    const request = {};
    this.request = request;
    if (!next) {
      core.commit({ directory: null, sessionsListStatus: 'idle', focusPending: false, error: null });
      return;
    }
    const isWarm = sessionId !== null && core.isHydrated(sessionId);
    this.wanted = sessionId;
    // Read before the commit: a listener may choose a session right away.
    const { choiceCount } = this;
    core.commit({
      directory: next,
      selectedSessionId: sessionId,
      sessionsListStatus: 'loading',
      focusPending: !isWarm,
      error: null,
    });
    if (isWarm) tracks.touch(sessionId);
    await this.listFocused(next, request, choiceCount);
  }

  /** List the focused folder and select its session. A failure is shown as one, never as an empty folder. */
  private async listFocused(requested: string, request: object, choiceCount: number): Promise<void> {
    const { core, tracks, lists, transcripts } = this.store;
    const runtimeKey = getRuntimeKey();
    const { runtimeGeneration } = core;
    const isCurrent = () => request === this.request && runtimeGeneration === core.runtimeGeneration;
    const baseline = core.state.catalog;
    /** Once more after a short wait when the failure can pass. Undefined when the focus moved on. */
    const withRetry = async <T>(ask: () => Promise<T>): Promise<T | undefined> => {
      try {
        return await ask();
      } catch (error) {
        if (!isPassing(error)) throw error;
        await new Promise((resolve) => setTimeout(resolve, FOCUS_RETRY_DELAY_MS));
        return isCurrent() ? ask() : undefined;
      }
    };
    try {
      const project = await withRetry(() => piClient.selectProject(requested, { runtimeKey }));
      if (!project || !isCurrent()) return;
      const { directory } = project;
      if (!isSameDirectory(directory, core.state.directory)) core.commit({ directory });
      const list = await withRetry(async () => {
        const answer = await piClient.listSessions({ directory, runtimeKey });
        if (isCurrent()) lists.assertCurrent(answer);
        return answer;
      });
      if (!list || !isCurrent()) return;
      const shown = await this.chooseSession({
        directory,
        listed: list.sessions,
        choiceCount,
        isCurrent,
        read: (sessionId) => piClient.getSession(sessionId, { directory, runtimeKey }),
        openElsewhere: ({ session }) => this.focusProject(session.directory, session.id),
      });
      if (!shown) return;
      const { sessionId } = shown;
      const isMissing = sessionId !== null && !core.isHydrated(sessionId);
      lists.commit(directory, list, shown.sessions, baseline, {
        patch: { selectedSessionId: sessionId, sessionsListStatus: 'ready', focusPending: isMissing, error: null },
      });
      if (sessionId) tracks.touch(sessionId);
      if (isMissing) await transcripts.hydrate(sessionId);
    } catch (error) {
      if (isCurrent()) core.commit({ sessionsListStatus: 'failed', focusPending: false, error: asError(error) });
    }
  }

  /**
   * The session a freshly listed folder shows: one the user chose while the
   * list was loading, else the wanted one, else the first that is not archived.
   * A wanted session the list does not name is read by id first; one that lives
   * in another folder is opened there instead. Null when nothing is left to do.
   */
  private async chooseSession({ directory, listed, choiceCount, isCurrent, read, openElsewhere }: {
    directory: string;
    listed: readonly PiSessionListItem[];
    choiceCount: number;
    isCurrent: () => boolean;
    read: (sessionId: PiSessionId) => Promise<PiSessionDetailResponse>;
    openElsewhere: (detail: PiSessionDetailResponse) => Promise<void>;
  }): Promise<{ sessions: readonly PiSessionListItem[]; sessionId: PiSessionId | null; detail?: PiSessionDetailResponse } | null> {
    const { core, changes } = this.store;
    const wanted = this.chosenSince(choiceCount, directory) ?? this.wanted;
    let sessions = listed;
    let detail: PiSessionDetailResponse | undefined;
    if (wanted && !core.isDeleted(wanted) && !listed.some((item) => item.session.id === wanted)) {
      try {
        const found = await read(wanted);
        if (!isCurrent()) return null;
        if (found.session.directory && !isSameDirectory(found.session.directory, directory)) {
          if (!this.chosenSince(choiceCount, directory)) {
            await openElsewhere(found);
            return null;
          }
        } else {
          sessions = [{ session: found.session, updatedAt: found.session.updatedAt }, ...listed];
          detail = found;
        }
      } catch (error) {
        if (!isCurrent()) return null;
        // After any other failure the session stays selected, and reading its
        // transcript shows the error.
        if (isInvalidSessionError(error)) changes.commitDeletion(wanted, directory);
      }
    }
    this.wanted = null;
    const sessionId = [this.chosenSince(choiceCount, directory), wanted].find((id) => id && !core.isDeleted(id))
      ?? sessions.find(({ session }) => !session.archived && !core.isDeleted(session.id))?.session.id
      ?? null;
    return { sessions, sessionId, detail: sessionId === wanted ? detail : undefined };
  }

  /**
   * Attach to the runtime through its first folder, or start over after the
   * connection failed. `knownDetail` is a read of the wanted session that the
   * caller already made.
   */
  async open(directory: string, sessionId?: PiSessionId | null, knownDetail?: PiSessionDetailResponse): Promise<void> {
    const { core, pendingInput, lists, transcripts, connection } = this.store;
    if (connection.isUsable()) {
      await this.focusProject(directory, sessionId);
      return;
    }
    if (directory === core.state.directory && core.state.connection === 'loading') {
      if (sessionId && sessionId !== core.state.selectedSessionId) this.wantNext(sessionId);
      return;
    }
    core.runtimeGeneration += 1;
    const { runtimeGeneration } = core;
    // A session chosen before anything was attached is wanted too, in its own folder.
    const wanted = sessionId ?? this.chosenSince(0, directory);
    this.resetConnection();
    this.wanted = wanted;
    const { choiceCount } = this;
    core.commit({ directory, selectedSessionId: wanted, connection: 'loading' });
    const runtimeKey = getRuntimeKey();
    const baseline = core.state.catalog;
    // The transcript needs none of the steps below, so it is read alongside
    // them, and used once: the epoch check there is the one a fresh read gets.
    let prefetch = wanted && !core.isDeleted(wanted) ? {
      sessionId: wanted,
      answer: knownDetail?.session.id === wanted
        ? Promise.resolve(knownDetail)
        : piClient.getSession(wanted, { directory, runtimeKey }),
    } : null;
    // A failure is seen by whoever uses it, or by nobody.
    void prefetch?.answer.catch(() => undefined);
    const takePrefetch = (id: PiSessionId) => {
      const answer = prefetch?.sessionId === id ? prefetch.answer : null;
      prefetch = null;
      return answer;
    };
    const isCurrent = () => runtimeGeneration === core.runtimeGeneration;
    try {
      const project = await piClient.selectProject(directory, { runtimeKey });
      if (!isCurrent()) return;
      if (project.directory !== directory) core.commit({ directory: project.directory });
      const scope = { directory: project.directory, runtimeKey };
      const initialHealth = await connection.checkHealth(scope);
      if (!initialHealth) return;
      const list = await piClient.listSessions(scope);
      if (!isCurrent()) return;
      lists.assertCurrent(list);
      const shown = await this.chooseSession({
        directory: project.directory,
        listed: list.sessions,
        choiceCount,
        isCurrent,
        read: (id) => takePrefetch(id) ?? piClient.getSession(id, scope),
        openElsewhere: (detail) => this.open(detail.session.directory, detail.session.id, detail),
      });
      if (!shown) return;
      // Ready before the stream is attached: from here on a click on another
      // folder changes the focus and does not start over.
      lists.commit(project.directory, list, shown.sessions, baseline, {
        patch: { selectedSessionId: shown.sessionId, connection: 'ready' },
        streamAttaching: true,
      });
      pendingInput.refresh();
      if (shown.sessionId) {
        const initialDetail = shown.detail ?? await takePrefetch(shown.sessionId)?.catch(() => undefined);
        if (isCurrent()) await transcripts.hydrate(shown.sessionId, { initialHealth, initialDetail });
      }
      if (!isCurrent() || core.state.connection !== 'ready') return;
      // An empty folder has no transcript to attach with, and the other
      // folders' rows still need the events.
      connection.attach();
      connection.markAttached();
    } catch (error) {
      if (!isCurrent()) return;
      if (asError(error).code !== 'INVALID_ARGUMENT') {
        connection.reportError(error);
        return;
      }
      // The server works and refuses this folder only: the one used last can
      // be gone. The wanted session, such as a link's, can be in another.
      const sought = this.wanted;
      const detail = sought
        ? await (takePrefetch(sought) ?? piClient.getSession(sought, { runtimeKey })).catch(() => null)
        : null;
      if (!isCurrent()) return;
      if (detail?.session.directory && !isSameDirectory(detail.session.directory, directory)) {
        await this.open(detail.session.directory, detail.session.id, detail);
      } else await this.connectWithoutProject();
    }
  }

  /**
   * Take the connection down on the same runtime. Deletions stay, so a late
   * read cannot bring a session back, and so do resident transcripts, without
   * the mark of a prompt that is no longer followed.
   */
  private resetConnection(): void {
    const { core, tracks, events, lists, connection } = this.store;
    events.flush();
    tracks.forgetConnection();
    lists.dropRunning();
    this.forgetConnection();
    connection.closeStream();
    const { reducer } = core.state;
    core.patch({
      hydratedSessionIds: new Set(),
      reducer: {
        ...reducer,
        bySession: new Map([...reducer.bySession].map(([id, session]) => (
          [id, session.awaitingPromptEcho ? { ...session, awaitingPromptEcho: undefined } : session]
        ))),
      },
    });
  }

  /** Select a session while its folder is still being listed. */
  private wantNext(sessionId: PiSessionId): void {
    this.wanted = sessionId;
    this.store.core.commit({ selectedSessionId: sessionId, error: null });
  }

  async select(sessionId: PiSessionId, directory?: string): Promise<void> {
    const { core, tracks, events, transcripts, connection } = this.store;
    // The deletion already chose the next session. A surface that still shows
    // the old id would otherwise swap the two on every commit (#305).
    if (!sessionId || core.isDeleted(sessionId)) return;
    const owner = directory ?? core.state.reducer.bySession.get(sessionId)?.directory ?? core.directoryOf(sessionId);
    this.choiceCount += 1;
    this.choice = { sessionId, directory: owner ?? core.state.directory };
    if (owner && !isSameDirectory(owner, core.state.directory)) {
      if (connection.stream) await this.focusProject(owner, sessionId);
      else await this.open(owner, sessionId);
      return;
    }
    if (core.state.connection === 'loading') {
      if (core.state.selectedSessionId !== sessionId) this.wantNext(sessionId);
      return;
    }
    if (!core.state.directory) {
      // No folder is shown: ask which one the session is in. When that fails,
      // the read below fails too and shows the error.
      const { runtimeGeneration } = core;
      const { choiceCount } = this;
      const found = await piClient.getSession(sessionId, { runtimeKey: getRuntimeKey() })
        .then((detail) => detail.session.directory, () => null);
      if (runtimeGeneration !== core.runtimeGeneration || choiceCount !== this.choiceCount || core.isDeleted(sessionId)) return;
      if (found) {
        await this.focusProject(found, sessionId);
        return;
      }
    }
    if (sessionId === core.state.selectedSessionId) {
      await transcripts.ensureHydrated(sessionId);
      transcripts.scheduleEviction();
      return;
    }
    if (core.state.directory) {
      this.lastByDirectory.set(normalizePath(core.state.directory) ?? core.state.directory, sessionId);
    }
    events.flush();
    core.commit({ selectedSessionId: sessionId, error: null, focusPending: false });
    tracks.touch(sessionId);
    // A transcript read from disk while its sandbox could not start is read
    // again on every visit: the sandbox may work by now.
    const isReadOnly = core.state.reducer.bySession.get(sessionId)?.readOnly !== undefined;
    if (connection.stream && transcripts.isResident(sessionId) && !isReadOnly) transcripts.scheduleEviction();
    else await transcripts.hydrate(sessionId, { force: isReadOnly });
  }
}
