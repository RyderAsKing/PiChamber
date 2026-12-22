/**
 * Input Store: pending input text and attached files.
 * Every way of adding a file goes through `addAttachedFile`, which prepares it
 * and hands it to `attachment-uploads.ts`.
 */

import { create } from "zustand"
import { subscribeRuntimeEndpointWillChange } from "@/lib/runtime-switch"
import type { AttachedFile } from "@/stores/types/sessionTypes"
import type { WorktreeFailedSend } from "@/stores/useWorktreeCreationStore"
import { getChatDraftIdentityKey } from "@/lib/chatDraftPersistence"
import { cloneAttachmentSnapshot } from "./attachment-snapshots"
import { prepareAttachmentFiles } from "./attachment-files"
import { createAttachmentUploads, dataUrlToBlob, deleteUnusedUpload, failedUpload } from "./attachment-uploads"

const MAX_ATTACHMENT_PREPARATION_ATTEMPTS = 3
const MAX_ATTACHMENT_BYTES = 100 * 1024 * 1024
const MAX_ATTACHMENTS_PER_MESSAGE = 20
const TOO_MANY_FILES = `You can attach up to ${MAX_ATTACHMENTS_PER_MESSAGE} files to one message.`

const createId = (prefix = "attachment") => `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`

const createPreviewUrl = (file: File, mime: string): string | undefined => {
  if (!mime.startsWith("image/") || typeof URL.createObjectURL !== "function") return undefined
  return URL.createObjectURL(file)
}

/**
 * Preview URL ownership: the draft owns the object URLs of its files while it
 * is visible (`attachedFiles`) or stashed (`stashedAttachmentsByDraft`), and
 * switching drafts moves files between the two without revoking. Removing the
 * file from the draft revokes. Failed and expired uploads stay on screen, so
 * they keep theirs.
 *
 * Copies that leave the draft (queue entries, worktree captures, failed sends)
 * carry no `previewUrl`, so a failed queue or send leaves the preview working.
 */
const revokePreviewUrls = (files: readonly AttachedFile[]): void => {
  for (const { previewUrl } of files) {
    if (previewUrl && typeof URL.revokeObjectURL === "function") URL.revokeObjectURL(previewUrl)
  }
}

const readFileAsDataUrl = (file: Blob, mime: string): Promise<string> => new Promise((resolve, reject) => {
  const reader = new FileReader()
  reader.onload = () => {
    const value = typeof reader.result === "string" ? reader.result : ""
    const commaIndex = value.indexOf(",")
    resolve(commaIndex === -1 ? value : `data:${mime};base64,${value.slice(commaIndex + 1)}`)
  }
  reader.onerror = () => reject(reader.error ?? new Error("Failed to read file"))
  reader.onabort = () => reject(new Error("File read aborted"))
  reader.readAsDataURL(file)
})

export const serializeAttachmentsForQueue = async (files: readonly AttachedFile[]): Promise<AttachedFile[]> =>
  Promise.all(files.map(async (file) => {
    if (file.source !== "local" || file.dataUrl.startsWith("data:")) {
      return { ...file, previewUrl: undefined }
    }
    const blob = file.file instanceof Blob ? file.file : null
    if (!blob) throw new Error("Attachment data is unavailable")
    return { ...file, dataUrl: await readFileAsDataUrl(blob, file.mimeType), previewUrl: undefined }
  }))

type Drafts = Pick<InputState, "attachedFiles" | "stashedAttachmentsByDraft">

/** Changes every draft's files, visible and stashed. A stash left with no files goes away. */
const changeAllDrafts = (drafts: Drafts, change: (files: AttachedFile[]) => AttachedFile[]): Drafts => ({
  attachedFiles: change(drafts.attachedFiles),
  stashedAttachmentsByDraft: Object.fromEntries(Object.entries(drafts.stashedAttachmentsByDraft)
    .map(([key, files]) => [key, change(files)] as const)
    .filter(([, files]) => files.length > 0)),
})

const allAttachments = (): AttachedFile[] => {
  const { attachedFiles, stashedAttachmentsByDraft } = useInputStore.getState()
  return [attachedFiles, ...Object.values(stashedAttachmentsByDraft)].flat()
}

