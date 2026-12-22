import { createReducerSession, type PiReducerSessionState } from '@/lib/pi/event-reducer';
import { PiRequestError, piClient, type PiClientScope } from '@/lib/pi/client';
import { isSessionSwitchingError } from '@/lib/pi/sandboxText';
import { getTabClientId } from '@/lib/pi/tab-client-id';
import type { PiSessionId } from '@/lib/pi/types';
import { recordMobileDiagnosticError } from '@/lib/mobile-error-log';
import { getRuntimeKey } from '@/lib/runtime-switch';
import { createBrowserUuid } from '@/lib/uuid';
import { applyLifecycleChange, touchRecordUpdatedAt } from '@/sync/pi-session-catalog';
import { clearRevertNavigation } from '@/sync/revert-navigation-store';
import { observeSessionActivityEvent } from '@/sync/session-ordering';
import { withSession } from './core';
import { isSessionInUseError } from './helpers';
import { oneAtATime } from './listeners';
import type { SessionStoreModules } from './modules';
import { isRunning } from './session-activity';
import type { SentPrompt } from './session-tracks';
import { TOPIC_CHROME } from './types';

export type PromptDelivery = 'prompt' | 'steer' | 'followUp';

export interface PromptOptions {
  knownEmptyTranscript?: boolean;
  operationId?: string;
  streamEpoch?: string;
  directory?: string;
  runtimeKey?: string;
}

const REQUESTS = { prompt: 'sendPrompt', steer: 'sendSteer', followUp: 'sendFollowUp' } as const;

const wait = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

/** A 4xx (other than a timeout) means the server refused the request. */
const isDefiniteRefusal = ({ status }: Partial<PiRequestError>): boolean => (
  typeof status === 'number' && status >= 400 && status < 500 && status !== 408
);

/** Sends messages and shell commands, and settles a prompt whose events were missed. */
export class Prompts {
  /** Sends that restored their archived session and have no answer yet; only the newest rolls back. */
  private readonly restoringSends = new Map<PiSessionId, object>();

  constructor(
    private readonly store: Pick<
      SessionStoreModules,
      'core' | 'tracks' | 'epochs' | 'activity' | 'transcripts' | 'changes' | 'lists'
    >,
  ) {}

  clear(): void {
    this.restoringSends.clear();
  }

  async prompt(
    sessionId: PiSessionId,
    text: string,
    delivery: PromptDelivery,
    attachments: Array<{ id: string }> | undefined,
    options: PromptOptions,
  ) {
    const { core, tracks, activity } = this.store;
    const isRuntimeCurrent = core.runtimeGuard();
    const runtimeKey = options.runtimeKey ?? getRuntimeKey();
    const assertSameRuntime = () => {
      if (!isRuntimeCurrent() || runtimeKey !== getRuntimeKey()) throw new Error('Runtime changed before sending message.');
    };
    assertSameRuntime();
    const scope: PiClientScope = {
      directory: options.directory ?? core.directoryOf(sessionId),
      runtimeKey,
      ...(options.streamEpoch ? { streamEpoch: options.streamEpoch } : {}),
    };
    await this.readBeforeSending(sessionId, options.knownEmptyTranscript === true, assertSameRuntime);
    // Made before the session shows as busy: no random source, no stuck prompt.
    const operationId = options.operationId ?? createBrowserUuid();
    const input = {
      sessionId,
      text,
      operationId,
      messageId: `msg_${operationId}`,
      // custom() surfaces this input opens are drawn at this tab's size.
      clientId: getTabClientId(),
      ...(attachments?.length ? { attachments } : {}),
    };
    const existing = core.state.reducer.bySession.get(sessionId);
    const session: PiReducerSessionState = {
      ...(existing ?? {
        ...createReducerSession(sessionId, core.state.directory ?? core.directoryOf(sessionId) ?? ''),
        lastSequence: core.state.reducer.lastSequence.get(sessionId) ?? -1,
      }),
      lifecycle: 'busy',
      // The user's message appears only when the server echoes it. Until then
      // the busy state belongs to a turn that is not in the transcript. A steer
      // or follow-up extends the turn that is.
      awaitingPromptEcho: delivery === 'prompt'
        ? { baselineUserMessageId: [...existing?.messages.values() ?? []].filter(({ role }) => role === 'user').pop()?.id ?? null }
        : undefined,
    };
    const prompt: SentPrompt = { pending: true, accepted: false };
    tracks.of(sessionId).prompt = prompt;
    activity.mark(sessionId, 'active');
    observeSessionActivityEvent(sessionId, 'active');
    core.commit({
      reducer: withSession(core.state.reducer, session),
      catalog: touchRecordUpdatedAt(applyLifecycleChange(core.state.catalog, sessionId, 'busy'), sessionId, Date.now(), {
        directory: session.directory || core.state.directory || '',
        lifecycle: 'busy',
      }),
    }, [`session:${sessionId}`, TOPIC_CHROME]);
    try {
      const result = await this.restoringArchived(sessionId, () => piClient[REQUESTS[delivery]](input, scope));
      prompt.accepted = true;
      // The message went to the new branch, so there is nothing to go forward to.
      clearRevertNavigation(sessionId);
      if (delivery === 'prompt' && text.trimStart().startsWith('/')) void this.confirmCommand(sessionId, prompt);
      return result;
    } catch (error) {
      recordMobileDiagnosticError('prompt-send', error);
      if (isRuntimeCurrent()) this.failPrompt(sessionId, prompt, error);
      throw error;
    }
  }

