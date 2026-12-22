/**
 * Session UI Store — ephemeral UI state only.
 *
 * Domain data (sessions, messages, status) lives in the Pi session store. This
 * store owns only what is selected, the new-session draft and the abort prompt.
 *
 * Pi API actions are in `session-actions`; the ones here also move the selection.
 */

import { create } from "zustand"
import { getPiSessionStore } from "@/apps/pi-session-store"
import { useProjectsStore } from "@/stores/useProjectsStore"
import { buildAvailableWorktreesByProject, useWorktreeStore } from "@/stores/useWorktreeStore"
import { useDirectoryStore } from "@/stores/useDirectoryStore"
import { getDeferredSafeStorage } from "@/stores/utils/safeStorage"
import { markPendingUserSendAnimation } from "@/lib/userSendAnimation"
import { createChatDraftIdentity, getChatDraftIdentityKey } from "@/lib/chatDraftPersistence"
import { normalizePath } from "@/lib/pathNormalization"
import { resolveProjectForSessionDirectory } from "@/lib/projectResolution"
import { findHomeProject, isGlobalSessionDirectory } from "@/sync/global-session-directory"
import { markSessionViewed } from "./notification-store"
import { setActiveSession } from "./sync-context"
import * as actions from "./session-actions"
import { useInputStore } from "./input-store"
import { useSelectionStore } from "./selection-store"
import { getRuntimeKey } from "@/lib/runtime-switch"
import { clearLastActiveSession, persistLastActiveSession } from "./last-session-cache"
import type { NewSessionDraftState, SendMessageOptions, SessionUIState } from "./session-ui-types"
import { routeMessage } from "./session-ui-message-routing"
import {
  DEFAULT_DRAFT,
  readPersistedDraftTarget,
  persistDraftTarget,
  resolveSessionDirectory,
  getAuthoritativeSessionDirectory,
  activateConfigForDirectory,
  runtimeMemoryKey,
  cloneDraft,
  writeRuntimeSessionMemory,
  setGuessedSelectionSessionId,
  getGuessedSelectionSessionId,
  clearGuessedSelectionSessionId,
  activeSessionByRuntime,
  runtimeSessionMemory,
  materializeOpenDraftSession,
} from "./session-ui-draft-helpers"

export type { SendMessageOptions, NewSessionDraftState, SessionUIState }

let newSessionDraftSequence = 0
const createNewSessionDraftId = (): string => {
  newSessionDraftSequence += 1
  return `draft-${Date.now()}-${newSessionDraftSequence}`
}

