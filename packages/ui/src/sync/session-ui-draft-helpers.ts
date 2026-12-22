import type { Session } from '@/lib/chat/types';
import { normalizePath } from '@/lib/pathNormalization';
import { getDeferredSafeStorage } from '@/stores/utils/safeStorage';
import { getAllSyncSessions, getSyncSessionDirectory } from './sync-refs';
import {
  resolveSessionDirectoryFromSources,
  type SessionDirectorySources,
} from './session-directory-resolution';
import { readLastActiveSession } from './last-session-cache';
import { getRuntimeKey } from '@/lib/runtime-switch';
import { useConfigStore } from '@/stores/useConfigStore';
import { deriveSessionTitle } from '@/lib/chat/deriveSessionTitle';
import { isPiThinkingLevel } from '@/lib/pi/thinking';
import { useSessionFoldersStore } from '@/stores/useSessionFoldersStore';
import { createSession } from './session-actions';
import { useSelectionStore } from './selection-store';
import {
  type DraftBranchCheckoutReceipt,
  type DraftBranchIntent,
  type NewSessionDraftState,
  type SendMessageOptions,
  type SendModel,
  type SessionUIState,
} from './session-ui-types';

export const DEFAULT_DRAFT: NewSessionDraftState = {
  id: null,
  open: false,
  directoryOverride: null,
  branchIntent: null,
  worktreeIntent: null,
};

export const isNewSessionDraftSendPending = (
  draft: NewSessionDraftState,
  currentSessionId: string | null,
  sendingDraftId: string | null,
): boolean => Boolean(
  draft.open
  && draft.id
  && draft.id === sendingDraftId
  && currentSessionId === null,
);

export const resolveDirectoryKey = (session: Session): string | null => {
  const sessionRecord = session as Session & {
    directory?: string | null;
  };
  return normalizePath(sessionRecord.directory ?? null);
};

const safeStorage = getDeferredSafeStorage();
const DRAFT_TARGET_STORAGE_KEY = 'oc.chatInput.lastDraftTarget';

export type PersistedDraftTarget = {
  projectId: string | null;
  directory: string | null;
};

