import { useEffect, useMemo, useRef, useState } from "react"
import { LIVE_HOOK_HEIGHT_FRACTION } from "@clipper/shared"
import type { AspectRatio } from "@/lib/api"
import {
  DEFAULT_HOOK_OVERLAY_DURATION,
  LEGACY_HOOK_DISPLAY_MODE,
  type HookDisplayMode,
  type HookOverlayDuration,
} from "@/lib/engagement"
import { isTactileHookTemplate, type HookTemplate } from "@/lib/hook-template"
import { useT } from "@/lib/i18n"
import type { HookTextMotion } from "@/lib/hook-motion"
import { HookTactileTemplate, type TactileHookTemplate } from "@/components/hook-tactile-templates"

type Props = {
  template?: HookTemplate
  aspectRatio: AspectRatio
  text: string
  frameWidthPx: number
  frameHeightPx: number
  /** When false (e.g. over empty monitor or video embed without a rendered frame), adds a sleek dark backdrop for crisp readability. */
  hasFrame?: boolean
  /** Entrance/exit motion for the headline block only; the frame and scrim stay still. */
  motion?: HookTextMotion
  /** Intro card occupies the full frame. Live overlay sits over the clip. */
  displayMode?: HookDisplayMode
  /** Duration for live_overlay badge label (seconds or "full_clip"). */
  overlayDuration?: HookOverlayDuration
  positionCenter?: number
  /** False once live_overlay passes its fade-out window during preview playback. */
  visible?: boolean
  /** Optional resolved micro-prompt badge text previewed above the collapsed 14% bottom safe zone. */
  microPromptText?: string | null
  /** Compact inline preview mode for Tools & Settings cards: omits monitor badge and optimizes framing for wide compact stages. */
  compact?: boolean
}

type AspectSpec = {
  refW: number
  refH: number
  maxTextWidthPct: number
  startFontRef: number
  minFontRef: number
}

const ASPECT_SPECS: Record<AspectRatio, AspectSpec> = {
  "9:16": {
    refW: 1080,
    refH: 1920,
    maxTextWidthPct: 74,
    startFontRef: Math.round(1080 * 0.078),
    minFontRef: Math.round(1080 * 0.048),
  },
  "1:1": {
    refW: 1080,
    refH: 1080,
    maxTextWidthPct: 80,
    startFontRef: Math.round(1080 * 0.068),
    minFontRef: Math.round(1080 * 0.048),
  },
  "16:9": {
    refW: 1920,
    refH: 1080,
    maxTextWidthPct: 76,
    startFontRef: Math.round(1080 * 0.08),
    minFontRef: Math.round(1080 * 0.048),
  },
}

const SCRIM_BACKGROUNDS = [
  "linear-gradient(to bottom, rgba(5, 8, 17, 0.24) 0%, rgba(5, 8, 17, 0) 18%)",
  "linear-gradient(to bottom, rgba(5, 8, 17, 0) 26%, rgba(5, 8, 17, 0.36) 38%, rgba(5, 8, 17, 0.56) 50%, rgba(5, 8, 17, 0.36) 62%, rgba(5, 8, 17, 0) 74%)",
  "linear-gradient(to bottom, rgba(5, 8, 17, 0) 72%, rgba(5, 8, 17, 0.28) 100%)",
  "radial-gradient(ellipse at center, transparent 58%, rgba(5, 8, 17, 0.22) 100%)",
].join(", ")

const LIVE_OVERLAY_SCRIM =
  "linear-gradient(to bottom, rgba(5, 8, 17, 0.44) 0%, rgba(5, 8, 17, 0.24) 24%, rgba(5, 8, 17, 0) 40%)"

const HEADLINE_FONT_FAMILY = '"Montserrat", "Plus Jakarta Sans", ui-sans-serif, system-ui, sans-serif'

function charWidthRatio(ch: string): number {
  if (ch === " ") return 0.3
  if ("I|!1.,;:'\"’‘·".includes(ch)) return 0.36
  if ("JLT()[]{}/\\-".includes(ch)) return 0.58
  if ("MW@".includes(ch)) return 0.96
  if (ch === "…") return 0.84
  if ("OQGDHNU".includes(ch)) return 0.78
  return 0.69
}

