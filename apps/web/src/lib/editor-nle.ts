import { normalizeEditorCaptionText, type SplitPart } from "@clipper/shared"
import {
  CAPTION_EDIT_MAX_COUNT,
  FILMSTRIP_CELLS_PER_PAGE,
  FILMSTRIP_COLS,
  FILMSTRIP_TIERS,
  MOTION_DEFAULT_EASING,
  MOTION_DEFAULT_INTENSITY,
  MOTION_EASINGS,
  MOTION_INTENSITY_MAX,
  MOTION_INTENSITY_MIN,
  MOTION_MAX_SEGMENTS,
  MOTION_MIN_FRAMES,
  MOTION_PRESETS,
  NLE_ID_REGEX,
  TIMELINE_FPS,
  TIMELINE_MIN_FRAMES,
  type CaptionCueEdit,
  type EditorCaptionSource,
  type EditorCaptionWord,
  type EditorSourceCaptionCue,
  type FilmstripTier,
  type MotionEasing,
  type MotionPreset,
  type MotionSegment,
} from "./editor-nle-types.ts"
import type { MediaCutSegment, SplitScreenSegment } from "./split-screen.ts"

const EPS = 1e-6
const SOURCE_FRAME_EPS = 1e-4

export const TIMELINE_ZOOM_LEVELS = [1, 1.5, 2, 4, 8] as const
export type TimelineZoomLevel = (typeof TIMELINE_ZOOM_LEVELS)[number]
export const MAX_EDITOR_HISTORY = 20

const round3 = (n: number) => {
  const r = Math.round(n * 1000) / 1000
  return Object.is(r, -0) ? 0 : r
}

const round6 = (n: number) => {
  const r = Math.round(n * 1_000_000) / 1_000_000
  return Object.is(r, -0) ? 0 : r
}

export function frameToSec(frame: number): number {
  return round6(Math.max(0, Math.round(frame)) / TIMELINE_FPS)
}

export function secToFrame(sec: number): number {
  if (!Number.isFinite(sec) || sec <= 0) return 0
  return Math.floor(sec * TIMELINE_FPS + 0.5)
}

export function primarySegmentFrames(segment: MediaCutSegment): number {
  const span = Math.max(0, segment.endSec - segment.startSec)
  return Math.max(1, Math.floor(span * TIMELINE_FPS + 0.5))
}

export type PrimaryTimelineSegmentMap = {
  index: number
  startSec: number
  endSec: number
  frames: number
  outStartFrame: number
  outEndFrame: number
  outStartSec: number
  outEndSec: number
}

export type PrimaryTimelineMap = {
  segments: PrimaryTimelineSegmentMap[]
  totalFrames: number
  totalDurationSec: number
}

export function buildPrimaryTimelineMap(segments: MediaCutSegment[]): PrimaryTimelineMap {
  const mapped: PrimaryTimelineSegmentMap[] = []
  let outFrame = 0
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]
    const frames = primarySegmentFrames(seg)
    mapped.push({
      index: i,
      startSec: seg.startSec,
      endSec: seg.endSec,
      frames,
      outStartFrame: outFrame,
      outEndFrame: outFrame + frames,
      outStartSec: outFrame / TIMELINE_FPS,
      outEndSec: (outFrame + frames) / TIMELINE_FPS,
    })
    outFrame += frames
  }
  return {
    segments: mapped,
    totalFrames: outFrame,
    totalDurationSec: outFrame / TIMELINE_FPS,
  }
}

export function outputFrameToSource(
  segments: MediaCutSegment[],
  frame: number,
): {
  sourceTime: number
  segmentIndex: number
  segmentEndSource: number
  localFrame: number
  ended: boolean
} {
  const map = buildPrimaryTimelineMap(segments)
  if (map.segments.length === 0) {
    return { sourceTime: 0, segmentIndex: 0, segmentEndSource: 0, localFrame: 0, ended: true }
  }
  const k = Number.isFinite(frame) ? Math.max(0, Math.floor(frame)) : 0
  if (k >= map.totalFrames) {
    const last = map.segments[map.segments.length - 1]
    return {
      sourceTime: last.endSec,
      segmentIndex: last.index,
      segmentEndSource: last.endSec,
      localFrame: last.frames,
      ended: true,
    }
  }
  for (const item of map.segments) {
    if (k < item.outEndFrame) {
      const localFrame = k - item.outStartFrame
      const maxLegal = Math.max(item.startSec, item.endSec - SOURCE_FRAME_EPS)
      const sourceTime = Math.min(maxLegal, item.startSec + localFrame / TIMELINE_FPS)
      return {
        sourceTime: round6(sourceTime),
        segmentIndex: item.index,
        segmentEndSource: item.endSec,
        localFrame,
        ended: false,
      }
    }
  }
  const last = map.segments[map.segments.length - 1]
  return {
    sourceTime: last.endSec,
    segmentIndex: last.index,
    segmentEndSource: last.endSec,
    localFrame: last.frames,
    ended: true,
  }
}

