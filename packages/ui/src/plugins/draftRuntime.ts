import { getPiSessionStore } from '@/apps/pi-session-store';
import { piClient } from '@/lib/pi/client';
import type { PiComposerControl, PiSessionEvent } from '@/lib/pi/protocol';
import { fetchPiRuntimeHealth } from '@/lib/pi/transport';
import type { PiModelRef, PiThinkingLevel } from '@/lib/pi/types';
import { getRuntimeKey } from '@/lib/runtime-switch';
import { useConfigStore } from '@/stores/useConfigStore';
import { resolveDraftDefaultDirectory } from '@/sync/draft-default-directory';
import type { NewSessionDraftState } from '@/sync/session-ui-types';
import { adoptRuntimeModel, adoptRuntimeThinking, composerSelection, forgetEchoes, pushComposerSelection } from './draftModel';
import {
  dropSentPicks,
  followControls,
  forgetPicks,
  noteDraftCommandStarted,
  picksOf,
  putPick,
  rearmPendingPickTimeouts,
  sendPicks,
  settleIdlePicks,
  unsendPicks,
  valueIn,
} from './draftPicks';
import { getEntry, patchEntry, setEntry } from './draftRuntimeState';
import { controlHasValue, type ControlValue } from './extensionControls';
import { rememberControls } from './rememberedControls';

export { applyDraftControlPicks, settleDraftPicks } from './draftPicks';

/**
 * A draft session: a Pi runtime started for the open new-session draft, before
 * anything is sent, so the folder's extensions can declare their composer
 * controls and run their commands. The daemon keeps it out of listings and
 * marks its events `draft` (see `session-daemon/DOCUMENTATION.md`); this
 * module is the only place they land. Sending adopts it, closing the draft or
 * moving it to another folder discards it, and the daemon's idle lifetime
 * ends an abandoned one. While it starts the composer draws the folder's
 * remembered controls (`rememberedControls.ts`); clicks made before it is
 * ready wait (`draftPicks.ts`) and run once it is, or on the created session.
 */

export const DRAFT_FAILURE_BACKOFF_MS = 30_000;
/** Model and thinking picks in the draft reach its runtime after this pause. */
const MODEL_PUSH_DELAY_MS = 300;
const MAX_STARTING_BUFFER = 64;

interface DraftRuntimeTarget {
  draftId: string;
  directory: string;
}

/** The folder a draft's session is created in, warmed or not: what its remembered controls are keyed by. */
export const draftDirectoryOf = (
  draft: Pick<NewSessionDraftState, 'directoryOverride'> | null | undefined,
  defaultDirectory: string | null | undefined,
): string | null => draft?.directoryOverride || defaultDirectory || null;

/** The folder a draft with no folder of its own starts in (see `resolveDraftDefaultDirectory`). */
export const defaultDraftDirectory = (): string => resolveDraftDefaultDirectory(getPiSessionStore().getState().directory);

/**
 * The draft a runtime is started for, or null when none should be: a closed
 * draft, or one whose session does not exist in its folder yet (a worktree or
 * branch to create first) or forks another session. Those show the
 * remembered controls only, and their clicks are applied after create.
 */
export const draftRuntimeTargetOf = (
  draft: Pick<NewSessionDraftState, 'open' | 'id' | 'directoryOverride' | 'worktreeIntent' | 'branchIntent'> | null | undefined,
  defaultDirectory: string | null | undefined,
): DraftRuntimeTarget | null => {
  if (!draft?.open || !draft.id || draft.worktreeIntent || draft.branchIntent) return null;
  const directory = draftDirectoryOf(draft, defaultDirectory);
  return directory ? { draftId: draft.id, directory } : null;
};

// Generation of the current start: a start that lands after its draft was
// released or replaced discards what it started.
let generation = 0;
// Draft events for a session not known yet (a start still in flight).
let startingBuffer: PiSessionEvent[] = [];
let pushTimer: ReturnType<typeof setTimeout> | undefined;
let lastRestartAt = 0;
let unsubscribe: (() => void) | null = null;

