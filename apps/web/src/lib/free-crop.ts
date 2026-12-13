export type FreeCrop = { centerX: number; centerY: number; scale: number }

export const DEFAULT_FREE_CROP: FreeCrop = { centerX: 0.5, centerY: 0.5, scale: 1 }
export const MAX_FREE_CROP_SCALE = 8

export function normalizeFreeCrop(value?: unknown): FreeCrop | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  if ("layers" in value && (value as { layers?: unknown }).layers !== undefined) return null
  const { centerX, centerY, scale } = value as Partial<FreeCrop>
  if (typeof centerX !== "number" || typeof centerY !== "number" || typeof scale !== "number") return null
  if (!(centerX >= 0 && centerX <= 1 && centerY >= 0 && centerY <= 1 && scale >= 1 && scale <= MAX_FREE_CROP_SCALE)) return null
  if (![centerX, centerY, scale].every(Number.isFinite)) return null
  return { centerX, centerY, scale }
}

export function freeCropWindow(crop: FreeCrop, sourceRatio: number, outputRatio: number) {
  const scale = Math.max(1, Math.min(MAX_FREE_CROP_SCALE, crop.scale))
  const width = Math.min(1, outputRatio / sourceRatio) / scale
  const height = Math.min(1, sourceRatio / outputRatio) / scale
  return {
    scale,
    width,
    height,
    centerX: Math.max(width / 2, Math.min(1 - width / 2, crop.centerX)),
    centerY: Math.max(height / 2, Math.min(1 - height / 2, crop.centerY)),
  }
}
