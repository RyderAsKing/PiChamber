import type { Session } from '@/lib/chat/types';
import type { PiThinkingLevel } from '@/lib/pi/types';
import type { AttachedFile } from '@/stores/types/sessionTypes';

export type { AttachedFile };

export type CapturedSendTarget = {
  runtimeKey: string;
  sessionId: string;
  directory: string;
};

export type DraftBranchCheckoutReceipt = {
  runtimeKey: string;
  directory: string;
  branch: string;
};

export type DraftBranchIntent = {
  runtimeKey: string;
  directory: string;
  branch: string;
};

export type DraftWorktreeIntent = {
  runtimeKey: string;
  projectRoot: string;
  sourceDirectory: string;
  startRef: string;
};

export type DraftWorktreeCreationReceipt = DraftWorktreeIntent & {
  path: string;
  branch: string;
};

/** The model a message goes to. Empty ids leave the session's own model. */
export type SendModel = {
  providerID: string;
  modelID: string;
  variant?: string;
};

export type SendMessageOptions = {
  attachments?: AttachedFile[];
  /** Run the text as the user's own shell command (`!cmd`) instead of prompting. */
  shell?: {
    /** `!!cmd`: the model never sees the command or its output. */
    excludeFromContext: boolean;
  };
  target?: CapturedSendTarget;
  delivery?: 'steer' | 'followUp' | 'prompt';
  /** Stable queue id for queued follow-up/steer sends. The receipt key
   *  includes delivery kind + operationId, so retries must reuse the same
   *  kind. Forwarded unchanged to the daemon acceptance registry. */
  operationId?: string;
  /** Daemon lifetime captured with a queued delivery attempt. */
  streamEpoch?: string;
  branchCheckoutReceipt?: DraftBranchCheckoutReceipt;
  worktreeCreationReceipt?: DraftWorktreeCreationReceipt;
  draftSnapshot?: NewSessionDraftState;
  initialInputKind?: 'extension-command';
};

/** What a new session starts with. */
export type NewSessionFields = {
  title?: string;
  directory?: string | null;
  model?: { providerId: string; modelId: string };
  thinking?: PiThinkingLevel;
  select?: boolean;
  /** The draft session to adopt (see `plugins/draftRuntime.ts`). */
  draftSessionId?: string;
};

export type NewSessionDraftState = {
  id: string | null;
  open: boolean;
  selectedProjectId?: string | null;
  directoryOverride: string | null;
  branchIntent?: DraftBranchIntent | null;
  worktreeIntent?: DraftWorktreeIntent | null;
  title?: string;
  initialPrompt?: string;
  targetFolderId?: string;
};

export type SessionUIState = {
  currentSessionId: string | null;
  currentSessionDirectory: string | null;
  newSessionDraft: NewSessionDraftState;
  abortPromptSessionId: string | null;
  /** The draft whose first send is in flight. Other drafts and existing sessions remain interactive. */
  sendingNewSessionDraftId: string | null;
  setSendingNewSessionDraftId: (draftId: string | null) => void;

  // Actions — UI state management
  setCurrentSession: (id: string | null, directoryHint?: string | null) => void;
  prepareForRuntimeSwitch: (apiBaseUrl?: string | null) => void;
  restoreForRuntimeSwitch: (apiBaseUrl?: string | null) => void;
  openNewSessionDraft: (
    options?: Partial<NewSessionDraftState> & {
      automatic?: boolean;
      /** Files the new draft starts with. */
      files?: File[];
    }
  ) => void;
  closeNewSessionDraft: () => void;
  setNewSessionDraftTarget: (target: {
    projectId?: string | null;
    selectedProjectId?: string | null;
    directoryOverride?: string | null;
    branchIntent?: DraftBranchIntent | null;
    worktreeIntent?: DraftWorktreeIntent | null;
  }) => void;
  clearAbortPrompt: () => void;
  armAbortPrompt: () => void;

  // Actions — Pi API operations (read domain data from sync-refs)
  sendMessage: (text: string, model: SendModel, options?: SendMessageOptions) => Promise<void>;

  createSession: (fields?: NewSessionFields) => Promise<Session | null>;
  deleteSession: (id: string) => Promise<boolean>;
  deleteSessions: (ids: string[]) => Promise<{ deletedIds: string[]; failedIds: string[] }>;
  archiveSession: (id: string) => Promise<boolean>;
  archiveSessions: (ids: string[]) => Promise<{ archivedIds: string[]; failedIds: string[] }>;
  unarchiveSession: (id: string) => Promise<boolean>;
  unarchiveSessions: (ids: string[]) => Promise<{ restoredIds: string[]; failedIds: string[] }>;
  updateSessionTitle: (sessionId: string, title: string) => Promise<void>;
  revertToMessage: (sessionId: string, messageId: string) => Promise<void>;
  restoreToMessage: (sessionId: string, messageId: string) => Promise<void>;
  forkFromMessage: (sessionId: string, messageId: string) => Promise<void>;
  handleSlashUndo: (sessionId: string) => Promise<void>;
  handleSlashRedo: (sessionId: string) => Promise<void>;

  // Data access helpers (read from sync)
  getDirectoryForSession: (sessionId: string) => string | null;
  /**
   * Replace a guessed selection directory with the authoritative one once sync
   * has indexed the session. Safe to call at any time: it only ever promotes a
   * guess, never overrides a confirmed selection.
   */
  adoptAuthoritativeSessionDirectory: (sessionId?: string) => void;
};