const discard = (sessionId: string, directory: string, runtimeKey: string) => {
  // Another server's draft ends with its idle lifetime there.
  if (runtimeKey !== getRuntimeKey()) return;
  void piClient.discardDraftSession(sessionId, { directory, runtimeKey }).catch(() => {});
};

/** Forget a start in flight and a push still waiting. */
const cancelWork = () => {
  generation += 1;
  startingBuffer = [];
  clearTimeout(pushTimer);
};

/** Mark the draft session gone: it is started again when needed, and its clicks resent. */
const expireEntry = () => {
  const entry = getEntry();
  if (!entry) return;
  patchEntry({ status: 'expired', sessionId: null, dialogs: [] });
  unsendPicks(entry.draftId);
};

/**
 * The daemon disposed the draft session without telling us (a request named
 * it unknown, or a click did not run while the runtime shows another
 * value): start it again and resend the clicks.
 */
const restartGoneDraft = (sessionId: string) => {
  const entry = getEntry();
  if (entry?.sessionId !== sessionId) return;
  expireEntry();
  // Should it still be there after all (a missed event made its value look
  // different), it must not be left running beside the new one.
  discard(sessionId, entry.directory, entry.runtimeKey);
  // A daemon that keeps dropping new draft sessions gets the failure
  // backoff instead of a restart loop.
  if (Date.now() - lastRestartAt < DRAFT_FAILURE_BACKOFF_MS) {
    patchEntry({ status: 'failed', failedAt: Date.now() });
    return;
  }
  lastRestartAt = Date.now();
  void ensureDraftRuntime(entry);
};

const setControls = (controls: PiComposerControl[]) => {
  const entry = getEntry();
  if (!entry) return;
  patchEntry({ controls });
  rememberControls(entry.runtimeKey, entry.directory, controls, { authoritative: true });
  followControls(entry.draftId, entry.controls ?? [], controls);
};

const applyDraftEvent = (event: PiSessionEvent) => {
  const entry = getEntry();
  if (!entry || entry.sessionId !== event.sessionId) return;
  switch (event.name) {
    case 'extension.control': {
      const { control, id } = event.payload;
      const controls = entry.controls ?? [];
      if (!control) setControls(controls.filter((current) => current.id !== id));
      else if (controls.some((current) => current.id === control.id)) {
        setControls(controls.map((current) => (current.id === control.id ? control : current)));
      } else setControls([...controls, control]);
      return;
    }
    case 'extension.dialog':
      if (entry.dialogs.some((dialog) => dialog.requestId === event.payload.requestId)) return;
      patchEntry({ dialogs: [...entry.dialogs, event.payload] });
      return;
    case 'extension.dialog.dismiss':
      dismissDraftDialog(entry.sessionId, event.payload.requestId);
      return;
    case 'session.snapshot': {
      if (event.payload.snapshot.extensionDialogs) {
        const hadDialogs = entry.dialogs.length > 0;
        const nextDialogs = [...event.payload.snapshot.extensionDialogs];
        patchEntry({ dialogs: nextDialogs });
        if (hadDialogs && nextDialogs.length === 0) rearmPendingPickTimeouts(entry.draftId);
      }
      if (event.payload.snapshot.lifecycle === 'busy' && event.payload.snapshot.command) {
        noteDraftCommandStarted(entry.draftId, event.payload.snapshot.command);
      }
      if (event.payload.snapshot.extensionControls) setControls(event.payload.snapshot.extensionControls);
      if (event.payload.snapshot.lifecycle === 'idle') {
        settleIdlePicks(entry.draftId);
      }
      return;
    }
    case 'session.model':
      adoptRuntimeModel(event.payload.model);
      return;
    case 'session.thinking':
      adoptRuntimeThinking(event.payload.thinking);
      return;
    case 'session.lifecycle':
      if (event.payload.state === 'idle') {
        settleIdlePicks(entry.draftId);
        return;
      }
      if (event.payload.state === 'busy' && event.payload.command) {
        noteDraftCommandStarted(entry.draftId, event.payload.command);
        return;
      }
      // Busy without a command is a model turn (a control's command sent a
      // message, or an extension did on its own). The daemon made the session
      // an ordinary one at that moment, listed and running, so the draft lets
      // go of it without discarding it.
      if (event.payload.state !== 'busy') return;
      dropSentPicks(entry.draftId);
      patchEntry({ status: 'failed', sessionId: null, dialogs: [], failedAt: undefined, turnStarted: true });
      return;
    case 'session.deleted':
      // Idled out (the draft sat unused) or disposed by the daemon.
      expireEntry();
      return;
    default:
  }
};

