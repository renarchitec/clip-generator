import type { JobRangePayload, JobSnapshot } from "@/lib/api"
import type { MediaCutSegment } from "./split-screen.ts"
import { primaryOutputDuration } from "./split-cuts.ts"

export type ReviewMomentRange = JobRangePayload

export type QueuedMoment<TRange = ReviewMomentRange> = {
  key: string
  range: TRange
}

export type MomentRenderStatus = "idle" | "queued" | "generating" | "generated" | "failed"

export type ClipTimingLike = {
  id: string
  startSec: number
  endSec: number
  deletedAt?: string | null
  manualRangeIndex?: number | null
}

export type MomentTimingInput = {
  start: number
  end: number
  primarySegments?: ReadonlyArray<MediaCutSegment> | null
  memberIds?: ReadonlyArray<string> | null
  manualRangeIndex?: number | null
}

export type MomentState<TClip extends ClipTimingLike = ClipTimingLike> = {
  status: MomentRenderStatus
  queuePosition?: number
  clip?: TClip
}

const round1 = (n: number) => Math.round(n * 10) / 10

/** Stable identifier for a review moment rounded to 0.1s precision. */
export function momentKey(start: number, end: number): string {
  return `${round1(start)}-${round1(end)}`
}

/** Canonical key for multi-cut or single ranges so stitched ranges never collide with single members. */
export function reviewRangeKey(range: {
  start: number
  end: number
  primarySegments?: ReadonlyArray<MediaCutSegment> | null
}): string {
  if (range.primarySegments && range.primarySegments.length > 1) {
    const cuts = range.primarySegments
      .map((seg) => `${round1(seg.startSec)}-${round1(seg.endSec)}`)
      .join("+")
    return `cuts:${cuts}`
  }
  return momentKey(range.start, range.end)
}

/** Group key derived from stable member IDs and canonical primary cuts. */
export function mergedGroupKey(
  memberIds: ReadonlyArray<string>,
  primarySegments: ReadonlyArray<MediaCutSegment>,
): string {
  const sortedMembers = [...memberIds].sort().join(",")
  const cuts = primarySegments
    .map((seg) => `${round1(seg.startSec)}-${round1(seg.endSec)}`)
    .join("+")
  return `group:${sortedMembers}:${cuts}`
}

/**
 * Find the best matching active clip for a review moment within tolerance (default 1.5s
 * to accommodate ffmpeg keyframe / caption boundary rounding). For stitched multi-cut
 * ranges, checks job/run slot (manualRangeIndex) first, then firstStart + stitchedDuration.
 * Ties break toward the latest clip so regenerations surface the newest clip.
 */
export function findMatchingClip<T extends ClipTimingLike>(
  moment: MomentTimingInput,
  clips: ReadonlyArray<T>,
  toleranceSec = 1.5,
): T | undefined {
  if (typeof moment.manualRangeIndex === "number" && moment.manualRangeIndex >= 0) {
    let slotMatch: T | undefined
    for (const clip of clips) {
      if (clip.deletedAt) continue
      if (clip.manualRangeIndex === moment.manualRangeIndex) {
        slotMatch = clip
      }
    }
    if (slotMatch) return slotMatch
  }

  const isMultiCut = Boolean(moment.primarySegments && moment.primarySegments.length > 1)
  const expectedStart = isMultiCut ? moment.primarySegments![0].startSec : moment.start
  const expectedEnd = isMultiCut
    ? expectedStart + primaryOutputDuration([...moment.primarySegments!])
    : moment.end

  let best: T | undefined
  let bestDelta = Number.POSITIVE_INFINITY
  for (const clip of clips) {
    if (clip.deletedAt) continue
    const startDelta = Math.abs(clip.startSec - expectedStart)
    const endDelta = Math.abs(clip.endSec - expectedEnd)
    if (startDelta <= toleranceSec && endDelta <= toleranceSec) {
      const totalDelta = startDelta + endDelta
      if (totalDelta <= bestDelta) {
        bestDelta = totalDelta
        best = clip
      }
      continue
    }
    if (!isMultiCut) continue
    const outerStartDelta = Math.abs(clip.startSec - moment.start)
    const outerEndDelta = Math.abs(clip.endSec - moment.end)
    if (outerStartDelta <= toleranceSec && outerEndDelta <= toleranceSec) {
      const totalDelta = outerStartDelta + outerEndDelta + 0.01
      if (totalDelta <= bestDelta) {
        bestDelta = totalDelta
        best = clip
      }
    }
  }
  return best
}

