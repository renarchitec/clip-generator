import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from "react"
import {
  ArrowUpDown,
  Check,
  ChevronDown,
  GripHorizontal,
  ImageIcon,
  ImagePlus,
  Layers,
  Minus,
  Move,
  Pause,
  Play,
  Plus,
  RotateCcw,
  UserRound,
  Video,
  X,
} from "lucide-react"
import { BrollImagePreview } from "@/components/broll-image-preview"
import { LayeredFreeCropCanvas } from "@/components/editor-crop-preview"
import { apiUrl } from "@/lib/desktop"
import { splitScreenPanelMetrics, type LayeredFreeCrop } from "@/lib/free-crop"
import { BrollTools } from "@/components/broll-tools"
import { MediaSourcePicker, useSplitText } from "@/components/media-source-picker"
import { PanelImageInput } from "@/components/panel-image-input"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import {
  ResponsiveDialog,
  ResponsiveDialogClose,
  ResponsiveDialogContent,
  ResponsiveDialogFooter,
  ResponsiveDialogTitle,
} from "@/components/ui/responsive-dialog"
import { useT } from "@/lib/i18n"
import { panelImage, type PanelSide } from "@/lib/panel-images"
import {
  createSplitClipId,
  isValidClipSource,
  mergeClipSource,
  removeReviewClip,
  upsertReviewClip,
} from "@/lib/review-image"
import {
  applyThreePanelFrame,
  applyThreePanelPcts,
  applyTwoPanelTopPct,
  bannerImageRect,
  isDefaultThreePanelFrame,
  resolveThreePanelFits,
  resolveThreePanelFrames,
  SPLIT_PANEL_ZOOM_MAX,
  SPLIT_PANEL_ZOOM_MIN,
  SPLIT_SCREEN_MAX_CLIPS,
  SPLIT_THREE_PANEL_MAX_SIDE_PCT,
  SPLIT_THREE_PANEL_MIN_SIDE_PCT,
  SPLIT_TWO_PANEL_MAX_PCT,
  SPLIT_TWO_PANEL_MIN_PCT,
  type SplitPanelFit,
  type SplitScreenClipSource,
  type SplitScreenConfig,
  threePanelBannerSize,
  type ThreePanelFrame,
} from "@/lib/split-screen"
import type {
  WorkspaceAspectRatio,
  WorkspaceLayoutSpec,
  WorkspaceReframe,
} from "@/lib/workspace-layout"

export type WorkspaceLayoutChoice =
  | { kind: "reframe"; reframe: WorkspaceReframe }
  | { kind: "two_speakers" }
  | { kind: "facecam" }
  | { kind: "two_panel" }
  | { kind: "three_panel" }
  | { kind: "aspect"; aspectRatio: WorkspaceAspectRatio }

type Props = {
  sourceVideoUrl?: string
  sourceWidth?: number
  sourceHeight?: number
  layout: WorkspaceLayoutSpec
  splitScreen: SplitScreenConfig
  layeredFreeCrop?: LayeredFreeCrop | null
  primaryPanel?: ReactNode
  targetDurationSec?: number
  onChangeSplitScreen?: (next: SplitScreenConfig) => void
  onTogglePrimaryFreeCanvas?: () => void
  onSelectPanelImage?: (side: PanelSide, mediaId: string, label: string) => void
  onSelectLayout?: (choice: WorkspaceLayoutChoice) => void
  onFocusSource?: () => void
}

function WorkspaceLayeredPrimaryVideo({
  src,
  layers,
  targetWidth,
  targetHeight,
  sourceWidth,
  sourceHeight,
  ariaLabel,
}: {
  src: string
  layers: LayeredFreeCrop["layers"]
  targetWidth: number
  targetHeight: number
  sourceWidth?: number
  sourceHeight?: number
  ariaLabel: string
}) {
  const t = useT()
  const videoRef = useRef<HTMLVideoElement>(null)
  const [playing, setPlaying] = useState(false)
  const togglePlayback = () => {
    const media = videoRef.current
    if (!media) return
    if (media.paused || media.ended) void media.play().catch(() => {})
    else media.pause()
  }
  return (
    <div className="absolute inset-0 bg-black">
      <video
        ref={videoRef}
        src={src}
        muted
        loop
        playsInline
        preload="auto"
        aria-hidden="true"
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => setPlaying(false)}
        className="pointer-events-none absolute size-0 opacity-0"
      />
      <LayeredFreeCropCanvas
        video={videoRef}
        mediaSrc={src}
        layers={layers}
        targetWidth={targetWidth}
        targetHeight={targetHeight}
        sourceWidth={sourceWidth}
        sourceHeight={sourceHeight}
        onClick={togglePlayback}
        ariaLabel={ariaLabel}
        className="size-full object-contain"
      />
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            data-testid="layered-primary-play-toggle"
            aria-label={playing ? t.freeCropPause : t.freeCropPlay}
            aria-pressed={playing}
            onClick={togglePlayback}
            className="absolute bottom-1.5 left-1.5 z-[4] grid size-7 place-items-center rounded-full border border-white/25 bg-black/70 text-white shadow-xs backdrop-blur-[2px] outline-none transition-colors hover:border-accent hover:bg-black/85 focus-visible:ring-2 focus-visible:ring-accent max-sm:size-11"
          >
            {playing ? <Pause aria-hidden="true" className="size-3.5" /> : <Play aria-hidden="true" className="size-3.5" />}
          </button>
        </TooltipTrigger>
        <TooltipContent side="right">
          {playing ? t.freeCropPause : t.freeCropPlay}
        </TooltipContent>
      </Tooltip>
    </div>
  )
}

export function useWorkspaceLayoutLabel(layout: WorkspaceLayoutSpec): string {
  const t = useT()
  const st = useSplitText()

  switch (layout.kind) {
    case "three_panel":
      return `${layout.aspectRatio} · ${st.threePanels} · ${layout.proportionLabel ?? "25/50/25"}`
    case "two_panel":
      return `${layout.aspectRatio} · ${st.twoPanels} · ${layout.proportionLabel ?? layout.ratio ?? "50:50"}`
    case "two_speakers":
      return `${layout.aspectRatio} · ${t.twoSpeakers}`
    case "facecam":
      return `${layout.aspectRatio} · ${t.facecam}`
    case "free_crop":
      return `${layout.aspectRatio} · ${t.freeCrop}`
    case "center_crop":
      return `${layout.aspectRatio} · ${t.centerCrop}`
    case "face_tracking":
      return `${layout.aspectRatio} · ${t.faceTracking}`
    case "blurred_fill":
      return `${layout.aspectRatio} · ${t.blurredFill}`
    case "black_bars":
      return `${layout.aspectRatio} · ${t.blackBars}`
    case "landscape":
      return `${layout.aspectRatio} · ${st.landscape}`
  }
}