const subscribe = () => {
  if (unsubscribe) return;
  const offEvents = getPiSessionStore().subscribeDraftEvents({
    onEvent: (event) => {
      if (getEntry()?.status === 'starting') startingBuffer = [...startingBuffer, event].slice(-MAX_STARTING_BUFFER);
      else {
        applyDraftEvent(event);
        void sendPicks(restartGoneDraft);
      }
    },
    onReset: () => {
      // The daemon restarted or the server changed: the draft session is
      // gone, and the new one may have draft sessions after all.
      cancelWork();
      patchEntry({ unsupported: false });
      expireEntry();
    },
  });
  const offConfig = useConfigStore.subscribe((state, previous) => {
    const modelChanged = state.currentProviderId !== previous.currentProviderId || state.currentModelId !== previous.currentModelId;
    if (!modelChanged && state.currentVariant === previous.currentVariant) return;
    // A model picked here (not one adopted from the runtime, which is
    // listed and so already cleared the flag) is the user's again.
    if (modelChanged && getEntry()?.modelUnlisted) patchEntry({ modelUnlisted: false });
    if (getEntry()?.status !== 'ready') return;
    clearTimeout(pushTimer);
    pushTimer = setTimeout(() => pushComposerSelection(restartGoneDraft), MODEL_PUSH_DELAY_MS);
  });
  unsubscribe = () => {
    offEvents();
    offConfig();
  };
};

/** Start the draft's session unless it has one (or is waiting out a failure). */
export const ensureDraftRuntime = async ({ draftId, directory }: DraftRuntimeTarget): Promise<void> => {
  const runtimeKey = getRuntimeKey();
  const current = getEntry();
  const sameDraft = current?.draftId === draftId && current.directory === directory;
  if (current?.runtimeKey === runtimeKey) {
    if (current.unsupported) {
      // This server never has draft sessions; remember that for any draft.
      if (!sameDraft) setEntry({ ...current, draftId, directory });
      return;
    }
    if (sameDraft) {
      if (current.status === 'starting' || current.status === 'ready' || current.turnStarted) return;
      if (current.status === 'failed' && Date.now() - (current.failedAt ?? 0) < DRAFT_FAILURE_BACKOFF_MS) return;
    }
  }
  releaseDraftRuntime();
  subscribe();
  const token = ++generation;
  setEntry({
    draftId,
    runtimeKey,
    directory,
    status: 'starting',
    sessionId: null,
    controls: sameDraft ? current.controls : null,
    dialogs: [],
    model: null,
    thinking: null,
  });
  try {
    const health = await fetchPiRuntimeHealth(undefined, runtimeKey);
    if (token !== generation) return;
    // An unreachable daemon reports no capabilities: that is a failure to
    // retry, not proof the server has no draft sessions.
    if (health.state !== 'ready' || !health.capabilities?.includes('sessions.discardDraft')) {
      patchEntry({ status: 'failed', failedAt: Date.now(), unsupported: health.state === 'ready' });
      return;
    }
    const { session, extensionControls = [], extensionDialogs = [], lastSequence } = await piClient.createSession(
      { cwd: directory, draft: true, ...composerSelection() },
      { directory, runtimeKey },
    );
    if (token !== generation) {
      discard(session.id, directory, runtimeKey);
      return;
    }
    patchEntry({
      status: 'ready',
      sessionId: session.id,
      controls: [],
      dialogs: [...extensionDialogs],
      model: session.model ?? null,
      thinking: session.thinking ?? null,
    });
    const buffered = startingBuffer.filter((event) => event.sessionId === session.id && event.sequence > lastSequence);
    startingBuffer = [];
    setControls(extensionControls);
    buffered.forEach(applyDraftEvent);
    // The composer may have changed while it started.
    pushComposerSelection(restartGoneDraft);
    void sendPicks(restartGoneDraft);
  } catch {
    if (token === generation) patchEntry({ status: 'failed', failedAt: Date.now() });
  }
};

