/**
 * Uploads the composer's prepared files, a few at a time, and reports each
 * file's state back to the input store, which owns the files themselves.
 */

import { piClient } from "@/lib/pi/client"
import { getRuntimeKey } from "@/lib/runtime-switch"
import type { AttachedFile } from "@/stores/types/sessionTypes"

const MAX_CONCURRENT_UPLOADS = 3

type AttachmentHolder = {
  find: (id: string) => AttachedFile | undefined
  update: (id: string, change: (file: AttachedFile) => AttachedFile) => void
}

export const dataUrlToBlob = (dataUrl: string, fallbackMime: string): Blob | null => {
  const match = /^data:([^,]*);base64,/i.exec(dataUrl)
  if (!match) return null
  try {
    const bytes = Uint8Array.from(atob(dataUrl.slice(match[0].length)), (character) => character.charCodeAt(0))
    return new Blob([bytes], { type: match[1] || fallbackMime })
  } catch {
    return null
  }
}

const uploadErrorMessage = (error: unknown): string => {
  const code = typeof error === "object" && error && "code" in error ? error.code : ""
  if (code === "ATTACHMENT_TOO_LARGE") return "File exceeds the 100 MB upload limit."
  if (code === "ATTACHMENT_LIMIT_REACHED") return "Too many unused uploads. Remove a file and retry."
  if (code === "DAEMON_UNAVAILABLE") return "The runtime changed or is unavailable. Retry the upload."
  if (error instanceof DOMException && error.name === "AbortError") return "Upload canceled."
  return "Upload failed. Retry or remove this file."
}

export const failedUpload = (file: AttachedFile, error: string): AttachedFile => ({
  ...file,
  uploadState: { status: "failed", error },
})

const deleteUpload = (attachmentId: string, runtimeKey: string): void => {
  void piClient.deleteAttachment(attachmentId, { runtimeKey }).catch(() => undefined)
}

/** Drops an upload the user removed before sending it. A sent one belongs to the daemon. */
export const deleteUnusedUpload = (file: AttachedFile): void => {
  if (file.uploadState?.status === "ready") deleteUpload(file.uploadState.attachmentId, getRuntimeKey())
}

export const createAttachmentUploads = (files: AttachmentHolder) => {
  const queue: string[] = []
  /** The running upload of each file. A stopped or restarted upload is no longer in here. */
  const running = new Map<string, AbortController>()
  const expiryTimers = new Map<string, ReturnType<typeof setTimeout>>()
  let activeUploads = 0

  const upload = async (file: AttachedFile): Promise<void> => {
    const { id } = file
    const blob = file.file instanceof Blob ? file.file : dataUrlToBlob(file.dataUrl, file.mimeType)
    if (!blob?.size) {
      files.update(id, (current) => failedUpload(current, "The file data is no longer available."))
      return
    }

    const runtimeKey = getRuntimeKey()
    const controller = new AbortController()
    const stopped = () => running.get(id) !== controller
    running.set(id, controller)
    let shownProgress: number | null = 0
    files.update(id, (current) => ({ ...current, uploadState: { status: "uploading", progress: 0 } }))

    try {
      const uploaded = await piClient.uploadAttachment(blob, {
        filename: file.filename,
        mime: file.mimeType,
        signal: controller.signal,
        onProgress: ({ loaded, total }) => {
          const progress = total > 0 ? Math.min(99, Math.floor((loaded / total) * 100)) : null
          if (progress === shownProgress || stopped()) return
          shownProgress = progress
          files.update(id, (current) => ({ ...current, uploadState: { status: "uploading", progress } }))
        },
      }, { runtimeKey })
      if (stopped()) {
        deleteUpload(uploaded.id, runtimeKey)
        return
      }
      files.update(id, (current) => ({
        ...current,
        uploadState: { status: "ready", attachmentId: uploaded.id, expiresAt: uploaded.expiresAt },
      }))
      expiryTimers.set(id, setTimeout(() => {
        expiryTimers.delete(id)
        files.update(id, (current) => current.uploadState?.status === "ready" && current.uploadState.attachmentId === uploaded.id
          ? failedUpload(current, "Upload expired. Retry the upload.")
          : current)
      }, Math.max(0, uploaded.expiresAt - Date.now() + 1)))
    } catch (error) {
      if (!stopped()) files.update(id, (current) => failedUpload(current, uploadErrorMessage(error)))
    } finally {
      if (!stopped()) running.delete(id)
    }
  }

  const startQueued = (): void => {
    while (activeUploads < MAX_CONCURRENT_UPLOADS && queue.length > 0) {
      const file = files.find(queue.shift() as string)
      if (file?.uploadState?.status !== "preparing") continue
      activeUploads += 1
      void upload(file).finally(() => {
        activeUploads -= 1
        startQueued()
      })
    }
  }

  return {
    start: (id: string): void => {
      if (queue.includes(id) || running.has(id)) return
      queue.push(id)
      startQueued()
    },
    stop: (id: string): void => {
      running.get(id)?.abort()
      running.delete(id)
      clearTimeout(expiryTimers.get(id))
      expiryTimers.delete(id)
      const queuedIndex = queue.indexOf(id)
      if (queuedIndex >= 0) queue.splice(queuedIndex, 1)
    },
  }
}
