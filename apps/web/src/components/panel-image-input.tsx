import { useId, useRef, useState, type ClipboardEvent } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Check, Globe, ImageIcon, Images, LoaderCircle, Sparkles, Upload } from "lucide-react"
import { api, listMedia, mediaFileUrl, uploadMedia } from "@/lib/api"
import {
  clipboardImageErrorMessage,
  extractClipboardImagesFromDataTransfer,
  MEDIA_IMAGE_MAX_BYTES,
  prepareClipboardImages,
  readClipboardImages,
  validateClipboardImage,
} from "@/lib/clipboard-image"
import { panelImageAspectRatio, type MediaAssetResponse } from "@/lib/split-screen"
import { Button } from "./ui/button"
import { Input } from "./ui/input"
import { PasteImageButton } from "./paste-image-button"
import { useSplitText } from "./media-source-picker"
import { WebImageSearchPanel } from "./web-image-search-panel"

export function PanelImageInput({
  label,
  pct,
  name,
  mediaId,
  defaultMode = null,
  initialQuery,
  select,
}: {
  label: string
  pct?: number
  name?: string
  mediaId?: string
  defaultMode?: "existing" | "generate" | "web" | null
  initialQuery?: string
  select: (id: string, name: string) => void
}) {
  const t = useSplitText()
  const client = useQueryClient()
  const inputId = useId()
  const promptId = useId()
  const inputRef = useRef<HTMLInputElement>(null)
  const [mode, setMode] = useState<"existing" | "generate" | "web" | null>(defaultMode)
  const [prompt, setPrompt] = useState("")
  const [pasting, setPasting] = useState(false)
  const [pasteError, setPasteError] = useState("")

  const upload = useMutation({
    mutationFn: (file: File) => uploadMedia(file),
  })

  const generate = useMutation({
    mutationFn: () =>
      api<MediaAssetResponse>("/media/generate-image", {
        method: "POST",
        body: JSON.stringify({
          prompt: prompt.trim(),
          aspectRatio: panelImageAspectRatio(pct ?? 25),
        }),
      }),
    onSuccess: (asset) => {
      void client.invalidateQueries({ queryKey: ["media"] })
      upload.reset()
      select(asset.id, asset.name)
      setPrompt("")
      setMode(null)
    },
  })

  const media = useQuery({
    queryKey: ["media"],
    queryFn: listMedia,
    enabled: mode === "existing",
  })

  const existingImages = (media.data ?? []).filter((asset) =>
    asset.mimeType.startsWith("image/"),
  )
  const invalidType = Boolean(upload.data && !upload.data.mimeType.startsWith("image/"))
  const busy = upload.isPending || generate.isPending || pasting
  const hasUploadError = upload.isError || invalidType
  const pasteMessages = {
    unsupported: t.pasteImageUnsupported,
    denied: t.pasteImageDenied,
    empty: t.pasteImageEmpty,
    failed: t.pasteImageFailed,
  }

  const uploadImageFile = (file: File) => {
    setPasteError("")
    const verdict = validateClipboardImage(file, MEDIA_IMAGE_MAX_BYTES)
    if (verdict === "type") {
      setPasteError(t.pasteImageBadType)
      return
    }
    if (verdict === "size") {
      setPasteError(t.pasteImageTooLarge)
      return
    }
    upload.mutate(file, {
      onSuccess: (asset) => {
        if (asset.mimeType.startsWith("image/")) {
          void client.invalidateQueries({ queryKey: ["media"] })
          select(asset.id, asset.name || file.name)
          setMode(null)
        }
      },
    })
  }

  const handlePaste = (event: ClipboardEvent<HTMLDivElement>) => {
    const raw = extractClipboardImagesFromDataTransfer(event.clipboardData, {
      multiple: false,
      target: event.target,
    })
    if (raw.length === 0) return
    event.preventDefault()
    event.stopPropagation()
    if (busy) return
    setPasting(true)
    setPasteError("")
    void prepareClipboardImages(raw)
      .then((files) => {
        if (!files[0]) {
          setPasteError(t.pasteImageFailed)
          return
        }
        uploadImageFile(files[0])
      })
      .catch(() => {
        setPasteError(t.pasteImageFailed)
      })
      .finally(() => setPasting(false))
  }

  const handlePasteClick = async () => {
    if (busy) return
    setPasting(true)
    setPasteError("")
    try {
      const result = await readClipboardImages({ multiple: false })
      if (!result.ok) {
        setPasteError(clipboardImageErrorMessage(result.error, pasteMessages))
        return
      }
      uploadImageFile(result.files[0])
    } finally {
      setPasting(false)
    }
  }

  return (
    <div
      tabIndex={-1}
      onPaste={handlePaste}
      className="@container min-w-0 space-y-2 rounded-lg border border-border bg-secondary/35 p-2.5 outline-none focus-within:border-ring/60"
    >
      <div className="flex items-center gap-2.5">
        <div className="relative grid size-10 shrink-0 place-items-center overflow-hidden rounded-md border border-border/80 bg-background">
          {mediaId ? (
            <img
              src={mediaFileUrl(mediaId)}
              alt={name || label}
              className="size-full object-cover"
            />
          ) : (
            <ImageIcon aria-hidden="true" className="size-4 text-muted-foreground" />
          )}
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center justify-between gap-2">
            <label htmlFor={inputId} className="truncate text-xs font-medium text-foreground">
              {label}
            </label>
            {pct != null && (
              <span className="shrink-0 font-mono text-[10px] tabular-nums text-muted-foreground">
                {pct}%
              </span>
            )}
          </div>
          <p
            role="status"
            className={`truncate text-[11px] ${hasUploadError ? "text-destructive" : "text-muted-foreground"}`}
          >
            {busy
              ? t.working
              : hasUploadError
                ? t.uploadFailed
                : name || t.noImageSelected}
          </p>
        </div>
      </div>

      <input
        ref={inputRef}
        id={inputId}
        type="file"
        accept="image/jpeg,image/png,image/webp"
        disabled={busy}
        className="sr-only"
        onChange={(event) => {
          const file = event.target.files?.[0]
          event.target.value = ""
          if (file) uploadImageFile(file)
        }}
      />

      <div className="flex flex-col gap-1.5 @[420px]:grid @[420px]:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)] @[420px]:items-center">
        <div className="flex items-center gap-1.5 @[420px]:contents">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => inputRef.current?.click()}
            className="min-h-11 min-w-0 flex-1 gap-1 px-2 text-xs sm:h-8 sm:min-h-0"
          >
            {upload.isPending ? (
              <LoaderCircle aria-hidden="true" className="size-3.5 shrink-0 animate-spin motion-reduce:animate-none" />
            ) : (
              <Upload aria-hidden="true" className="size-3.5 shrink-0" />
            )}
            <span className="truncate">{t.uploadImage}</span>
          </Button>

          <PasteImageButton
            label={t.pasteImage}
            busy={pasting}
            disabled={busy}
            onClick={() => void handlePasteClick()}
            className="size-11 sm:size-8"
            iconClassName="size-3.5"
          />
        </div>

        <div className="grid grid-cols-3 gap-1.5 @[420px]:contents">
          <Button
            type="button"
            variant={mode === "existing" ? "secondary" : "outline"}
            size="sm"
            aria-pressed={mode === "existing"}
            disabled={busy}
            onClick={() => {
              setPasteError("")
              setMode(mode === "existing" ? null : "existing")
            }}
            className={`min-h-11 min-w-0 gap-1 px-2 text-xs sm:h-8 sm:min-h-0 ${mode === "existing" ? "border-accent/60 bg-accent/15 text-foreground" : ""}`}
          >
            <Images aria-hidden="true" className="size-3.5 shrink-0" />
            <span className="truncate">{t.existingImages}</span>
          </Button>

          <Button
            type="button"
            variant={mode === "web" ? "secondary" : "outline"}
            size="sm"
            aria-pressed={mode === "web"}
            disabled={busy}
            onClick={() => {
              setPasteError("")
              setMode(mode === "web" ? null : "web")
            }}
            className={`min-h-11 min-w-0 gap-1 px-2 text-xs sm:h-8 sm:min-h-0 ${mode === "web" ? "border-accent/60 bg-accent/15 text-foreground" : ""}`}
          >
            <Globe aria-hidden="true" className="size-3.5 shrink-0" />
            <span className="truncate">{t.webImage}</span>
          </Button>

          <Button
            type="button"
            variant={mode === "generate" ? "secondary" : "outline"}
            size="sm"
            aria-pressed={mode === "generate"}
            disabled={busy}
            onClick={() => {
              setPasteError("")
              generate.reset()
              setMode(mode === "generate" ? null : "generate")
            }}
            className={`min-h-11 min-w-0 gap-1 px-2 text-xs sm:h-8 sm:min-h-0 ${mode === "generate" ? "border-accent/60 bg-accent/15 text-foreground" : ""}`}
          >
            {generate.isPending ? (
              <LoaderCircle aria-hidden="true" className="size-3.5 shrink-0 animate-spin motion-reduce:animate-none" />
            ) : (
              <Sparkles aria-hidden="true" className="size-3.5 shrink-0" />
            )}
            <span className="truncate">{t.generateShort}</span>
          </Button>
        </div>
      </div>

      {pasteError && (
        <p role="alert" className="text-xs text-destructive">
          {pasteError}
        </p>
      )}

      {mode === "web" && (
        <WebImageSearchPanel
          initialQuery={initialQuery}
          orientation="landscape"
          onSelect={(asset) => {
            upload.reset()
            select(asset.id, asset.name)
            setMode(null)
          }}
        />
      )}

      {mode === "existing" && (
        <div className="space-y-1.5 border-t border-border/70 pt-2">
          {media.isPending ? (
            <p className="py-2 text-center text-xs text-muted-foreground">{t.loadingImages}</p>
          ) : media.isError ? (
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="text-destructive">{t.failed}</span>
              <Button type="button" size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={() => void media.refetch()}>
                {t.retry}
              </Button>
            </div>
          ) : existingImages.length === 0 ? (
            <p className="py-2 text-center text-xs text-muted-foreground">{t.noExistingImages}</p>
          ) : (
            <div className="max-h-44 space-y-1 overflow-y-auto pr-0.5">
              {existingImages.map((asset) => {
                const selected = asset.id === mediaId
                return (
                  <button
                    key={asset.id}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => {
                      upload.reset()
                      select(asset.id, asset.name)
                      setMode(null)
                    }}
                    className={`flex w-full min-w-0 items-center gap-2 rounded-md border px-2 py-1.5 text-left transition-colors ${
                      selected
                        ? "border-accent bg-accent/15 text-foreground"
                        : "border-border/60 bg-background/80 text-foreground hover:bg-secondary/70"
                    }`}
                  >
                    <img
                      src={mediaFileUrl(asset.id)}
                      alt={asset.name}
                      className="size-8 shrink-0 rounded border border-border/70 object-cover"
                    />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-xs font-medium">{asset.name}</span>
                      <span className="block font-mono text-[10px] tabular-nums text-muted-foreground">
                        {asset.width}×{asset.height}
                      </span>
                    </span>
                    {selected && <Check aria-hidden="true" className="size-3.5 shrink-0 text-accent" />}
                  </button>
                )
              })}
            </div>
          )}
        </div>
      )}

      {mode === "generate" && (
        <div className="space-y-2 border-t border-border/70 pt-2">
          <label htmlFor={promptId} className="block text-xs text-muted-foreground">
            {t.imagePrompt}
          </label>
          <Input
            id={promptId}
            value={prompt}
            maxLength={1000}
            disabled={generate.isPending}
            placeholder={t.example}
            onChange={(event) => setPrompt(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && prompt.trim() && !generate.isPending) {
                event.preventDefault()
                generate.mutate()
              }
            }}
          />
          <div className="flex items-center justify-between gap-2">
            <span className="font-mono text-[10px] text-muted-foreground">
              {panelImageAspectRatio(pct ?? 25)}
            </span>
            <Button
              type="button"
              size="sm"
              disabled={!prompt.trim() || generate.isPending}
              onClick={() => generate.mutate()}
              className="h-8 gap-1.5 px-3 text-xs"
            >
              {generate.isPending && (
                <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin motion-reduce:animate-none" />
              )}
              {generate.isPending ? t.working : t.generate}
            </Button>
          </div>
          {generate.isError && (
            <p role="alert" className="text-xs text-destructive">
              {generate.error.message || t.failed}
            </p>
          )}
        </div>
      )}
    </div>
  )
}
