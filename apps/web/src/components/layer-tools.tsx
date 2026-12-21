import { useForm, useStore } from "@tanstack/react-form"
import { useQueries, useQueryClient } from "@tanstack/react-query"
import { AlignCenter, AlignLeft, AlignRight, Copy, ImagePlus, Pencil, Type } from "lucide-react"
import { useEffect, useMemo, useState } from "react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { WatermarkManager } from "@/components/watermark-manager"
import { apiUrl } from "@/lib/desktop"
import { useLanguage, useT } from "@/lib/i18n"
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
      queryFn: async () => {
        const image = new Image()
        image.src = apiUrl("/watermarks/" + encodeURIComponent(id) + "/file")
        await image.decode()
        return { width: image.naturalWidth, height: image.naturalHeight }
      },
    })),
    combine: (results) => results.map((r) => r.data),
  })
  return useMemo(() => {
    const map = new Map(library?.map((w) => [w.id, w]))
    for (const layer of layers) {
      if (!layer.text) continue
      const id = layer.watermarkId
      map.set(id, {
        id,
        name: layer.text.content,
        createdAt: "",
        mimeType: "image/png",
        kind: "text",
        url: "/api/watermarks/" + encodeURIComponent(id) + "/file",
        width: 1,
        height: 1,
        ...assets[ids.indexOf(id)],
      })
    }
    return map
  }, [assets, ids, layers, library])
}

export function useLayerTools(
  layers: WatermarkLayer[],
  selected: WatermarkLayer | undefined | null,
  commit: (next: WatermarkLayer[], selected: string) => void,
  onDeleted: (id: string) => void,
) {
  const [saving, setSaving] = useState(false)
  const [editor, setEditor] = useState<"image" | "text" | WatermarkLayer | null>(null)
  const id = useLanguage().language === "id"
  const t = useT()
  const cache = useQueryClient()
  const existing = layers.filter((layer) => layer.watermarkId)
  const full = existing.length >= WATERMARK_MAX_PER_JOB
  const add = (layer: WatermarkLayer) => commit([...existing, layer], layer.layerId)
  const image = id ? "Tambah gambar" : "Add image"
  const text = id ? "Tambah teks" : "Add text"
  const edit = id ? "Edit teks" : "Edit text"
  const copy = id ? "Duplikat lapisan" : "Duplicate layer"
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
              setSaving={setSaving}
              initial={target?.text ?? initialText}
              close={() => setEditor(null)}
              save={(asset, spec, scale) => {
                cache.setQueryData(textKey(asset.id), { width: asset.width, height: asset.height })
                const prev = target && cache.getQueryData<{ width: number }>(textKey(target.watermarkId))
                const patch = {
                  watermarkId: asset.id,
                  text: spec,
                  scale: prev ? Math.min(1, Math.max(0.03, (target.scale * asset.width) / prev.width)) : scale,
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
  initial,
  close,
  save,
  setSaving,
}: {
  setSaving: (busy: boolean) => void
  initial: LayerText
  close: () => void
  save: (asset: Watermark, text: LayerText, scale: number) => void
}) {
  const id = useLanguage().language === "id"
  const t = useT()
  const [error, setError] = useState("")
  const [preview, setPreview] = useState("")
  const form = useForm({
    defaultValues: {
      ...initial,
      color: paint(initial.color, initialText.color),
      bg: paint(initial.bg, initialText.bg),
      stroke: paint(initial.stroke, initialText.stroke),
      strokeWidth: initial.stroke ? initial.strokeWidth : 0,
    },
    onSubmit: async ({ value }) => {
      setSaving(true)
      try {
        const { canvas, scale } = await drawLayer(value)
        const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"))
        if (!blob) throw new Error()
        const asset = await uploadWatermark(new File([blob], "text.png", { type: "image/png" }), "Text", "text")
        save(asset, value, scale)
      } catch {
        setError(id ? "Teks gagal disimpan. Coba lagi." : "Couldn’t save text. Try again.")
      } finally {
        setSaving(false)
      }
    },
  })
  const value = useStore(form.store, (state) => state.values)
  const busy = useStore(form.store, (state) => state.isSubmitting)
  useEffect(() => {
    setError("")
    setPreview("")
    if (!value.content.trim()) return
    let active = true
    const timer = window.setTimeout(() => {
      drawLayer(value)
        .then(({ canvas }) => {
          if (active) setPreview(canvas.toDataURL())
        })
        .catch((error) => {
          if (active)
            setError(
              error instanceof RangeError
                ? id
                  ? "Persingkat teks atau kecilkan font."
                  : "Shorten the text or reduce the font size."
                : id
                  ? "Pratinjau gagal dimuat."
                  : "Couldn’t load preview.",
            )
        })
    }, 180)
    return () => {
      active = false
      window.clearTimeout(timer)
    }
  }, [value])
  const field = form.setFieldValue
  return (
    <>
      <div className="grid h-24 place-items-center overflow-hidden rounded-md bg-zinc-700">
        {preview && <img src={preview} alt={value.content} className="max-h-24 max-w-full object-contain" />}
      </div>
      <fieldset disabled={busy} className="grid min-w-0 gap-3 text-sm">
        <label className="grid gap-1">
          {id ? "Teks" : "Text"}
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
            Font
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
              const label = id ? ["Rata kiri", "Rata tengah", "Rata kanan"][i] : "Align " + align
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
          {id ? "Ukuran font" : "Font size"} · {Math.round(value.size * 1080)} px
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
              {(id ? ["Teks", "Latar", "Garis luar"] : ["Text color", "Background", "Outline"])[i]}
              <input
                className="h-9 w-full cursor-pointer rounded border"
                type="color"
                value={value[key].slice(0, 7)}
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
          {id ? "Opasitas latar" : "Background opacity"} ·{" "}
          {Math.round(parseInt(value.bg.slice(7) || "ff", 16) / 2.55)}%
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
          {id ? "Tebal garis" : "Outline width"} · {Math.round(value.strokeWidth * 1080)} px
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
        <Button type="button" disabled={busy || !preview} onClick={() => void form.handleSubmit()}>
          {busy ? (id ? "Menyimpan…" : "Saving…") : id ? "Terapkan" : "Apply"}
        </Button>
      </div>
    </>
  )
}
