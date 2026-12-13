import {
  computeFreeCropLayerPlacement,
  floorEvenPx,
  FREE_CROP_MAX_LAYERS,
  isLayeredFreeCrop,
  isLegacyFreeCrop,
  normalizeEvenDimension,
  normalizeFreeCrop as normalizeSharedFreeCrop,
  normalizeFreeCropLayer,
  roundEvenPx,
  snapNormalizedAxisEven,
  type AspectRatio,
  type EvenPixelRect,
  type FreeCrop,
  type FreeCropLayer,
  type FreeCropLayerPlacement,
  type LayeredFreeCrop,
  type LegacyFreeCrop,
  type ReframeMode,
} from "@clipper/shared"
import {
  resolveThreePanelPcts,
  resolveTwoPanelPcts,
  type SplitPanelFit,
  type SplitScreenConfig,
} from "./split-screen.ts"

export {
  computeFreeCropLayerPlacement,
  floorEvenPx,
  FREE_CROP_MAX_LAYERS,
  isLayeredFreeCrop,
  isLegacyFreeCrop,
  normalizeEvenDimension,
  normalizeFreeCropLayer,
  roundEvenPx,
  snapNormalizedAxisEven,
}
export type {
  EvenPixelRect,
  FreeCrop,
  FreeCropLayer,
  FreeCropLayerPlacement,
  LayeredFreeCrop,
  LegacyFreeCrop,
}

export const DEFAULT_FREE_CROP: LegacyFreeCrop = { centerX: 0.5, centerY: 0.5, scale: 1 }
export const MAX_FREE_CROP_SCALE = 8
export const FREE_CROP_MIN_EXTENT = 0.08

export type FreeCropCorner = "nw" | "ne" | "sw" | "se"
export type FreeCropPreset = "stack" | "side_by_side" | "pip"

const roundCoord = (n: number) => {
  const rounded = Math.round(n * 10000) / 10000
  return rounded === 0 ? 0 : rounded
}

export function normalizeFreeCrop(value?: unknown): FreeCrop | null {
  return normalizeSharedFreeCrop(value)
}

export function normalizeLegacyFreeCrop(value?: unknown): LegacyFreeCrop | null {
  const normalized = normalizeSharedFreeCrop(value)
  return normalized && isLegacyFreeCrop(normalized) ? normalized : null
}

export function isLayeredFreeCropActive(
  reframe: ReframeMode | undefined,
  freeCrop: FreeCrop | null | undefined,
): freeCrop is LayeredFreeCrop {
  return reframe === "free_crop" && isLayeredFreeCrop(freeCrop)
}

export function freeCropWindow(crop: LegacyFreeCrop, sourceRatio: number, outputRatio: number) {
  const safeSource = Number.isFinite(sourceRatio) && sourceRatio > 0 ? sourceRatio : outputRatio
  const safeOutput = Number.isFinite(outputRatio) && outputRatio > 0 ? outputRatio : 9 / 16
  const scale = Math.max(1, Math.min(MAX_FREE_CROP_SCALE, crop.scale))
  const width = Math.min(1, safeOutput / safeSource) / scale
  const height = Math.min(1, safeSource / safeOutput) / scale
  return {
    scale,
    width,
    height,
    centerX: Math.max(width / 2, Math.min(1 - width / 2, crop.centerX)),
    centerY: Math.max(height / 2, Math.min(1 - height / 2, crop.centerY)),
  }
}

export function outputDimensionsForAspect(aspectRatio: AspectRatio): { width: number; height: number } {
  if (aspectRatio === "1:1") return { width: 1080, height: 1080 }
  if (aspectRatio === "16:9") return { width: 1920, height: 1080 }
  return { width: 1080, height: 1920 }
}

export interface SplitPanelPixelMetrics {
  layout: "two_panel" | "three_panel"
  topPx: number
  middlePx: number
  bottomPx: number
  topStylePct: number
  middleStylePct: number
  bottomStylePct: number
  primaryWidth: number
  primaryHeight: number
  primaryY: number
}