export function OutputLayoutMenu({
  layout,
  onSelectLayout,
  children,
  align = "end",
}: {
  layout: WorkspaceLayoutSpec
  onSelectLayout: (choice: WorkspaceLayoutChoice) => void
  children: ReactNode
  align?: "start" | "center" | "end"
}) {
  const t = useT()
  const st = useSplitText()

  const item = (label: string, active: boolean, choice: WorkspaceLayoutChoice, key: string) => (
    <DropdownMenuItem
      key={key}
      onSelect={() => onSelectLayout(choice)}
      className="flex items-center justify-between gap-3 text-xs"
    >
      <span>{label}</span>
      {active && <Check aria-hidden="true" className="size-3.5 text-accent" />}
    </DropdownMenuItem>
  )

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>{children}</DropdownMenuTrigger>
      <DropdownMenuContent align={align} className="w-48">
        {layout.aspectRatio === "9:16" ? (
          <>
            {item(t.freeCrop, layout.kind === "free_crop", { kind: "reframe", reframe: "free_crop" }, "free_crop")}
            {item(t.centerCrop, layout.kind === "center_crop", { kind: "reframe", reframe: "center_crop" }, "center_crop")}
            {item(t.faceTracking, layout.kind === "face_tracking", { kind: "reframe", reframe: "face_tracking" }, "face_tracking")}
            {item(t.blurredFill, layout.kind === "blurred_fill", { kind: "reframe", reframe: "blurred_fill" }, "blurred_fill")}
            {item(t.blackBars, layout.kind === "black_bars", { kind: "reframe", reframe: "black_bars" }, "black_bars")}
            <DropdownMenuSeparator />
            {item(t.twoSpeakers, layout.kind === "two_speakers", { kind: "two_speakers" }, "two_speakers")}
            {item(t.facecam, layout.kind === "facecam", { kind: "facecam" }, "facecam")}
            <DropdownMenuSeparator />
            {item(st.twoPanels, layout.kind === "two_panel", { kind: "two_panel" }, "two_panel")}
            {item(st.threePanels, layout.kind === "three_panel", { kind: "three_panel" }, "three_panel")}
          </>
        ) : layout.aspectRatio === "1:1" ? (
          <>
            {item(t.freeCrop, layout.kind === "free_crop", { kind: "reframe", reframe: "free_crop" }, "free_crop")}
            {item(t.centerCrop, layout.kind === "center_crop", { kind: "reframe", reframe: "center_crop" }, "center_crop")}
            {item(t.blurredFill, layout.kind === "blurred_fill", { kind: "reframe", reframe: "blurred_fill" }, "blurred_fill")}
            {item(t.blackBars, layout.kind === "black_bars", { kind: "reframe", reframe: "black_bars" }, "black_bars")}
          </>
        ) : (
          <>
            {item("9:16", false, { kind: "aspect", aspectRatio: "9:16" }, "9:16")}
            {item("1:1", false, { kind: "aspect", aspectRatio: "1:1" }, "1:1")}
            {item(`16:9 · ${st.landscape}`, layout.kind === "landscape", layout.kind === "free_crop" ? { kind: "reframe", reframe: "center_crop" } : { kind: "aspect", aspectRatio: "16:9" }, "16:9")}
            {item(t.freeCrop, layout.kind === "free_crop", { kind: "reframe", reframe: "free_crop" }, "free_crop")}
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function CornerBrackets({ className = "inset-2.5" }: { className?: string }) {
  return (
    <div aria-hidden="true" className={`pointer-events-none absolute ${className}`}>
      <span className="absolute left-0 top-0 h-2.5 w-2.5 border-l border-t border-white/35" />
      <span className="absolute right-0 top-0 h-2.5 w-2.5 border-r border-t border-white/35" />
      <span className="absolute bottom-0 left-0 h-2.5 w-2.5 border-b border-l border-white/35" />
      <span className="absolute bottom-0 right-0 h-2.5 w-2.5 border-b border-r border-white/35" />
    </div>
  )
}

function SplitSeamHandle({
  containerRef,
  topStylePct,
  valuePct,
  minPct,
  maxPct,
  direction,
  readout,
  ariaLabel,
  testId,
  snapTo,
  onChangePct,
}: {
  containerRef: React.RefObject<HTMLDivElement | null>
  topStylePct: number
  valuePct: number
  minPct: number
  maxPct: number
  direction: "top" | "bottom"
  readout: string
  ariaLabel: string
  testId: string
  snapTo?: number
  onChangePct: (nextPct: number) => void
}) {
  const dragPointerId = useRef<number | null>(null)
  const [dragging, setDragging] = useState(false)

  const commitFromClientY = (clientY: number) => {
    const el = containerRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    if (rect.height <= 0) return
    const rawFromTop = ((clientY - rect.top) / rect.height) * 100
    let pct = direction === "top" ? rawFromTop : 100 - rawFromTop
    if (snapTo !== undefined && Math.abs(pct - snapTo) <= 1.5) {
      pct = snapTo
    }
    onChangePct(Math.min(maxPct, Math.max(minPct, Math.round(pct))))
  }

  const handlePointerDown = (event: PointerEvent<HTMLButtonElement>) => {
    event.preventDefault()
    event.stopPropagation()
    dragPointerId.current = event.pointerId
    event.currentTarget.setPointerCapture(event.pointerId)
    setDragging(true)
    commitFromClientY(event.clientY)
  }

  const handlePointerMove = (event: PointerEvent<HTMLButtonElement>) => {
    if (dragPointerId.current !== event.pointerId) return
    commitFromClientY(event.clientY)
  }

  const handlePointerEnd = (event: PointerEvent<HTMLButtonElement>) => {
    if (dragPointerId.current !== event.pointerId) return
    dragPointerId.current = null
    setDragging(false)
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return
    event.preventDefault()
    const step = event.shiftKey ? 5 : 1
    const moveUp = event.key === "ArrowUp"
    const delta = direction === "top" ? (moveUp ? -step : step) : moveUp ? step : -step
    onChangePct(Math.min(maxPct, Math.max(minPct, valuePct + delta)))
  }

  return (
    <button
      type="button"
      role="slider"
      data-testid={testId}
      aria-orientation="vertical"
      aria-label={ariaLabel}
      aria-valuemin={minPct}
      aria-valuemax={maxPct}
      aria-valuenow={valuePct}
      aria-valuetext={readout}
      title={ariaLabel}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerEnd}
      onPointerCancel={handlePointerEnd}
      onKeyDown={handleKeyDown}
      style={{ top: `${topStylePct}%` }}
      className="group/seam pointer-events-auto absolute inset-x-0 z-[8] flex h-5 -translate-y-1/2 cursor-row-resize touch-none items-center outline-none"
    >
      <span
        aria-hidden="true"
        className={`h-px w-full transition-colors ${
          dragging
            ? "h-[2px] bg-accent shadow-[0_0_8px_rgba(255,255,255,0.4)]"
            : "bg-white/40 group-hover/seam:h-[2px] group-hover/seam:bg-accent group-focus-visible/seam:h-[2px] group-focus-visible/seam:bg-accent"
        }`}
      />
      <span
        aria-hidden="true"
        className={`pointer-events-none absolute right-1.5 flex items-center gap-1 rounded-full border px-1.5 py-0.5 font-mono text-[9px] leading-none tabular-nums shadow-sm backdrop-blur-[2px] transition-all ${
          dragging
            ? "border-accent bg-accent text-accent-foreground"
            : "border-white/25 bg-zinc-900/85 text-zinc-200 group-hover/seam:border-accent group-hover/seam:bg-zinc-900 group-hover/seam:text-white group-focus-visible/seam:border-accent group-focus-visible/seam:ring-1 group-focus-visible/seam:ring-accent"
        }`}
      >
        <GripHorizontal className="size-2.5 shrink-0" />
        <span className={dragging ? "inline" : "hidden group-hover/seam:inline group-focus-visible/seam:inline"}>
          {readout}
        </span>
      </span>
    </button>
  )
}

const BANNER_DRAG_THRESHOLD_PX = 4

function BannerImageLayer({
  mediaId,
  alt,
  fit,
  frame,
  banner,
  touchAdjust = false,
  onFrameChange,
  hint,
}: {
  mediaId: string
  alt: string
  fit: SplitPanelFit
  frame: ThreePanelFrame
  banner: { width: number; height: number }
  touchAdjust?: boolean
  onFrameChange?: (patch: Partial<ThreePanelFrame>) => void
  hint?: string
}) {
  const surfaceRef = useRef<HTMLDivElement>(null)
  const drag = useRef<{ id: number; x: number; y: number; panX: number; panY: number; moved: boolean } | null>(null)
  const suppressClick = useRef(false)
  const [imageSize, setImageSize] = useState<{ width: number; height: number } | null>(null)
  const [dragging, setDragging] = useState(false)
  const src = apiUrl(`/media/${encodeURIComponent(mediaId)}/file`)
  const rect = imageSize ? bannerImageRect(imageSize.width, imageSize.height, banner, fit, frame) : null

  const editable = Boolean(onFrameChange)
  const zoomRef = useRef(frame.zoom)
  zoomRef.current = frame.zoom
  const onFrameChangeRef = useRef(onFrameChange)
  onFrameChangeRef.current = onFrameChange
  // React registers wheel listeners as passive; Ctrl/⌘ + wheel (and trackpad pinch) must not zoom the page.
  useEffect(() => {
    const el = surfaceRef.current
    if (!el || !editable) return
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return
      event.preventDefault()
      onFrameChangeRef.current?.({ zoom: zoomRef.current * Math.exp(-event.deltaY * 0.01) })
    }
    el.addEventListener("wheel", onWheel, { passive: false })
    return () => el.removeEventListener("wheel", onWheel)
  }, [editable])

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (!onFrameChange || event.button !== 0) return
    // Touch scrolls the page unless the banner is in move mode (which also sets touch-action: none).
    if (event.pointerType === "touch" && !touchAdjust) return
    drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, panX: frame.panX, panY: frame.panY, moved: false }
  }

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const d = drag.current
    if (!d || d.id !== event.pointerId || !rect || !onFrameChange) return
    const dx = event.clientX - d.x
    const dy = event.clientY - d.y
    if (!d.moved) {
      if (Math.hypot(dx, dy) < BANNER_DRAG_THRESHOLD_PX) return
      d.moved = true
      event.currentTarget.setPointerCapture(event.pointerId)
      setDragging(true)
    }
    const box = event.currentTarget.getBoundingClientRect()
    const halfGapX = (Math.abs(100 - rect.width) / 100) * box.width / 2
    const halfGapY = (Math.abs(100 - rect.height) / 100) * box.height / 2
    onFrameChange({
      panX: halfGapX > 0.5 ? d.panX + (dx / halfGapX) * 100 : d.panX,
      panY: halfGapY > 0.5 ? d.panY + (dy / halfGapY) * 100 : d.panY,
    })
  }

  const handlePointerEnd = (event: PointerEvent<HTMLDivElement>) => {
    const d = drag.current
    if (!d || d.id !== event.pointerId) return
    suppressClick.current = d.moved
    drag.current = null
    setDragging(false)
  }

  const placed = rect
    ? { left: `${rect.left}%`, top: `${rect.top}%`, width: `${rect.width}%`, height: `${rect.height}%` }
    : undefined

  return (
    <>
      {fit === "contain_blur" && (
        <img
          src={src}
          alt=""
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 size-full scale-110 object-cover opacity-55 blur-md"
        />
      )}
      <img
        src={src}
        alt={alt}
        draggable={false}
        onLoad={(event) => {
          const { naturalWidth, naturalHeight } = event.currentTarget
          if (naturalWidth > 0 && naturalHeight > 0) setImageSize({ width: naturalWidth, height: naturalHeight })
        }}
        style={placed}
        className={
          placed
            ? "pointer-events-none absolute z-[1] max-h-none max-w-none"
            : fit === "contain_blur"
              ? "pointer-events-none relative z-[1] max-h-full max-w-full object-contain"
              : "pointer-events-none size-full object-cover"
        }
      />
      {onFrameChange && (
        <div
          ref={surfaceRef}
          aria-hidden="true"
          data-testid="three-panel-banner-surface"
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerEnd}
          onPointerCancel={handlePointerEnd}
          onClick={(event) => {
            if (!suppressClick.current && !touchAdjust) return
            suppressClick.current = false
            event.preventDefault()
            event.stopPropagation()
          }}
          className={`absolute inset-0 z-[2] ${touchAdjust ? "touch-none ring-2 ring-inset ring-accent" : ""} ${dragging ? "cursor-grabbing" : "cursor-grab"}`}
        />
      )}
      {hint && !dragging && (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 z-[2] flex items-center justify-center bg-black/0 transition-colors group-hover/slot:bg-black/35 group-focus-visible/slot:bg-black/35"
        >
          <span className="inline-flex items-center gap-1 rounded-full border border-white/30 bg-black/75 px-2 py-0.5 text-[10px] font-medium text-white opacity-0 shadow-sm backdrop-blur-[2px] transition-opacity group-hover/slot:opacity-100 group-focus-visible/slot:opacity-100">
            <ImagePlus className="size-2.5" />
            {hint}
          </span>
        </span>
      )}
    </>
  )
}

