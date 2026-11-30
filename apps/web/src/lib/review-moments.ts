import type { JobSnapshot } from "@/lib/api"
import type { SplitScreenSegment, ThreePanelImages } from "@/lib/split-screen"

export type ReviewMomentRange = {
  start: number
  end: number
  title?: string
  reason?: string
  hookText?: string
  splitTimeline?: SplitScreenSegment[]
  panelImages?: ThreePanelImages
}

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
}

export type MomentState<TClip extends ClipTimingLike = ClipTimingLike> = {
  status: MomentRenderStatus
  queuePosition?: number
  clip?: TClip
}

/** Stable identifier for a review moment rounded to 0.1s precision. */
export function momentKey(start: number, end: number): string {
  const round = (n: number) => Math.round(n * 10) / 10
  return `${round(start)}-${round(end)}`
}

/**
 * Find the best matching active clip for a review moment within tolerance (default 1.5s
 * to accommodate ffmpeg keyframe / caption boundary rounding). Ties break toward the
 * latest clip so regenerations surface the newest clip.
 */
export function findMatchingClip<T extends ClipTimingLike>(
  moment: { start: number; end: number },
  clips: ReadonlyArray<T>,
  toleranceSec = 1.5,
): T | undefined {
  let best: T | undefined
  let bestDelta = Number.POSITIVE_INFINITY
  for (const clip of clips) {
    if (clip.deletedAt) continue
    const startDelta = Math.abs(clip.startSec - moment.start)
    const endDelta = Math.abs(clip.endSec - moment.end)
    if (startDelta > toleranceSec || endDelta > toleranceSec) continue
    const totalDelta = startDelta + endDelta
    if (totalDelta <= bestDelta) {
      bestDelta = totalDelta
      best = clip
    }
  }
  return best
}

export function activeRunMomentKeys(
  job: Pick<JobSnapshot, "status" | "mode" | "ranges"> | null | undefined,
): Set<string> {
  if (!job || (job.status !== "queued" && job.status !== "running")) return new Set()
  if (job.mode !== "manual" || !Array.isArray(job.ranges)) return new Set()
  return new Set(job.ranges.map((range) => momentKey(range.start, range.end)))
}

export function failedRunMomentKeys(
  job: Pick<JobSnapshot, "status" | "mode" | "ranges"> | null | undefined,
): Set<string> {
  if (!job || job.status !== "failed") return new Set()
  if (job.mode !== "manual" || !Array.isArray(job.ranges)) return new Set()
  return new Set(job.ranges.map((range) => momentKey(range.start, range.end)))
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
  moment: { start: number; end: number }
  clips: ReadonlyArray<TClip>
  activeJobKeys: ReadonlySet<string>
  failedJobKeys: ReadonlySet<string>
  submittingKeys: ReadonlySet<string>
  queuedKeys: ReadonlyArray<string>
}): MomentState<TClip> {
  const key = momentKey(input.moment.start, input.moment.end)
  const clip = findMatchingClip(input.moment, input.clips)

  if (input.submittingKeys.has(key) || input.activeJobKeys.has(key)) {
    return { status: "generating", ...(clip ? { clip } : {}) }
  }

  const queueIndex = input.queuedKeys.indexOf(key)
  if (queueIndex !== -1) {
    return { status: "queued", queuePosition: queueIndex + 1, ...(clip ? { clip } : {}) }
  }

  if (input.failedJobKeys.has(key)) {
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
