import {
  ArrowDown,
  ArrowUp,
  CircleAlert,
  LoaderCircle,
  Plus,
  RotateCcw,
  Stamp,
  X,
} from "lucide-react"
import { SourcePlatformIcon } from "@/components/source-platform-icon"
import { WatermarkManager } from "@/components/watermark-manager"
import { WatermarkMedia } from "@/components/watermark-media"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Separator } from "@/components/ui/separator"
import { Slider } from "@/components/ui/slider"
import { Switch } from "@/components/ui/switch"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import type { EditorOutroSetting } from "@/lib/clip-editor"
import { useT } from "@/lib/i18n"
import type { Outro } from "@/lib/outro"
import {
  DEFAULT_SOURCE_WATERMARK,
  DEFAULT_SOURCE_WATERMARK_ICON,
  SOURCE_WATERMARK_FONT_SIZE_MAX,
  SOURCE_WATERMARK_FONT_SIZE_MIN,
  SOURCE_WATERMARK_FORMATS,
  SOURCE_WATERMARK_ICONS,
  SOURCE_WATERMARK_OPACITY_MAX,
  SOURCE_WATERMARK_OPACITY_MIN,
  SOURCE_WATERMARK_PREFIX_MAX,
  SOURCE_WATERMARK_STYLES,
  SOURCE_WATERMARK_TEXT_MAX,
  type SourceWatermarkConfig,
  type SourceWatermarkFormat,
  type SourceWatermarkIcon,
  type SourceWatermarkPlatform,
  type SourceWatermarkStyle,
} from "@/lib/source-watermark"
import { cn } from "@/lib/utils"
import {
  DEFAULT_CHROMA_KEY,
  WATERMARK_CHROMA_BLEND_MAX,
  WATERMARK_CHROMA_BLEND_MIN,
  WATERMARK_CHROMA_SIMILARITY_MAX,
  WATERMARK_CHROMA_SIMILARITY_MIN,
  WATERMARK_MAX_PER_JOB,
  WATERMARK_OPACITY_MIN,
  WATERMARK_SCALE_MAX,
  WATERMARK_SCALE_MIN,
  clamp,
  clampChromaKey,
  isVideoWatermark,
  staggerWatermarkPosition,
  stripLayerId,
  type Watermark,
  type WatermarkChromaKey,
  type WatermarkLayer,
  type WatermarkSettings,
} from "@/lib/watermark"

const NONE_VALUE = "__none__"

const CHROMA_PRESETS = [
  { key: "green", hex: "#00FF00" },
  { key: "blue", hex: "#0000FF" },
  { key: "black", hex: "#000000" },
  { key: "white", hex: "#FFFFFF" },
] as const

type SourceWatermarkPreview = {
  text: string
  isPlaceholder: boolean
  platform: SourceWatermarkPlatform | null
}

type Props = {
  watermarks: Watermark[]
  watermarksError: boolean
  watermarkLayers: WatermarkLayer[]
  selectedLayerId: string | null
  onSelectLayer: (layerId: string) => void
  onToggleWatermark: (enabled: boolean) => void
  onAddLayer: () => void
  onSelectWatermarkAsset: (watermark: Watermark) => void
  onDeleteWatermarkAsset: (deletedId: string) => void
  onUpdateLayer: (
    layerId: string,
    updater: (layer: WatermarkLayer) => WatermarkSettings,
  ) => void
  onMoveLayer: (layerId: string, direction: -1 | 1) => void
  onRemoveLayer: (layerId: string) => void
  sourceWatermark: SourceWatermarkConfig | null
  sourceWatermarkPreview: SourceWatermarkPreview
  sourceInfoFetching: boolean
  onChangeSourceWatermark: (next: SourceWatermarkConfig | null) => void
  outros: Outro[]
  outrosError: boolean
  outro: EditorOutroSetting | null
  onChangeOutro: (next: EditorOutroSetting | null) => void
}

