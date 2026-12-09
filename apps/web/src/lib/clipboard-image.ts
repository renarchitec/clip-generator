export const SUPPORTED_CLIPBOARD_IMAGE_MIMES = [
  "image/png",
  "image/webp",
  "image/jpeg",
] as const

export type SupportedClipboardImageMime =
  (typeof SUPPORTED_CLIPBOARD_IMAGE_MIMES)[number]

export { MEDIA_IMAGE_MAX_BYTES } from "@clipper/shared"
export const WATERMARK_IMAGE_MAX_BYTES = 2 * 1024 * 1024

export type ClipboardImageErrorCode =
  | "unsupported"
  | "denied"
  | "empty"
  | "failed"

export type ClipboardReadResult =
  | { ok: true; files: File[] }
  | { ok: false; error: ClipboardImageErrorCode }

export type ClipboardImageMessageMap = {
  unsupported: string
  denied: string
  empty: string
  failed: string
}

export type ExtractedClipboardImage = {
  blob: Blob
  name: string
  mimeType: string
}

const MIME_EXTENSIONS: Record<SupportedClipboardImageMime, string> = {
  "image/png": "png",
  "image/webp": "webp",
  "image/jpeg": "jpg",
}

const GENERIC_CLIPBOARD_NAME_RE = /^(?:image|clipboard|blob|pasted-image)(?:\.[a-z0-9]+)?$/i

function normalizeMime(raw: string | undefined | null): string {
  const cleaned = (raw ?? "").toLowerCase().split(";")[0]?.trim() ?? ""
  return cleaned === "image/jpg" ? "image/jpeg" : cleaned
}

function isSupportedClipboardImageMime(
  mimeType: string,
): mimeType is SupportedClipboardImageMime {
  const normalized = normalizeMime(mimeType)
  return (SUPPORTED_CLIPBOARD_IMAGE_MIMES as readonly string[]).includes(normalized)
}

function mimePriority(mimeType: string): number {
  const idx = SUPPORTED_CLIPBOARD_IMAGE_MIMES.indexOf(
    normalizeMime(mimeType) as SupportedClipboardImageMime,
  )
  return idx === -1 ? SUPPORTED_CLIPBOARD_IMAGE_MIMES.length : idx
}

function pad2(value: number): string {
  return String(value).padStart(2, "0")
}

function buildPastedImageName(
  mimeType: SupportedClipboardImageMime,
  index = 0,
  now = new Date(),
): string {
  const stamp = [
    now.getFullYear(),
    pad2(now.getMonth() + 1),
    pad2(now.getDate()),
  ].join("") +
    "-" +
    [pad2(now.getHours()), pad2(now.getMinutes()), pad2(now.getSeconds())].join("")
  const suffix = index > 0 ? `-${index + 1}` : ""
  return `pasted-image-${stamp}${suffix}.${MIME_EXTENSIONS[mimeType]}`
}

function resolveImageFileName(
  originalName: string | undefined,
  mimeType: SupportedClipboardImageMime,
  index: number,
  now?: Date,
): string {
  const trimmed = (originalName ?? "").trim()
  if (!trimmed || GENERIC_CLIPBOARD_NAME_RE.test(trimmed)) {
    return buildPastedImageName(mimeType, index, now)
  }
  const ext = MIME_EXTENSIONS[mimeType]
  if (/\.[a-z0-9]+$/i.test(trimmed)) {
    return trimmed.replace(/\.[a-z0-9]+$/i, `.${ext}`)
  }
  return `${trimmed}.${ext}`
}

