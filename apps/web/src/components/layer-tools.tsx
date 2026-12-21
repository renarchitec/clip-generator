import { useForm, useStore } from "@tanstack/react-form"
import { useQueries, useQueryClient } from "@tanstack/react-query"
import { AlignCenter, AlignLeft, AlignRight, Copy, ImagePlus, Pencil, RefreshCw, Type } from "lucide-react"
import { useEffect, useMemo, useState } from "react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { WatermarkManager } from "@/components/watermark-manager"
import type { AspectRatio } from "@/lib/api"
import { outputDimensionsForAspect } from "@/lib/free-crop"
import { apiUrl } from "@/lib/desktop"
import { useT } from "@/lib/i18n"
import { drawLayer, initialText, layerFonts, type LayerText } from "@/lib/text-layer"
import {
  WATERMARK_MAX_PER_JOB,
  defaultWatermarkSettings,
  toWatermarkLayer,
  uploadWatermark,
  type Watermark,
  type WatermarkLayer,
} from "@/lib/watermark"

const textKey = (id: string) => ["text-layer", id] as const

// Text assets are intentionally absent from the image library. Restore dimensions from the actual PNG.
export function useLayerAssets(layers: WatermarkLayer[], library?: Watermark[]) {
  const ids = useMemo(() => [...new Set(layers.filter((l) => l.text).map((l) => l.watermarkId))], [layers])
  const assets = useQueries({
    queries: ids.map((id) => ({
      queryKey: textKey(id),
      staleTime: Infinity,
      retry: false,
      queryFn: async () => {
        const image = new Image()
        image.src = apiUrl("/watermarks/" + encodeURIComponent(id) + "/file")
        await image.decode()
        return { width: image.naturalWidth, height: image.naturalHeight }
      },
    })),
    combine: (results) => results.map((r) => (r.isError ? null : r.data)),
  })
  return useMemo(() => {
    const map = new Map(library?.map((w) => [w.id, w]))
    for (const layer of layers) {
      if (!layer.text) continue
      const id = layer.watermarkId
      const dimensions = assets[ids.indexOf(id)]
      map.set(id, {
        id,
        name: layer.text.content,
        createdAt: "",
        mimeType: "image/png",
        kind: "text",
        url: dimensions === null ? "" : "/api/watermarks/" + encodeURIComponent(id) + "/file",
        width: 1,
        height: 1,
        ...dimensions,
      })
    }
    return {
      watermarkMap: map,
      missingText: layers.find((layer) => layer.text && map.get(layer.watermarkId)?.url === ""),
    }
  }, [assets, ids, layers, library])
}