function estimateLineWidth(line: string, fontSizeRef: number, strokeRef: number): number {
  let units = 0
  for (let i = 0; i < line.length; i++) {
    units += charWidthRatio(line[i])
  }
  return units * fontSizeRef + strokeRef * 2
}

function normalizeHookText(raw: string): string {
  return raw
    .trim()
    .replace(/\s+/g, " ")
    .replace(/^["'“”‘’«»]+|["'“”‘’«»]+$/g, "")
    .trim()
    .toUpperCase()
    .slice(0, 80)
    .trimEnd()
}

/**
 * Mirrors rust/crates/dartclip-core/src/hook_thumbnail.rs `balanced_lines`:
 * finds the fewest fitting lines (1–3), then minimizes line-width variance and orphan last words.
 */
function findBalancedLines(words: string[], measure: (line: string) => number, maxWidth: number): string[] {
  const n = words.length
  if (n === 0) return []
  const cache = new Map<string, number>()
  const spanWidth = (start: number, end: number) => {
    const key = `${start}:${end}`
    const cached = cache.get(key)
    if (cached !== undefined) return cached
    const measured = measure(words.slice(start, end).join(" "))
    cache.set(key, measured)
    return measured
  }

  const maxLines = Math.min(3, n)
  for (let count = 1; count <= maxLines; count++) {
    let best: string[] = []
    let bestScore = Number.POSITIVE_INFINITY

    const evaluate = (bounds: number[]) => {
      const sizes: number[] = []
      for (let i = 0; i < count; i++) {
        const size = spanWidth(bounds[i], bounds[i + 1])
        if (size > maxWidth) return
        sizes.push(size)
      }
      const mean = sizes.reduce((sum, val) => sum + val, 0) / count
      let score = sizes.reduce((sum, val) => sum + (val - mean) ** 2, 0)
      const lastWordCount = bounds[count] - bounds[count - 1]
      if (count > 1 && lastWordCount === 1 && sizes[count - 1] < mean * 0.65) {
        score += maxWidth * maxWidth
      }
      if (score < bestScore) {
        bestScore = score
        best = Array.from({ length: count }, (_, i) => words.slice(bounds[i], bounds[i + 1]).join(" "))
      }
    }

    if (count === 1) {
      evaluate([0, n])
    } else if (count === 2) {
      for (let c1 = 1; c1 < n; c1++) {
        evaluate([0, c1, n])
      }
    } else {
      for (let c1 = 1; c1 < n - 1; c1++) {
        if (spanWidth(0, c1) > maxWidth) break
        for (let c2 = c1 + 1; c2 < n; c2++) {
          if (spanWidth(c1, c2) > maxWidth) break
          evaluate([0, c1, c2, n])
        }
      }
    }

    if (best.length > 0) return best
  }

  return []
}

function layoutHookHeadline(rawText: string, spec: AspectSpec): { lines: string[]; fontSizeRef: number } {
  const text = normalizeHookText(rawText)
  if (!text) return { lines: [], fontSizeRef: spec.startFontRef }

  // Slight 6% safety margin so real browser Montserrat kerning never unexpectedly wraps a pre-balanced line.
  const maxTextW = spec.refW * (spec.maxTextWidthPct / 100) * 0.94
  const words = text.split(" ")
  let size = Math.max(spec.minFontRef, spec.startFontRef)
  let lines: string[] = []
  let measure = (line: string) => estimateLineWidth(line, size, Math.max(2, Math.round(size * 0.05)))

  while (true) {
    const stroke = Math.max(2, Math.round(size * 0.05))
    measure = (line: string) => estimateLineWidth(line, size, stroke)
    lines = findBalancedLines(words, measure, maxTextW)
    if (lines.length > 0 || size === spec.minFontRef) break
    size = Math.max(spec.minFontRef, size - 4)
  }

  if (lines.length === 0) {
    const tokens = [...words]
    while (tokens.length > 0) {
      const candidate = [...tokens.slice(0, -1), `${tokens[tokens.length - 1]}…`]
      lines = findBalancedLines(candidate, measure, maxTextW)
      if (lines.length > 0) break
      tokens.pop()
    }
    if (lines.length === 0) {
      let prefix = words[0] ?? ""
      while (prefix.length > 0 && measure(`${prefix}…`) > maxTextW) {
        prefix = prefix.slice(0, -1)
      }
      lines = [`${prefix}…`]
    }
  }

  return { lines, fontSizeRef: size }
}

const CLASSIC_SCALE_MAP: Record<string, readonly [number, number]> = {
  editorial: [1, 1],
  bold_box: [0.9, 1.12],
  paper_cut: [0.84, 0.88],
  neon_pulse: [0.88, 1.22],
  breaking: [0.86, 1.02],
  comic_pop: [0.94, 1.18],
  gold_luxe: [0.86, 0.92],
  tape_slam: [0.9, 1.04],
  signal_glitch: [0.88, 1.14],
}

const CLASSIC_FONT_MAP: Record<string, string> = {
  editorial: HEADLINE_FONT_FAMILY,
  bold_box: "Anton",
  paper_cut: "Plus Jakarta Sans",
  neon_pulse: "Bebas Neue",
  breaking: "Oswald",
  comic_pop: "Bangers",
  gold_luxe: "Montserrat",
  tape_slam: "Anton",
  signal_glitch: "Bebas Neue",
}

const TACTILE_ASPECT_METRICS: Record<AspectRatio, { baseRatio: number; maxWidthPct: number }> = {
  "9:16": { baseRatio: 0.068, maxWidthPct: 86 },
  "1:1": { baseRatio: 0.06, maxWidthPct: 76 },
  "16:9": { baseRatio: 0.068, maxWidthPct: 56 },
}

export function HookThumbnailOverlay({
  template = "editorial",
  aspectRatio,
  text,
  frameWidthPx,
  frameHeightPx,
  hasFrame = true,
  motion,
  displayMode = LEGACY_HOOK_DISPLAY_MODE,
  overlayDuration = DEFAULT_HOOK_OVERLAY_DURATION,
  positionCenter,
  visible = true,
  microPromptText,
  compact = false,
}: Props) {
  const t = useT()
  const isLiveOverlay = displayMode === "live_overlay"
  const center = isLiveOverlay ? positionCenter : undefined
  const headlineRef = useRef<HTMLDivElement>(null)
  const [headlineHeight, setHeadlineHeight] = useState(0)
  useEffect(() => {
    const headline = headlineRef.current
    if (!headline || center === undefined) return
    const measure = () => setHeadlineHeight(headline.offsetHeight)
    measure()
    if (typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(measure)
    observer.observe(headline)
    return () => observer.disconnect()
  }, [center, visible, text])
  const isTactile = isTactileHookTemplate(template)
  const normalizedText = useMemo(() => normalizeHookText(text), [text])
  const spec = useMemo(() => {
    const base = ASPECT_SPECS[aspectRatio]
    const [width, size] = CLASSIC_SCALE_MAP[template] ?? [1, 1]
    const modeScale = isLiveOverlay ? 0.78 : 1
    return {
      ...base,
      maxTextWidthPct: (compact ? 86 : base.maxTextWidthPct) * width,
      startFontRef: Math.round(base.startFontRef * size * modeScale),
      minFontRef: Math.round(48 * modeScale),
    }
  }, [aspectRatio, template, isLiveOverlay, compact])

  const { lines, fontSizeRef } = useMemo(
    () => (isTactile ? { lines: [], fontSizeRef: spec.startFontRef } : layoutHookHeadline(text, spec)),
    [isTactile, text, spec],
  )

  const effectiveWidth = frameWidthPx > 0 ? frameWidthPx : spec.refW * 0.25
  const effectiveHeight = frameHeightPx > 0 ? frameHeightPx : spec.refH * 0.25
  const fitScale = center !== undefined && headlineHeight > 0
    ? Math.min(1, effectiveHeight * LIVE_HOOK_HEIGHT_FRACTION / headlineHeight)
    : 1
  const scale = compact ? effectiveWidth / 1500 : effectiveWidth / spec.refW
  const shortSide = Math.min(effectiveWidth, effectiveHeight)
  const tactileMetrics = compact
    ? { baseRatio: 0.072, maxWidthPct: 84 }
    : TACTILE_ASPECT_METRICS[aspectRatio]
  const tactileLengthScale =
    normalizedText.length > 58 ? 0.82 : normalizedText.length > 42 ? 0.9 : 1
  const tactileFontSizePx = Math.max(
    compact ? 8.5 : 7.5,
    Math.min(
      compact ? 13 : Number.POSITIVE_INFINITY,
      Math.round(
        shortSide *
          tactileMetrics.baseRatio *
          (isLiveOverlay ? (compact ? 0.84 : 0.78) : 1) *
          tactileLengthScale *
          10,
      ) / 10,
    ),
  )

  const fontSizePx = Math.max(9, Math.round(fontSizeRef * scale * 10) / 10)
  const strokeRef = Math.max(2, Math.round(fontSizeRef * 0.05))
  // With `paintOrder: "stroke fill"`, CSS centers the stroke on the glyph edge (half outside), so 2× matches Pillow's outer stroke width.
  const strokePx = Math.max(1, Math.round(strokeRef * 2 * scale * 10) / 10)
  const shadowOffY = Math.max(2, Math.round(Math.max(6, fontSizeRef * 0.1) * scale * 10) / 10)
  const shadowBlur = Math.max(3, Math.round(Math.max(8, fontSizeRef * 0.18) * scale * 10) / 10)

  const pillHeightPx = Math.max(3, Math.round(effectiveHeight * 0.005))
  const pillGapPx = Math.max(4, Math.round(fontSizePx * 0.38))

  const textStyle = {
    WebkitTextStroke: `${strokePx}px #080C16`,
    paintOrder: "stroke fill" as const,
    textShadow: `0 ${shadowOffY}px ${shadowBlur}px rgba(0, 0, 0, 0.88)`,
  }

  const singleLineSplit = useMemo(() => {
    if (lines.length !== 1) return null
    const tokens = lines[0].split(" ")
    if (tokens.length <= 1) return null
    const split = Math.floor(tokens.length / 2)
    return {
      first: tokens.slice(0, split).join(" "),
      second: tokens.slice(split).join(" "),
    }
  }, [lines])

  const badgeLabel = isLiveOverlay
    ? overlayDuration === "full_clip"
      ? t.hookOverlayPreviewBadgeFull
      : t.hookOverlayPreviewBadge.replace("{duration}", `${overlayDuration}s`)
    : t.hookPreviewBadge
  const effectiveOpacity = !visible ? 0 : (motion?.opacity ?? 1)
  const trimmedMicroPrompt = microPromptText?.trim() || ""
  const scrim = center === undefined ? LIVE_OVERLAY_SCRIM
    : `linear-gradient(to bottom, transparent ${(center - 0.18) * 100}%, rgba(5, 8, 17, 0.44) ${center * 100}%, transparent ${(center + 0.18) * 100}%)`
  const headlineTop = center !== undefined ? `${center * 100}%` : !isLiveOverlay ? "50%"
    : compact ? "44%" : isTactile ? "15.5%" : "21.5%"
  const motionX = Math.round((motion?.offsetX ?? 0) * effectiveWidth * 10) / 10

  return (
    <div
      data-hook-style={template}
      data-hook-display-mode={displayMode}
      data-testid={compact ? "hook-template-inline-overlay" : "hook-thumbnail-overlay"}
      aria-hidden="true"
      className={`pointer-events-none absolute inset-0 select-none overflow-hidden ${isLiveOverlay ? "z-[21]" : "z-[12]"} ${!isLiveOverlay && !hasFrame ? "bg-zinc-950/60" : ""}`}
    >
      <div
        className="absolute inset-0"
        style={{
          backgroundImage: isLiveOverlay ? scrim : SCRIM_BACKGROUNDS,
          ...(isLiveOverlay ? { opacity: effectiveOpacity } : {}),
        }}
      />

      {!compact && (
        <span className="absolute right-1.5 top-1.5 rounded-sm border border-amber-400/40 bg-black/65 px-1.5 py-0.5 font-mono text-[9px] font-semibold tracking-wider text-amber-200 backdrop-blur-[2px]">
          {badgeLabel}
        </span>
      )}

      {visible && (isTactile ? normalizedText.length > 0 : lines.length > 0) && (
        <div
          ref={headlineRef}
          data-testid="hook-headline-block"
          className="absolute inset-x-0 flex flex-col items-center text-center"
          style={{
            top: headlineTop,
            ...(center !== undefined ? { translate: `${motionX}px -50%` } : {
              transform: !compact && isLiveOverlay && isTactile ? "translateY(0)" : "translateY(-50%)",
              ...(motion ? { translate: `${motionX}px 0` } : {}),
            }),
            ...(motion || fitScale !== 1 ? { scale: String((motion?.scale ?? 1) * fitScale) } : {}),
            // Rule and headline move together; individual properties stack on the vertical anchor transform.
            ...(motion && {
              opacity: motion.opacity,
              willChange: "opacity, scale, translate",
            }),
          }}
        >
          {isTactile ? (
            <div
              className="hook-tactile-slot"
              style={{
                width: `${tactileMetrics.maxWidthPct}%`,
                fontSize: tactileFontSizePx,
              }}
            >
              <HookTactileTemplate
                template={template as TactileHookTemplate}
                text={normalizedText}
              />
            </div>
          ) : (
            <>
              <div
                className="hook-rule rounded-full bg-[#FACC15]"
                style={{
                  width: "10.5%",
                  height: pillHeightPx,
                  marginBottom: pillGapPx,
                  boxShadow: "0 0 12px rgba(250, 204, 21, 0.55)",
                }}
              />
              <div
                className="hook-headline flex flex-col items-center"
                style={{
                  maxWidth: `${spec.maxTextWidthPct}%`,
                  fontFamily: CLASSIC_FONT_MAP[template] ?? HEADLINE_FONT_FAMILY,
                  fontWeight: 800,
                  fontSize: fontSizePx,
                  lineHeight: 1.13,
                  textTransform: "uppercase",
                  letterSpacing: "-0.01em",
                }}
              >
                {singleLineSplit && template === "editorial" ? (
                  <span className="block whitespace-nowrap">
                    <span style={{ color: "#FFFFFF", ...textStyle }}>{singleLineSplit.first}</span>
                    <span> </span>
                    <span style={{ color: "#FACC15", ...textStyle }}>{singleLineSplit.second}</span>
                  </span>
                ) : (
                  lines.map((line, index) => {
                    const isHighlight = index === lines.length - 1
                    return (
                      <span
                        key={`${index}-${line}`}
                        className="block whitespace-nowrap"
                        style={{
                          color: isHighlight ? "#FACC15" : "#FFFFFF",
                          ...textStyle,
                        }}
                      >
                        {line}
                      </span>
                    )
                  })
                )}
              </div>
            </>
          )}
        </div>
      )}

      {/* Optional micro-prompt pill kept cleanly above the collapsed 14% bottom TikTok safe zone */}
      {trimmedMicroPrompt && (
        <div
          data-testid="micro-prompt-preview"
          className="absolute inset-x-0 flex justify-center px-3"
          style={{ bottom: "15.5%" }}
        >
          <span
            className="max-w-[84%] truncate rounded-full border border-white/20 bg-black/75 px-2.5 py-1 text-center font-medium text-white shadow-sm"
            style={{ fontSize: Math.max(9, Math.round(effectiveWidth * 0.036)) }}
          >
            {trimmedMicroPrompt}
          </span>
        </div>
      )}
    </div>
  )
}