/** Replaces one file in the draft that holds it, which may have been stashed since the file was added. */
const replaceAttachment = (id: string, replace: (file: AttachedFile) => AttachedFile[]): void => {
  const inFiles = (files: AttachedFile[]) => files.flatMap((file) => file.id === id ? replace(file) : [file])
  useInputStore.setState((state) => state.attachedFiles.some((file) => file.id === id)
    ? { attachedFiles: inFiles(state.attachedFiles) }
    : changeAllDrafts(state, inFiles))
}

const uploads = createAttachmentUploads({
  find: (id) => allAttachments().find((file) => file.id === id),
  update: (id, change) => replaceAttachment(id, (file) => [change(file)]),
})

/** Stops the uploads of files that leave their draft and frees their previews. */
const releaseFiles = (files: readonly AttachedFile[]): void => {
  for (const file of files) uploads.stop(file.id)
  revokePreviewUrls(files)
}

const discardFiles = (files: readonly AttachedFile[]): void => {
  releaseFiles(files)
  files.forEach(deleteUnusedUpload)
}

/** A file and, when a document produced it, the document's other files. */
const withDocumentMembers = (files: AttachedFile[], target: AttachedFile): AttachedFile[] => target.sourceDocumentId
  ? files.filter((file) => file.sourceDocumentId === target.sourceDocumentId)
  : [target]

/** Stash bound: entries hold File handles and data URLs, unlike text drafts. */
const MAX_STASHED_ATTACHMENT_DRAFTS = 10
/** Byte bound for stashed drafts: sum of `File.size` across stashed entries. */
const MAX_STASHED_ATTACHMENT_BYTES = 50 * 1024 * 1024

const stashedAttachmentBytes = (stashed: Record<string, AttachedFile[]>): number =>
  Object.values(stashed).flat().reduce((total, file) => total + (Number.isFinite(file.size) ? file.size : 0), 0)

export type RestoreAttachmentsForRetryResult =
  | { ok: true; restoredCount: number; totalCount: number }
  | {
      ok: false;
      reason: 'attachment-limit';
      limit: number;
      currentCount: number;
      missingCount: number;
    };

export type PendingWorktreeRestore = {
  entryKey: string;
  prompt: string;
  confirmedMentions: string[];
  targetKey: string;
  attachments: AttachedFile[];
  /** Ownership token: the exact failed payload read at restore time. */
  expectedFailedSend: WorktreeFailedSend;
};

/**
 * Tells the composer that now shows a draft to clear the text that was sent.
 *
 * A composer can unmount mid-send: `prompt()` marks the session busy at once
 * and the chat swaps in a new `ChatInput`. The old one still saves the cleared
 * draft and detaches its files, but cannot clear the new one's text. In memory
 * only, and dropped on a runtime switch.
 */
export type SentDraftClearSignal = {
  /** The sent draft (`getChatDraftIdentityKey`). */
  draftKey: string;
  text: string;
  /** Tells two identical sends apart. */
  nonce: number;
};

let sentDraftClearNonce = 0;

/** Clear only the draft that was sent, and never text edited since. */
export const shouldApplySentDraftClear = (
  signal: SentDraftClearSignal | null,
  draftKey: string,
  currentText: string,
): boolean => signal?.draftKey === draftKey && signal.text === currentText;