export function useLayerTools(
  layers: WatermarkLayer[],
  selected: WatermarkLayer | undefined | null,
  commit: (next: WatermarkLayer[], selected: string) => void,
  onDeleted: (id: string) => void,
  aspect: AspectRatio,
  missingText?: WatermarkLayer,
) {
  const [saving, setSaving] = useState(false)
  const [editor, setEditor] = useState<"image" | "text" | WatermarkLayer | null>(null)
  const t = useT()
  const cache = useQueryClient()
  const existing = layers.filter((layer) => layer.watermarkId)
  const full = existing.length >= WATERMARK_MAX_PER_JOB
  const add = (layer: WatermarkLayer) => commit([...existing, layer], layer.layerId)
  const { addImage: image, addText: text, edit, copy } = t.textLayer
  const target = typeof editor === "object" ? editor : null
  const action = (label: string, Icon: typeof Type, click: () => void, disabled = false) => (
    <Button
      type="button"
      variant="outline"
      size="icon"
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={click}
    >
      <Icon aria-hidden />
    </Button>
  )

  return {
    edit: (layer: WatermarkLayer) => setEditor(layer),
    controls: (
      <div className="flex flex-wrap gap-1.5">
        {missingText && (
          <div role="alert" className="flex w-full items-center gap-2 text-xs text-destructive">
            <span className="min-w-0 flex-1">
              <strong className="block truncate">{missingText.text?.content}</strong>
              {t.textLayer.missing}
            </span>
            {action(t.textLayer.restore, RefreshCw, () => setEditor(missingText))}
          </div>
        )}
        {action(text, Type, () => setEditor("text"), full)}
        {action(image, ImagePlus, () => setEditor("image"), full)}
        {selected?.text && action(edit, Pencil, () => setEditor(selected))}
        {selected?.watermarkId &&
          action(
            copy,
            Copy,
            () =>
              add(
                toWatermarkLayer({
                  ...selected,
                  x: selected.x + (selected.x > 0.5 ? -0.04 : 0.04),
                  y: selected.y + (selected.y > 0.5 ? -0.05 : 0.05),
                }),
              ),
            full,
          )}
      </div>
    ),
    dialog: editor && (
      <Dialog
        open
        onOpenChange={(open) => {
          if (!open && !saving) setEditor(null)
        }}
      >
        <DialogContent className="max-w-md grid-cols-[minmax(0,1fr)]" aria-describedby={undefined}>
          <DialogTitle>{editor === "image" ? image : target ? edit : text}</DialogTitle>
          {editor === "image" ? (
            <>
              <WatermarkManager
                compact
                selectedId={null}
                onDeleted={onDeleted}
                onSelect={(asset) => {
                  if (!asset.id) return
                  add(toWatermarkLayer(defaultWatermarkSettings(asset.id, existing.length)))
                  setEditor(null)
                }}
              />
              <Button type="button" variant="outline" onClick={() => setEditor(null)}>
                {t.cancelAction}
              </Button>
            </>
          ) : (
            <TextInspector
              aspect={aspect}
              layerScale={target?.scale}
              setSaving={setSaving}
              initial={target?.text ?? initialText}
              close={() => setEditor(null)}
              save={(asset, spec, scale) => {
                cache.setQueryData(textKey(asset.id), { width: asset.width, height: asset.height })
                const patch = {
                  watermarkId: asset.id,
                  text: spec,
                  scale,
                }
                if (target)
                  commit(
                    layers.map((l) => (l.layerId === target.layerId ? { ...l, ...patch } : l)),
                    target.layerId,
                  )
                else
                  add(
                    toWatermarkLayer({
                      ...defaultWatermarkSettings(asset.id, existing.length),
                      ...patch,
                      opacity: 1,
                    }),
                  )
                setEditor(null)
              }}
            />
          )}
        </DialogContent>
      </Dialog>
    ),
  }
}

// Older stored styles can use short hex colors or null for transparent paint.
function paint(color: string | null, fallback: string) {
  if (!color) return fallback
  return color.length === 4
    ? "#" +
        color
          .slice(1)
          .split("")
          .map((c) => c + c)
          .join("")
    : color
}

