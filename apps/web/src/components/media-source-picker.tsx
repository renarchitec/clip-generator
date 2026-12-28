import { SplitChoice } from "./split-choice"
import { ClipboardPaste } from "lucide-react"
import { useRef, useState, type ClipboardEvent } from "react"
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query"
import { Button } from "./ui/button"
import { Input } from "./ui/input"
import { Badge } from "./ui/badge"
import { Progress } from "./ui/progress"
import { PasteImageButton } from "./paste-image-button"
import {
  api,
  listMedia,
  mediaFileUrl,
  uploadMedia,
  deleteMedia,
  type RecentClip,
} from "@/lib/api"
import {
  clipboardImageErrorMessage,
  extractClipboardImagesFromDataTransfer,
  MEDIA_IMAGE_MAX_BYTES,
  prepareClipboardImages,
  readClipboardImages,
  validateClipboardImage,
} from "@/lib/clipboard-image"
import {
  MEDIA_UPLOAD_MAX_BYTES,
  type PrimaryMediaSource,
} from "@/lib/split-screen"
import { useLanguage } from "@/lib/i18n"
import en from "@/i18n/en.json"
import id from "@/i18n/id.json"
export function useSplitText() {
  return useLanguage().language === "id" ? id : en
}
export function MediaSourcePicker({
  value,
  allowImages = false,
  inline = false,
  onChange,
}: {
  allowImages?: boolean
  inline?: boolean
  value: PrimaryMediaSource
  onChange: (source: PrimaryMediaSource) => void
}) {
  const t = useSplitText(),
    client = useQueryClient()
  const urlInput = useRef<HTMLInputElement>(null)
  const [search, setSearch] = useState(""),
    [pct, setPct] = useState(0),
    [fileError, setFileError] = useState(""),
    [pasting, setPasting] = useState(false)
  const media = useQuery({
    queryKey: ["media"],
    queryFn: listMedia,
    enabled: value.kind === "upload",
  })
  const clips = useQuery({
    queryKey: ["clips", "picker"],
    queryFn: () => api<RecentClip[]>("/clips/recent?limit=100"),
    enabled: value.kind === "clip",
  })
  const upload = useMutation({
    mutationFn: (f: File) => uploadMedia(f, setPct),
    onSuccess: (m) => {
      void client.invalidateQueries({ queryKey: ["media"] })
      onChange({
        kind: "upload",
        mediaType: m.mimeType.startsWith("image/") ? "image" : "video",
        mediaId: m.id,
        label: m.name,
        durationSec: m.durationSec,
      })
    },
  })
  const remove = useMutation({
    mutationFn: deleteMedia,
    onSuccess: (_, key) => {
      if (key === value.mediaId) onChange({ kind: "upload" })
      void client.invalidateQueries({ queryKey: ["media"] })
    },
  })
  const items =
    value.kind === "upload"
      ? (media.data ?? []).filter(m => allowImages || !m.mimeType.startsWith("image/")).map((m) => ({
          id: m.id,
          image: m.mimeType.startsWith("image/"),
          title: m.name,
          seconds: m.durationSec,
          size: `${m.width}×${m.height}`,
        }))
      : (clips.data ?? [])
          .filter((c) => c.title.toLowerCase().includes(search.toLowerCase()))
          .map((c) => ({
            id: c.id,
            image: false,
            title: c.title,
            seconds: c.endSec - c.startSec,
            size: "",
          }))
  const query = value.kind === "upload" ? media : clips
  const busy = upload.isPending || pasting
  const pasteMessages = {
    unsupported: t.pasteImageUnsupported,
    denied: t.pasteImageDenied,
    empty: t.pasteImageEmpty,
    failed: t.pasteImageFailed,
  }

  const uploadFile = (file: File) => {
    const isImage = file.type.startsWith("image/")
    if (isImage && !allowImages) return
    setFileError("")
    if (isImage) {
      const verdict = validateClipboardImage(file, MEDIA_IMAGE_MAX_BYTES)
      if (verdict === "type") {
        setFileError(t.pasteImageBadType)
        return
      }
      if (verdict === "size") {
        setFileError(t.pasteImageTooLarge)
        return
      }
    } else if (file.size > MEDIA_UPLOAD_MAX_BYTES) {
      setFileError(t.large)
      return
    }
    setPct(0)
    upload.mutate(file)
  }

  const handlePaste = (event: ClipboardEvent<HTMLDivElement>) => {
    if (!allowImages) return
    const raw = extractClipboardImagesFromDataTransfer(event.clipboardData, {
      multiple: false,
      target: event.target,
    })
    if (raw.length === 0) return
    event.preventDefault()
    event.stopPropagation()
    if (busy) return
    setPasting(true)
    setFileError("")
    void prepareClipboardImages(raw)
      .then((files) => {
        if (!files[0]) {
          setFileError(t.pasteImageFailed)
          return
        }
        uploadFile(files[0])
      })
      .catch(() => {
        setFileError(t.pasteImageFailed)
      })
      .finally(() => setPasting(false))
  }

  const handlePasteClick = async () => {
    if (!allowImages || busy) return
    setPasting(true)
    setFileError("")
    try {
      const result = await readClipboardImages({ multiple: false })
      if (!result.ok) {
        setFileError(clipboardImageErrorMessage(result.error, pasteMessages))
        return
      }
      uploadFile(result.files[0])
    } finally {
      setPasting(false)
    }
  }

  async function pasteLink() {
    const input = urlInput.current
    if (!input) return
    input.focus()
    setFileError("")
    try {
      const url = (await navigator.clipboard.readText()).trim()
      if (!input.isConnected) return
      if (url) onChange({ kind: "url", url })
      else setFileError(t.pasteLinkFailed)
    } catch {
      if (input.isConnected) setFileError(t.pasteLinkFailed)
    }
  }

  return (
    <div
      tabIndex={allowImages ? -1 : undefined}
      className={inline ? "contents" : "min-w-0 space-y-2 outline-none"}
      onPaste={allowImages ? handlePaste : undefined}
    >
      <div className="flex flex-wrap items-center gap-1">
        <div role="group" aria-label={t.source} className="flex flex-wrap gap-1">
          {(["url", "upload", "clip"] as const).map((kind) => (
            <SplitChoice
              selected={kind === value.kind}
              key={kind}
              disabled={busy}
              className="min-h-11 px-2.5 text-xs sm:min-h-8"
              onClick={() => {
                setFileError("")
                if (kind !== value.kind) onChange({ kind })
              }}
            >
              {t[kind]}
            </SplitChoice>
          ))}
        </div>
        {inline && value.kind === "url" && (
          <Button type="button" variant="ghost" size="icon" className="size-11 md:size-9"
            aria-label={t.pasteLink} title={t.pasteLink} onClick={pasteLink}>
            <ClipboardPaste className="size-4" aria-hidden="true" />
          </Button>
        )}
        {allowImages && (
          <PasteImageButton
            label={t.pasteImage}
            busy={pasting}
            disabled={busy}
            onClick={() => void handlePasteClick()}
            className="size-11 sm:size-8"
            iconClassName="size-3.5"
          />
        )}
      </div>
      {value.kind === "url" ? (
        <Input
          ref={urlInput}
          className={inline ? "min-w-0 flex-1 basis-48" : undefined}
          aria-label={t.link}
          placeholder={t.link}
          type="url"
          value={value.url ?? ""}
          onChange={(e) => { setFileError(""); onChange({ kind: "url", url: e.target.value }) }}
        />
      ) : (
        <div className={inline ? "order-last w-full min-w-0 space-y-2" : "contents"}>
          {value.label && (
            <Badge variant="secondary" className="max-w-full truncate">
              {value.label}
            </Badge>
          )}
          {value.kind === "upload" ? (
            <label className="block text-xs">
              {t.file}
              <Input
                disabled={busy}
                type="file"
                accept={allowImages ? ".mp4,.mov,.webm,.png,.jpg,.jpeg,.webp" : ".mp4,.mov,.webm"}
                onChange={(e) => {
                  const f = e.target.files?.[0]
                  e.target.value = ""
                  if (f) uploadFile(f)
                }}
              />
            </label>
          ) : (
            <Input
              aria-label={t.search}
              placeholder={t.search}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          )}
          <div className="max-h-40 space-y-1 overflow-y-auto">
            {items.map((m) => (
              <div key={m.id} className="flex min-w-0 items-center gap-1">
                <SplitChoice
                  selected={
                    m.id ===
                    (value.kind === "upload" ? value.mediaId : value.clipId)
                  }
                  className="min-w-0 flex-1 justify-start overflow-hidden"
                  onClick={() =>
                    onChange({
                      kind: value.kind,
                      ...(value.kind === "upload"
                        ? { mediaId: m.id, mediaType: m.image ? "image" : "video" }
                        : { clipId: m.id }),
                      label: m.title,
                      durationSec: m.seconds,
                    })
                  }
                >
                  {m.image && (
                    <img
                      src={mediaFileUrl(m.id)}
                      alt=""
                      aria-hidden="true"
                      className="size-6 shrink-0 rounded object-cover"
                    />
                  )}
                  <span className="min-w-0 flex-1 truncate text-left">{m.title}</span>
                  <Badge variant="secondary" className="shrink-0">
                    {m.image ? t.image : `${Math.round(m.seconds)}s`} {m.size}
                  </Badge>
                </SplitChoice>
                {value.kind === "upload" && (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="shrink-0"
                    disabled={remove.isPending}
                    aria-label={`${t.delete}: ${m.title}`}
                    onClick={() => remove.mutate(m.id)}
                  >
                    ×
                  </Button>
                )}
              </div>
            ))}
          </div>
          {query.isError ? (
            <Button
              type="button"
              variant="outline"
              onClick={() => void query.refetch()}
            >
              {t.failed} {t.retry}
            </Button>
          ) : (
            !items.length && (
              <p className="text-xs text-muted-foreground">
                {query.isPending ? t.loading : t.empty}
              </p>
            )
          )}
        </div>
      )}
      {upload.isPending && <Progress value={pct} aria-label={t.upload} />}
      {(fileError || upload.isError || remove.isError) && (
        <p role="alert" className="order-last w-full text-xs text-destructive">
          {fileError
            ? fileError
            : upload.isError
              ? t.uploadFailed
              : t.deleteFailed}
        </p>
      )}
    </div>
  )
}
