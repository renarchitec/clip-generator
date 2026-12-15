import { primarySegmentFrames } from "./editor-nle.ts"
import type { SecondarySourcePreview } from "./clip-editor.ts"
import { isValidClipSource } from "./review-image.ts"
import type { SplitPart } from "@clipper/shared"
import {
  clampSplitSyncOffset,
  type MediaCutSegment,
  type SplitScreenClipSource,
  type SplitScreenConfig,
  type SplitScreenSegment,
  type ThreePanelImages,
} from "./split-screen.ts"
import { formatTimeInput, parseTimeInput } from "./time-input.ts"

export const MIN_SEGMENT_SEC = 0.2
export const MAX_SEGMENTS = 30
export const MANUAL_MAX_STITCHED_SEC = 1800
const MIN_SOURCE_SPAN_SEC = 0.05
const DEFAULT_IMAGE_SEGMENT_SEC = 5
const EPS = 1e-6
const FRAME_SEC = 1 / 30

function effectiveClipDuration(
  clip: SplitScreenClipSource,
  knownDurations?: Record<string, number> | null,
): number | null {
  const startSec =
    typeof clip.startSec === "number" && Number.isFinite(clip.startSec) && clip.startSec > 0
      ? clip.startSec
      : 0
  if (
    typeof clip.endSec === "number" &&
    Number.isFinite(clip.endSec) &&
    clip.endSec > startSec
  ) {
    return clip.endSec - startSec
  }
  if (
    typeof clip.durationSec === "number" &&
    Number.isFinite(clip.durationSec) &&
    clip.durationSec > 0
  ) {
    const remaining = clip.durationSec - startSec
    return remaining > 0 ? remaining : clip.durationSec
  }
  const known = knownDurations?.[clip.id]
  if (typeof known === "number" && Number.isFinite(known) && known > 0) {
    return known
  }
  if (clip.mediaType === "image") {
    return DEFAULT_IMAGE_SEGMENT_SEC
  }
  return null
}

export function roundFramesHalfAwayFromZero(seconds: number): number {
  if (!Number.isFinite(seconds) || seconds === 0) return 0
  const sign = seconds < 0 ? -1 : 1
  return sign * Math.floor(Math.abs(seconds) * 30 + 0.5)
}

export function hasSecondarySourceEnd(start: number, end?: number): end is number {
  return end !== undefined && Number.isFinite(end) && end > start + MIN_SOURCE_SPAN_SEC
}

export function primarySegmentDuration(segment: MediaCutSegment, _stitched = true): number {
  return primarySegmentFrames(segment) / 30
}

const round3 = (n: number) => {
  const rounded = Math.round(n * 1000) / 1000
  return Object.is(rounded, -0) ? 0 : rounded
}

// Preview must never synthesize a playable span from a missing or invalid cut.
export function reviewPreviewSegments(range: {
  start: number
  end: number
  primarySegments?: MediaCutSegment[] | null
}): MediaCutSegment[] | null {
  const segments = range.primarySegments?.length
    ? range.primarySegments
    : [{ startSec: range.start, endSec: range.end }]
  return segments.every(({ startSec, endSec }, index) =>
    Number.isFinite(startSec) && Number.isFinite(endSec) && startSec >= 0 && endSec > startSec &&
    (!index || startSec >= segments[index - 1].endSec),
  ) ? segments : null
}

export function resolvePrimarySegments(
  start: number,
  end: number,
  primarySegments?: MediaCutSegment[] | null,
): MediaCutSegment[] {
  if (Array.isArray(primarySegments) && primarySegments.length > 0) {
    const sorted = primarySegments
      .filter(
        (seg) =>
          seg &&
          Number.isFinite(seg.startSec) &&
          Number.isFinite(seg.endSec) &&
          seg.startSec >= 0 &&
          seg.endSec - seg.startSec >= MIN_SEGMENT_SEC - EPS,
      )
      .map((seg) => ({
        startSec: round3(Math.max(0, seg.startSec)),
        endSec: round3(seg.endSec),
      }))
      .sort((a, b) => a.startSec - b.startSec)

    const clean: MediaCutSegment[] = []
    for (const seg of sorted) {
      if (clean.length >= MAX_SEGMENTS) break
      const prevEnd = clean.length > 0 ? clean[clean.length - 1].endSec : 0
      const startSec = round3(Math.max(prevEnd, seg.startSec))
      if (seg.endSec - startSec < MIN_SEGMENT_SEC - EPS) continue
      clean.push({ startSec, endSec: seg.endSec })
    }
    if (clean.length > 0) return clean
  }

  const safeStart = Number.isFinite(start) ? round3(Math.max(0, start)) : 0
  const safeEnd =
    Number.isFinite(end) && end > safeStart
      ? round3(end)
      : round3(safeStart + MIN_SEGMENT_SEC)
  return [{ startSec: safeStart, endSec: safeEnd }]
}

export function primaryOutputDuration(segments: MediaCutSegment[]): number {
  const totalFrames = segments.reduce((total, seg) => total + primarySegmentFrames(seg), 0)
  return totalFrames / 30
}

export interface PrimaryOutputToSourceResult {
  sourceTime: number
  segmentIndex: number
  segmentEndSource: number
  ended: boolean
}

export function primaryOutputToSource(
  segments: MediaCutSegment[],
  outTime: number,
): PrimaryOutputToSourceResult {
  if (segments.length === 0) {
    return { sourceTime: 0, segmentIndex: 0, segmentEndSource: 0, ended: true }
  }
  const t = Number.isFinite(outTime) ? Math.max(0, outTime) : 0
  let cursor = 0
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]
    const dur = primarySegmentDuration(seg, true)
    if (t < cursor + dur - EPS) {
      const local = Math.min(dur, Math.max(0, t - cursor))
      const maxLegal = Math.max(seg.startSec, seg.endSec - 1e-4)
      return {
        sourceTime: round3(Math.min(maxLegal, seg.startSec + local)),
        segmentIndex: i,
        segmentEndSource: seg.endSec,
        ended: false,
      }
    }
    cursor += dur
  }
  const last = segments[segments.length - 1]
  return {
    sourceTime: last.endSec,
    segmentIndex: segments.length - 1,
    segmentEndSource: last.endSec,
    ended: true,
  }
}

export interface PrimarySourceToOutputResult {
  outTime: number
  segmentIndex: number
  inGap: boolean
  nextSegmentStartSource: number | null
  ended: boolean
}

export function primarySourceToOutput(
  segments: MediaCutSegment[],
  sourceTime: number,
): PrimarySourceToOutputResult {
  if (segments.length === 0) {
    return {
      outTime: 0,
      segmentIndex: 0,
      inGap: false,
      nextSegmentStartSource: null,
      ended: true,
    }
  }
  const t = Number.isFinite(sourceTime) ? sourceTime : segments[0].startSec
  if (t < segments[0].startSec - EPS) {
    return {
      outTime: 0,
      segmentIndex: 0,
      inGap: true,
      nextSegmentStartSource: segments[0].startSec,
      ended: false,
    }
  }
  let outCursor = 0
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]
    const frames = primarySegmentFrames(seg)
    const dur = frames / 30
    const isLast = i === segments.length - 1
    if (t < seg.endSec - EPS || (isLast && t <= seg.endSec + EPS)) {
      if (isLast && t >= seg.endSec - EPS) {
        return {
          outTime: round3(outCursor + dur),
          segmentIndex: i,
          inGap: false,
          nextSegmentStartSource: null,
          ended: true,
        }
      }
      const local = Math.min(Math.max(0, dur - 1e-4), Math.max(0, t - seg.startSec))
      return {
        outTime: round3(outCursor + local),
        segmentIndex: i,
        inGap: false,
        nextSegmentStartSource: isLast ? null : segments[i + 1].startSec,
        ended: false,
      }
    }
    outCursor += dur
    if (!isLast && t < segments[i + 1].startSec - EPS) {
      return {
        outTime: round3(outCursor),
        segmentIndex: i + 1,
        inGap: true,
        nextSegmentStartSource: segments[i + 1].startSec,
        ended: false,
      }
    }
  }
  return {
    outTime: round3(outCursor),
    segmentIndex: segments.length - 1,
    inGap: false,
    nextSegmentStartSource: null,
    ended: true,
  }
}

export interface ResolveSecondarySegmentsOptions {
  loopSecondary?: boolean | null
  knownDurations?: Record<string, number> | null
}

export function resolveSecondarySegments(
  splitTimeline: SplitScreenSegment[] | null | undefined,
  clips: SplitScreenClipSource[],
  clipDuration: number,
  options?: ResolveSecondarySegmentsOptions,
): SplitScreenSegment[] {
  const dur = Math.max(
    MIN_SEGMENT_SEC,
    Number.isFinite(clipDuration) && clipDuration > 0
      ? round3(clipDuration)
      : MIN_SEGMENT_SEC,
  )
  const clipIds = new Set(clips.map((c) => c.id))
  const loopActive = Boolean(
    options?.loopSecondary && clips.some((c) => c.mediaType !== "image"),
  )

  if (Array.isArray(splitTimeline) && splitTimeline.length > 0) {
    const sorted = splitTimeline
      .filter(
        (seg) =>
          seg &&
          clipIds.has(seg.clipId) &&
          Number.isFinite(seg.atStart) &&
          Number.isFinite(seg.atEnd) &&
          seg.atStart >= 0 &&
          seg.atEnd - seg.atStart >= MIN_SEGMENT_SEC - EPS,
      )
      .sort((a, b) => a.atStart - b.atStart)

    const clean: SplitScreenSegment[] = []
    if (loopActive) {
      let cursor = 0
      for (const seg of sorted) {
        if (clean.length >= MAX_SEGMENTS) break
        const span = round3(seg.atEnd - seg.atStart)
        if (span < MIN_SEGMENT_SEC - EPS) continue
        const atStart = cursor
        const atEnd = round3(cursor + span)
        cursor = atEnd
        const sourceStartSec = Math.max(0, Number.isFinite(seg.sourceStartSec) ? seg.sourceStartSec! : 0)
        const sourceEndSec = hasSecondarySourceEnd(sourceStartSec, seg.sourceEndSec) ? seg.sourceEndSec : undefined
        clean.push({
          atStart,
          atEnd,
          clipId: seg.clipId,
          sourceStartSec,
          ...(sourceEndSec !== undefined ? { sourceEndSec } : {}),
          ...(seg.reason ? { reason: seg.reason } : {}),
        })
      }
      if (clean.length > 0) return clean
    } else {
      for (const seg of sorted) {
        if (clean.length >= MAX_SEGMENTS) break
        const prevEnd = clean.length > 0 ? clean[clean.length - 1].atEnd : 0
        const atStart = round3(Math.max(prevEnd, seg.atStart))
        const atEnd = round3(seg.atEnd)
        if (atEnd - atStart < MIN_SEGMENT_SEC - EPS) continue
        const sourceStartSec = Math.max(0, Number.isFinite(seg.sourceStartSec) ? seg.sourceStartSec! : 0)
        const sourceEndSec = hasSecondarySourceEnd(sourceStartSec, seg.sourceEndSec) ? seg.sourceEndSec : undefined
        clean.push({
          atStart,
          atEnd,
          clipId: seg.clipId,
          sourceStartSec,
          ...(sourceEndSec !== undefined ? { sourceEndSec } : {}),
          ...(seg.reason ? { reason: seg.reason } : {}),
        })
      }
      if (clean.length > 0) return clean
    }
  }

  const validClips = clips.filter((c) => isValidClipSource(c))
  const fallbackClips = validClips.length > 0 ? validClips : clips
  if (fallbackClips.length === 0) return []
  if (!loopActive && fallbackClips.length === 1) {
    return [{ atStart: 0, atEnd: dur, clipId: fallbackClips[0].id, sourceStartSec: 0 }]
  }

  // Mirror Rust build_sequential_timeline / build_single_pass_timeline.
  const durations = fallbackClips.map((c) =>
    effectiveClipDuration(c, loopActive ? options?.knownDurations : undefined),
  )
  const allDurationsKnown = durations.every((d): d is number => d !== null && d > 0)
  const totalKnownDur = allDurationsKnown
    ? durations.reduce((sum, d) => sum + d, 0)
    : Infinity

  if (allDurationsKnown && totalKnownDur <= dur + EPS) {
    if (loopActive) {
      const singlePass: SplitScreenSegment[] = []
      let cursor = 0
      for (let i = 0; i < fallbackClips.length && singlePass.length < MAX_SEGMENTS; i++) {
        const span = Math.max(FRAME_SEC, durations[i])
        const nextEnd = round3(Math.min(dur, cursor + span))
        if (nextEnd <= cursor + EPS) continue
        singlePass.push({
          atStart: cursor,
          atEnd: nextEnd,
          clipId: fallbackClips[i].id,
          sourceStartSec: 0,
        })
        cursor = nextEnd
      }
      if (singlePass.length > 0) return singlePass
    } else {
      const cycled: SplitScreenSegment[] = []
      let cursor = 0
      let idx = 0
      while (cursor < dur - EPS && cycled.length < MAX_SEGMENTS) {
        const clipIdx = idx % fallbackClips.length
        const span = Math.max(FRAME_SEC, durations[clipIdx])
        const nextEnd =
          cycled.length === MAX_SEGMENTS - 1 ? dur : round3(Math.min(dur, cursor + span))
        if (nextEnd - cursor < MIN_SEGMENT_SEC - EPS) {
          if (cycled.length > 0) {
            cycled[cycled.length - 1] = { ...cycled[cycled.length - 1], atEnd: dur }
          }
          break
        }
        cycled.push({
          atStart: cursor,
          atEnd: nextEnd,
          clipId: fallbackClips[clipIdx].id,
          sourceStartSec: 0,
        })
        cursor = nextEnd
        idx += 1
      }
      if (cycled.length > 0) return cycled
    }
  }

  const maxSlots = Math.max(
    1,
    Math.min(fallbackClips.length, MAX_SEGMENTS, Math.floor(dur / MIN_SEGMENT_SEC)),
  )
  const chosen = fallbackClips.slice(0, maxSlots)
  const sequential: SplitScreenSegment[] = []
  for (let i = 0; i < chosen.length; i++) {
    const atStart = i === 0 ? 0 : sequential[i - 1].atEnd
    const atEnd = i === chosen.length - 1 ? dur : round3((dur * (i + 1)) / chosen.length)
    if (atEnd - atStart < MIN_SEGMENT_SEC - EPS) continue
    sequential.push({
      atStart,
      atEnd,
      clipId: chosen[i].id,
      sourceStartSec: 0,
    })
  }
  if (sequential.length > 0) return sequential
  return [{ atStart: 0, atEnd: dur, clipId: fallbackClips[0].id, sourceStartSec: 0 }]
}