  /**
   * Have the transcript before the session goes busy. A session just created is
   * known to be empty. A read-only one (its sandbox could not start) is read
   * again: when the sandbox works now, the answer binds the session to its
   * daemon, and the send names that daemon's epoch.
   */
  private async readBeforeSending(sessionId: PiSessionId, isKnownEmpty: boolean, assertSameRuntime: () => void): Promise<void> {
    const { core, transcripts } = this.store;
    const resident = () => core.state.reducer.bySession.get(sessionId);
    if (resident()?.readOnly) {
      await transcripts.hydrate(sessionId, { force: true });
      assertSameRuntime();
    }
    if (resident()?.messages.size || (isKnownEmpty && transcripts.isResident(sessionId))) return;
    await transcripts.hydrate(sessionId);
    assertSameRuntime();
  }

  private failPrompt(sessionId: PiSessionId, prompt: SentPrompt, error: unknown): void {
    const { core, tracks, activity, transcripts } = this.store;
    // Another instance owns the session: the composer locks until a read
    // succeeds. One that is only finishing its turn before it changes daemons
    // is not locked, since the same send works once it has moved.
    if (isSessionInUseError(error) && !isSessionSwitchingError(error)) transcripts.failLoad(sessionId, error);
    if (tracks.of(sessionId).prompt !== prompt) return;
    prompt.pending = false;
    const session = core.state.reducer.bySession.get(sessionId);
    if (session?.lifecycle !== 'busy' || session.streamingMessages.size > 0) return;
    activity.mark(sessionId, 'settled');
    core.commit(
      { reducer: withSession(core.state.reducer, { ...session, lifecycle: 'error', awaitingPromptEcho: undefined }) },
      [`session:${sessionId}`, TOPIC_CHROME],
    );
  }

  /**
   * Called when a list or a reconnect shows a session idle. An accepted prompt
   * whose events were missed would stay busy for good, but the report can also
   * be older than the prompt, so read the session to settle it or keep it.
   */
  confirmAccepted(sessionId: PiSessionId): void {
    const { tracks } = this.store;
    const { prompt } = tracks.of(sessionId);
    if (!prompt?.pending || !prompt.accepted) return;
    prompt.confirm ??= oneAtATime(
      () => this.settleFromDetail(sessionId, prompt),
      () => prompt.pending && tracks.of(sessionId).prompt === prompt,
    );
    prompt.confirm();
  }

