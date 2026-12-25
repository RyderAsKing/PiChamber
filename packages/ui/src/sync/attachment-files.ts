/** What the file picker offers. Dropped and pasted files are not limited to it. */
const ACCEPTED_MIME_TYPES = `
  image/png image/jpeg image/gif image/webp image/heic image/heif application/pdf
  application/zip application/x-zip-compressed application/gzip application/x-tar application/x-7z-compressed
  application/vnd.openxmlformats-officedocument.wordprocessingml.document
  application/vnd.openxmlformats-officedocument.presentationml.presentation
  application/vnd.openxmlformats-officedocument.spreadsheetml.sheet
  application/vnd.oasis.opendocument.text
  application/vnd.oasis.opendocument.presentation
  application/vnd.oasis.opendocument.spreadsheet
  text/* application/json application/ld+json application/toml application/x-toml application/x-yaml
  application/xml application/yaml
`
const ACCEPTED_EXTENSIONS = `
  .bat .c .cc .cjs .cmd .conf .cpp .cs .css .csv .cts .dart .diff .docx .drawio .env .erl .ex .exs
  .fs .fsx .go .gql .graphql .h .har .hh .hcl .heic .heif .hpp .hrl .htm .html .ini .ipynb .java .jl
  .js .json .jsonl .jsx .kt .kts .log .lua .md .mdx .mjs .mts .ndjson .odp .ods .odt .patch .php
  .proto .pptx .ps1 .py .r .rb .rs .sass .scala .scss .sh .sol .sql .svelte .svg .swift .tf .toml
  .ts .tsx .txt .vue .xml .xlsx .yaml .yml .zig .zip .7z .gz .rar .tar .tgz .zsh
`

export const ATTACHMENT_ACCEPT = `${ACCEPTED_MIME_TYPES}${ACCEPTED_EXTENSIONS}`.trim().split(/\s+/).join(",")

export type AttachmentInputModality = "text" | "image" | "pdf" | "audio" | "video"

const inputModality = (mimeType: string): AttachmentInputModality | undefined => {
  const type = mimeType.toLowerCase().split(";", 1)[0].trim()
  if (type === "application/pdf") return "pdf"
  return (["image", "audio", "video", "text"] as const).find((modality) => type.startsWith(`${modality}/`))
}

export const getUnsupportedAttachmentInputs = <T extends { mimeType: string }>(
  attachments: T[],
  supportedInputModalities: string[],
): Array<{ attachment: T; modality: AttachmentInputModality }> => {
  const supported = new Set(supportedInputModalities.map((modality) => modality.toLowerCase()))
  return attachments.flatMap((attachment) => {
    const modality = inputModality(attachment.mimeType)
    return modality && !supported.has(modality) ? [{ attachment, modality }] : []
  })
}

const SUPPORTED_BINARY_EXTENSIONS = new Map<string, string>([
  ["gif", "image/gif"],
  ["jpeg", "image/jpeg"],
  ["jpg", "image/jpeg"],
  ["pdf", "application/pdf"],
  ["png", "image/png"],
  ["webp", "image/webp"],
])
const SUPPORTED_BINARY_MIMES = new Set(SUPPORTED_BINARY_EXTENSIONS.values())
const TEXT_MIMES = new Set([
  "application/json",
  "application/ld+json",
  "application/toml",
  "application/x-toml",
  "application/x-yaml",
  "application/xml",
  "application/yaml",
  "image/svg+xml",
])
const ATTACHMENT_SAMPLE_BYTES = 4096
const DOCUMENT_EXTENSIONS = new Set(["docx", "pptx", "xlsx", "odt", "odp", "ods"])
const REDACTED = "[REDACTED]"
const OMITTED = "[OMITTED BY PICHAMBER]"
const SENSITIVE_NAMES = /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|api[-_]?key|client[-_]?secret|password|secret|access[-_]?token|refresh[-_]?token|id[-_]?token|token)$/i

