import { unzip, unzipSync, type UnzipFileInfo, type Unzipped } from "fflate"

const MAX_ARCHIVE_BYTES = 20 * 1024 * 1024
const MAX_UNCOMPRESSED_BYTES = 100 * 1024 * 1024
const MAX_ENTRY_BYTES = 25 * 1024 * 1024
const MAX_XML_ENTRY_BYTES = 8 * 1024 * 1024
const MAX_ARCHIVE_ENTRIES = 5_000
const MAX_EMBEDDED_IMAGES = 50
const MAX_EMBEDDED_IMAGE_BYTES = 20 * 1024 * 1024
const MAX_EMBEDDED_IMAGES_BYTES = 40 * 1024 * 1024
const MAX_EXTRACTED_TEXT_CHARS = 2_000_000
const MAX_ODF_SPACES_PER_ELEMENT = 100
const TEXT_TRUNCATION_NOTICE = "\n\n[Document text truncated by PiChamber]\n"

const IMAGE_MIMES = new Map([
  ["png", "image/png"],
  ["jpg", "image/jpeg"],
  ["jpeg", "image/jpeg"],
  ["gif", "image/gif"],
  ["webp", "image/webp"],
])

/** `target` is the path inside the archive; undefined when it points outside. */
type Relationship = { target: string | undefined; type: string }
type Relationships = Map<string, Relationship>

type ExtractedDocumentAttachments = {
  textFile: File
  images: File[]
}

const extensionOf = (name: string): string => {
  const index = name.lastIndexOf(".")
  return index === -1 ? "" : name.slice(index + 1).toLowerCase()
}

const basenameWithoutExtension = (name: string): string => {
  const basename = name.replace(/\\/g, "/").split("/").pop() || "document"
  const index = basename.lastIndexOf(".")
  return (index > 0 ? basename.slice(0, index) : basename).replace(/[^a-zA-Z0-9._-]+/g, "-") || "document"
}

const normalizeArchivePath = (path: string): string | undefined => {
  const segments: string[] = []
  for (const segment of path.replace(/\\/g, "/").split("/")) {
    if (!segment || segment === ".") continue
    if (segment === "..") {
      if (segments.length === 0) return
      segments.pop()
      continue
    }
    segments.push(segment)
  }
  return segments.join("/")
}

/** The folder part of a path with its closing slash, or nothing at the top. */
const directoryOf = (path: string): string => path.slice(0, path.lastIndexOf("/") + 1)

const resolveArchivePath = (sourcePath: string, target: string): string | undefined =>
  normalizeArchivePath(target.startsWith("/") ? target.slice(1) : `${directoryOf(sourcePath)}${target}`)

const decodeXmlCodePoint = (code: string, radix: number): string => {
  const value = Number.parseInt(code, radix)
  if (value < 0 || value > 0x10FFFF || (value >= 0xD800 && value <= 0xDFFF)) return "�"
  return String.fromCodePoint(value)
}