/** Pixel-derived panel sizes matching Rust split_screen even-rounding on 1080x1920. */
export function splitScreenPanelMetrics(
  split: Pick<SplitScreenConfig, "layout" | "ratio" | "topPct" | "bottomPct" | "swap">,
): SplitPanelPixelMetrics {
  const totalH = 1920
  if (split.layout === "three_panel") {
    const { topPct, bottomPct } = resolveThreePanelPcts(split)
    const topPx = roundEvenPx((totalH * topPct) / 100)
    const bottomPx = roundEvenPx((totalH * bottomPct) / 100)
    const middlePx = Math.max(2, totalH - topPx - bottomPx)
    return {
      layout: "three_panel",
      topPx,
      middlePx,
      bottomPx,
      topStylePct: (topPx / totalH) * 100,
      middleStylePct: (middlePx / totalH) * 100,
      bottomStylePct: (bottomPx / totalH) * 100,
      primaryWidth: 1080,
      primaryHeight: middlePx,
      primaryY: topPx,
    }
  }
  const { topPct } = resolveTwoPanelPcts(split)
  const topPx = roundEvenPx((totalH * topPct) / 100)
  const bottomPx = Math.max(2, totalH - topPx)
  return {
    layout: "two_panel",
    topPx,
    middlePx: 0,
    bottomPx,
    topStylePct: (topPx / totalH) * 100,
    middleStylePct: 0,
    bottomStylePct: (bottomPx / totalH) * 100,
    primaryWidth: 1080,
    primaryHeight: split.swap ? bottomPx : topPx,
    primaryY: split.swap ? topPx : 0,
  }
}

export function resolveFreeCropTargetSize(
  aspectRatio: AspectRatio,
  splitScreen?: Pick<SplitScreenConfig, "enabled" | "layout" | "ratio" | "topPct" | "bottomPct" | "swap"> | null,
): { width: number; height: number } {
  if (aspectRatio === "9:16" && splitScreen?.enabled) {
    const metrics = splitScreenPanelMetrics(splitScreen)
    return { width: metrics.primaryWidth, height: metrics.primaryHeight }
  }
  return outputDimensionsForAspect(aspectRatio)
}

function clampAxis(origin: number, extent: number, minExtent = FREE_CROP_MIN_EXTENT): [number, number] {
  const clampedExtent = Math.min(1, Math.max(minExtent, extent))
  const clampedOrigin = Math.min(1 - clampedExtent, Math.max(0, origin))
  const o = roundCoord(clampedOrigin)
  const e = roundCoord(Math.min(1 - o, clampedExtent))
  return [o, Math.max(minExtent, e)]
}

/** Builds an aspect-matched source crop centered at (cx, cy) for a target destination slot ratio. */
function aspectMatchedSourceRect(
  sourceRatio: number,
  slotRatio: number,
  cx = 0.5,
  cy = 0.5,
  scale = 1,
): { x: number; y: number; width: number; height: number } {
  const win = freeCropWindow({ centerX: cx, centerY: cy, scale }, sourceRatio, slotRatio)
  const [x, width] = clampAxis(win.centerX - win.width / 2, win.width)
  const [y, height] = clampAxis(win.centerY - win.height / 2, win.height)
  return { x, y, width, height }
}

export function seedInitialFreeCropLayer(options: {
  legacyCrop?: LegacyFreeCrop | null
  primaryFit?: SplitPanelFit
  sourceRatio: number
  targetWidth: number
  targetHeight: number
}): FreeCropLayer {
  const targetRatio = options.targetWidth / Math.max(1, options.targetHeight)
  const sourceRatio = options.sourceRatio > 0 ? options.sourceRatio : targetRatio
  if (options.primaryFit === "contain_blur") {
    return { x: 0, y: 0, width: 1, height: 1, outX: 0, outY: 0, outWidth: 1, outHeight: 1 }
  }
  const win = freeCropWindow(options.legacyCrop ?? DEFAULT_FREE_CROP, sourceRatio, targetRatio)
  const [x, width] = clampAxis(win.centerX - win.width / 2, win.width, 1e-4)
  const [y, height] = clampAxis(win.centerY - win.height / 2, win.height, 1e-4)
  return { x, y, width, height, outX: 0, outY: 0, outWidth: 1, outHeight: 1 }
}