/**
 * Keeps explicit B plans untouched across primary edits, carries inherited GET plans before a trim
 * drops them, and freezes duration-sensitive implicit plans (multi-source, loop, or negative offset)
 * on the first real primary duration change.
 */
export function preserveSplitTimelineOnPrimaryEdit(input: {
  rawSplitTimeline: SplitScreenSegment[] | null | undefined
  effectiveSplitTimeline?: SplitScreenSegment[] | null
  resolvedSecondary: SplitScreenSegment[]
  clips: SplitScreenClipSource[]
  prevDurationSec: number
  nextDurationSec: number
  loopSecondary?: boolean
  syncOffsetSec?: number | null
  trimChanged?: boolean
}): SplitScreenSegment[] | null | undefined {
  const { rawSplitTimeline, effectiveSplitTimeline, resolvedSecondary } = input
  if (rawSplitTimeline === null || Array.isArray(rawSplitTimeline)) {
    return rawSplitTimeline
  }
  if (
    input.trimChanged &&
    Array.isArray(effectiveSplitTimeline) &&
    effectiveSplitTimeline.length > 0
  ) {
    return effectiveSplitTimeline.map((seg) => ({ ...seg }))
  }
  if (Math.abs(input.nextDurationSec - input.prevDurationSec) <= 1e-4) {
    return rawSplitTimeline
  }
  const validClips = input.clips.filter((c) => isValidClipSource(c))
  const activeClips = validClips.length > 0 ? validClips : input.clips
  const loopActive = Boolean(
    input.loopSecondary && activeClips.some((c) => c.mediaType !== "image"),
  )
  const sync = clampSplitSyncOffset(input.syncOffsetSec)
  const durationSensitive = activeClips.length > 1 || loopActive || sync < 0
  if (!durationSensitive || resolvedSecondary.length === 0) {
    return rawSplitTimeline
  }
  return resolvedSecondary.map((seg) => ({ ...seg }))
}

export interface SecondaryTrackPreviewInput {
  outTimeSec: number
  clipDurationSec: number
  segments?: SplitScreenSegment[] | null
  clips: SplitScreenClipSource[]
  syncOffsetSec?: number | null
  loopSecondary?: boolean | null
  secondarySources?: Record<string, SecondarySourcePreview> | null
  secondaryDurations?: Record<string, number> | null
}

export interface SecondaryTrackPreviewTime {
  clipId: string | null
  segmentIndex: number
  elementTime: number
  state: "waiting" | "playing" | "ended"
  waitRemainingSec: number
  cycleIndex?: number
}

interface LoopCycleSlice {
  segmentIndex: number
  clipId: string
  sourceStart: number
  frames: number
  prefixStart: number
  prefixEnd: number
}

/** Mirrors Rust shifted_broll_spans + render_broll_track for multi-segment secondary preview sync. */
export function computeSecondaryTrackPreviewTime(
  input: SecondaryTrackPreviewInput,
): SecondaryTrackPreviewTime {
  const clipDur = Number.isFinite(input.clipDurationSec) && input.clipDurationSec > 0
    ? input.clipDurationSec
    : MIN_SEGMENT_SEC
  const requestedTime = Number.isFinite(input.outTimeSec) ? Math.max(0, input.outTimeSec) : 0
  const outputEnded = requestedTime >= clipDur
  const outTime = outputEnded ? Math.max(0, clipDur - FRAME_SEC) : requestedTime
  const sync = clampSplitSyncOffset(input.syncOffsetSec)
  const loopRequested = Boolean(
    input.loopSecondary && input.clips.some((c) => c.mediaType !== "image"),
  )
  const segs = resolveSecondarySegments(input.segments, input.clips, clipDur, {
    loopSecondary: loopRequested,
  })
  if (segs.length === 0) {
    return {
      clipId: null,
      segmentIndex: 0,
      elementTime: 0,
      state: "ended",
      waitRemainingSec: 0,
      ...(loopRequested ? { cycleIndex: 0 } : {}),
    }
  }

  const resolveMedia = (clipId: string) => {
    const clip = input.clips.find((c) => c.id === clipId)
    const source = input.secondarySources?.[clipId]
    const baseStart =
      typeof clip?.startSec === "number" && Number.isFinite(clip.startSec)
        ? Math.max(0, clip.startSec)
        : 0
    // Upload and clip routes serve the full file even when the clip has a trim start.
    const timelineOffset =
      clip?.kind !== "upload" &&
      clip?.kind !== "clip" &&
      typeof source?.timelineOffset === "number" &&
      Number.isFinite(source.timelineOffset)
        ? Math.max(0, source.timelineOffset)
        : 0
    const loadedDur = input.secondaryDurations?.[clipId]
    const clipMetaDur = clip?.durationSec
    const preparedDur = source?.prep?.status === "ready" && source.prep.coveredEndSec != null
      ? source.prep.coveredEndSec - timelineOffset
      : undefined
    const mediaDur =
      preparedDur != null && Number.isFinite(preparedDur) && preparedDur > 0
        ? preparedDur
        : typeof loadedDur === "number" && Number.isFinite(loadedDur) && loadedDur > 0
        ? loadedDur
        : typeof clipMetaDur === "number" && Number.isFinite(clipMetaDur) && clipMetaDur > 0
          ? Math.max(0, clipMetaDur - timelineOffset)
          : Infinity
    const configuredEnd =
      typeof clip?.endSec === "number" && Number.isFinite(clip.endSec) && clip.endSec > baseStart
        ? clip.endSec - timelineOffset
        : Infinity
    return {
      isImage: clip?.mediaType === "image",
      baseStart,
      timelineOffset,
      mediaEndElem: Math.min(mediaDur, configuredEnd),
    }
  }

  const first = segs[0]
  const lastIndex = segs.length - 1
  const usableStart = (seg: SplitScreenSegment, media: ReturnType<typeof resolveMedia>) =>
    Math.min(
      Math.max(0, media.mediaEndElem - media.baseStart + media.timelineOffset - 0.05),
      Math.max(0, seg.sourceStartSec ?? 0),
    )
  const elementTime = (sourceTime: number, media: ReturnType<typeof resolveMedia>) =>
    Math.max(0, media.baseStart + sourceTime - media.timelineOffset)

  if (loopRequested && segs.some((seg) => !resolveMedia(seg.clipId).isImage)) {
    const slices: LoopCycleSlice[] = []
    let cycleFrames = 0
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i]
      const requestedLen = Math.max(0, seg.atEnd - seg.atStart)
      if (requestedLen <= 1e-4) continue
      const media = resolveMedia(seg.clipId)
      let sourceStart = 0
      let effectiveLen = requestedLen
      if (!media.isImage) {
        const trimmedEof = Number.isFinite(media.mediaEndElem)
          ? Math.max(0, media.mediaEndElem - (media.baseStart - media.timelineOffset))
          : Infinity
        if (trimmedEof <= 1e-4) continue
        sourceStart = Number.isFinite(trimmedEof)
          ? Math.min(Math.max(0, trimmedEof - 0.05), Math.max(0, seg.sourceStartSec ?? 0))
          : Math.max(0, seg.sourceStartSec ?? 0)
        const explicitCap = seg.sourceEndSec != null ? Math.max(0, seg.sourceEndSec - sourceStart) : Infinity
        const eofCap = Number.isFinite(trimmedEof) ? Math.max(0, trimmedEof - sourceStart) : Infinity
        effectiveLen = Math.min(requestedLen, explicitCap, eofCap)
      }
      if (effectiveLen <= 1e-4) continue
      const frames = Math.max(1, roundFramesHalfAwayFromZero(effectiveLen))
      slices.push({
        segmentIndex: i,
        clipId: seg.clipId,
        sourceStart,
        frames,
        prefixStart: cycleFrames,
        prefixEnd: cycleFrames + frames,
      })
      cycleFrames += frames
    }

    if (cycleFrames > 0) {
      const primaryFrames = Math.max(1, roundFramesHalfAwayFromZero(clipDur))
      const offsetFrames = roundFramesHalfAwayFromZero(sync)
      const framePosition = requestedTime * 30
      const n = outputEnded
        ? primaryFrames - 1
        : Math.min(primaryFrames - 1, Math.max(0, Math.floor(framePosition + 1e-7)))
      const subFrame = outputEnded
        ? 0
        : Math.max(0, Math.min(1 - 1e-6, framePosition - n))

      if (n < offsetFrames) {
        const firstSlice = slices[0]
        const m0 = resolveMedia(firstSlice.clipId)
        return {
          clipId: firstSlice.clipId,
          segmentIndex: firstSlice.segmentIndex,
          elementTime: round3(elementTime(firstSlice.sourceStart, m0)),
          state: outputEnded ? "ended" : "waiting",
          waitRemainingSec: outputEnded ? 0 : round3(Math.max(0, offsetFrames / 30 - requestedTime)),
          cycleIndex: -1,
        }
      }

      const rel = n - offsetFrames
      const p = ((rel % cycleFrames) + cycleFrames) % cycleFrames
      const cycleIndex = Math.floor(rel / cycleFrames)
      const active =
        slices.find((s) => p >= s.prefixStart && p < s.prefixEnd) ??
        slices[slices.length - 1]
      const localFrame = p - active.prefixStart
      const m = resolveMedia(active.clipId)
      const seekSourceSec = active.sourceStart + (localFrame + subFrame) / 30
      return {
        clipId: active.clipId,
        segmentIndex: active.segmentIndex,
        elementTime: round3(elementTime(seekSourceSec, m)),
        state: outputEnded ? "ended" : "playing",
        waitRemainingSec: 0,
        cycleIndex,
      }
    }
  }

  if (sync > 0 && outTime < sync - EPS) {
    const m = resolveMedia(first.clipId)
    const elemStart = elementTime(usableStart(first, m), m)
    return {
      clipId: first.clipId,
      segmentIndex: 0,
      elementTime: round3(elemStart),
      state: outputEnded ? "ended" : "waiting",
      waitRemainingSec: outputEnded ? 0 : round3(sync - outTime),
    }
  }

  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i]
    const spanStart = (i === 0 ? 0 : seg.atStart) + sync
    const renderEnd = i < lastIndex
      ? segs[i + 1].atStart
      : seg.sourceEndSec == null ? Math.max(clipDur, seg.atEnd) : seg.atEnd
    const spanEnd = Math.min(clipDur, renderEnd + sync)
    const visStart = Math.max(0, spanStart)
    if (spanEnd <= visStart + EPS) continue

    const m = resolveMedia(seg.clipId)
    const segSourceStart = usableStart(seg, m)
    const sourceStart = segSourceStart + Math.max(0, -spanStart)
    const baseElem = elementTime(sourceStart, m)

    if (outTime < visStart - EPS) {
      return {
        clipId: seg.clipId,
        segmentIndex: i,
        elementTime: round3(baseElem),
        state: "waiting",
        waitRemainingSec: round3(visStart - outTime),
      }
    }

    if (outTime < spanEnd - EPS) {
      const localTime = Math.max(0, outTime - visStart)
      const explicitEndElem = seg.sourceEndSec != null ? elementTime(seg.sourceEndSec, m) : Infinity
      const endElem = Math.min(m.mediaEndElem, explicitEndElem)
      const available = endElem - baseElem
      const spanDuration = spanEnd - visStart

      // Loop only an untouched single secondary clip with zero sync offset, matching Rust render_broll_track.
      const untouchedLoop =
        segs.length === 1 &&
        sync === 0 &&
        sourceStart === 0 &&
        seg.sourceEndSec == null &&
        available > 0 &&
        spanDuration > available + EPS

      if (untouchedLoop && localTime >= available) {
        return {
          clipId: seg.clipId,
          segmentIndex: i,
          elementTime: round3(baseElem + (localTime % available)),
          state: outputEnded ? "ended" : "playing",
          waitRemainingSec: 0,
        }
      }
      if (localTime >= available - EPS) {
        return {
          clipId: seg.clipId,
          segmentIndex: i,
          elementTime: round3(Math.max(0, endElem - FRAME_SEC)),
          state: "ended",
          waitRemainingSec: 0,
        }
      }
      return {
        clipId: seg.clipId,
        segmentIndex: i,
        elementTime: round3(baseElem + localTime),
        state: outputEnded ? "ended" : "playing",
        waitRemainingSec: 0,
      }
    }
  }

  const last = segs[lastIndex]
  const m = resolveMedia(last.clipId)
  const lastSourceStart = usableStart(last, m)
  const lastRenderStart = lastIndex === 0 ? 0 : last.atStart
  const lastRenderEnd = last.sourceEndSec == null ? Math.max(clipDur, last.atEnd) : last.atEnd
  const lastSourceEnd = Math.min(last.sourceEndSec ?? Infinity, lastSourceStart + lastRenderEnd - lastRenderStart)
  const endElem = Math.min(
    m.mediaEndElem,
    elementTime(lastSourceEnd, m),
  )
  return {
    clipId: last.clipId,
    segmentIndex: lastIndex,
    elementTime: round3(Math.max(0, endElem - FRAME_SEC)),
    state: "ended",
    waitRemainingSec: 0,
  }
}

