import {
  SPLIT_SCREEN_MAX_CLIPS,
  type PrimaryMediaSource,
  type SplitScreenClipSource,
  type SplitScreenConfig,
  type SplitScreenSegment,
} from './split-screen.ts'

type Candidate = { start: number; end: number; title: string; reason: string }
type Cue = { start: number; end: number; text: string }

export function discussionPrompt(candidate: Candidate, cues: Cue[]) {
  const clean = (s: string) => s.replace(/\s+/g, ' ').trim()
  const lines = cues
    .filter((c) => c.start < candidate.end && c.end > candidate.start && c.end > candidate.start)
    .map((c) => clean(c.text))
    .filter(Boolean)
  if (!lines.length || candidate.end <= candidate.start) return null
  const text = lines.join(' ')
  const excerpt =
    text.length <= 900
      ? text
      : [
          text.slice(0, 300),
          text.slice(Math.floor(text.length / 2) - 150, Math.floor(text.length / 2) + 150),
          text.slice(-300),
        ].join(' … ')
  return `One illustrative B-roll still for this discussion, without text or collage. Discussion: ${excerpt}\nContext: ${clean(candidate.title).slice(0, 80)}. ${clean(candidate.reason).slice(0, 120)}`
}

export function reviewImageId(previewId: string, c: Candidate) {
  return `review-${previewId}-${c.start}-${c.end}`
}

export function attachReviewImage(
  split: SplitScreenConfig,
  id: string,
  mediaId: string,
  label: string,
): SplitScreenConfig {
  if (split.clips.some((c) => c.id === id) || split.clips.length >= SPLIT_SCREEN_MAX_CLIPS) {
    return split
  }
  return {
    ...split,
    clips: [
      ...split.clips,
      { id, kind: 'upload', mediaType: 'image', mediaId, label: label.slice(0, 120) },
    ],
  }
}

export function imageSegment(id: string, c: Candidate): SplitScreenSegment[] {
  return [{ clipId: id, atStart: 0, atEnd: c.end - c.start }]
}

export function isValidClipSource(
  clip: Pick<SplitScreenClipSource, 'kind' | 'url' | 'mediaId' | 'clipId'>,
): boolean {
  if (clip.kind === 'url') return /^https?:\/\/\S+/i.test((clip.url ?? '').trim())
  if (clip.kind === 'upload') return Boolean(clip.mediaId?.trim())
  if (clip.kind === 'clip') return Boolean(clip.clipId?.trim())
  return false
}

export function mergeClipSource(
  prev: SplitScreenClipSource,
  next: PrimaryMediaSource & Partial<Pick<SplitScreenClipSource, 'startSec' | 'endSec'>>,
  opts?: { keepLabel?: boolean },
): SplitScreenClipSource {
  const kindChanged = next.kind !== prev.kind
  const sameSource =
    !kindChanged &&
    (next.kind === 'url'
      ? (next.url ?? '') === (prev.url ?? '')
      : next.kind === 'upload'
        ? next.mediaId !== undefined && next.mediaId === prev.mediaId
        : next.clipId !== undefined && next.clipId === prev.clipId)

  const label = opts?.keepLabel
    ? prev.label
    : next.label !== undefined
      ? next.label
      : kindChanged
        ? ''
        : next.kind === 'url' || sameSource
          ? prev.label
          : ''

  const merged: SplitScreenClipSource = {
    id: prev.id,
    kind: next.kind,
    label,
  }

  if (next.kind === 'url') {
    if (next.url !== undefined) merged.url = next.url
  } else if (next.kind === 'upload') {
    if (next.mediaId !== undefined) merged.mediaId = next.mediaId
    if (next.mediaType !== undefined) merged.mediaType = next.mediaType
  } else if (next.kind === 'clip') {
    if (next.clipId !== undefined) merged.clipId = next.clipId
  }

  if (next.filePath !== undefined) merged.filePath = next.filePath
  if (next.durationSec !== undefined) merged.durationSec = next.durationSec

  if (next.mediaType !== 'image') {
    const startSec = next.startSec !== undefined ? next.startSec : sameSource ? prev.startSec : undefined
    const endSec = next.endSec !== undefined ? next.endSec : sameSource ? prev.endSec : undefined
    if (startSec !== undefined) merged.startSec = startSec
    if (endSec !== undefined) merged.endSec = endSec
  }

  if (sameSource && prev.description !== undefined) {
    merged.description = prev.description
  }

  return merged
}

