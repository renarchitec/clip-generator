import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react"
import { RotateCcw } from "lucide-react"
import { Button } from "@/components/ui/button"
import { useT } from "@/lib/i18n"

export const HOOK_PREVIEW_MS = 900
const ENTRANCE_MS = 260
const EXIT_MS = 260

export const hookMotionPresets = ["none", "fade", "zoom", "slide"] as const
export type HookMotionPreset = (typeof hookMotionPresets)[number]
export type HookMotionPair = { entrance: HookMotionPreset; exit: HookMotionPreset }

const DEFAULT_PAIR: HookMotionPair = { entrance: "none", exit: "none" }

function parsePreset(value: unknown): HookMotionPreset {
  return hookMotionPresets.find((preset) => preset === value) ?? "none"
}

function readPair(key: string): HookMotionPair {
  try {
    const saved = JSON.parse(localStorage.getItem(key) || "null") as Partial<HookMotionPair> | null
    return { entrance: parsePreset(saved?.entrance), exit: parsePreset(saved?.exit) }
  } catch {
    return DEFAULT_PAIR
  }
}

function writePair(key: string, pair: HookMotionPair) {
  try {
    if (pair.entrance === "none" && pair.exit === "none") localStorage.removeItem(key)
    else localStorage.setItem(key, JSON.stringify(pair))
  } catch {
    /* Storage is optional; preview still works in-memory. */
  }
}

function clampMs(ms: number): number {
  return Math.max(0, Math.min(HOOK_PREVIEW_MS, ms))
}

function reducedMotion(): boolean {
  return typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches
}

export function resolveHookMotionStyle(pair: HookMotionPair, ms: number): CSSProperties | undefined {
  const time = clampMs(ms)
  const entering = time <= HOOK_PREVIEW_MS / 2
  const preset = entering ? pair.entrance : pair.exit
  if (preset === "none") return undefined

  const progress = entering
    ? Math.min(1, time / ENTRANCE_MS)
    : Math.min(1, (HOOK_PREVIEW_MS - time) / EXIT_MS)
  const amount = 1 - progress

  if (preset === "fade") return { opacity: 1 - amount }
  if (preset === "zoom") return { opacity: 1 - amount * 0.18, transform: `scale(${1 + amount * 0.08})` }
  return {
    opacity: 1 - amount * 0.12,
    transform: `translate3d(0, ${amount * (entering ? 14 : -14)}%, 0)`,
  }
}

