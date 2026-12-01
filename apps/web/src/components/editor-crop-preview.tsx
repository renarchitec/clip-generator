import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type RefObject,
} from "react"
import {
  moveCrop,
  resizeCrop,
  type Crop,
  type CropCorner,
  type Layout,
} from "@/lib/clip-editor"
import { cn } from "@/lib/utils"

type PanelKey = "facecam" | "content"

/** Live 9:16 stacked output canvas rendered directly from the source video element. */
export function EditorCropPreview({
  video,
  layout,
  mediaSrc,
  className,
  onClick,
}: {
  video: RefObject<HTMLVideoElement | null>
  layout: Layout
  /** Rebinds the draw loop when the <video> mounts or its src becomes available. */
  mediaSrc?: string
  className?: string
  onClick?: () => void
}) {
  const canvas = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    const media = video.current
    const ctx = canvas.current?.getContext("2d")
    if (!media || !ctx) return

    let rafId = 0

    const draw = () => {
      if (!media || !ctx || media.readyState < 2 || !media.videoWidth || !media.videoHeight) {
        return
      }
      ctx.fillStyle = "#000"
      ctx.fillRect(0, 0, 270, 480)
      let y = 0
      const order: PanelKey[] = layout.swap
        ? ["content", "facecam"]
        : ["facecam", "content"]

      for (const key of order) {
        const h = 480 * (key === "facecam" ? layout.ratio : 1 - layout.ratio)
        const r = layout[key]
        const w = Math.max(1, r.w * media.videoWidth)
        const sh = Math.max(1, r.h * media.videoHeight)
        const scale = Math.max(270 / w, h / sh)
        ctx.drawImage(
          media,
          r.x * media.videoWidth + (w - 270 / scale) / 2,
          r.y * media.videoHeight + (sh - h / scale) / 2,
          270 / scale,
          h / scale,
          0,
          y,
          270,
          h,
        )
        y += h
      }
    }

    const tick = () => {
      draw()
      if (!media.paused && !media.ended) {
        rafId = window.requestAnimationFrame(tick)
      }
    }

    const onPlay = () => {
      window.cancelAnimationFrame(rafId)
      rafId = window.requestAnimationFrame(tick)
    }

    draw()
    const events = ["loadeddata", "seeked", "timeupdate"] as const
    for (const name of events) media.addEventListener(name, draw)
    media.addEventListener("play", onPlay)
    if (!media.paused && !media.ended) onPlay()

    return () => {
      window.cancelAnimationFrame(rafId)
      for (const name of events) media.removeEventListener(name, draw)
      media.removeEventListener("play", onPlay)
    }
  }, [video, layout, mediaSrc])

  const topPanel: PanelKey = layout.swap ? "content" : "facecam"
  const bottomPanel: PanelKey = layout.swap ? "facecam" : "content"
  const topPct = Math.round((topPanel === "facecam" ? layout.ratio : 1 - layout.ratio) * 100)

  return (
    <div
      className={cn(
        "relative aspect-[9/16] overflow-hidden rounded-lg border border-white/15 bg-black select-none",
        className,
      )}
    >
      <canvas
        ref={canvas}
        width={270}
        height={480}
        onClick={onClick}
        aria-label="9:16 stacked output preview"
        className={cn("h-full w-full object-contain", onClick && "cursor-pointer")}
      />
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 border-t border-white/40"
        style={{ top: `${topPct}%` }}
      />
      <span
        aria-hidden="true"
        className="pointer-events-none absolute left-1.5 top-1.5 rounded bg-black/75 px-1.5 py-0.5 font-mono text-[10px] font-medium text-white"
      >
        {topPanel === "facecam" ? "CAM" : "CONTENT"} · {topPct}%
      </span>
      <span
        aria-hidden="true"
        className="pointer-events-none absolute bottom-1.5 left-1.5 rounded bg-black/75 px-1.5 py-0.5 font-mono text-[10px] font-medium text-white"
      >
        {bottomPanel === "facecam" ? "CAM" : "CONTENT"} · {100 - topPct}%
      </span>
    </div>
  )
}

type VideoBox = { left: number; top: number; width: number; height: number }

function computeContainedBox(
  containerW: number,
  containerH: number,
  videoW: number,
  videoH: number,
): VideoBox | null {
  if (!containerW || !containerH || !videoW || !videoH) return null
  const containerRatio = containerW / containerH
  const videoRatio = videoW / videoH
  if (videoRatio > containerRatio) {
    const width = containerW
    const height = containerW / videoRatio
    return { left: 0, top: (containerH - height) / 2, width, height }
  }
  const height = containerH
  const width = containerH * videoRatio
  return { left: (containerW - width) / 2, top: 0, width, height }
}

const CORNERS: { id: CropCorner; pos: string; cursor: string }[] = [
  { id: "nw", pos: "-left-1.5 -top-1.5", cursor: "cursor-nwse-resize" },
  { id: "ne", pos: "-right-1.5 -top-1.5", cursor: "cursor-nesw-resize" },
  { id: "sw", pos: "-left-1.5 -bottom-1.5", cursor: "cursor-nesw-resize" },
  { id: "se", pos: "-right-1.5 -bottom-1.5", cursor: "cursor-nwse-resize" },
]

