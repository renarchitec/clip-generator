export const CLIPS_PAGE_SIZE = 24

export function parseClipsPageParam(raw: unknown): number | undefined {
  const value = typeof raw === "number" ? raw : typeof raw === "string" && /^\d+$/.test(raw.trim()) ? Number.parseInt(raw.trim(), 10) : NaN
  if (!Number.isFinite(value) || value < 2) return undefined
  return Math.trunc(value)
}

export function resolvePageJump(raw: string, totalPages: number): number | null {
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return null
  const parsed = Number.parseInt(trimmed, 10)
  if (!Number.isFinite(parsed)) return null
  const max = Math.max(1, Math.trunc(totalPages))
  return Math.min(max, Math.max(1, parsed))
}

export function clipsPageRange(page: number, limit: number, total: number): { from: number; to: number } {
  if (total <= 0) return { from: 0, to: 0 }
  const safeLimit = Math.max(1, Math.trunc(limit))
  const safePage = Math.max(1, Math.trunc(page))
  const from = Math.min(total, (safePage - 1) * safeLimit + 1)
  const to = Math.min(total, safePage * safeLimit)
  return { from, to }
}