function TextInspector({
  aspect,
  layerScale,
  initial,
  close,
  save,
  setSaving,
}: {
  aspect: AspectRatio
  layerScale?: number
  setSaving: (busy: boolean) => void
  initial: LayerText
  close: () => void
  save: (asset: Watermark, text: LayerText, scale: number) => void
}) {
  const t = useT()
  const labels = t.textLayer
  const frame = useMemo(() => outputDimensionsForAspect(aspect), [aspect])
  const defaultValues = useMemo(
    () => ({
      ...initial,
      color: initial.color && paint(initial.color, initialText.color),
      bg: paint(initial.bg, initialText.bg),
      stroke: paint(initial.stroke, initialText.stroke),
      strokeWidth: initial.stroke ? initial.strokeWidth : 0,
    }),
    [initial],
  )
  const [resize, setResize] = useState<number | null>(layerScale ? null : 1)
  // Reconstruct the original normalized width even if the saved PNG is missing or from another aspect.
  useEffect(() => {
    if (!layerScale) return
    let active = true
    drawLayer(defaultValues, frame)
      .then(({ scale }) => {
        if (active) setResize(layerScale / scale)
      })
      .catch(() => {
        if (active) setResize(1)
      })
    return () => {
      active = false
    }
  }, [frame, defaultValues, layerScale])
  const [error, setError] = useState("")
  const [preview, setPreview] = useState<{ url: string; canvas: HTMLCanvasElement; scale: number } | null>(null)
  const form = useForm({
    defaultValues,
    onSubmit: async ({ value }) => {
      if (!preview || resize === null) return
      setSaving(true)
      try {
        const { canvas, scale } = preview
        const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"))
        if (!blob) throw new Error()
        const asset = await uploadWatermark(new File([blob], "text.png", { type: "image/png" }), "Text", "text")
        save(asset, value, Math.min(1, Math.max(0.03, scale * resize)))
      } catch {
        setError(labels.saveError)
      } finally {
        setSaving(false)
      }
    },
  })
  const value = useStore(form.store, (state) => state.values)
  const busy = useStore(form.store, (state) => state.isSubmitting)
  useEffect(() => {
    setError("")
    setPreview(null)
    if (!value.content.trim()) return
    let active = true
    const timer = window.setTimeout(() => {
      drawLayer(value, frame)
        .then(({ canvas, scale }) => {
          if (active) setPreview({ canvas, scale, url: canvas.toDataURL() })
        })
        .catch((error) => {
          if (active) setError(error instanceof RangeError ? labels.tooLong : labels.previewError)
        })
    }, 180)
    return () => {
      active = false
      window.clearTimeout(timer)
    }
  }, [value, frame, labels])
  const visualScale =
    preview && resize !== null
      ? Math.min(1, Math.max(0.03, preview.scale * resize)) / preview.scale
      : (resize ?? 1)
  const field = form.setFieldValue
  return (
    <>
      <div className="grid h-24 place-items-center overflow-hidden rounded-md bg-zinc-700">
        {preview && <img src={preview.url} alt={value.content} className="max-h-24 max-w-full object-contain" />}
      </div>
      <fieldset disabled={busy} className="grid min-w-0 gap-3 text-sm">
        <label className="grid gap-1">
          {labels.content}
          <textarea
            autoFocus
            rows={3}
            maxLength={500}
            className="w-full rounded-md border bg-background p-2 text-base"
            value={value.content}
            onChange={(e) => field("content", e.target.value)}
          />
        </label>
        <div className="flex flex-wrap items-end justify-between gap-2">
          <label className="grid min-w-0 flex-1 gap-1">
            {labels.font}
            <select
              className="h-9 min-w-0 rounded-md border bg-background px-2"
              value={value.font}
              onChange={(e) => field("font", e.target.value as LayerText["font"])}
            >
              {Object.entries(layerFonts).map(([key, font]) => (
                <option key={key} value={key}>
                  {font}
                </option>
              ))}
            </select>
          </label>
          <div className="flex gap-1">
            {(["left", "center", "right"] as const).map((align, i) => {
              const Icon = [AlignLeft, AlignCenter, AlignRight][i]
              const label = labels.align[i]
              return (
                <Button
                  key={align}
                  type="button"
                  variant={value.align === align ? "default" : "outline"}
                  size="icon"
                  aria-label={label}
                  title={label}
                  aria-pressed={value.align === align}
                  onClick={() => field("align", align)}
                >
                  <Icon aria-hidden />
                </Button>
              )
            })}
          </div>
        </div>
        <label className="grid gap-1">
          {labels.fontSize} · {Math.round(value.size * frame.width * visualScale)} px
          <input
            type="range"
            min={0.02}
            max={0.15}
            step={0.001}
            value={value.size}
            onChange={(e) => field("size", e.target.valueAsNumber)}
          />
        </label>
        <div className="grid grid-cols-3 gap-2">
          {(["color", "bg", "stroke"] as const).map((key, i) => (
            <label key={key} className="grid min-w-0 gap-1 text-xs">
              {labels.colors[i]}
              <input
                className="h-9 w-full cursor-pointer rounded border"
                type="color"
                value={(value[key] ?? initialText[key]).slice(0, 7)}
                onChange={(e) =>
                  field(
                    key,
                    key === "bg"
                      ? e.target.value + (value.bg.slice(7) === "00" ? "aa" : value.bg.slice(7))
                      : e.target.value,
                  )
                }
              />
            </label>
          ))}
        </div>
        <label className="grid gap-1">
          {labels.opacity} · {Math.round(parseInt(value.bg.slice(7) || "ff", 16) / 2.55)}%
          <input
            type="range"
            min={0}
            max={255}
            value={parseInt(value.bg.slice(7) || "ff", 16)}
            onChange={(e) =>
              field("bg", value.bg.slice(0, 7) + e.target.valueAsNumber.toString(16).padStart(2, "0"))
            }
          />
        </label>
        <label className="grid gap-1">
          {labels.outline} · {Math.round(value.strokeWidth * frame.width * visualScale)} px
          <input
            type="range"
            min={0}
            max={0.01}
            step={0.001}
            value={value.strokeWidth}
            onChange={(e) => field("strokeWidth", e.target.valueAsNumber)}
          />
        </label>
      </fieldset>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <div className="flex justify-end gap-2">
        <Button type="button" variant="outline" disabled={busy} onClick={close}>
          {t.cancelAction}
        </Button>
        <Button
          type="button"
          disabled={busy || !preview || resize === null}
          onClick={() => void form.handleSubmit()}
        >
          {busy ? labels.saving : labels.apply}
        </Button>
      </div>
    </>
  )
}
