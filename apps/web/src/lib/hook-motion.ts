export const hookMotionPresets = ["none", "fade", "zoom", "slide"] as const
export type HookMotionPreset = (typeof hookMotionPresets)[number]
export type HookMotionPair = { entrance: HookMotionPreset; exit: HookMotionPreset }

export const DEFAULT_HOOK_MOTION: HookMotionPair = { entrance: "none", exit: "none" }

function parseHookMotionPreset(value: unknown): HookMotionPreset {
  return hookMotionPresets.find((preset) => preset === value) ?? "none"
}

export function parseHookMotion(value: unknown): HookMotionPair {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const pair = value as Partial<HookMotionPair>
    return {
      entrance: parseHookMotionPreset(pair.entrance),
      exit: parseHookMotionPreset(pair.exit),
    }
  }
  return { ...DEFAULT_HOOK_MOTION }
}

export function isNoHookMotion(pair: HookMotionPair): boolean {
  return pair.entrance === "none" && pair.exit === "none"
}

export const HOOK_PREVIEW_MS = 900
const ENTRANCE_MS = 260
const EXIT_MS = 260

export function clampMs(ms: number): number {
  return Math.max(0, Math.min(HOOK_PREVIEW_MS, ms))
}

/** Text-only motion; the frame, media, scrim and template artwork stay still.
 * Keep curves and travel in sync with `intro_video_filter` in
 * rust/crates/dartclip-core/src/hook_thumbnail.rs. */
export type HookTextMotion = { opacity: number; scale: number; offsetY: number }

const ZOOM_TRAVEL = 0.12
const SLIDE_TRAVEL = 0.06

export function resolveHookMotion(pair: HookMotionPair, ms: number): HookTextMotion | undefined {
  const time = clampMs(ms)
  const entering = time <= HOOK_PREVIEW_MS / 2
  const preset = entering ? pair.entrance : pair.exit
  if (preset === "none") return undefined

  // Progress away from rest: 1 at the edge of the window, 0 while settled.
  const p = entering
    ? 1 - Math.min(1, time / ENTRANCE_MS)
    : Math.max(0, 1 - (HOOK_PREVIEW_MS - time) / EXIT_MS)
  // Fade: cubic ease-out in / ease-in out. Zoom and slide: smoothstep, so the
  // travel stays visible at full opacity and lands softly with no overshoot.
  const faded = Math.pow(p, 3)
  const moved = p * p * (3 - 2 * p)

  return {
    opacity: preset === "fade" ? 1 - faded : 1,
    scale: preset === "zoom" ? 1 - ZOOM_TRAVEL * moved : 1,
    offsetY: preset === "slide" ? SLIDE_TRAVEL * moved * (entering ? 1 : -1) : 0,
  }
}
