/**
 * What is selected, the new-session draft and the abort prompt. Sessions,
 * messages and status live in the Pi session store.
 *
 * Pi API actions are in `session-actions`; the ones here also move the selection.
 */

import { create } from "zustand"
import { getPiSessionStore } from "@/apps/pi-session-store"
import { refreshDocuments } from "@/components/views/files/fileDocument"
import { useConfigStore } from "@/stores/useConfigStore"
import { useProjectsStore } from "@/stores/useProjectsStore"
import { useDirectoryStore } from "@/stores/useDirectoryStore"
import { useFilesViewTabsStore } from "@/stores/useFilesViewTabsStore"
import { markPendingUserSendAnimation } from "@/lib/userSendAnimation"
import { createChatDraftIdentity, getChatDraftIdentityKey } from "@/lib/chatDraftPersistence"
import { normalizePath } from "@/lib/pathNormalization"
import { getRuntimeKey } from "@/lib/runtime-switch"
import { clearSessionOutsideFileGrants } from "@/lib/outsideFileGrants"
import { markSessionViewed } from "./notification-store"
import { setActiveSession } from "./sync-context"
import * as actions from "./session-actions"
import { useInputStore } from "./input-store"
import { useSelectionStore } from "./selection-store"
import { clearLastActiveSession, persistLastActiveSession } from "./last-session-cache"
import { GLOBAL_PROJECT_ID } from "./global-session-directory"
import { findProjectForDirectory, persistDraftTarget, resolveDraftTarget } from "./draft-target"
import type { DraftBranchIntent, DraftWorktreeIntent, NewSessionDraftState, SendMessageOptions, SessionUIState } from "./session-ui-types"
import { routeMessage } from "./session-ui-message-routing"
import { DEFAULT_DRAFT, isMaterializingDraftSession, materializeOpenDraftSession } from "./session-ui-draft-helpers"

export type { SendMessageOptions, NewSessionDraftState, SessionUIState }

let newSessionDraftSequence = 0
const createNewSessionDraftId = (): string => {
  newSessionDraftSequence += 1
  return `draft-${Date.now()}-${newSessionDraftSequence}`
}

/** What was on screen per runtime, so going back to a server goes back to it. */
const leftBehind = new Map<string, Pick<SessionUIState, "currentSessionId" | "newSessionDraft"> & { directory: string | null }>()

/** The selected session, while its folder is only the one in view and not known to be its own. */
let guessedFolderSessionId: string | null = null

const catalogDirectory = (sessionId: string): string | null =>
  getPiSessionStore().getState().catalog.byId.get(sessionId)?.directory ?? null

/** A branch or worktree choice holds only for the server and folder it was made in. */
const branchIntentFor = (intent: DraftBranchIntent | null | undefined, directory: string | null) =>
  intent && intent.runtimeKey === getRuntimeKey() && normalizePath(intent.directory) === directory ? intent : null
const worktreeIntentFor = (intent: DraftWorktreeIntent | null | undefined, directory: string | null) =>
  intent && intent.runtimeKey === getRuntimeKey() && normalizePath(intent.sourceDirectory) === directory ? intent : null

const goToDirectory = (directory: string | null): void => {
  const store = useDirectoryStore.getState()
  if (directory && directory !== store.currentDirectory) store.setDirectory(directory)
}