export function createAddedFreeCropLayer(
  existingLayers: readonly FreeCropLayer[],
  sourceRatio: number,
  targetWidth: number,
  targetHeight: number,
): FreeCropLayer | null {
  if (existingLayers.length >= FREE_CROP_MAX_LAYERS) return null
  const idx = existingLayers.length
  const slots: Array<{ outX: number; outY: number; outWidth: number; outHeight: number; cx: number; cy: number }> = [
    { outX: 0, outY: 0, outWidth: 1, outHeight: 1, cx: 0.5, cy: 0.5 },
    { outX: 0.62, outY: 0.05, outWidth: 0.33, outHeight: 0.26, cx: 0.8, cy: 0.25 },
    { outX: 0.05, outY: 0.05, outWidth: 0.33, outHeight: 0.26, cx: 0.2, cy: 0.25 },
    { outX: 0.62, outY: 0.68, outWidth: 0.33, outHeight: 0.26, cx: 0.8, cy: 0.75 },
  ]
  const slot = slots[Math.min(idx, slots.length - 1)]
  const slotRatio = (slot.outWidth * targetWidth) / Math.max(1, slot.outHeight * targetHeight)
  const src = aspectMatchedSourceRect(sourceRatio > 0 ? sourceRatio : targetWidth / targetHeight, slotRatio, slot.cx, slot.cy, 1.4)
  return {
    ...src,
    outX: slot.outX,
    outY: slot.outY,
    outWidth: slot.outWidth,
    outHeight: slot.outHeight,
  }
}

export function buildFreeCropPreset(
  preset: FreeCropPreset,
  sourceRatio: number,
  targetWidth: number,
  targetHeight: number,
): LayeredFreeCrop {
  const safeTargetRatio = targetWidth / Math.max(1, targetHeight)
  const safeSourceRatio = sourceRatio > 0 ? sourceRatio : safeTargetRatio
  if (preset === "stack") {
    const slotRatio = targetWidth / Math.max(1, targetHeight * 0.5)
    const topSrc = aspectMatchedSourceRect(safeSourceRatio, slotRatio, 0.3, 0.5, 1.2)
    const bottomSrc = aspectMatchedSourceRect(safeSourceRatio, slotRatio, 0.7, 0.5, 1.2)
    return {
      layers: [
        { ...topSrc, outX: 0, outY: 0, outWidth: 1, outHeight: 0.5 },
        { ...bottomSrc, outX: 0, outY: 0.5, outWidth: 1, outHeight: 0.5 },
      ],
    }
  }
  if (preset === "side_by_side") {
    const slotRatio = (targetWidth * 0.5) / Math.max(1, targetHeight)
    const leftSrc = aspectMatchedSourceRect(safeSourceRatio, slotRatio, 0.25, 0.5, 1)
    const rightSrc = aspectMatchedSourceRect(safeSourceRatio, slotRatio, 0.75, 0.5, 1)
    return {
      layers: [
        { ...leftSrc, outX: 0, outY: 0, outWidth: 0.5, outHeight: 1 },
        { ...rightSrc, outX: 0.5, outY: 0, outWidth: 0.5, outHeight: 1 },
      ],
    }
  }
  // pip
  const baseSrc = aspectMatchedSourceRect(safeSourceRatio, safeTargetRatio, 0.5, 0.5, 1)
  const pipSlot = { outX: 0.62, outY: 0.05, outWidth: 0.33, outHeight: 0.26 }
  const pipRatio = (pipSlot.outWidth * targetWidth) / Math.max(1, pipSlot.outHeight * targetHeight)
  const pipSrc = aspectMatchedSourceRect(safeSourceRatio, pipRatio, 0.8, 0.25, 1.6)
  return {
    layers: [
      { ...baseSrc, outX: 0, outY: 0, outWidth: 1, outHeight: 1 },
      { ...pipSrc, ...pipSlot },
    ],
  }
}

const MAX_MOVED_ORIGIN = 0.9999

function clampMovedOrigin(next: number, extent: number): number {
  const maxOrigin = Math.min(MAX_MOVED_ORIGIN, Math.max(0, 1 - extent))
  const clamped = Math.min(maxOrigin, Math.max(0, next))
  const rounded = roundCoord(clamped)
  if (rounded < 1 && rounded + extent <= 1) return rounded
  return Math.min(MAX_MOVED_ORIGIN, Math.max(0, Math.floor(maxOrigin * 10000) / 10000))
}