export function useHookMotion(scope: string, visible: boolean, mediaMs?: number) {
  const key = `hook-preview-motion:${scope}`
  const [pair, setPair] = useState<HookMotionPair>(DEFAULT_PAIR)
  const [replayMs, setReplayMs] = useState(0)
  const [overrideMs, setOverrideMs] = useState<number | null>(null)
  const [replaying, setReplaying] = useState(false)
  const [replayToken, setReplayToken] = useState(0)
  const [reduced, setReduced] = useState(reducedMotion)
  const raf = useRef<number | null>(null)

  useEffect(() => {
    const query = window.matchMedia("(prefers-reduced-motion: reduce)")
    const sync = () => setReduced(query.matches)
    query.addEventListener("change", sync)
    return () => query.removeEventListener("change", sync)
  }, [])

  useEffect(() => {
    setPair(readPair(key))
    setReplaying(false)
    setReplayMs(0)
    setOverrideMs(null)
  }, [key])

  const stopReplay = useCallback(() => {
    if (raf.current !== null) cancelAnimationFrame(raf.current)
    raf.current = null
    setReplaying(false)
  }, [])

  useEffect(() => {
    if (!visible || !replaying) return
    if (reduced) {
      setReplayMs(HOOK_PREVIEW_MS)
      setReplaying(false)
      return
    }
    const start = performance.now() - replayMs
    const tick = (now: number) => {
      const ms = clampMs(now - start)
      setReplayMs(ms)
      if (ms < HOOK_PREVIEW_MS) raf.current = requestAnimationFrame(tick)
      else {
        raf.current = null
        setReplaying(false)
        setOverrideMs(HOOK_PREVIEW_MS)
      }
    }
    raf.current = requestAnimationFrame(tick)
    return () => {
      if (raf.current !== null) cancelAnimationFrame(raf.current)
      raf.current = null
    }
  }, [visible, replaying, replayToken, reduced]) // replayMs is read only when a replay starts

  useEffect(() => {
    if (!visible) {
      stopReplay()
      setOverrideMs(null)
    }
  }, [visible, stopReplay])

  useEffect(() => {
    if (mediaMs === undefined) return
    setOverrideMs(null)
    setReplaying(false)
    if (raf.current !== null) cancelAnimationFrame(raf.current)
    raf.current = null
  }, [mediaMs])

  const effectiveMs = replaying ? replayMs : (overrideMs ?? clampMs(mediaMs ?? HOOK_PREVIEW_MS / 2))
  const style = visible && !reduced ? resolveHookMotionStyle(pair, effectiveMs) : undefined

  const choose = useCallback(
    (side: keyof HookMotionPair, value: HookMotionPreset) => {
      setPair((current) => {
        const next = { ...current, [side]: parsePreset(value) }
        writePair(key, next)
        return next
      })
    },
    [key],
  )

  const replay = useCallback(() => {
    stopReplay()
    setOverrideMs(null)
    setReplayMs(0)
    setReplaying(true)
    setReplayToken((value) => value + 1)
  }, [stopReplay])

  const seek = useCallback(
    (ms: number) => {
      stopReplay()
      const next = clampMs(ms)
      setReplayMs(next)
      setOverrideMs(next)
    },
    [stopReplay],
  )

  return { pair, style, ms: effectiveMs, replaying, choose, replay, seek }
}

type HookMotionControlsProps = {
  motion: ReturnType<typeof useHookMotion>
  show: () => void
}

export function HookMotionControls({ motion, show }: HookMotionControlsProps) {
  const t = useT()
  const names = t.hookMotionNames as Record<HookMotionPreset, string>

  return (
    <fieldset className="space-y-2 rounded-md border border-border/70 bg-background/50 p-2.5">
      <legend className="px-1 text-[11px] font-medium text-foreground">{t.hookMotion}</legend>
      <div className="grid grid-cols-2 gap-2">
        {(["entrance", "exit"] as const).map((side) => (
          <label key={side} className="block min-w-0 space-y-1">
            <span className="block text-[11px] font-medium text-muted-foreground">{t[side]}</span>
            <select
              value={motion.pair[side]}
              onChange={(event) => {
                show()
                motion.choose(side, parsePreset(event.target.value))
              }}
              className="min-h-11 w-full rounded-md border border-input bg-background px-2 text-xs text-foreground focus-visible:border-ring focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
            >
              {hookMotionPresets.map((preset) => (
                <option key={preset} value={preset}>
                  {names[preset] ?? preset}
                </option>
              ))}
            </select>
          </label>
        ))}
      </div>
      <div className="flex items-center gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="min-h-11 shrink-0 gap-1.5 px-2.5 text-xs"
          onClick={() => {
            show()
            motion.replay()
          }}
        >
          <RotateCcw aria-hidden="true" className="size-3.5" />
          {t.hookReplay}
        </Button>
        <label className="flex min-w-0 flex-1 items-center gap-2">
          <span className="sr-only">{t.hookSeek}</span>
          <input
            aria-label={t.hookSeek}
            type="range"
            min={0}
            max={HOOK_PREVIEW_MS}
            step={10}
            value={Math.round(motion.ms)}
            onChange={(event) => {
              show()
              motion.seek(Number(event.target.value))
            }}
            className="h-11 min-w-0 flex-1 accent-foreground"
          />
        </label>
      </div>
      <p className="text-[11px] leading-relaxed text-muted-foreground">{t.hookMotionHint}</p>
    </fieldset>
  )
}
