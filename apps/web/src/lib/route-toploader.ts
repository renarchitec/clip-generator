export const TOPLOADER_START_PROGRESS = 0.08
export const TOPLOADER_INITIAL_PROGRESS = 0.24
export const TOPLOADER_MAX_TRICKLE_PROGRESS = 0.9
export const TOPLOADER_TRICKLE_MS = 160
export const TOPLOADER_MIN_VISIBLE_MS = 90
export const TOPLOADER_COMPLETE_MS = 180
export const TOPLOADER_FADE_MS = 220

export type TopLoaderPhase = "idle" | "starting" | "loading" | "completing" | "fading"

export function normalizeRoutePath(pathname: string): string {
  if (!pathname || pathname === "/") return "/"
  return pathname.replace(/\/+$/, "") || "/"
}

export function shouldStartTopLoader(event: {
  fromLocation?: { pathname: string }
  toLocation?: { pathname: string }
}): boolean {
  if (!event.fromLocation || !event.toLocation) return false
  return normalizeRoutePath(event.fromLocation.pathname) !== normalizeRoutePath(event.toLocation.pathname)
}

export function advanceTopLoaderProgress(current: number): number {
  const safe = Number.isFinite(current) ? Math.max(0, current) : 0
  if (safe >= TOPLOADER_MAX_TRICKLE_PROGRESS) return TOPLOADER_MAX_TRICKLE_PROGRESS
  const remaining = TOPLOADER_MAX_TRICKLE_PROGRESS - safe
  const step = Math.max(0.015, remaining * 0.22)
  return Math.min(TOPLOADER_MAX_TRICKLE_PROGRESS, Math.round((safe + step) * 1000) / 1000)
}