async function decodeImageToCanvas(blob: Blob): Promise<HTMLCanvasElement | null> {
  if (typeof document === "undefined") return null

  if (typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(blob)
      try {
        if (bitmap.width > 0 && bitmap.height > 0) {
          const canvas = document.createElement("canvas")
          canvas.width = bitmap.width
          canvas.height = bitmap.height
          const ctx = canvas.getContext("2d")
          if (!ctx) return null
          ctx.drawImage(bitmap, 0, 0)
          return canvas
        }
      } finally {
        bitmap.close()
      }
    } catch {
      // Fall through to HTMLImageElement decoding for WebKit formats like TIFF/SVG.
    }
  }

  if (typeof Image === "undefined" || typeof URL === "undefined") return null
  const url = URL.createObjectURL(blob)
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const element = new Image()
      element.onload = () => resolve(element)
      element.onerror = () => reject(new Error("Image decode failed"))
      element.src = url
    })
    const width = img.naturalWidth || img.width
    const height = img.naturalHeight || img.height
    if (width <= 0 || height <= 0) return null
    const canvas = document.createElement("canvas")
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext("2d")
    if (!ctx) return null
    ctx.drawImage(img, 0, 0)
    return canvas
  } catch {
    return null
  } finally {
    URL.revokeObjectURL(url)
  }
}

async function convertBlobToPng(blob: Blob): Promise<Blob | null> {
  const canvas = await decodeImageToCanvas(blob)
  if (!canvas) return null
  return await new Promise<Blob | null>((resolve) => {
    canvas.toBlob((result) => resolve(result && result.size > 0 ? result : null), "image/png")
  })
}

async function normalizeClipboardImage(
  blob: Blob,
  options?: { name?: string; mimeType?: string; index?: number; now?: Date },
): Promise<File | null> {
  const mime = normalizeMime(options?.mimeType || blob.type)
  if (!mime.startsWith("image/") || blob.size <= 0) return null
  const index = options?.index ?? 0

  if (isSupportedClipboardImageMime(mime)) {
    const fileName = resolveImageFileName(options?.name, mime, index, options?.now)
    return new File([blob], fileName, { type: mime })
  }

  const converted = await convertBlobToPng(blob)
  if (!converted) return null
  const fileName = resolveImageFileName(options?.name, "image/png", index, options?.now)
  return new File([converted], fileName, { type: "image/png" })
}

const NON_TEXT_INPUT_TYPES = new Set([
  "button",
  "checkbox",
  "color",
  "file",
  "hidden",
  "image",
  "radio",
  "range",
  "reset",
  "submit",
])

export function isEditableTextTarget(
  target: EventTarget | null | undefined,
): boolean {
  if (!target || typeof target !== "object") return false
  const element =
    "tagName" in target && typeof (target as Element).tagName === "string"
      ? (target as Element)
      : "parentElement" in target
        ? (target as Node).parentElement
        : null
  if (!element || typeof element.tagName !== "string") return false

  const tag = element.tagName.toLowerCase()
  if (tag === "textarea") return true
  if (tag === "input") {
    const type = ((element as HTMLInputElement).type || "text").toLowerCase()
    return !NON_TEXT_INPUT_TYPES.has(type)
  }
  if ((element as HTMLElement).isContentEditable === true) return true
  if (typeof element.closest === "function") {
    return Boolean(
      element.closest(
        '[contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]',
      ),
    )
  }
  return false
}

function hasPlainTextPayload(data: DataTransfer): boolean {
  if (typeof data.getData !== "function") return false
  try {
    return data.getData("text/plain").length > 0
  } catch {
    return false
  }
}

/**
 * Synchronously reads raw image blobs from a paste event's DataTransfer.
 * Must run before any await so the caller can decide whether to call event.preventDefault().
 */