function TwoPanelSlot({
  title,
  meta,
  fit,
  emphasize = false,
  imageMediaId,
  imageAlt,
  fitTestId,
  onToggleFit,
  onTitleClick,
  brollAction,
  layeredPrimary,
  primaryPanel,
  onToggleFreeCanvas,
}: {
  title: string
  meta?: string
  fit?: SplitPanelFit
  emphasize?: boolean
  imageMediaId?: string
  imageAlt?: string
  fitTestId?: string
  onToggleFit?: () => void
  onTitleClick?: () => void
  brollAction?: { label: string; onClick: () => void }
  layeredPrimary?: { src?: string; crop: LayeredFreeCrop; width: number; height: number; sourceWidth?: number; sourceHeight?: number } | null
  primaryPanel?: ReactNode
  onToggleFreeCanvas?: () => void
}) {
  const t = useT()
  const st = useSplitText()
  const fitLabel = fit === "contain_blur" ? st.contain_blur : st.cover

  return (
    <div
      className={`relative flex size-full flex-col items-center justify-center overflow-hidden px-2.5 text-center ${
        emphasize
          ? "bg-[linear-gradient(160deg,#27272a_0%,#18181b_100%)]"
          : "bg-[linear-gradient(160deg,#1c1c21_0%,#111114_100%)]"
      }`}
    >
      {primaryPanel ?? (layeredPrimary?.src && (
        <WorkspaceLayeredPrimaryVideo
          src={layeredPrimary.src}
          layers={layeredPrimary.crop.layers}
          targetWidth={layeredPrimary.width}
          targetHeight={layeredPrimary.height}
          sourceWidth={layeredPrimary.sourceWidth}
          sourceHeight={layeredPrimary.sourceHeight}
          ariaLabel={title}
        />
      ))}
      {imageMediaId && (
        <>
          {fit === "contain_blur" ? (
            <>
              <img
                src={apiUrl(`/media/${encodeURIComponent(imageMediaId)}/file`)}
                alt=""
                aria-hidden="true"
                className="absolute inset-0 size-full scale-110 object-cover opacity-45 blur-md"
              />
              <img
                src={apiUrl(`/media/${encodeURIComponent(imageMediaId)}/file`)}
                alt={imageAlt || title}
                className="absolute inset-2 m-auto max-h-[calc(100%-1rem)] max-w-[calc(100%-1rem)] rounded-[3px] object-contain shadow-sm"
              />
            </>
          ) : (
            <img
              src={apiUrl(`/media/${encodeURIComponent(imageMediaId)}/file`)}
              alt={imageAlt || title}
              className="absolute inset-0 size-full object-cover opacity-75"
            />
          )}
          <div aria-hidden="true" className="absolute inset-0 bg-black/35" />
        </>
      )}

      {!imageMediaId && fit === "contain_blur" && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-3 top-1/2 h-[54%] -translate-y-1/2 rounded-[4px] border border-white/15 bg-white/[0.06]"
        />
      )}

      <div className="relative z-[3] flex flex-col items-center gap-1">
        {onTitleClick ? (
          <button
            type="button"
            onClick={onTitleClick}
            className="rounded px-1.5 py-0.5 text-[11px] font-semibold tracking-[-0.01em] text-zinc-100 drop-shadow-[0_1px_2px_rgba(0,0,0,0.8)] outline-none transition-colors hover:bg-white/10 focus-visible:ring-1 focus-visible:ring-accent"
          >
            {title}
          </button>
        ) : (
          <span className="text-[11px] font-semibold tracking-[-0.01em] text-zinc-100 drop-shadow-[0_1px_2px_rgba(0,0,0,0.8)]">
            {title}
          </span>
        )}
        <div className="flex items-center gap-1">
          {onToggleFit ? (
            <button
              type="button"
              data-testid={fitTestId}
              title={st.togglePanelFit}
              aria-label={`${title}: ${fitLabel}. ${st.togglePanelFit}`}
              onClick={onToggleFit}
              className="rounded-full border border-white/20 bg-black/45 px-2 py-0.5 font-mono text-[9px] text-zinc-200 shadow-xs backdrop-blur-[2px] outline-none transition-colors hover:border-accent/80 hover:bg-black/70 hover:text-white focus-visible:ring-1 focus-visible:ring-accent"
            >
              {meta ? `${meta} · ${fitLabel}` : fitLabel}
            </button>
          ) : (
            <span className="rounded-full border border-white/15 bg-black/55 px-2 py-0.5 font-mono text-[9px] text-zinc-200 drop-shadow-[0_1px_2px_rgba(0,0,0,0.8)]">
              {layeredPrimary ? meta : meta ? `${meta} · ${fitLabel}` : fitLabel}
            </span>
          )}
          {onToggleFreeCanvas && (
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  data-testid="split-primary-free-canvas-toggle"
                  aria-label={layeredPrimary ? t.freeCanvasDisable : t.freeCanvasEnable}
                  aria-pressed={Boolean(layeredPrimary)}
                  onClick={onToggleFreeCanvas}
                  className={`grid size-6 place-items-center rounded-full border shadow-xs backdrop-blur-[2px] outline-none transition-colors focus-visible:ring-1 focus-visible:ring-accent max-sm:size-11 ${
                    layeredPrimary
                      ? "border-accent bg-accent text-accent-foreground"
                      : "border-white/20 bg-black/55 text-zinc-200 hover:border-accent/80 hover:text-white"
                  }`}
                >
                  <Layers aria-hidden="true" className="size-3" />
                </button>
              </TooltipTrigger>
              <TooltipContent side="bottom">
                {layeredPrimary ? t.freeCanvasDisable : t.freeCanvasEnable}
              </TooltipContent>
            </Tooltip>
          )}
        </div>
        {brollAction && (
          <button
            type="button"
            data-testid="split-broll-edit"
            onClick={brollAction.onClick}
            className="mt-0.5 inline-flex items-center gap-1 rounded-full border border-white/25 bg-black/55 px-2 py-0.5 text-[10px] font-medium text-zinc-100 shadow-xs backdrop-blur-[2px] outline-none transition-colors hover:border-accent hover:bg-black/75 focus-visible:ring-1 focus-visible:ring-accent"
          >
            <ImagePlus aria-hidden="true" className="size-2.5" />
            <span>{brollAction.label}</span>
          </button>
        )}
      </div>
    </div>
  )
}