// The target names a folder on one server, so it is stored with the runtime it
// was chosen on and read back only there. An entry from another runtime (or one
// written before entries carried a runtime) is ignored: after a switch its path
// would become the new server's working directory, e.g. a Windows home sent to
// a Linux server.
export const readPersistedDraftTarget = (): PersistedDraftTarget | null => {
  try {
    const raw = safeStorage.getItem(DRAFT_TARGET_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as {
      projectId?: unknown;
      directory?: unknown;
      runtimeKey?: unknown;
    };
    if (parsed?.runtimeKey !== getRuntimeKey()) return null;
    return {
      projectId:
        typeof parsed?.projectId === 'string' ? parsed.projectId : null,
      directory: normalizePath(
        typeof parsed?.directory === 'string' ? parsed.directory : null
      ),
    };
  } catch {
    return null;
  }
};

export const persistDraftTarget = (target: PersistedDraftTarget): void => {
  try {
    safeStorage.setItem(
      DRAFT_TARGET_STORAGE_KEY,
      JSON.stringify({ ...target, runtimeKey: getRuntimeKey() })
    );
  } catch {
    /* ignored */
  }
};

export const getAuthoritativeSessionDirectory = (
  sessionId: string
): string | null => {
  const target = getAllSyncSessions().find((s) => s.id === sessionId);
  const recordDirectory = target ? resolveDirectoryKey(target) : null;
  if (recordDirectory) return normalizePath(recordDirectory);
  const owningDirectory = getSyncSessionDirectory(sessionId);
  return owningDirectory ? normalizePath(owningDirectory) : null;
};

export type RuntimeSessionMemory = {
  sessionId: string | null;
  directory: string | null;
  draft: NewSessionDraftState;
};

export const runtimeSessionMemory = new Map<string, RuntimeSessionMemory>();
export const activeSessionByRuntime = new Map<string, string | null>();

export const runtimeMemoryKey = (value?: string | null): string => {
  const key = (value ?? getRuntimeKey()).trim();
  return key || 'default';
};

export const cloneDraft = (
  draft: NewSessionDraftState
): NewSessionDraftState => ({ ...draft });

export const writeRuntimeSessionMemory = (
  key: string,
  patch: Partial<RuntimeSessionMemory>
): void => {
  const current = runtimeSessionMemory.get(key);
  runtimeSessionMemory.set(key, {
    sessionId: current?.sessionId ?? null,
    directory: current?.directory ?? null,
    draft: current?.draft ? cloneDraft(current.draft) : { ...DEFAULT_DRAFT },
    ...patch,
  });
};

export const getRememberedSessionDirectory = (
  sessionId: string
): {
  runtime: string | null;
  persisted: string | null;
} => {
  const key = runtimeMemoryKey();
  const runtimeMemory = runtimeSessionMemory.get(key);
  const persisted = readLastActiveSession(key);
  return {
    runtime:
      runtimeMemory?.sessionId === sessionId
        ? normalizePath(runtimeMemory.directory)
        : null,
    persisted:
      persisted?.sessionId === sessionId
        ? normalizePath(persisted.directory)
        : null,
  };
};

let guessedSelectionSessionId: string | null = null;

export const getGuessedSelectionSessionId = (): string | null => guessedSelectionSessionId;

export const setGuessedSelectionSessionId = (id: string | null) => {
  guessedSelectionSessionId = id;
};

export const clearGuessedSelectionSessionId = () => {
  guessedSelectionSessionId = null;
};

export const collectSessionDirectorySources = (
  sessionId: string,
  selected: string | null
): SessionDirectorySources => ({
  session: getAllSyncSessions().find((s) => s.id === sessionId) ?? null,
  currentDirectory:
    sessionId === guessedSelectionSessionId ? null : normalizePath(selected),
});

export const resolveSessionDirectory = (
  sessionId: string | null | undefined,
  selected: string | null = null
): string | null => {
  if (!sessionId) return null;
  const resolution = resolveSessionDirectoryFromSources(
    collectSessionDirectorySources(sessionId, selected)
  );
  return resolution?.directory ?? null;
};

export const activateConfigForDirectory = async (
  directory: string | null | undefined
): Promise<void> => {
  await useConfigStore.getState().activateDirectory(normalizePath(directory));
};

export const draftBranchCheckoutReceiptMatches = (
  intent: DraftBranchIntent | null | undefined,
  receipt: DraftBranchCheckoutReceipt | null | undefined
): boolean => {
  if (!intent || !receipt) return false;
  return (
    intent.runtimeKey === receipt.runtimeKey &&
    normalizePath(intent.directory) === normalizePath(receipt.directory) &&
    intent.branch === receipt.branch
  );
};

export type MaterializedDraftSession = {
  sessionId: string;
  directory: string | null;
  /** The model the first prompt goes to: an extension's choice in the draft session wins over the composer's. */
  model: SendModel;
};

export type DraftSelection = SendModel & Pick<
  SendMessageOptions,
  'branchCheckoutReceipt' | 'worktreeCreationReceipt' | 'draftSnapshot'
> & {
  /** The first message, when its words may name the session. */
  initialPrompt?: string;
};

const assertDraftTargetReady = (draft: NewSessionDraftState, selection: DraftSelection): void => {
  const { branchIntent, worktreeIntent } = draft;
  if (branchIntent) {
    if (
      branchIntent.runtimeKey !== getRuntimeKey() ||
      normalizePath(branchIntent.directory) !== normalizePath(draft.directoryOverride)
    ) {
      throw new Error('The selected branch no longer matches this draft target.');
    }
    if (!draftBranchCheckoutReceiptMatches(branchIntent, selection.branchCheckoutReceipt)) {
      throw new Error('Confirm the selected branch before creating this session.');
    }
  }
  const receipt = selection.worktreeCreationReceipt;
  if (worktreeIntent && (
    !receipt ||
    receipt.runtimeKey !== worktreeIntent.runtimeKey ||
    normalizePath(receipt.projectRoot) !== normalizePath(worktreeIntent.projectRoot) ||
    normalizePath(receipt.sourceDirectory) !== normalizePath(worktreeIntent.sourceDirectory) ||
    receipt.startRef !== worktreeIntent.startRef ||
    !normalizePath(receipt.path)
  )) {
    throw new Error('Create the selected worktree before creating this session.');
  }
};

/** Turns the open draft into a session, ready for its first message. Null when no draft is open. */
export async function materializeOpenDraftSession(
  selection: DraftSelection,
  sessionUIStoreApi: { getState: () => Pick<SessionUIState, 'newSessionDraft' | 'currentSessionId' | 'setCurrentSession'> }
): Promise<MaterializedDraftSession | null> {
  const draft = selection.draftSnapshot ?? sessionUIStoreApi.getState().newSessionDraft;
  if (!draft?.open) return null;
  assertDraftTargetReady(draft, selection);
  const directory = selection.worktreeCreationReceipt?.path ?? draft.directoryOverride ?? null;

  // A slash-prefixed initial input never supplies the client-side title.
  // Extension commands must leave the session unnamed until the first real
  // conversation prompt; prompt templates, skills, and other slash inputs
  // are titled authoritatively by the daemon after dispatch, which resolves
  // the live registered-command catalog. Deriving here would race that
  // catalog and could name an extension-configured session "/balance".
  const title =
    draft.title ||
    (selection.initialPrompt && !selection.initialPrompt.trimStart().startsWith('/')
      ? deriveSessionTitle(selection.initialPrompt)
      : undefined);

  // The draft session started while this draft was open becomes this
  // session, keeping what its extensions' composer controls did. Without one
  // (still starting, failed, another folder) the session is created as usual.
  // Clicks still running there settle first (bounded), so their events do
  // not land after the create's reply. When an extension set a model the
  // composer cannot show, the create sends the draft session's own model and
  // thinking instead of the composer's.
  let draftSessionId: string | null = null;
  let model: SendModel = {
    providerID: selection.providerID,
    modelID: selection.modelID,
    variant: selection.variant,
  };
  if (draft.id) {
    try {
      const { consumeDraftRuntime, defaultDraftDirectory, settleDraftPicks } = await import('@/plugins/draftRuntime');
      await settleDraftPicks(draft.id);
      const consumed = consumeDraftRuntime(draft.id, directory ?? defaultDraftDirectory());
      draftSessionId = consumed?.sessionId ?? null;
      const chosen = consumed?.runtimeSelection;
      if (chosen) {
        model = { providerID: chosen.model.providerId, modelID: chosen.model.modelId, variant: chosen.thinking ?? undefined };
      }
    } catch (error) {
      console.warn('Failed to hand the draft session to the new session:', error);
    }
  }

  const created = await createSession({
    title,
    directory,
    ...(draftSessionId ? { draftSessionId } : {}),
    ...(model.providerID && model.modelID ? { model: { providerId: model.providerID, modelId: model.modelID } } : {}),
    ...(isPiThinkingLevel(model.variant) ? { thinking: model.variant } : {}),
    select: false,
  });
  if (!created?.id) throw new Error('Failed to create session');

  const createdDirectory = normalizePath(created.directory ?? directory);
  if (draft.targetFolderId && createdDirectory) {
    useSessionFoldersStore.getState().addSessionToFolder(directory ?? createdDirectory, draft.targetFolderId, created.id);
  }
  useSelectionStore.getState().saveSessionModelSelection(created.id, selection.providerID, selection.modelID);

  const current = sessionUIStoreApi.getState();
  if (current.newSessionDraft === draft && current.currentSessionId === null) {
    persistDraftTarget({ projectId: draft.selectedProjectId ?? null, directory: createdDirectory });
    void activateConfigForDirectory(createdDirectory).catch((error) => {
      console.warn('Failed to activate directory after creating session:', error);
    });
    current.setCurrentSession(created.id, createdDirectory);
  }

  // Composer plugin switches flipped in the draft belong to this session.
  // Awaited, so the first prompt runs with them; a failed write is reported
  // and the session follows Settings for that switch.
  if (draft.id) {
    try {
      const { applyDraftSwitches } = await import('@/plugins/sessionStore');
      await applyDraftSwitches(draft.id, created.id);
    } catch (error) {
      console.warn('Failed to apply draft plugin switches to new session:', error);
    }
    // Composer control clicks that never reached the adopted draft session
    // run on this one before its first prompt; when the draft session was
    // not adopted (gone, or none), every value chosen in the draft does.
    try {
      const { applyDraftControlPicks } = await import('@/plugins/draftRuntime');
      await applyDraftControlPicks(draft.id, created.id, draftSessionId, createdDirectory || undefined);
    } catch (error) {
      console.warn('Failed to apply draft composer controls to new session:', error);
    }
  }

  return { sessionId: created.id, directory: createdDirectory, model };
}