export type InputState = {
  pendingInputText: string | null
  pendingInputMode: "replace" | "append" | "append-inline"
  pendingRevertText: string | null
  /** Failed worktree send awaiting explicit restore into its target draft. Memory-only. */
  pendingWorktreeRestore: PendingWorktreeRestore | null
  /** Draft starter insertion (prompt `/name` or built-in literal text; never an immediate send). */
  pendingStarterInsert: { name: string } | { text: string } | null
  attachedFiles: AttachedFile[]
  /**
   * Attachments stashed per chat-draft key (runtime, directory, session).
   * Switching sessions swaps the visible `attachedFiles` like the text
   * draft swap; stashes are memory-only (File handles cannot persist).
   */
  stashedAttachmentsByDraft: Record<string, AttachedFile[]>
  /** Draft identity that currently owns `attachedFiles`; survives composer remounts. */
  activeAttachmentsDraftKey: string | null

  setPendingInputText: (text: string | null, mode?: "replace" | "append" | "append-inline") => void
  consumePendingInputText: () => { text: string; mode: "replace" | "append" | "append-inline" } | null
  setPendingRevertText: (text: string | null) => void
  consumePendingRevertText: () => string | null
  requestStarterInsert: (name: string) => void
  requestStarterTextInsert: (text: string) => void
  consumePendingStarterInsert: () => { name: string } | { text: string } | null
  requestWorktreeRestore: (restore: PendingWorktreeRestore) => void
  consumePendingWorktreeRestore: () => PendingWorktreeRestore | null
  sentDraftClear: SentDraftClearSignal | null
  /** Called after the sent draft is saved cleared. A failed send publishes nothing. */
  publishSentDraftClear: (draftKey: string, text: string) => void
  consumeSentDraftClear: (nonce: number) => void
  addAttachedFile: (file: File) => Promise<boolean>
  retryAttachmentUpload: (id: string) => void
  removeAttachedFile: (id: string) => void
  detachAttachedFiles: (ids: readonly string[]) => void
  /**
   * Puts a failed send's files back: the ones missing from the visible draft
   * are appended, and leave any stash. All or none, against the file limit.
   */
  restoreAttachmentsForRetry: (captured: readonly AttachedFile[]) => RestoreAttachmentsForRetryResult
  clearStashedAttachmentsForSession: (identity: { runtimeKey: string; directory: string; sessionId: string }) => void
  /**
   * Make a draft's attachments visible, stashing the previous draft's files.
   * Store-owned identity survives composer remounts and loading transitions.
   */
  activateAttachmentsDraft: (nextKey: string) => void
  setAttachedFiles: (files: AttachedFile[]) => void
  clearAttachedFiles: () => void
  addRestoredAttachment: (file: { url: string; mimeType: string; filename: string }) => void
}