function ModeSwitcherChip({
  layout,
  label,
  onSelectLayout,
  className = "",
}: {
  layout: WorkspaceLayoutSpec
  label: string
  onSelectLayout?: (choice: WorkspaceLayoutChoice) => void
  className?: string
}) {
  const st = useSplitText()
  if (!onSelectLayout) {
    return <span className={`font-mono text-[9px] text-zinc-400 ${className}`}>{label}</span>
  }
  return (
    <OutputLayoutMenu layout={layout} onSelectLayout={onSelectLayout} align="center">
      <button
        type="button"
        data-testid="preview-mode-chip"
        aria-label={`${label}. ${st.switchLayout}`}
        className={`relative z-[4] inline-flex items-center gap-1 rounded-full border border-white/20 bg-black/50 px-2 py-0.5 font-mono text-[9px] text-zinc-200 backdrop-blur-[2px] outline-none transition-colors hover:border-accent/80 hover:bg-black/70 hover:text-white focus-visible:ring-1 focus-visible:ring-accent ${className}`}
      >
        <span>{label}</span>
        <ChevronDown aria-hidden="true" className="size-2.5 opacity-80" />
      </button>
    </OutputLayoutMenu>
  )
}

function BrollEditorDialogBody({
  splitScreen,
  targetDurationSec,
  onChangeSplitScreen,
  onClose,
}: {
  splitScreen: SplitScreenConfig
  targetDurationSec: number
  onChangeSplitScreen: (next: SplitScreenConfig) => void
  onClose: () => void
}) {
  const st = useSplitText()
  const initialExisting = splitScreen.clips[0] ?? null
  const [initialNewId] = useState(() => (initialExisting ? null : createSplitClipId()))
  const [newDraftId, setNewDraftId] = useState<string | null>(initialNewId)
  const [selectedId, setSelectedId] = useState<string>(initialExisting?.id ?? initialNewId!)
  const [draftsById, setDraftsById] = useState<Record<string, SplitScreenClipSource>>(() =>
    initialExisting
      ? {}
      : { [initialNewId!]: { id: initialNewId!, kind: "upload", label: "" } },
  )
  const [customLabelsById, setCustomLabelsById] = useState<Record<string, boolean>>(() =>
    Object.fromEntries(splitScreen.clips.map((clip) => [clip.id, Boolean(clip.label.trim())])),
  )

  const existingClip = splitScreen.clips.find((c) => c.id === selectedId)
  const isAddingNew = !existingClip
  const draft: SplitScreenClipSource =
    draftsById[selectedId] ??
    existingClip ?? { id: selectedId, kind: "upload", label: "" }
  const customLabel = customLabelsById[selectedId] ?? Boolean(draft.label.trim())
  const valid = isValidClipSource(draft)

  const updateCurrentDraft = (
    updater: (prev: SplitScreenClipSource) => SplitScreenClipSource,
  ) => {
    setDraftsById((prev) => {
      const base =
        prev[selectedId] ??
        splitScreen.clips.find((c) => c.id === selectedId) ?? {
          id: selectedId,
          kind: "upload",
          label: "",
        }
      return { ...prev, [selectedId]: updater(base) }
    })
  }

  const selectExisting = (clip: SplitScreenClipSource) => {
    if (clip.id === selectedId) return
    setSelectedId(clip.id)
  }

  const startNewDraft = () => {
    if (splitScreen.clips.length >= SPLIT_SCREEN_MAX_CLIPS) return
    if (newDraftId && selectedId === newDraftId) return
    if (newDraftId && draftsById[newDraftId]) {
      setSelectedId(newDraftId)
      return
    }
    const id = createSplitClipId()
    setNewDraftId(id)
    setSelectedId(id)
    setDraftsById((prev) => ({
      ...prev,
      [id]: { id, kind: "upload", label: "" },
    }))
    setCustomLabelsById((prev) => ({ ...prev, [id]: false }))
  }

  const handleRemove = () => {
    if (isAddingNew) return
    const removedId = draft.id
    const nextConfig = removeReviewClip(splitScreen, removedId)
    onChangeSplitScreen(nextConfig)
    setDraftsById((prev) => {
      const next = { ...prev }
      delete next[removedId]
      return next
    })
    const fallback = nextConfig.clips[0] ?? null
    if (fallback) {
      setSelectedId(fallback.id)
    } else if (newDraftId && draftsById[newDraftId]) {
      setSelectedId(newDraftId)
    } else {
      const id = createSplitClipId()
      setNewDraftId(id)
      setSelectedId(id)
      setDraftsById((prev) => ({ ...prev, [id]: { id, kind: "upload", label: "" } }))
      setCustomLabelsById((prev) => ({ ...prev, [id]: false }))
    }
  }

  const handleSave = () => {
    if (!valid) return
    let nextConfig = splitScreen
    // Commit every valid dirty existing clip first, then any valid new draft
    for (const clip of splitScreen.clips) {
      const dirty = draftsById[clip.id]
      if (dirty && isValidClipSource(dirty)) {
        nextConfig = upsertReviewClip(nextConfig, {
          ...dirty,
          label: dirty.label.trim(),
        })
      }
    }
    if (newDraftId && draftsById[newDraftId] && isValidClipSource(draftsById[newDraftId])) {
      const created = draftsById[newDraftId]
      nextConfig = upsertReviewClip(nextConfig, {
        ...created,
        label: created.label.trim(),
      })
    }
    onChangeSplitScreen(nextConfig)
    onClose()
  }

  return (
    <>
      <div className="min-h-0 min-w-0 flex-1 space-y-3.5 overflow-x-hidden overflow-y-auto px-4 py-4 sm:px-5">
        {splitScreen.clips.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5">
            {splitScreen.clips.map((clip, index) => {
              const displayLabel = draftsById[clip.id]?.label ?? clip.label
              return (
                <Button
                  key={clip.id}
                  type="button"
                  size="sm"
                  variant={!isAddingNew && clip.id === selectedId ? "secondary" : "outline"}
                  className="min-h-11 px-2.5 text-xs sm:h-7 sm:min-h-0"
                  onClick={() => selectExisting(clip)}
                >
                  #{index + 1} {displayLabel ? `· ${displayLabel.slice(0, 14)}` : ""}
                </Button>
              )
            })}
            {splitScreen.clips.length < SPLIT_SCREEN_MAX_CLIPS && (
              <Button
                type="button"
                size="sm"
                data-testid="layout-broll-add-new"
                variant={isAddingNew ? "secondary" : "ghost"}
                className="min-h-11 gap-1 px-2.5 text-xs sm:h-7 sm:min-h-0 sm:px-2"
                onClick={startNewDraft}
              >
                <Plus aria-hidden="true" className="size-3" />
                {isAddingNew ? st.newClip : st.add}
              </Button>
            )}
          </div>
        )}
        <MediaSourcePicker
          allowImages
          value={draft}
          onChange={(src) =>
            updateCurrentDraft((prev) => mergeClipSource(prev, src, { keepLabel: customLabel }))
          }
        />
        <label className="block space-y-1 text-xs font-medium text-muted-foreground">
          <span>{st.topic}</span>
          <Input
            value={draft.label}
            maxLength={120}
            placeholder={st.example}
            onChange={(event) => {
              const nextLabel = event.target.value
              setCustomLabelsById((prev) => ({
                ...prev,
                [selectedId]: Boolean(nextLabel.trim()),
              }))
              updateCurrentDraft((prev) => ({ ...prev, label: nextLabel }))
            }}
          />
        </label>
        {draft.mediaType === "image" && draft.mediaId && (
          <BrollImagePreview
            mediaId={draft.mediaId}
            label={draft.label || st.image}
            thumbnailClassName="h-20 max-w-full object-contain"
          />
        )}
        {draft.mediaType !== "image" && (
          <div className="grid grid-cols-2 gap-2.5">
            {(["startSec", "endSec"] as const).map((field) => (
              <label
                key={field}
                className="block min-w-0 space-y-1 text-xs font-medium text-muted-foreground"
              >
                <span>{field === "startSec" ? st.start : st.end}</span>
                <Input
                  type="number"
                  min={0}
                  step="any"
                  value={draft[field] ?? ""}
                  onChange={(event) =>
                    updateCurrentDraft((prev) => ({
                      ...prev,
                      [field]:
                        event.target.value === ""
                          ? undefined
                          : Math.max(0, Number(event.target.value)),
                    }))
                  }
                />
              </label>
            ))}
          </div>
        )}
        <BrollTools
          source={draft}
          duration={targetDurationSec}
          select={(src) =>
            updateCurrentDraft((prev) => mergeClipSource(prev, src, { keepLabel: customLabel }))
          }
        />
      </div>
      <ResponsiveDialogFooter className="shrink-0 border-t border-border bg-card px-4 py-3 sm:px-5">
        {!isAddingNew && (
          <Button
            type="button"
            variant="ghost"
            data-testid="layout-broll-remove"
            className="min-h-11 text-destructive hover:text-destructive sm:mr-auto sm:min-h-9"
            onClick={handleRemove}
          >
            {st.remove}
          </Button>
        )}
        <Button type="button" variant="outline" className="min-h-11 sm:min-h-9" onClick={onClose}>
          {st.reviewCancel}
        </Button>
        <Button
          type="button"
          data-testid="layout-broll-save"
          className="min-h-11 sm:min-h-9"
          disabled={!valid}
          onClick={handleSave}
        >
          {isAddingNew ? st.add : st.reviewSaveClip}
        </Button>
      </ResponsiveDialogFooter>
    </>
  )
}