export const useSessionUIStore = create<SessionUIState>()((set, get) => ({
  currentSessionId: null,
  currentSessionDirectory: null,
  newSessionDraft: { ...DEFAULT_DRAFT },
  abortPromptSessionId: null,
  sendingNewSessionDraftId: null,

  // ---------------------------------------------------------------------------
  // setCurrentSession
  // ---------------------------------------------------------------------------
  setCurrentSession: (id, directoryHint?: string | null) => {
    if (id) {
      get().closeNewSessionDraft()
    }

    const key = runtimeMemoryKey()
    activeSessionByRuntime.set(key, id)

    const directoryState = useDirectoryStore.getState()

    const sessionDir = resolveSessionDirectory(id)
    const fallbackDir = getPiSessionStore().getState().directory ?? directoryState.currentDirectory ?? null
    const knownDir = (directoryHint ? normalizePath(directoryHint) : null) ?? sessionDir
    const resolvedDir = knownDir ?? fallbackDir
    const isGuessedDir = knownDir === null
    const projectsState = useProjectsStore.getState()
    const sessionProject = resolvedDir
      ? resolveProjectForSessionDirectory(
        projectsState.projects,
        buildAvailableWorktreesByProject(projectsState.projects, useWorktreeStore.getState()),
        resolvedDir,
        directoryState.homeDirectory,
      )
      : null

    // Set the directory together with the session id so chat hooks read the
    // same child store that send/SSE events will update during startup races.
    set({ currentSessionId: id, currentSessionDirectory: id ? resolvedDir ?? null : null })
    setGuessedSelectionSessionId(isGuessedDir && id ? id : null)
    const rememberedDir = isGuessedDir ? null : resolvedDir ?? null
    writeRuntimeSessionMemory(key, { sessionId: id, directory: rememberedDir })
    // Keep the last NON-null session per runtime across app restarts (cold
    // mobile launches reopen it after the instance reconnects). Going back to
    // a draft intentionally does not erase it.
    if (id) {
      persistLastActiveSession(key, { sessionId: id, directory: rememberedDir })
    }

    // Kick off the session selection and message hydration on the same tick,
    // before React commits the state change and fires ChatContainer.useEffect.
    // Only pass the directory when it is authoritative (from stored session memory
    // or an explicit caller hint). When the directory is just a fallback guess
    // (e.g. the current active-project path), passing it causes select() to call
    // open(wrongDirectory, sessionId), which then has to rediscover the real
    // directory via getSession/findPersistedSession — wasting round-trips and
    // thrashing the daemon's activeDirectory. Passing undefined instead lets
    // select() hit the connection=loading early-return and defer to PiSessionProvider
    // start() which resolves the authoritative directory via getSession.
    if (id) {
      void getPiSessionStore().select(id, isGuessedDir ? undefined : resolvedDir)
    }

    try {
      if (resolvedDir && directoryState.currentDirectory !== resolvedDir) {
        directoryState.setDirectory(resolvedDir, { showOverlay: false })
      }
      if (sessionProject && projectsState.activeProjectId !== sessionProject.id) {
        projectsState.setActiveProjectIdOnly(sessionProject.id)
      }
    } catch (e) {
      console.warn("Failed to set Pi directory for session switch:", e)
    }

    // Mark session viewed in notification store + update active session ref
    if (id) {
      markSessionViewed(id)
      setActiveSession(resolvedDir ?? "", id)
    }
  },

  prepareForRuntimeSwitch: (apiBaseUrl?: string | null) => {
    const key = runtimeMemoryKey(apiBaseUrl)
    const directory = useDirectoryStore.getState().currentDirectory || null
    const currentSessionId = get().currentSessionId
    activeSessionByRuntime.set(key, get().currentSessionId)
    writeRuntimeSessionMemory(key, {
      sessionId: currentSessionId,
      directory,
      draft: cloneDraft(get().newSessionDraft),
    })
  },

  restoreForRuntimeSwitch: (apiBaseUrl?: string | null) => {
    const key = runtimeMemoryKey(apiBaseUrl)
    const memory = runtimeSessionMemory.get(key)
    const restoredSessionId = memory?.sessionId ?? activeSessionByRuntime.get(key) ?? null
    const restoredDraft = memory?.draft ? cloneDraft(memory.draft) : { ...DEFAULT_DRAFT }
    const restoredDirectory = memory?.directory ?? null
    if (restoredDirectory) {
      useDirectoryStore.getState().setDirectory(restoredDirectory, { showOverlay: false })
    }
    set({
      currentSessionId: restoredSessionId,
      currentSessionDirectory: restoredSessionId ? restoredDirectory : null,
      newSessionDraft: restoredSessionId ? { ...DEFAULT_DRAFT } : restoredDraft,
      abortPromptSessionId: null,
      sendingNewSessionDraftId: null,
    })
    if (restoredSessionId) {
      setActiveSession(restoredDirectory ?? getPiSessionStore().getState().directory ?? "", restoredSessionId)
    } else {
      setActiveSession("", "")
    }
  },

  // ---------------------------------------------------------------------------
  // openNewSessionDraft
  // ---------------------------------------------------------------------------
  openNewSessionDraft: (options) => {
    // A USER-initiated draft open is a navigation choice: the next cold launch
    // should land on the draft, not re-open the session left behind — drop the
    // persisted last-session pointer for this runtime. `automatic: true` marks
    // programmatic fallback opens (e.g. ChatContainer's "no session active"
    // auto-draft at boot), which must NOT consume the pointer — the cold-launch
    // restore races exactly that auto-open.
    if (!options?.automatic) {
      clearLastActiveSession(runtimeMemoryKey())
    }
    const projectsState = useProjectsStore.getState()
    const projects = projectsState.projects
    const availableWorktreesByProject = buildAvailableWorktreesByProject(projects, useWorktreeStore.getState())
    const activeProject = projectsState.getActiveProject()
    // Until the server reports its home, '/' is a placeholder, not a place
    // the user chose. A draft must not adopt it: its directory is fixed once
    // opened, so the terminal and files would stay at '/' after home arrives.
    // Left empty, the draft follows the directory store instead.
    const homeUnresolved = !useDirectoryStore.getState().isHomeReady
    const withoutPlaceholder = (directory: string | null): string | null => (
      homeUnresolved && directory === '/' ? null : directory
    )
    const currentDirectory = withoutPlaceholder(normalizePath(useDirectoryStore.getState().currentDirectory ?? null))
    const homeDirectory = useDirectoryStore.getState().homeDirectory
    const homeProject = findHomeProject(projects, homeDirectory)
    const GLOBAL_PROJECT_ID = '__home__'
    // A draft opened with no target while a No folder session is active keeps
    // that target: home sessions belong to the global target (or to the project
    // registered at home), not to whichever folder the sidebar has active.
    // Callers that name a target keep theirs.
    const inheritsGlobalTarget =
      options?.selectedProjectId === undefined
      && options?.directoryOverride === undefined
      && isGlobalSessionDirectory(currentDirectory, homeDirectory)
    if (inheritsGlobalTarget) {
      options = { ...options, selectedProjectId: GLOBAL_PROJECT_ID }
    }
    // A project registered at home replaces "Don't work in a folder": a draft
    // asking for the global target (explicitly or from persistence) opens on it.
    const readTarget = readPersistedDraftTarget()
    const storedTarget = readTarget ? { ...readTarget, directory: withoutPlaceholder(readTarget.directory) } : null
    const storedHomeRequest = Boolean(homeProject && storedTarget?.projectId === GLOBAL_PROJECT_ID)
    const persistedTarget = storedHomeRequest && homeProject
      ? { ...storedTarget, projectId: homeProject.id, directory: normalizePath(homeProject.path) }
      : storedTarget
    const explicitHomeRequest = Boolean(homeProject && options?.selectedProjectId === GLOBAL_PROJECT_ID)
    if (explicitHomeRequest && homeProject) {
      options = { ...options, selectedProjectId: homeProject.id, directoryOverride: homeProject.path }
    }

    const isGlobalExplicit = options?.selectedProjectId === GLOBAL_PROJECT_ID
    const explicitDirectory = options?.directoryOverride !== undefined
      ? normalizePath(options.directoryOverride)
      : null
    const explicitProject = options?.selectedProjectId
      ? (isGlobalExplicit ? { id: GLOBAL_PROJECT_ID, path: explicitDirectory ?? '' } as unknown as typeof projects[number] : projects.find((p) => p.id === options.selectedProjectId) ?? null)
      : null

    const inferredProjectFromDir = resolveProjectForSessionDirectory(projects, availableWorktreesByProject, explicitDirectory, homeDirectory)
    const fallbackProject = (() => {
      if (activeProject) return activeProject
      if (projectsState.activeProjectId) return projects.find((p) => p.id === projectsState.activeProjectId) ?? null
      return projects[0] ?? null
    })()

    const isPersistedGlobal = persistedTarget?.projectId === GLOBAL_PROJECT_ID
    const persistedProjectById = persistedTarget?.projectId
      ? (isPersistedGlobal ? { id: GLOBAL_PROJECT_ID, path: persistedTarget.directory ?? '' } as unknown as typeof projects[number] : projects.find((p) => p.id === persistedTarget.projectId) ?? null)
      : null
    const persistedProjectByDir = resolveProjectForSessionDirectory(projects, availableWorktreesByProject, persistedTarget?.directory ?? null, homeDirectory)
    const currentDirProject = resolveProjectForSessionDirectory(projects, availableWorktreesByProject, currentDirectory, homeDirectory)

    const selectedProject = (() => {
      if (isGlobalExplicit) return explicitProject
      if (explicitProject) return explicitProject
      if (explicitDirectory !== null) return inferredProjectFromDir
      if (currentDirectory) return currentDirProject
      if (isPersistedGlobal) return persistedProjectById
      return persistedProjectByDir ?? persistedProjectById ?? fallbackProject
    })()

    const directory = (() => {
      if (explicitDirectory !== null) return explicitDirectory
      if (isGlobalExplicit) return explicitDirectory ?? normalizePath((useDirectoryStore.getState().homeDirectory || getDeferredSafeStorage().getItem('homeDirectory') || '~') as string) ?? explicitDirectory
      if (explicitProject) return normalizePath(explicitProject.path ?? null)
      if (currentDirectory) return currentDirectory
      if (persistedTarget?.directory) return persistedTarget.directory
      return normalizePath(selectedProject?.path ?? null)
    })()

    const draftSelectedProjectId = isGlobalExplicit ? GLOBAL_PROJECT_ID : (selectedProject?.id ?? null)
    persistDraftTarget({ projectId: draftSelectedProjectId, directory })

    // A global request that opened on the home project selects it like the
    // folder picker would, so the composer does not move the draft to
    // whichever project was active.
    const openedFromStoredTarget = !explicitProject && explicitDirectory === null && !currentDirectory
    if (
      homeProject
      && draftSelectedProjectId === homeProject.id
      && (explicitHomeRequest || (storedHomeRequest && openedFromStoredTarget))
      && projectsState.activeProjectId !== homeProject.id
    ) {
      projectsState.setActiveProjectIdOnly(homeProject.id)
    }

    const nextDraft: NewSessionDraftState = {
      id: createNewSessionDraftId(),
      open: true,
      selectedProjectId: draftSelectedProjectId,
      directoryOverride: directory,
      branchIntent: options?.branchIntent
        && options.branchIntent.runtimeKey === getRuntimeKey()
        && normalizePath(options.branchIntent.directory) === directory
          ? options.branchIntent
          : null,
      worktreeIntent: options?.worktreeIntent
        && options.worktreeIntent.runtimeKey === getRuntimeKey()
        && normalizePath(options.worktreeIntent.sourceDirectory) === directory
          ? options.worktreeIntent
          : null,
      title: options?.title,
      initialPrompt: options?.initialPrompt,
      targetFolderId: options?.targetFolderId,
    }

    set({
      newSessionDraft: nextDraft,
      currentSessionId: null,
      currentSessionDirectory: null,
    })

    writeRuntimeSessionMemory(runtimeMemoryKey(), { sessionId: null, directory, draft: nextDraft })
    // Composer attachments live in per-draft slots now: the identity swap
    // stashes the previous session's files instead of destroying them, so
    // returning restores them and the new draft still starts empty.

    if (options?.initialPrompt) {
      useInputStore.getState().setPendingInputText(options.initialPrompt)
    }

    // Config (providers/default model) lives at the PROJECT level. When the user
    // came from a worktree session, `directory` is the worktree path, whose provider list does
    // not include every runtime-scoped provider
    // — resolving defaults against it could pick the wrong fallback model. Activate
    // the project's config instead so the default cascade matches app startup.
    const configDirectory = normalizePath(selectedProject?.path ?? null) ?? directory
    void activateConfigForDirectory(configDirectory)

    if (directory && directory !== useDirectoryStore.getState().currentDirectory) {
      useDirectoryStore.getState().setDirectory(directory)
    }

    if (options?.files?.length) {
      const input = useInputStore.getState()
      const identity = createChatDraftIdentity(getRuntimeKey(), directory ?? currentDirectory, null)
      if (identity) input.activateAttachmentsDraft(getChatDraftIdentityKey(identity))
      for (const file of options.files) void input.addAttachedFile(file)
    }
  },

  // ---------------------------------------------------------------------------
  // closeNewSessionDraft
  // ---------------------------------------------------------------------------
  closeNewSessionDraft: () => {
    const { newSessionDraft } = get()
    if (!newSessionDraft.open && newSessionDraft.id === null) return
    const nextDraft = { ...DEFAULT_DRAFT }
    set({
      newSessionDraft: nextDraft,
    })
    writeRuntimeSessionMemory(runtimeMemoryKey(), { draft: nextDraft })
  },

  setNewSessionDraftTarget: (target) => {
    let nextDirectory: string | null = null
    let nextProjectId: string | null = null
    set((s) => {
      nextDirectory = normalizePath(target.directoryOverride ?? s.newSessionDraft.directoryOverride)
      nextProjectId = target.projectId ?? target.selectedProjectId ?? s.newSessionDraft.selectedProjectId ?? null
      const hasBranchIntent = Object.prototype.hasOwnProperty.call(target, "branchIntent")
      const hasWorktreeIntent = Object.prototype.hasOwnProperty.call(target, "worktreeIntent")
      const currentDirectory = normalizePath(s.newSessionDraft.directoryOverride)
      const directoryChanged = nextDirectory !== currentDirectory
      const projectChanged = nextProjectId !== (s.newSessionDraft.selectedProjectId ?? null)
      const requestedBranchIntent = target.branchIntent
      const validRequestedBranchIntent = requestedBranchIntent
        && requestedBranchIntent.runtimeKey === getRuntimeKey()
        && normalizePath(requestedBranchIntent.directory) === nextDirectory
          ? requestedBranchIntent
          : null
      const requestedWorktreeIntent = target.worktreeIntent
      const validRequestedWorktreeIntent = requestedWorktreeIntent
        && requestedWorktreeIntent.runtimeKey === getRuntimeKey()
        && normalizePath(requestedWorktreeIntent.sourceDirectory) === nextDirectory
          ? requestedWorktreeIntent
          : null
      return {
        newSessionDraft: {
          ...s.newSessionDraft,
          selectedProjectId: nextProjectId,
          directoryOverride: target.directoryOverride ?? s.newSessionDraft.directoryOverride,
          branchIntent: hasBranchIntent
            ? validRequestedBranchIntent
            : directoryChanged || projectChanged
              ? null
              : s.newSessionDraft.branchIntent,
          worktreeIntent: hasWorktreeIntent
            ? validRequestedWorktreeIntent
            : directoryChanged || projectChanged
              ? null
              : s.newSessionDraft.worktreeIntent,
        },
      }
    })
    persistDraftTarget({ projectId: nextProjectId, directory: nextDirectory })
    void activateConfigForDirectory(nextDirectory)

    if (nextDirectory && nextDirectory !== useDirectoryStore.getState().currentDirectory) {
      useDirectoryStore.getState().setDirectory(nextDirectory)
    }
  },

  clearAbortPrompt: () => set({ abortPromptSessionId: null }),

  armAbortPrompt: () => {
    const { currentSessionId } = get()
    if (currentSessionId) set({ abortPromptSessionId: currentSessionId })
  },

  setSendingNewSessionDraftId: (draftId) => {
    if (get().sendingNewSessionDraftId !== draftId) set({ sendingNewSessionDraftId: draftId })
  },

  // ---------------------------------------------------------------------------
  // sendMessage — a draft becomes a session first; a captured target or draft
  // owns its destination even if another session is current by now.
  // ---------------------------------------------------------------------------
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

  // ---------------------------------------------------------------------------
  // deleteSession — calls the Pi API, SSE event updates child store.
  // Deleting the visible session navigates to the new-session draft so the
  // chat does not stay pinned to a deleted id and error on load. The Pi
  // cluster may still hold a sibling selection for background continuity;
  // the open draft wins the visible route via the draft guard.
  // ---------------------------------------------------------------------------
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

  // ---------------------------------------------------------------------------
  // handleSlashUndo — Pi-native: revert to previous user message
  // ---------------------------------------------------------------------------
  handleSlashUndo: async (sessionId) => {
    const messages = getPiSessionStore().getState().reducer.bySession.get(sessionId)?.messages.values() ?? []
    const lastPrompt = [...messages].reverse().find((message) => message.role === "user")
    if (!lastPrompt) return
    await get().revertToMessage(sessionId, lastPrompt.id)
    const { toast } = await import("sonner")
    toast.success("Reverted — conversation rewound. Files on disk were not changed.")
  },

  // ---------------------------------------------------------------------------
  // handleSlashRedo — Pi-native: navigate to saved previous leaf
  // ---------------------------------------------------------------------------
  handleSlashRedo: async (sessionId) => {
    await actions.unrevertSession(sessionId)
    const { toast } = await import("sonner");
    toast.success("Restored all messages");
  },

  getDirectoryForSession: (sessionId) => {
    // The selection-time directory participates in resolution, it does not
    // short-circuit it. For a worktree session selected before its directory
    // store finished bootstrapping, that value is a startup fallback pointing
    // at the parent repository; letting it win would route every send, queue
    // key, and send-confirmation lookup to a directory that does not own the
    // session.
    const selected = sessionId === get().currentSessionId ? get().currentSessionDirectory : null
    const resolved = resolveSessionDirectory(
      sessionId,
      selected,
    )
    if (resolved) return resolved
    // Catalog-direct fallback: the live `byId` row already carries the
    // authoritative normalized directory. No active+archived scan — the
    // catalog is the single source, and a miss here is simply unknown.
    try {
      return getPiSessionStore().getState().catalog.byId.get(sessionId)?.directory ?? null;
    } catch {
      return null;
    }
  },

  adoptAuthoritativeSessionDirectory: (sessionId) => {
    const target = sessionId ?? get().currentSessionId
    // Only a guess is promoted. A confirmed selection outranks anything sync
    // learns later, and a selection that has since moved on must not be
    // rewritten by a directory that finished bootstrapping in the background.
    if (!target || target !== getGuessedSelectionSessionId()) return
    if (target !== get().currentSessionId) return

    const authoritative = getAuthoritativeSessionDirectory(target)
    if (!authoritative) return

    // The selection stops being a guess even when the directory is unchanged:
    // the value has now been confirmed by the store that owns the session.
    clearGuessedSelectionSessionId()
    if (authoritative !== get().currentSessionDirectory) {
      set({ currentSessionDirectory: authoritative })
    }
    writeRuntimeSessionMemory(runtimeMemoryKey(), { sessionId: target, directory: authoritative })
  },

}))