export function sourceToOutputFrame(
  segments: MediaCutSegment[],
  sourceTime: number,
): {
  frame: number
  outTime: number
  segmentIndex: number
  inGap: boolean
  nextSegmentStartSource: number | null
  ended: boolean
} {
  const map = buildPrimaryTimelineMap(segments)
  if (map.segments.length === 0) {
    return {
      frame: 0,
      outTime: 0,
      segmentIndex: 0,
      inGap: false,
      nextSegmentStartSource: null,
      ended: true,
    }
  }
  const t = Number.isFinite(sourceTime) ? sourceTime : map.segments[0].startSec
  if (t < map.segments[0].startSec - EPS) {
    return {
      frame: 0,
      outTime: 0,
      segmentIndex: 0,
      inGap: true,
      nextSegmentStartSource: map.segments[0].startSec,
      ended: false,
    }
  }
  for (let i = 0; i < map.segments.length; i++) {
    const item = map.segments[i]
    const isLast = i === map.segments.length - 1
    if (t < item.endSec - EPS) {
      const elapsedFrames = Math.floor((t - item.startSec + 1e-5) * TIMELINE_FPS)
      const localFrame = Math.min(item.frames - 1, Math.max(0, elapsedFrames))
      const frame = item.outStartFrame + localFrame
      return {
        frame,
        outTime: round3(frame / TIMELINE_FPS),
        segmentIndex: i,
        inGap: false,
        nextSegmentStartSource: isLast ? null : map.segments[i + 1].startSec,
        ended: false,
      }
    }
    if (isLast && t <= item.endSec + EPS) {
      return {
        frame: map.totalFrames,
        outTime: round3(map.totalDurationSec),
        segmentIndex: i,
        inGap: false,
        nextSegmentStartSource: null,
        ended: true,
      }
    }
    if (!isLast && t < map.segments[i + 1].startSec - EPS) {
      return {
        frame: item.outEndFrame,
        outTime: round3(item.outEndSec),
        segmentIndex: i + 1,
        inGap: true,
        nextSegmentStartSource: map.segments[i + 1].startSec,
        ended: false,
      }
    }
  }
  return {
    frame: map.totalFrames,
    outTime: round3(map.totalDurationSec),
    segmentIndex: map.segments.length - 1,
    inGap: false,
    nextSegmentStartSource: null,
    ended: true,
  }
}

export function formatTimelineClock(seconds: number): string {
  const safe = Number.isFinite(seconds) ? Math.max(0, seconds) : 0
  const totalSecs = Math.floor(safe + 1e-6)
  const hrs = Math.floor(totalSecs / 3600)
  const mins = Math.floor((totalSecs % 3600) / 60)
  const secs = totalSecs % 60
  const mm = String(mins).padStart(2, "0")
  const ss = String(secs).padStart(2, "0")
  return hrs > 0 ? `${String(hrs).padStart(2, "0")}:${mm}:${ss}` : `${mm}:${ss}`
}

export type MotionSample = {
  active: boolean
  segmentId: string | null
  z: number
  hx: number
  hy: number
}

export function isMotionPreset(value: unknown): value is MotionPreset {
  return typeof value === "string" && (MOTION_PRESETS as readonly string[]).includes(value)
}

export function isMotionEasing(value: unknown): value is MotionEasing {
  return typeof value === "string" && (MOTION_EASINGS as readonly string[]).includes(value)
}

export function evalMotionEase(u: number, easing: MotionEasing): number {
  const clamped = Math.min(1, Math.max(0, Number.isFinite(u) ? u : 0))
  if (easing === "linear") return clamped
  return clamped * clamped * (3 - 2 * clamped)
}

export function evaluateMotionAtFrame(
  motionSegments: readonly MotionSegment[] | null | undefined,
  outputFrame: number,
): MotionSample {
  if (!motionSegments || motionSegments.length === 0) {
    return { active: false, segmentId: null, z: 1, hx: 0.5, hy: 0.5 }
  }
  const k = Math.max(0, Math.floor(Number.isFinite(outputFrame) ? outputFrame : 0))
  for (const seg of motionSegments) {
    const a = Math.round(seg.startSec * TIMELINE_FPS)
    const b = Math.round(seg.endSec * TIMELINE_FPS)
    if (b <= a) continue
    if (k >= a && k < b) {
      const denom = Math.max(1, b - a - 1)
      const u = (k - a) / denom
      const e = evalMotionEase(u, seg.easing)
      const intensity = Math.min(
        MOTION_INTENSITY_MAX,
        Math.max(MOTION_INTENSITY_MIN, Number.isFinite(seg.intensity) ? seg.intensity : MOTION_DEFAULT_INTENSITY),
      )
      switch (seg.preset) {
        case "zoom_in":
          return { active: true, segmentId: seg.id, z: 1 + intensity * e, hx: 0.5, hy: 0.5 }
        case "zoom_out":
          return { active: true, segmentId: seg.id, z: 1 + intensity * (1 - e), hx: 0.5, hy: 0.5 }
        case "punch_in": {
          const punchU = Math.min(1, u / 0.2)
          return {
            active: true,
            segmentId: seg.id,
            z: 1 + intensity * evalMotionEase(punchU, seg.easing),
            hx: 0.5,
            hy: 0.5,
          }
        }
        case "pan_left":
          return { active: true, segmentId: seg.id, z: 1 + intensity, hx: 1 - e, hy: 0.5 }
        case "pan_right":
          return { active: true, segmentId: seg.id, z: 1 + intensity, hx: e, hy: 0.5 }
      }
    }
  }
  return { active: false, segmentId: null, z: 1, hx: 0.5, hy: 0.5 }
}

export function motionCssTransform(
  sample: MotionSample,
  widthPx: number,
  heightPx: number,
): { transformOrigin: string; transform: string } | undefined {
  if (!sample.active || widthPx <= 0 || heightPx <= 0) return undefined
  const dx = (1 - sample.z) * widthPx * sample.hx
  const dy = (1 - sample.z) * heightPx * sample.hy
  return {
    transformOrigin: "0 0",
    transform: `translate(${dx.toFixed(3)}px, ${dy.toFixed(3)}px) scale(${sample.z.toFixed(6)})`,
  }
}