export function moveFreeCropRect(
  layer: FreeCropLayer,
  space: "source" | "output",
  dx: number,
  dy: number,
): FreeCropLayer {
  if (space === "source") {
    const x = clampMovedOrigin(layer.x + dx, layer.width)
    const y = clampMovedOrigin(layer.y + dy, layer.height)
    return { ...layer, x, y }
  }
  const outX = clampMovedOrigin(layer.outX + dx, layer.outWidth)
  const outY = clampMovedOrigin(layer.outY + dy, layer.outHeight)
  return { ...layer, outX, outY }
}

export function resizeFreeCropRect(
  layer: FreeCropLayer,
  space: "source" | "output",
  corner: FreeCropCorner,
  dx: number,
  dy: number,
): FreeCropLayer {
  const ox = space === "source" ? layer.x : layer.outX
  const oy = space === "source" ? layer.y : layer.outY
  const ow = space === "source" ? layer.width : layer.outWidth
  const oh = space === "source" ? layer.height : layer.outHeight

  let left = ox
  let top = oy
  let right = ox + ow
  let bottom = oy + oh

  if (corner === "nw" || corner === "sw") {
    left = Math.max(0, Math.min(right - FREE_CROP_MIN_EXTENT, ox + dx))
  } else {
    right = Math.min(1, Math.max(left + FREE_CROP_MIN_EXTENT, ox + ow + dx))
  }
  if (corner === "nw" || corner === "ne") {
    top = Math.max(0, Math.min(bottom - FREE_CROP_MIN_EXTENT, oy + dy))
  } else {
    bottom = Math.min(1, Math.max(top + FREE_CROP_MIN_EXTENT, oy + oh + dy))
  }

  const [nx, nw] = clampAxis(left, right - left)
  const [ny, nh] = clampAxis(top, bottom - top)
  return space === "source"
    ? { ...layer, x: nx, y: ny, width: nw, height: nh }
    : { ...layer, outX: nx, outY: ny, outWidth: nw, outHeight: nh }
}

export function reorderFreeCropLayers(
  layers: readonly FreeCropLayer[],
  fromIndex: number,
  toIndex: number,
): FreeCropLayer[] {
  if (
    fromIndex === toIndex ||
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= layers.length ||
    toIndex >= layers.length
  ) {
    return [...layers]
  }
  const next = [...layers]
  const [item] = next.splice(fromIndex, 1)
  next.splice(toIndex, 0, item)
  return next
}

/**
 * Draws layered Free Crop output onto a 2D canvas from a single decoded <video>,
 * using shared even-pixel contain-in-slot math so preview matches FFmpeg 1:1.
 */
export function drawLayeredFreeCropFrame(
  ctx: CanvasRenderingContext2D,
  media: Pick<HTMLVideoElement, "videoWidth" | "videoHeight"> & CanvasImageSource,
  layers: readonly FreeCropLayer[],
  targetWidth: number,
  targetHeight: number,
  canvasWidth: number,
  canvasHeight: number,
  canonicalSourceWidth?: number,
  canonicalSourceHeight?: number,
): FreeCropLayerPlacement[] {
  ctx.fillStyle = "#000000"
  ctx.fillRect(0, 0, canvasWidth, canvasHeight)

  const proxyW = media.videoWidth
  const proxyH = media.videoHeight
  if (!proxyW || !proxyH || !targetWidth || !targetHeight || !canvasWidth || !canvasHeight) {
    return []
  }

  const snapW = canonicalSourceWidth && canonicalSourceWidth > 0 ? canonicalSourceWidth : proxyW
  const snapH = canonicalSourceHeight && canonicalSourceHeight > 0 ? canonicalSourceHeight : proxyH
  const normW = normalizeEvenDimension(snapW)
  const normH = normalizeEvenDimension(snapH)
  const srcScaleX = proxyW / normW
  const srcScaleY = proxyH / normH

  const scaleX = canvasWidth / targetWidth
  const scaleY = canvasHeight / targetHeight
  const placements: FreeCropLayerPlacement[] = []

  for (const layer of layers) {
    const placement = computeFreeCropLayerPlacement(layer, snapW, snapH, targetWidth, targetHeight)
    placements.push(placement)
    ctx.drawImage(
      media,
      placement.source.x * srcScaleX,
      placement.source.y * srcScaleY,
      placement.source.width * srcScaleX,
      placement.source.height * srcScaleY,
      placement.draw.x * scaleX,
      placement.draw.y * scaleY,
      placement.draw.width * scaleX,
      placement.draw.height * scaleY,
    )
  }

  return placements
}
