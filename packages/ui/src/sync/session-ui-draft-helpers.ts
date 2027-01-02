import { normalizePath } from '@/lib/pathNormalization';
import { getRuntimeKey } from '@/lib/runtime-switch';
import { useConfigStore } from '@/stores/useConfigStore';
import { getWorktreeCreationKey } from '@/stores/useWorktreeCreationStore';
import { deriveSessionTitle } from '@/lib/chat/deriveSessionTitle';
import { isPiThinkingLevel } from '@/lib/pi/thinking';
import { persistDraftTarget } from './draft-target';
import { createSession } from './session-actions';
import { useSelectionStore } from './selection-store';
import type {
  DraftBranchIntent,
  NewSessionDraftState,
  SendMessageOptions,
  SendModel,
  SessionUIState,
} from './session-ui-types';

export const DEFAULT_DRAFT: NewSessionDraftState = {
  id: null,
  open: false,
  directoryOverride: null,
  branchIntent: null,
  worktreeIntent: null,
};

let materializingDraftSession = false;
export const isMaterializingDraftSession = (): boolean => materializingDraftSession;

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

export const draftBranchCheckoutReceiptMatches = (
  intent: DraftBranchIntent | null | undefined,
  receipt: DraftBranchIntent | null | undefined
): boolean => Boolean(
  intent
  && receipt
  && intent.runtimeKey === receipt.runtimeKey
  && normalizePath(intent.directory) === normalizePath(receipt.directory)
  && intent.branch === receipt.branch,
);

type MaterializedDraftSession = {
  sessionId: string;
  directory: string | null;
  /** The model the first prompt goes to: an extension's choice in the draft session wins over the composer's. */
  model: SendModel;
};

type DraftSelection = SendModel & Pick<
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
  if (worktreeIntent && (!receipt?.path || getWorktreeCreationKey(receipt) !== getWorktreeCreationKey(worktreeIntent))) {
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

  // Slash input never names the session here. The daemon knows which commands
  // are registered: it titles templates and skills itself, and leaves a
  // session unnamed after an extension command, instead of "/balance".
  const title =
    draft.title ||
    (selection.initialPrompt && !selection.initialPrompt.trimStart().startsWith('/')
      ? deriveSessionTitle(selection.initialPrompt)
      : undefined);

  // The draft session started while this draft was open becomes this session,
  // keeping what its extensions' composer controls did, and their model when
  // they chose one. Without one (still starting, failed, another folder) the
  // session is created as usual. Clicks still running there settle first
  // (bounded), so their events do not land after the create's reply.
  let draftSessionId: string | null = null;
  let model: SendModel = selection;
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
    draftSessionId: draftSessionId ?? undefined,
    ...(model.providerID && model.modelID ? { model: { providerId: model.providerID, modelId: model.modelID } } : {}),
    ...(isPiThinkingLevel(model.variant) ? { thinking: model.variant } : {}),
    select: false,
  });
  if (!created?.id) throw new Error('Failed to create session');

  const createdDirectory = normalizePath(created.directory ?? directory);
  useSelectionStore.getState().saveSessionModelSelection(created.id, selection.providerID, selection.modelID);

  const current = sessionUIStoreApi.getState();
  if (current.newSessionDraft === draft && current.currentSessionId === null) {
    persistDraftTarget({ projectId: draft.selectedProjectId ?? null, directory: createdDirectory });
    void useConfigStore.getState().activateDirectory(createdDirectory).catch((error) => {
      console.warn('Failed to activate directory after creating session:', error);
    });
    materializingDraftSession = true;
    try {
      current.setCurrentSession(created.id, createdDirectory);
    } finally {
      materializingDraftSession = false;
    }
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