type PreparedAttachmentFile = {
  file: File
  mimeType: string
}

const extensionOf = (name: string): string => {
  const index = name.lastIndexOf(".")
  return index === -1 ? "" : name.slice(index + 1).toLowerCase()
}

const declaredMimeOf = (file: File): string => file.type.split(";", 1)[0]?.trim().toLowerCase() ?? ""

const looksLikeText = async (file: File): Promise<boolean> => {
  const bytes = new Uint8Array(await file.slice(0, ATTACHMENT_SAMPLE_BYTES).arrayBuffer())
  if (bytes.includes(0)) return false
  const controlBytes = bytes.filter((byte) => byte < 9 || (byte > 13 && byte < 32)).length
  return controlBytes <= bytes.length * 0.3
}

const attachmentMime = async (file: File): Promise<string> => {
  const type = declaredMimeOf(file)
  if (SUPPORTED_BINARY_MIMES.has(type)) return type
  const fallback = SUPPORTED_BINARY_EXTENSIONS.get(extensionOf(file.name))
  if ((!type || type === "application/octet-stream") && fallback) return fallback
  if (type.startsWith("text/") || TEXT_MIMES.has(type) || type.endsWith("+json") || type.endsWith("+xml") || await looksLikeText(file)) {
    return "text/plain"
  }
  return type || "application/octet-stream"
}

const sourceText = (source: unknown): string => {
  if (typeof source === "string") return source
  if (Array.isArray(source)) return source.filter((line): line is string => typeof line === "string").join("")
  return ""
}

const notebookText = (value: unknown, filename: string): string | undefined => {
  if (!value || typeof value !== "object") return
  const notebook = value as { cells?: unknown; metadata?: { kernelspec?: { language?: unknown } } }
  if (!Array.isArray(notebook.cells)) return
  const language = typeof notebook.metadata?.kernelspec?.language === "string"
    ? notebook.metadata.kernelspec.language
    : ""
  const sections = [`# Notebook: ${filename}`]

  notebook.cells.forEach((rawCell, index) => {
    if (!rawCell || typeof rawCell !== "object") return
    const cell = rawCell as { cell_type?: unknown; source?: unknown; outputs?: unknown }
    const content = sourceText(cell.source).trimEnd()
    if (cell.cell_type === "markdown") {
      sections.push(`## Markdown cell ${index + 1}\n\n${content}`)
      return
    }
    if (cell.cell_type !== "code") return

    sections.push(`## Code cell ${index + 1}\n\n\`\`\`${language}\n${content}\n\`\`\``)
    if (!Array.isArray(cell.outputs)) return
    const outputs: string[] = []
    for (const rawOutput of cell.outputs) {
      if (!rawOutput || typeof rawOutput !== "object") continue
      const output = rawOutput as { text?: unknown; traceback?: unknown; data?: unknown; ename?: unknown; evalue?: unknown }
      const text = sourceText(output.text) || sourceText(output.traceback)
      if (text) {
        outputs.push(text.trimEnd())
        continue
      }
      if (output.data && typeof output.data === "object") {
        const data = output.data as Record<string, unknown>
        const plain = sourceText(data["text/plain"])
        if (plain) outputs.push(plain.trimEnd())
        const omitted = Object.keys(data).filter((type) => type !== "text/plain")
        if (omitted.length > 0) outputs.push(`[Non-text output omitted: ${omitted.join(", ")}]`)
        continue
      }
      if (typeof output.ename === "string" || typeof output.evalue === "string") {
        outputs.push(`${String(output.ename ?? "Error")}: ${String(output.evalue ?? "")}`.trimEnd())
      }
    }
    if (outputs.length > 0) sections.push(`### Output\n\n${outputs.join("\n\n")}`)
  })

  return `${sections.join("\n\n")}\n`
}

const redactUrl = (value: string): string => {
  try {
    const url = new URL(value)
    for (const name of Array.from(url.searchParams.keys())) {
      if (SENSITIVE_NAMES.test(name)) url.searchParams.set(name, REDACTED)
    }
    return url.toString()
  } catch {
    return value
  }
}

