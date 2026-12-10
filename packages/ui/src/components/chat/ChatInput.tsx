/* eslint-disable */
import React from "react";
// sessionStore removed — currentSessionId comes from useSessionUIStore
import { useConfigStore } from "@/stores/useConfigStore";
import { useUIStore } from "@/stores/useUIStore";
import {
  createMessageQueueTarget,
  useMessageQueueStore,
  type QueuedMessage,
} from "@/stores/messageQueueStore";
import { isQueuedSendUnconfirmedError } from "@/stores/queuedSendReceipt";
import { useSessionUIStore } from "@/sync/session-ui-store";
import type { SendMessageOptions } from "@/sync/session-ui-types";
import { isNewSessionDraftSendPending } from "@/sync/session-ui-draft-helpers";
import { usePiSessionSnapshot } from "@/sync/pi-session-context";
import { getPiSessionStore } from "@/apps/pi-session-store";
import { describeSandboxSendError } from "@/lib/pi/sandboxText";
import { useSelectionStore } from "@/sync/selection-store";
import {
  serializeAttachmentsForQueue,
  shouldApplySentDraftClear,
  useInputStore,
} from "@/sync/input-store";
import { getWorktreeCreationKey, useWorktreeCreationStore } from "@/stores/useWorktreeCreationStore";
import {
  applyPendingWorktreeRestore,
  describeWorktreeAttachmentLimit,
  describeWorktreeRestoreFailure,
  settleWorktreePromptForConsumedLocalCommand,
  settleWorktreePromptForEmptyDispatch,
} from "./composer/submit/worktreeFailedSend";
import {
  getUnsupportedAttachmentInputs,
  type AttachmentInputModality,
} from "@/sync/attachment-files";
import {
  areAttachmentsReadyToSend,
  hasFailedAttachmentUploads,
  hasPendingAttachmentUploads,
  type AttachedFile,
} from "@/stores/types/sessionTypes";
import * as sessionActions from "@/sync/session-actions";
import { useSessionRunningCommand, useUserMessageHistory } from "@/sync/sync-context";
import { useSnippetsStore } from "@/stores/useSnippetsStore";
import {
  getRuntimeKey,
  subscribeRuntimeEndpointChanged,
} from "@/lib/runtime-switch";
import {
  createChatDraftIdentity,
  getChatDraftIdentityKey,
  readChatDraft,
  writeChatDraft,
  type ChatDraftIdentity,
  type ChatDraftSnapshot,
} from "@/lib/chatDraftPersistence";
import { AttachedFilesList } from "./FileAttachment";
import { lazyWithChunkRecovery } from "@/lib/chunkLoadRecovery";
import type { ToolPopupContent } from "./message/types";
import { QueuedMessageChips } from "./QueuedMessageChips";
import { useExtensionDraftSync } from "./hooks/useExtensionDraftSync";
import type { FileMentionHandle } from "./FileMentionAutocomplete";
import type {
  CommandAutocompleteHandle,
  CommandComboboxState,
  CommandInfo,
} from "./CommandAutocomplete";
import type { SnippetAutocompleteHandle } from "./SnippetAutocomplete";
import { cn } from "@/lib/utils";
import { ModelControls } from "./ModelControls";
import { StatusRow } from "./StatusRow";
import { PendingChangesBar } from "./PendingChangesBar";
import { useChatSurfaceMode } from "./chatSurfaceContext";
import { useCurrentSessionActivity } from "@/hooks/useSessionActivity";
import { toast } from "@/components/ui";
import { isMobileConnectionUncertain, useMobileConnectionUncertain } from "@/apps/mobile/mobileRecoveryStatus";
import { useTabletLayout } from "@/lib/device";
import { useHardwareKeyboard } from "@/lib/hardwareKeyboard";
import type { MobileControlsPanel } from "./mobileControlsUtils";
import { useThemeSystem } from "@/contexts/useThemeSystem";
import { Icon } from "@/components/icon/Icon";
import { Button } from "@/components/ui/button";
import { DraftPresetChips } from "./DraftPresetChips";
import { useChatSearchDirectory } from "@/hooks/useChatSearchDirectory";
import { useGitStore, useIsGitRepo } from "@/stores/useGitStore";
import { useDirectoryStore } from "@/stores/useDirectoryStore";
import {
  invalidateSkillsLoadCache,
  useSkillsStore,
} from "@/stores/useSkillsStore";
import { useRuntimeAPIs } from "@/hooks/useRuntimeAPIs";
import { useEffectiveDirectory } from "@/hooks/useEffectiveDirectory";
import { useCommandCatalog } from "@/hooks/useCommandCatalog";
import { extractGitChangedFiles } from "./changedFiles";
import { sessionEvents } from "@/lib/sessionEvents";
import { resolveResponseStyleInstruction } from "@/lib/responseStyle";
import { wrapSystemReminder } from "@/lib/systemReminder";
import {
  eventMatchesShortcut,
  getEffectiveShortcutCombo,
  normalizeCombo,
} from "@/lib/shortcuts";
import {
  getFileMentionInputSourceForInsertedText,
  type FileMentionAutocompleteInputSource,
} from "./fileMentionAutocompleteState";
import { classifyMention, scanMentions } from "./composer/language/mentions";
import {
  resolveAutocompleteTrigger,
  type AutocompleteKind,
} from "./composer/language/triggers";
import { type ComposerLanguageContext } from "./composer/language/tokenize";
import {
  ComposerEditor,
  type ComposerChange,
  type ComposerEditorHandle,
} from "./composer/editor/ComposerEditor";
import { createComposerEditorViewStore } from "./composer/editor/viewStore";
import {
  appendInlineText,
  appendWithLineBreaks,
  withInlineInsertionBoundaries,
} from "./composer/text";
import { useComposerDrop } from "./composer/attachments/useComposerDrop";
import { useComposerPaste } from "./composer/attachments/useComposerPaste";
import {
  normalizePath,
  toProjectRelativeMentionPath,
  toServerFileUrl,
} from "./composer/attachments/filePaths";
import {
  buildOutgoingMessage,
  buildSkillMentionInstruction,
  collectInlineSkillMentions,
} from "./composer/submit/buildOutgoingMessage";
import {
  captureWorktreeAttachments,
  resolveWorktreeSendAttachments,
  worktreeSendAttachmentIds,
} from "./composer/submit/worktreeAttachments";
import {
  isLocalSlashCommand,
  parseSlashCommand,
  tryExecuteLocalSlashCommand,
} from "./composer/submit/slashCommands";
import { useAutocompletePosition } from "./composer/state/useAutocompletePosition";
import { useMessageHistory } from "./composer/state/useMessageHistory";
import { useComposerDraft } from "./composer/state/useComposerDraft";
import { useComposerAutocompleteHandlers } from "./composer/state/useComposerAutocompleteHandlers";
import { useComposerKeyNavigation } from "./composer/state/useComposerKeyNavigation";
import { useDraftTarget } from "./composer/state/useDraftTarget";
import { useDraftBranchCheckout } from "./composer/state/useDraftBranchCheckout";
import { useDraftWorktreeCreation } from "./composer/state/useDraftWorktreeCreation";
import { useMobileComposerShell } from "./composer/state/useMobileComposerShell";
import { useMobileViewportPin } from "./composer/state/useMobileViewportPin";
import {
  DraftTargetSelectors,
  MobileDraftTargetSheets,
  MobileDraftTargetTriggers,
} from "./composer/ui/DraftTargetSelectors";
import { ExtensionStatusStrip } from "./ExtensionStatusWidgets";
import { DraftBranchCheckoutDialog } from "./composer/ui/DraftBranchCheckoutDialog";
import { ComposerAutocompletePopups } from "./composer/ui/ComposerAutocompletePopups";
import { useExtensionOverlayDims } from "./extension/custom/useOverlayDims";
import { ComposerFooter } from "./composer/ui/ComposerFooter";
import { ComposerPluginToggles } from "./composer/ui/ComposerPluginToggles";
import type { ComposerTarget } from "@/plugins/sessionStore";
import { useDraftComposerControls, useDraftRuntime } from "@/plugins/useDraftRuntime";
import { useHasComposerToggles } from "@/plugins/composerToggles";
import { RevertedMessageDock } from "./composer/ui/RevertedMessageDock";
import { ComposerDragOverlay } from "./composer/ui/ComposerDragOverlay";
import { ComposerAttachmentPickerInput } from "./composer/ui/ComposerAttachmentPickerInput";
import { ComposerVoiceButton } from "./composer/ui/ComposerVoiceButton";
import {
  ComposerVoiceActions,
  ComposerVoiceInput,
} from "./composer/ui/ComposerVoiceInput";
import { useComposerDictation } from "@/lib/dictation/use-composer-dictation";

// Lazy like in ChatMessage: a static import would pull the @pierre/diffs and
// Shiki stacks into the eager startup graph for a dialog opened on demand.
// Opened on demand; its detail scaffold pulls the GitHub rich-body renderer
// (dompurify) that the composer must not load at startup.
const GitHubLinkPicker = lazyWithChunkRecovery(
  () => import("../views/github/agent/GitHubLinkPicker").then((module) => ({ default: module.GitHubLinkPicker })),
);
const ToolOutputDialog = lazyWithChunkRecovery(
  () => import("./message/ToolOutputDialog"),
);

const MAX_VISIBLE_COMPOSER_LINES = 5;
/**
 * Mobile grows the composer with content instead of offering a fullscreen
 * gesture — the old swipe-up handle bought barely a line of extra height.
 * The real ceiling is measured: the editor may grow until the composer fills
 * its screen container (marked data-composer-bound in ChatContainer), with
 * the chrome around the editor read from the DOM. The line cap only stops
 * absurdly tall editors on tablets.
 */
const MAX_MOBILE_COMPOSER_LINES = 16;
/**
 * Breathing room between the fully grown composer and the top of its screen
 * container: without it the composer's edge lands exactly on the header's
 * bottom edge on the chat screen. A visual gap by design, not an estimate.
 */
const MOBILE_COMPOSER_BOUND_GAP_PX = 4;
const COMPACT_CHAT_PLACEHOLDER_MAX_WIDTH = 560;

type SubmitOptions = {
  queuedOnly?: boolean;
  queuedMessageId?: string;
  delivery?: "steer";
  /** Submit this text instead of the composer input. */
  presetText?: string;
};

const MemoModelControls = React.memo(ModelControls);
const MemoStatusRow = React.memo(StatusRow);

interface ChatInputProps {
  onOpenSettings?: () => void;
  scrollToBottom?: () => void;
  /** Show the session's extension statuses between the row above the card and the card. */
  showExtensionStatus?: boolean;
}

const resolveChatDraftIdentity = (
  sessionId: string | null,
): ChatDraftIdentity | null => {
  const sessionState = useSessionUIStore.getState();
  const newSessionDirectory = sessionState.newSessionDraft?.open
    ? sessionState.newSessionDraft.directoryOverride
    : null;
  const directory = sessionId
    ? (sessionState.getDirectoryForSession(sessionId) ??
      sessionState.currentSessionDirectory)
    : (newSessionDirectory ?? useDirectoryStore.getState().currentDirectory);
  return createChatDraftIdentity(getRuntimeKey(), directory, sessionId);
};