  /** Whether the daemon reports the session settled. A failed read says nothing and changes nothing. */
  private async settleFromDetail(sessionId: PiSessionId, prompt: SentPrompt): Promise<boolean> {
    const { core, epochs, transcripts } = this.store;
    const isCurrent = this.isNewest(sessionId, prompt);
    const { reducer } = core.state;
    const directory = reducer.bySession.get(sessionId)?.directory || core.directoryOf(sessionId) || core.state.directory;
    if (!directory) return false;
    try {
      const { detail, asked } = await transcripts.read(sessionId, directory);
      if (!isCurrent() || detail.session.id !== sessionId || !epochs.isResponseCurrent(detail, asked)) return false;
      const current = core.state.reducer.bySession.get(sessionId);
      const position = core.state.reducer.lastSequence.get(sessionId) ?? current?.lastSequence ?? -1;
      if (position > detail.lastSequence) return false;
      const isSettled = !isRunning(detail.lifecycle) && detail.isStreaming !== true;
      if (isSettled) {
        prompt.pending = false;
        if (current && isRunning(current.lifecycle)) {
          const settled = { ...current, lifecycle: 'idle' as const, awaitingPromptEcho: undefined };
          core.patch({ reducer: withSession(core.state.reducer, settled) });
        }
      }
      transcripts.commitDetail(detail);
      return isSettled;
    } catch {
      return false;
    }
  }

  /** Whether `prompt` is still the session's newest one, on the same runtime. */
  private isNewest(sessionId: PiSessionId, prompt: SentPrompt): () => boolean {
    const { core, tracks } = this.store;
    const { runtimeGeneration } = core;
    return () => runtimeGeneration === core.runtimeGeneration && tracks.of(sessionId).prompt === prompt;
  }

  /**
   * An extension command can end without an assistant turn, and all its events
   * can fall into the gap while the stream attaches. If nothing settled the
   * prompt after a moment, look, and look once more a little later, because the
   * extension can still change the model or its interface after it looks idle.
   */
  private async confirmCommand(sessionId: PiSessionId, prompt: SentPrompt): Promise<void> {
    const isCurrent = this.isNewest(sessionId, prompt);
    await wait(750);
    if (!isCurrent() || !prompt.pending || !(await this.settleFromDetail(sessionId, prompt))) return;
    await wait(2_000);
    if (isCurrent()) await this.settleFromDetail(sessionId, prompt);
  }

  async runBash(sessionId: PiSessionId, command: string, options?: { excludeFromContext?: boolean }) {
    const scope = this.store.core.scope();
    return this.restoringArchived(sessionId, () => piClient.runBash({
      sessionId,
      command,
      ...(options?.excludeFromContext ? { excludeFromContext: true } : {}),
      // custom() surfaces this command opens are drawn at this tab's size.
      clientId: getTabClientId(),
    }, scope));
  }

  /**
   * Send to a session, taking an archived one out of the archive as the server
   * does when it accepts the send. A refusal puts it back; when the outcome is
   * unknown its folder is listed again, so the server decides.
   */
  private async restoringArchived<T>(sessionId: PiSessionId, send: () => Promise<T>): Promise<T> {
    const { core, changes, lists } = this.store;
    const row = core.state.catalog.byId.get(sessionId);
    if (!row?.archived) return send();
    const isRuntimeCurrent = core.runtimeGuard();
    const token = {};
    this.restoringSends.set(sessionId, token);
    const finish = (): boolean => {
      if (!isRuntimeCurrent() || this.restoringSends.get(sessionId) !== token) return false;
      return this.restoringSends.delete(sessionId);
    };
    changes.markArchived(sessionId, false);
    try {
      const result = await send();
      finish();
      return result;
    } catch (error) {
      if (finish()) {
        if (!(error instanceof PiRequestError) || !isDefiniteRefusal(error)) void lists.refresh(row.directory);
        else if (core.state.catalog.byId.get(sessionId)?.archived === false) changes.restoreArchived(row);
      }
      throw error;
    }
  }
}
