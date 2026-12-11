import { primarySegmentFrames } from "./editor-nle.ts"
import type { SecondarySourcePreview } from "./clip-editor.ts"
import { isValidClipSource } from "./review-image.ts"
import {
  clampSplitSyncOffset,
  type MediaCutSegment,
  type SplitScreenClipSource,
  type SplitScreenSegment,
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
        const clippedEnd = round3(Math.min(dur, seg.atEnd))
        const atEnd = clippedEnd - atStart >= MIN_SEGMENT_SEC - EPS ? clippedEnd : round3(seg.atEnd)
        if (clippedEnd - atStart < MIN_SEGMENT_SEC - FRAME_SEC / 2 - 0.001) continue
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
      : seg.sourceEndSec == null ? clipDur : seg.atEnd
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
  const lastRenderEnd = last.sourceEndSec == null ? clipDur : last.atEnd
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

export type CombineManualRowsResult<TRow> =
  | {
      ok: true
      row: TRow
      parts: ManualRangePart[]
      segments: MediaCutSegment[]
    }
  | {
      ok: false
      reason: "need_multiple" | "incomplete" | ManualRowIssueCode
      overlapPartIndex?: number | null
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
  },
>(
  rows: ReadonlyArray<TRow>,
  options?: ManualRangeValidationOptions,
): CombineManualRowsResult<TRow> {
  if (rows.length < 2) {
    return { ok: false, reason: "need_multiple" }
  }
  const parseManual = options?.dvrWindow ? parseManualDvrTime : parseTimeInput
  const collected: Array<{ part: ManualRangePart; startSec: number; endSec: number }> = []

  for (const row of rows) {
    if (!row.parts.length) return { ok: false, reason: "incomplete" }
    for (const part of row.parts) {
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
      collected.push({ part, startSec, endSec })
    }
  }

  collected.sort((a, b) => a.startSec - b.startSec || a.endSec - b.endSec)
  const seenPartIds = new Set<string>()
  const sortedParts = collected.map((entry) => ({
    id: pickUniqueId(entry.part.id, seenPartIds, () => createManualRangeId("part"), "part"),
    start: entry.part.start,
    end: entry.part.end,
  }))

  const validation = validateManualRangeParts(sortedParts, options)
  if (!validation.valid || !validation.segments) {
    return {
      ok: false,
      reason: validation.issue ?? "incomplete",
      overlapPartIndex: validation.firstOverlapPartIndex,
    }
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
    splitTimeline: undefined,
  }

  return {
    ok: true,
    row: combined,
    parts: sortedParts,
    segments: validation.segments,
  }
}