export function splitPrimaryAtOutputTime(
  segments: MediaCutSegment[],
  outTime: number,
): MediaCutSegment[] | null {
  if (segments.length === 0 || segments.length >= MAX_SEGMENTS || !Number.isFinite(outTime)) {
    return null
  }
  let cursor = 0
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]
    const frames = primarySegmentFrames(seg)
    const dur = frames / 30
    if (outTime >= cursor && outTime < cursor + dur && frames >= 12) {
      const localFrames = Math.round((outTime - cursor) * 30)
      if (localFrames < 6 || frames - localFrames < 6) {
        return null
      }
      const splitSource = round3(seg.startSec + localFrames / 30)
      if (
        splitSource - seg.startSec < MIN_SEGMENT_SEC - EPS ||
        seg.endSec - splitSource < MIN_SEGMENT_SEC - EPS
      ) {
        return null
      }
      const left = { startSec: seg.startSec, endSec: splitSource }
      const right = { startSec: splitSource, endSec: seg.endSec }
      if (primarySegmentFrames(left) + primarySegmentFrames(right) !== frames) {
        return null
      }
      return [
        ...segments.slice(0, i),
        left,
        right,
        ...segments.slice(i + 1),
      ]
    }
    cursor += dur
  }
  return null
}

export function deletePrimarySegment(
  segments: MediaCutSegment[],
  index: number,
): { segments: MediaCutSegment[]; start: number; end: number } | null {
  if (segments.length <= 1 || index < 0 || index >= segments.length) {
    return null
  }
  const next = segments.filter((_, i) => i !== index)
  return {
    segments: next,
    start: next[0].startSec,
    end: next[next.length - 1].endSec,
  }
}

export function trimPrimarySegment(
  segments: MediaCutSegment[],
  index: number,
  edge: "start" | "end",
  nextSourceSec: number,
  maxSourceSec?: number,
): { segments: MediaCutSegment[]; start: number; end: number } {
  if (
    segments.length === 0 ||
    index < 0 ||
    index >= segments.length ||
    !Number.isFinite(nextSourceSec)
  ) {
    return {
      segments,
      start: segments[0]?.startSec ?? 0,
      end: segments[segments.length - 1]?.endSec ?? 0,
    }
  }
  const seg = segments[index]
  const prevEnd = index > 0 ? segments[index - 1].endSec : 0
  const maxBound =
    typeof maxSourceSec === "number" && Number.isFinite(maxSourceSec) && maxSourceSec > 0
      ? maxSourceSec
      : Infinity
  const nextStart = index + 1 < segments.length ? segments[index + 1].startSec : maxBound

  const updated: MediaCutSegment =
    edge === "start"
      ? {
          startSec: round3(
            Math.max(prevEnd, Math.min(nextSourceSec, seg.endSec - MIN_SEGMENT_SEC)),
          ),
          endSec: seg.endSec,
        }
      : {
          startSec: seg.startSec,
          endSec: round3(
            Math.min(nextStart, Math.max(nextSourceSec, seg.startSec + MIN_SEGMENT_SEC)),
          ),
        }

  const next = segments.map((item, i) => (i === index ? updated : item))
  return {
    segments: next,
    start: next[0].startSec,
    end: next[next.length - 1].endSec,
  }
}

export function splitSecondaryAtOutputTime(
  segments: SplitScreenSegment[],
  outTime: number,
  syncOffsetSec = 0,
): SplitScreenSegment[] | null {
  if (segments.length === 0 || segments.length >= MAX_SEGMENTS || !Number.isFinite(outTime)) {
    return null
  }
  const sync = clampSplitSyncOffset(syncOffsetSec)
  const trackTime = round3(outTime - sync)

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]
    if (
      trackTime >= seg.atStart + MIN_SEGMENT_SEC - EPS &&
      trackTime <= seg.atEnd - MIN_SEGMENT_SEC + EPS
    ) {
      const origStart = Math.max(0, seg.sourceStartSec ?? 0)
      const splitSource = round3(origStart + (trackTime - seg.atStart))
      if (
        seg.sourceEndSec != null &&
        splitSource >= seg.sourceEndSec - MIN_SOURCE_SPAN_SEC
      ) {
        return null
      }
      const leftEndSource =
        seg.sourceEndSec != null
          ? round3(Math.min(seg.sourceEndSec, splitSource))
          : splitSource
      if (leftEndSource <= origStart + MIN_SOURCE_SPAN_SEC) {
        return null
      }
      const left: SplitScreenSegment = {
        ...seg,
        atStart: seg.atStart,
        atEnd: trackTime,
        sourceStartSec: origStart,
        sourceEndSec: leftEndSource,
      }
      const right: SplitScreenSegment = {
        ...seg,
        atStart: trackTime,
        atEnd: seg.atEnd,
        sourceStartSec: splitSource,
        ...(seg.sourceEndSec != null ? { sourceEndSec: seg.sourceEndSec } : {}),
      }
      return [...segments.slice(0, i), left, right, ...segments.slice(i + 1)]
    }
  }
  return null
}

export function deleteSecondarySegment(
  segments: SplitScreenSegment[],
  index: number,
  clipDuration: number,
  extendTail = true,
): SplitScreenSegment[] | null {
  if (segments.length <= 1 || index < 0 || index >= segments.length) {
    return null
  }
  const removed = segments[index]
  const removedDur = round3(removed.atEnd - removed.atStart)
  const next: SplitScreenSegment[] = []

  for (let i = 0; i < segments.length; i++) {
    if (i === index) continue
    const seg = segments[i]
    if (i < index) {
      next.push({ ...seg })
    } else {
      const atStart = round3(Math.max(0, seg.atStart - removedDur))
      const atEnd = round3(Math.max(atStart + MIN_SEGMENT_SEC, seg.atEnd - removedDur))
      next.push({ ...seg, atStart, atEnd })
    }
  }

  if (extendTail && next.length > 0) {
    const last = next[next.length - 1]
    if (
      last.sourceEndSec == null &&
      Number.isFinite(clipDuration) &&
      clipDuration > last.atEnd + EPS
    ) {
      next[next.length - 1] = { ...last, atEnd: round3(clipDuration) }
    }
  }
  return next
}

export function trimSecondarySegment(
  segments: SplitScreenSegment[],
  index: number,
  edge: "start" | "end",
  deltaSec: number,
  clipDuration: number,
  maxSourceDur?: number,
): SplitScreenSegment[] {
  if (
    segments.length === 0 ||
    index < 0 ||
    index >= segments.length ||
    !Number.isFinite(deltaSec) ||
    Math.abs(deltaSec) < EPS
  ) {
    return segments
  }

  const seg = segments[index]
  const origSourceStart = Math.max(0, seg.sourceStartSec ?? 0)
  const segDur = round3(seg.atEnd - seg.atStart)
  const totalEnd = segments[segments.length - 1].atEnd
  const safeClipDur =
    Number.isFinite(clipDuration) && clipDuration > 0
      ? Math.max(clipDuration, totalEnd)
      : totalEnd
  const slack = Math.max(0, round3(safeClipDur - totalEnd))

  if (edge === "start") {
    const maxPosByDur = segDur - MIN_SEGMENT_SEC
    const maxPosBySource =
      seg.sourceEndSec != null
        ? Math.floor((seg.sourceEndSec - origSourceStart - MIN_SOURCE_SPAN_SEC - 1e-9) * 1000) / 1000
        : maxPosByDur
    const maxPos = Math.max(0, Math.min(maxPosByDur, maxPosBySource))
    const minNeg = -origSourceStart
    const clampedDelta = round3(Math.max(minNeg, Math.min(maxPos, deltaSec)))
    if (Math.abs(clampedDelta) < EPS) return segments

    const nextSourceStart = round3(Math.max(0, origSourceStart + clampedDelta))
    const actualDelta = round3(nextSourceStart - origSourceStart)
    const rawNewDur =
      actualDelta > 0
        ? Math.max(MIN_SEGMENT_SEC, segDur - actualDelta)
        : Math.min(segDur + slack, segDur - actualDelta)
    const newDur = round3(rawNewDur)
    const shift = round3(newDur - segDur)
    const nextSourceEnd =
      seg.sourceEndSec != null
        ? seg.sourceEndSec
        : actualDelta > 0
          ? round3(origSourceStart + segDur)
          : undefined

    const next: SplitScreenSegment[] = []
    for (let i = 0; i < segments.length; i++) {
      const item = segments[i]
      if (i < index) {
        next.push({ ...item })
      } else if (i === index) {
        const { sourceEndSec: _prevEnd, ...restItem } = item
        next.push({
          ...restItem,
          atEnd: round3(item.atStart + newDur),
          sourceStartSec: nextSourceStart,
          ...(nextSourceEnd !== undefined && nextSourceEnd > nextSourceStart + MIN_SOURCE_SPAN_SEC
            ? { sourceEndSec: nextSourceEnd }
            : {}),
        })
      } else {
        const atStart = round3(Math.max(0, item.atStart + shift))
        const atEnd = round3(Math.min(safeClipDur, item.atEnd + shift))
        if (atEnd - atStart >= MIN_SEGMENT_SEC - EPS) {
          next.push({ ...item, atStart, atEnd })
        }
      }
    }
    return next
  }

  const maxGrowthBySource =
    typeof maxSourceDur === "number" && Number.isFinite(maxSourceDur) && maxSourceDur > 0
      ? Math.max(0, maxSourceDur - (origSourceStart + segDur))
      : Infinity
  const maxPos = Math.max(0, Math.min(slack, maxGrowthBySource))
  const minNeg = Math.min(0, MIN_SEGMENT_SEC - segDur)
  const clampedDelta = round3(Math.max(minNeg, Math.min(maxPos, deltaSec)))
  if (Math.abs(clampedDelta) < EPS) return segments

  const newDur = round3(Math.max(MIN_SEGMENT_SEC, segDur + clampedDelta))
  const shift = round3(newDur - segDur)
  const nextSourceEnd = round3(origSourceStart + newDur)

  const next: SplitScreenSegment[] = []
  for (let i = 0; i < segments.length; i++) {
    const item = segments[i]
    if (i < index) {
      next.push({ ...item })
    } else if (i === index) {
      next.push({
        ...item,
        atEnd: round3(item.atStart + newDur),
        sourceStartSec: origSourceStart,
        ...(nextSourceEnd > origSourceStart + MIN_SOURCE_SPAN_SEC
          ? { sourceEndSec: nextSourceEnd }
          : {}),
      })
    } else {
      const atStart = round3(Math.max(0, item.atStart + shift))
      const atEnd = round3(Math.min(safeClipDur, item.atEnd + shift))
      if (atEnd - atStart >= MIN_SEGMENT_SEC - EPS) {
        next.push({ ...item, atStart, atEnd })
      }
    }
  }
  return next
}