export function activeRunMomentKeys(
  job: Pick<JobSnapshot, "status" | "mode" | "ranges"> | null | undefined,
): Set<string> {
  if (!job || (job.status !== "queued" && job.status !== "running")) return new Set()
  if (job.mode !== "manual" || !Array.isArray(job.ranges)) return new Set()
  return new Set(job.ranges.map((range) => reviewRangeKey(range)))
}

export function failedRunMomentKeys(
  job: Pick<JobSnapshot, "status" | "mode" | "ranges"> | null | undefined,
): Set<string> {
  if (!job || job.status !== "failed") return new Set()
  if (job.mode !== "manual" || !Array.isArray(job.ranges)) return new Set()
  return new Set(job.ranges.map((range) => reviewRangeKey(range)))
}

export function enqueueMoment<TRange>(
  queue: ReadonlyArray<QueuedMoment<TRange>>,
  item: QueuedMoment<TRange>,
): QueuedMoment<TRange>[] {
  const existingIndex = queue.findIndex((entry) => entry.key === item.key)
  if (existingIndex === -1) return [...queue, item]
  return queue.map((entry, idx) => (idx === existingIndex ? item : entry))
}

export function removeQueuedMoment<TRange>(
  queue: ReadonlyArray<QueuedMoment<TRange>>,
  key: string,
): QueuedMoment<TRange>[] {
  const next = queue.filter((entry) => entry.key !== key)
  return next.length === queue.length ? [...queue] : next
}

export function resolveMomentState<TClip extends ClipTimingLike>(input: {
  moment: MomentTimingInput
  clips: ReadonlyArray<TClip>
  activeJobKeys: ReadonlySet<string>
  failedJobKeys: ReadonlySet<string>
  submittingKeys: ReadonlySet<string>
  queuedKeys: ReadonlyArray<string>
}): MomentState<TClip> {
  const rangeKey = reviewRangeKey(input.moment)
  const groupKey =
    input.moment.memberIds &&
    input.moment.memberIds.length >= 2 &&
    input.moment.primarySegments &&
    input.moment.primarySegments.length > 0
      ? mergedGroupKey(input.moment.memberIds, input.moment.primarySegments)
      : null
  const keysToCheck = groupKey ? [groupKey, rangeKey] : [rangeKey]
  const clip = findMatchingClip(input.moment, input.clips)

  if (keysToCheck.some((k) => input.submittingKeys.has(k) || input.activeJobKeys.has(k))) {
    return { status: "generating", ...(clip ? { clip } : {}) }
  }

  for (const k of keysToCheck) {
    const queueIndex = input.queuedKeys.indexOf(k)
    if (queueIndex !== -1) {
      return { status: "queued", queuePosition: queueIndex + 1, ...(clip ? { clip } : {}) }
    }
  }

  if (keysToCheck.some((k) => input.failedJobKeys.has(k))) {
    return { status: "failed", ...(clip ? { clip } : {}) }
  }

  if (clip) {
    return { status: "generated", clip }
  }

  return { status: "idle" }
}

export function effectiveDemoClipsRemaining(
  demoRemainingClips: number | null,
  reviewJob:
    | (Pick<JobSnapshot, "status" | "mode" | "clipCount" | "ranges" | "pendingClipsCount"> & {
        clips: ReadonlyArray<{ deletedAt?: string | null }>
      })
    | null
    | undefined,
  queuedCount: number,
): number | null {
  if (demoRemainingClips === null) return null
  let pendingInActiveRun = 0
  if (reviewJob && (reviewJob.status === "queued" || reviewJob.status === "running")) {
    if (typeof reviewJob.pendingClipsCount === "number") {
      pendingInActiveRun = Math.max(0, reviewJob.pendingClipsCount)
    } else {
      const expected =
        reviewJob.mode === "manual" && reviewJob.ranges?.length
          ? reviewJob.ranges.length
          : (reviewJob.clipCount ?? 1)
      const activeClips = reviewJob.clips.filter((clip) => !clip.deletedAt).length
      pendingInActiveRun = Math.max(0, expected - activeClips)
    }
  }
  return Math.max(0, demoRemainingClips - pendingInActiveRun - Math.max(0, queuedCount))
}