export function sanitizeMotionSegments(
  raw: readonly MotionSegment[] | null | undefined,
  totalFrames?: number,
): MotionSegment[] | null | undefined {
  if (raw === undefined) return undefined
  if (raw === null) return null
  const seen = new Set<string>()
  const parsed: Array<{ seg: MotionSegment; a: number; b: number }> = []
  for (const item of raw) {
    if (!item || typeof item !== "object") continue
    const id = typeof item.id === "string" ? item.id.trim() : ""
    if (!NLE_ID_REGEX.test(id) || seen.has(id)) continue
    if (!isMotionPreset(item.preset) || !isMotionEasing(item.easing)) continue
    if (!Number.isFinite(item.startSec) || !Number.isFinite(item.endSec)) continue
    const a = Math.round(item.startSec * TIMELINE_FPS)
    const rawB = Math.round(item.endSec * TIMELINE_FPS)
    const b = totalFrames != null ? Math.min(totalFrames, rawB) : rawB
    if (a < 0 || b - a < MOTION_MIN_FRAMES) continue
    const intensity = Number.isFinite(item.intensity)
      ? Math.round(Math.min(MOTION_INTENSITY_MAX, Math.max(MOTION_INTENSITY_MIN, item.intensity)) * 1000) / 1000
      : MOTION_DEFAULT_INTENSITY
    seen.add(id)
    parsed.push({
      a,
      b,
      seg: {
        id,
        startSec: frameToSec(a),
        endSec: frameToSec(b),
        preset: item.preset,
        intensity,
        easing: item.easing,
      },
    })
  }
  parsed.sort((x, y) => x.a - y.a)
  const clean: MotionSegment[] = []
  let lastEnd = 0
  for (const entry of parsed) {
    if (clean.length >= MOTION_MAX_SEGMENTS) break
    if (entry.a < lastEnd) continue
    clean.push(entry.seg)
    lastEnd = entry.b
  }
  return clean.length > 0 ? clean : null
}

/**
 * Reflows output-anchored Motion windows across a primary EDL change.
 * Harmless split (contiguous footage with unchanged coverage) leaves windows untouched.
 */
export function reflowMotionSegments(
  motionSegments: readonly MotionSegment[] | null | undefined,
  oldPrimary: MediaCutSegment[],
  newPrimary: MediaCutSegment[],
): MotionSegment[] | null {
  if (!motionSegments || motionSegments.length === 0) return null
  const oldMap = buildPrimaryTimelineMap(oldPrimary)
  const newMap = buildPrimaryTimelineMap(newPrimary)
  if (newMap.totalFrames < MOTION_MIN_FRAMES) return null

  const out: Array<{
    id: string
    a: number
    b: number
    preset: MotionPreset
    intensity: number
    easing: MotionEasing
  }> = []

  const usedIds = new Set<string>()
  const uniqueId = (base: string, partIndex: number) => {
    const candidate = partIndex === 0 ? base : `${base}_${partIndex + 1}`.slice(0, 64)
    if (!usedIds.has(candidate)) {
      usedIds.add(candidate)
      return candidate
    }
    let n = partIndex + 2
    while (n < 1000) {
      const next = `${base.slice(0, 58)}_${n}`
      if (!usedIds.has(next)) {
        usedIds.add(next)
        return next
      }
      n++
    }
    return candidate
  }

  for (const m of motionSegments) {
    const ma = Math.round(m.startSec * TIMELINE_FPS)
    const mb = Math.round(m.endSec * TIMELINE_FPS)
    if (mb - ma < MOTION_MIN_FRAMES) continue

    // Convert [ma, mb) in old output frames into source-second slices.
    const sourceSlices: Array<{ startSec: number; endSec: number }> = []
    for (const oldSeg of oldMap.segments) {
      const oa = Math.max(ma, oldSeg.outStartFrame)
      const ob = Math.min(mb, oldSeg.outEndFrame)
      if (ob <= oa) continue
      const sStart = oldSeg.startSec + (oa - oldSeg.outStartFrame) / TIMELINE_FPS
      const sEnd = Math.min(oldSeg.endSec, oldSeg.startSec + (ob - oldSeg.outStartFrame) / TIMELINE_FPS)
      if (sEnd > sStart + EPS) {
        sourceSlices.push({ startSec: sStart, endSec: sEnd })
      }
    }

    // Intersect source slices with newPrimary and map into new output frames.
    const survivingFrames: Array<{ a: number; b: number }> = []
    for (const slice of sourceSlices) {
      for (const newSeg of newMap.segments) {
        const iStart = Math.max(slice.startSec, newSeg.startSec)
        const iEnd = Math.min(slice.endSec, newSeg.endSec)
        if (iEnd <= iStart + EPS) continue
        const fa = newSeg.outStartFrame + Math.round((iStart - newSeg.startSec) * TIMELINE_FPS)
        const fb = Math.min(
          newSeg.outEndFrame,
          newSeg.outStartFrame + Math.round((iEnd - newSeg.startSec) * TIMELINE_FPS),
        )
        const clampedA = Math.max(newSeg.outStartFrame, Math.min(newSeg.outEndFrame, fa))
        const clampedB = Math.max(clampedA, Math.min(newSeg.outEndFrame, fb))
        if (clampedB > clampedA) {
          survivingFrames.push({ a: clampedA, b: clampedB })
        }
      }
    }

    // Merge contiguous/adjacent surviving pieces from the same prior motion window.
    survivingFrames.sort((x, y) => x.a - y.a)
    const merged: Array<{ a: number; b: number }> = []
    for (const span of survivingFrames) {
      const prev = merged[merged.length - 1]
      if (prev && span.a <= prev.b) {
        prev.b = Math.max(prev.b, span.b)
      } else {
        merged.push({ ...span })
      }
    }

    let partIdx = 0
    for (const span of merged) {
      if (span.b - span.a < MOTION_MIN_FRAMES) continue
      out.push({
        id: uniqueId(m.id, partIdx++),
        a: span.a,
        b: span.b,
        preset: m.preset,
        intensity: m.intensity,
        easing: m.easing,
      })
    }
  }

  out.sort((x, y) => x.a - y.a)
  const finalList: MotionSegment[] = []
  let prevEnd = 0
  for (const item of out) {
    if (finalList.length >= MOTION_MAX_SEGMENTS) break
    const a = Math.max(prevEnd, item.a)
    if (item.b - a < MOTION_MIN_FRAMES) continue
    finalList.push({
      id: item.id,
      startSec: frameToSec(a),
      endSec: frameToSec(item.b),
      preset: item.preset,
      intensity: item.intensity,
      easing: item.easing,
    })
    prevEnd = item.b
  }
  return finalList.length > 0 ? finalList : null
}