export interface ManualRangePart {
  id: string
  start: string
  end: string
}

export interface ManualRangeHydrateInput {
  id?: string
  start?: string | number
  end?: string | number
  parts?: ReadonlyArray<{ id?: string; start: string; end: string }>
  secondStart?: string
  secondEnd?: string
  primarySegments?: ReadonlyArray<MediaCutSegment>
}

export interface ManualRangeValidationOptions {
  dvrWindow?: { startSec: number; endSec: number } | null
  isDemo?: boolean
  demoMaxDurationSec?: number
  demoMaxSourceSec?: number
  sourceDurationSec?: number | null
  maxParts?: number
  maxStitchedSec?: number
}

export type ManualRowIssueCode =
  | "empty"
  | "max_parts"
  | "overlap"
  | "min_duration"
  | "dvr_bounds"
  | "format"
  | "end_before_start"
  | "source_bounds"
  | "demo_duration"
  | "demo_source"
  | "max_duration"
  | "missing"

export interface ManualPartValidation {
  index: number
  id: string
  startSec: number | null
  endSec: number | null
  startMissing: boolean
  endMissing: boolean
  startFormatInvalid: boolean
  endFormatInvalid: boolean
  endBeforeStart: boolean
  minDurationInvalid: boolean
  overlapWithPrev: boolean
  startDvrInvalid: boolean
  endDvrInvalid: boolean
  sourceBoundsInvalid: boolean
  demoSourceInvalid: boolean
  valid: boolean
}

export interface ManualRangeValidation {
  valid: boolean
  parts: ManualPartValidation[]
  segments: MediaCutSegment[] | null
  startSec: number | null
  endSec: number | null
  stitchedDurationSec: number | null
  exceedsMaxParts: boolean
  exceedsMaxDuration: boolean
  exceedsDemoDuration: boolean
  exceedsDemoSource: boolean
  exceedsSourceDuration: boolean
  firstOverlapPartIndex: number | null
  issue: ManualRowIssueCode | null
}

let manualIdSeq = 0

export function createManualRangeId(prefix = "mr"): string {
  const uuid = globalThis.crypto?.randomUUID?.()
  if (uuid) return `${prefix}-${uuid}`
  manualIdSeq += 1
  return `${prefix}-${Date.now().toString(36)}-${manualIdSeq}-${Math.random().toString(36).slice(2, 8)}`
}

function pickUniqueId(candidate: unknown, seen: Set<string>, makeId: () => string, fallbackPrefix: string): string {
  const trimmed = typeof candidate === "string" ? candidate.trim() : ""
  if (trimmed && !seen.has(trimmed)) {
    seen.add(trimmed)
    return trimmed
  }
  let next = makeId()
  while (!next || seen.has(next)) {
    next = createManualRangeId(fallbackPrefix)
  }
  seen.add(next)
  return next
}

export function parseManualDvrTime(raw: string): number | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const parsed = parseTimeInput(trimmed)
  if (parsed !== null) return parsed
  const numeric = Number(trimmed)
  return Number.isFinite(numeric) ? numeric : null
}

export function formatManualPartTime(sec: number, isLive = false): string {
  return isLive ? String(sec) : formatTimeInput(sec, { preserveDecimals: true })
}

export function hydrateManualRangeParts(
  row: ManualRangeHydrateInput,
  options?: { isLive?: boolean; makeId?: () => string },
): ManualRangePart[] {
  const makeId = options?.makeId ?? (() => createManualRangeId("part"))
  const fmt = (sec: number) => formatManualPartTime(sec, Boolean(options?.isLive))

  if (Array.isArray(row.parts) && row.parts.length > 0) {
    const seen = new Set<string>()
    return row.parts.map((part) => ({
      id: pickUniqueId(part.id, seen, makeId, "part"),
      start: typeof part.start === "string" ? part.start : "",
      end: typeof part.end === "string" ? part.end : "",
    }))
  }

  if (row.secondStart !== undefined || row.secondEnd !== undefined) {
    const start1 =
      typeof row.start === "number" ? fmt(row.start) : typeof row.start === "string" ? row.start : ""
    const end1 =
      typeof row.end === "number" ? fmt(row.end) : typeof row.end === "string" ? row.end : ""
    return [
      { id: makeId(), start: start1, end: end1 },
      { id: makeId(), start: row.secondStart ?? "", end: row.secondEnd ?? "" },
    ]
  }

  if (Array.isArray(row.primarySegments) && row.primarySegments.length > 0) {
    return row.primarySegments.map((seg) => ({
      id: makeId(),
      start: fmt(seg.startSec),
      end: fmt(seg.endSec),
    }))
  }

  const start =
    typeof row.start === "number" ? fmt(row.start) : typeof row.start === "string" ? row.start : ""
  const end =
    typeof row.end === "number" ? fmt(row.end) : typeof row.end === "string" ? row.end : ""
  return [{ id: makeId(), start, end }]
}

export function validateManualRangeParts(
  parts: ReadonlyArray<{ id?: string; start: string; end: string }>,
  options?: ManualRangeValidationOptions,
): ManualRangeValidation {
  const dvrWindow = options?.dvrWindow ?? null
  const isDemo = Boolean(options?.isDemo)
  const demoMaxDurationSec = options?.demoMaxDurationSec ?? 75
  const demoMaxSourceSec = options?.demoMaxSourceSec ?? 7200
  const sourceDurationSec =
    typeof options?.sourceDurationSec === "number" &&
    Number.isFinite(options.sourceDurationSec) &&
    options.sourceDurationSec > 0
      ? options.sourceDurationSec
      : null
  const maxParts = options?.maxParts ?? MAX_SEGMENTS
  const maxStitchedSec = options?.maxStitchedSec ?? MANUAL_MAX_STITCHED_SEC
  const parseManual = dvrWindow ? parseManualDvrTime : parseTimeInput

  if (parts.length === 0) {
    return {
      valid: false,
      parts: [],
      segments: null,
      startSec: null,
      endSec: null,
      stitchedDurationSec: null,
      exceedsMaxParts: false,
      exceedsMaxDuration: false,
      exceedsDemoDuration: false,
      exceedsDemoSource: false,
      exceedsSourceDuration: false,
      firstOverlapPartIndex: null,
      issue: "empty",
    }
  }

  const exceedsMaxParts = parts.length > maxParts
  const partResults: ManualPartValidation[] = []
  let firstOverlapPartIndex: number | null = null

  for (let i = 0; i < parts.length; i += 1) {
    const raw = parts[i]
    const rawStart = raw.start ?? ""
    const rawEnd = raw.end ?? ""
    const startMissing = !rawStart.trim()
    const endMissing = !rawEnd.trim()
    const startSec = parseManual(rawStart)
    const endSec = parseManual(rawEnd)

    const startFormatInvalid = !dvrWindow && !startMissing && startSec === null
    const endFormatInvalid = !dvrWindow && !endMissing && endSec === null
    const startDvrInvalid = Boolean(
      dvrWindow &&
        ((!startMissing && startSec === null) ||
          (startSec !== null && (startSec < dvrWindow.startSec || startSec > dvrWindow.endSec))),
    )
    const endDvrInvalid = Boolean(
      dvrWindow &&
        ((!endMissing && endSec === null) ||
          (endSec !== null && (endSec < dvrWindow.startSec || endSec > dvrWindow.endSec))),
    )

    const endBeforeStart = startSec !== null && endSec !== null && endSec <= startSec
    const minDurationInvalid =
      startSec !== null &&
      endSec !== null &&
      endSec > startSec &&
      (endSec - startSec < MIN_SEGMENT_SEC - EPS ||
        primarySegmentFrames({ startSec, endSec }) < 6)

    const prevEnd = i > 0 ? partResults[i - 1].endSec : null
    const overlapWithPrev =
      i > 0 && prevEnd !== null && startSec !== null && startSec < prevEnd - EPS
    if (overlapWithPrev && firstOverlapPartIndex === null) {
      firstOverlapPartIndex = i
    }

    const sourceBoundsInvalid = Boolean(
      sourceDurationSec !== null &&
        ((startSec !== null && startSec > sourceDurationSec + 0.001) ||
          (endSec !== null && endSec > sourceDurationSec + 0.001)),
    )
    const demoSourceInvalid = Boolean(
      isDemo && endSec !== null && endSec > demoMaxSourceSec + EPS,
    )

    const partValid =
      !startMissing &&
      !endMissing &&
      !startFormatInvalid &&
      !endFormatInvalid &&
      !startDvrInvalid &&
      !endDvrInvalid &&
      !endBeforeStart &&
      !minDurationInvalid &&
      !overlapWithPrev &&
      !sourceBoundsInvalid &&
      !demoSourceInvalid &&
      startSec !== null &&
      endSec !== null &&
      startSec >= 0

    partResults.push({
      index: i,
      id: raw.id ?? String(i),
      startSec,
      endSec,
      startMissing,
      endMissing,
      startFormatInvalid,
      endFormatInvalid,
      endBeforeStart,
      minDurationInvalid,
      overlapWithPrev,
      startDvrInvalid,
      endDvrInvalid,
      sourceBoundsInvalid,
      demoSourceInvalid,
      valid: partValid,
    })
  }

  const allPartsIndividuallyParsable = partResults.every(
    (p) =>
      p.startSec !== null &&
      p.endSec !== null &&
      p.startSec >= 0 &&
      !p.endBeforeStart &&
      !p.minDurationInvalid &&
      !p.overlapWithPrev,
  )

  let stitchedDurationSec: number | null = null
  let effectiveStitchedSec: number | null = null
  let candidateSegments: MediaCutSegment[] | null = null

  if (allPartsIndividuallyParsable) {
    candidateSegments = partResults.map((p) => ({
      startSec: round3(p.startSec!),
      endSec: round3(p.endSec!),
    }))
    const rawSum = candidateSegments.reduce((sum, seg) => sum + (seg.endSec - seg.startSec), 0)
    const frameRounded = primaryOutputDuration(candidateSegments)
    stitchedDurationSec = frameRounded
    effectiveStitchedSec = Math.max(rawSum, frameRounded)
  }

  const exceedsMaxDuration =
    effectiveStitchedSec !== null && effectiveStitchedSec > maxStitchedSec + EPS
  const exceedsDemoDuration = Boolean(
    isDemo && effectiveStitchedSec !== null && effectiveStitchedSec > demoMaxDurationSec + EPS,
  )
  const exceedsDemoSource = partResults.some((p) => p.demoSourceInvalid)
  const exceedsSourceDuration = partResults.some((p) => p.sourceBoundsInvalid)

  let issue: ManualRowIssueCode | null = null
  if (exceedsMaxParts) issue = "max_parts"
  else if (firstOverlapPartIndex !== null) issue = "overlap"
  else if (partResults.some((p) => p.minDurationInvalid)) issue = "min_duration"
  else if (partResults.some((p) => p.startDvrInvalid || p.endDvrInvalid)) issue = "dvr_bounds"
  else if (partResults.some((p) => p.startFormatInvalid || p.endFormatInvalid)) issue = "format"
  else if (partResults.some((p) => p.endBeforeStart)) issue = "end_before_start"
  else if (exceedsSourceDuration) issue = "source_bounds"
  else if (exceedsDemoDuration) issue = "demo_duration"
  else if (exceedsDemoSource) issue = "demo_source"
  else if (exceedsMaxDuration) issue = "max_duration"
  else if (partResults.some((p) => p.startMissing || p.endMissing)) issue = "missing"

  const valid = issue === null && candidateSegments !== null && candidateSegments.length > 0
  const segments = valid ? candidateSegments : null

  return {
    valid,
    parts: partResults,
    segments,
    startSec: segments ? segments[0].startSec : null,
    endSec: segments ? segments[segments.length - 1].endSec : null,
    stitchedDurationSec,
    exceedsMaxParts,
    exceedsMaxDuration,
    exceedsDemoDuration,
    exceedsDemoSource,
    exceedsSourceDuration,
    firstOverlapPartIndex,
    issue,
  }
}