const sanitizeHarValue = (value: unknown, key?: string): unknown => {
  if (key && SENSITIVE_NAMES.test(key)) return REDACTED
  if (key === "cookies" && Array.isArray(value)) {
    return value.map((cookie) => {
      if (!cookie || typeof cookie !== "object") return cookie
      return { ...(cookie as Record<string, unknown>), value: REDACTED }
    })
  }
  if (key === "text" || key === "encoding") return OMITTED
  if (typeof value === "string") return key === "url" ? redactUrl(value) : value
  if (Array.isArray(value)) return value.map((item) => sanitizeHarValue(item))
  if (!value || typeof value !== "object") return value

  const record = value as Record<string, unknown>
  const sensitiveEntry = typeof record.name === "string" && SENSITIVE_NAMES.test(record.name)
  return Object.fromEntries(Object.entries(record).map(([entryKey, entryValue]) => [
    entryKey,
    sensitiveEntry && entryKey === "value" ? REDACTED : sanitizeHarValue(entryValue, entryKey),
  ]))
}

const prepareStructuredText = async (file: File, extension: "har" | "ipynb"): Promise<File | undefined> => {
  const text = await file.text()
  const textFile = (content: string) => new File([content], file.name, { type: "text/plain" })
  try {
    const value: unknown = JSON.parse(text)
    if (extension === "har") return textFile(`${JSON.stringify(sanitizeHarValue(value), null, 2)}\n`)
    return textFile(notebookText(value, file.name) ?? text)
  } catch {
    // A broken notebook is still useful as plain text. A broken HAR may hold secrets, so it is refused.
    return extension === "har" ? undefined : textFile(text)
  }
}

const convertHeicToJpeg = async (file: File): Promise<File | undefined> => {
  try {
    const heic2any = (await import("heic2any")).default
    const converted = await heic2any({ blob: file, toType: "image/jpeg", quality: 0.9 })
    const blob = Array.isArray(converted) ? converted[0] : converted
    if (!blob) return
    const filename = file.name.replace(/\.(heic|heif)$/i, ".jpg")
    return new File([blob], filename, { type: "image/jpeg" })
  } catch (error) {
    console.warn("Failed to convert HEIC attachment to JPEG", error)
    return
  }
}

const prepareAttachmentFile = async (file: File): Promise<PreparedAttachmentFile | undefined> => {
  const extension = extensionOf(file.name)
  const type = declaredMimeOf(file)
  if (type === "image/heic" || type === "image/heif" || extension === "heic" || extension === "heif") {
    const converted = await convertHeicToJpeg(file)
    return converted && { file: converted, mimeType: "image/jpeg" }
  }
  if (extension === "har" || extension === "ipynb") {
    const prepared = await prepareStructuredText(file, extension)
    return prepared && { file: prepared, mimeType: "text/plain" }
  }
  return { file, mimeType: await attachmentMime(file) }
}

/** One file to upload, or a document's text followed by its images. Undefined when it cannot be read. */
export const prepareAttachmentFiles = async (
  file: File,
  reservedFilenames: string[],
): Promise<PreparedAttachmentFile[] | undefined> => {
  if (!DOCUMENT_EXTENSIONS.has(extensionOf(file.name))) {
    const prepared = await prepareAttachmentFile(file)
    return prepared && [prepared]
  }

  const { extractDocumentAttachments } = await import("./document-attachments")
  const extracted = await extractDocumentAttachments(file, reservedFilenames)
  if (!extracted) return
  const prepared: PreparedAttachmentFile[] = [{ file: extracted.textFile, mimeType: "text/plain" }]
  for (const image of extracted.images) {
    const output = await prepareAttachmentFile(image)
    if (!output?.mimeType.startsWith("image/")) return
    prepared.push(output)
  }
  return prepared
}