// The server's settings are the authority on the last directory. When they
// arrive without one, the directory store drops the cached path it booted in;
// a draft opened on that path before the settings arrived follows it, so the
// path cannot reach the terminal, files or a new session as a working directory.
if (typeof window !== "undefined") {
  window.addEventListener("pichamber:settings-synced", (event: Event) => {
    const detail = (event as CustomEvent<{ lastDirectory?: string } | null>).detail
    if (!detail || typeof detail !== "object") return
    if (detail.lastDirectory) {
      useDirectoryStore.getState().confirmBootDirectory()
      return
    }
    const stale = normalizePath(useDirectoryStore.getState().discardUnconfirmedBootDirectory())
    if (!stale) return
    const draft = useSessionUIStore.getState().newSessionDraft
    if (!draft.open || normalizePath(draft.directoryOverride) !== stale) return
    const directory = normalizePath(useDirectoryStore.getState().currentDirectory || null)
    // The project goes with the directory: keeping the old one selected would
    // show that project in the picker while the session starts elsewhere.
    const projects = useProjectsStore.getState().projects
    const project = resolveProjectForSessionDirectory(
      projects,
      buildAvailableWorktreesByProject(projects, useWorktreeStore.getState()),
      directory,
      useDirectoryStore.getState().homeDirectory,
    )
    // "Don't work in a folder" is not a project and stays chosen.
    const selectedProjectId = draft.selectedProjectId === '__home__' ? '__home__' : (project?.id ?? null)
    useSessionUIStore.setState({
      newSessionDraft: { ...draft, selectedProjectId, directoryOverride: directory, branchIntent: null, worktreeIntent: null },
    })
    persistDraftTarget({ projectId: selectedProjectId, directory })
  })
}