export const useInputStore = create<InputState>()((set, get) => ({
  pendingInputText: null,
  pendingInputMode: "replace",
  pendingRevertText: null,
  pendingStarterInsert: null,
  pendingWorktreeRestore: null,
  attachedFiles: [],
  stashedAttachmentsByDraft: {},
  activeAttachmentsDraftKey: null,
  sentDraftClear: null,

  setPendingInputText: (text, mode = "replace") => set({ pendingInputText: text, pendingInputMode: mode }),
  consumePendingInputText: () => {
    const { pendingInputText, pendingInputMode } = get()
    if (pendingInputText === null) return null
    set({ pendingInputText: null, pendingInputMode: "replace" })
    return { text: pendingInputText, mode: pendingInputMode }
  },
  setPendingRevertText: (text) => set({ pendingRevertText: text }),
  consumePendingRevertText: () => {
    const { pendingRevertText } = get()
    if (pendingRevertText === null) return null
    set({ pendingRevertText: null })
    return pendingRevertText
  },
  requestStarterInsert: (name) => set({ pendingStarterInsert: { name } }),
  requestStarterTextInsert: (text) => set({ pendingStarterInsert: { text } }),
  consumePendingStarterInsert: () => {
    const { pendingStarterInsert } = get()
    if (pendingStarterInsert === null) return null
    set({ pendingStarterInsert: null })
    return pendingStarterInsert
  },
  requestWorktreeRestore: (restore) => set({ pendingWorktreeRestore: restore }),
  consumePendingWorktreeRestore: () => {
    const { pendingWorktreeRestore } = get()
    if (pendingWorktreeRestore === null) return null
    set({ pendingWorktreeRestore: null })
    return pendingWorktreeRestore
  },
  publishSentDraftClear: (draftKey, text) => {
    if (!draftKey) return
    sentDraftClearNonce += 1
    set({ sentDraftClear: { draftKey, text, nonce: sentDraftClearNonce } })
  },
  consumeSentDraftClear: (nonce) => {
    // Guarded to the exact nonce so consuming a stale signal never drops a
    // newer send's signal published before this consumer ran.
    if (get().sentDraftClear?.nonce !== nonce) return
    set({ sentDraftClear: null })
  },

  addAttachedFile: async (file: File) => {
    const id = createId()
    const fail = (error: string): false => {
      replaceAttachment(id, (item) => [failedUpload(item, error)])
      return false
    }
    const placeholder: AttachedFile = {
      id,
      file,
      dataUrl: "",
      mimeType: file.type || "application/octet-stream",
      filename: file.name,
      size: file.size,
      source: "local",
      uploadState: { status: "preparing" },
    }
    set((state) => ({ attachedFiles: [...state.attachedFiles, placeholder] }))
    if (get().attachedFiles.length > MAX_ATTACHMENTS_PER_MESSAGE) return fail(TOO_MANY_FILES)

    /** The other files of the draft, or null once the file was removed or the runtime changed. */
    const siblings = (): AttachedFile[] | null => {
      const { attachedFiles, stashedAttachmentsByDraft } = get()
      const draft = [attachedFiles, ...Object.values(stashedAttachmentsByDraft)]
        .find((files) => files.some((item) => item.id === id && item.uploadState?.status === "preparing"))
      return draft?.filter((item) => item.id !== id) ?? null
    }

    for (let attempt = 0; attempt < MAX_ATTACHMENT_PREPARATION_ATTEMPTS; attempt += 1) {
      const reservedFilenames = siblings()?.map((item) => item.filename) ?? []
      const prepared = await prepareAttachmentFiles(file, reservedFilenames).catch(() => undefined)
      const others = siblings()
      if (!others) return false
      if (!prepared) return fail("This file could not be prepared.")
      if (others.length + prepared.length > MAX_ATTACHMENTS_PER_MESSAGE) return fail(TOO_MANY_FILES)
      if (prepared.some((item) => item.file.size > MAX_ATTACHMENT_BYTES)) return fail("File exceeds the 100 MB upload limit.")

      // A file attached while a document was being read can take the name of one of its images.
      const takenNames = new Set(others.map((item) => item.filename.toLowerCase()))
      if (prepared.slice(1).some((item) => takenNames.has(item.file.name.toLowerCase()))) continue

      const sourceDocumentId = prepared.length > 1 ? createId("document") : undefined
      const attached = prepared.map((item, index): AttachedFile => ({
        id: index === 0 ? id : createId(),
        file: item.file,
        dataUrl: "",
        previewUrl: createPreviewUrl(item.file, item.mimeType),
        mimeType: item.mimeType,
        filename: item.file.name,
        size: item.file.size,
        source: "local",
        uploadState: { status: "preparing" },
        sourceDocumentId,
      }))
      replaceAttachment(id, () => attached)
      for (const item of attached) uploads.start(item.id)
      return true
    }
    return fail("Generated filenames conflict with existing attachments.")
  },

  retryAttachmentUpload: (id) => {
    const target = get().attachedFiles.find((item) => item.id === id)
    if (target?.source !== "local") return
    const retried = withDocumentMembers(get().attachedFiles, target).filter((file) => file === target
      || file.uploadState?.status === "failed"
      || (file.uploadState?.status === "ready" && file.uploadState.expiresAt <= Date.now()))
    for (const file of retried) {
      replaceAttachment(file.id, (item) => [{ ...item, uploadState: { status: "preparing" } }])
      uploads.start(file.id)
    }
  },

  removeAttachedFile: (id) => {
    const target = get().attachedFiles.find((file) => file.id === id)
    if (!target) return
    const removed = withDocumentMembers(get().attachedFiles, target)
    discardFiles(removed)
    set((state) => ({ attachedFiles: state.attachedFiles.filter((file) => !removed.includes(file)) }))
  },

  detachAttachedFiles: (ids) => {
    // The send may resolve after a draft switch, so look in the stashes too.
    // Ready uploads are not deleted: the prompt owns them now.
    const sent = new Set(ids)
    releaseFiles(allAttachments().filter((file) => sent.has(file.id)))
    set((state) => changeAllDrafts(state, (files) => files.filter((file) => !sent.has(file.id))))
  },

  restoreAttachmentsForRetry: (captured) => {
    const { attachedFiles } = get()
    const currentCount = attachedFiles.length
    const missing = captured.filter((file, index) =>
      !attachedFiles.some((attached) => attached.id === file.id)
      && captured.findIndex((other) => other.id === file.id) === index)
    if (missing.length > 0 && currentCount + missing.length > MAX_ATTACHMENTS_PER_MESSAGE) {
      return {
        ok: false,
        reason: 'attachment-limit',
        limit: MAX_ATTACHMENTS_PER_MESSAGE,
        currentCount,
        missingCount: missing.length,
      }
    }
    const missingIds = new Set(missing.map((file) => file.id))
    set((state) => ({
      stashedAttachmentsByDraft: changeAllDrafts(state, (files) => files.filter((file) => !missingIds.has(file.id))).stashedAttachmentsByDraft,
      attachedFiles: [...state.attachedFiles, ...missing.map(cloneAttachmentSnapshot)],
    }))
    return { ok: true, restoredCount: missing.length, totalCount: currentCount + missing.length }
  },

  activateAttachmentsDraft: (nextKey) => {
    const prevKey = get().activeAttachmentsDraftKey
    if (prevKey === null) {
      set({ activeAttachmentsDraftKey: nextKey })
      return
    }
    if (prevKey === nextKey) return
    // The previous draft goes in last, so the oldest draft is evicted first.
    const stashed = { ...get().stashedAttachmentsByDraft }
    const restored = stashed[nextKey] ?? []
    delete stashed[nextKey]
    delete stashed[prevKey]
    if (get().attachedFiles.length > 0) stashed[prevKey] = get().attachedFiles
    for (const key of Object.keys(stashed)) {
      if (Object.keys(stashed).length <= MAX_STASHED_ATTACHMENT_DRAFTS && stashedAttachmentBytes(stashed) <= MAX_STASHED_ATTACHMENT_BYTES) break
      discardFiles(stashed[key])
      delete stashed[key]
    }
    set({ attachedFiles: restored, stashedAttachmentsByDraft: stashed, activeAttachmentsDraftKey: nextKey })
  },

  clearStashedAttachmentsForSession: (identity) => {
    const { runtimeKey, directory, sessionId } = identity
    const sessionKey = getChatDraftIdentityKey({ runtimeKey, directory, sessionId })
    const { [sessionKey]: files = [], ...stashed } = get().stashedAttachmentsByDraft
    discardFiles(files)
    set({ stashedAttachmentsByDraft: stashed })
    if (get().activeAttachmentsDraftKey === sessionKey) get().clearAttachedFiles()
  },

  setAttachedFiles: (files) => {
    // Editing a queued message passes the visible files back in, so release
    // only those that leave the draft.
    const nextIds = new Set(files.map((file) => file.id))
    releaseFiles(get().attachedFiles.filter((file) => !nextIds.has(file.id)))
    set({
      attachedFiles: files.map((file) => file.source === "local" && !file.uploadState
        ? failedUpload(file, "Upload needs to be refreshed. Retry the upload.")
        : file),
    })
  },

  clearAttachedFiles: () => {
    discardFiles(get().attachedFiles)
    set({ attachedFiles: [] })
  },

  addRestoredAttachment: ({ url, mimeType, filename }) => {
    const attached: AttachedFile = {
      id: createId("restored"),
      file: new File([], filename, { type: mimeType }),
      dataUrl: url,
      mimeType,
      filename,
      size: dataUrlToBlob(url, mimeType)?.size ?? 0,
      source: "server",
      serverPath: url,
    }
    set((state) => ({ attachedFiles: [...state.attachedFiles, attached] }))
  },
}))

subscribeRuntimeEndpointWillChange(() => {
  useInputStore.setState((state) => ({
    // The files stay in their drafts, previews included, so they can be retried.
    ...changeAllDrafts(state, (files) => files.map((file) => {
      if (file.source !== "local") return file
      uploads.stop(file.id)
      return failedUpload(file, "The runtime changed. Retry the upload.")
    })),
    // Both name a draft of the previous runtime.
    pendingWorktreeRestore: null,
    sentDraftClear: null,
  }))
})

/** Text for the agent, such as a diff or console output, as a file. */
export const contextFile = (filename: string, text: string): File => new File([text], filename, { type: "text/markdown" })

/** Attaches text to the message being written, where the user can see and remove it. */
export const attachContext = (filename: string, text: string): void => {
  void useInputStore.getState().addAttachedFile(contextFile(filename, text))
}
