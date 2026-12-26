import { useEffect, useRef, useState } from "react"
import { RotateCcw } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { HookThumbnailOverlay } from "@/components/hook-thumbnail-overlay"
import {
  DEFAULT_HOOK_DISPLAY_MODE,
  DEFAULT_HOOK_OVERLAY_DURATION,
  type HookDisplayMode,
  type HookOverlayDuration,
} from "@/lib/engagement"
import type { HookTextMotion } from "@/lib/hook-motion"
import type { HookTemplate } from "@/lib/hook-template"
import { useT } from "@/lib/i18n"
import { cn } from "@/lib/utils"

type Props = {
  template: HookTemplate
  text: string
  displayMode?: HookDisplayMode
  overlayDuration?: HookOverlayDuration
  positionCenter?: number
  motion?: HookTextMotion
  visible?: boolean
  hasMotion?: boolean
  onReplay?: () => void
  className?: string
}

export function HookTemplatePreview({
  template,
  text,
  displayMode = DEFAULT_HOOK_DISPLAY_MODE,
  overlayDuration = DEFAULT_HOOK_OVERLAY_DURATION,
  positionCenter,
  motion,
  visible = true,
  hasMotion = false,
  onReplay,
  className,
}: Props) {
  const t = useT()
  const stageRef = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState({ width: 260, height: 162 })

  useEffect(() => {
    const el = stageRef.current
    if (!el || typeof ResizeObserver === "undefined") return
    const sync = () => {
      const rect = el.getBoundingClientRect()
      if (rect.width > 0 && rect.height > 0) {
        setSize({ width: rect.width, height: rect.height })
      }
    }
    sync()
    const observer = new ResizeObserver(sync)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  const resolvedText = text.trim() || t.hookPreviewSample

  return (
    <div
      ref={stageRef}
      data-testid="hook-template-preview"
      className={cn(
        "relative aspect-[16/10] min-h-[132px] w-full overflow-hidden rounded-md border border-white/10 bg-[radial-gradient(ellipse_at_50%_100%,#334155_0%,#171d27_48%,#0b0f16_100%)] shadow-inner",
        className,
      )}
    >
      {hasMotion && onReplay && (
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              aria-label={t.hookReplay}
              onClick={onReplay}
              className="group absolute left-0 top-0 z-20 flex size-11 items-center justify-center focus-visible:outline-none sm:left-1.5 sm:top-1.5 sm:size-6"
            >
              <span className="flex size-6 items-center justify-center rounded-md border border-white/15 bg-black/45 text-white/90 backdrop-blur transition-colors group-hover:bg-black/70 group-focus-visible:ring-2 group-focus-visible:ring-white/80">
                <RotateCcw aria-hidden="true" className="size-3" />
              </span>
            </button>
          </TooltipTrigger>
          <TooltipContent side="right">{t.hookReplay}</TooltipContent>
        </Tooltip>
      )}

      <Badge
        variant="secondary"
        className="pointer-events-none absolute right-2 top-2 z-20 h-5 bg-black/45 font-mono text-[9px] tabular-nums text-white/90 backdrop-blur"
      >
        {t.hookDisplayModes[displayMode]}
      </Badge>

      <HookThumbnailOverlay
        compact
        template={template}
        aspectRatio="16:9"
        text={resolvedText}
        frameWidthPx={size.width}
        frameHeightPx={size.height}
        hasFrame
        displayMode={displayMode}
        overlayDuration={overlayDuration}
        positionCenter={positionCenter}
        motion={motion}
        visible={visible}
      />
    </div>
  )
}