export function upsertMotionSegment(
  current: readonly MotionSegment[] | null | undefined,
  candidate: MotionSegment,
  totalFrames: number,
): MotionSegment[] | null {
  const a = Math.max(0, Math.min(totalFrames, Math.round(candidate.startSec * TIMELINE_FPS)))
  const b = Math.max(0, Math.min(totalFrames, Math.round(candidate.endSec * TIMELINE_FPS)))
  if (b - a < MOTION_MIN_FRAMES) return null
  const base = (current ?? []).filter((seg) => seg.id !== candidate.id)
  for (const seg of base) {
    const sa = Math.round(seg.startSec * TIMELINE_FPS)
    const sb = Math.round(seg.endSec * TIMELINE_FPS)
    if (a < sb && b > sa) return null
  }
  if (base.length >= MOTION_MAX_SEGMENTS) return null
  const next: MotionSegment = {
    id: candidate.id,
    startSec: frameToSec(a),
    endSec: frameToSec(b),
    preset: candidate.preset,
    intensity: Math.round(
      Math.min(MOTION_INTENSITY_MAX, Math.max(MOTION_INTENSITY_MIN, candidate.intensity)) * 1000,
    ) / 1000,
    easing: isMotionEasing(candidate.easing) ? candidate.easing : MOTION_DEFAULT_EASING,
  }
  return [...base, next].sort((x, y) => x.startSec - y.startSec)
}

export function removeMotionSegment(
  current: readonly MotionSegment[] | null | undefined,
  id: string,
): MotionSegment[] | null {
  const filtered = (current ?? []).filter((seg) => seg.id !== id)
  return filtered.length > 0 ? filtered : null
}

/**
 * Composes surviving primary output slices against explicit two-panel secondary B-roll windows
 * after accounting for syncOffsetSec once. Implicit splitTimeline stays undefined/null.
 */
export function reflowSecondarySegmentsOnPrimaryChange(
  splitTimeline: readonly SplitScreenSegment[] | null | undefined,
  oldPrimary: MediaCutSegment[],
  newPrimary: MediaCutSegment[],
  syncOffsetSec = 0,
): SplitScreenSegment[] | null | undefined {
  if (!splitTimeline || splitTimeline.length === 0) {
    return splitTimeline === null ? null : undefined
  }
  const oldMap = buildPrimaryTimelineMap(oldPrimary)
  const newMap = buildPrimaryTimelineMap(newPrimary)
  if (newMap.totalDurationSec < 0.2) return null

  const out: SplitScreenSegment[] = []
  for (const newSeg of newMap.segments) {
    // Find overlapping source intervals in oldPrimary to locate their old output intervals.
    for (const oldSeg of oldMap.segments) {
      const sStart = Math.max(newSeg.startSec, oldSeg.startSec)
      const sEnd = Math.min(newSeg.endSec, oldSeg.endSec)
      if (sEnd <= sStart + EPS) continue
      const oldOutStart = oldSeg.outStartSec + (sStart - oldSeg.startSec)
      const oldOutEnd = oldSeg.outStartSec + (sEnd - oldSeg.startSec)
      const newOutStart = newSeg.outStartSec + (sStart - newSeg.startSec)

      for (const b of splitTimeline) {
        const bVisStart = b.atStart + syncOffsetSec
        const bVisEnd = b.atEnd + syncOffsetSec
        const iStart = Math.max(oldOutStart, bVisStart)
        const iEnd = Math.min(oldOutEnd, bVisEnd)
        if (iEnd - iStart < 0.2 - EPS) continue
        const deltaIntoB = Math.max(0, iStart - bVisStart)
        const span = round3(iEnd - iStart)
        const baseSource = Math.max(0, b.sourceStartSec ?? 0)
        const nextSourceStart = round3(baseSource + deltaIntoB)
        const nextAtStart = round3(Math.max(0, newOutStart + (iStart - oldOutStart) - syncOffsetSec))
        const nextAtEnd = round3(nextAtStart + span)
        const prev = out[out.length - 1]
        if (
          prev &&
          prev.clipId === b.clipId &&
          Math.abs(prev.atEnd - nextAtStart) <= 0.04 &&
          Math.abs((prev.sourceStartSec ?? 0) + (prev.atEnd - prev.atStart) - nextSourceStart) <= 0.04
        ) {
          prev.atEnd = nextAtEnd
          if (b.sourceEndSec != null) {
            prev.sourceEndSec = round3(Math.min(b.sourceEndSec, (prev.sourceStartSec ?? 0) + (prev.atEnd - prev.atStart)))
          }
        } else {
          out.push({
            ...b,
            atStart: nextAtStart,
            atEnd: nextAtEnd,
            sourceStartSec: nextSourceStart,
            ...(b.sourceEndSec != null
              ? { sourceEndSec: round3(Math.min(b.sourceEndSec, nextSourceStart + span)) }
              : {}),
          })
        }
      }
    }
  }
  return out.length > 0 ? out.slice(0, 30) : null
}

export function needsCompositionPreviewForMotion(settings: {
  motionSegments?: MotionSegment[] | null
  reframe?: string | null
  facecam?: boolean
  facecamLayout?: unknown | null
  twoSpeakers?: boolean
  splitScreen?: {
    enabled?: boolean
    layout?: string
    loopSecondary?: boolean
    clips?: ReadonlyArray<{ mediaType?: string }>
  } | null
  sourcesReady?: boolean
}): boolean {
  if (!settings.motionSegments || settings.motionSegments.length === 0) return false
  if (settings.splitScreen?.enabled && settings.splitScreen.layout === "three_panel") return true
  if (
    settings.splitScreen?.enabled &&
    settings.splitScreen.layout !== "three_panel" &&
    settings.splitScreen.loopSecondary === true &&
    (settings.splitScreen.clips?.some((clip) => clip.mediaType !== "image") ?? true) &&
    (settings.sourcesReady ?? true)
  ) {
    return true
  }
  if (settings.facecam && !settings.facecamLayout) return true
  if (settings.twoSpeakers && !settings.facecamLayout && !settings.splitScreen?.enabled) return true
  if (
    !settings.facecamLayout &&
    !settings.splitScreen?.enabled &&
    (settings.reframe === "face_tracking" || settings.reframe === "blurred_fill")
  ) {
    return true
  }
  return false
}