export function serializeManualRangeParts(
  parts: ReadonlyArray<{ id?: string; start: string; end: string }>,
  options?: ManualRangeValidationOptions,
): { start: number; end: number; primarySegments?: MediaCutSegment[] } | null {
  const result = validateManualRangeParts(parts, options)
  if (!result.valid || !result.segments || result.startSec === null || result.endSec === null) {
    return null
  }
  return {
    start: result.startSec,
    end: result.endSec,
    ...(result.segments.length >= 2 ? { primarySegments: result.segments } : {}),
  }
}

export type CombineManualRowsOptions = ManualRangeValidationOptions & {
  splitScreen?: SplitScreenConfig | null
}

export interface ManualCutOwner {
  rowId: string
  localCutIndex: number
}

export interface ManualMergeHistoryEntry<TRow> {
  mergedRowId: string
  mergedPartIds: string[]
  mergedPrimarySegments: MediaCutSegment[]
  originalRows: TRow[]
}

export type CombineManualRowsResult<TRow> =
  | {
      ok: true
      row: TRow
      parts: ManualRangePart[]
      segments: MediaCutSegment[]
      cutOwners: ManualCutOwner[]
      historyEntry: ManualMergeHistoryEntry<TRow>
    }
  | {
      ok: false
      reason: "need_multiple" | "incomplete" | ManualRowIssueCode
      overlapPartIndex?: number | null
    }

function buildManualRowSplitParts(
  rows: ReadonlyArray<{
    id: string
    splitTimeline?: SplitScreenSegment[]
    splitParts?: SplitPart[] | null
    panelImages?: ThreePanelImages
  }>,
  cutOwners: ReadonlyArray<ManualCutOwner>,
  mergedSegments: ReadonlyArray<MediaCutSegment>,
  splitScreen: SplitScreenConfig,
): SplitPart[] | null {
  if (!splitScreen.enabled || mergedSegments.length === 0) return null

  const isThreePanel = splitScreen.layout === "three_panel"
  const validClips = isThreePanel ? [] : splitScreen.clips.filter(isValidClipSource)
  const validClipIds = new Set(validClips.map((c) => c.id))
  const globalSyncOffset = clampSplitSyncOffset(splitScreen.syncOffsetSec)
  const globalLoop = Boolean(splitScreen.loopSecondary)

  // Map each source row's local cut index -> global merged cut index.
  const rowLocalToGlobal = new Map<string, Map<number, number>>()
  cutOwners.forEach((owner, globalIdx) => {
    let map = rowLocalToGlobal.get(owner.rowId)
    if (!map) {
      map = new Map<number, number>()
      rowLocalToGlobal.set(owner.rowId, map)
    }
    map.set(owner.localCutIndex, globalIdx)
  })

  const parts: SplitPart[] = []

  for (const row of rows) {
    const localMap = rowLocalToGlobal.get(row.id)
    if (!localMap || localMap.size === 0) continue

    const allRowGlobalIndices = Array.from(localMap.values()).sort((a, b) => a - b)

    if (Array.isArray(row.splitParts) && row.splitParts.length > 0) {
      const coveredLocal = new Set<number>()
      for (const existing of row.splitParts) {
        const remappedIndices = existing.primaryCutIndices
          .map((localIdx) => {
            coveredLocal.add(localIdx)
            return localMap.get(localIdx)
          })
          .filter((idx): idx is number => idx !== undefined)
          .sort((a, b) => a - b)
        if (remappedIndices.length === 0) continue

        if (isThreePanel) {
          if (existing.kind === "banners") {
            const hasPanels = Boolean(existing.panelImages?.top || existing.panelImages?.bottom)
            parts.push({
              primaryCutIndices: remappedIndices,
              kind: "banners",
              ...(hasPanels ? { panelImages: existing.panelImages } : {}),
            })
          } else {
            const hasPanels = Boolean(row.panelImages?.top || row.panelImages?.bottom)
            parts.push({
              primaryCutIndices: remappedIndices,
              kind: "banners",
              ...(hasPanels ? { panelImages: row.panelImages } : {}),
            })
          }
          continue
        }

        if (existing.kind === "empty") {
          parts.push({ primaryCutIndices: remappedIndices, kind: "empty" })
        } else if (existing.kind === "broll") {
          const filtered = existing.splitTimeline.filter((seg) => validClipIds.has(seg.clipId))
          if (filtered.length === 0) {
            parts.push({ primaryCutIndices: remappedIndices, kind: "empty" })
            continue
          }
          const partHasVideo = filtered.some((seg) => {
            const clip = validClips.find((c) => c.id === seg.clipId)
            return clip && clip.mediaType !== "image"
          })
          const syncOffsetSec = clampSplitSyncOffset(existing.syncOffsetSec)
          const loopSecondary = Boolean(existing.loopSecondary && partHasVideo)
          parts.push({
            primaryCutIndices: remappedIndices,
            kind: "broll",
            splitTimeline: filtered.map((seg) => ({ ...seg })),
            ...(syncOffsetSec !== 0 ? { syncOffsetSec } : {}),
            ...(loopSecondary ? { loopSecondary: true } : {}),
          })
        } else {
          // Banners part under two-panel layout becomes empty.
          parts.push({ primaryCutIndices: remappedIndices, kind: "empty" })
        }
      }

      const uncoveredGlobal = Array.from(localMap.entries())
        .filter(([localIdx]) => !coveredLocal.has(localIdx))
        .map(([, globalIdx]) => globalIdx)
        .sort((a, b) => a - b)
      if (uncoveredGlobal.length > 0) {
        if (isThreePanel) {
          const hasPanels = Boolean(row.panelImages?.top || row.panelImages?.bottom)
          parts.push({
            primaryCutIndices: uncoveredGlobal,
            kind: "banners",
            ...(hasPanels ? { panelImages: row.panelImages } : {}),
          })
        } else {
          parts.push({ primaryCutIndices: uncoveredGlobal, kind: "empty" })
        }
      }
      continue
    }

    if (isThreePanel) {
      const hasPanels = Boolean(row.panelImages?.top || row.panelImages?.bottom)
      parts.push({
        primaryCutIndices: allRowGlobalIndices,
        kind: "banners",
        ...(hasPanels ? { panelImages: row.panelImages } : {}),
      })
      continue
    }

    const partDuration = primaryOutputDuration(
      allRowGlobalIndices.map((idx) => mergedSegments[idx]),
    )
    const rawTimeline = (row.splitTimeline ?? []).filter((seg) => validClipIds.has(seg.clipId))
    const activeClips = rawTimeline.length > 0
      ? rawTimeline
          .map((seg) => validClips.find((c) => c.id === seg.clipId))
          .filter((c): c is SplitScreenClipSource => Boolean(c))
      : validClips
    const partHasVideo = activeClips.some((c) => c.mediaType !== "image")
    const loopSecondary = Boolean(globalLoop && partHasVideo)
    const resolved =
      validClips.length > 0
        ? resolveSecondarySegments(
            rawTimeline.length > 0 ? rawTimeline : undefined,
            validClips,
            partDuration,
            { loopSecondary },
          )
        : []
    if (resolved.length === 0) {
      parts.push({ primaryCutIndices: allRowGlobalIndices, kind: "empty" })
      continue
    }
    parts.push({
      primaryCutIndices: allRowGlobalIndices,
      kind: "broll",
      splitTimeline: resolved,
      ...(globalSyncOffset !== 0 ? { syncOffsetSec: globalSyncOffset } : {}),
      ...(loopSecondary ? { loopSecondary: true } : {}),
    })
  }

  parts.sort((a, b) => a.primaryCutIndices[0] - b.primaryCutIndices[0])
  return parts
}

export function combineManualRangeRows<
  TRow extends {
    id: string
    start: string
    end: string
    parts: ManualRangePart[]
    title?: string
    reason?: string
    hookText?: string
    primarySegments?: MediaCutSegment[]
    splitTimeline?: SplitScreenSegment[]
    splitParts?: SplitPart[] | null
    panelImages?: ThreePanelImages
  },
>(
  rows: ReadonlyArray<TRow>,
  options?: CombineManualRowsOptions,
): CombineManualRowsResult<TRow> {
  if (rows.length < 2) {
    return { ok: false, reason: "need_multiple" }
  }
  const parseManual = options?.dvrWindow ? parseManualDvrTime : parseTimeInput
  const collected: Array<{
    rowId: string
    localCutIndex: number
    part: ManualRangePart
    startSec: number
    endSec: number
  }> = []

  for (const row of rows) {
    if (!row.parts.length) return { ok: false, reason: "incomplete" }
    for (let localCutIndex = 0; localCutIndex < row.parts.length; localCutIndex += 1) {
      const part = row.parts[localCutIndex]
      const startSec = parseManual(part.start)
      const endSec = parseManual(part.end)
      if (
        startSec === null ||
        endSec === null ||
        startSec < 0 ||
        endSec <= startSec ||
        endSec - startSec < MIN_SEGMENT_SEC - EPS ||
        primarySegmentFrames({ startSec, endSec }) < 6
      ) {
        return { ok: false, reason: "incomplete" }
      }
      collected.push({ rowId: row.id, localCutIndex, part, startSec, endSec })
    }
  }

  collected.sort((a, b) => a.startSec - b.startSec || a.endSec - b.endSec)
  const seenPartIds = new Set<string>()
  const sortedParts = collected.map((entry) => ({
    id: pickUniqueId(entry.part.id, seenPartIds, () => createManualRangeId("part"), "part"),
    start: entry.part.start,
    end: entry.part.end,
  }))
  const cutOwners: ManualCutOwner[] = collected.map((entry) => ({
    rowId: entry.rowId,
    localCutIndex: entry.localCutIndex,
  }))

  const validation = validateManualRangeParts(sortedParts, options)
  if (!validation.valid || !validation.segments) {
    return {
      ok: false,
      reason: validation.issue ?? "incomplete",
      overlapPartIndex: validation.firstOverlapPartIndex,
    }
  }

  const maxParts = options?.maxParts ?? MAX_SEGMENTS
  const splitParts = options?.splitScreen?.enabled
    ? buildManualRowSplitParts(rows, cutOwners, validation.segments, options.splitScreen)
    : null
  if (splitParts && splitParts.length > maxParts) {
    return { ok: false, reason: "max_parts" }
  }

  const base = rows[0]
  const firstTitle = rows.find((r) => r.title?.trim())?.title
  const firstReason = rows.find((r) => r.reason?.trim())?.reason
  const firstHook = rows.find((r) => r.hookText?.trim())?.hookText

  const combined: TRow = {
    ...base,
    start: sortedParts[0].start,
    end: sortedParts[sortedParts.length - 1].end,
    parts: sortedParts,
    primarySegments: validation.segments.length >= 2 ? validation.segments : undefined,
    title: firstTitle ?? base.title,
    reason: firstReason ?? base.reason,
    hookText: firstHook ?? base.hookText,
    ...(splitParts
      ? {
          splitParts,
          splitTimeline: undefined,
          panelImages: undefined,
        }
      : {
          splitParts: undefined,
          splitTimeline: undefined,
        }),
  }

  const historyEntry: ManualMergeHistoryEntry<TRow> = {
    mergedRowId: combined.id,
    mergedPartIds: sortedParts.map((part) => part.id),
    mergedPrimarySegments: validation.segments.map((seg) => ({ ...seg })),
    originalRows: rows.map((row) => ({
      ...row,
      parts: row.parts.map((part) => ({ ...part })),
      ...(row.primarySegments ? { primarySegments: row.primarySegments.map((seg) => ({ ...seg })) } : {}),
      ...(row.splitTimeline ? { splitTimeline: row.splitTimeline.map((seg) => ({ ...seg })) } : {}),
      ...(row.splitParts
        ? {
            splitParts: row.splitParts.map((part) =>
              part.kind === "broll"
                ? {
                    ...part,
                    primaryCutIndices: [...part.primaryCutIndices],
                    splitTimeline: part.splitTimeline.map((seg) => ({ ...seg })),
                  }
                : { ...part, primaryCutIndices: [...part.primaryCutIndices] },
            ),
          }
        : {}),
    })),
  }

  return {
    ok: true,
    row: combined,
    parts: sortedParts,
    segments: validation.segments,
    cutOwners,
    historyEntry,
  }
}