/** Interactive normalized Facecam & Content crop boxes aligned directly over the source <video>. */
export function EditorSourceCropOverlay({
  video,
  layout,
  mediaSrc,
  onChange,
  disabled,
  activePanel,
  onSelectPanel,
}: {
  video: RefObject<HTMLVideoElement | null>
  layout: Layout
  mediaSrc?: string
  onChange: (next: Layout) => void
  disabled?: boolean
  activePanel: PanelKey
  onSelectPanel: (panel: PanelKey) => void
}) {
  const containerRef = useRef<HTMLDivElement>(null)
  const [box, setBox] = useState<VideoBox | null>(null)
  const dragRef = useRef<{
    panel: PanelKey
    mode: "move" | CropCorner
    startX: number
    startY: number
    origin: Crop
    boxW: number
    boxH: number
  } | null>(null)

  useEffect(() => {
    const media = video.current
    const container = containerRef.current
    if (!media || !container) return

    const sync = () => {
      const rect = container.getBoundingClientRect()
      setBox(
        computeContainedBox(
          rect.width,
          rect.height,
          media.videoWidth,
          media.videoHeight,
        ),
      )
    }

    sync()
    const observer = new ResizeObserver(sync)
    observer.observe(container)
    media.addEventListener("loadedmetadata", sync)
    media.addEventListener("resize", sync)
    return () => {
      observer.disconnect()
      media.removeEventListener("loadedmetadata", sync)
      media.removeEventListener("resize", sync)
    }
  }, [video, mediaSrc])

  const startDrag = (
    event: PointerEvent<HTMLElement>,
    panel: PanelKey,
    mode: "move" | CropCorner,
  ) => {
    if (disabled || !box) return
    event.preventDefault()
    event.stopPropagation()
    onSelectPanel(panel)
    event.currentTarget.setPointerCapture(event.pointerId)
    dragRef.current = {
      panel,
      mode,
      startX: event.clientX,
      startY: event.clientY,
      origin: layout[panel],
      boxW: box.width,
      boxH: box.height,
    }
  }

  const onPointerMove = (event: PointerEvent<HTMLElement>) => {
    const drag = dragRef.current
    if (!drag) return
    const dx = (event.clientX - drag.startX) / drag.boxW
    const dy = (event.clientY - drag.startY) / drag.boxH
    const nextCrop =
      drag.mode === "move"
        ? moveCrop(drag.origin, dx, dy)
        : resizeCrop(drag.origin, drag.mode, dx, dy)
    onChange({ ...layout, [drag.panel]: nextCrop })
  }

  const onPointerUp = (event: PointerEvent<HTMLElement>) => {
    if (dragRef.current) {
      dragRef.current = null
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId)
      }
    }
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>, panel: PanelKey) => {
    if (disabled) return
    const step = event.shiftKey ? 0.05 : 0.02
    let dx = 0
    let dy = 0
    if (event.key === "ArrowLeft") dx = -step
    else if (event.key === "ArrowRight") dx = step
    else if (event.key === "ArrowUp") dy = -step
    else if (event.key === "ArrowDown") dy = step
    else return
    event.preventDefault()
    onSelectPanel(panel)
    onChange({ ...layout, [panel]: moveCrop(layout[panel], dx, dy) })
  }

  const panels: PanelKey[] = activePanel === "facecam"
    ? ["content", "facecam"]
    : ["facecam", "content"]

  return (
    <div
      ref={containerRef}
      className="pointer-events-none absolute inset-0 overflow-hidden"
    >
      {box && (
        <div
          className="absolute"
          style={{
            left: box.left,
            top: box.top,
            width: box.width,
            height: box.height,
          }}
        >
          {panels.map((panel) => {
            const crop = layout[panel]
            const isCam = panel === "facecam"
            const isSelected = activePanel === panel
            return (
              <div
                key={panel}
                role="region"
                tabIndex={disabled ? -1 : 0}
                aria-label={
                  isCam
                    ? "Facecam crop region. Drag or use arrow keys to move."
                    : "Content crop region. Drag or use arrow keys to move."
                }
                onPointerDown={(e) => startDrag(e, panel, "move")}
                onPointerMove={onPointerMove}
                onPointerUp={onPointerUp}
                onPointerCancel={onPointerUp}
                onKeyDown={(e) => onKeyDown(e, panel)}
                onFocus={() => onSelectPanel(panel)}
                className={cn(
                  "pointer-events-auto absolute touch-none rounded-[2px] border-2 transition-shadow focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white",
                  disabled ? "cursor-not-allowed opacity-60" : "cursor-move",
                  isCam
                    ? "border-[#5CE1C4] bg-[#5CE1C4]/10"
                    : "border-white/90 bg-white/[0.04]",
                  isSelected
                    ? isCam
                      ? "z-20 shadow-[0_0_0_1px_rgba(0,0,0,0.85)]"
                      : "z-20 shadow-[0_0_0_1px_rgba(0,0,0,0.85)]"
                    : "z-10 opacity-80",
                )}
                style={{
                  left: `${crop.x * 100}%`,
                  top: `${crop.y * 100}%`,
                  width: `${crop.w * 100}%`,
                  height: `${crop.h * 100}%`,
                }}
              >
                <span
                  className={cn(
                    "pointer-events-none absolute left-1 top-1 inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase tracking-wide shadow-xs",
                    isCam
                      ? "bg-[#5CE1C4] text-[#09090b]"
                      : "bg-zinc-950/90 text-white ring-1 ring-white/25",
                  )}
                >
                  {isCam ? "Facecam" : "Content"}
                </span>
                {!disabled &&
                  CORNERS.map((corner) => (
                    <span
                      key={corner.id}
                      aria-hidden="true"
                      onPointerDown={(e) => startDrag(e, panel, corner.id)}
                      onPointerMove={onPointerMove}
                      onPointerUp={onPointerUp}
                      onPointerCancel={onPointerUp}
                      className={cn(
                        "absolute size-3.5 rounded-[2px] border border-zinc-950 shadow-xs",
                        corner.pos,
                        corner.cursor,
                        isCam ? "bg-[#5CE1C4]" : "bg-white",
                      )}
                    />
                  ))}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