/** Round seconds to centiseconds with IEEE round-half-to-even to match libass / Rust ASS emitter. */
export function roundCentisHalfEven(seconds: number): number {
  const scaled = Math.max(0, Number.isFinite(seconds) ? seconds : 0) * 100
  const floor = Math.floor(scaled)
  const frac = scaled - floor
  if (Math.abs(frac - 0.5) < 1e-9) {
    return floor % 2 === 0 ? floor : floor + 1
  }
  return Math.floor(scaled + 0.5)
}

export function normalizeCaptionEditText(raw: string): string | null {
  if (typeof raw !== "string") return null
  return normalizeEditorCaptionText(raw)
}

export function sanitizeCaptionCueEdits(
  raw: readonly CaptionCueEdit[] | null | undefined,
): CaptionCueEdit[] | null | undefined {
  if (raw === undefined) return undefined
  if (raw === null) return null
  const seen = new Set<string>()
  const clean: CaptionCueEdit[] = []
  for (const item of raw) {
    if (clean.length >= CAPTION_EDIT_MAX_COUNT) break
    if (!item || typeof item !== "object") continue
    const cueId = typeof item.cueId === "string" ? item.cueId.trim() : ""
    if (!NLE_ID_REGEX.test(cueId) || seen.has(cueId)) continue
    const entry: CaptionCueEdit = { cueId }
    let hasField = false
    if (typeof item.startSec === "number" && Number.isFinite(item.startSec) && item.startSec >= 0) {
      entry.startSec = round3(item.startSec)
      hasField = true
    }
    if (typeof item.endSec === "number" && Number.isFinite(item.endSec) && item.endSec > 0) {
      entry.endSec = round3(item.endSec)
      hasField = true
    }
    if (entry.startSec !== undefined && entry.endSec !== undefined && entry.endSec <= entry.startSec) {
      continue
    }
    if (typeof item.text === "string") {
      const normalized = normalizeCaptionEditText(item.text)
      if (!normalized) continue
      entry.text = normalized
      hasField = true
    }
    if (typeof item.hidden === "boolean") {
      entry.hidden = item.hidden
      hasField = true
    }
    if (!hasField) continue
    seen.add(cueId)
    clean.push(entry)
  }
  return clean.length > 0 ? clean : null
}

export function isIntervalCovered(
  startSec: number,
  endSec: number,
  coveredRanges: readonly MediaCutSegment[] | undefined,
): boolean {
  if (!coveredRanges || coveredRanges.length === 0) return false
  if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || endSec <= startSec) return false
  let cursor = startSec
  for (const range of coveredRanges) {
    if (range.endSec <= cursor + EPS) continue
    if (range.startSec > cursor + 0.05) return false
    cursor = Math.max(cursor, range.endSec)
    if (cursor >= endSec - 0.05) return true
  }
  return cursor >= endSec - 0.05
}

export function uncoveredPrimaryRanges(
  primarySegments: readonly MediaCutSegment[],
  coveredRanges: readonly MediaCutSegment[] | undefined,
): MediaCutSegment[] {
  if (!coveredRanges || coveredRanges.length === 0) {
    return primarySegments.map((s) => ({ startSec: s.startSec, endSec: s.endSec }))
  }
  const uncovered: MediaCutSegment[] = []
  for (const seg of primarySegments) {
    let cursor = seg.startSec
    for (const cov of coveredRanges) {
      if (cov.endSec <= cursor + EPS) continue
      if (cov.startSec >= seg.endSec - EPS) break
      if (cov.startSec > cursor + 0.05) {
        uncovered.push({ startSec: round3(cursor), endSec: round3(Math.min(seg.endSec, cov.startSec)) })
      }
      cursor = Math.max(cursor, cov.endSec)
      if (cursor >= seg.endSec - 0.05) break
    }
    if (cursor < seg.endSec - 0.05) {
      uncovered.push({ startSec: round3(cursor), endSec: round3(seg.endSec) })
    }
  }
  return uncovered
}

export type ProjectedCaptionWord = {
  text: string
  outStartSec: number
  outEndSec: number
  csStart: number
  csEnd: number
}

export type ProjectedCaptionInstance = {
  instanceId: string
  cueId: string
  primaryCutIndex: number
  sourceStartSec: number
  sourceEndSec: number
  outStartSec: number
  outEndSec: number
  outStartFrame: number
  outEndFrame: number
  text: string
  words: ProjectedCaptionWord[]
  hidden: boolean
  edited: boolean
  covered: boolean
}

function buildEffectiveSourceWords(
  cue: EditorSourceCaptionCue,
  edit: CaptionCueEdit | undefined,
  effStart: number,
  effEnd: number,
  effText: string,
): EditorCaptionWord[] {
  const dur = Math.max(1 / TIMELINE_FPS, effEnd - effStart)
  const origNorm = normalizeCaptionEditText(cue.text) ?? cue.text
  const effNorm =
    edit?.text !== undefined
      ? (normalizeCaptionEditText(edit.text) ?? origNorm)
      : origNorm
  const textChanged = edit?.text !== undefined && effNorm !== origNorm
  if (!textChanged && cue.words && cue.words.length > 0) {
    const origDur = Math.max(EPS, cue.endSec - cue.startSec)
    return cue.words
      .map((w) => {
        const u0 = Math.min(1, Math.max(0, (w.startSec - cue.startSec) / origDur))
        const u1 = Math.min(1, Math.max(u0, (w.endSec - cue.startSec) / origDur))
        return {
          text: w.text,
          startSec: effStart + u0 * dur,
          endSec: effStart + u1 * dur,
        }
      })
      .filter((w) => w.endSec > w.startSec + EPS)
  }
  const tokens = effText.split(/\s+/u).filter(Boolean)
  if (tokens.length === 0) return []
  const step = dur / tokens.length
  return tokens.map((token, idx) => ({
    text: token,
    startSec: effStart + idx * step,
    endSec: idx === tokens.length - 1 ? effEnd : effStart + (idx + 1) * step,
  }))
}