/**
 * Slices a secondary B-roll timeline at [windowStartSec, windowEndSec] on the 30fps output clock,
 * rebasing output timing to 0 and advancing source trims / loop phase across syncOffsetSec and loop wraps.
 */
export function sliceSecondaryTimelineForWindow(input: {
  timeline: ReadonlyArray<SplitScreenSegment>
  clips: ReadonlyArray<SplitScreenClipSource>
  windowStartSec: number
  windowEndSec: number
  syncOffsetSec?: number | null
  loopSecondary?: boolean | null
}): SplitScreenSegment[] {
  const winStart = Math.max(0, round3(input.windowStartSec))
  const winEnd = Math.max(winStart, round3(input.windowEndSec))
  const winDur = round3(winEnd - winStart)
  if (winDur < MIN_SEGMENT_SEC - EPS || input.timeline.length === 0) return []

  const clipMap = new Map(input.clips.map((c) => [c.id, c]))
  const sync = clampSplitSyncOffset(input.syncOffsetSec)
  const loopActive = Boolean(
    input.loopSecondary && input.clips.some((c) => c.mediaType !== "image"),
  )

  const sorted = [...input.timeline]
    .filter(
      (seg) =>
        Number.isFinite(seg.atStart) &&
        Number.isFinite(seg.atEnd) &&
        seg.atEnd - seg.atStart >= MIN_SEGMENT_SEC - EPS,
    )
    .sort((a, b) => a.atStart - b.atStart)
  if (sorted.length === 0) return []

  const makeSlice = (
    seg: SplitScreenSegment,
    outStart: number,
    outEnd: number,
    advanceSec: number,
  ): SplitScreenSegment | null => {
    const atStart = round3(Math.max(0, outStart))
    const atEnd = round3(Math.min(winDur, outEnd))
    if (atEnd - atStart < MIN_SEGMENT_SEC - EPS) return null
    const clip = clipMap.get(seg.clipId)
    const isImage = clip?.mediaType === "image"
    const baseSourceStart = Math.max(
      0,
      Number.isFinite(seg.sourceStartSec) ? seg.sourceStartSec! : 0,
    )
    const sourceStartSec = isImage ? 0 : round3(baseSourceStart + Math.max(0, advanceSec))
    const sourceEndSec =
      !isImage && hasSecondarySourceEnd(sourceStartSec, seg.sourceEndSec)
        ? seg.sourceEndSec
        : undefined
    return {
      atStart,
      atEnd,
      clipId: seg.clipId,
      sourceStartSec,
      ...(sourceEndSec !== undefined ? { sourceEndSec } : {}),
      ...(seg.reason ? { reason: seg.reason } : {}),
    }
  }

  if (loopActive) {
    // Build compact 30fps base cycle matching computeSecondaryTrackPreviewTime.
    const cycle: Array<{ seg: SplitScreenSegment; startSec: number; endSec: number }> = []
    let cursorFrames = 0
    for (const seg of sorted) {
      const frames = Math.max(1, roundFramesHalfAwayFromZero(seg.atEnd - seg.atStart))
      cycle.push({
        seg,
        startSec: cursorFrames / 30,
        endSec: (cursorFrames + frames) / 30,
      })
      cursorFrames += frames
    }
    const cycleDur = cursorFrames / 30
    if (cycleDur <= EPS) return []

    const out: SplitScreenSegment[] = []
    // Output t in [winStart, winEnd] maps to track time t_track = t - sync.
    // Waiting region when t < sync (positive pre-roll): B-roll starts at t = max(winStart, sync).
    const activeStartOut = Math.max(winStart, sync)
    if (activeStartOut >= winEnd - MIN_SEGMENT_SEC + EPS) return []

    let outCursor = activeStartOut
    let guard = 0
    while (outCursor < winEnd - EPS && out.length < MAX_SEGMENTS && guard < 256) {
      guard += 1
      const trackTime = outCursor - sync
      const cyclePos = ((trackTime % cycleDur) + cycleDur) % cycleDur
      const entry =
        cycle.find((item) => cyclePos >= item.startSec - EPS && cyclePos < item.endSec - EPS) ??
        cycle[0]
      const offsetInSeg = Math.max(0, cyclePos - entry.startSec)
      const remainingInSeg = Math.max(FRAME_SEC, entry.endSec - cyclePos)
      const nextOut = Math.min(winEnd, outCursor + remainingInSeg)
      const slice = makeSlice(
        entry.seg,
        outCursor - winStart,
        nextOut - winStart,
        offsetInSeg,
      )
      if (slice) out.push(slice)
      outCursor = nextOut
    }
    return out
  }

  // Non-looped: segment covers output interval [seg.atStart + sync, seg.atEnd + sync].
  const out: SplitScreenSegment[] = []
  for (const seg of sorted) {
    if (out.length >= MAX_SEGMENTS) break
    const segOutStart = seg.atStart + sync
    const segOutEnd = seg.atEnd + sync
    const overlapStart = Math.max(winStart, segOutStart)
    const overlapEnd = Math.min(winEnd, segOutEnd)
    if (overlapEnd - overlapStart < MIN_SEGMENT_SEC - EPS) continue
    const slice = makeSlice(
      seg,
      overlapStart - winStart,
      overlapEnd - winStart,
      overlapStart - segOutStart,
    )
    if (slice) out.push(slice)
  }
  return out
}

export type UnmergeManualRowResult<TRow> =
  | {
      ok: true
      rows: TRow[]
      mode: "immediate" | "hydrated"
    }
  | {
      ok: false
      reason: "not_splittable" | "max_ranges"
      needed?: number
      available?: number
    }

function historyMatchesMergedRow<
  TRow extends {
    id: string
    parts: ManualRangePart[]
    primarySegments?: MediaCutSegment[]
  },
>(
  row: TRow,
  history: ManualMergeHistoryEntry<TRow> | null | undefined,
  currentSegments: ReadonlyArray<MediaCutSegment> | null,
): boolean {
  if (!history || history.mergedRowId !== row.id) return false
  if (history.originalRows.length < 2) return false
  if (row.parts.length !== history.mergedPartIds.length) return false
  for (let i = 0; i < row.parts.length; i += 1) {
    if (row.parts[i].id !== history.mergedPartIds[i]) return false
  }
  if (currentSegments && currentSegments.length === history.mergedPrimarySegments.length) {
    for (let i = 0; i < currentSegments.length; i += 1) {
      const a = currentSegments[i]
      const b = history.mergedPrimarySegments[i]
      if (
        Math.abs(a.startSec - b.startSec) > OVERLAP_TOLERANCE_SEC ||
        Math.abs(a.endSec - b.endSec) > OVERLAP_TOLERANCE_SEC
      ) {
        return false
      }
    }
  }
  return true
}

export function unmergeManualRangeRow<
  TRow extends {
    id: string
    start: string
    end: string
    parts: ManualRangePart[]
    title?: string
    reason?: string
    hookText?: string
    primarySegments?: MediaCutSegment[]
    splitTimeline?: SplitScreenSegment[]
    splitParts?: SplitPart[] | null
    panelImages?: ThreePanelImages
  },
>(
  row: TRow,
  options: {
    currentRangeCount: number
    maxRanges?: number
    history?: ManualMergeHistoryEntry<TRow> | null
    splitScreen?: SplitScreenConfig | null
    validationOptions?: ManualRangeValidationOptions
  },
): UnmergeManualRowResult<TRow> {
  const maxRanges = options.maxRanges ?? 10
  const available = Math.max(0, maxRanges - (options.currentRangeCount - 1))
  const validation = validateManualRangeParts(row.parts, options.validationOptions)
  const segments =
    validation.segments ??
    (Array.isArray(row.primarySegments) && row.primarySegments.length === row.parts.length
      ? row.primarySegments
      : null)

  // Immediate unmerge: restore exact pre-merge snapshot if membership/timing is intact.
  if (historyMatchesMergedRow(row, options.history, segments)) {
    const originals = options.history!.originalRows
    if (originals.length > available) {
      return { ok: false, reason: "max_ranges", needed: originals.length, available }
    }
    return {
      ok: true,
      mode: "immediate",
      rows: originals.map((orig) => ({
        ...orig,
        parts: orig.parts.map((part) => ({ ...part })),
        ...(orig.primarySegments
          ? { primarySegments: orig.primarySegments.map((seg) => ({ ...seg })) }
          : {}),
        ...(orig.splitTimeline
          ? { splitTimeline: orig.splitTimeline.map((seg) => ({ ...seg })) }
          : {}),
        ...(orig.splitParts
          ? {
              splitParts: orig.splitParts.map((part) =>
                part.kind === "broll"
                  ? {
                      ...part,
                      primaryCutIndices: [...part.primaryCutIndices],
                      splitTimeline: part.splitTimeline.map((seg) => ({ ...seg })),
                    }
                  : { ...part, primaryCutIndices: [...part.primaryCutIndices] },
              ),
            }
          : {}),
      })),
    }
  }

  if (row.parts.length < 2) {
    return { ok: false, reason: "not_splittable" }
  }

  const splitParts = Array.isArray(row.splitParts) && row.splitParts.length > 0 ? row.splitParts : null
  const validClips = options.splitScreen?.enabled && options.splitScreen.layout !== "three_panel"
    ? options.splitScreen.clips.filter(isValidClipSource)
    : []
  const globalSync = clampSplitSyncOffset(options.splitScreen?.syncOffsetSec)
  const globalLoop = Boolean(
    options.splitScreen?.loopSecondary && validClips.some((c) => c.mediaType !== "image"),
  )

  // Group cut indices by explicit splitParts ownership when 2+ parts exist; otherwise 1 cut per child.
  type ChildSpec = {
    globalIndices: number[]
    ownedPart: SplitPart | null
  }
  const childSpecs: ChildSpec[] = []

  if (splitParts && splitParts.length >= 2) {
    const covered = new Set<number>()
    for (const part of splitParts) {
      const validIndices = part.primaryCutIndices
        .filter((idx) => Number.isInteger(idx) && idx >= 0 && idx < row.parts.length)
        .sort((a, b) => a - b)
      if (validIndices.length === 0) continue
      validIndices.forEach((idx) => covered.add(idx))
      childSpecs.push({ globalIndices: validIndices, ownedPart: part })
    }
    for (let i = 0; i < row.parts.length; i += 1) {
      if (!covered.has(i)) {
        childSpecs.push({ globalIndices: [i], ownedPart: null })
      }
    }
    childSpecs.sort((a, b) => a.globalIndices[0] - b.globalIndices[0])
  } else {
    for (let i = 0; i < row.parts.length; i += 1) {
      childSpecs.push({ globalIndices: [i], ownedPart: null })
    }
  }

  if (childSpecs.length < 2) {
    return { ok: false, reason: "not_splittable" }
  }
  if (childSpecs.length > available) {
    return { ok: false, reason: "max_ranges", needed: childSpecs.length, available }
  }

  // Precompute cumulative 30fps output windows for each primary cut index.
  const cutWindows: Array<{ startSec: number; endSec: number }> = []
  let frameCursor = 0
  for (let i = 0; i < row.parts.length; i += 1) {
    const seg = segments?.[i]
    const frames = seg ? primarySegmentFrames(seg) : 30
    cutWindows.push({
      startSec: frameCursor / 30,
      endSec: (frameCursor + frames) / 30,
    })
    frameCursor += frames
  }

  const singleSharedPart = splitParts && splitParts.length === 1 ? splitParts[0] : null
  const flatTimeline =
    !splitParts && Array.isArray(row.splitTimeline) && row.splitTimeline.length > 0
      ? row.splitTimeline
      : null

  const seenIds = new Set<string>()
  const children: TRow[] = childSpecs.map((spec, childIdx) => {
    const childId =
      childIdx === 0
        ? pickUniqueId(row.id, seenIds, () => createManualRangeId("range"), "range")
        : pickUniqueId(undefined, seenIds, () => createManualRangeId("range"), "range")
    const childParts = spec.globalIndices.map((idx) => ({ ...row.parts[idx] }))
    const childSegments = segments
      ? spec.globalIndices
          .map((idx) => segments[idx])
          .filter((seg): seg is MediaCutSegment => Boolean(seg))
      : null
    const localIndices = childParts.map((_, idx) => idx)

    let childSplitTimeline: SplitScreenSegment[] | undefined
    let childSplitParts: SplitPart[] | undefined
    let childPanelImages: ThreePanelImages | undefined

    if (spec.ownedPart) {
      if (spec.ownedPart.kind === "empty") {
        childSplitParts = [{ primaryCutIndices: localIndices, kind: "empty" }]
      } else if (spec.ownedPart.kind === "banners") {
        childPanelImages = spec.ownedPart.panelImages
      } else if (spec.ownedPart.kind === "broll") {
        const partSync = clampSplitSyncOffset(spec.ownedPart.syncOffsetSec)
        const partLoop = Boolean(spec.ownedPart.loopSecondary)
        if (partSync !== globalSync || partLoop !== globalLoop) {
          childSplitParts = [
            {
              ...spec.ownedPart,
              primaryCutIndices: localIndices,
              splitTimeline: spec.ownedPart.splitTimeline.map((seg) => ({ ...seg })),
            },
          ]
        } else {
          childSplitTimeline = spec.ownedPart.splitTimeline.map((seg) => ({ ...seg }))
        }
      }
    } else if (singleSharedPart) {
      if (singleSharedPart.kind === "empty") {
        childSplitParts = [{ primaryCutIndices: localIndices, kind: "empty" }]
      } else if (singleSharedPart.kind === "banners") {
        childPanelImages = singleSharedPart.panelImages
      } else if (singleSharedPart.kind === "broll") {
        const winStart = cutWindows[spec.globalIndices[0]].startSec
        const winEnd = cutWindows[spec.globalIndices[spec.globalIndices.length - 1]].endSec
        const sliced = sliceSecondaryTimelineForWindow({
          timeline: singleSharedPart.splitTimeline,
          clips: validClips,
          windowStartSec: winStart,
          windowEndSec: winEnd,
          syncOffsetSec: singleSharedPart.syncOffsetSec ?? 0,
          loopSecondary: Boolean(singleSharedPart.loopSecondary),
        })
        if (sliced.length === 0) {
          childSplitParts = [{ primaryCutIndices: localIndices, kind: "empty" }]
        } else if (globalSync !== 0 || globalLoop) {
          childSplitParts = [
            {
              primaryCutIndices: localIndices,
              kind: "broll",
              splitTimeline: sliced,
            },
          ]
        } else {
          childSplitTimeline = sliced
        }
      }
    } else if (flatTimeline) {
      const winStart = cutWindows[spec.globalIndices[0]].startSec
      const winEnd = cutWindows[spec.globalIndices[spec.globalIndices.length - 1]].endSec
      const sliced = sliceSecondaryTimelineForWindow({
        timeline: flatTimeline,
        clips: validClips,
        windowStartSec: winStart,
        windowEndSec: winEnd,
        syncOffsetSec: globalSync,
        loopSecondary: globalLoop,
      })
      if (sliced.length > 0) {
        if (globalSync !== 0 || globalLoop) {
          childSplitParts = [
            {
              primaryCutIndices: localIndices,
              kind: "broll",
              splitTimeline: sliced,
            },
          ]
        } else {
          childSplitTimeline = sliced
        }
      }
    } else {
      childPanelImages = row.panelImages
    }

    return {
      ...row,
      id: childId,
      start: childParts[0]?.start ?? "",
      end: childParts[childParts.length - 1]?.end ?? "",
      parts: childParts,
      primarySegments: childSegments && childSegments.length >= 2 ? childSegments : undefined,
      title: childIdx === 0 ? row.title : undefined,
      reason: childIdx === 0 ? row.reason : undefined,
      hookText: childIdx === 0 ? row.hookText : undefined,
      splitTimeline: childSplitTimeline,
      splitParts: childSplitParts,
      panelImages: childPanelImages,
    }
  })

  return { ok: true, mode: "hydrated", rows: children }
}