export function pruneSplitTimeline(
  segments: SplitScreenSegment[] | null | undefined,
  clips: ReadonlyArray<Pick<SplitScreenClipSource, 'id'>>,
): SplitScreenSegment[] {
  if (!segments?.length) return []
  const validIds = new Set(clips.map((c) => c.id))
  return segments.filter((s) => validIds.has(s.clipId))
}

let fallbackClipIdCounter = 0

export function createSplitClipId(): string {
  return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `clip-${Date.now()}-${++fallbackClipIdCounter}`
}

export function nextReviewClipId(clips: SplitScreenClipSource[]): string {
  const used = new Set(clips.map((c) => c.id))
  let n = 1
  while (used.has(`r${n}`)) n += 1
  return `r${n}`
}

export function upsertReviewClip(
  split: SplitScreenConfig,
  clip: SplitScreenClipSource,
): SplitScreenConfig {
  const normalized: SplitScreenClipSource = {
    ...clip,
    label: clip.label.trim().slice(0, 120),
  }
  const exists = split.clips.some((c) => c.id === normalized.id)
  if (exists) {
    return {
      ...split,
      clips: split.clips.map((c) => (c.id === normalized.id ? normalized : c)),
    }
  }
  if (split.clips.length >= SPLIT_SCREEN_MAX_CLIPS) return split
  return { ...split, clips: [...split.clips, normalized] }
}

export function removeReviewClip(
  split: SplitScreenConfig,
  clipId: string,
): SplitScreenConfig {
  if (!split.clips.some((c) => c.id === clipId)) return split
  return { ...split, clips: split.clips.filter((c) => c.id !== clipId) }
}

const roundSec = (value: number) => Math.round(value * 100) / 100

export function appendClipToTimeline(
  existing: SplitScreenSegment[],
  clipId: string,
  duration: number,
): SplitScreenSegment[] {
  const safeDuration = Math.max(0.1, roundSec(duration))
  const sorted = existing
    .filter((s) => s.atEnd > s.atStart)
    .slice()
    .sort((a, b) => a.atStart - b.atStart)

  if (!sorted.length) {
    return [{ clipId, atStart: 0, atEnd: safeDuration }]
  }

  // Fill the first meaningful gap if one exists
  const gaps: { atStart: number; atEnd: number }[] = []
  let cursor = 0
  for (const seg of sorted) {
    if (seg.atStart - cursor > 0.05) {
      gaps.push({ atStart: cursor, atEnd: seg.atStart })
    }
    cursor = Math.max(cursor, seg.atEnd)
  }
  if (safeDuration - cursor > 0.05) {
    gaps.push({ atStart: cursor, atEnd: safeDuration })
  }
  if (gaps.length) {
    return [
      ...sorted,
      { clipId, atStart: roundSec(gaps[0].atStart), atEnd: roundSec(gaps[0].atEnd) },
    ].sort((a, b) => a.atStart - b.atStart)
  }

  // Otherwise split the longest segment (preferring the last on ties) in half
  let splitIdx = sorted.length - 1
  let maxLen = sorted[splitIdx].atEnd - sorted[splitIdx].atStart
  for (let i = sorted.length - 2; i >= 0; i -= 1) {
    const len = sorted[i].atEnd - sorted[i].atStart
    if (len > maxLen + 0.01) {
      maxLen = len
      splitIdx = i
    }
  }
  const target = sorted[splitIdx]
  if (target.atEnd - target.atStart < 0.04) {
    return sorted.map((seg, i) => (i === splitIdx ? { ...seg, clipId, sourceStartSec: 0 } : seg))
  }
  const mid = roundSec((target.atStart + target.atEnd) / 2)
  return [
    ...sorted.slice(0, splitIdx),
    { ...target, atEnd: mid },
    { clipId, atStart: mid, atEnd: target.atEnd },
    ...sorted.slice(splitIdx + 1),
  ]
}

export function removeClipFromTimeline(
  existing: SplitScreenSegment[],
  clipId: string,
): SplitScreenSegment[] {
  return existing.filter((s) => s.clipId !== clipId)
}