export function projectCaptionInstances(
  captionSource: EditorCaptionSource | null | undefined,
  captionCueEdits: readonly CaptionCueEdit[] | null | undefined,
  primarySegments: MediaCutSegment[],
  includeHidden = false,
): ProjectedCaptionInstance[] {
  if (!captionSource || captionSource.cues.length === 0 || primarySegments.length === 0) {
    return []
  }
  const editMap = new Map<string, CaptionCueEdit>()
  for (const edit of captionCueEdits ?? []) {
    editMap.set(edit.cueId, edit)
  }
  const timeline = buildPrimaryTimelineMap(primarySegments)
  const instances: ProjectedCaptionInstance[] = []

  for (const cue of captionSource.cues) {
    const edit = editMap.get(cue.id)
    const hidden = Boolean(edit?.hidden)
    if (hidden && !includeHidden) continue
    const effStart = edit?.startSec ?? cue.startSec
    const effEnd = edit?.endSec ?? cue.endSec
    if (effEnd <= effStart + EPS) continue
    const effText = (edit?.text !== undefined ? normalizeCaptionEditText(edit.text) : null) ?? cue.text
    const sourceWords = buildEffectiveSourceWords(cue, edit, effStart, effEnd, effText)
    const covered = isIntervalCovered(effStart, effEnd, captionSource.coveredRanges)

    for (const seg of timeline.segments) {
      const legalSrcEnd = Math.min(seg.endSec, seg.startSec + seg.frames / TIMELINE_FPS)
      const clipStart = Math.max(effStart, seg.startSec)
      const clipEnd = Math.min(effEnd, legalSrcEnd)
      if (clipEnd <= clipStart + EPS) continue

      // Map clipped source interval to output seconds at 1x speed, clamped within the segment's canonical 30fps output span.
      const outStartSec = Math.min(
        seg.outEndSec,
        seg.outStartSec + Math.max(0, clipStart - seg.startSec),
      )
      const outEndSec = Math.min(
        seg.outEndSec,
        seg.outStartSec + Math.max(0, clipEnd - seg.startSec),
      )
      if (outEndSec <= outStartSec + 1e-4) continue

      const rawClipped: Array<{ text: string; start: number; end: number }> = []
      for (const word of sourceWords) {
        const ws = Math.max(clipStart, word.startSec)
        const we = Math.min(clipEnd, word.endSec)
        if (we <= ws + EPS) continue
        rawClipped.push({
          text: word.text,
          start: Math.min(seg.outEndSec, seg.outStartSec + (ws - seg.startSec)),
          end: Math.min(seg.outEndSec, seg.outStartSec + (we - seg.startSec)),
        })
      }

      const projectedWords: ProjectedCaptionWord[] = []
      for (let i = 0; i < rawClipped.length; i++) {
        const cur = rawClipped[i]
        const prevEnd = projectedWords.length > 0
          ? projectedWords[projectedWords.length - 1].outEndSec
          : seg.outStartSec
        const wOutStart = Math.max(prevEnd, cur.start)
        const maxEnd = i + 1 < rawClipped.length
          ? Math.min(seg.outEndSec, rawClipped[i + 1].start)
          : seg.outEndSec
        const csStart = roundCentisHalfEven(wOutStart)
        let wOutEnd = cur.end
        if (roundCentisHalfEven(wOutEnd) <= csStart) {
          wOutEnd = Math.min(maxEnd, (csStart + 1) / 100)
        } else {
          wOutEnd = Math.min(maxEnd, wOutEnd)
        }
        const csEnd = roundCentisHalfEven(wOutEnd)
        if (csEnd > csStart) {
          projectedWords.push({
            text: cur.text,
            outStartSec: round6(wOutStart),
            outEndSec: round6(wOutEnd),
            csStart,
            csEnd,
          })
        }
      }

      const displayText =
        projectedWords.length > 0
          ? projectedWords.map((w) => w.text).join(" ")
          : effText

      const outStartFrame = Math.max(seg.outStartFrame, Math.floor(outStartSec * TIMELINE_FPS + 1e-5))
      const outEndFrame = Math.min(
        seg.outEndFrame,
        Math.max(outStartFrame + 1, Math.round(outEndSec * TIMELINE_FPS)),
      )

      instances.push({
        instanceId: `${cue.id}:${seg.index}`,
        cueId: cue.id,
        primaryCutIndex: seg.index,
        sourceStartSec: round3(clipStart),
        sourceEndSec: round3(clipEnd),
        outStartSec: round3(outStartSec),
        outEndSec: round3(outEndSec),
        outStartFrame,
        outEndFrame,
        text: displayText,
        words: projectedWords,
        hidden,
        edited: Boolean(edit),
        covered,
      })
    }
  }

  instances.sort((a, b) => a.outStartSec - b.outStartSec || a.primaryCutIndex - b.primaryCutIndex)
  return instances
}

export type ActiveCaptionRenderPlan = {
  instanceId: string
  cueId: string
  text: string
  words: string[]
  activeWordIndex: number
}