/** Prunes deleted catalog clips from SplitPart[] entries, turning empty broll parts into kind: "empty". */
export function pruneSplitPartsClips(
  splitParts: ReadonlyArray<SplitPart> | undefined,
  clips: ReadonlyArray<SplitScreenClipSource>,
): { splitParts: SplitPart[] | undefined; changed: boolean } {
  if (!splitParts?.length) return { splitParts: undefined, changed: false }
  const clipIds = new Set(clips.filter(isValidClipSource).map((c) => c.id))
  let changed = false
  const next: SplitPart[] = splitParts.map((part) => {
    if (part.kind !== "broll") return part
    const filtered = part.splitTimeline.filter((seg) => clipIds.has(seg.clipId))
    if (filtered.length === part.splitTimeline.length) return part
    changed = true
    if (filtered.length === 0) {
      return { primaryCutIndices: [...part.primaryCutIndices], kind: "empty" }
    }
    return { ...part, splitTimeline: filtered }
  })
  return { splitParts: next, changed }
}

export interface ReviewMergeMemberInput {
  id: string
  label: string
  start: number
  end: number
  title?: string
  hookText?: string
  primarySegments?: MediaCutSegment[] | null
  splitTimeline?: SplitScreenSegment[] | null
  syncOffsetSec?: number
  loopSecondary?: boolean
  panelImages?: ThreePanelImages
}

export type ReviewMergeIssueCode =
  | "need_multiple"
  | "overlap"
  | "max_parts"
  | "min_duration"
  | "source_bounds"
  | "max_duration"
  | "demo_duration"
  | "demo_source"

export type ReviewMergeValidation =
  | {
      ok: true
      start: number
      end: number
      primarySegments: MediaCutSegment[]
      stitchedDurationSec: number
      cutOwners: string[]
      orderedMembers: ReviewMergeMemberInput[]
      defaultTitle: string
      defaultHookText: string
    }
  | {
      ok: false
      issue: ReviewMergeIssueCode
      conflictMembers?: [string, string]
      stitchedDurationSec?: number
    }

export interface ReviewMergeValidationOptions {
  sourceDurationSec?: number | null
  isDemo?: boolean
  demoMaxDurationSec?: number
  demoMaxSourceSec?: number
  maxParts?: number
  maxStitchedSec?: number
}

const OVERLAP_TOLERANCE_SEC = 0.001

/**
 * Validates and merges 2+ Review moments into one sorted primary cut list while
 * retaining per-cut member ownership. Uses numeric 30fps math with no string round-trips.
 */
export function validateReviewMergeMembers(
  members: ReadonlyArray<ReviewMergeMemberInput>,
  options?: ReviewMergeValidationOptions,
): ReviewMergeValidation {
  if (members.length < 2) {
    return { ok: false, issue: "need_multiple" }
  }
  const maxParts = options?.maxParts ?? MAX_SEGMENTS
  const maxStitchedSec = options?.maxStitchedSec ?? MANUAL_MAX_STITCHED_SEC
  const isDemo = Boolean(options?.isDemo)
  const demoMaxDurationSec = options?.demoMaxDurationSec ?? 75
  const demoMaxSourceSec = options?.demoMaxSourceSec ?? 7200
  const sourceDurationSec =
    typeof options?.sourceDurationSec === "number" &&
    Number.isFinite(options.sourceDurationSec) &&
    options.sourceDurationSec > 0
      ? options.sourceDurationSec
      : null

  const flatCuts: Array<{
    memberId: string
    memberLabel: string
    startSec: number
    endSec: number
  }> = []

  for (const member of members) {
    const rawCuts =
      Array.isArray(member.primarySegments) && member.primarySegments.length > 0
        ? member.primarySegments
        : [{ startSec: member.start, endSec: member.end }]
    for (const cut of rawCuts) {
      if (
        !cut ||
        !Number.isFinite(cut.startSec) ||
        !Number.isFinite(cut.endSec) ||
        cut.startSec < 0 ||
        cut.endSec <= cut.startSec
      ) {
        return { ok: false, issue: "min_duration" }
      }
      const startSec = round3(cut.startSec)
      const endSec = round3(cut.endSec)
      if (
        endSec - startSec < MIN_SEGMENT_SEC - EPS ||
        primarySegmentFrames({ startSec, endSec }) < 6
      ) {
        return { ok: false, issue: "min_duration" }
      }
      flatCuts.push({
        memberId: member.id,
        memberLabel: member.label,
        startSec,
        endSec,
      })
    }
  }

  if (flatCuts.length > maxParts) {
    return { ok: false, issue: "max_parts" }
  }

  flatCuts.sort((a, b) => a.startSec - b.startSec || a.endSec - b.endSec)

  for (let i = 1; i < flatCuts.length; i += 1) {
    const prev = flatCuts[i - 1]
    const curr = flatCuts[i]
    if (curr.startSec < prev.endSec - OVERLAP_TOLERANCE_SEC) {
      return {
        ok: false,
        issue: "overlap",
        conflictMembers: [prev.memberLabel, curr.memberLabel],
      }
    }
  }

  if (
    sourceDurationSec !== null &&
    flatCuts.some(
      (cut) =>
        cut.startSec > sourceDurationSec + OVERLAP_TOLERANCE_SEC ||
        cut.endSec > sourceDurationSec + OVERLAP_TOLERANCE_SEC,
    )
  ) {
    return { ok: false, issue: "source_bounds" }
  }

  if (isDemo && flatCuts.some((cut) => cut.endSec > demoMaxSourceSec + EPS)) {
    return { ok: false, issue: "demo_source" }
  }

  const primarySegments: MediaCutSegment[] = flatCuts.map((cut) => ({
    startSec: cut.startSec,
    endSec: cut.endSec,
  }))
  const rawSum = primarySegments.reduce((sum, seg) => sum + (seg.endSec - seg.startSec), 0)
  const stitchedDurationSec = primaryOutputDuration(primarySegments)
  const effectiveStitchedSec = Math.max(rawSum, stitchedDurationSec)

  if (isDemo && effectiveStitchedSec > demoMaxDurationSec + EPS) {
    return { ok: false, issue: "demo_duration", stitchedDurationSec }
  }
  if (effectiveStitchedSec > maxStitchedSec + EPS) {
    return { ok: false, issue: "max_duration", stitchedDurationSec }
  }

  const memberById = new Map(members.map((m) => [m.id, m]))
  const orderedMembers: ReviewMergeMemberInput[] = []
  const seenMembers = new Set<string>()
  for (const cut of flatCuts) {
    if (seenMembers.has(cut.memberId)) continue
    seenMembers.add(cut.memberId)
    const found = memberById.get(cut.memberId)
    if (found) orderedMembers.push(found)
  }

  const defaultTitle = orderedMembers.find((m) => m.title?.trim())?.title?.trim() ?? ""
  const defaultHookText = orderedMembers.find((m) => m.hookText?.trim())?.hookText?.trim() ?? ""

  return {
    ok: true,
    start: primarySegments[0].startSec,
    end: primarySegments[primarySegments.length - 1].endSec,
    primarySegments,
    stitchedDurationSec,
    cutOwners: flatCuts.map((cut) => cut.memberId),
    orderedMembers,
    defaultTitle,
    defaultHookText,
  }
}

export interface BuildReviewSplitPartsInput {
  splitScreen?: SplitScreenConfig | null
  scope: "keep" | "shared"
  primarySegments: ReadonlyArray<MediaCutSegment>
  cutOwners: ReadonlyArray<string>
  members: ReadonlyArray<ReviewMergeMemberInput>
  sharedTimeline?: SplitScreenSegment[] | null
  sharedSyncOffsetSec?: number
  sharedLoopSecondary?: boolean
  sharedPanelImages?: ThreePanelImages
}

/**
 * Builds an authoritative SplitPart[] program for a merged Review clip.
 * Returns undefined when splitScreen is disabled.
 */