const ChatInputComponent: React.FC<ChatInputProps> = ({
  onOpenSettings,
  scrollToBottom,
  showExtensionStatus = false,
}) => {
  // Track if we restored a draft on mount (for text selection)
  const initialDraftRef = React.useRef<string | null>(null);
  const initialDraftIdentityRef = React.useRef<ChatDraftIdentity | null>(null);
  const initialDraftSnapshotRef = React.useRef<ChatDraftSnapshot>({
    text: "",
    confirmedMentions: new Set(),
  });
  const [message, setMessage] = React.useState(() => {
    const sessionId = useSessionUIStore.getState().currentSessionId;
    const identity = resolveChatDraftIdentity(sessionId);
    const snapshot = readChatDraft(identity);
    initialDraftIdentityRef.current = identity;
    initialDraftSnapshotRef.current = snapshot;
    if (snapshot.text) {
      initialDraftRef.current = snapshot.text;
    }
    return snapshot.text;
  });
  const confirmedMentionsRef = React.useRef<Set<string>>(
    initialDraftSnapshotRef.current.confirmedMentions,
  );
  const [inputMode, setInputMode] = React.useState<"normal" | "shell">(
    "normal",
  );
  // `!!`: a second leading `!` in shell mode runs the command without
  // sending it to the model. Leaving shell mode clears it.
  const [shellExcludeFromContext, setShellExcludeFromContext] =
    React.useState(false);
  React.useEffect(() => {
    if (inputMode === "normal") setShellExcludeFromContext(false);
  }, [inputMode]);
  // At most one picker is open at a time; the prompt language decides which.
  const [openAutocomplete, setOpenAutocomplete] =
    React.useState<AutocompleteKind | null>(null);
  const [autocompleteQuery, setAutocompleteQuery] = React.useState("");
  // Slash-palette combobox linkage the focused editor owns while open.
  const [commandComboboxState, setCommandComboboxState] =
    React.useState<CommandComboboxState | null>(null);
  const closeAutocomplete = React.useCallback(
    () => setOpenAutocomplete(null),
    [],
  );
  // Drop a stale listbox target when the command palette is not open so the
  // next open never claims expanded with a detached ID.
  React.useEffect(() => {
    if (openAutocomplete !== "command") {
      setCommandComboboxState((previous) =>
        previous === null ? previous : null,
      );
    }
  }, [openAutocomplete]);
  // Only claim expanded with a valid aria-controls target.
  const commandComboboxListboxId =
    openAutocomplete === "command"
      ? commandComboboxState?.listboxId
      : undefined;
  const commandComboboxExpanded = Boolean(commandComboboxListboxId);
  const [mobileControlsPanel, setMobileControlsPanel] =
    React.useState<MobileControlsPanel>(null);
  const [mobileDraftPicker, setMobileDraftPicker] = React.useState<
    "project" | "branch" | null
  >(null);
  const [mobileDraftPickerQuery, setMobileDraftPickerQuery] =
    React.useState("");
  // Message history navigation state (up/down arrow to recall previous messages)
  const composerRef = React.useRef<ComposerEditorHandle>(null);
  // Keep the CodeMirror view store stable for the lifetime of the composer.
  const composerViewStore = React.useRef(
    createComposerEditorViewStore(),
  ).current;
  React.useEffect(
    () => () => {
      composerViewStore.view?.destroy();
      composerViewStore.view = null;
    },
    [composerViewStore],
  );
  const composerFormRef = React.useRef<HTMLFormElement | null>(null);
  const cursorPosRef = React.useRef(0);
  const dropZoneRef = React.useRef<HTMLDivElement>(null);
  const suppressNextFileMentionPasteRef = React.useRef(false);
  const suppressNextFileMentionPasteTimeoutRef = React.useRef<ReturnType<
    typeof setTimeout
  > | null>(null);
  const canAcceptDropRef = React.useRef(false);
  const mentionRef = React.useRef<FileMentionHandle>(null);
  const commandRef = React.useRef<CommandAutocompleteHandle>(null);
  const snippetRef = React.useRef<SnippetAutocompleteHandle>(null);
  // Ref to track current message value without triggering re-renders in effects
  const messageRef = React.useRef(message);
  const currentChatDraftIdentityRef = React.useRef<ChatDraftIdentity | null>(
    initialDraftIdentityRef.current,
  );

  // TODO: port sendMessage to session-actions (complex — creates sessions, handles attachments, etc.)
  const sendMessage = React.useRef((...args: unknown[]) =>
    Promise.resolve(
      (
        useSessionUIStore.getState().sendMessage as (...a: unknown[]) => unknown
      )(...args),
    ),
  ).current;
  const currentSessionId = useSessionUIStore((s) => s.currentSessionId);
  // A capturing custom() overlay dims the pane and owns the keyboard; a
  // menu left open from before (a half-typed "/") must not float over it.
  const overlayDims = useExtensionOverlayDims(currentSessionId);
  React.useEffect(() => {
    if (overlayDims) closeAutocomplete();
  }, [overlayDims, closeAutocomplete]);
  const sessionLoadErrorCode = usePiSessionSnapshot(
    (state) =>
      currentSessionId
        ? (state.sessionLoadErrorById.get(currentSessionId)?.code ?? null)
        : null,
    undefined,
    currentSessionId ? `session:${currentSessionId}` : "chrome",
  );
  const isSessionInUse = sessionLoadErrorCode === "SESSION_IN_USE";
  const extensionEditorSelection = usePiSessionSnapshot(
    (state) => {
      if (!currentSessionId) return undefined;
      const session = state.reducer.bySession.get(currentSessionId);
      if (!session) return undefined;
      const ops =
        session.extensionEditorOps ??
        (session.extensionEditor ? [session.extensionEditor] : undefined);
      if (!ops || ops.length === 0) return undefined;
      return { sessionId: currentSessionId, ops };
    },
    (previous, next) => {
      if (previous === next) return true;
      if (!previous || !next) return false;
      if (previous.sessionId !== next.sessionId) return false;
      if (previous.ops.length !== next.ops.length) return false;
      return previous.ops.every(
        (op, idx) =>
          op.sequence === next.ops[idx]?.sequence &&
          op.text === next.ops[idx]?.text &&
          op.mode === next.ops[idx]?.mode,
      );
    },
    currentSessionId ? `session:${currentSessionId}` : "chrome",
  );
  const appliedExtensionEditorBySessionRef = React.useRef(
    new Map<string, number>(),
  );
  React.useEffect(() => {
    if (
      !currentSessionId ||
      !extensionEditorSelection ||
      extensionEditorSelection.sessionId !== currentSessionId
    ) {
      return;
    }
    const { ops } = extensionEditorSelection;
    if (!ops || ops.length === 0) return;
    const previousSequence =
      appliedExtensionEditorBySessionRef.current.get(currentSessionId) ?? -1;
    const pendingOps = ops.filter(
      (op) => op.sequence > previousSequence,
    );
    if (pendingOps.length === 0) return;

    let maxSequence = previousSequence;
    for (const op of pendingOps) {
      if (op.sequence > maxSequence) {
        maxSequence = op.sequence;
      }
    }

    let lastSetIndex = -1;
    for (let i = pendingOps.length - 1; i >= 0; i--) {
      if (pendingOps[i]?.mode !== 'paste') {
        lastSetIndex = i;
        break;
      }
    }

    if (lastSetIndex !== -1) {
      const lastSet = pendingOps[lastSetIndex]!;
      const pasteSuffix = pendingOps
        .slice(lastSetIndex + 1)
        .map((op) => op.text)
        .join('');
      const finalText = lastSet.text + pasteSuffix;
      confirmedMentionsRef.current.clear();
      setMessage(finalText);
      closeAutocomplete();
    } else {
      for (const op of pendingOps) {
        const editor = composerRef.current;
        if (editor) {
          editor.insertText(op.text);
          editor.focus({ preventScroll: true });
        } else {
          setMessage((prev) => prev + op.text);
        }
      }
    }

    appliedExtensionEditorBySessionRef.current.set(
      currentSessionId,
      maxSequence,
    );
    getPiSessionStore().consumeExtensionEditor(
      currentSessionId,
      maxSequence,
    );
  }, [closeAutocomplete, currentSessionId, extensionEditorSelection]);
  const fallbackDirectory = useDirectoryStore((s) => s.currentDirectory);
  const currentDirectory = useEffectiveDirectory() ?? fallbackDirectory;
  const currentSessionDirectoryForSync = useSessionUIStore(
    React.useCallback(
      (s) =>
        currentSessionId ? s.getDirectoryForSession(currentSessionId) : null,
      [currentSessionId],
    ),
  );
  const activeRuntimeKey = getRuntimeKey();
  const hasPluginToggles = useHasComposerToggles(
    currentSessionDirectoryForSync ?? currentDirectory,
  );
  // Controls the session's Pi extensions declared share the same footer slot.
  const hasExtensionControls = usePiSessionSnapshot(
    (state) => Boolean(
      currentSessionId &&
        state.reducer.bySession.get(currentSessionId)?.extensionControls?.size,
    ),
    undefined,
    currentSessionId ? `session:${currentSessionId}` : "chrome",
    currentSessionId ?? "",
  );
  // A new-session draft starts a draft session for its extensions' controls,
  // and draws the folder's remembered ones until that reports.
  useDraftRuntime();
  const draftControlsId = useSessionUIStore((s) =>
    !currentSessionId && s.newSessionDraft?.open ? s.newSessionDraft.id : null,
  );
  const hasDraftControls =
    useDraftComposerControls(draftControlsId).controls.length > 0;
  const hasComposerToggles =
    hasPluginToggles || hasExtensionControls || hasDraftControls;

  useExtensionDraftSync({
    sessionId: currentSessionId,
    directory: currentSessionDirectoryForSync ?? currentDirectory,
    text: message,
  });

  // Keep the skill catalog warm for the active runtime/directory. The store
  // is not persisted and previously only filled on demand (autocomplete open
  // or draft mount). On mobile the LAN/relay round-trip can still be in
  // flight when the user hits send, so the synthetic "use the skill tool"
  // hint was empty and the model ignored the slash invocation.
  React.useEffect(() => {
    invalidateSkillsLoadCache();
    void useSkillsStore.getState().loadSkills();
    // Runtime switches (mobile LAN ↔ relay) do not remount ChatInput, so
    // also subscribe explicitly to endpoint changes.
    const unsubscribe = subscribeRuntimeEndpointChanged(() => {
      invalidateSkillsLoadCache();
      void useSkillsStore.getState().loadSkills();
    });
    return unsubscribe;
  }, [currentDirectory]);

  const chatDraftIdentity = React.useMemo(
    () =>
      createChatDraftIdentity(
        activeRuntimeKey,
        currentSessionDirectoryForSync ?? currentDirectory,
        currentSessionId,
      ),
    [
      activeRuntimeKey,
      currentDirectory,
      currentSessionDirectoryForSync,
      currentSessionId,
    ],
  );
  const newSessionDraft = useSessionUIStore((s) => s.newSessionDraft);
  const newSessionDraftOpen = Boolean(newSessionDraft?.open);
  // Composer plugin switches change the open session, or the draft until it
  // becomes a session.
  const pluginToggleTarget: ComposerTarget = currentSessionId
    ? { kind: "session", sessionId: currentSessionId }
    : newSessionDraftOpen && newSessionDraft?.id
      ? { kind: "draft", draftId: newSessionDraft.id }
      : { kind: "none" };
  const sendingNewSessionDraftId = useSessionUIStore((s) => s.sendingNewSessionDraftId);
  const isSendingNewSession = isNewSessionDraftSendPending(
    newSessionDraft,
    currentSessionId,
    sendingNewSessionDraftId,
  );
  const openNewSessionDraft = useSessionUIStore((s) => s.openNewSessionDraft);
  const abortPromptSessionId = useSessionUIStore((s) => s.abortPromptSessionId);
  const clearAbortPrompt = useSessionUIStore((s) => s.clearAbortPrompt);
  const attachedFiles = useInputStore((s) => s.attachedFiles);
  const addAttachedFile = useInputStore((s) => s.addAttachedFile);
  const detachAttachedFiles = useInputStore((s) => s.detachAttachedFiles);
  const consumePendingInputText = useInputStore(
    (s) => s.consumePendingInputText,
  );
  const pendingStarterInsert = useInputStore((s) => s.pendingStarterInsert);
  const pendingInputText = useInputStore((s) => s.pendingInputText);
  const pendingRevertText = useInputStore((s) => s.pendingRevertText);
  const consumePendingRevertText = useInputStore(
    (s) => s.consumePendingRevertText,
  );
  const consumePendingSyntheticParts = useInputStore(
    (s) => s.consumePendingSyntheticParts,
  );
  const acknowledgeSessionAbort = useSessionUIStore(
    (s) => s.acknowledgeSessionAbort,
  );
  const abortCurrentOperation = React.useCallback(
    (sessionIdOverride?: string) =>
      sessionActions.abortCurrentOperation(
        sessionIdOverride ?? currentSessionId ?? "",
      ),
    [currentSessionId],
  );
  const currentManagementSessionId = currentSessionId;

  const currentProviderId = useConfigStore((state) => state.currentProviderId);
  const currentModelId = useConfigStore((state) => state.currentModelId);
  const getModelMetadata = useConfigStore((state) => state.getModelMetadata);
  // Subscribe to both sources read by getModelMetadata so async metadata and provider updates are observed.
  useConfigStore((state) => state.modelsMetadata);
  useConfigStore((state) => state.providers);
  const currentModelMetadata =
    currentProviderId && currentModelId
      ? getModelMetadata(currentProviderId, currentModelId)
      : undefined;
  const currentVariant = useConfigStore((state) => state.currentVariant);
  const isMobile = useUIStore((state) => state.isMobile);
  const dictation = useComposerDictation();
  const dictationSelectionRef = React.useRef({ start: 0, end: 0 });
  const dictationErrorRef = React.useRef<string | null>(null);
  const dictationActive =
    dictation.state === "requesting-permission" ||
    dictation.state === "recording" ||
    dictation.state === "reconnecting" ||
    dictation.state === "transcribing";
  const chatSurfaceMode = useChatSurfaceMode();
  const isMiniChatSurface = chatSurfaceMode === "mini-chat";
  const hasHardwareKeyboard = useHardwareKeyboard();
  const { enabled: isTabletLayout } = useTabletLayout();
  const isMobileForDraft = isMobile && !isTabletLayout;
  const setImagePreviewOpen = useUIStore((state) => state.setImagePreviewOpen);
  const inputBarOffset = useUIStore((state) => state.inputBarOffset);
  const isExpandedInput = useUIStore((state) => state.isExpandedInput);
  const setExpandedInput = useUIStore((state) => state.setExpandedInput);
  const setTimelineDialogOpen = useUIStore(
    (state) => state.setTimelineDialogOpen,
  );
  const { git: runtimeGit } = useRuntimeAPIs();
  const { currentTheme } = useThemeSystem();
  const chatSearchDirectory = useChatSearchDirectory();
  const isGitRepo = useIsGitRepo(currentDirectory);
  const currentGitStatus = useGitStore((state) =>
    currentDirectory
      ? (state.directories.get(currentDirectory)?.status ?? null)
      : null,
  );
  const ensureGitStatus = useGitStore((state) => state.ensureStatus);
  const fetchGitStatus = useGitStore((state) => state.fetchStatus);
  const clearGitDiffCache = useGitStore((state) => state.clearDiffCache);
  const [showAbortStatus, setShowAbortStatus] = React.useState(false);
  const handleSubmitRef = React.useRef<
    (options?: SubmitOptions) => Promise<void>
  >(async () => {});
  const draftBranchCheckout = useDraftBranchCheckout<SubmitOptions | undefined>(
    {
      activeRuntimeKey,
      intent: newSessionDraft?.branchIntent,
      onReady: (continuation) => {
        void handleSubmitRef.current(continuation);
      },
    },
  );
  const draftWorktreeCreation = useDraftWorktreeCreation({
    taskId: newSessionDraft?.id,
    intent: newSessionDraft?.worktreeIntent,
  });
  const [isNarrowComposer, setIsNarrowComposer] = React.useState(false);
  const [attachmentPreview, setAttachmentPreview] =
    React.useState<ToolPopupContent>({
      open: false,
      title: "",
      content: "",
    });
  // Mount the lazy preview dialog only after its first open; rendering it
  // closed would fetch the ToolOutputDialog chunk (with the @pierre/diffs
  // stack) on the draft screen before any preview is requested.
  const [attachmentPreviewMounted, setAttachmentPreviewMounted] =
    React.useState(false);
  React.useEffect(() => {
    if (attachmentPreview.open) {
      setAttachmentPreviewMounted(true);
    }
  }, [attachmentPreview.open]);
  const attachmentCompatibilityRef = React.useRef({
    modelKey: `${currentProviderId ?? ""}/${currentModelId ?? ""}`,
    modalitySignature:
      currentModelMetadata?.modalities?.input?.slice().sort().join(",") ?? null,
    attachmentIds: new Set<string>(),
  });

  React.useEffect(() => {
    const modelKey = `${currentProviderId ?? ""}/${currentModelId ?? ""}`;
    const inputModalities = currentModelMetadata?.modalities?.input;
    const modalitySignature = inputModalities?.slice().sort().join(",") ?? null;
    const previous = attachmentCompatibilityRef.current;
    const modelChanged = previous.modelKey !== modelKey;
    const metadataBecameAvailable =
      previous.modalitySignature === null && modalitySignature !== null;
    const filesToCheck =
      modelChanged || metadataBecameAvailable
        ? attachedFiles
        : attachedFiles.filter((file) => !previous.attachmentIds.has(file.id));

    attachmentCompatibilityRef.current = {
      modelKey,
      modalitySignature,
      attachmentIds: new Set(attachedFiles.map((file) => file.id)),
    };

    if (!inputModalities || filesToCheck.length === 0) return;

    const incompatibleFiles = getUnsupportedAttachmentInputs(
      filesToCheck,
      inputModalities,
    );
    if (incompatibleFiles.length === 0) return;

    const unsupportedModalities = Array.from(
      new Set(incompatibleFiles.map(({ modality }) => modality)),
    );
    const modalityLabels: Record<AttachmentInputModality, string> = {
      text: "Text",
      image: "Image",
      pdf: "PDF",
      audio: "Audio",
      video: "Video",
    };
    const filenames = incompatibleFiles.map(
      ({ attachment }) => attachment.filename,
    );
    const fileSummary =
      filenames.length > 3
        ? `${filenames.slice(0, 3).join(", ")} (+${filenames.length - 3})`
        : filenames.join(", ");

    toast.warning(
      `${currentModelMetadata.name ?? currentModelId ?? ""} does not support ${unsupportedModalities.map((modality) => modalityLabels[modality]).join(", ")} input required by ${fileSummary}. You can still send the message, but these attachments may be ignored.`,
      { id: `attachment-modalities:${modelKey}` },
    );
  }, [attachedFiles, currentModelId, currentModelMetadata, currentProviderId]);

  const handleShowAttachmentPreview = React.useCallback(
    (content: ToolPopupContent) => {
      if (!content.image) return;
      setAttachmentPreview(content);
      setImagePreviewOpen(true);
    },
    [setImagePreviewOpen],
  );

  const handleAttachmentPreviewOpenChange = React.useCallback(
    (open: boolean) => {
      setAttachmentPreview((prev) => ({ ...prev, open }));
      setImagePreviewOpen(open);
    },
    [setImagePreviewOpen],
  );

  React.useEffect(() => {
    if (!currentDirectory || !runtimeGit) return;
    void ensureGitStatus(currentDirectory, runtimeGit);
  }, [currentDirectory, runtimeGit, ensureGitStatus]);

  React.useEffect(() => {
    if (!currentDirectory || !runtimeGit) return;
    return sessionEvents.onGitRefreshHint((hint) => {
      if (normalizePath(hint.directory) !== normalizePath(currentDirectory))
        return;
      if (hint.paths?.length) {
        clearGitDiffCache(currentDirectory, hint.paths);
      }
      void fetchGitStatus(currentDirectory, runtimeGit, { silent: true });
    });
  }, [clearGitDiffCache, currentDirectory, runtimeGit, fetchGitStatus]);

  const isDesktopExpanded = false;
  // Mobile fullscreen composer (entered via the drag handle's swipe-up).
  const isMobileExpanded = isExpandedInput && isMobile;
  const isComposerExpanded = isDesktopExpanded || isMobileExpanded;
  const [composerVisualLines, setComposerVisualLines] = React.useState(1);
  const isDesktopStackedComposer = Boolean(!isMobile && !isMiniChatSurface);
  const isNewSessionStackedComposer = Boolean(
    newSessionDraftOpen && isDesktopStackedComposer && !isComposerExpanded,
  );
  const isInlineComposer =
    !isMobile && !isComposerExpanded && !isDesktopStackedComposer;
  const chatInputRadius =
    isMobile || isDesktopStackedComposer ? "1.5rem" : "9999px";
  const useCompactChatPlaceholder = isMobile || isNarrowComposer;

  React.useEffect(() => {
    const element = dropZoneRef.current;
    if (!element) return;

    const updateWidth = (width: number) => {
      const next = width > 0 && width < COMPACT_CHAT_PLACEHOLDER_MAX_WIDTH;
      setIsNarrowComposer((prev) => (prev === next ? prev : next));
    };

    updateWidth(element.clientWidth);

    if (typeof ResizeObserver === "undefined") {
      const handleResize = () => updateWidth(element.clientWidth);
      window.addEventListener("resize", handleResize);
      return () => window.removeEventListener("resize", handleResize);
    }

    const observer = new ResizeObserver((entries) => {
      updateWidth(entries[0]?.contentRect.width ?? element.clientWidth);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  // No generic-agent registry exists (the Pi daemon exposes no agent list
  // endpoint), so there are no agent names for the prompt language to resolve.
  const knownAgentNames = React.useMemo(() => new Set<string>(), []);

  // Known slash-invocations for highlighting: the authoritative executable
  // catalog (`review`, `skill:code-review`, `hello`, `undo`, …). Membership
  // is the authority; unknown `/tokens` stay plain prose. Bare `/name` is
  // never a skill highlight.
  const { commands: commandCatalogCommands } = useCommandCatalog(currentDirectory);
  const knownSlashNames = React.useMemo(() => {
    const names = new Set<string>();
    for (const command of commandCatalogCommands) names.add(command.invocationName.toLowerCase());
    return names;
  }, [commandCatalogCommands]);

  const availableSnippets = useSnippetsStore((s) => s.snippets);
  const loadSnippets = useSnippetsStore((s) => s.loadSnippets);
  React.useEffect(() => {
    void loadSnippets(currentDirectory);
  }, [currentDirectory, loadSnippets]);
  const knownSnippetTriggers = React.useMemo(() => {
    const triggers = new Set<string>();
    for (const snippet of availableSnippets) {
      triggers.add(snippet.name.toLowerCase());
      for (const alias of snippet.aliases ?? [])
        triggers.add(alias.toLowerCase());
    }
    return triggers;
  }, [availableSnippets]);

  const attachmentFilenames = React.useMemo(
    () => attachedFiles.map((file) => file.filename),
    [attachedFiles],
  );

  /**
   * Everything the prompt language needs to resolve references. Rebuilt only
   * when a registry changes, so typing does not churn the tokenizer input.
   */
  const languageContext = React.useMemo<ComposerLanguageContext>(
    () => ({
      inputMode,
      knownAgentNames,
      confirmedMentions: confirmedMentionsRef.current,
      knownSlashNames,
      knownSnippetTriggers,
      attachmentFilenames,
    }),
    [
      attachmentFilenames,
      inputMode,
      knownAgentNames,
      knownSlashNames,
      knownSnippetTriggers,
    ],
  );

  const sanitizeAttachmentsForSend = React.useCallback(
    (files: readonly AttachedFile[] | undefined): AttachedFile[] =>
      [...(files ?? [])].map((file) => ({
        ...file,
        dataUrl:
          file.source === "server" && file.serverPath
            ? toServerFileUrl(file.serverPath)
            : file.dataUrl,
      })),
    [],
  );

  const extractInlineFileMentions = React.useCallback(
    (
      rawText: string,
    ): { sanitizedText: string; attachments: AttachedFile[] } => {
      return {
        sanitizedText: rawText,
        attachments: [],
      };
    },
    [],
  );
  const abortTimeoutRef = React.useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const prevWasAbortedRef = React.useRef(false);

  // Message queue
  const messageQueueTarget = currentSessionId
    ? createMessageQueueTarget(
        currentSessionId,
        currentSessionDirectoryForSync ?? currentDirectory,
      )
    : null;
  const followUpBehavior = useMessageQueueStore(
    (state) => state.followUpBehavior,
  );
  const addToQueue = useMessageQueueStore((state) => state.addToQueue);

  // User message history for up/down arrow navigation.
  // Keep this on a narrow hook instead of full session message records.
  const messageHistory = useMessageHistory(
    useUserMessageHistory(currentSessionId ?? ""),
  );

  // Keep messageRef in sync with message state
  React.useEffect(() => {
    messageRef.current = message;
  }, [message]);

  React.useEffect(() => {
    currentChatDraftIdentityRef.current = chatDraftIdentity;
  }, [chatDraftIdentity]);

  // Draft persistence: identity switching, debounced writes and the
  // flush-on-hide edges live in the hook.
  const { persistNow: persistDraftImmediately } = useComposerDraft({
    message,
    messageRef,
    setMessage,
    confirmedMentionsRef,
    identity: chatDraftIdentity,
    persistEnabled: true,
    initialDraft: {
      text: initialDraftRef.current ?? "",
      identity: initialDraftIdentityRef.current,
    },
    onIdentityChange: () => setInputMode("normal"),
    onDraftRestored: () => composerRef.current?.selectAll(),
  });

  // The store owns the previous attachment identity so a composer remount
  // during session loading cannot adopt another session's visible files.
  React.useEffect(() => {
    const nextKey = chatDraftIdentity
      ? getChatDraftIdentityKey(chatDraftIdentity)
      : "";
    useInputStore.getState().activateAttachmentsDraft(nextKey);
  }, [chatDraftIdentity]);

  // Remount-safe successful-send clear. The sending instance can unmount
  // mid-send (prompt() flips the session busy synchronously, so the
  // transcript branch swaps to a fresh ChatInput whose unmount flush
  // persisted the still-unsent text and which initialised from that draft).
  // The sender publishes a one-shot signal after persisting the cleared
  // draft; whichever instance currently owns the same draft key finishes
  // the clear. Runs on mount too, so a remount that initialised from the
  // stale draft still clears. Clearing via setMessage reuses the existing
  // path: the debounced draft writer cancels its pending write for the
  // sent text and persists the cleared draft instead.
  const sentDraftClear = useInputStore((s) => s.sentDraftClear);
  React.useEffect(() => {
    if (!sentDraftClear) return;
    const myKey = chatDraftIdentity
      ? getChatDraftIdentityKey(chatDraftIdentity)
      : "";
    // A signal for a different draft must neither clear nor be consumed:
    // it belongs to that draft's owner.
    if (!myKey || sentDraftClear.draftKey !== myKey) return;
    // One-shot: drop the signal so a later mount cannot fire it again.
    // Guarded to the exact nonce so a newer send's signal is never dropped.
    useInputStore.getState().consumeSentDraftClear(sentDraftClear.nonce);
    const current = composerRef.current?.getValue() ?? messageRef.current;
    // Exact-match contract: never wipe text the user edited or typed after.
    if (!shouldApplySentDraftClear(sentDraftClear, myKey, current)) return;
    confirmedMentionsRef.current.clear();
    messageHistory.reset();
    setMessage("");
  }, [sentDraftClear, chatDraftIdentity, messageHistory]);

  // Focus textarea when new session draft is opened
  const prevNewSessionDraftOpenRef = React.useRef(false);
  const prevNewSessionDraftIdRef = React.useRef(newSessionDraft?.id);
  React.useEffect(() => {
    const draftId = newSessionDraft?.id;
    const shouldFocus =
      (!prevNewSessionDraftOpenRef.current && newSessionDraftOpen) ||
      (newSessionDraftOpen && draftId !== prevNewSessionDraftIdRef.current);
    if (shouldFocus) {
      // New session draft just opened or a new draft replaced the old one - focus the textarea
      requestAnimationFrame(() => {
        if (isMobile) {
          // On mobile, use preventScroll to avoid viewport jumping
          composerRef.current?.focus({ preventScroll: true });
        } else {
          composerRef.current?.focus();
        }
      });
    }
    prevNewSessionDraftOpenRef.current = newSessionDraftOpen;
    prevNewSessionDraftIdRef.current = draftId;
  }, [newSessionDraftOpen, newSessionDraft?.id, isMobile]);

  // Session activity for queue availability and controls
  const { phase: sessionPhase } = useCurrentSessionActivity();

  // Consume pending input text (e.g., from revert action)
  React.useEffect(() => {
    if (pendingInputText !== null) {
      const pending = consumePendingInputText();
      if (pending?.text) {
        if (pending.mode === "append") {
          setMessage((prev) => {
            const next = pending.text;
            if (!next.trim()) return prev;
            return appendWithLineBreaks(prev, next);
          });
        } else if (pending.mode === "append-inline") {
          setMessage((prev) => appendInlineText(prev, pending.text));
        } else {
          setMessage(pending.text);
        }
        // Focus textarea after setting message
        setTimeout(() => {
          composerRef.current?.focus();
        }, 0);
      }
    }
  }, [pendingInputText, consumePendingInputText]);

  // Consume pending revert text — only when composer is empty.
  React.useEffect(() => {
    if (pendingRevertText !== null) {
      const text = consumePendingRevertText();
      if (text && message.trim().length === 0) {
        setMessage(text);
        setTimeout(() => {
          composerRef.current?.focus();
        }, 0);
      }
    }
  }, [pendingRevertText, consumePendingRevertText, message]);

  // Consume an explicit worktree-restore request. The helper keeps the
  // task-owned snapshot until this applies it, so newer in-memory text wins
  // over the retained prompt instead of being overwritten.
  const pendingWorktreeRestore = useInputStore((s) => s.pendingWorktreeRestore);
  const consumePendingWorktreeRestore = useInputStore((s) => s.consumePendingWorktreeRestore);
  React.useEffect(() => {
    if (pendingWorktreeRestore === null) return;
    const pending = consumePendingWorktreeRestore();
    if (!pending) return;
    const result = applyPendingWorktreeRestore(pending, messageRef.current ?? '');
    if (result.ok) {
      confirmedMentionsRef.current = new Set(pending.confirmedMentions);
      messageRef.current = pending.prompt;
      setMessage(pending.prompt);
      closeAutocomplete();
      setTimeout(() => {
        composerRef.current?.focus();
      }, 0);
    } else {
      const copy = describeWorktreeRestoreFailure(result, 'pending-composer');
      if (copy) toast.error(copy.title, { description: copy.description });
    }
  }, [pendingWorktreeRestore, consumePendingWorktreeRestore, closeAutocomplete]);

  const hasContent = message.trim().length > 0 || attachedFiles.length > 0;
  const hasUsableModel = Boolean(currentProviderId && currentModelId);
  const attachmentsReady = areAttachmentsReadyToSend(attachedFiles);
  // Reactive mobile recovery gate (see handleSubmit/handleQueueMessage for
  // the imperative guards): while the native transport is uncertain the
  // shell shows stale readonly content — disable send AND queue so neither
  // replays a mutation into an unverified endpoint. Typing stays enabled so
  // drafts remain local. Desktop/web never set this flag.
  const isConnectionUncertain = useMobileConnectionUncertain();
  const connectionUncertainMessage = isConnectionUncertain
    ? "Connection lost. Waiting to reconnect — your draft is kept."
    : null;
  const attachmentGateMessage =
    connectionUncertainMessage ??
    (hasPendingAttachmentUploads(attachedFiles)
      ? "Uploading attachments…"
      : hasFailedAttachmentUploads(attachedFiles) ||
          (attachedFiles.length > 0 && !attachmentsReady)
        ? "Retry or remove failed attachments"
        : null);
  // Normal/steering submits carry only the composer; pending follow-ups are
  // distinct entries dispatched via their own claim, so the send gate ignores
  // them here. Each chip sends its own follow-up explicitly.
  // A shell command in an existing session runs without the model; a new
  // session still needs one to be created.
  const shellRunsWithoutModel =
    inputMode === "shell" && Boolean(currentSessionId) && !newSessionDraftOpen;
  const canSend =
    hasContent &&
    (hasUsableModel || shellRunsWithoutModel) &&
    attachmentsReady &&
    !isConnectionUncertain;

  // Locked while a worktree is being created, a new-session draft send is
  // in flight, or the selected session is owned by another PiChamber
  // instance (SESSION_IN_USE). Locking covers send, voice, model, attach,
  // and draft-target controls so the user cannot spam sends during the slow
  // materialization or against a session this runtime cannot write to.
  const isWorktreeBusy = Boolean(
    draftWorktreeCreation.state &&
    draftWorktreeCreation.state.phase !== "failed",
  );
  const isComposerLocked = isWorktreeBusy || isSendingNewSession || isSessionInUse;

  // Single authoritative attachment gate: no session and no draft, or
  // locked. `isComposerLocked` already includes the new-session send, so
  // `isSendingNewSession` is not checked separately. Shared by the footer
  // attach triggers, the drag-overlay attach button, and
  // `handlePickLocalFiles` so callback gating cannot drift.
  const isAttachmentDisabled = (!currentSessionId && !newSessionDraftOpen) || isComposerLocked;

  // A command running without an agent turn has nothing Stop can stop;
  // messages queue until it returns (see useSessionRunningCommand).
  const runningCommand = useSessionRunningCommand(currentSessionId ?? "");
  const canAbort = sessionPhase !== "idle" && !runningCommand;

  const getCurrentInputSnapshot = React.useCallback(() => {
    const currentMessage = composerRef.current?.getValue() ?? message;
    return {
      message: currentMessage,
      hasContent: currentMessage.trim().length > 0 || attachedFiles.length > 0,
    };
  }, [attachedFiles.length, message]);

  // Add message to queue instead of sending
  const queueInFlightRef = React.useRef(false);
  const handleQueueMessage = React.useCallback(async () => {
    // Same uncertain-transport gate as handleSubmit: never enqueue a mutation
    // into an unverified endpoint — the draft stays local and queued auto-send
    // stays paused until a verified healthy probe (see MobileApp).
    if (isMobileConnectionUncertain()) {
      toast.error("Connection lost. Waiting to reconnect — your draft is kept.");
      return;
    }
    const inputSnapshot = getCurrentInputSnapshot();
    if (
      queueInFlightRef.current ||
      !inputSnapshot.hasContent ||
      !currentSessionId ||
      !messageQueueTarget ||
      !areAttachmentsReadyToSend(attachedFiles)
    )
      return;

    queueInFlightRef.current = true;
    let attachmentsToQueue: AttachedFile[];
    try {
      attachmentsToQueue = await serializeAttachmentsForQueue(
        sanitizeAttachmentsForSend(attachedFiles),
      );
    } catch {
      toast.error("Attachment data could not be saved for the follow-up.");
      queueInFlightRef.current = false;
      return;
    }

    const messageToQueue = inputSnapshot.message.replace(/^\n+|\n+$/g, "");
    // Capture the full send configuration with the follow-up: provider,
    // model, agent, and variant travel with the entry and are used as-is at
    // dispatch. A missing variant stays missing — it never falls back to the
    // mutable current variant.
    const queuedAgent = currentSessionId
      ? (useSelectionStore.getState().getSessionAgentSelection(currentSessionId) ?? undefined)
      : undefined;

    const added = addToQueue(messageQueueTarget, {
      content: messageToQueue,
      attachments:
        attachmentsToQueue.length > 0 ? attachmentsToQueue : undefined,
      sendConfig:
        currentProviderId && currentModelId
          ? {
              providerID: currentProviderId,
              modelID: currentModelId,
              agent: queuedAgent,
              variant: currentVariant ?? undefined,
            }
          : undefined,
    });

    if (!added) {
      queueInFlightRef.current = false;
      toast.error('Follow-up limit reached. Remove a pending message before adding another.');
      return;
    }

    // Clear input and attachments
    // Note: confirmedMentionsRef is NOT cleared here because queued messages
    // are processed later in handleSubmit which reads the ref via extractInlineFileMentions.
    // The ref is cleared in handleSubmit after all queued messages are sent.
    if (
      (composerRef.current?.getValue() ?? messageRef.current) ===
      inputSnapshot.message
    )
      setMessage("");
    if (attachmentsToQueue.length > 0) {
      detachAttachedFiles(
        attachmentsToQueue.map((attachment) => attachment.id),
      );
    }

    queueInFlightRef.current = false;
    if (!isMobile) {
      composerRef.current?.focus();
    }
  }, [
    getCurrentInputSnapshot,
    currentSessionId,
    messageQueueTarget,
    attachedFiles,
    sanitizeAttachmentsForSend,
    addToQueue,
    detachAttachedFiles,
    isMobile,
    currentProviderId,
    currentModelId,
    currentVariant,
  ]);

  const handleQueuedMessageEdit = React.useCallback((content: string) => {
    setMessage(content);
    setTimeout(() => {
      composerRef.current?.focus();
    }, 0);
  }, []);

  const handleQueuedMessageSend = React.useCallback((messageId: string) => {
    // Send now for a single pending follow-up steers irrespective of stale
    // client idle — the daemon determines whether this starts a new turn.
    void handleSubmitRef.current({
      queuedOnly: true,
      queuedMessageId: messageId,
      delivery: "steer",
    });
  }, []);

  const getSubmitErrorMessage = (error: unknown, fallback: string) => {
    const message = error instanceof Error ? error.message : "";
    return message.toLowerCase().includes("runtime changed")
      ? "Message failed to send. Attachments restored."
      : message || fallback;
  };

  const handleSubmit = async (options?: SubmitOptions) => {
    // Mobile temporary-unreachable recovery: the transport is uncertain and the
    // shell is showing stale readonly content. Never replay a mutation into an
    // unverified endpoint — keep the draft local and let the banner retry.
    // Queued prompts stay queued (auto-send is disabled while uncertain) and
    // drain only after a verified healthy probe.
    if (isMobileConnectionUncertain()) {
      toast.error("Connection lost. Waiting to reconnect — your draft is kept.");
      return;
    }
    const queuedOnly = options?.queuedOnly ?? false;
    const queuedMessageId = options?.queuedMessageId;
    // Send now steers irrespective of stale client idle; the daemon
    // determines whether this starts a new turn or steers the running one.
    const delivery = options?.delivery === "steer" ? "steer" : undefined;
    const capturedTarget = messageQueueTarget;
    // Atomic claim before ANY await, through shared store semantics with
    // auto-send. The latest store is read here — never a stale React
    // snapshot — and the entry is marked sending synchronously. A racing
    // auto-send claims the same id and gets null, so one follow-up is never
    // delivered twice.
    let claimedFollowUp: QueuedMessage | null = null;
    if (queuedOnly) {
      if (!capturedTarget || !queuedMessageId) return;
      claimedFollowUp = useMessageQueueStore
        .getState()
        .claimQueuedMessage(capturedTarget, queuedMessageId);
      // A persisted uncertain attempt refuses the claim (Check status first —
      // the receipt key includes kind, so no cross-kind Steer resend). A
      // confirmed failure does not block an explicit claim.
      if (!claimedFollowUp) return;
    }
    try {
      // Single Send now ignores unrelated composer draft/uploads and
      // preserves the draft: no composer attachment gate here.
      if (!queuedOnly && !areAttachmentsReadyToSend(attachedFiles)) {
        if (hasPendingAttachmentUploads(attachedFiles))
          toast.info("Uploading attachments…");
        else toast.error("Retry or remove failed attachments");
        return;
      }
      const inputSnapshot =
        options?.presetText != null && !queuedOnly
          ? {
              message: options.presetText,
              hasContent:
                options.presetText.trim().length > 0 || attachedFiles.length > 0,
            }
          : queuedOnly
            ? { message: "", hasContent: false }
            : getCurrentInputSnapshot();

      if (!queuedOnly && inputMode === "shell" && attachedFiles.length > 0) {
        toast.error("Remove attachments to run a shell command.");
        return;
      }

      if (queuedOnly) {
        if (!currentSessionId) return;
      } else if (
        !inputSnapshot.hasContent ||
        (!currentSessionId && !newSessionDraftOpen)
      ) {
        // Normal submits never merge pending follow-ups: each pending entry
        // is a distinct follow-up with its own captured configuration.
        return;
      }

      const capturedSendConfig = queuedOnly
        ? claimedFollowUp?.sendConfig
        : undefined;
      const providerIdToSend =
        capturedSendConfig?.providerID ?? currentProviderId;
      const modelIdToSend = capturedSendConfig?.modelID ?? currentModelId;
      const agentNameToSend = capturedSendConfig?.agent;
      // A captured follow-up without a variant stays variant-less: never
      // fall back to the mutable current variant.
      const variantToSend = queuedOnly
        ? capturedSendConfig?.variant
        : currentVariant;

      if ((!providerIdToSend || !modelIdToSend) && !(shellRunsWithoutModel && !queuedOnly)) {
        console.warn("Cannot send message: provider or model not selected");
        toast.error("Select a provider and model before sending a message.");
        return;
      }

    const draftAtSend = useSessionUIStore.getState().newSessionDraft;
    const isNewSessionSend =
      !capturedTarget &&
      !queuedOnly &&
      !queuedMessageId &&
      draftAtSend?.open === true;
    const submittedDraftIsCurrent = (): boolean =>
      useSessionUIStore.getState().newSessionDraft.id === draftAtSend.id
      && useSessionUIStore.getState().currentSessionId === null;
    const draftCommand = inputMode === "normal"
      ? parseSlashCommand(inputSnapshot.message)
      : null;
    const commandStopsBeforeMaterialization = draftCommand?.name === "compact";
    const startsWorktreeTask = Boolean(
      isNewSessionSend
      && draftAtSend.worktreeIntent
      && !commandStopsBeforeMaterialization,
    );
    const confirmedMentionsAtSend = startsWorktreeTask
      ? new Set(confirmedMentionsRef.current)
      : null;
    // The pending worktree send's files, captured before the draft switch
    // and the long creation await. Dispatch after setup-ready must use this
    // snapshot, never mutable visible draft state.
    let worktreeAttachmentsAtSend: AttachedFile[] | null = null;
    if (isNewSessionSend) {
      // Anti-spam is scoped to this draft. A background worktree task must
      // not lock an existing session or a newer New session draft.
      if (
        draftAtSend.id
        && useSessionUIStore.getState().sendingNewSessionDraftId === draftAtSend.id
      ) return;
      // Set synchronously before the first await so the composer locks
      // and shows pending feedback on the next paint instead of after
      // seconds of pre-send network work (worktree/branch preflight,
      // response-style fetch, snippet expansion, materialization).
      useSessionUIStore.getState().setSendingNewSessionDraftId(draftAtSend.id);
      if (startsWorktreeTask) {
        // Snapshot the pending send's files before the draft switch: upload
        // IDs can expire during setup, so local bytes are retained now for a
        // dispatch-time refresh. Unavailable bytes release this draft's lock
        // and abort before anything is cleared or switched, leaving the
        // draft intact for retry.
        try {
          worktreeAttachmentsAtSend =
            await captureWorktreeAttachments(attachedFiles);
        } catch {
          if (useSessionUIStore.getState().sendingNewSessionDraftId === draftAtSend.id) {
            useSessionUIStore.getState().setSendingNewSessionDraftId(null);
          }
          toast.error("Attachment data could not be saved for the worktree send.");
          return;
        }
        // Transfer the prompt to the background task synchronously. Navigation
        // can now open a fresh draft without the submitted text being stashed
        // and restored under the generic new-session identity.
        messageRef.current = "";
        setMessage("");
        confirmedMentionsRef.current.clear();
        persistDraftImmediately(chatDraftIdentity, "");
      }
      // Yield so the locked/shimmer state paints before blocking awaits.
      await new Promise<void>((resolve) => {
        let settled = false;
        const finish = () => {
          if (!settled) {
            settled = true;
            resolve();
          }
        };
        if (
          typeof window !== "undefined" &&
          typeof window.requestAnimationFrame === "function"
        ) {
          window.requestAnimationFrame(() => finish());
        }
        setTimeout(() => finish(), 50);
      });
    }
    try {
      const worktreeIntent =
        !capturedTarget &&
        !options?.queuedOnly &&
        !options?.queuedMessageId &&
        draftAtSend?.open &&
        !commandStopsBeforeMaterialization
          ? draftAtSend.worktreeIntent
          : null;
      let worktreeCreationReceipt =
        draftWorktreeCreation.getReceipt(worktreeIntent);
      if (worktreeIntent && !worktreeCreationReceipt) {
        const worktreeRequest = draftWorktreeCreation.request({
          intent: worktreeIntent,
          prompt: inputSnapshot.message,
          failedSend: {
            prompt: inputSnapshot.message,
            confirmedMentions: confirmedMentionsAtSend ? [...confirmedMentionsAtSend] : [],
            attachments: worktreeAttachmentsAtSend ?? [],
          },
        });
        // The task now owns the immutable attachment snapshot. Remove only
        // those cards from the composer before showing the queued state;
        // retained bytes and upload IDs remain available for dispatch or an
        // explicit failed-task restore.
        if (worktreeAttachmentsAtSend && worktreeAttachmentsAtSend.length > 0) {
          detachAttachedFiles(worktreeAttachmentsAtSend.map((file) => file.id));
        }
        // The worktree builds in Background tasks while the composer resets
        // to a fresh draft, so the user can keep creating sessions. The
        // captured draft, prompt, and send configuration travel with the
        // background task and materialize on setup-ready without stealing
        // the current view.
        toast.info('Worktree queued', draftAtSend.id ? { id: `worktree-queued:${draftAtSend.id}` } : undefined);
        useSessionUIStore.getState().openNewSessionDraft();
        useUIStore.getState().setActiveMainTab('chat');
        worktreeCreationReceipt = await worktreeRequest;
        if (!worktreeCreationReceipt) {
          // Task-owned recovery: the failed prompt/mentions/attachments are
          // retained in the creation entry for an explicit Restore draft
          // action. Never merge into a newer draft automatically.
          const failedEntry = draftAtSend.id
            ? useWorktreeCreationStore.getState().getEntryByKey(draftAtSend.id)
            : useWorktreeCreationStore.getState().getEntry(worktreeIntent);
          if (failedEntry?.failedSend) {
            toast.error('Worktree creation failed', {
              description: 'Your prompt was kept in Background tasks. Use Restore draft to retry.',
            });
            return;
          }
          if (submittedDraftIsCurrent()) {
            messageRef.current = inputSnapshot.message;
            confirmedMentionsRef.current = confirmedMentionsAtSend ?? new Set();
            setMessage(inputSnapshot.message);
            writeChatDraft(
              chatDraftIdentity,
              inputSnapshot.message,
              confirmedMentionsAtSend ?? [],
            );
            // The queued task detached its cards after capturing them, so
            // this re-adds only missing captured files for retry. Newer draft
            // files are preserved.
            // Transactional: overflow leaves visible/stash state untouched
            // and reports counts for actionable copy.
            if (worktreeAttachmentsAtSend) {
              const restored = useInputStore.getState().restoreAttachmentsForRetry(worktreeAttachmentsAtSend);
              if (!restored.ok) {
                const copy = describeWorktreeAttachmentLimit({
                  limit: restored.limit,
                  currentCount: restored.currentCount,
                  missingCount: restored.missingCount,
                });
                toast.error(copy.title, { description: copy.description });
              }
            }
          } else {
            toast.error('Worktree creation failed', {
              description: 'Your prompt was not sent.',
            });
          }
          return;
        }
      }

      // Task-owned recovery through prompt acceptance, not just receipt.
      // The snapshot survives receipt while materialization/dispatch is
      // pending. Capture the exact generation now; success consumes it so
      // Background tasks does not linger with a misleading Open action,
      // while post-receipt failure transitions the same entry to failed
      // with the snapshot intact. Late results never clear a newer
      // generation (guarded by exact `failedSend` identity).
      const worktreeTaskKey = worktreeCreationReceipt
        ? (draftAtSend.id ?? getWorktreeCreationKey(worktreeIntent))
        : null;
      const worktreeFailedSendAtReceipt = worktreeTaskKey
        ? (useWorktreeCreationStore.getState().getEntryByKey(worktreeTaskKey)?.failedSend ?? null)
        : null;

      const branchIntent =
        !capturedTarget &&
        !options?.queuedOnly &&
        !options?.queuedMessageId &&
        draftAtSend?.open &&
        !commandStopsBeforeMaterialization
          ? draftAtSend.branchIntent
          : null;
      if (branchIntent && !draftBranchCheckout.getReceipt(branchIntent)) {
        if (draftBranchCheckout.dialogState) return;
        await draftBranchCheckout.request({
          intent: branchIntent,
          projectId: draftAtSend.selectedProjectId,
          continuation: options,
        });
        return;
      }

      const branchCheckoutReceipt =
        draftBranchCheckout.getReceipt(branchIntent);
      // Single Send now always steers with its stable queue id as
      // operationId; normal submits carry only their own delivery.
      const sendMessageOptions: SendMessageOptions | undefined = queuedOnly && capturedTarget && claimedFollowUp
        ? {
            target: capturedTarget,
            delivery: "steer" as const,
            operationId: claimedFollowUp.id,
          }
        : capturedTarget
          ? { target: capturedTarget, ...(delivery ? { delivery } : {}) }
          : delivery || branchCheckoutReceipt || worktreeCreationReceipt
            ? {
                ...(delivery ? { delivery } : {}),
                ...(branchCheckoutReceipt ? { branchCheckoutReceipt } : {}),
                ...(worktreeCreationReceipt
                  ? {
                      worktreeCreationReceipt,
                      draftSnapshot: draftAtSend,
                    }
                  : {}),
              }
            : undefined;

      const syntheticParts = consumePendingSyntheticParts();

      const availableSkillNames = new Set(
        useSkillsStore.getState().skills.map((skill) => skill.name),
      );

      const outgoing = buildOutgoingMessage(
        queuedOnly && claimedFollowUp
          ? {
              // Distinct follow-up: the claimed entry alone, never merged
              // with composer text/uploads. The composer draft stays intact.
              queued: [
                {
                  content: claimedFollowUp.content,
                  attachments: claimedFollowUp.attachments,
                },
              ],
              composerText: null,
              composerAttachments: [],
              syntheticTexts: syntheticParts?.map((part) => part.text) ?? [],
            }
          : {
              // Normal/steering submits carry only the composer — pending
              // follow-ups stay queued for their own distinct dispatch.
              queued: [],
              composerText: inputSnapshot.hasContent
                ? inputSnapshot.message
                : null,
              composerAttachments: resolveWorktreeSendAttachments(
                worktreeAttachmentsAtSend,
                attachedFiles,
              ),
              syntheticTexts: syntheticParts?.map((part) => part.text) ?? [],
            },
        {
          parseAgentMention: (text) => ({ text }),
          extractFileMentions: (text) => {
            const { sanitizedText, attachments } =
              extractInlineFileMentions(text);
            return { text: sanitizedText, attachments };
          },
          sanitizeAttachments: sanitizeAttachmentsForSend,
          collectSkillNames: (text) =>
            collectInlineSkillMentions(text, availableSkillNames),
          buildSkillInstruction: buildSkillMentionInstruction,
        },
      );

      let primaryText = outgoing.primaryText;
      const { primaryAttachments, additionalParts } =
        outgoing;

      if (outgoing.isEmpty) {
        // Post-receipt empty dispatch never leaves `receipt && failedSend`
        // lingering: the prompt was not consumed, so transition the same
        // entry to failed recovery with the snapshot intact for an explicit
        // Restore draft. Guarded to the exact generation.
        if (!queuedOnly && worktreeTaskKey && worktreeFailedSendAtReceipt && worktreeCreationReceipt) {
          const emptyError = 'Prompt was empty and was not sent.';
          if (settleWorktreePromptForEmptyDispatch(worktreeTaskKey, worktreeFailedSendAtReceipt, emptyError)) {
            toast.error('Prompt was empty and was not sent.', {
              description: 'Your prompt was kept in Background tasks. Use Restore draft to retry.',
            });
          }
        }
        return;
      }

      const capturedDraftIsCurrent = (): boolean =>
        !worktreeCreationReceipt ||
        submittedDraftIsCurrent();
      if (!queuedOnly && capturedDraftIsCurrent()) {
        // A normal composer send keeps its text and attachments until prompt
        // dispatch settles: success clears both (see below) and failure keeps
        // both for retry. Worktree sends already transferred both to the task.
        // Only navigation state collapses.
        messageHistory.reset();
        setExpandedInput(false);
      }

      if (isMobile && capturedDraftIsCurrent()) {
        composerRef.current?.blur();
      }

      // Local slash commands, normal mode only.
      const parsedCommand =
        inputMode === "normal" ? parseSlashCommand(primaryText) : null;
      if (parsedCommand) {
        const handled = await tryExecuteLocalSlashCommand({
          command: parsedCommand,
          currentSessionId,
          scrollToBottom,
          setTimelineDialogOpen,
          onUndoSession: async (id) => {
            await useSessionUIStore.getState().handleSlashUndo(id);
          },
          onRedoSession: async (id) => {
            await useSessionUIStore.getState().handleSlashRedo(id);
          },
          onCompactSession: async (id, argument) => {
            try {
              await sessionActions.waitForConnectionOrThrow();
              await sessionActions.compactSession(id, argument);
            } catch (error) {
              toast.error(
                getSubmitErrorMessage(error, "Failed to compact session"),
              );
            }
          },
        });
        if (handled) {
          // A consumed local command must never become a retryable failed
          // recovery that would execute it twice. Consume the exact worktree
          // generation and detach only the captured files so newer-draft
          // files survive; the snapshot is gone, so no Restore draft remains.
          if (!queuedOnly && worktreeTaskKey && worktreeFailedSendAtReceipt && worktreeCreationReceipt) {
            settleWorktreePromptForConsumedLocalCommand(
              worktreeTaskKey,
              worktreeFailedSendAtReceipt,
              worktreeAttachmentsAtSend,
              attachedFiles,
            );
          }
          // A consumed local command still clears the composer.
          if (capturedDraftIsCurrent()) {
            persistDraftImmediately(chatDraftIdentity, "");
            setMessage("");
            confirmedMentionsRef.current.clear();
          }
          return;
        }
      }

      // Conservatively flag any non-local slash input from a new draft.
      // The daemon authoritatively distinguishes registered extension
      // commands from prompts/skills for first-prompt naming; the client
      // must not derive a title from "/balance" before that resolution.
      // Prompt/skill inputs remain safe: skipping the client title lets the
      // daemon supply the same derived title after dispatch.
      const isNewDraftExtensionCommand = Boolean(
        isNewSessionSend
        && parsedCommand
        && !isLocalSlashCommand(parsedCommand.name)
      );
      let effectiveSendMessageOptions = isNewDraftExtensionCommand
        ? { ...sendMessageOptions, initialInputKind: 'extension-command' as const }
        : sendMessageOptions;

      const currentSessionDirectory =
        capturedTarget?.directory ?? currentDirectory;
      // First-prompt response-style injection follows the captured send
      // target: eligibility is read synchronously, then re-checked on the
      // same captured session after the awaited settings fetch. Selection
      // changes during the fetch never drop the captured decision; see
      // composer/DOCUMENTATION.md and resolveResponseStyleInstruction.
      const responseStyleInstruction = await resolveResponseStyleInstruction({
        newSessionDraftOpen,
        sessionId: capturedTarget?.sessionId ?? currentSessionId,
        getStoreState: () => getPiSessionStore().getState(),
      });
      if (responseStyleInstruction) {
        additionalParts.push({
          text: wrapSystemReminder(responseStyleInstruction),
          synthetic: true,
        });
      }

      if (inputMode !== "shell") {
        try {
          const expandText = useSnippetsStore.getState().expandText;
          primaryText = expandText(primaryText, currentSessionDirectory);
          for (const part of additionalParts) {
            if (!part.synthetic)
              part.text = expandText(part.text, currentSessionDirectory);
          }
        } catch (error) {
          console.warn(
            "[ChatInput] Failed to expand snippets, sending original text:",
            error,
          );
        }
      }

      // Collect all attachments for error recovery
      const allAttachments = [
        ...primaryAttachments,
        ...additionalParts.flatMap((p) => p.attachments ?? []),
      ];
      // Detach only the files this send captured: files added to a newer
      // draft while the worktree built must survive a successful dispatch.
      const composerAttachmentIds = worktreeSendAttachmentIds(
        worktreeAttachmentsAtSend,
        attachedFiles,
      );

      if (queuedOnly && capturedTarget && claimedFollowUp) {
        // Persist the uncertain-delivery attempt synchronously before the
        // send can deliver, so a reload holds instead of resending. Steer
        // kind + stable queue id as operationId; the receipt key includes
        // kind, so recovery is Check status, never a cross-kind resend.
        const attempt = useMessageQueueStore.getState().markDeliveryAttempt(capturedTarget, claimedFollowUp.id, "steer");
        if (!attempt?.streamEpoch) {
          useMessageQueueStore.getState().markSendUnconfirmed(capturedTarget, claimedFollowUp.id, "steer");
          toast.error("Follow-up status uncertain. Check status before retrying.");
          return;
        }
        effectiveSendMessageOptions = {
          ...effectiveSendMessageOptions,
          streamEpoch: attempt.streamEpoch,
        };
      }

      if (!queuedOnly && inputMode === "shell") {
        effectiveSendMessageOptions = {
          ...effectiveSendMessageOptions,
          ...(shellExcludeFromContext ? { shellExcludeFromContext: true } : {}),
        };
      }

      const sendPromise = sendMessage(
        primaryText,
        providerIdToSend ?? "",
        modelIdToSend ?? "",
        agentNameToSend,
        primaryAttachments,
        undefined,
        additionalParts.length > 0 ? additionalParts : undefined,
        variantToSend,
        inputMode,
        effectiveSendMessageOptions,
      );
      draftBranchCheckout.clearReceipt();
      if (typeof window === "undefined") {
        scrollToBottom?.();
      } else {
        window.requestAnimationFrame(() => {
          scrollToBottom?.();
        });
      }

      await sendPromise
        .then(() => {
          if (queuedOnly && capturedTarget && claimedFollowUp) {
            // Complete ONLY the captured follow-up id after confirmed
            // acceptance via the completion path (the only remover allowed
            // while claimed). Entries queued during the awaits stay for their
            // own dispatch; normal sends never clear pending entries.
            useMessageQueueStore.getState().completeQueuedSend(capturedTarget, claimedFollowUp.id);
          }
          // Prompt acceptance consumes the exact worktree task generation so
          // Background tasks does not linger with a misleading Open action.
          // Guarded: a late success never clears a newer generation.
          if (!queuedOnly && worktreeTaskKey && worktreeFailedSendAtReceipt) {
            useWorktreeCreationStore.getState().markWorktreePromptSucceeded(worktreeTaskKey, worktreeFailedSendAtReceipt);
          }
          if (!queuedOnly && composerAttachmentIds.length > 0)
            detachAttachedFiles(composerAttachmentIds);
          if (!queuedOnly && capturedDraftIsCurrent()) {
            // Clear the captured draft after acceptance. If the user typed
            // ahead in the same composer, persist that new text instead;
            // switching sessions must not clear the newly visible draft.
            const sentDraftKey = chatDraftIdentity
              ? getChatDraftIdentityKey(chatDraftIdentity)
              : "";
            const liveDraftIdentity = currentChatDraftIdentityRef.current;
            const liveDraftKey = liveDraftIdentity
              ? getChatDraftIdentityKey(liveDraftIdentity)
              : "";
            const currentInput =
              composerRef.current?.getValue() ?? messageRef.current;
            const composerStillHasSentText =
              !currentInput || currentInput === inputSnapshot.message;
            if (sentDraftKey === liveDraftKey) {
              persistDraftImmediately(
                chatDraftIdentity,
                composerStillHasSentText ? "" : currentInput,
              );
              if (composerStillHasSentText) {
                setMessage("");
                confirmedMentionsRef.current.clear();
                messageHistory.reset();
              }
              // Remount-safe clear: the sending instance may already have
              // unmounted mid-send (busy flip swapped the transcript
              // branch), making its setMessage above a no-op on a dead
              // instance. Publish after persisting the cleared draft so the
              // instance currently owning this draft key finishes the clear.
              // Success only — the failure path publishes nothing and keeps
              // the text (and attachments) for retry. Consumers clear only
              // on exact text match, so type-ahead is never wiped.
              useInputStore.getState().publishSentDraftClear(sentDraftKey, inputSnapshot.message);
            } else {
              persistDraftImmediately(chatDraftIdentity, "");
            }
          }
        })
        .catch((error: unknown) => {
          if (queuedOnly && capturedTarget && claimedFollowUp) {
            if (isQueuedSendUnconfirmedError(error)) {
              // Uncertain delivery: retain the persisted attempt and hold.
              // No cross-kind resend — recovery is Check status.
              useMessageQueueStore.getState().markSendUnconfirmed(capturedTarget, claimedFollowUp.id, "steer");
              console.warn("Follow-up send unconfirmed:", error);
              toast.error("Follow-up status uncertain. Check status before retrying.");
              return;
            }
            // Confirmed rejection: clear the attempt, persist a fixed failure
            // label. No retry-loop; an explicit Steer may still claim it.
            // Fall through for the specific user-facing toast below.
            useMessageQueueStore.getState().markSendFailed(capturedTarget, claimedFollowUp.id);
          }
          const rawMessage =
            error instanceof Error
              ? error.message
              : typeof error === "string"
                ? error
                : String(error ?? "");
          const normalized = rawMessage.toLowerCase();

          console.error("Message send failed:", rawMessage || error);

          // Post-receipt worktree prompt failure: transition the same task
          // entry into failed-send recovery with its snapshot intact, without
          // relying on the submitted draft still being current. Guarded to
          // the exact generation; a late failure never overwrites a newer one.
          if (!queuedOnly && worktreeTaskKey && worktreeFailedSendAtReceipt && worktreeCreationReceipt) {
            const failureMessage = rawMessage || 'Prompt failed to send.';
            useWorktreeCreationStore.getState().markWorktreePromptFailed(worktreeTaskKey, worktreeFailedSendAtReceipt, failureMessage);
            toast.error('Prompt failed to send', {
              description: 'Your prompt was kept in Background tasks. Use Restore draft to retry.',
            });
            return;
          }

          const currentInput =
            composerRef.current?.getValue() ?? messageRef.current;
          if (
            submittedDraftIsCurrent() &&
            inputSnapshot.message &&
            (!currentInput || currentInput === inputSnapshot.message)
          ) {
            // Restore the captured mentions: the ref was cleared before the
            // worktree await, so the live ref no longer holds this send's
            // mentions. Matches the worktree-creation failure path.
            if (confirmedMentionsAtSend) {
              confirmedMentionsRef.current = confirmedMentionsAtSend;
            }
            setMessage(inputSnapshot.message);
            writeChatDraft(
              chatDraftIdentity,
              inputSnapshot.message,
              confirmedMentionsAtSend ?? confirmedMentionsRef.current,
            );
          }
          // Legacy worktree failure recovery restores detached cards without
          // overwriting a newer draft: only missing captured ids are
          // appended, and only while the submitted draft is still current.
          // Transactional: overflow leaves state untouched with actionable copy.
          if (submittedDraftIsCurrent() && worktreeAttachmentsAtSend) {
            const restored = useInputStore.getState().restoreAttachmentsForRetry(worktreeAttachmentsAtSend);
            if (!restored.ok) {
              const copy = describeWorktreeAttachmentLimit({
                limit: restored.limit,
                currentCount: restored.currentCount,
                missingCount: restored.missingCount,
              });
              toast.error(copy.title, { description: copy.description });
            }
          }

          // A sandboxed project's refusals (sandbox cannot start, or the
          // session is finishing a turn before a switch) say why.
          const failedSessionId = capturedTarget?.sessionId ?? currentSessionId;
          const failedRecord = failedSessionId
            ? getPiSessionStore().getState().catalog.byId.get(failedSessionId)
            : undefined;
          const sandboxCopy = describeSandboxSendError(error, {
            sandboxed: failedRecord?.sandboxed === true,
            pendingSwitch: failedRecord?.pendingSwitch,
          });
          if (sandboxCopy) {
            toast.error("Message not sent", { description: sandboxCopy });
            return;
          }

          const isSoftNetworkError =
            normalized.includes("timeout") ||
            normalized.includes("timed out") ||
            normalized.includes("may still be processing") ||
            normalized.includes("being processed") ||
            normalized.includes("failed to fetch") ||
            normalized.includes("networkerror") ||
            normalized.includes("network error") ||
            normalized.includes("gateway timeout") ||
            normalized === "failed to send message";

          if (
            normalized.includes("payload too large") ||
            normalized.includes("413") ||
            normalized.includes("entity too large")
          ) {
            toast.error(
              "Attachments are too large to send. Please try reducing the number or size of images.",
            );
            return;
          }

          if (isSoftNetworkError) {
            if (allAttachments.length > 0)
              toast.error(
                "Failed to send attachments. Try fewer files or smaller images.",
              );
            return;
          }

          if (normalized.includes("runtime changed")) {
            toast.error(
              "Message failed to send. Attachments remain available.",
            );
            return;
          }

          toast.error(
            rawMessage ||
              "Message failed to send. Attachments remain available.",
          );
        });
    } finally {
      if (
        isNewSessionSend
        && useSessionUIStore.getState().sendingNewSessionDraftId === draftAtSend.id
      ) {
        useSessionUIStore.getState().setSendingNewSessionDraftId(null);
      }
    }
    } finally {
      // Release the shared claim: success already removed the captured entry
      // (clear is a no-op then); failure and early returns keep the entry
      // visible for an explicit retry while unblocking other dispatches.
      if (queuedOnly && capturedTarget && claimedFollowUp) {
        useMessageQueueStore.getState().clearSending(capturedTarget, claimedFollowUp.id);
      }
    }

    if (!isMobile) {
      composerRef.current?.focus();
    }
  };

  // Update ref with latest handleSubmit on every render
  handleSubmitRef.current = handleSubmit;

  // Primary action for send/queue button — respects selected follow-up behavior
  const handlePrimaryAction = React.useCallback(() => {
    const inputSnapshot = getCurrentInputSnapshot();
    const canQueue =
      inputMode === "normal" &&
      inputSnapshot.hasContent &&
      currentSessionId &&
      sessionPhase !== "idle";
    if ((followUpBehavior === "queue" || runningCommand) && canQueue) {
      void handleQueueMessage();
    } else if (followUpBehavior === "steer" && canQueue) {
      void handleSubmitRef.current({ delivery: "steer" });
    } else {
      void handleSubmitRef.current();
    }
  }, [
    inputMode,
    getCurrentInputSnapshot,
    currentSessionId,
    sessionPhase,
    runningCommand,
    followUpBehavior,
    handleQueueMessage,
  ]);

  const updateAutocompleteState = React.useCallback(
    (
      value: string,
      cursorPosition: number,
      inputSource: FileMentionAutocompleteInputSource = "manual",
      insertedText?: string,
    ) => {
      const trigger = resolveAutocompleteTrigger(value, cursorPosition, {
        inputMode,
        inputSource,
        insertedText,
      });
      setOpenAutocomplete(trigger?.kind ?? null);
      setAutocompleteQuery(trigger?.query ?? "");
    },
    [inputMode],
  );

  // Shared composer focus helper for starter insertion. Keeps the
  // text-and-selection transaction in one place.
  const focusComposerAt = React.useCallback((caret: number) => {
    const focusEditor = () => {
      try {
        composerRef.current?.focus({ preventScroll: true });
      } catch {
        composerRef.current?.focus();
      }
      composerRef.current?.setSelection(caret);
    };
    requestAnimationFrame(() => {
      focusEditor();
      requestAnimationFrame(focusEditor);
    });
    setTimeout(focusEditor, 60);
  }, []);

  // Pinned prompt starters insert `/name ` for editing (never submit
  // immediately, never expand in PiChamber). Pi expands natively on send.
  // Preserves attachments and draft config; focuses the composer with the
  // caret after the trailing space so `$1`/`$@`/args can be typed.
  const insertStarterPrompt = React.useCallback(
    (promptName: string) => {
      const clean = promptName.trim();
      if (!clean) return;
      const prefix = `/${clean} `;
      const editor = composerRef.current;
      const current = editor?.getValue() ?? messageRef.current ?? "";
      // If the composer already holds text, prepend the prompt command so
      // existing draft text becomes trailing arguments; otherwise just the
      // command. One text-and-selection transaction where supported.
      const nextValue = current.trim().length > 0 ? `${prefix}${current.replace(/^\s+/, "")}` : prefix;
      const caret = prefix.length;
      if (editor) {
        try {
          editor.replaceRange(0, current.length, nextValue, caret);
        } catch {
          setMessage(nextValue);
          requestAnimationFrame(() => editor.setSelection(caret));
        }
      } else {
        setMessage(nextValue);
      }
      updateAutocompleteState(nextValue, caret, "manual", prefix);
      closeAutocomplete();
      focusComposerAt(caret);
    },
    [closeAutocomplete, focusComposerAt, setMessage, updateAutocompleteState],
  );

  // Built-in text starters insert literal prompt text for editing (never
  // submit immediately). Preserves attachments and draft config; focuses the
  // composer at the end of the inserted text (or before existing draft text
  // when prepending so the draft becomes trailing context).
  const insertStarterText = React.useCallback(
    (text: string) => {
      const clean = text.trim();
      if (!clean) return;
      const editor = composerRef.current;
      const current = editor?.getValue() ?? messageRef.current ?? "";
      const hasExisting = current.trim().length > 0;
      const nextValue = hasExisting
        ? `${clean} ${current.replace(/^\s+/, "")}`
        : clean;
      const caret = hasExisting ? clean.length + 1 : clean.length;
      if (editor) {
        try {
          editor.replaceRange(0, current.length, nextValue, caret);
        } catch {
          setMessage(nextValue);
          requestAnimationFrame(() => editor.setSelection(caret));
        }
      } else {
        setMessage(nextValue);
      }
      updateAutocompleteState(nextValue, caret, "manual");
      closeAutocomplete();
      focusComposerAt(caret);
    },
    [closeAutocomplete, focusComposerAt, setMessage, updateAutocompleteState],
  );

  // Starter chips rendered outside this component (welcome screen) request
  // insertion via the input store; consume here so focus/caret stay with the
  // mounted composer.
  React.useEffect(() => {
    if (pendingStarterInsert == null) return;
    const pending = useInputStore.getState().consumePendingStarterInsert();
    if (!pending) return;
    if ("text" in pending) insertStarterText(pending.text);
    else insertStarterPrompt(pending.name);
  }, [pendingStarterInsert, insertStarterPrompt, insertStarterText]);

  const handleKeyDown = useComposerKeyNavigation({
    inputMode,
    setInputMode,
    shellExcludeFromContext,
    setShellExcludeFromContext,
    message,
    setMessage,
    openAutocomplete,
    commandRef,
    snippetRef,
    mentionRef,
    composerRef,
    messageHistory,
    updateAutocompleteState,
    isMobile,
    hasContent,
    currentSessionId,
    sessionPhase,
    commandRunning: Boolean(runningCommand),
    followUpBehavior,
    handleSubmit,
    handleQueueMessage,
  });

  // Focus mode places the open picker at the caret; elsewhere each picker
  // anchors to the composer itself.
  const {
    position: autocompleteOverlayPosition,
    update: updateAutocompleteOverlayPosition,
  } = useAutocompletePosition({
    enabled: isDesktopExpanded,
    openAutocomplete,
    message,
    editorRef: composerRef,
    containerRef: dropZoneRef,
  });

  const startAbortIndicator = React.useCallback(() => {
    if (abortTimeoutRef.current) {
      clearTimeout(abortTimeoutRef.current);
      abortTimeoutRef.current = null;
    }

    setShowAbortStatus(true);

    abortTimeoutRef.current = setTimeout(() => {
      setShowAbortStatus(false);
      abortTimeoutRef.current = null;
    }, 1800);
  }, []);

  const handleAbort = React.useCallback(() => {
    clearAbortPrompt();
    startAbortIndicator();

    void abortCurrentOperation(currentSessionId || undefined);
  }, [
    abortCurrentOperation,
    clearAbortPrompt,
    currentSessionId,
    startAbortIndicator,
  ]);

  const insertTextAtSelection = React.useCallback(
    (
      text: string,
      inputSource: FileMentionAutocompleteInputSource = "manual",
    ) => {
      if (!text) {
        return;
      }

      const editor = composerRef.current;
      if (!editor) {
        // The editor may be temporarily unavailable during a surface remount;
        // append to the state it will be seeded from.
        const nextValue = message + text;
        setMessage(nextValue);
        updateAutocompleteState(nextValue, nextValue.length, inputSource, text);
        return;
      }

      const { start, end } = editor.getSelection();
      const nextValue = `${message.substring(0, start)}${text}${message.substring(end)}`;
      const cursorPosition = start + text.length;

      // One dispatch places both the text and the caret, so there is no
      // frame where the caret sits at a stale offset.
      editor.insertText(text);
      updateAutocompleteState(nextValue, cursorPosition, inputSource, text);
    },
    [message, updateAutocompleteState],
  );

  const handleStartDictation = React.useCallback(() => {
    const fallback = messageRef.current.length;
    dictationSelectionRef.current = composerRef.current?.getSelection() ?? {
      start: fallback,
      end: fallback,
    };
    closeAutocomplete();
    void dictation.start().catch(() => {});
  }, [closeAutocomplete, dictation]);

  const handleFinishDictation = React.useCallback(() => {
    void dictation
      .finish()
      .then((transcript) => {
        const current = messageRef.current;
        const snapshot = dictationSelectionRef.current;
        const start = Math.min(Math.max(0, snapshot.start), current.length);
        const end = Math.min(Math.max(start, snapshot.end), current.length);
        const insertion = withInlineInsertionBoundaries(
          transcript.trim(),
          current.slice(0, start),
          current.slice(end),
        );
        if (!insertion) return;
        const editor = composerRef.current;
        if (editor) {
          editor.replaceRange(start, end, insertion, start + insertion.length);
          editor.focus({ preventScroll: true });
        } else {
          const next = `${current.slice(0, start)}${insertion}${current.slice(end)}`;
          setMessage(next);
          updateAutocompleteState(
            next,
            start + insertion.length,
            "manual",
            insertion,
          );
        }
      })
      .catch(() => {});
  }, [dictation, updateAutocompleteState]);

  React.useEffect(() => {
    if (
      dictation.state !== "error" ||
      !dictation.error ||
      dictationErrorRef.current === dictation.error
    )
      return;
    dictationErrorRef.current = dictation.error;
    toast.error(dictation.error);
  }, [dictation.error, dictation.state]);

  const clearFileMentionPasteSuppression = React.useCallback(() => {
    suppressNextFileMentionPasteRef.current = false;
    if (suppressNextFileMentionPasteTimeoutRef.current) {
      clearTimeout(suppressNextFileMentionPasteTimeoutRef.current);
      suppressNextFileMentionPasteTimeoutRef.current = null;
    }
  }, []);

  const markFileMentionPasteSuppression = React.useCallback(() => {
    suppressNextFileMentionPasteRef.current = true;
    if (suppressNextFileMentionPasteTimeoutRef.current) {
      clearTimeout(suppressNextFileMentionPasteTimeoutRef.current);
    }
    suppressNextFileMentionPasteTimeoutRef.current = setTimeout(() => {
      suppressNextFileMentionPasteRef.current = false;
      suppressNextFileMentionPasteTimeoutRef.current = null;
    }, 700);
  }, []);

  const handleComposerChange = ({
    value,
    selection,
    fromPaste,
    insertedText,
  }: ComposerChange) => {
    const pastedInsertedText = fromPaste ? insertedText : "";
    const isPasteInput =
      pastedInsertedText.includes("@") ||
      suppressNextFileMentionPasteRef.current;
    if (suppressNextFileMentionPasteRef.current) {
      clearFileMentionPasteSuppression();
    }
    const inputSource: FileMentionAutocompleteInputSource = isPasteInput
      ? "paste"
      : "manual";

    // In shell mode a second leading `!` (`!!`) excludes the command from
    // the model context and is consumed the same way.
    if (inputMode === "shell" && !shellExcludeFromContext && value.startsWith("!")) {
      const shellCommand = value.slice(1);
      const nextCursor = Math.max(0, selection.start - 1);
      setShellExcludeFromContext(true);
      setMessage(shellCommand);
      const editor = composerRef.current;
      if (editor && editor.getValue() !== shellCommand) {
        editor.replaceRange(0, 1, "", nextCursor);
      } else {
        requestAnimationFrame(() =>
          composerRef.current?.setSelection(nextCursor),
        );
      }
      return;
    }

    // A leading `!` switches the composer into shell mode and is consumed.
    if (inputMode === "normal" && value.startsWith("!")) {
      const shellCommand = value.slice(1);
      const nextCursor = Math.max(0, selection.start - 1);
      setInputMode("shell");
      setMessage(shellCommand);
      closeAutocomplete();
      // `setMessage` bails out when `shellCommand` equals the current
      // message (typing a lone `!` into an empty composer). The
      // controlled editor only syncs on value change, so the `!` would
      // stay visible with the caret moved before it. Remove it
      // imperatively in one text+caret transaction.
      const editor = composerRef.current;
      if (editor && editor.getValue() !== shellCommand) {
        editor.replaceRange(0, 1, "", nextCursor);
        closeAutocomplete();
      } else {
        requestAnimationFrame(() =>
          composerRef.current?.setSelection(nextCursor),
        );
      }
      return;
    }

    setMessage(value);
    updateAutocompleteState(
      value,
      selection.start,
      inputSource,
      pastedInsertedText,
    );
  };

  React.useEffect(() => {
    return () => {
      clearFileMentionPasteSuppression();
    };
  }, [clearFileMentionPasteSuppression]);

  const handlePaste = useComposerPaste({
    inputMode,
    enabled: Boolean(currentSessionId || newSessionDraftOpen),
    composerRef,
    message,
    setMessage,
    insertTextAtSelection,
    updateAutocompleteState,
    markFileMentionPasteSuppression,
    attachedFiles,
    addAttachedFile,
  });

  // Mention paths are shown relative to the project the chat searches.
  const toMentionPath = React.useCallback(
    (absolutePath: string) =>
      toProjectRelativeMentionPath(absolutePath, chatSearchDirectory || ""),
    [chatSearchDirectory],
  );

  const {
    handleFileSelect,
    handleSnippetSelect,
    handleCommandSelect,
  } = useComposerAutocompleteHandlers({
    composerRef,
    message,
    setMessage,
    updateAutocompleteState,
    closeAutocomplete,
    confirmedMentionsRef,
    toMentionPath,
  });

  React.useEffect(() => {
    if (currentSessionId && composerRef.current && !isMobile) {
      composerRef.current.focus();
    }
  }, [currentSessionId, isMobile]);

  React.useEffect(() => {
    if (!isMobile) {
      setMobileControlsPanel(null);
    }
  }, [isMobile]);

  React.useEffect(() => {
    if (abortPromptSessionId && abortPromptSessionId !== currentSessionId) {
      clearAbortPrompt();
    }
  }, [abortPromptSessionId, currentSessionId, clearAbortPrompt]);

  React.useEffect(() => {
    canAcceptDropRef.current = Boolean(currentSessionId || newSessionDraftOpen);
  }, [currentSessionId, newSessionDraftOpen]);

  const {
    isDragging,
    isInternalDrag,
    handleDragEnter,
    handleDragOver,
    handleDragLeave,
    handleDragEnd,
    handleDrop,
    handleDropCapture,
  } = useComposerDrop({
    enabled: Boolean(currentSessionId || newSessionDraftOpen),
    composerRef,
    messageRef,
    cursorPosRef,
    confirmedMentionsRef,
    setMessage,
    addAttachedFile,
  });

  const fileInputRef = React.useRef<HTMLInputElement>(null);

  const attachFiles = React.useCallback(
    async (files: FileList | File[]) => {
      const list = Array.isArray(files) ? files : Array.from(files);
      const results = await Promise.all(
        list.map(async (file) => {
          try {
            return await addAttachedFile(file);
          } catch (error) {
            console.error("File attach failed", error);
            return false;
          }
        }),
      );
      if (list.length > 0 && !results.some(Boolean)) {
        toast.error("Failed to attach file");
      }
    },
    [addAttachedFile],
  );

  const handlePickLocalFiles = React.useCallback(() => {
    // Same authoritative gate as the footer/overlay attach triggers: never
    // open the OS picker when the composer cannot accept input.
    if (isAttachmentDisabled) {
      return;
    }
    fileInputRef.current?.click();
  }, [isAttachmentDisabled]);

  // Composer "Link issue / pull request" (desktop attach menu). Same gate:
  // linking inserts composer text, so it needs an accepting composer.
  const [githubLinkOpen, setGithubLinkOpen] = React.useState(false);
  const handleLinkGitHub = React.useCallback(() => {
    if (isAttachmentDisabled) {
      return;
    }
    setGithubLinkOpen(true);
  }, [isAttachmentDisabled]);

  const handleLocalFileSelect = React.useCallback(
    async (event: React.ChangeEvent<HTMLInputElement>) => {
      const files = event.target.files;
      if (!files) return;
      await attachFiles(files);
      event.target.value = "";
    },
    [attachFiles],
  );

  const footerGapClass = "gap-x-1.5 gap-y-0";
  const composerStatusExtrasEnabled = true;
  const showDraftTargetSelectors =
    (newSessionDraftOpen || Boolean(currentSessionId)) && !isMiniChatSurface;

  // Which project and directory a new session will target.
  const {
    projects: draftProjects,
    selectedDraftProject,
    selectedDraftBranchLabel,
    selectedBranchName,
    draftBranchItems,
    isDiscoveringDraftBranches,
    shouldShowDraftBranchSelector,
    worktreeMode,
    handleDraftProjectChange,
    handleDraftBranchChange,
    handleWorktreeModeChange,
  } = useDraftTarget(showDraftTargetSelectors);

  const showComposerTargetRow = Boolean(
    showDraftTargetSelectors &&
    selectedDraftProject &&
    (newSessionDraftOpen || shouldShowDraftBranchSelector),
  );
  const hasPendingChanges = React.useMemo(() => {
    if (isMiniChatSurface) {
      return false;
    }
    if (isGitRepo !== true || !currentGitStatus || currentGitStatus.isClean) {
      return false;
    }
    return (
      extractGitChangedFiles(
        currentGitStatus.files,
        currentGitStatus.diffStats,
        currentDirectory,
      ).length > 0
    );
  }, [currentDirectory, currentGitStatus, isGitRepo, isMiniChatSurface]);
  const pendingChangesBar =
    composerStatusExtrasEnabled && hasPendingChanges ? (
      <PendingChangesBar align={showComposerTargetRow ? "end" : "start"} />
    ) : null;

  // Mobile keeps one full composer mounted. The shell only owns platform
  // focus/keyboard corrections and overlay hand-offs.
  const mobileShell = useMobileComposerShell({
    isMobile,
    editorRef: composerRef,
    formRef: composerFormRef,
    controlsPanelOpen: Boolean(mobileControlsPanel),
    // The mobile attach button opens the shared native picker directly, so
    // there is no attachment overlay to track for keyboard restoration.
    attachMenuOpen: false,
  });
  const mobileTextareaFocused = mobileShell.focused;

  // Reset the picker search whenever a draft picker sheet opens/closes.
  React.useEffect(() => {
    setMobileDraftPickerQuery("");
  }, [mobileDraftPicker]);

  // Mobile browsers pan the visual viewport instead of resizing the layout,
  // so the composer form is pinned to it explicitly.
  useMobileViewportPin({
    isMobile,
    isFullscreen: isMobileExpanded,
    isDraftScreen: newSessionDraftOpen,
    isFocused: mobileTextareaFocused,
    formRef: composerFormRef,
    editorRef: composerRef,
  });

  // On phones the send button keeps the same inset from the right and bottom
  // edges as the text and attach button keep from the left (about 13px),
  // instead of crowding into the rounded corner.
  const footerPaddingClass = isMobile
    ? "pl-1.5 pr-3 pt-1.5 pb-3"
    : isInlineComposer
      ? "px-1.5 py-1"
      : "px-3 py-2";
  const buttonSizeClass = isMobile ? "h-8 w-8" : "h-6 w-6";
  const sendIconSizeClass = isMobile ? "h-4 w-4" : "h-4 w-4";
  const stopIconSizeClass = isMobile ? "h-6 w-6" : "h-5 w-5";
  const iconSizeClass = isMobile ? "h-[18px] w-[18px]" : "h-[18px] w-[18px]";

  const iconButtonBaseClass =
    "flex cursor-pointer items-center justify-center text-foreground transition-none outline-none focus:outline-none flex-shrink-0 disabled:cursor-not-allowed";
  const footerIconButtonClass = cn(iconButtonBaseClass, buttonSizeClass);
  React.useEffect(() => {
    const pendingAbortBanner =
      Boolean(abortPromptSessionId) &&
      abortPromptSessionId === currentSessionId;
    if (!prevWasAbortedRef.current && pendingAbortBanner && !showAbortStatus) {
      startAbortIndicator();
      if (currentSessionId) {
        acknowledgeSessionAbort(currentSessionId);
      }
    }
    prevWasAbortedRef.current = pendingAbortBanner;
  }, [
    abortPromptSessionId,
    acknowledgeSessionAbort,
    currentSessionId,
    showAbortStatus,
    startAbortIndicator,
  ]);

  React.useEffect(() => {
    return () => {
      if (abortTimeoutRef.current) {
        clearTimeout(abortTimeoutRef.current);
        abortTimeoutRef.current = null;
      }
    };
  }, []);

  return (
    <>
      <form
        ref={composerFormRef}
        onSubmit={(e) => {
          e.preventDefault();
          handlePrimaryAction();
        }}
        className={cn(
          "relative w-full pt-0 pb-4",
          isDesktopExpanded && "flex h-full min-h-0 flex-col pt-4",
          isMobileExpanded && "flex h-full min-h-0 flex-col pt-2",
          isMobile && "bottom-safe-area oc-mobile-composer",
        )}
        style={
          isMobile && inputBarOffset > 0
            ? { marginBottom: `${inputBarOffset}px` }
            : undefined
        }
      >
        <div
          className={cn(
            "chat-input-column relative overflow-visible",
            isComposerExpanded && "flex flex-1 min-h-0 flex-col",
          )}
        >
          <QueuedMessageChips
            onEditMessage={handleQueuedMessageEdit}
            onSendMessage={handleQueuedMessageSend}
          />
          <RevertedMessageDock
            sessionId={currentSessionId}
            directory={currentSessionDirectoryForSync ?? currentDirectory}
          />
          <MemoStatusRow
            showAbortStatus={showAbortStatus}
            showAssistantStatus={false}
            showTodos={composerStatusExtrasEnabled}
            leftAccessory={
              showComposerTargetRow || newSessionDraftOpen || !pendingChangesBar
                ? null
                : pendingChangesBar
            }
          />
          {!isMobileForDraft &&
          showDraftTargetSelectors &&
          selectedDraftProject &&
          (newSessionDraftOpen || shouldShowDraftBranchSelector) ? (
            <div
              inert={isComposerLocked || undefined}
              className={cn(
                isComposerLocked && "pointer-events-none opacity-60",
              )}
              data-composer-target-row="true"
            >
              <DraftTargetSelectors
                projects={draftProjects}
                selectedProject={selectedDraftProject}
                selectedBranchName={selectedBranchName}
                selectedBranchLabel={selectedDraftBranchLabel}
                branchOptions={draftBranchItems}
                branchInteractive={newSessionDraftOpen}
                branchLoading={isDiscoveringDraftBranches}
                // An existing session's branch is already in the header; the
                // row keeps only the pending-changes summary.
                showBranchSelector={shouldShowDraftBranchSelector && newSessionDraftOpen}
                showProjectSelector={newSessionDraftOpen}
                showWorktreeSelector={
                  newSessionDraftOpen && shouldShowDraftBranchSelector
                }
                worktreeMode={worktreeMode}
                endAccessory={pendingChangesBar}
                onProjectChange={handleDraftProjectChange}
                onBranchChange={handleDraftBranchChange}
                onWorktreeModeChange={handleWorktreeModeChange}
                theme={currentTheme}
              />
            </div>
          ) : null}
          {isMobileForDraft &&
          showDraftTargetSelectors &&
          selectedDraftProject &&
          (newSessionDraftOpen || shouldShowDraftBranchSelector) ? (
            <div
              inert={isComposerLocked || undefined}
              className={cn(
                isComposerLocked && "pointer-events-none opacity-60",
              )}
            >
              <MobileDraftTargetTriggers
                selectedProject={selectedDraftProject}
                selectedBranchName={selectedBranchName}
                selectedBranchLabel={selectedDraftBranchLabel}
                branchInteractive={newSessionDraftOpen}
                showBranchSelector={shouldShowDraftBranchSelector}
                showProjectSelector={newSessionDraftOpen}
                showWorktreeSelector={
                  newSessionDraftOpen && shouldShowDraftBranchSelector
                }
                worktreeMode={worktreeMode}
                onWorktreeModeChange={handleWorktreeModeChange}
                endAccessory={pendingChangesBar}
                theme={currentTheme}
                onOpenPicker={setMobileDraftPicker}
              />
            </div>
          ) : null}
          {/* Below the folder, branch and changes row, right above the card. */}
          {showExtensionStatus ? (
            <ExtensionStatusStrip sessionId={currentSessionId} />
          ) : null}
          <div
            className={cn(
              !isMobile && "contents",
              isMobile && "relative",
              isMobileExpanded && "flex min-h-0 flex-1 flex-col",
            )}
          >
            <>
              <div
                className={cn(
                  "flex flex-col relative overflow-visible",
                  isComposerExpanded && "flex-1 min-h-0",
                  isDesktopStackedComposer &&
                    !isComposerExpanded &&
                    "min-h-[6rem]",
                  // No border: the fill and shadow set it off from the page.
                  "shadow-[0_0_0_1px_rgb(0_0_0_/_0.03),0_6px_20px_-6px_rgb(0_0_0_/_0.16)]",
                  "focus-within:ring-1",
                  inputMode === "shell"
                    ? "focus-within:ring-[color:color-mix(in_srgb,var(--status-info)_45%,transparent)]"
                    : "focus-within:ring-primary/30",
                )}
                style={{
                  borderRadius: chatInputRadius,
                  // The input-area surface: lighter than the page in light
                  // themes, a step up from it in dark ones.
                  backgroundColor: "var(--surface-elevated)",
                }}
                ref={dropZoneRef}
                data-composer-card="true"
                onDropCapture={handleDropCapture}
                onDragEnter={handleDragEnter}
                onDragOver={handleDragOver}
                onDragLeave={handleDragLeave}
                onDrop={handleDrop}
                onDragEnd={handleDragEnd}
              >
                {isDragging && (
                  <ComposerDragOverlay
                    isInternalDrag={isInternalDrag}
                    iconButtonBaseClass={iconButtonBaseClass}
                    iconSizeClass={iconSizeClass}
                    radius={chatInputRadius}
                    isAttachmentDisabled={isAttachmentDisabled}
                    onPickLocalFiles={handlePickLocalFiles}
                  />
                )}
                {isSendingNewSession && (
                  <span
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-0 z-20 overflow-hidden"
                    style={{ borderRadius: chatInputRadius }}
                  >
                    <span className="attachment-upload-shimmer absolute inset-y-0 left-0 w-1/3 bg-gradient-to-r from-transparent via-foreground/10 to-transparent" />
                  </span>
                )}

                <ComposerAutocompletePopups
                  open={openAutocomplete}
                  query={autocompleteQuery}
                  overlayPosition={
                    isDesktopExpanded ? autocompleteOverlayPosition : null
                  }
                  commandRef={commandRef}
                  snippetRef={snippetRef}
                  mentionRef={mentionRef}
                  onCommandSelect={handleCommandSelect}
                  onSnippetSelect={handleSnippetSelect}
                  onFileSelect={handleFileSelect}
                  onClose={closeAutocomplete}
                  onCommandComboboxStateChange={setCommandComboboxState}
                />
                <ComposerFooter
                  isMobile={isMobile}
                  isInline={isInlineComposer}
                  alignToolsEnd={composerVisualLines > 1}
                  sessionId={currentSessionId}
                  directory={currentSessionDirectoryForSync ?? currentDirectory}
                  newSessionDraftOpen={newSessionDraftOpen}
                  messageLength={message.length}
                  // A shell command runs without the model, so its picker steps aside.
                  leadingExtra={
                    inputMode !== "shell" && (isDesktopStackedComposer || isMobile) ? (
                      <MemoModelControls
                        // Phones with a plugin button beside Send let the model and
                        // thinking labels shrink to fit instead of being clipped.
                        keepLabels={!(isMobile && hasComposerToggles)}
                        className={isMobile && hasComposerToggles ? "min-w-0" : "w-max shrink-0"}
                        mobilePanel={isMobile ? mobileControlsPanel : undefined}
                        onMobilePanelChange={
                          isMobile ? setMobileControlsPanel : undefined
                        }
                      />
                    ) : null
                  }
                  pluginToggles={
                    inputMode !== "shell" && (isDesktopStackedComposer || isMobile) ? (
                      <ComposerPluginToggles
                        directory={currentSessionDirectoryForSync ?? currentDirectory}
                        target={pluginToggleTarget}
                        isMobile={isMobile}
                        className={cn(isSendingNewSession && "pointer-events-none opacity-60")}
                        iconButtonClassName={footerIconButtonClass}
                        iconClassName={iconSizeClass}
                      />
                    ) : null
                  }
                  trailingExtra={
                    dictationActive ? null : (
                      <ComposerVoiceButton
                        available={dictation.available}
                        disabled={
                          (!currentSessionId && !newSessionDraftOpen) ||
                          isComposerLocked
                        }
                        className={footerIconButtonClass}
                        iconClassName={iconSizeClass}
                        onStart={handleStartDictation}
                      />
                    )
                  }
                  actionsOverride={
                    dictationActive ? (
                      <ComposerVoiceActions
                        state={dictation.state}
                        elapsedSeconds={dictation.elapsedSeconds}
                        buttonClassName={footerIconButtonClass}
                        iconClassName={iconSizeClass}
                        isMobile={isMobile}
                        onCancel={dictation.cancel}
                        onDone={handleFinishDictation}
                      />
                    ) : undefined
                  }
                  radius={chatInputRadius}
                  footerPaddingClass={footerPaddingClass}
                  footerGapClass={footerGapClass}
                  footerIconButtonClass={footerIconButtonClass}
                  iconSizeClass={iconSizeClass}
                  sendIconSizeClass={sendIconSizeClass}
                  stopIconSizeClass={stopIconSizeClass}
                  canSend={canSend && !isComposerLocked}
                  isSending={isSendingNewSession}
                  isShellMode={inputMode === "shell"}
                  isAttachmentDisabled={isAttachmentDisabled}
                  disabledReason={attachmentGateMessage}
                  canAbort={canAbort}
                  hasContent={Boolean(hasContent)}
                  onOpenSettings={onOpenSettings}
                  // Desktop menu and the mobile button left of the model picker
                  // share this direct native picker. Invoking it in the click
                  // keeps the OS file/photo picker inside the user gesture on
                  // every runtime.
                  onPickLocalFiles={handlePickLocalFiles}
                  onLinkGitHub={handleLinkGitHub}
                  onPrimaryAction={handlePrimaryAction}
                  onQueueMessage={handleQueueMessage}
                  onAbort={handleAbort}
                >
                  {dictationActive ? (
                    <ComposerVoiceInput
                      state={dictation.state}
                      subscribeLevel={dictation.subscribeLevel}
                    />
                  ) : (
                    <div
                      className={cn(
                        "overflow-hidden",
                        isComposerExpanded && "flex flex-1 min-h-0 flex-col",
                      )}
                    >
                      {inputMode === "shell" ? (
                        <div
                          className={cn(
                            "flex items-center gap-1.5 typography-micro text-muted-foreground",
                            isInlineComposer ? "px-1.5 pt-1" : "px-3 pt-2",
                          )}
                          data-testid="chat-input-shell-mode"
                        >
                          <Icon name="terminal-box" className="size-3.5 shrink-0 text-foreground" />
                          <span className="font-medium text-foreground">{"Shell"}</span>
                          <span className="min-w-0 truncate">
                            {shellExcludeFromContext
                              ? "Output not sent to the model"
                              : "Output sent to the model"}
                          </span>
                          {!isMobile || hasHardwareKeyboard ? (
                            <span className="ml-auto shrink-0">{"Esc to exit"}</span>
                          ) : (
                            // Without a keyboard there is no Escape: a button leaves
                            // shell mode and keeps the typed text, like Escape does.
                            <Button
                              type="button"
                              variant="ghost"
                              size="xs"
                              onClick={() => {
                                setInputMode("normal");
                                composerRef.current?.focus();
                              }}
                              className="ml-auto h-6 shrink-0 px-2 typography-micro font-medium text-muted-foreground hover:text-foreground"
                            >
                              {"Exit shell"}
                            </Button>
                          )}
                        </div>
                      ) : null}
                      <div className="relative z-10">
                        <AttachedFilesList
                          onShowPopup={handleShowAttachmentPreview}
                          isInline={isInlineComposer}
                          isMobile={isMobile}
                        />
                      </div>
                      <div
                        className={cn(
                          "relative overflow-hidden",
                          isComposerExpanded && "flex flex-1 min-h-0 flex-col",
                        )}
                        onDragEnter={handleDragEnter}
                        onDragOver={handleDragOver}
                        onDropCapture={handleDropCapture}
                        onDrop={handleDrop}
                        onDragEnd={handleDragEnd}
                      >
                        <ComposerEditor
                          ref={composerRef}
                          viewStore={composerViewStore}
                          data-testid="chat-input"
                          value={message}
                          languageContext={languageContext}
                          onChange={handleComposerChange}
                          onKeyDown={(event) => {
                            handleKeyDown(event);
                            return event.defaultPrevented;
                          }}
                          onPaste={handlePaste}
                          onSelectionChange={(selection) => {
                            cursorPosRef.current = selection.start;
                            updateAutocompleteOverlayPosition();
                          }}
                          onVisualLineCount={(count) => {
                            setComposerVisualLines((previous) =>
                              previous === count ? previous : count,
                            );
                          }}
                          onFocus={mobileShell.onEditorFocus}
                          onBlur={mobileShell.onEditorBlur}
                          placeholder={
                            isSessionInUse
                              ? "Session is open elsewhere"
                              : currentSessionId || newSessionDraftOpen
                              ? inputMode === "shell"
                                ? shellExcludeFromContext
                                  ? "Enter shell command..."
                                  : "Enter shell command... (!! keeps it from the model)"
                                : isNewSessionStackedComposer
                                  ? "Plan, build, / for skills, @ for context"
                                  : useCompactChatPlaceholder
                                    ? "Ask anything. @ files, / commands"
                                    : "Ask anything. @ files, / commands, ! shell, # snippets"
                              : "Select or create a session to start chatting"
                          }
                          editable={
                            Boolean(currentSessionId || newSessionDraftOpen) &&
                            !isComposerLocked
                          }
                          autoCorrect={inputMode !== "shell"}
                          autoCapitalize={inputMode !== "shell" ? "sentences" : "none"}
                          spellCheck={isMobile}
                          fillContainer={isComposerExpanded}
                          maxLines={
                            isMobile
                              ? MAX_MOBILE_COMPOSER_LINES
                              : MAX_VISIBLE_COMPOSER_LINES
                          }
                          boundSelector={
                            isMobile ? "[data-composer-bound]" : undefined
                          }
                          boundGapPx={MOBILE_COMPOSER_BOUND_GAP_PX}
                          commandComboboxExpanded={commandComboboxExpanded}
                          commandComboboxListboxId={commandComboboxListboxId}
                          commandComboboxActiveOptionId={
                            commandComboboxExpanded
                              ? commandComboboxState?.activeOptionId
                              : undefined
                          }
                          className={cn(
                            "relative z-10",
                            isInlineComposer
                              ? "min-h-0 px-1.5 py-1.5"
                              : "min-h-[52px] px-3",
                            isComposerExpanded
                              ? cn(
                                  "h-full min-h-0",
                                  isMobile ? "py-2.5" : "py-4",
                                )
                              : isMobile
                                ? attachedFiles.length > 0
                                  ? "pt-1 pb-2.5"
                                  : "py-2.5"
                                : isInlineComposer
                                  ? undefined
                                  : attachedFiles.length > 0
                                    ? "pt-1.5 pb-2"
                                    : "pt-3 pb-2",
                            "typography-markdown md:typography-ui-label",
                            inputMode === "shell" && "font-mono",
                          )}
                        />
                      </div>
                    </div>
                  )}
                </ComposerFooter>
              </div>
            </>
          </div>
          {isDesktopStackedComposer || isMobile || inputMode === "shell" ? null : (
            <div
              className={cn(
                "mt-1.5 flex w-full shrink-0 items-center pl-2",
                isComposerLocked && "pointer-events-none opacity-60",
              )}
              inert={isComposerLocked || undefined}
            >
              <MemoModelControls className="w-full min-w-0" />
            </div>
          )}
        </div>
        {newSessionDraftOpen &&
        !isDesktopExpanded &&
        !isMobile &&
        !isMiniChatSurface ? (
          <DraftPresetChips
            onInsert={(starter) =>
              starter.ref.type === 'text'
                ? insertStarterText(starter.insertText)
                : insertStarterPrompt(starter.promptName)
            }
            className="chat-input-column mt-3"
          />
        ) : null}
      </form>

      {attachmentPreviewMounted ? (
        <React.Suspense fallback={null}>
          <ToolOutputDialog
            popup={attachmentPreview}
            onOpenChange={handleAttachmentPreviewOpenChange}
            isMobile={isMobile}
          />
        </React.Suspense>
      ) : null}

      {/* Single always-mounted picker input. Keeping it outside composer
            controls prevents an overlay/control remount from detaching the native
            file input while the OS picker is open. */}
      <ComposerAttachmentPickerInput
        inputRef={fileInputRef}
        onChange={handleLocalFileSelect}
      />

      <DraftBranchCheckoutDialog
        state={draftBranchCheckout.dialogState}
        onCancel={draftBranchCheckout.cancel}
        onConfirm={() => {
          void draftBranchCheckout.confirm();
        }}
      />

      {githubLinkOpen && (currentSessionDirectoryForSync ?? currentDirectory) ? (
        <React.Suspense fallback={null}>
          <GitHubLinkPicker
            directory={(currentSessionDirectoryForSync ?? currentDirectory) as string}
            open={githubLinkOpen}
            onClose={() => setGithubLinkOpen(false)}
          />
        </React.Suspense>
      ) : null}

      {/* Mobile draft target pickers: bottom sheets replacing the inline
            project/branch Selects (which desktop keeps). */}
      {isMobileForDraft && showDraftTargetSelectors && selectedDraftProject ? (
        <MobileDraftTargetSheets
          projects={draftProjects}
          selectedProject={selectedDraftProject}
          selectedBranchName={selectedBranchName}
          selectedBranchLabel={selectedDraftBranchLabel}
          branchOptions={draftBranchItems}
          branchInteractive={newSessionDraftOpen}
          branchLoading={isDiscoveringDraftBranches}
          showBranchSelector={shouldShowDraftBranchSelector}
          showProjectSelector={newSessionDraftOpen}
          showWorktreeSelector={
            newSessionDraftOpen && shouldShowDraftBranchSelector
          }
          worktreeMode={worktreeMode}
          onProjectChange={handleDraftProjectChange}
          onBranchChange={handleDraftBranchChange}
          onWorktreeModeChange={handleWorktreeModeChange}
          theme={currentTheme}
          openPicker={mobileDraftPicker}
          onOpenPickerChange={setMobileDraftPicker}
          query={mobileDraftPickerQuery}
          onQueryChange={setMobileDraftPickerQuery}
        />
      ) : null}
    </>
  );
};

ChatInputComponent.displayName = "ChatInput";

export const ChatInput = React.memo(ChatInputComponent);