export function WorkspaceLayoutPreview({
  sourceVideoUrl,
  sourceWidth,
  sourceHeight,
  layout,
  splitScreen,
  layeredFreeCrop,
  primaryPanel,
  targetDurationSec = 45,
  onChangeSplitScreen,
  onTogglePrimaryFreeCanvas,
  onSelectPanelImage,
  onSelectLayout,
  onFocusSource,
}: Props) {
  const t = useT()
  const st = useSplitText()
  const containerRef = useRef<HTMLDivElement>(null)
  const [editingPanelSide, setEditingPanelSide] = useState<PanelSide | null>(null)
  const [touchAdjustSide, setTouchAdjustSide] = useState<PanelSide | null>(null)
  const [brollDialogOpen, setBrollDialogOpen] = useState(false)
  const [brollDialogSession, setBrollDialogSession] = useState(0)
  const handleBrollDialogOpenChange = (open: boolean) => {
    if (open) setBrollDialogSession((n) => n + 1)
    setBrollDialogOpen(open)
  }

  if (layout.kind === "three_panel") {
    const topImage = panelImage(splitScreen, "top")
    const bottomImage = panelImage(splitScreen, "bottom")
    const topPct = layout.topPct ?? 25
    const bottomPct = layout.bottomPct ?? 25
    const middlePct = layout.middlePct ?? Math.max(20, 100 - topPct - bottomPct)
    const { topFit, centerFit, bottomFit } = resolveThreePanelFits(splitScreen)
    const frames = resolveThreePanelFrames(splitScreen)
    const readout = `${topPct}/${middlePct}/${bottomPct}`
    const editingImage = editingPanelSide ? panelImage(splitScreen, editingPanelSide) : undefined
    const editingPct = editingPanelSide === "top" ? topPct : bottomPct
    const editingLabel = editingPanelSide === "top" ? st.topImage : st.bottomImage
    const fitLabelOf = (fit: SplitPanelFit) => (fit === "contain_blur" ? st.contain_blur : st.cover)
    const panelMetrics = splitScreenPanelMetrics(splitScreen)
    const threeLayered = Boolean(layeredFreeCrop)

    const toggleThreeFit = (which: "topFit" | "primaryFit" | "bottomFit") => {
      if (!onChangeSplitScreen) return
      const currentFit =
        which === "topFit" ? topFit : which === "bottomFit" ? bottomFit : centerFit
      const nextFit: SplitPanelFit = currentFit === "cover" ? "contain_blur" : "cover"
      onChangeSplitScreen({ ...splitScreen, [which]: nextFit })
    }

    const renderImageSlot = (
      side: PanelSide,
      image: ReturnType<typeof panelImage>,
      label: string,
      pct: number,
      fit: SplitPanelFit,
      frame: ThreePanelFrame,
    ) => {
      const compact = pct <= 16
      const interactive = Boolean(onSelectPanelImage)
      const fitKey = side === "top" ? "topFit" : "bottomFit"
      const fitLabel = fitLabelOf(fit)
      const frameEditable = Boolean(onChangeSplitScreen && image?.mediaId)
      const setFrame = (patch: Partial<ThreePanelFrame>) =>
        onChangeSplitScreen?.(applyThreePanelFrame(splitScreen, side, patch))
      const content = image?.mediaId ? (
        <>
          <BannerImageLayer
            key={image.mediaId}
            mediaId={image.mediaId}
            alt={image.label || label}
            fit={fit}
            frame={frame}
            banner={threePanelBannerSize(pct)}
            touchAdjust={frameEditable && touchAdjustSide === side}
            onFrameChange={frameEditable ? setFrame : undefined}
            hint={interactive ? (frameEditable ? st.dragBannerHint : st.changeImage) : undefined}
          />
          <span
            className={`pointer-events-none absolute left-1.5 z-[3] max-w-[42%] truncate rounded bg-black/65 px-1.5 py-0.5 font-mono text-[9px] text-zinc-200 pointer-coarse:max-w-[38%] pointer-coarse:text-[8px] ${
              side === "top" ? "top-1.5" : "bottom-1.5"
            }`}
          >
            {label} · {pct}%
          </span>
        </>
      ) : (
        <>
          {fit === "contain_blur" && (
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-x-3 top-1/2 h-[54%] -translate-y-1/2 rounded-[4px] border border-white/15 bg-white/[0.06]"
            />
          )}
          <div
            className={`relative z-[2] flex items-center px-2 text-center ${
              compact ? "flex-row gap-1.5" : "flex-col gap-0.5"
            }`}
          >
            <ImageIcon
              aria-hidden="true"
              className="size-3.5 shrink-0 text-zinc-400 transition-colors group-hover/slot:text-accent"
            />
            <span className="text-[10px] font-medium text-zinc-300 group-hover/slot:text-white">
              {label}
            </span>
            <span className="font-mono text-[9px] text-zinc-400">
              {pct}%
              {interactive && !compact ? ` · ${st.chooseImage}` : ""}
            </span>
          </div>
        </>
      )

      const fitBadgePos = side === "top" ? "top-1.5" : "bottom-1.5"
      const fitShort = fit === "contain_blur" ? st.fitShortBlur : st.fitShortFill
      const chipBase =
        "size-4 place-items-center rounded-full text-zinc-200 outline-none transition-colors hover:bg-white/15 hover:text-white focus-visible:ring-1 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent pointer-coarse:size-8"
      const chipButton = `grid ${chipBase}`
      const chipBadge = "size-[18px] border border-white/20 bg-black/60 shadow-xs backdrop-blur-[2px] pointer-coarse:size-8"
      const touchAdjusting = touchAdjustSide === side
      const resetFrame = () => setFrame({ zoom: 1, panX: 0, panY: 0 })
      const showReset = frameEditable && !isDefaultThreePanelFrame(frame)
      const zoomStep = (delta: number) => setFrame({ zoom: frame.zoom + delta })
      const resetChip = showReset ? (
        <button
          type="button"
          data-testid={`three-panel-frame-reset-${side}`}
          title={st.resetBannerFrame}
          aria-label={`${label}: ${st.resetBannerFrame}`}
          onClick={resetFrame}
          className={`${chipButton} ${chipBadge} pointer-coarse:hidden`}
        >
          <RotateCcw aria-hidden="true" className="size-2.5" />
        </button>
      ) : null
      const frameControl = frameEditable ? (
        <>
          {resetChip}
          <div className="flex shrink-0 items-center rounded-full border border-white/20 bg-black/60 p-px shadow-xs backdrop-blur-[2px]">
            <button
              type="button"
              data-testid={`three-panel-move-${side}`}
              title={st.moveBannerImage}
              aria-label={`${label}: ${st.moveBannerImage}`}
              aria-pressed={touchAdjusting}
              onClick={() => setTouchAdjustSide(touchAdjusting ? null : side)}
              className={`${chipButton} hidden border-r border-white/15 pointer-coarse:grid aria-pressed:bg-accent aria-pressed:text-accent-foreground`}
            >
              <Move aria-hidden="true" className="size-2.5 pointer-coarse:size-3.5" />
            </button>
            <button
              type="button"
              data-testid={`three-panel-zoom-out-${side}`}
              title={st.zoomOut}
              aria-label={`${label}: ${st.zoomOut}`}
              disabled={frame.zoom <= SPLIT_PANEL_ZOOM_MIN}
              onClick={() => zoomStep(-0.1)}
              className={chipButton}
            >
              <Minus aria-hidden="true" className="size-2.5 pointer-coarse:size-3.5" />
            </button>
            <span
              data-testid={`three-panel-zoom-${side}`}
              aria-live="polite"
              className="min-w-7 text-center font-mono text-[9px] tabular-nums text-zinc-200 pointer-coarse:min-w-6 pointer-coarse:text-[9px]"
            >
              {frame.zoom.toFixed(1)}×
            </span>
            <button
              type="button"
              data-testid={`three-panel-zoom-in-${side}`}
              title={st.zoomIn}
              aria-label={`${label}: ${st.zoomIn}`}
              disabled={frame.zoom >= SPLIT_PANEL_ZOOM_MAX}
              onClick={() => zoomStep(0.1)}
              className={chipButton}
            >
              <Plus aria-hidden="true" className="size-2.5 pointer-coarse:size-3.5" />
            </button>
            {showReset ? (
              <button
                type="button"
                data-testid={`three-panel-frame-reset-coarse-${side}`}
                title={st.resetBannerFrame}
                aria-label={`${label}: ${st.resetBannerFrame}`}
                onClick={resetFrame}
                className={`${chipButton} hidden border-l border-white/15 pointer-coarse:grid`}
              >
                <RotateCcw aria-hidden="true" className="size-2.5 pointer-coarse:size-3.5" />
              </button>
            ) : null}
          </div>
        </>
      ) : null
      const fitControl = onChangeSplitScreen ? (
        <button
          type="button"
          data-testid={`three-panel-fit-${side}`}
          title={st.togglePanelFit}
          aria-label={`${label}: ${fitLabel}. ${st.togglePanelFit}`}
          onClick={() => toggleThreeFit(fitKey)}
          className="shrink-0 rounded-full border border-white/20 bg-black/60 px-1.5 py-0.5 font-mono text-[9px] leading-none whitespace-nowrap text-zinc-200 shadow-xs backdrop-blur-[2px] outline-none transition-colors hover:border-accent/80 hover:bg-black/80 hover:text-white focus-visible:ring-1 focus-visible:ring-accent pointer-coarse:grid pointer-coarse:size-8 pointer-coarse:place-items-center pointer-coarse:p-0 pointer-coarse:text-[10px] pointer-coarse:font-semibold"
        >
          <span className="pointer-coarse:hidden">{fitLabel}</span>
          <span className="hidden pointer-coarse:inline">{fitShort}</span>
        </button>
      ) : (
        <span className="pointer-events-none rounded bg-black/65 px-1.5 py-0.5 font-mono text-[9px] text-zinc-200">
          {fitLabel}
        </span>
      )
      const handleSlotKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
        if (!frameEditable) return
        const step = event.shiftKey ? 25 : 5
        const patch: Partial<ThreePanelFrame> | null =
          event.key === "ArrowLeft" ? { panX: frame.panX - step }
          : event.key === "ArrowRight" ? { panX: frame.panX + step }
          : event.key === "ArrowUp" ? { panY: frame.panY - step }
          : event.key === "ArrowDown" ? { panY: frame.panY + step }
          : event.key === "+" || event.key === "=" ? { zoom: frame.zoom + 0.1 }
          : event.key === "-" ? { zoom: frame.zoom - 0.1 }
          : event.key === "0" ? { zoom: 1, panX: 0, panY: 0 }
          : null
        if (!patch) return
        event.preventDefault()
        setFrame(patch)
      }

      const slotClass = `group/slot relative z-[2] flex w-full items-center justify-center overflow-hidden bg-zinc-900/95 outline-none transition-shadow ${
        side === "top" ? "border-b border-white/15" : "border-t border-white/15"
      } ${
        interactive
          ? "hover:ring-1 hover:ring-inset hover:ring-accent/80 focus-within:ring-2 focus-within:ring-inset focus-within:ring-accent"
          : ""
      }`

      const slotStylePct = threeLayered
        ? side === "top"
          ? panelMetrics.topStylePct
          : panelMetrics.bottomStylePct
        : pct

      return (
        <div style={{ height: `${slotStylePct}%` }} className={slotClass} data-testid={`three-panel-banner-${side}`}>
          {interactive ? (
            <button
              type="button"
              data-testid={`three-panel-slot-${side}`}
              aria-label={`${label} (${pct}%) — ${image?.mediaId ? st.changeImage : st.chooseImage}${frameEditable ? `. ${st.bannerKeysHint}` : ""}`}
              onClick={() => setEditingPanelSide(side)}
              onKeyDown={handleSlotKeyDown}
              className="relative flex size-full cursor-pointer items-center justify-center overflow-hidden outline-none"
            >
              {content}
            </button>
          ) : (
            content
          )}
          <div
            className={`absolute z-[4] ${fitBadgePos} right-1.5 flex max-w-[calc(100%-0.75rem)] items-center justify-end gap-1 pointer-coarse:inset-x-0 pointer-coarse:right-auto pointer-coarse:max-w-none pointer-coarse:justify-between pointer-coarse:gap-0.5 pointer-coarse:px-1.5`}
          >
            <div className="pointer-coarse:order-2 flex items-center justify-end gap-0.5">{frameControl}</div>
            <div className="pointer-coarse:order-1 shrink-0">{fitControl}</div>
          </div>
        </div>
      )
    }

    const centerFitLabel = fitLabelOf(centerFit)

    return (
      <>
        <div
          ref={containerRef}
          data-testid="workspace-layout-preview"
          data-layout-kind="three_panel"
          className="absolute inset-0 flex flex-col bg-zinc-950 select-none"
        >
          {renderImageSlot("top", topImage, st.topImage, topPct, topFit, frames.top)}
          <div
            style={threeLayered ? { height: `${panelMetrics.middleStylePct}%` } : { height: `${middlePct}%` }}
            className="relative flex w-full shrink-0 flex-col items-center justify-start overflow-hidden bg-[linear-gradient(160deg,#27272a_0%,#141418_100%)] px-3 pt-3.5 text-center"
          >
            {primaryPanel ?? (threeLayered && layeredFreeCrop && sourceVideoUrl ? (
              <WorkspaceLayeredPrimaryVideo
                src={sourceVideoUrl}
                layers={layeredFreeCrop.layers}
                targetWidth={panelMetrics.primaryWidth}
                targetHeight={panelMetrics.primaryHeight}
                sourceWidth={sourceWidth}
                sourceHeight={sourceHeight}
                ariaLabel={st.mainVideo}
              />
            ) : sourceVideoUrl && (
              <video
                key={sourceVideoUrl}
                src={sourceVideoUrl}
                muted
                playsInline
                controls
                preload="metadata"
                aria-label={st.mainVideo}
                className={`absolute inset-0 size-full ${centerFit === "contain_blur" ? "object-contain" : "object-cover"}`}
              />
            ))}
            {!sourceVideoUrl && centerFit === "contain_blur" && (
              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-x-3 top-1/2 h-[54%] -translate-y-1/2 rounded-[4px] border border-white/15 bg-white/[0.06]"
              />
            )}
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-x-0 top-0 h-5 bg-gradient-to-b from-black/60 to-transparent"
            />
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-x-0 bottom-0 h-5 bg-gradient-to-t from-black/60 to-transparent"
            />
            <CornerBrackets className="inset-3 opacity-60" />
            {onFocusSource ? (
              <button
                type="button"
                onClick={onFocusSource}
                className="relative z-[3] rounded px-1.5 py-0.5 text-[11px] font-semibold text-zinc-100 outline-none transition-colors hover:bg-white/10 focus-visible:ring-1 focus-visible:ring-accent"
              >
                {st.mainVideo}
              </button>
            ) : (
              <span className="relative z-[3] text-[11px] font-semibold text-zinc-100">{st.mainVideo}</span>
            )}
            <div className="relative z-[3] mt-1 flex items-center gap-1">
              {onChangeSplitScreen && !threeLayered ? (
                <button
                  type="button"
                  data-testid="three-panel-fit-center"
                  title={st.togglePanelFit}
                  aria-label={`${st.mainVideo}: ${centerFitLabel}. ${st.togglePanelFit}`}
                  onClick={() => toggleThreeFit("primaryFit")}
                  className="rounded-full border border-white/20 bg-black/45 px-2 py-0.5 font-mono text-[9px] text-zinc-200 shadow-xs backdrop-blur-[2px] outline-none transition-colors hover:border-accent/80 hover:bg-black/70 hover:text-white focus-visible:ring-1 focus-visible:ring-accent"
                >
                  {middlePct}% · {centerFitLabel}
                </button>
              ) : (
                <span className="rounded-full border border-white/15 bg-black/55 px-2 py-0.5 font-mono text-[9px] text-zinc-200">
                  {middlePct}% · {threeLayered && layeredFreeCrop ? t.freeCanvasLayersSummary.replace("{count}", String(layeredFreeCrop.layers.length)) : centerFitLabel}
                </span>
              )}
              {onTogglePrimaryFreeCanvas && (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      data-testid="split-primary-free-canvas-toggle"
                      aria-label={threeLayered ? t.freeCanvasDisable : t.freeCanvasEnable}
                      aria-pressed={threeLayered}
                      onClick={onTogglePrimaryFreeCanvas}
                      className={`grid size-6 place-items-center rounded-full border shadow-xs backdrop-blur-[2px] outline-none transition-colors focus-visible:ring-1 focus-visible:ring-accent max-sm:size-11 ${
                        threeLayered
                          ? "border-accent bg-accent text-accent-foreground"
                          : "border-white/20 bg-black/55 text-zinc-200 hover:border-accent/80 hover:text-white"
                      }`}
                    >
                      <Layers aria-hidden="true" className="size-3" />
                    </button>
                  </TooltipTrigger>
                  <TooltipContent side="bottom">
                    {threeLayered ? t.freeCanvasDisable : t.freeCanvasEnable}
                  </TooltipContent>
                </Tooltip>
              )}
            </div>
          </div>
          {renderImageSlot("bottom", bottomImage, st.bottomImage, bottomPct, bottomFit, frames.bottom)}

          {onChangeSplitScreen && (
            <>
              <SplitSeamHandle
                containerRef={containerRef}
                topStylePct={threeLayered ? panelMetrics.topStylePct : topPct}
                valuePct={topPct}
                minPct={SPLIT_THREE_PANEL_MIN_SIDE_PCT}
                maxPct={SPLIT_THREE_PANEL_MAX_SIDE_PCT}
                direction="top"
                readout={readout}
                ariaLabel={st.dragTopSeam}
                testId="three-panel-seam-top"
                onChangePct={(nextTop) =>
                  onChangeSplitScreen(applyThreePanelPcts(splitScreen, nextTop, bottomPct, "top"))
                }
              />
              <SplitSeamHandle
                containerRef={containerRef}
                topStylePct={
                  threeLayered
                    ? panelMetrics.topStylePct + panelMetrics.middleStylePct
                    : topPct + middlePct
                }
                valuePct={bottomPct}
                minPct={SPLIT_THREE_PANEL_MIN_SIDE_PCT}
                maxPct={SPLIT_THREE_PANEL_MAX_SIDE_PCT}
                direction="bottom"
                readout={readout}
                ariaLabel={st.dragBottomSeam}
                testId="three-panel-seam-bottom"
                onChangePct={(nextBottom) =>
                  onChangeSplitScreen(applyThreePanelPcts(splitScreen, topPct, nextBottom, "bottom"))
                }
              />
            </>
          )}
        </div>

        <ResponsiveDialog
          open={editingPanelSide !== null}
          onOpenChange={(open) => {
            if (!open) setEditingPanelSide(null)
          }}
        >
          <ResponsiveDialogContent
            className="flex max-h-[90dvh] w-[calc(100%-2rem)] max-w-md flex-col gap-0 overflow-hidden p-0 sm:p-0"
            mobileClassName="pb-0"
          >
            <div className="flex shrink-0 items-center justify-between gap-3 border-b border-border px-4 py-3 sm:px-5">
              <div className="min-w-0 flex-1">
                <ResponsiveDialogTitle className="truncate text-base font-semibold leading-snug">
                  {editingLabel} · {editingPct}%
                </ResponsiveDialogTitle>
              </div>
              <ResponsiveDialogClose asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className="shrink-0"
                  aria-label={st.close}
                >
                  <X aria-hidden="true" className="size-4" />
                </Button>
              </ResponsiveDialogClose>
            </div>
            <div className="min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto px-4 py-4 sm:px-5">
              {editingPanelSide && onSelectPanelImage && (
                <PanelImageInput
                  key={editingPanelSide}
                  label={editingLabel}
                  pct={editingPct}
                  name={editingImage?.label}
                  mediaId={editingImage?.mediaId}
                  defaultMode="existing"
                  select={(id, name) => {
                    onSelectPanelImage(editingPanelSide, id, name)
                    setEditingPanelSide(null)
                  }}
                />
              )}
            </div>
          </ResponsiveDialogContent>
        </ResponsiveDialog>
      </>
    )
  }

  if (layout.kind === "two_panel") {
    const topPct = layout.topPct ?? Math.round((layout.topFraction ?? 0.5) * 100)
    const bottomPct = layout.bottomPct ?? 100 - topPct
    const firstBrollImage = splitScreen.clips.find(
      (clip) => clip.mediaType === "image" && clip.mediaId,
    )
    const brollMeta = (pct: number) =>
      splitScreen.clips.length > 0 ? `${pct}% · ${splitScreen.clips.length}` : `${pct}%`
    const topIsBroll = Boolean(layout.swap)

    const toggleFit = (which: "primaryFit" | "secondaryFit") => {
      if (!onChangeSplitScreen) return
      const nextFit: SplitPanelFit = splitScreen[which] === "cover" ? "contain_blur" : "cover"
      onChangeSplitScreen({ ...splitScreen, [which]: nextFit })
    }

    const brollAction = onChangeSplitScreen
      ? {
          label: splitScreen.clips.length > 0 ? st.editBroll : st.chooseBroll,
          onClick: () => handleBrollDialogOpenChange(true),
        }
      : undefined

    const panelMetrics = splitScreenPanelMetrics(splitScreen)
    const twoLayered = Boolean(layeredFreeCrop)
    const primaryLayeredInfo =
      twoLayered && layeredFreeCrop
        ? {
            src: sourceVideoUrl,
            crop: layeredFreeCrop,
            width: panelMetrics.primaryWidth,
            height: panelMetrics.primaryHeight,
            sourceWidth,
            sourceHeight,
          }
        : null
    const topStyleHeight = twoLayered ? panelMetrics.topStylePct : topPct
    const bottomStyleHeight = twoLayered ? panelMetrics.bottomStylePct : bottomPct

    return (
      <>
        <div
          ref={containerRef}
          data-testid="workspace-layout-preview"
          data-layout-kind="two_panel"
          className="absolute inset-0 flex flex-col bg-zinc-950 select-none"
        >
          <div className="relative w-full" style={{ height: `${topStyleHeight}%` }}>
            <TwoPanelSlot
              title={topIsBroll ? st.broll : st.mainVideo}
              meta={topIsBroll ? brollMeta(topPct) : twoLayered && layeredFreeCrop ? `${topPct}% · ${t.freeCanvasLayersSummary.replace("{count}", String(layeredFreeCrop.layers.length))}` : `${topPct}%`}
              fit={topIsBroll ? layout.secondaryFit : layout.primaryFit}
              emphasize={!topIsBroll}
              imageMediaId={topIsBroll ? firstBrollImage?.mediaId : undefined}
              imageAlt={topIsBroll ? firstBrollImage?.label : undefined}
              fitTestId={topIsBroll ? "split-fit-secondary" : "split-fit-primary"}
              layeredPrimary={!topIsBroll ? primaryLayeredInfo : null}
              primaryPanel={!topIsBroll ? primaryPanel : undefined}
              onToggleFreeCanvas={!topIsBroll ? onTogglePrimaryFreeCanvas : undefined}
              onToggleFit={
                onChangeSplitScreen && (topIsBroll || !twoLayered)
                  ? () => toggleFit(topIsBroll ? "secondaryFit" : "primaryFit")
                  : undefined
              }
              onTitleClick={!topIsBroll ? onFocusSource : undefined}
              brollAction={topIsBroll ? brollAction : undefined}
            />
          </div>
          <div className="relative w-full flex-1" style={{ height: `${bottomStyleHeight}%` }}>
            <TwoPanelSlot
              title={topIsBroll ? st.mainVideo : st.broll}
              meta={topIsBroll ? (twoLayered && layeredFreeCrop ? `${bottomPct}% · ${t.freeCanvasLayersSummary.replace("{count}", String(layeredFreeCrop.layers.length))}` : `${bottomPct}%`) : brollMeta(bottomPct)}
              fit={topIsBroll ? layout.primaryFit : layout.secondaryFit}
              emphasize={topIsBroll}
              imageMediaId={!topIsBroll ? firstBrollImage?.mediaId : undefined}
              imageAlt={!topIsBroll ? firstBrollImage?.label : undefined}
              fitTestId={topIsBroll ? "split-fit-primary" : "split-fit-secondary"}
              layeredPrimary={topIsBroll ? primaryLayeredInfo : null}
              primaryPanel={topIsBroll ? primaryPanel : undefined}
              onToggleFreeCanvas={topIsBroll ? onTogglePrimaryFreeCanvas : undefined}
              onToggleFit={
                onChangeSplitScreen && (!topIsBroll || !twoLayered)
                  ? () => toggleFit(topIsBroll ? "primaryFit" : "secondaryFit")
                  : undefined
              }
              onTitleClick={topIsBroll ? onFocusSource : undefined}
              brollAction={!topIsBroll ? brollAction : undefined}
            />
          </div>

          {onChangeSplitScreen ? (
            <>
              <SplitSeamHandle
                containerRef={containerRef}
                topStylePct={topStyleHeight}
                valuePct={topPct}
                minPct={SPLIT_TWO_PANEL_MIN_PCT}
                maxPct={SPLIT_TWO_PANEL_MAX_PCT}
                direction="top"
                readout={`${topPct}:${bottomPct}`}
                ariaLabel={st.dragSplitSeam}
                testId="split-seam-handle"
                snapTo={50}
                onChangePct={(nextTop) =>
                  onChangeSplitScreen(applyTwoPanelTopPct(splitScreen, nextTop))
                }
              />
              <button
                type="button"
                data-testid="split-swap-button"
                title={st.swap}
                aria-label={st.swap}
                style={{ top: `${topStyleHeight}%` }}
                onClick={() => onChangeSplitScreen({ ...splitScreen, swap: !splitScreen.swap })}
                className="pointer-events-auto absolute left-1.5 z-[9] grid size-5 -translate-y-1/2 place-items-center rounded-full border border-white/25 bg-zinc-900/90 text-zinc-200 shadow-sm backdrop-blur-[2px] outline-none transition-colors hover:border-accent hover:text-accent focus-visible:ring-1 focus-visible:ring-accent"
              >
                <ArrowUpDown aria-hidden="true" className="size-2.5" />
              </button>
            </>
          ) : (
            <div
              aria-hidden="true"
              style={{ top: `${topPct}%` }}
              className="pointer-events-none absolute inset-x-0 h-px -translate-y-1/2 bg-white/35"
            />
          )}
        </div>

        <ResponsiveDialog open={brollDialogOpen} onOpenChange={handleBrollDialogOpenChange}>
          <ResponsiveDialogContent
            className="flex max-h-[90dvh] w-[calc(100%-2rem)] max-w-lg flex-col gap-0 overflow-hidden p-0 sm:p-0"
            mobileClassName="pb-0"
          >
            <div className="flex shrink-0 items-center justify-between gap-3 border-b border-border px-4 py-3 sm:px-5">
              <div className="min-w-0 flex-1">
                <ResponsiveDialogTitle className="truncate text-base font-semibold leading-snug">
                  {st.broll} · {topIsBroll ? `${topPct}%` : `${bottomPct}%`}
                </ResponsiveDialogTitle>
              </div>
              <ResponsiveDialogClose asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className="shrink-0"
                  aria-label={st.close}
                >
                  <X aria-hidden="true" className="size-4" />
                </Button>
              </ResponsiveDialogClose>
            </div>
            {onChangeSplitScreen && (
              <BrollEditorDialogBody
                key={brollDialogSession}
                splitScreen={splitScreen}
                targetDurationSec={targetDurationSec}
                onChangeSplitScreen={onChangeSplitScreen}
                onClose={() => handleBrollDialogOpenChange(false)}
              />
            )}
          </ResponsiveDialogContent>
        </ResponsiveDialog>
      </>
    )
  }

  if (layout.kind === "two_speakers") {
    return (
      <div
        data-testid="workspace-layout-preview"
        data-layout-kind="two_speakers"
        className="absolute inset-0 flex flex-col bg-zinc-950 select-none"
      >
        {[
          { label: st.speakerTop, tone: "bg-[linear-gradient(160deg,#25252b_0%,#141418_100%)]" },
          { label: st.speakerBottom, tone: "bg-[linear-gradient(160deg,#1e1e24_0%,#111115_100%)]" },
        ].map((panel, index) => (
          <div
            key={panel.label}
            className={`relative flex h-1/2 w-full flex-col items-center justify-center gap-1.5 ${panel.tone} ${
              index === 0 ? "border-b border-white/25" : ""
            }`}
          >
            <CornerBrackets className="inset-3 opacity-55" />
            <span className="grid size-8 place-items-center rounded-full border border-white/15 bg-white/[0.06] text-zinc-300">
              <UserRound aria-hidden="true" className="size-4" />
            </span>
            <span className="text-[11px] font-semibold text-zinc-100">{panel.label}</span>
          </div>
        ))}
        {onSelectLayout && (
          <div className="absolute right-2 top-2 z-[4]">
            <ModeSwitcherChip layout={layout} label={t.twoSpeakers} onSelectLayout={onSelectLayout} />
          </div>
        )}
      </div>
    )
  }

  if (layout.kind === "facecam") {
    const topPct = (layout.topFraction ?? 0.4375) * 100
    return (
      <div
        data-testid="workspace-layout-preview"
        data-layout-kind="facecam"
        className="absolute inset-0 flex flex-col bg-zinc-950 select-none"
      >
        <div
          className="relative flex w-full flex-col items-center justify-center gap-1.5 border-b border-white/25 bg-[linear-gradient(160deg,#26262c_0%,#16161b_100%)]"
          style={{ height: `${topPct}%` }}
        >
          <CornerBrackets className="inset-x-6 inset-y-4 opacity-70" />
          <span className="grid size-8 place-items-center rounded-full border border-white/15 bg-white/[0.06] text-zinc-200">
            <Video aria-hidden="true" className="size-3.5" />
          </span>
          <span className="text-[11px] font-semibold text-zinc-100">{st.facecamPanel}</span>
        </div>
        <div className="relative flex flex-1 flex-col items-center justify-center bg-[linear-gradient(160deg,#1a1a20_0%,#101014_100%)] px-3 text-center">
          <CornerBrackets className="inset-3 opacity-40" />
          <span className="text-xs font-semibold text-zinc-100">{st.gameplayPanel}</span>
          <span className="mt-0.5 font-mono text-[9px] text-zinc-400">1:1</span>
        </div>
        {onSelectLayout && (
          <div className="absolute right-2 top-2 z-[4]">
            <ModeSwitcherChip layout={layout} label={t.facecam} onSelectLayout={onSelectLayout} />
          </div>
        )}
      </div>
    )
  }

  if (layout.kind === "blurred_fill" || layout.kind === "black_bars") {
    const isBlur = layout.kind === "blurred_fill"
    const bandHeight = layout.videoBandHeightPct ?? 31.64
    return (
      <div
        data-testid="workspace-layout-preview"
        data-layout-kind={layout.kind}
        className={`absolute inset-0 flex items-center justify-center overflow-hidden select-none ${
          isBlur
            ? "bg-[radial-gradient(ellipse_at_50%_20%,#3f3f46_0%,#18181b_55%,#09090b_100%)]"
            : "bg-black"
        }`}
      >
        {isBlur && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 bg-[linear-gradient(180deg,rgba(255,255,255,0.08)_0%,rgba(255,255,255,0.02)_26%,rgba(0,0,0,0.18)_50%,rgba(255,255,255,0.02)_74%,rgba(255,255,255,0.07)_100%)] backdrop-blur-xs"
          />
        )}
        <div className="absolute top-[9%] z-[4]">
          <ModeSwitcherChip
            layout={layout}
            label={isBlur ? t.blurredFill : t.blackBars}
            onSelectLayout={onSelectLayout}
          />
        </div>
        <div
          className="relative z-[1] flex w-full flex-col items-center justify-center border-y border-white/25 bg-[linear-gradient(155deg,#27272a_0%,#16161a_100%)] px-2 text-center shadow-md"
          style={{ height: `${bandHeight}%` }}
        >
          {onFocusSource ? (
            <button
              type="button"
              onClick={onFocusSource}
              className="rounded px-1.5 py-0.5 text-[11px] font-semibold text-zinc-100 outline-none transition-colors hover:bg-white/10 focus-visible:ring-1 focus-visible:ring-accent"
            >
              {st.mainVideo}
            </button>
          ) : (
            <span className="text-[11px] font-semibold text-zinc-100">{st.mainVideo}</span>
          )}
          <span className="font-mono text-[9px] text-zinc-400">16:9</span>
        </div>
      </div>
    )
  }

  if (layout.kind === "face_tracking") {
    return (
      <div
        data-testid="workspace-layout-preview"
        data-layout-kind="face_tracking"
        className="absolute inset-0 flex flex-col items-center justify-center bg-[linear-gradient(160deg,#25252b_0%,#121216_100%)] px-3 text-center select-none"
      >
        <div
          aria-hidden="true"
          className="pointer-events-none relative mb-2 grid size-16 place-items-center rounded-lg border border-dashed border-white/35 bg-white/[0.04]"
        >
          <CornerBrackets className="-inset-1" />
          <UserRound className="size-6 text-zinc-300" />
        </div>
        <span className="text-xs font-semibold text-zinc-100">{st.mainVideo}</span>
        <div className="mt-1.5">
          <ModeSwitcherChip layout={layout} label={t.faceTracking} onSelectLayout={onSelectLayout} />
        </div>
      </div>
    )
  }

  if (layout.kind === "landscape") {
    return (
      <div
        data-testid="workspace-layout-preview"
        data-layout-kind="landscape"
        className="absolute inset-0 flex flex-col items-center justify-center bg-[linear-gradient(160deg,#25252b_0%,#121216_100%)] px-4 text-center select-none"
      >
        <CornerBrackets className="inset-3 opacity-60" />
        <span className="text-xs font-semibold text-zinc-100">{st.mainVideo}</span>
        <div className="mt-1.5">
          <ModeSwitcherChip
            layout={layout}
            label={`16:9 · ${st.landscape}`}
            onSelectLayout={onSelectLayout}
          />
        </div>
      </div>
    )
  }

  // center_crop (9:16 or 1:1)
  return (
    <div
      data-testid="workspace-layout-preview"
      data-layout-kind="center_crop"
      className="absolute inset-0 flex flex-col items-center justify-center bg-[linear-gradient(160deg,#26262c_0%,#131317_100%)] px-3 text-center select-none"
    >
      <CornerBrackets className="inset-3 opacity-65" />
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-y-4 left-1.5 border-l border-dashed border-white/20"
      />
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-y-4 right-1.5 border-r border-dashed border-white/20"
      />
      <span className="text-xs font-semibold text-zinc-100">{st.mainVideo}</span>
      <div className="mt-1.5">
        <ModeSwitcherChip layout={layout} label={t.centerCrop} onSelectLayout={onSelectLayout} />
      </div>
    </div>
  )
}