/**
 * Click a control in the draft. With a ready runtime it runs there at once;
 * otherwise it waits (and is shown) until the runtime is ready or the
 * session is created. An action needs a ready runtime.
 */
export const pickDraftControl = (draftId: string, control: PiComposerControl, value: ControlValue): void => {
  const current = getEntry();
  const entry = current?.draftId === draftId ? current : null;
  const live = entry?.status === 'ready';
  const once = !controlHasValue(control);
  if ((once && !live) || picksOf(draftId)[control.id]?.sentAt) return;
  // Back to the value the live draft session reported: nothing to ask for.
  // A remembered value (before it reported) is no proof: the click is kept.
  const settled = !once && live && valueIn(entry.controls, control.id) === value;
  putPick(draftId, control.id, { value, ...(once ? { once } : {}), ...(settled ? { settled } : {}) });
  if (entry?.status === 'expired' || entry?.status === 'failed') void ensureDraftRuntime(entry);
  else void sendPicks(restartGoneDraft);
};

/** Remove an answered or dismissed extension dialog from the active draft session. */
export const dismissDraftDialog = (sessionId: string, requestId: string): void => {
  const entry = getEntry();
  if (!entry || entry.sessionId !== sessionId) return;
  const dialogs = entry.dialogs.filter((dialog) => dialog.requestId !== requestId);
  if (dialogs.length === entry.dialogs.length) return;
  patchEntry({ dialogs });
  if (dialogs.length === 0) rearmPendingPickTimeouts(entry.draftId);
};

/** Stop the draft's session: its draft closed, changed, or moved to another folder. */
export function releaseDraftRuntime(): void {
  const entry = getEntry();
  if (!entry) return;
  cancelWork();
  // An unsupported server stays known as such.
  if (!entry.unsupported) setEntry(null);
  if (entry.sessionId) discard(entry.sessionId, entry.directory, entry.runtimeKey);
}

interface ConsumedDraftRuntime {
  sessionId: string;
  /**
   * Set when an extension chose a model the composer does not list: the
   * draft session's own model and thinking, for the adopting create to send
   * instead of the composer's (the daemon then changes neither). The store
   * fills in a default model when none is sent, so leaving them out would not
   * keep the draft's.
   */
  runtimeSelection: { model: PiModelRef; thinking: PiThinkingLevel | null } | null;
}

/**
 * Hand the draft's ready session to the send that creates the session, which
 * adopts it. Null when there is none for this draft and folder; a start still
 * in flight is dropped, and the send creates a session as usual.
 */
export const consumeDraftRuntime = (draftId: string, directory: string | null | undefined): ConsumedDraftRuntime | null => {
  const entry = getEntry();
  if (entry?.draftId !== draftId) return null;
  if (entry.status !== 'ready' || !entry.sessionId || entry.directory !== directory || entry.runtimeKey !== getRuntimeKey()) {
    releaseDraftRuntime();
    return null;
  }
  // A draft still blocked on an unanswered extension dialog would reject the
  // adopting send's first prompt with SESSION_BUSY. Discard it (which cancels
  // the dialog on the daemon), drop its unanswered in-flight click so it does
  // not re-open on the new session, and keep earlier settled picks.
  if (entry.dialogs.length > 0) {
    dropSentPicks(draftId);
    releaseDraftRuntime();
    return null;
  }
  cancelWork();
  setEntry(null);
  return {
    sessionId: entry.sessionId,
    runtimeSelection: entry.modelUnlisted && entry.model ? { model: entry.model, thinking: entry.thinking } : null,
  };
};

/** Test hook: forget everything without touching the server. */
export const resetDraftRuntimeForTests = (): void => {
  cancelWork();
  unsubscribe?.();
  unsubscribe = null;
  lastRestartAt = 0;
  forgetEchoes();
  forgetPicks();
  setEntry(null);
};