export function EditorBrandPanel({
  watermarks,
  watermarksError,
  watermarkLayers,
  selectedLayerId,
  onSelectLayer,
  onToggleWatermark,
  onAddLayer,
  onSelectWatermarkAsset,
  onDeleteWatermarkAsset,
  onUpdateLayer,
  onMoveLayer,
  onRemoveLayer,
  sourceWatermark,
  sourceWatermarkPreview,
  sourceInfoFetching,
  onChangeSourceWatermark,
  outros,
  outrosError,
  outro,
  onChangeOutro,
}: Props) {
  const t = useT()

  const watermarkMap = new Map(watermarks.map((w) => [w.id, w]))
  const watermarkEnabled = watermarkLayers.length > 0
  const activeLayerIndex = Math.max(
    0,
    watermarkLayers.findIndex((layer) => layer.layerId === selectedLayerId),
  )
  const activeLayer = watermarkLayers[activeLayerIndex] ?? null
  const activeWatermark = activeLayer
    ? watermarkMap.get(activeLayer.watermarkId)
    : undefined
  const activeIsVideo = isVideoWatermark(activeWatermark)
  const activeChromaKey: WatermarkChromaKey = activeLayer?.chromaKey
    ? clampChromaKey(activeLayer.chromaKey)
    : { ...DEFAULT_CHROMA_KEY }
  const defaultLayerPos = staggerWatermarkPosition(activeLayerIndex)

  const activeLayerMoved =
    activeLayer !== null &&
    (Math.abs(activeLayer.x - defaultLayerPos.x) > 0.005 ||
      Math.abs(activeLayer.y - defaultLayerPos.y) > 0.005)

  const sourceMoved =
    sourceWatermark !== null &&
    (Math.abs(sourceWatermark.x - DEFAULT_SOURCE_WATERMARK.x) > 0.005 ||
      Math.abs(sourceWatermark.y - DEFAULT_SOURCE_WATERMARK.y) > 0.005)

  const updateChromaKey = (patch: Partial<WatermarkChromaKey>) => {
    if (!activeLayer) return
    const next = clampChromaKey({ ...activeChromaKey, ...patch })
    onUpdateLayer(activeLayer.layerId, (layer) => ({
      ...stripLayerId(layer),
      chromaKey: next.enabled ? next : undefined,
    }))
  }

  return (
    <div className="space-y-5">
      {(watermarksError || outrosError) && (
        <Alert variant="destructive" className="py-2">
          <CircleAlert className="size-4" aria-hidden="true" />
          <AlertDescription>{t.clipEditorAssetsError}</AlertDescription>
        </Alert>
      )}

      {/* Watermark Layers */}
      <section className="space-y-3 rounded-lg border border-border bg-background/60 p-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <label
              htmlFor="editor-watermark-enabled"
              className="text-sm font-medium text-foreground"
            >
              {t.clipEditorWatermarkLabel}
            </label>
            {watermarkEnabled && (
              <Badge
                variant="secondary"
                className="h-5 rounded-md px-1.5 font-mono text-[10px] tabular-nums"
              >
                {watermarkLayers.length} / {WATERMARK_MAX_PER_JOB}
              </Badge>
            )}
          </div>
          <Switch
            id="editor-watermark-enabled"
            aria-label={t.clipEditorWatermarkLabel}
            checked={watermarkEnabled}
            disabled={!watermarkEnabled && watermarks.length === 0}
            onCheckedChange={onToggleWatermark}
          />
        </div>

        <p className="text-xs leading-relaxed text-muted-foreground">
          {t.watermarkHint}
        </p>

        {!watermarkEnabled && watermarks.length === 0 && (
          <WatermarkManager
            compact
            selectedId={null}
            onDeleted={onDeleteWatermarkAsset}
            onSelect={onSelectWatermarkAsset}
          />
        )}

        {watermarkEnabled && activeLayer && (
          <div className="space-y-3 border-t border-border/70 pt-3">
            {/* Layer stack list */}
            <div className="space-y-1.5">
              <div
                className="space-y-1"
                role="list"
                aria-label={t.clipEditorWatermarkLabel}
              >
                {watermarkLayers.map((layer, index) => {
                  const wm = watermarkMap.get(layer.watermarkId)
                  const isSelected = layer.layerId === activeLayer.layerId
                  const isVideo = isVideoWatermark(wm)
                  const hasCk = isVideo && Boolean(layer.chromaKey?.enabled)
                  const layerNum = index + 1
                  return (
                    <div
                      key={layer.layerId}
                      role="listitem"
                      className={cn(
                        "flex items-center gap-1.5 rounded-lg border px-2 py-1.5 transition-colors",
                        isSelected
                          ? "border-[#087f68] bg-[#087f68]/10 dark:border-[#5CE1C4] dark:bg-[#5CE1C4]/10"
                          : "border-border/80 bg-card/70 hover:border-foreground/30 hover:bg-card",
                      )}
                    >
                      <button
                        type="button"
                        aria-current={isSelected ? "true" : undefined}
                        onClick={() => onSelectLayer(layer.layerId)}
                        className="flex min-w-0 flex-1 items-center gap-2 rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        <span className="grid size-7 shrink-0 place-items-center overflow-hidden rounded-md border border-border/80 bg-muted text-muted-foreground">
                          {wm ? (
                            <WatermarkMedia
                              watermark={wm}
                              chromaKey={layer.chromaKey}
                              compact
                              className="size-full"
                            />
                          ) : (
                            <Stamp className="size-3.5" aria-hidden="true" />
                          )}
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="flex items-center gap-1.5">
                            <span
                              className={cn(
                                "shrink-0 font-mono text-[10px] font-semibold tabular-nums",
                                isSelected
                                  ? "text-[#087f68] dark:text-[#5CE1C4]"
                                  : "text-muted-foreground",
                              )}
                            >
                              #{layerNum}
                            </span>
                            <span className="min-w-0 truncate text-xs font-medium text-foreground">
                              {wm?.name ?? t.watermarkSelectAsset}
                            </span>
                          </span>
                          {(isVideo || hasCk) && (
                            <span className="mt-0.5 flex items-center gap-1">
                              {isVideo && (
                                <Badge
                                  variant="secondary"
                                  className="h-3.5 rounded-sm px-1 text-[9px] leading-none"
                                >
                                  {t.watermarkVideoBadge}
                                </Badge>
                              )}
                              {hasCk && (
                                <Badge
                                  variant="secondary"
                                  className="h-3.5 gap-0.5 rounded-sm px-1 font-mono text-[9px] leading-none"
                                >
                                  <span
                                    aria-hidden="true"
                                    className="size-1.5 rounded-full border border-black/20"
                                    style={{
                                      backgroundColor:
                                        layer.chromaKey?.color ??
                                        DEFAULT_CHROMA_KEY.color,
                                    }}
                                  />
                                  {t.watermarkChromaKeyShort}
                                </Badge>
                              )}
                            </span>
                          )}
                        </span>
                      </button>

                      <div className="flex shrink-0 items-center gap-1 sm:gap-0.5">
                        {watermarkLayers.length > 1 && (
                          <>
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-xs"
                              className="size-9 sm:size-6"
                              disabled={index === 0}
                              aria-label={t.watermarkMoveUp.replace(
                                "{index}",
                                String(layerNum),
                              )}
                              title={t.watermarkMoveUp.replace(
                                "{index}",
                                String(layerNum),
                              )}
                              onClick={() => onMoveLayer(layer.layerId, -1)}
                            >
                              <ArrowUp className="size-3" aria-hidden="true" />
                            </Button>
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-xs"
                              className="size-9 sm:size-6"
                              disabled={index === watermarkLayers.length - 1}
                              aria-label={t.watermarkMoveDown.replace(
                                "{index}",
                                String(layerNum),
                              )}
                              title={t.watermarkMoveDown.replace(
                                "{index}",
                                String(layerNum),
                              )}
                              onClick={() => onMoveLayer(layer.layerId, 1)}
                            >
                              <ArrowDown className="size-3" aria-hidden="true" />
                            </Button>
                          </>
                        )}
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          aria-label={t.watermarkRemoveLayer.replace(
                            "{index}",
                            String(layerNum),
                          )}
                          title={t.watermarkRemoveLayer.replace(
                            "{index}",
                            String(layerNum),
                          )}
                          className="size-9 text-muted-foreground hover:text-destructive sm:size-6"
                          onClick={() => onRemoveLayer(layer.layerId)}
                        >
                          <X className="size-3" aria-hidden="true" />
                        </Button>
                      </div>
                    </div>
                  )
                })}
              </div>

              {watermarkLayers.length > 1 && (
                <p className="text-[11px] text-muted-foreground">
                  {t.watermarkStackHint.replace(
                    "{count}",
                    String(watermarkLayers.length),
                  )}
                </p>
              )}

              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-8 w-full justify-center gap-1.5 border-dashed text-xs"
                disabled={
                  watermarkLayers.length >= WATERMARK_MAX_PER_JOB ||
                  watermarks.length === 0
                }
                onClick={onAddLayer}
              >
                <Plus className="size-3.5" aria-hidden="true" />
                {watermarkLayers.length >= WATERMARK_MAX_PER_JOB
                  ? t.watermarkLimitReached
                  : t.watermarkAddLayer}
              </Button>
            </div>

            {/* Active Layer Position Header */}
            <div className="flex items-center justify-between gap-2 border-t border-border/60 pt-2.5">
              <span className="min-w-0 truncate text-xs font-medium text-foreground">
                {t.watermarkLayerLabel.replace(
                  "{index}",
                  String(activeLayerIndex + 1),
                )}
                {activeWatermark ? ` · ${activeWatermark.name}` : ""}
              </span>
              <div className="flex shrink-0 items-center gap-1.5">
                <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                  {Math.round(activeLayer.x * 100)}%,{" "}
                  {Math.round(activeLayer.y * 100)}%
                </span>
                {activeLayerMoved && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-6 px-1.5 text-[10px] text-muted-foreground hover:text-foreground"
                    onClick={() =>
                      onUpdateLayer(activeLayer.layerId, (layer) => ({
                        ...stripLayerId(layer),
                        x: defaultLayerPos.x,
                        y: defaultLayerPos.y,
                      }))
                    }
                  >
                    <RotateCcw className="mr-1 size-3" aria-hidden="true" />
                    {t.clipEditorReset}
                  </Button>
                )}
              </div>
            </div>

            {/* Compact Asset Picker / Uploader */}
            <WatermarkManager
              compact
              selectedId={activeLayer.watermarkId}
              onDeleted={onDeleteWatermarkAsset}
              onSelect={onSelectWatermarkAsset}
            />

            {/* Size & Opacity Sliders */}
            <div className="space-y-3">
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-xs">
                  <span className="text-muted-foreground">{t.watermarkSize}</span>
                  <span className="font-mono tabular-nums text-foreground">
                    {Math.round(activeLayer.scale * 100)}%
                  </span>
                </div>
                <Slider
                  min={Math.round(WATERMARK_SCALE_MIN * 100)}
                  max={Math.round(WATERMARK_SCALE_MAX * 100)}
                  step={1}
                  aria-label={t.watermarkSize}
                  value={[Math.round(activeLayer.scale * 100)]}
                  onValueChange={([pct]) =>
                    onUpdateLayer(activeLayer.layerId, (layer) => ({
                      ...stripLayerId(layer),
                      scale: clamp(
                        pct / 100,
                        WATERMARK_SCALE_MIN,
                        WATERMARK_SCALE_MAX,
                      ),
                    }))
                  }
                />
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-xs">
                  <span className="text-muted-foreground">
                    {t.watermarkOpacity}
                  </span>
                  <span className="font-mono tabular-nums text-foreground">
                    {Math.round(activeLayer.opacity * 100)}%
                  </span>
                </div>
                <Slider
                  min={Math.round(WATERMARK_OPACITY_MIN * 100)}
                  max={100}
                  step={5}
                  aria-label={t.watermarkOpacity}
                  value={[Math.round(activeLayer.opacity * 100)]}
                  onValueChange={([pct]) =>
                    onUpdateLayer(activeLayer.layerId, (layer) => ({
                      ...stripLayerId(layer),
                      opacity: clamp(pct / 100, WATERMARK_OPACITY_MIN, 1),
                    }))
                  }
                />
              </div>
            </div>

            <p className="text-[11px] leading-relaxed text-muted-foreground">
              {t.watermarkPositionHint}
            </p>

            {/* Chroma Key Controls (video watermarks only) */}
            {activeIsVideo && (
              <div className="space-y-2.5 rounded-lg border border-border/70 bg-card/60 p-2.5">
                <div className="flex items-center justify-between gap-2">
                  <label
                    htmlFor="editor-watermark-chroma"
                    className="text-xs font-medium text-foreground"
                  >
                    {t.watermarkChromaKey}
                  </label>
                  <Switch
                    id="editor-watermark-chroma"
                    aria-label={t.watermarkChromaKey}
                    checked={activeChromaKey.enabled}
                    onCheckedChange={(enabled) => updateChromaKey({ enabled })}
                  />
                </div>
                <p className="text-[11px] leading-relaxed text-muted-foreground">
                  {t.watermarkChromaKeyHint}
                </p>

                {activeChromaKey.enabled && (
                  <div className="space-y-3 border-t border-border/60 pt-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <label
                        htmlFor="editor-watermark-chroma-color"
                        className="text-xs text-muted-foreground"
                      >
                        {t.watermarkChromaColor}
                      </label>
                      <div className="flex flex-wrap items-center gap-1.5">
                        {CHROMA_PRESETS.map((preset) => {
                          const selected =
                            activeChromaKey.color.toUpperCase() === preset.hex
                          return (
                            <Button
                              key={preset.key}
                              variant="ghost"
                              size="icon-xs"
                              type="button"
                              aria-label={`${t.watermarkChromaColor}: ${t.watermarkChromaPresets[preset.key]}`}
                              title={t.watermarkChromaPresets[preset.key]}
                              aria-pressed={selected}
                              onClick={() =>
                                updateChromaKey({ color: preset.hex })
                              }
                              className={cn(
                                "size-7 rounded-full border border-black/20 sm:size-5 dark:border-white/20",
                                selected &&
                                  "ring-2 ring-[#087f68] ring-offset-1 ring-offset-background dark:ring-[#5CE1C4]",
                              )}
                              style={{ backgroundColor: preset.hex }}
                            />
                          )
                        })}
                        <input
                          id="editor-watermark-chroma-color"
                          type="color"
                          value={activeChromaKey.color}
                          onChange={(e) =>
                            updateChromaKey({
                              color: e.target.value.toUpperCase(),
                            })
                          }
                          aria-label={t.watermarkChromaColor}
                          className="size-7 cursor-pointer rounded-full border-0 bg-transparent p-0 sm:size-5"
                        />
                        <span className="font-mono text-[11px] tabular-nums text-foreground">
                          {activeChromaKey.color}
                        </span>
                      </div>
                    </div>

                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between text-xs">
                        <span className="text-muted-foreground">
                          {t.watermarkChromaSimilarity}
                        </span>
                        <span className="font-mono tabular-nums text-foreground">
                          {Math.round(activeChromaKey.similarity * 100)}%
                        </span>
                      </div>
                      <Slider
                        min={Math.round(WATERMARK_CHROMA_SIMILARITY_MIN * 100)}
                        max={Math.round(WATERMARK_CHROMA_SIMILARITY_MAX * 100)}
                        step={1}
                        aria-label={t.watermarkChromaSimilarity}
                        value={[Math.round(activeChromaKey.similarity * 100)]}
                        onValueChange={([pct]) =>
                          updateChromaKey({ similarity: pct / 100 })
                        }
                      />
                    </div>

                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between text-xs">
                        <span className="text-muted-foreground">
                          {t.watermarkChromaBlend}
                        </span>
                        <span className="font-mono tabular-nums text-foreground">
                          {Math.round(activeChromaKey.blend * 100)}%
                        </span>
                      </div>
                      <Slider
                        min={Math.round(WATERMARK_CHROMA_BLEND_MIN * 100)}
                        max={Math.round(WATERMARK_CHROMA_BLEND_MAX * 100)}
                        step={1}
                        aria-label={t.watermarkChromaBlend}
                        value={[Math.round(activeChromaKey.blend * 100)]}
                        onValueChange={([pct]) =>
                          updateChromaKey({ blend: pct / 100 })
                        }
                      />
                    </div>
                  </div>
                )}

                <p className="text-[11px] leading-relaxed text-muted-foreground">
                  {t.watermarkVideoLoopNote}
                </p>
              </div>
            )}
          </div>
        )}
      </section>

      {/* Source Channel Watermark */}
      <section className="space-y-3 rounded-lg border border-border bg-background/60 p-3">
        <div className="flex items-center justify-between gap-2">
          <label
            htmlFor="editor-source-watermark"
            className="text-sm font-medium text-foreground"
          >
            {t.clipEditorSourceWatermarkLabel}
          </label>
          <Switch
            id="editor-source-watermark"
            aria-label={t.clipEditorSourceWatermarkLabel}
            checked={Boolean(sourceWatermark)}
            onCheckedChange={(checked) =>
              onChangeSourceWatermark(
                checked ? { ...DEFAULT_SOURCE_WATERMARK } : null,
              )
            }
          />
        </div>

        <p className="text-xs leading-relaxed text-muted-foreground">
          {t.sourceWatermarkHint}
        </p>

        {sourceWatermark && (
          <div className="space-y-3 border-t border-border/70 pt-3">
            {/* Detected preview readout */}
            <div className="rounded-md border border-border/70 bg-card/70 px-2.5 py-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-medium text-muted-foreground">
                  {t.sourceWatermarkDetected}
                </span>
                <div className="flex items-center gap-1.5">
                  {sourceInfoFetching && sourceWatermark.format !== "custom" && (
                    <LoaderCircle
                      aria-hidden="true"
                      className="size-3 animate-spin text-muted-foreground motion-reduce:animate-none"
                    />
                  )}
                  <span className="font-mono text-[10px] tabular-nums text-muted-foreground">
                    {Math.round(sourceWatermark.x * 100)}%,{" "}
                    {Math.round(sourceWatermark.y * 100)}%
                  </span>
                </div>
              </div>
              <div className="mt-1 flex items-center gap-1.5">
                {sourceWatermarkPreview.platform && (
                  <SourcePlatformIcon
                    platform={sourceWatermarkPreview.platform}
                    tone="auto"
                    className="size-4 shrink-0"
                  />
                )}
                <p
                  className={cn(
                    "min-w-0 truncate font-mono text-xs",
                    sourceWatermarkPreview.isPlaceholder
                      ? "italic text-muted-foreground"
                      : "text-foreground",
                  )}
                  title={sourceWatermarkPreview.text}
                >
                  {sourceWatermarkPreview.text}
                </p>
              </div>
              {sourceWatermark.format !== "custom" &&
                sourceWatermarkPreview.isPlaceholder && (
                  <p className="mt-1 text-[11px] leading-snug text-muted-foreground">
                    {sourceInfoFetching
                      ? t.sourceWatermarkDetecting
                      : t.sourceWatermarkDetectFallback}
                  </p>
                )}
            </div>

            {/* Format & Icon */}
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              <div className="space-y-1.5">
                <label
                  htmlFor="editor-sw-format"
                  className="block text-xs text-muted-foreground"
                >
                  {t.sourceWatermarkFormat}
                </label>
                <Select
                  value={sourceWatermark.format}
                  onValueChange={(value) => {
                    if (
                      (SOURCE_WATERMARK_FORMATS as readonly string[]).includes(
                        value,
                      )
                    ) {
                      onChangeSourceWatermark({
                        ...sourceWatermark,
                        format: value as SourceWatermarkFormat,
                      })
                    }
                  }}
                >
                  <SelectTrigger
                    id="editor-sw-format"
                    className="h-9 w-full bg-background text-xs"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {SOURCE_WATERMARK_FORMATS.map((fmt) => (
                      <SelectItem key={fmt} value={fmt}>
                        {t.sourceWatermarkFormatOptions[fmt]}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="editor-sw-icon"
                  className="block text-xs text-muted-foreground"
                >
                  {t.sourceWatermarkIcon}
                </label>
                <Select
                  value={sourceWatermark.icon ?? DEFAULT_SOURCE_WATERMARK_ICON}
                  onValueChange={(value) => {
                    if (
                      (SOURCE_WATERMARK_ICONS as readonly string[]).includes(
                        value,
                      )
                    ) {
                      onChangeSourceWatermark({
                        ...sourceWatermark,
                        icon: value as SourceWatermarkIcon,
                      })
                    }
                  }}
                >
                  <SelectTrigger
                    id="editor-sw-icon"
                    className="h-9 w-full bg-background text-xs"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {SOURCE_WATERMARK_ICONS.map((iconOpt) => (
                      <SelectItem key={iconOpt} value={iconOpt}>
                        <span className="inline-flex items-center gap-1.5">
                          {iconOpt !== "auto" && iconOpt !== "none" && (
                            <SourcePlatformIcon
                              platform={iconOpt}
                              tone="auto"
                              className="size-3.5 shrink-0"
                            />
                          )}
                          <span>{t.sourceWatermarkIconOptions[iconOpt]}</span>
                        </span>
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>

            {sourceWatermark.format === "custom" && (
              <div className="space-y-1.5">
                <label
                  htmlFor="editor-sw-custom-text"
                  className="block text-xs text-muted-foreground"
                >
                  {t.sourceWatermarkCustomText}
                </label>
                <Input
                  id="editor-sw-custom-text"
                  type="text"
                  maxLength={SOURCE_WATERMARK_TEXT_MAX}
                  placeholder={t.sourceWatermarkCustomPlaceholder}
                  value={sourceWatermark.text ?? ""}
                  aria-invalid={!sourceWatermark.text?.trim()}
                  onChange={(e) =>
                    onChangeSourceWatermark({
                      ...sourceWatermark,
                      text: e.target.value.slice(0, SOURCE_WATERMARK_TEXT_MAX),
                    })
                  }
                  className="h-9 bg-background text-xs"
                />
                {!sourceWatermark.text?.trim() && (
                  <p className="text-[11px] text-destructive">
                    {t.sourceWatermarkCustomRequired}
                  </p>
                )}
              </div>
            )}

            <div className="space-y-1.5">
              <label
                htmlFor="editor-sw-prefix"
                className="block text-xs text-muted-foreground"
              >
                {t.sourceWatermarkPrefix}
              </label>
              <Input
                id="editor-sw-prefix"
                type="text"
                maxLength={SOURCE_WATERMARK_PREFIX_MAX}
                placeholder={t.sourceWatermarkPrefixPlaceholder}
                value={sourceWatermark.prefix}
                onChange={(e) =>
                  onChangeSourceWatermark({
                    ...sourceWatermark,
                    prefix: e.target.value.slice(0, SOURCE_WATERMARK_PREFIX_MAX),
                  })
                }
                className="h-9 bg-background text-xs"
              />
            </div>

            {/* Style */}
            <div className="space-y-1.5">
              <span className="block text-xs text-muted-foreground">
                {t.sourceWatermarkStyle}
              </span>
              <ToggleGroup
                type="single"
                aria-label={t.sourceWatermarkStyle}
                value={sourceWatermark.style}
                onValueChange={(value) => {
                  if (
                    (SOURCE_WATERMARK_STYLES as readonly string[]).includes(
                      value,
                    )
                  ) {
                    onChangeSourceWatermark({
                      ...sourceWatermark,
                      style: value as SourceWatermarkStyle,
                    })
                  }
                }}
                className="grid w-full grid-cols-3 gap-1"
              >
                {SOURCE_WATERMARK_STYLES.map((styleOption) => (
                  <ToggleGroupItem
                    key={styleOption}
                    value={styleOption}
                    variant="outline"
                    size="sm"
                    className="h-8 min-w-0 px-2 text-xs data-[state=on]:border-foreground data-[state=on]:bg-secondary data-[state=on]:text-foreground"
                  >
                    <span className="truncate">
                      {t.sourceWatermarkStyleOptions[styleOption]}
                    </span>
                  </ToggleGroupItem>
                ))}
              </ToggleGroup>
            </div>

            {/* Font size & Opacity */}
            <div className="space-y-3">
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-xs">
                  <span className="text-muted-foreground">
                    {t.sourceWatermarkFontSize}
                  </span>
                  <span className="font-mono tabular-nums text-foreground">
                    {sourceWatermark.fontSize}px
                  </span>
                </div>
                <Slider
                  min={SOURCE_WATERMARK_FONT_SIZE_MIN}
                  max={SOURCE_WATERMARK_FONT_SIZE_MAX}
                  step={1}
                  aria-label={t.sourceWatermarkFontSize}
                  value={[sourceWatermark.fontSize]}
                  onValueChange={([size]) =>
                    onChangeSourceWatermark({
                      ...sourceWatermark,
                      fontSize: Math.round(
                        clamp(
                          size,
                          SOURCE_WATERMARK_FONT_SIZE_MIN,
                          SOURCE_WATERMARK_FONT_SIZE_MAX,
                        ),
                      ),
                    })
                  }
                />
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-xs">
                  <span className="text-muted-foreground">
                    {t.sourceWatermarkOpacity}
                  </span>
                  <span className="font-mono tabular-nums text-foreground">
                    {Math.round(sourceWatermark.opacity * 100)}%
                  </span>
                </div>
                <Slider
                  min={Math.round(SOURCE_WATERMARK_OPACITY_MIN * 100)}
                  max={Math.round(SOURCE_WATERMARK_OPACITY_MAX * 100)}
                  step={5}
                  aria-label={t.sourceWatermarkOpacity}
                  value={[Math.round(sourceWatermark.opacity * 100)]}
                  onValueChange={([pct]) =>
                    onChangeSourceWatermark({
                      ...sourceWatermark,
                      opacity:
                        Math.round(
                          clamp(
                            pct / 100,
                            SOURCE_WATERMARK_OPACITY_MIN,
                            SOURCE_WATERMARK_OPACITY_MAX,
                          ) * 100,
                        ) / 100,
                    })
                  }
                />
              </div>
            </div>

            <div className="flex items-center justify-between gap-2">
              <p className="text-[11px] leading-relaxed text-muted-foreground">
                {t.sourceWatermarkPositionHint}
              </p>
              {sourceMoved && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-7 shrink-0 px-2 text-xs text-muted-foreground hover:text-foreground"
                  onClick={() =>
                    onChangeSourceWatermark({
                      ...sourceWatermark,
                      x: DEFAULT_SOURCE_WATERMARK.x,
                      y: DEFAULT_SOURCE_WATERMARK.y,
                    })
                  }
                >
                  <RotateCcw className="mr-1 size-3" aria-hidden="true" />
                  {t.sourceWatermarkResetPosition}
                </Button>
              )}
            </div>
          </div>
        )}
      </section>

      <Separator />

      {/* Outro Select */}
      <div className="space-y-1.5">
        <label
          htmlFor="editor-outro-select"
          className="block text-xs font-medium text-foreground"
        >
          {t.clipEditorOutroLabel}
        </label>
        <Select
          value={outro?.outroId || NONE_VALUE}
          onValueChange={(value) => {
            if (value === NONE_VALUE) {
              onChangeOutro(null)
              return
            }
            const asset = outros.find((a) => a.id === value)
            onChangeOutro(
              asset
                ? {
                    outroId: asset.id,
                    durationSec: asset.durationSec,
                  }
                : null,
            )
          }}
        >
          <SelectTrigger id="editor-outro-select" className="w-full">
            <SelectValue placeholder={t.clipEditorNone} />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={NONE_VALUE}>{t.clipEditorNone}</SelectItem>
            {outros.map((a) => (
              <SelectItem key={a.id} value={a.id}>
                {a.name} ({a.durationSec.toFixed(1)}s)
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
    </div>
  )
}