export const useSessionUIStore = create<SessionUIState>()((set, get) => ({
  currentSessionId: null,
  currentSessionDirectory: null,
  newSessionDraft: DEFAULT_DRAFT,
  abortPromptSessionId: null,
  sendingNewSessionDraftId: null,

  setCurrentSession: (id, directoryHint) => {
    get().closeNewSessionDraft()

    const known = normalizePath(directoryHint) ?? catalogDirectory(id)
    const directory = known
      ?? getPiSessionStore().getState().directory
      ?? useDirectoryStore.getState().currentDirectory
      ?? null
    guessedFolderSessionId = known ? null : id
    set({ currentSessionId: id, currentSessionDirectory: directory })
    // A cold launch reopens this session. Going back to a draft does not erase it.
    persistLastActiveSession(getRuntimeKey(), { sessionId: id, directory: known })

    // Before React commits, so the session loads in the same tick. A guessed
    // folder is not passed on: the store would open the session there first,
    // and then look up where it really lives.
    void getPiSessionStore().select(id, known ?? undefined)

    try {
      goToDirectory(directory)
      const project = directory ? findProjectForDirectory(directory) : null
      if (project) useProjectsStore.getState().setActiveProjectIdOnly(project.id)
    } catch (error) {
      console.warn("Failed to set Pi directory for session switch:", error)
    }

    markSessionViewed(id)
    setActiveSession(directory ?? "", id)
  },

  prepareForRuntimeSwitch: (runtimeKey) => {
    const { currentSessionId, newSessionDraft } = get()
    const directory = useDirectoryStore.getState().currentDirectory || null
    leftBehind.set(runtimeKey, { currentSessionId, directory, newSessionDraft })
  },

  restoreForRuntimeSwitch: (runtimeKey) => {
    const { currentSessionId = null, directory = null, newSessionDraft = DEFAULT_DRAFT } = leftBehind.get(runtimeKey) ?? {}
    if (directory) useDirectoryStore.getState().setDirectory(directory)
    guessedFolderSessionId = null
    set({
      currentSessionId,
      currentSessionDirectory: currentSessionId ? directory : null,
      newSessionDraft: currentSessionId ? DEFAULT_DRAFT : newSessionDraft,
      abortPromptSessionId: null,
      sendingNewSessionDraftId: null,
    })
    setActiveSession(currentSessionId ? directory ?? getPiSessionStore().getState().directory ?? "" : "", currentSessionId ?? "")
  },

  openNewSessionDraft: (options = {}) => {
    // A draft the user opened is what the next cold launch should show. One
    // opened because nothing was selected must leave the last session alone:
    // at boot it races the restore of exactly that session.
    if (!options.automatic) clearLastActiveSession(getRuntimeKey())

    const { projectId, directory, activateProject } = resolveDraftTarget(options)
    persistDraftTarget({ projectId, directory })
    if (activateProject && projectId) useProjectsStore.getState().setActiveProjectIdOnly(projectId)

    set({
      newSessionDraft: {
        id: createNewSessionDraftId(),
        open: true,
        selectedProjectId: projectId,
        directoryOverride: directory,
        branchIntent: branchIntentFor(options.branchIntent, directory),
        worktreeIntent: worktreeIntentFor(options.worktreeIntent, directory),
        title: options.title,
        initialPrompt: options.initialPrompt,
        automatic: options.automatic,
      },
      currentSessionId: null,
      currentSessionDirectory: null,
    })
    if (options.initialPrompt) useInputStore.getState().setPendingInputText(options.initialPrompt)

    // Providers and the default model belong to the project. A worktree's own
    // list may lack some, which would pick the wrong default model.
    const project = useProjectsStore.getState().projects.find(({ id }) => id === projectId)
    void useConfigStore.getState().activateDirectory(project?.path ?? directory, project?.defaultModel)

    const inView = useDirectoryStore.getState().currentDirectory
    goToDirectory(directory)

    if (options.files?.length) {
      const input = useInputStore.getState()
      const identity = createChatDraftIdentity(getRuntimeKey(), directory ?? inView, null)
      if (identity) input.activateAttachmentsDraft(getChatDraftIdentityKey(identity))
      for (const file of options.files) void input.addAttachedFile(file)
    }
  },

  closeNewSessionDraft: () => {
    if (get().newSessionDraft !== DEFAULT_DRAFT) set({ newSessionDraft: DEFAULT_DRAFT })
  },

  setNewSessionDraftTarget: (target) => {
    const draft = get().newSessionDraft
    const directory = normalizePath(target.directoryOverride ?? draft.directoryOverride)
    const projectId = target.projectId ?? draft.selectedProjectId ?? null
    const moved = directory !== normalizePath(draft.directoryOverride) || projectId !== (draft.selectedProjectId ?? null)
    const kept = moved ? DEFAULT_DRAFT : draft
    set({
      newSessionDraft: {
        ...draft,
        selectedProjectId: projectId,
        directoryOverride: target.directoryOverride ?? draft.directoryOverride,
        branchIntent: "branchIntent" in target ? branchIntentFor(target.branchIntent, directory) : kept.branchIntent,
        worktreeIntent: "worktreeIntent" in target ? worktreeIntentFor(target.worktreeIntent, directory) : kept.worktreeIntent,
      },
    })
    persistDraftTarget({ projectId, directory })
    const project = projectId === (draft.selectedProjectId ?? null)
      ? undefined
      : useProjectsStore.getState().projects.find(({ id }) => id === projectId)
    void useConfigStore.getState().activateDirectory(directory, project?.defaultModel)
    goToDirectory(directory)
  },

  clearAbortPrompt: () => set({ abortPromptSessionId: null }),

  armAbortPrompt: () => {
    const { currentSessionId } = get()
    if (currentSessionId) set({ abortPromptSessionId: currentSessionId })
  },

  setSendingNewSessionDraftId: (draftId) => {
    if (get().sendingNewSessionDraftId !== draftId) set({ sendingNewSessionDraftId: draftId })
  },

  // A draft becomes a session first; a captured target or draft owns its
  // destination even if another session is current by now.
  sendMessage: async (text, model, options = {}) => {
    const { target, shell } = options
    if (target && target.runtimeKey !== getRuntimeKey()) {
      throw new Error("Message was not sent because the runtime changed.")
    }

    // `!cmd` and slash commands never name the session (see the daemon).
    const fromDraft = !target && (options.draftSnapshot?.open || get().newSessionDraft.open)
    const created = fromDraft
      ? await materializeOpenDraftSession({
        ...model,
        ...options,
        initialPrompt: shell || options.initialInputKind === "extension-command" ? undefined : text,
      }, useSessionUIStore)
      : null
    if (fromDraft && !created) throw new Error("Failed to create session")
    const sessionId = created?.sessionId ?? target?.sessionId ?? get().currentSessionId

    // Runs through the session's shell endpoint, never as a prompt: no user
    // message, no busy turn, no queue.
    if (shell) {
      if (!sessionId) throw new Error("Select a session to run a shell command.")
      await getPiSessionStore().runBash(sessionId, text, shell)
      return
    }

    if (sessionId) {
      if (!created) useSelectionStore.getState().saveSessionModelSelection(sessionId, model.providerID, model.modelID)
      markPendingUserSendAnimation(sessionId)
    }
    await routeMessage({
      sessionId: sessionId ?? "",
      directory: created
        ? created.directory
        : normalizePath(target?.directory ?? (sessionId ? get().getDirectoryForSession(sessionId) : null)),
      text,
      model: created?.model ?? model,
      knownEmptyTranscript: created !== null,
      options,
    })
  },

  createSession: async (fields) => {
    const draft = get().newSessionDraft
    const session = await actions.createSession(fields)
    if (session && get().newSessionDraft === draft) get().closeNewSessionDraft()
    return session
  },

  // Deleting the open session leaves a new draft, not a chat of a session that is gone.
  deleteSession: async (id) => {
    const result = await actions.deleteSession(id)
    if (get().currentSessionId === id) get().openNewSessionDraft()
    return result
  },

  deleteSessions: async (ids) => {
    const result = await actions.deleteSessions(ids)
    const current = get().currentSessionId
    if (current && result.deletedIds.includes(current)) get().openNewSessionDraft()
    return result
  },

  archiveSession: actions.archiveSession,
  archiveSessions: actions.archiveSessions,
  unarchiveSession: actions.unarchiveSession,
  unarchiveSessions: actions.unarchiveSessions,
  updateSessionTitle: actions.updateSessionTitle,
  revertToMessage: actions.revertToMessage,
  /** Advances within the abandoned branch without editing. */
  restoreToMessage: actions.restoreRevertedMessage,
  forkFromMessage: actions.forkFromMessage,

  handleSlashUndo: async (sessionId) => {
    const messages = getPiSessionStore().getState().reducer.bySession.get(sessionId)?.messages.values() ?? []
    const lastPrompt = [...messages].reverse().find((message) => message.role === "user")
    if (!lastPrompt) return
    await get().revertToMessage(sessionId, lastPrompt.id)
    const { toast } = await import("sonner")
    toast.success("Reverted — conversation rewound. Files on disk were not changed.")
  },

  handleSlashRedo: async (sessionId) => {
    await actions.unrevertSession(sessionId)
    const { toast } = await import("sonner")
    toast.success("Restored all messages")
  },

  getDirectoryForSession: (sessionId) => {
    // A guess would send messages and queued follow-ups to a folder that does
    // not own the session, so an unlisted session with only a guess has none.
    const listed = catalogDirectory(sessionId)
    if (listed || sessionId === guessedFolderSessionId || sessionId !== get().currentSessionId) return listed
    return get().currentSessionDirectory
  },
}))