export function extractClipboardImagesFromDataTransfer(
  data: DataTransfer | null | undefined,
  options?: { multiple?: boolean; target?: EventTarget | null },
): ExtractedClipboardImage[] {
  if (!data) return []
  // Spreadsheets and word processors copy both text/plain and a cell PNG; let text inputs paste text.
  if (isEditableTextTarget(options?.target) && hasPlainTextPayload(data)) {
    return []
  }
  const multiple = options?.multiple ?? false
  const collected: ExtractedClipboardImage[] = []
  const seen = new Set<string>()

  const pushCandidate = (file: File | null, fallbackType?: string) => {
    if (!file) return
    const mimeType = normalizeMime(file.type || fallbackType)
    if (!mimeType.startsWith("image/")) return
    const key = `${file.name}:${file.size}:${file.lastModified}:${mimeType}`
    if (seen.has(key)) return
    seen.add(key)
    collected.push({ blob: file, name: file.name, mimeType })
  }

  if (data.items && data.items.length > 0) {
    for (const item of Array.from(data.items)) {
      if (item.kind !== "file") continue
      const type = normalizeMime(item.type)
      if (type && !type.startsWith("image/")) continue
      pushCandidate(item.getAsFile(), type)
    }
  }

  if (collected.length === 0 && data.files && data.files.length > 0) {
    for (const file of Array.from(data.files)) {
      pushCandidate(file)
    }
  }

  if (collected.length === 0) return []
  if (multiple) return collected

  const best = [...collected].sort(
    (a, b) => mimePriority(a.mimeType) - mimePriority(b.mimeType),
  )[0]
  return best ? [best] : []
}

export async function prepareClipboardImages(
  rawImages: readonly ExtractedClipboardImage[],
): Promise<File[]> {
  const files: File[] = []
  const now = new Date()
  for (const item of rawImages) {
    const normalized = await normalizeClipboardImage(item.blob, {
      name: item.name,
      mimeType: item.mimeType,
      index: files.length,
      now,
    })
    if (normalized) files.push(normalized)
  }
  return files
}

function classifyClipboardReadError(error: unknown): ClipboardImageErrorCode {
  if (error instanceof DOMException || (error && typeof error === "object" && "name" in error)) {
    const name = String((error as { name?: unknown }).name ?? "")
    if (name === "NotAllowedError" || name === "SecurityError") return "denied"
    if (name === "NotFoundError") return "empty"
  }
  return "failed"
}

function pickBestClipboardType(types: readonly string[]): string | null {
  const imageTypes = types
    .map((type) => ({ raw: type, normalized: normalizeMime(type) }))
    .filter((entry) => entry.normalized.startsWith("image/"))
  if (imageTypes.length === 0) return null
  imageTypes.sort(
    (a, b) => mimePriority(a.normalized) - mimePriority(b.normalized),
  )
  return imageTypes[0]?.raw ?? null
}

export async function readClipboardImages(options?: {
  multiple?: boolean
}): Promise<ClipboardReadResult> {
  if (typeof navigator === "undefined" || typeof navigator.clipboard?.read !== "function") {
    return { ok: false, error: "unsupported" }
  }

  let items: ClipboardItems
  try {
    items = await navigator.clipboard.read()
  } catch (error) {
    return { ok: false, error: classifyClipboardReadError(error) }
  }

  const multiple = options?.multiple ?? false
  const files: File[] = []
  const now = new Date()
  let sawImage = false

  for (const item of items) {
    const chosenType = pickBestClipboardType(item.types)
    if (!chosenType) continue
    sawImage = true
    try {
      const blob = await item.getType(chosenType)
      const file = await normalizeClipboardImage(blob, {
        mimeType: chosenType,
        index: files.length,
        now,
      })
      if (file) {
        files.push(file)
        if (!multiple) break
      }
    } catch {
      // Keep scanning remaining items if one flavor cannot be read.
    }
  }

  if (files.length > 0) return { ok: true, files }
  return { ok: false, error: sawImage ? "failed" : "empty" }
}

export function validateClipboardImage(
  file: Pick<File, "type" | "size">,
  maxBytes: number,
): "ok" | "type" | "size" {
  if (!isSupportedClipboardImageMime(file.type)) return "type"
  if (file.size <= 0) return "type"
  if (file.size > maxBytes) return "size"
  return "ok"
}

export function clipboardImageErrorMessage(
  code: ClipboardImageErrorCode,
  messages: ClipboardImageMessageMap,
): string {
  return messages[code]
}
