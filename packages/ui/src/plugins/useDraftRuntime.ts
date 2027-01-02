import React from 'react';

import type { PiComposerControl, PiExtensionDialogPayload } from '@/lib/pi/protocol';
import { onWindowReturn } from '@/lib/onWindowReturn';
import { getRuntimeKey } from '@/lib/runtime-switch';
import { resolveDraftDefaultDirectory } from '@/sync/draft-default-directory';
import { usePiSessionSnapshot } from '@/sync/pi-session-context';
import { useSessionUIStore } from '@/sync/session-ui-store';
import {
  DRAFT_FAILURE_BACKOFF_MS,
  defaultDraftDirectory,
  draftDirectoryOf,
  draftRuntimeTargetOf,
  ensureDraftRuntime,
  releaseDraftRuntime,
} from './draftRuntime';
import { useDraftRuntimeStore, type DraftPicks, type DraftRuntimeStatus } from './draftRuntimeState';
import { readRememberedControls } from './rememberedControls';

/**
 * React side of the draft session (`draftRuntime.ts`): start it while a
 * new-session draft is open, stop it when the draft closes or moves, and
 * the controls the draft's composer draws.
 */

let releaseWatcherInstalled = false;
/** Stop the draft's session as soon as its draft closes, changes, or moves to another folder. */
const installReleaseWatcher = () => {
  if (releaseWatcherInstalled) return;
  releaseWatcherInstalled = true;
  useSessionUIStore.subscribe((state) => {
    const { entry } = useDraftRuntimeStore.getState();
    if (!entry || entry.unsupported) return;
    // The draft's clicks stay: a send closes the draft before it runs them on the new session.
    const target = draftRuntimeTargetOf(state.newSessionDraft, defaultDraftDirectory());
    if (!target || target.draftId !== entry.draftId || target.directory !== entry.directory) releaseDraftRuntime();
  });
};

/**
 * Start a draft session for the open new-session draft. Mounted by the
 * composer; it does nothing while a session is open or the draft's first
 * send is on its way (that send adopts the draft session).
 */
export function useDraftRuntime(): void {
  installReleaseWatcher();
  const draft = useSessionUIStore((state) => state.newSessionDraft);
  const currentSessionId = useSessionUIStore((state) => state.currentSessionId);
  const sendingDraftId = useSessionUIStore((state) => state.sendingNewSessionDraftId);
  const defaultDirectory = usePiSessionSnapshot((state) => resolveDraftDefaultDirectory(state.directory), undefined, 'chrome');
  const status = useDraftRuntimeStore((state) => state.entry?.status ?? null);
  const target = currentSessionId ? null : draftRuntimeTargetOf(draft, defaultDirectory);
  const sending = Boolean(target && sendingDraftId === target.draftId);
  const draftId = target?.draftId ?? null;
  const directory = target?.directory ?? null;

  React.useEffect(() => {
    if (!draftId || !directory || sending) return;
    void ensureDraftRuntime({ draftId, directory });
  }, [directory, draftId, sending]);

  // One that idled out, or failed, comes back when the window does.
  React.useEffect(() => {
    if (!draftId || !directory || sending || (status !== 'expired' && status !== 'failed')) return;
    const revive = () => void ensureDraftRuntime({ draftId, directory });
    const stopWatching = onWindowReturn(revive);
    // A failed start is also retried once its backoff is over, focus or not.
    // (An expired one waits for the window or a click: restarting it at
    // once would keep an unused draft session alive forever. One the
    // daemon dropped under a click restarts from `draftRuntime.ts`.)
    const failedAt = status === 'failed' ? useDraftRuntimeStore.getState().entry?.failedAt : undefined;
    const retry = failedAt !== undefined
      ? setTimeout(() => {
        if (document.visibilityState !== 'hidden') revive();
      }, Math.max(0, failedAt + DRAFT_FAILURE_BACKOFF_MS - Date.now()) + 50)
      : null;
    return () => {
      if (retry) clearTimeout(retry);
      stopWatching();
    };
  }, [directory, draftId, sending, status]);
}

const NO_CONTROLS: PiComposerControl[] = [];
const NO_DIALOGS: PiExtensionDialogPayload[] = [];
const NO_PICKS: DraftPicks = {};

/** Pending blocking extension dialogs opened on the active new-session draft. */
export function useDraftExtensionDialogs(enabled = true): {
  sessionId: string | null;
  dialogs: readonly PiExtensionDialogPayload[];
} {
  const draft = useSessionUIStore((state) => (enabled ? state.newSessionDraft : null));
  const defaultDirectory = usePiSessionSnapshot(
    (state) => (enabled ? resolveDraftDefaultDirectory(state.directory) : null),
    undefined,
    'chrome',
  );
  const entry = useDraftRuntimeStore((state) => (enabled ? state.entry : null));
  if (!enabled || !draft?.open || !draft.id) return { sessionId: null, dialogs: NO_DIALOGS };
  const directory = draftDirectoryOf(draft, defaultDirectory);
  const own = entry
    && entry.status === 'ready'
    && entry.sessionId
    && entry.draftId === draft.id
    && entry.directory === directory
    && entry.runtimeKey === getRuntimeKey()
    ? entry
    : null;
  return {
    sessionId: own?.sessionId ?? null,
    dialogs: own?.dialogs.length ? own.dialogs : NO_DIALOGS,
  };
}

/**
 * What the draft's composer draws: its runtime's controls once reported
 * (kept while it restarts), else what this folder's extensions last
 * declared, with the draft's waiting clicks.
 */
export function useDraftComposerControls(draftId: string | null): {
  controls: PiComposerControl[];
  /** Null until its draft session starts. */
  status: DraftRuntimeStatus | null;
  /** The clicks still on their way. */
  picks: DraftPicks;
} {
  const draft = useSessionUIStore((state) => state.newSessionDraft);
  const defaultDirectory = usePiSessionSnapshot((state) => resolveDraftDefaultDirectory(state.directory), undefined, 'chrome');
  const entry = useDraftRuntimeStore((state) => state.entry);
  const picksState = useDraftRuntimeStore((state) => state.picks);
  const directory = draftId && draft?.open && draft.id === draftId ? draftDirectoryOf(draft, defaultDirectory) : null;
  const runtimeKey = getRuntimeKey();
  const own = entry && entry.draftId === draftId && entry.directory === directory && entry.runtimeKey === runtimeKey
    ? entry
    : null;
  const ownControls = own?.controls ?? null;
  const remembered = React.useMemo(
    () => (ownControls || !directory ? NO_CONTROLS : readRememberedControls(runtimeKey, directory)),
    [directory, ownControls, runtimeKey],
  );
  const values = draftId && picksState?.draftId === draftId ? picksState.values : NO_PICKS;
  const picks = React.useMemo(() => Object.fromEntries(Object.entries(values).filter(([, pick]) => !pick.settled)), [values]);
  return {
    controls: ownControls ?? remembered,
    status: own?.status ?? null,
    picks,
  };
}