const decodeXml = (value: string): string => value
  .replace(/&#x([0-9a-f]+);/gi, (_, code: string) => decodeXmlCodePoint(code, 16))
  .replace(/&#([0-9]+);/g, (_, code: string) => decodeXmlCodePoint(code, 10))
  .replace(/&lt;/g, "<")
  .replace(/&gt;/g, ">")
  .replace(/&quot;/g, '"')
  .replace(/&apos;/g, "'")
  .replace(/&amp;/g, "&")

const attribute = (tag: string, name: string): string | undefined => {
  const match = tag.match(new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i"))
  return decodeXml(match?.[1] ?? match?.[2] ?? "") || undefined
}

const tagBlocks = (xml: string, tag: string): string[] =>
  Array.from(xml.matchAll(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}>`, "gi")), (match) => match[0])

const textDecoder = new TextDecoder()
const xml = (archive: Unzipped, path: string): string => {
  const bytes = archive[path]
  return bytes ? textDecoder.decode(bytes) : ""
}

const parseRelationships = (archive: Unzipped, sourcePath: string): Relationships => {
  const result: Relationships = new Map()
  const directory = directoryOf(sourcePath)
  const source = xml(archive, `${directory}_rels/${sourcePath.slice(directory.length)}.rels`)
  for (const match of source.matchAll(/<Relationship\b[^>]*\/?\s*>/gi)) {
    const id = attribute(match[0], "Id")
    const target = attribute(match[0], "Target")
    if (!id || !target) continue
    result.set(id, { target: resolveArchivePath(sourcePath, target), type: attribute(match[0], "Type") ?? "" })
  }
  return result
}

const isControlCharacter = (character: string): boolean => {
  const code = character.charCodeAt(0)
  return code <= 0x1F || code === 0x7F
}

const hasControlCharacters = (value: string): boolean => Array.from(value).some(isControlCharacter)

const embeddedImageLabel = (path: string): string => {
  const basename = path.replace(/\\/g, "/").split("/").pop() || "embedded image"
  return Array.from(basename.slice(0, 200), (character) => /[[\]]/.test(character) || isControlCharacter(character) ? "_" : character).join("")
}

/** The bytes each image type starts with, read as one character per byte. */
const IMAGE_SIGNATURES: Record<string, RegExp> = {
  png: /^\x89PNG\r\n\cZ\n/,
  jpg: /^\xFF\xD8\xFF/,
  jpeg: /^\xFF\xD8\xFF/,
  gif: /^GIF8[79]a/,
  webp: /^RIFF[^]{4}WEBP/,
}

const hasValidImageSignature = (bytes: Uint8Array, extension: string): boolean =>
  IMAGE_SIGNATURES[extension].test(String.fromCharCode(...bytes.subarray(0, 12)))

class EmbeddedImages {
  private readonly files: File[] = []
  private readonly filenames = new Map<string, string>()
  private count = 0
  private imageBytes = 0
  private readonly reservedFilenames: Set<string>

  constructor(
    private readonly archive: Unzipped,
    private readonly documentName: string,
    reservedFilenames: string[],
  ) {
    this.reservedFilenames = new Set(Array.from(reservedFilenames, (filename) => filename.toLowerCase()))
  }

  citation(path: string | undefined): string {
    if (!path) return "[Embedded image reference could not be resolved]"
    const normalized = normalizeArchivePath(path)
    if (!normalized) return "[Unsafe embedded image path omitted]"
    const existing = this.filenames.get(normalized)
    if (existing) return `[${existing}]`

    const bytes = this.archive[normalized]
    const extension = extensionOf(normalized)
    const mime = IMAGE_MIMES.get(extension)
    const label = embeddedImageLabel(normalized)
    if (!bytes || !mime) return `[Unsupported embedded image omitted: ${label}]`
    if (!hasValidImageSignature(bytes, extension)) return `[Invalid embedded image omitted: ${label}]`
    if (
      this.files.length >= MAX_EMBEDDED_IMAGES
      || bytes.byteLength > MAX_EMBEDDED_IMAGE_BYTES
      || this.imageBytes + bytes.byteLength > MAX_EMBEDDED_IMAGES_BYTES
    ) {
      return `[Embedded image omitted by attachment limits: ${label}]`
    }

    const outputExtension = extension === "jpeg" ? "jpg" : extension
    let filename: string
    do {
      this.count += 1
      filename = `${basenameWithoutExtension(this.documentName)}-image-${this.count}.${outputExtension}`
    } while (this.reservedFilenames.has(filename.toLowerCase()))
    this.reservedFilenames.add(filename.toLowerCase())
    this.filenames.set(normalized, filename)
    this.files.push(new File([bytes], filename, { type: mime }))
    this.imageBytes += bytes.byteLength
    return `[${filename}]`
  }

  all(): File[] {
    return this.files
  }
}

/** The text of one Word or PowerPoint paragraph or picture, with its images named in place. */
const inlineText = (block: string, relationships: Relationships, images: EmbeddedImages): string => {
  const tokens = /<(?:w:t|a:t)\b[^>]*>([\s\S]*?)<\/(?:w:t|a:t)>|<w:tab\b[^>]*\/?>|<(?:w:br|a:br)\b[^>]*\/?>|<(?:a:blip|v:imagedata)\b[^>]*>/gi
  return Array.from(block.matchAll(tokens), ([token, text]) => {
    if (text !== undefined) return decodeXml(text).replace(/<[^>]+>/g, "")
    if (/^<w:tab/i.test(token)) return "\t"
    if (/^<[wa]:br/i.test(token)) return "\n"
    const id = attribute(token, "r:embed") ?? attribute(token, "r:id") ?? ""
    return `\n${images.citation(relationships.get(id)?.target)}\n`
  }).join("").replace(/[ \t]+\n/g, "\n").trim()
}

/** The text of every paragraph in one part of the archive. */
const paragraphs = (archive: Unzipped, path: string, tag: string, images: EmbeddedImages): string[] => {
  const relationships = parseRelationships(archive, path)
  return tagBlocks(xml(archive, path), tag).map((block) => inlineText(block, relationships, images)).filter(Boolean)
}

const extractDocx = (archive: Unzipped, images: EmbeddedImages): string[] | undefined => {
  const documentPath = "word/document.xml"
  if (!xml(archive, documentPath)) return
  const sections = ["# Document", ...paragraphs(archive, documentPath, "w:p", images)]

  const extras = Object.keys(archive)
    .filter((path) => /^word\/(?:header|footer)\d+\.xml$/i.test(path))
    .sort()
  for (const path of extras) {
    const content = paragraphs(archive, path, "w:p", images)
    if (content.length > 0) sections.push(`## ${path.includes("header") ? "Header" : "Footer"}`, ...content)
  }
  return sections
}

const slideNumber = (path: string): number => Number(path.match(/^ppt\/slides\/slide(\d+)\.xml$/i)?.[1] ?? 0)

const extractPptx = (archive: Unzipped, images: EmbeddedImages): string[] | undefined => {
  const slidePaths = Object.keys(archive).filter(slideNumber).sort((left, right) => slideNumber(left) - slideNumber(right))
  if (slidePaths.length === 0) return
  const sections: string[] = ["# Presentation"]

  slidePaths.forEach((slidePath, index) => {
    const relationships = parseRelationships(archive, slidePath)
    const content = Array.from(
      xml(archive, slidePath).matchAll(/<a:p\b[^>]*>[\s\S]*?<\/a:p>|<p:pic\b[^>]*>[\s\S]*?<\/p:pic>/gi),
      (match) => inlineText(match[0], relationships, images),
    ).filter(Boolean)
    sections.push(`## Slide ${index + 1}`, ...(content.length > 0 ? content : ["[Empty slide]"]))

    const notesPath = Array.from(relationships.values()).find(({ type }) => type.endsWith("/notesSlide"))?.target
    const notes = notesPath ? paragraphs(archive, notesPath, "a:p", images) : []
    if (notes.length > 0) sections.push(`### Slide ${index + 1} notes`, ...notes)
  })
  return sections
}

const columnName = (index: number): string => {
  let value = index + 1
  let result = ""
  while (value > 0) {
    value -= 1
    result = String.fromCharCode(65 + (value % 26)) + result
    value = Math.floor(value / 26)
  }
  return result
}

/** The text of every `<t>` run inside a cell or shared string. */
const runText = (source: string): string =>
  Array.from(source.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/gi), (match) => decodeXml(match[1]).replace(/<[^>]+>/g, "")).join("")

const cellValue = (cell: string, sharedStrings: string[]): string => {
  const type = attribute(cell.match(/^<c\b[^>]*>/i)?.[0] ?? "", "t")
  if (type === "inlineStr") return runText(cell)
  const value = cell.match(/<v\b[^>]*>([\s\S]*?)<\/v>/i)?.[1] ?? ""
  if (type === "s") return sharedStrings[Number(value)] ?? ""
  if (type === "b") return value === "1" ? "TRUE" : "FALSE"
  return decodeXml(value)
}

const drawingCitations = (archive: Unzipped, worksheetPath: string, images: EmbeddedImages): string[] => {
  const worksheetXml = xml(archive, worksheetPath)
  const worksheetRelationships = parseRelationships(archive, worksheetPath)
  const output: string[] = []
  for (const drawing of worksheetXml.matchAll(/<drawing\b[^>]*r:id=(?:"([^"]+)"|'([^']+)')[^>]*\/?\s*>/gi)) {
    const drawingPath = worksheetRelationships.get(drawing[1] ?? drawing[2])?.target
    if (!drawingPath) continue
    const drawingXml = xml(archive, drawingPath)
    const drawingRelationships = parseRelationships(archive, drawingPath)
    for (const anchor of drawingXml.matchAll(/<xdr:(?:oneCellAnchor|twoCellAnchor)\b[^>]*>([\s\S]*?)<\/xdr:(?:oneCellAnchor|twoCellAnchor)>/gi)) {
      const content = anchor[1]
      const column = Number(content.match(/<xdr:col>(\d+)<\/xdr:col>/i)?.[1] ?? 0)
      const row = Number(content.match(/<xdr:row>(\d+)<\/xdr:row>/i)?.[1] ?? 0)
      const imageId = content.match(/<a:blip\b[^>]*r:embed=(?:"([^"]+)"|'([^']+)')[^>]*>/i)
      const target = drawingRelationships.get(imageId?.[1] ?? imageId?.[2] ?? "")?.target
      output.push(`Image at ${columnName(column)}${row + 1}: ${images.citation(target)}`)
    }
  }
  return output
}

const extractXlsx = (archive: Unzipped, images: EmbeddedImages): string[] | undefined => {
  const workbookPath = "xl/workbook.xml"
  const workbookXml = xml(archive, workbookPath)
  if (!workbookXml) return
  const workbookRelationships = parseRelationships(archive, workbookPath)
  const sharedStrings = tagBlocks(xml(archive, "xl/sharedStrings.xml"), "si").map(runText)
  const sections: string[] = ["# Workbook"]

  for (const sheet of workbookXml.matchAll(/<sheet\b[^>]*\/?\s*>/gi)) {
    const name = attribute(sheet[0], "name") ?? "Sheet"
    const worksheetPath = workbookRelationships.get(attribute(sheet[0], "r:id") ?? "")?.target
    if (!worksheetPath) continue
    sections.push(`## Sheet: ${name}`)

    const rows: string[] = []
    for (const row of tagBlocks(xml(archive, worksheetPath), "row")) {
      const cells = Array.from(row.matchAll(/<c\b[^>]*>[\s\S]*?<\/c>/gi), (match) => {
        const tag = match[0].match(/^<c\b[^>]*>/i)?.[0] ?? ""
        const reference = attribute(tag, "r") ?? "?"
        return `${reference}: ${cellValue(match[0], sharedStrings)}`
      }).filter((value) => !value.endsWith(": "))
      if (cells.length > 0) rows.push(cells.join(" | "))
    }
    sections.push(...(rows.length > 0 ? rows : ["[Empty sheet]"]), ...drawingCitations(archive, worksheetPath, images))
  }
  return sections
}

/** OpenDocument files keep their whole text here. */
const ODF_CONTENT_PATH = "content.xml"

const expandOdfSpaces = (tag: string): string => {
  const rawCount = attribute(tag, "text:c")
  if (!rawCount) return " "

  const count = Number(rawCount)
  if (Number.isSafeInteger(count) && count > 0 && count <= MAX_ODF_SPACES_PER_ELEMENT) return " ".repeat(count)

  const omitted = Number.isSafeInteger(count) && count > MAX_ODF_SPACES_PER_ELEMENT
    ? `${count - MAX_ODF_SPACES_PER_ELEMENT} additional spaces omitted`
    : "Additional spaces omitted"
  return `${" ".repeat(MAX_ODF_SPACES_PER_ELEMENT)}[${omitted}]`
}

const odfImage = (tag: string, images: EmbeddedImages): string =>
  images.citation(resolveArchivePath(ODF_CONTENT_PATH, attribute(tag, "xlink:href") ?? ""))

const odfInlineText = (source: string, images: EmbeddedImages): string => decodeXml(
  source
    .replace(/<draw:image\b[^>]*>/gi, (tag) => `\n${odfImage(tag, images)}\n`)
    .replace(/<text:tab\b[^>]*\/?\s*>/gi, "\t")
    .replace(/<text:line-break\b[^>]*\/?\s*>/gi, "\n")
    .replace(/<text:s\b[^>]*\/?\s*>/gi, expandOdfSpaces)
    .replace(/<[^>]+>/g, ""),
).replace(/[ \t]+\n/g, "\n").trim()

/** The text of every paragraph and heading, and the images between them. */
const odfContent = (source: string, images: EmbeddedImages): string[] => Array.from(
  source.matchAll(/<text:(p|h)\b[^>]*>[\s\S]*?<\/text:\1>|<draw:image\b[^>]*>/gi),
  ([block, paragraph]) => paragraph ? odfInlineText(block, images) : odfImage(block, images),
).filter(Boolean)

const extractOdt = (content: string, images: EmbeddedImages): string[] => ["# Document", ...odfContent(content, images)]

const extractOdp = (content: string, images: EmbeddedImages): string[] => ["# Presentation", ...tagBlocks(content, "draw:page").flatMap((page, index) => {
  const name = attribute(page.match(/^<draw:page\b[^>]*>/i)?.[0] ?? "", "draw:name") ?? String(index + 1)
  return [`## Slide: ${name}`, ...odfContent(page, images)]
})]

const extractOds = (content: string, images: EmbeddedImages): string[] => {
  const sections = ["# Workbook"]
  for (const table of tagBlocks(content, "table:table")) {
    const openTag = table.match(/^<table:table\b[^>]*>/i)?.[0] ?? ""
    sections.push(`## Sheet: ${attribute(openTag, "table:name") ?? "Sheet"}`)
    for (const shapes of tagBlocks(table, "table:shapes")) sections.push(...odfContent(shapes, images))
    for (const row of tagBlocks(table, "table:table-row")) {
      const cells = tagBlocks(row, "table:table-cell").map((cell) => odfContent(cell, images).join(" "))
      if (cells.some(Boolean)) sections.push(cells.join(" | "))
    }
  }
  return sections
}

/** Checks entry sizes one by one: first the sizes the archive claims, then the real ones. */
const createSizeCheck = () => {
  let totalBytes = 0
  return (path: string, bytes: number): void => {
    totalBytes += bytes
    if (bytes > MAX_ENTRY_BYTES) throw new Error("Document contains an oversized file")
    if (/\.(?:xml|rels)$/i.test(path) && bytes > MAX_XML_ENTRY_BYTES) {
      throw new Error("Document contains XML that is too large to process safely")
    }
    if (totalBytes > MAX_UNCOMPRESSED_BYTES) throw new Error("Document expands beyond the 100 MB safety limit")
  }
}

const createArchiveEntryValidator = () => {
  let entries = 0
  const checkSize = createSizeCheck()

  return (info: UnzipFileInfo): void => {
    entries += 1
    if (entries > MAX_ARCHIVE_ENTRIES) throw new Error("Document contains too many files")
    checkSize(info.name, info.originalSize)
    const normalized = normalizeArchivePath(info.name)
    const canonicalName = info.name.endsWith("/") ? info.name.slice(0, -1) : info.name
    if (
      !normalized
      || normalized !== canonicalName
      || info.name.includes("\\")
      || /^[a-z]:/i.test(info.name)
      || hasControlCharacters(info.name)
    ) {
      throw new Error("Document contains an unsafe file path")
    }
  }
}

const shouldExtractArchiveEntry = (info: UnzipFileInfo): boolean => {
  const extension = extensionOf(info.name)
  return extension === "xml" || extension === "rels" || IMAGE_MIMES.has(extension)
}

const unzipArchive = (data: Uint8Array, filter: (info: UnzipFileInfo) => boolean): Promise<Unzipped> => new Promise((resolve, reject) => {
  // Bun's browser-style Blob workers do not reliably run fflate's async decoder, so tests decode here.
  if ("Bun" in globalThis) resolve(unzipSync(data, { filter }))
  else unzip(data, { filter }, (error, archive) => error ? reject(error) : resolve(archive))
})

const unzipDocument = async (file: File): Promise<Unzipped> => {
  if (file.size > MAX_ARCHIVE_BYTES) throw new Error("Document exceeds the 20 MB attachment limit")
  const data = new Uint8Array(await file.arrayBuffer())
  const validateEntry = createArchiveEntryValidator()
  await unzipArchive(data, (info) => {
    validateEntry(info)
    return false
  })
  const archive = await unzipArchive(data, shouldExtractArchiveEntry)
  const checkSize = createSizeCheck()
  for (const [path, bytes] of Object.entries(archive)) checkSize(path, bytes.byteLength)
  return archive
}

/** The document's sections, or undefined when its main part is missing. */
type DocumentReader = (archive: Unzipped, images: EmbeddedImages) => string[] | undefined

const readOdf = (read: (content: string, images: EmbeddedImages) => string[]): DocumentReader => (archive, images) => {
  const content = xml(archive, ODF_CONTENT_PATH)
  return content ? read(content, images) : undefined
}

const DOCUMENT_READERS = new Map<string, DocumentReader>([
  ["docx", extractDocx],
  ["pptx", extractPptx],
  ["xlsx", extractXlsx],
  ["odt", readOdf(extractOdt)],
  ["odp", readOdf(extractOdp)],
  ["ods", readOdf(extractOds)],
])

const boundExtractedText = (text: string, imageFilenames: Set<string>): string => {
  if (text.length <= MAX_EXTRACTED_TEXT_CHARS) return text

  let end = MAX_EXTRACTED_TEXT_CHARS - TEXT_TRUNCATION_NOTICE.length
  const lastOpenBracket = text.lastIndexOf("[", end - 1)
  const lastCloseBracket = text.lastIndexOf("]", end - 1)
  if (lastOpenBracket > lastCloseBracket) {
    const nextCloseBracket = text.indexOf("]", lastOpenBracket)
    const candidate = nextCloseBracket === -1 ? "" : text.slice(lastOpenBracket + 1, nextCloseBracket)
    if (imageFilenames.has(candidate)) end = lastOpenBracket
  }
  return `${text.slice(0, end)}${TEXT_TRUNCATION_NOTICE}`
}

export const extractDocumentAttachments = async (
  file: File,
  reservedFilenames: string[],
): Promise<ExtractedDocumentAttachments | undefined> => {
  const readDocument = DOCUMENT_READERS.get(extensionOf(file.name))
  if (!readDocument) return
  const archive = await unzipDocument(file)
  const images = new EmbeddedImages(archive, file.name, reservedFilenames)
  const sections = readDocument(archive, images)
  if (!sections) return
  const extractedImages = images.all()
  const imageFilenames = new Set(extractedImages.map((image) => image.name))
  const boundedText = boundExtractedText(`${sections.join("\n\n")}\n`, imageFilenames)
  const citations = new Set(Array.from(boundedText.matchAll(/\[([^\]\r\n]+)\]/g), (match) => match[1]))
  return {
    textFile: new File([boundedText], file.name, { type: "text/plain" }),
    images: extractedImages.filter((image) => citations.has(image.name)),
  }
}