/** Resolves the exact active caption dialogue & highlighted word at an integer 30fps output frame. */
export function resolveActiveCaptionAtFrame(
  instances: readonly ProjectedCaptionInstance[],
  outputFrame: number,
): ActiveCaptionRenderPlan | null {
  if (instances.length === 0) return null
  const cs = roundCentisHalfEven(Math.max(0, outputFrame) / TIMELINE_FPS)
  for (const inst of instances) {
    if (inst.hidden || inst.words.length === 0) continue
    for (let i = 0; i < inst.words.length; i++) {
      const w = inst.words[i]
      if (cs >= w.csStart && cs < w.csEnd) {
        return {
          instanceId: inst.instanceId,
          cueId: inst.cueId,
          text: inst.text,
          words: inst.words.map((item) => item.text),
          activeWordIndex: i,
        }
      }
    }
  }
  return null
}

export function getEditableCueBounds(
  cueId: string,
  primaryCutIndex: number,
  captionSource: EditorCaptionSource,
  edits: readonly CaptionCueEdit[] | null | undefined,
  primarySegments: MediaCutSegment[],
): { minSourceSec: number; maxSourceSec: number; cutOutStartSec: number; cutStartSec: number; cutEndSec: number } | null {
  const cueIdx = captionSource.cues.findIndex((c) => c.id === cueId)
  const seg = primarySegments[primaryCutIndex]
  if (cueIdx < 0 || !seg) return null
  const editMap = new Map((edits ?? []).map((e) => [e.cueId, e]))
  const prevCue = cueIdx > 0 ? captionSource.cues[cueIdx - 1] : null
  const nextCue = cueIdx + 1 < captionSource.cues.length ? captionSource.cues[cueIdx + 1] : null
  const prevEnd = prevCue ? (editMap.get(prevCue.id)?.endSec ?? prevCue.endSec) : 0
  const nextStart = nextCue ? (editMap.get(nextCue.id)?.startSec ?? nextCue.startSec) : Infinity
  const timeline = buildPrimaryTimelineMap(primarySegments)
  const mappedSeg = timeline.segments[primaryCutIndex]
  return {
    minSourceSec: round3(Math.max(seg.startSec, prevEnd)),
    maxSourceSec: round3(Math.min(seg.endSec, nextStart)),
    cutOutStartSec: mappedSeg ? mappedSeg.outStartSec : 0,
    cutStartSec: seg.startSec,
    cutEndSec: seg.endSec,
  }
}

export function applyCaptionCueEdit(
  currentEdits: readonly CaptionCueEdit[] | null | undefined,
  cue: EditorSourceCaptionCue,
  patch: Partial<Omit<CaptionCueEdit, "cueId">>,
): CaptionCueEdit[] | null {
  const existing = (currentEdits ?? []).find((e) => e.cueId === cue.id)
  const merged: CaptionCueEdit = {
    cueId: cue.id,
    ...(existing ?? {}),
    ...patch,
  }
  // Remove redundant fields that match baseline so clear/revert collapses cleanly.
  if (merged.startSec !== undefined && Math.abs(merged.startSec - cue.startSec) <= 0.001) {
    delete merged.startSec
  }
  if (merged.endSec !== undefined && Math.abs(merged.endSec - cue.endSec) <= 0.001) {
    delete merged.endSec
  }
  if (merged.text !== undefined && merged.text === cue.text) {
    delete merged.text
  }
  if (merged.hidden === false) {
    delete merged.hidden
  }
  const hasChange =
    merged.startSec !== undefined ||
    merged.endSec !== undefined ||
    merged.text !== undefined ||
    merged.hidden === true

  const rest = (currentEdits ?? []).filter((e) => e.cueId !== cue.id)
  const next = hasChange ? [...rest, merged] : rest
  return next.length > 0 ? next : null
}

export function computeTimelineGeometry(
  viewportWidth: number,
  zoom: number,
  totalFrames: number,
): { contentWidth: number; pxPerFrame: number; pxPerSecond: number } {
  const safeV = Math.max(1, Number.isFinite(viewportWidth) ? viewportWidth : 1)
  const safeZoom = Math.max(1, Number.isFinite(zoom) ? zoom : 1)
  const safeFrames = Math.max(TIMELINE_MIN_FRAMES, Math.round(totalFrames))
  const contentWidth = Math.max(safeV, Math.round(safeV * safeZoom))
  const pxPerFrame = contentWidth / safeFrames
  return {
    contentWidth,
    pxPerFrame,
    pxPerSecond: pxPerFrame * TIMELINE_FPS,
  }
}

export type RulerTick = {
  timeSec: number
  leftPx: number
  label: string
  isTerminal?: boolean
}

const RULER_STEPS_SEC = [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1200]

export function formatRulerTickLabel(seconds: number, subsecond: boolean): string {
  if (!subsecond) return formatTimelineClock(seconds)
  const safe = Math.max(0, seconds)
  const mins = Math.floor(safe / 60)
  const rem = safe - mins * 60
  const ss = Math.floor(rem)
  const tenths = Math.round((rem - ss) * 10)
  if (tenths === 10) {
    return `${String(mins).padStart(2, "0")}:${String(ss + 1).padStart(2, "0")}.0`
  }
  return `${String(mins).padStart(2, "0")}:${String(ss).padStart(2, "0")}.${tenths}`
}

export function computeAdaptiveRulerTicks(
  totalDurationSec: number,
  contentWidthPx: number,
  minSpacingPx = 72,
): RulerTick[] {
  const dur = Math.max(1 / TIMELINE_FPS, Number.isFinite(totalDurationSec) ? totalDurationSec : 1)
  const width = Math.max(1, contentWidthPx)
  const pxPerSec = width / dur

  let stepSec = RULER_STEPS_SEC[RULER_STEPS_SEC.length - 1]
  for (const candidate of RULER_STEPS_SEC) {
    if (candidate * pxPerSec >= minSpacingPx) {
      stepSec = candidate
      break
    }
  }
  const subsecond = stepSec < 1
  const ticks: RulerTick[] = [
    { timeSec: 0, leftPx: 0, label: formatRulerTickLabel(0, subsecond) },
  ]

  const terminalCollisionPx = 56
  for (let i = 1; i * stepSec < dur - 1e-4; i++) {
    const t = round3(i * stepSec)
    const leftPx = (t / dur) * width
    if (width - leftPx < terminalCollisionPx) continue
    ticks.push({
      timeSec: t,
      leftPx,
      label: formatRulerTickLabel(t, subsecond),
    })
  }
  if (width >= terminalCollisionPx) {
    ticks.push({
      timeSec: dur,
      leftPx: width,
      label: formatRulerTickLabel(dur, subsecond),
      isTerminal: true,
    })
  }
  return ticks
}