export function buildReviewSplitParts(
  input: BuildReviewSplitPartsInput,
): SplitPart[] | undefined {
  const { splitScreen, scope, primarySegments, cutOwners, members } = input
  if (!splitScreen?.enabled || primarySegments.length === 0) return undefined

  const allIndices = primarySegments.map((_, index) => index)
  const totalDuration = primaryOutputDuration([...primarySegments])

  if (splitScreen.layout === "three_panel") {
    if (scope === "shared") {
      const hasShared = Boolean(input.sharedPanelImages?.top || input.sharedPanelImages?.bottom)
      return [
        {
          primaryCutIndices: allIndices,
          kind: "banners",
          ...(hasShared ? { panelImages: input.sharedPanelImages } : {}),
        },
      ]
    }
    const memberById = new Map(members.map((m) => [m.id, m]))
    const grouped = new Map<string, number[]>()
    cutOwners.forEach((memberId, index) => {
      const list = grouped.get(memberId)
      if (list) list.push(index)
      else grouped.set(memberId, [index])
    })
    const parts: SplitPart[] = []
    for (const [memberId, indices] of grouped.entries()) {
      const panels = memberById.get(memberId)?.panelImages
      const hasPanels = Boolean(panels?.top || panels?.bottom)
      parts.push({
        primaryCutIndices: indices,
        kind: "banners",
        ...(hasPanels ? { panelImages: panels } : {}),
      })
    }
    return parts
  }

  // Two-panel split screen
  const validClips = splitScreen.clips.filter(isValidClipSource)
  const validClipIds = new Set(validClips.map((c) => c.id))
  const hasVideo = validClips.some((c) => c.mediaType !== "image")

  if (scope === "shared") {
    const syncOffsetSec = clampSplitSyncOffset(input.sharedSyncOffsetSec ?? splitScreen.syncOffsetSec)
    const loopSecondary = Boolean((input.sharedLoopSecondary ?? splitScreen.loopSecondary) && hasVideo)
    const rawTimeline = (input.sharedTimeline ?? []).filter((seg) => validClipIds.has(seg.clipId))
    const resolved =
      validClips.length > 0
        ? resolveSecondarySegments(
            rawTimeline.length > 0 ? rawTimeline : undefined,
            validClips,
            totalDuration,
            { loopSecondary },
          )
        : []
    if (resolved.length === 0) {
      return [{ primaryCutIndices: allIndices, kind: "empty" }]
    }
    return [
      {
        primaryCutIndices: allIndices,
        kind: "broll",
        splitTimeline: resolved,
        ...(syncOffsetSec !== 0 ? { syncOffsetSec } : {}),
        ...(loopSecondary ? { loopSecondary: true } : {}),
      },
    ]
  }

  // Keep per-moment B-roll
  const memberById = new Map(members.map((m) => [m.id, m]))
  const grouped = new Map<string, number[]>()
  cutOwners.forEach((memberId, index) => {
    const list = grouped.get(memberId)
    if (list) list.push(index)
    else grouped.set(memberId, [index])
  })

  const parts: SplitPart[] = []
  for (const [memberId, indices] of grouped.entries()) {
    const member = memberById.get(memberId)
    const rawTimeline = (member?.splitTimeline ?? []).filter((seg) => validClipIds.has(seg.clipId))
    if (rawTimeline.length === 0) {
      parts.push({ primaryCutIndices: indices, kind: "empty" })
      continue
    }
    const partDuration = primaryOutputDuration(indices.map((idx) => primarySegments[idx]))
    const partHasVideo = rawTimeline.some((seg) => {
      const clip = validClips.find((c) => c.id === seg.clipId)
      return clip && clip.mediaType !== "image"
    })
    const syncOffsetSec = clampSplitSyncOffset(member?.syncOffsetSec ?? splitScreen.syncOffsetSec)
    const loopSecondary = Boolean((member?.loopSecondary ?? splitScreen.loopSecondary) && partHasVideo)
    const resolved = resolveSecondarySegments(rawTimeline, validClips, partDuration, {
      loopSecondary,
    })
    if (resolved.length === 0) {
      parts.push({ primaryCutIndices: indices, kind: "empty" })
      continue
    }
    parts.push({
      primaryCutIndices: indices,
      kind: "broll",
      splitTimeline: resolved,
      ...(syncOffsetSec !== 0 ? { syncOffsetSec } : {}),
      ...(loopSecondary ? { loopSecondary: true } : {}),
    })
  }
  return parts
}

export interface SplitPartLookupResult {
  partIndex: number
  part: SplitPart
  segmentIndex: number
  partLocalTimeSec: number
  partDurationSec: number
}

/**
 * Resolves the active SplitPart and part-local 30fps output time for an output cursor.
 * Gaps between primary cuts consume 0 output time; empty parts consume their full primary duration.
 */
export function resolveActiveSplitPartAtOutputTime(
  primarySegments: ReadonlyArray<MediaCutSegment>,
  splitParts: ReadonlyArray<SplitPart>,
  outTimeSec: number,
): SplitPartLookupResult | null {
  if (primarySegments.length === 0 || splitParts.length === 0) return null
  const totalOut = primaryOutputDuration([...primarySegments])
  const clampedOut = Math.max(0, Math.min(totalOut, Number.isFinite(outTimeSec) ? outTimeSec : 0))

  let cursor = 0
  let activeSegIdx = primarySegments.length - 1
  let localInSeg = 0
  for (let i = 0; i < primarySegments.length; i += 1) {
    const dur = primarySegmentDuration(primarySegments[i], true)
    if (clampedOut < cursor + dur - EPS || i === primarySegments.length - 1) {
      activeSegIdx = i
      localInSeg = Math.max(0, Math.min(dur, clampedOut - cursor))
      break
    }
    cursor += dur
  }

  const partIndex = splitParts.findIndex((part) => part.primaryCutIndices.includes(activeSegIdx))
  if (partIndex === -1) return null
  const part = splitParts[partIndex]

  let partLocalFrames = 0
  let partTotalFrames = 0
  for (const idx of part.primaryCutIndices) {
    const seg = primarySegments[idx]
    if (!seg) continue
    const frames = primarySegmentFrames(seg)
    if (idx < activeSegIdx) {
      partLocalFrames += frames
    }
    partTotalFrames += frames
  }
  const partLocalTimeSec = round3(partLocalFrames / 30 + localInSeg)
  const partDurationSec = partTotalFrames / 30

  return {
    partIndex,
    part,
    segmentIndex: activeSegIdx,
    partLocalTimeSec,
    partDurationSec,
  }
}

export type SplitPartsPreviewTimeResult =
  | {
      kind: "empty" | "banners"
      partIndex: number
      partLocalTimeSec: number
      partDurationSec: number
    }
  | ({
      kind: "broll"
      partIndex: number
      partLocalTimeSec: number
      partDurationSec: number
    } & ReturnType<typeof computeSecondaryTrackPreviewTime>)

/** Computes part-aware secondary preview timing across SplitPart seams using 30fps frame math. */
export function computeSplitPartsPreviewTime(input: {
  outTimeSec: number
  primarySegments: ReadonlyArray<MediaCutSegment>
  splitParts: ReadonlyArray<SplitPart>
  clips: SplitScreenClipSource[]
  secondarySources?: Record<string, SecondarySourcePreview> | null
  secondaryDurations?: Record<string, number> | null
}): SplitPartsPreviewTimeResult | null {
  const active = resolveActiveSplitPartAtOutputTime(
    input.primarySegments,
    input.splitParts,
    input.outTimeSec,
  )
  if (!active) return null
  if (active.part.kind === "empty" || active.part.kind === "banners") {
    return {
      kind: active.part.kind,
      partIndex: active.partIndex,
      partLocalTimeSec: active.partLocalTimeSec,
      partDurationSec: active.partDurationSec,
    }
  }
  const track = computeSecondaryTrackPreviewTime({
    outTimeSec: active.partLocalTimeSec,
    clipDurationSec: active.partDurationSec,
    segments: active.part.splitTimeline,
    clips: input.clips,
    syncOffsetSec: active.part.syncOffsetSec ?? 0,
    loopSecondary: Boolean(active.part.loopSecondary),
    secondarySources: input.secondarySources,
    secondaryDurations: input.secondaryDurations,
  })
  return {
    kind: "broll",
    partIndex: active.partIndex,
    partLocalTimeSec: active.partLocalTimeSec,
    partDurationSec: active.partDurationSec,
    ...track,
  }
}

export interface RemapSplitPartsResult {
  splitParts: SplitPart[]
  ambiguousCutIndices: number[]
}

/**
 * Maps edited primary segments back to their originating SplitPart via canonical source spans.
 * Removes a part only when all its primary cuts are deleted. Flags cuts outside member bounds
 * or spanning multiple parts as ambiguous so B-roll is never silently reassigned by shifted indices.
 */
export function remapSplitPartsAfterPrimaryEdit(input: {
  previousPrimarySegments: ReadonlyArray<MediaCutSegment>
  nextPrimarySegments: ReadonlyArray<MediaCutSegment>
  previousSplitParts: ReadonlyArray<SplitPart>
  clips?: SplitScreenClipSource[]
}): RemapSplitPartsResult {
  const { previousPrimarySegments, nextPrimarySegments, previousSplitParts, clips = [] } = input
  if (previousSplitParts.length === 0 || nextPrimarySegments.length === 0) {
    return { splitParts: [], ambiguousCutIndices: [] }
  }

  // Shared single-part plan keeps ownership over all primary cuts and preserves raw B-roll plan.
  if (previousSplitParts.length === 1) {
    const only = previousSplitParts[0]
    const allIndices = nextPrimarySegments.map((_, i) => i)
    if (only.kind === "broll" && only.splitTimeline.length === 0 && clips.length > 0) {
      const prevDuration = primaryOutputDuration([...previousPrimarySegments])
      const frozen = resolveSecondarySegments(undefined, clips, prevDuration, {
        loopSecondary: Boolean(only.loopSecondary),
      })
      return {
        splitParts: [
          {
            ...only,
            primaryCutIndices: allIndices,
            splitTimeline: frozen,
          },
        ],
        ambiguousCutIndices: [],
      }
    }
    return {
      splitParts: [{ ...only, primaryCutIndices: allIndices }],
      ambiguousCutIndices: [],
    }
  }

  const origCutToPart = new Map<number, number>()
  previousSplitParts.forEach((part, partIdx) => {
    for (const cutIdx of part.primaryCutIndices) {
      origCutToPart.set(cutIdx, partIdx)
    }
  })

  const nextIndicesByPart = new Map<number, number[]>()
  const ambiguousCutIndices: number[] = []

  nextPrimarySegments.forEach((seg, nextIdx) => {
    const matchedParts = new Set<number>()
    let coveredByOrig = false
    for (let origIdx = 0; origIdx < previousPrimarySegments.length; origIdx += 1) {
      const orig = previousPrimarySegments[origIdx]
      const overlap = Math.min(seg.endSec, orig.endSec) - Math.max(seg.startSec, orig.startSec)
      if (overlap > OVERLAP_TOLERANCE_SEC) {
        const pIdx = origCutToPart.get(origIdx)
        if (pIdx !== undefined) {
          matchedParts.add(pIdx)
        }
        if (
          seg.startSec >= orig.startSec - OVERLAP_TOLERANCE_SEC &&
          seg.endSec <= orig.endSec + OVERLAP_TOLERANCE_SEC
        ) {
          coveredByOrig = true
        }
      }
    }
    if (matchedParts.size === 1 && coveredByOrig) {
      const [owner] = Array.from(matchedParts)
      const list = nextIndicesByPart.get(owner)
      if (list) list.push(nextIdx)
      else nextIndicesByPart.set(owner, [nextIdx])
    } else {
      ambiguousCutIndices.push(nextIdx)
    }
  })

  const rebuilt: SplitPart[] = []
  previousSplitParts.forEach((part, partIdx) => {
    const indices = nextIndicesByPart.get(partIdx)
    if (!indices || indices.length === 0) return
    if (part.kind === "broll" && part.splitTimeline.length === 0 && clips.length > 0) {
      const prevDuration = primaryOutputDuration(
        part.primaryCutIndices
          .map((i) => previousPrimarySegments[i])
          .filter((seg): seg is MediaCutSegment => Boolean(seg)),
      )
      rebuilt.push({
        ...part,
        primaryCutIndices: indices,
        splitTimeline: resolveSecondarySegments(undefined, clips, prevDuration, {
          loopSecondary: Boolean(part.loopSecondary),
        }),
      })
    } else {
      rebuilt.push({
        ...part,
        primaryCutIndices: indices,
      })
    }
  })

  rebuilt.sort((a, b) => a.primaryCutIndices[0] - b.primaryCutIndices[0])
  return { splitParts: rebuilt, ambiguousCutIndices }
}

/** Timed 3-panel banners: the `banners` part owning the primary cut under the output playhead, else null. */
export function activeSplitPartBanners(
  splitParts: readonly SplitPart[] | null | undefined,
  primarySegments: MediaCutSegment[],
  outTimeSec: number,
): Extract<SplitPart, { kind: "banners" }>["panelImages"] | null {
  if (!splitParts?.length) return null
  const cutIdx = primaryOutputToSource(primarySegments, Math.max(0, outTimeSec)).segmentIndex
  for (const part of splitParts) {
    if (part.kind === "banners" && part.primaryCutIndices.includes(cutIdx)) return part.panelImages ?? null
  }
  return null
}