useSessionUIStore.subscribe((state, previous) => {
  if (state.currentSessionId === previous.currentSessionId) return
  const materializedDraft = previous.currentSessionId === null && isMaterializingDraftSession()
  if (materializedDraft) return
  useFilesViewTabsStore.getState().clearOutsideWorkspace()
  clearSessionOutsideFileGrants()
  refreshDocuments()
});

// The server's settings are the authority on the last directory. When they
// arrive without one, the directory store drops the cached path it booted in;
// a draft opened on that path before the settings arrived follows it, so the
// path cannot reach the terminal, files or a new session as a working directory.
if (typeof window !== "undefined") {
  window.addEventListener("pichamber:settings-synced", (event: Event) => {
    const detail = (event as CustomEvent<{ lastDirectory?: string } | null>).detail
    if (!detail || typeof detail !== "object") return
    if (detail.lastDirectory) {
      // On a new device home can be in view first. A session or draft that was
      // opened there keeps it, and a draft without a folder yet takes the last one.
      const { currentSessionId, newSessionDraft: draft, setNewSessionDraftTarget } = useSessionUIStore.getState()
      const isHomeInUse = Boolean(currentSessionId || draft.selectedProjectId || draft.directoryOverride)
      const directory = isHomeInUse ? null : normalizePath(detail.lastDirectory)
      const hasMoved = useDirectoryStore.getState().confirmBootDirectory(directory)
      if (hasMoved && draft.open) {
        setNewSessionDraftTarget({ projectId: findProjectForDirectory(directory)?.id, directoryOverride: directory })
      }
      return
    }
    const stale = normalizePath(useDirectoryStore.getState().discardUnconfirmedBootDirectory())
    if (!stale) return
    const draft = useSessionUIStore.getState().newSessionDraft
    if (!draft.open || normalizePath(draft.directoryOverride) !== stale) return
    const directory = normalizePath(useDirectoryStore.getState().currentDirectory || null)
    // The project goes with the directory: keeping the old one selected would
    // show that project in the picker while the session starts elsewhere.
    // "Don't work in a folder" is not a project and stays chosen.
    const selectedProjectId = draft.selectedProjectId === GLOBAL_PROJECT_ID
      ? GLOBAL_PROJECT_ID
      : (findProjectForDirectory(directory)?.id ?? null)
    useSessionUIStore.setState({
      newSessionDraft: { ...draft, selectedProjectId, directoryOverride: directory, branchIntent: null, worktreeIntent: null },
    })
    persistDraftTarget({ projectId: selectedProjectId, directory })
  })
}