export function computeAnchoredScrollLeft(input: {
  oldScrollLeft: number
  oldContentWidth: number
  newContentWidth: number
  viewportWidth: number
  anchorFraction: number
}): number {
  const frac = Math.min(1, Math.max(0, Number.isFinite(input.anchorFraction) ? input.anchorFraction : 0))
  const oldPos = frac * input.oldContentWidth
  const anchorViewportX = oldPos - input.oldScrollLeft
  const newPos = frac * input.newContentWidth
  const maxScroll = Math.max(0, input.newContentWidth - input.viewportWidth)
  return Math.round(Math.max(0, Math.min(maxScroll, newPos - anchorViewportX)))
}

export function computePlaybackFollowScrollLeft(input: {
  playheadX: number
  scrollLeft: number
  viewportWidth: number
  contentWidth: number
}): number | null {
  const { playheadX, scrollLeft, viewportWidth, contentWidth } = input
  if (viewportWidth <= 0 || contentWidth <= viewportWidth) return null
  const leftBand = scrollLeft + viewportWidth * 0.15
  const rightBand = scrollLeft + viewportWidth * 0.85
  if (playheadX >= leftBand && playheadX <= rightBand) return null
  const maxScroll = Math.max(0, contentWidth - viewportWidth)
  return Math.round(Math.max(0, Math.min(maxScroll, playheadX - viewportWidth * 0.35)))
}

export function chooseFilmstripTier(pxPerSourceSecond: number): FilmstripTier {
  const required = pxPerSourceSecond / 96
  for (const tier of FILMSTRIP_TIERS) {
    if (tier >= required) return tier
  }
  return 4
}

export function computeFilmstripCellPosition(
  localTimeSec: number,
  tier: FilmstripTier,
  durationSec: number,
): { page: number; cellIndex: number; col: number; row: number } {
  const maxTime = Math.max(0, durationSec - 0.001)
  const clamped = Math.max(0, Math.min(maxTime, Number.isFinite(localTimeSec) ? localTimeSec : 0))
  const maxSampleIndex = Math.max(0, Math.floor(maxTime * tier + 1e-6))
  const sampleIndex = Math.min(maxSampleIndex, Math.max(0, Math.round(clamped * tier)))
  const page = Math.floor(sampleIndex / FILMSTRIP_CELLS_PER_PAGE)
  const cellIndex = sampleIndex % FILMSTRIP_CELLS_PER_PAGE
  return {
    page,
    cellIndex,
    col: cellIndex % FILMSTRIP_COLS,
    row: Math.floor(cellIndex / FILMSTRIP_COLS),
  }
}

export type EditorHistorySnapshot = {
  start: number
  end: number
  primarySegments: MediaCutSegment[] | null | undefined
  splitTimeline: SplitScreenSegment[] | null | undefined
  splitParts?: SplitPart[] | null | undefined
  captionCueEdits: CaptionCueEdit[] | null | undefined
  motionSegments: MotionSegment[] | null | undefined
  selectedTrack: "primary" | "secondary"
  selectedSegmentIndex: number
  selectedCueId: string | null
  selectedMotionId: string | null
  cursor: number
}

export type EditorHistoryState = {
  past: EditorHistorySnapshot[]
  future: EditorHistorySnapshot[]
}

export const EMPTY_EDITOR_HISTORY: EditorHistoryState = { past: [], future: [] }

function historyDataEqual(a: EditorHistorySnapshot, b: EditorHistorySnapshot): boolean {
  return (
    a.start === b.start &&
    a.end === b.end &&
    JSON.stringify(a.primarySegments ?? null) === JSON.stringify(b.primarySegments ?? null) &&
    JSON.stringify(a.splitTimeline ?? null) === JSON.stringify(b.splitTimeline ?? null) &&
    JSON.stringify(a.splitParts ?? null) === JSON.stringify(b.splitParts ?? null) &&
    JSON.stringify(a.captionCueEdits ?? null) === JSON.stringify(b.captionCueEdits ?? null) &&
    JSON.stringify(a.motionSegments ?? null) === JSON.stringify(b.motionSegments ?? null)
  )
}

export function pushHistorySnapshot(
  state: EditorHistoryState,
  before: EditorHistorySnapshot,
  after?: EditorHistorySnapshot,
): EditorHistoryState {
  if (after && historyDataEqual(before, after)) {
    return state
  }
  return {
    past: [...state.past.slice(-(MAX_EDITOR_HISTORY - 1)), before],
    future: [],
  }
}

export function undoHistory(
  state: EditorHistoryState,
  current: EditorHistorySnapshot,
): { nextState: EditorHistoryState; restored: EditorHistorySnapshot } | null {
  if (state.past.length === 0) return null
  const restored = state.past[state.past.length - 1]
  return {
    restored,
    nextState: {
      past: state.past.slice(0, -1),
      future: [current, ...state.future].slice(0, MAX_EDITOR_HISTORY),
    },
  }
}

export function redoHistory(
  state: EditorHistoryState,
  current: EditorHistorySnapshot,
): { nextState: EditorHistoryState; restored: EditorHistorySnapshot } | null {
  if (state.future.length === 0) return null
  const restored = state.future[0]
  return {
    restored,
    nextState: {
      past: [...state.past.slice(-(MAX_EDITOR_HISTORY - 1)), current],
      future: state.future.slice(1),
    },
  }
}
