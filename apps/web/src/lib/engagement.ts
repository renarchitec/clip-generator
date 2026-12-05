import {
  DEFAULT_HOOK_DISPLAY_MODE,
  DEFAULT_HOOK_OVERLAY_DURATION,
  HOOK_DISPLAY_MODES,
  HOOK_OVERLAY_DURATION_PRESETS,
  isClipGoal,
  LEGACY_HOOK_DISPLAY_MODE,
  MICRO_PROMPT_PRESET_IDS,
  type ClipCandidateEngagement,
  type ClipCandidateScores,
  type ClipGoal,
  type HookDisplayMode,
  type HookOverlayDuration,
  type HookPresentationSettings,
  type MicroPromptConfig,
  type MicroPromptPresetId,
  type WorkspaceEngagementSettings,
} from "@clipper/shared"
import { ENTRANCE_MS, resolveHookMotion, type HookMotionPair, type HookTextMotion } from "./hook-motion.ts"

export const YOUTUBE_CATEGORIES = [
  { id: "20", key: "gaming" },
  { id: "17", key: "sports" },
  { id: "22", key: "peopleBlogs" },
  { id: "24", key: "entertainment" },
  { id: "27", key: "education" },
  { id: "28", key: "scienceTech" },
] as const

export type YoutubeCategoryId = (typeof YOUTUBE_CATEGORIES)[number]["id"]
export type YoutubeCategoryKey = (typeof YOUTUBE_CATEGORIES)[number]["key"]
export const DEFAULT_YOUTUBE_CATEGORY_ID: YoutubeCategoryId = "22"

export function isYoutubeCategoryId(value: unknown): value is YoutubeCategoryId {
  return typeof value === "string" && YOUTUBE_CATEGORIES.some((item) => item.id === value)
}

export function normalizeYoutubeCategoryId(value: unknown): YoutubeCategoryId | undefined {
  return isYoutubeCategoryId(value) ? value : undefined
}

export function isHookDisplayMode(value: unknown): value is HookDisplayMode {
  return typeof value === "string" && (HOOK_DISPLAY_MODES as readonly string[]).includes(value)
}

export function normalizeHookDisplayMode(
  value: unknown,
  fallback: HookDisplayMode = DEFAULT_HOOK_DISPLAY_MODE,
): HookDisplayMode {
  return isHookDisplayMode(value) ? value : fallback
}

export function resolveEditorHookDisplayMode(value: unknown): HookDisplayMode {
  return isHookDisplayMode(value) ? value : LEGACY_HOOK_DISPLAY_MODE
}

export function normalizeHookOverlayDuration(value: unknown): HookOverlayDuration {
  if (value === "full_clip") return "full_clip"
  if (typeof value === "number" && Number.isFinite(value) && value >= 0.5 && value <= 60) {
    return Math.round(value * 10) / 10
  }
  return DEFAULT_HOOK_OVERLAY_DURATION
}

export function isMicroPromptPresetId(value: unknown): value is MicroPromptPresetId {
  return typeof value === "string" && (MICRO_PROMPT_PRESET_IDS as readonly string[]).includes(value)
}

export const MICRO_PROMPT_TEXT_MAX = 120

export function normalizeMicroPrompt(raw: unknown): MicroPromptConfig | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined
  const value = raw as Partial<MicroPromptConfig>
  const presetId: MicroPromptPresetId = isMicroPromptPresetId(value.presetId) ? value.presetId : "debate"
  const enabled = typeof value.enabled === "boolean" ? value.enabled : false
  const text =
    typeof value.text === "string"
      ? value.text.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, MICRO_PROMPT_TEXT_MAX).trim()
      : undefined
  if (!enabled && !text && !isMicroPromptPresetId(value.presetId)) return undefined
  return {
    presetId,
    enabled,
    ...(text ? { text } : {}),
  }
}

export function normalizeWorkspaceEngagementSettings(raw: unknown): WorkspaceEngagementSettings {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {}
  const fields = raw as Record<string, unknown>
  const out: WorkspaceEngagementSettings = {}
  const category = normalizeYoutubeCategoryId(fields.youtubeCategoryId)
  if (category) out.youtubeCategoryId = category
  if (isHookDisplayMode(fields.hookDisplayMode)) out.hookDisplayMode = fields.hookDisplayMode
  if (fields.hookOverlayDuration !== undefined) {
    out.hookOverlayDuration = normalizeHookOverlayDuration(fields.hookOverlayDuration)
  }
  const microPrompt = normalizeMicroPrompt(fields.microPrompt)
  if (microPrompt) out.microPrompt = microPrompt
  return out
}

export function extractWorkspaceEngagement(workspace: {
  youtubeCategoryId?: string
  hookDisplayMode?: HookDisplayMode
  hookOverlayDuration?: HookOverlayDuration
  microPrompt?: MicroPromptConfig
  preset?: WorkspaceEngagementSettings | null
} | null | undefined): WorkspaceEngagementSettings {
  if (!workspace) return {}
  const fromPreset = normalizeWorkspaceEngagementSettings(workspace.preset)
  const fromRoot = normalizeWorkspaceEngagementSettings(workspace)
  return { ...fromPreset, ...fromRoot }
}

export const CANDIDATE_SORT_OPTIONS = [
  "best_for_goal",
  "highest_debate",
  "highest_share_save",
  "viral_reach",
] as const
export type CandidateSortOption = (typeof CANDIDATE_SORT_OPTIONS)[number]

function clampScore(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null
  return Math.max(0, Math.min(100, Math.round(value)))
}

export function subScoreForGoal(scores: ClipCandidateScores | undefined, goal: ClipGoal): number | null {
  if (!scores) return null
  switch (goal) {
    case "debate_comment":
      return clampScore(scores.debatePotential)
    case "share_save":
      return clampScore(scores.shareSavePotential)
    case "follow_series":
      return clampScore(scores.followWorthiness)
    case "reach":
      return clampScore(scores.hookStrength)
  }
}

export function primarySubScoreForGoal(
  candidate: ClipCandidateEngagement,
  selectedGoal: ClipGoal,
): { goal: ClipGoal; score: number } | null {
  const direct = subScoreForGoal(candidate.scores, selectedGoal)
  if (direct !== null) return { goal: selectedGoal, score: direct }
  if (isClipGoal(candidate.primaryGoalFit)) {
    const fitScore = subScoreForGoal(candidate.scores, candidate.primaryGoalFit)
    if (fitScore !== null) return { goal: candidate.primaryGoalFit, score: fitScore }
  }
  return null
}

type SortableCandidate = ClipCandidateEngagement & { viralScore?: number | null }

function candidateSortRank(
  candidate: SortableCandidate,
  sort: CandidateSortOption,
  goal: ClipGoal,
): [number, number, number] {
  const viral = clampScore(candidate.viralScore) ?? -1
  if (sort === "viral_reach") {
    const hook = clampScore(candidate.scores?.hookStrength) ?? -1
    const primary = viral >= 0 ? viral : hook
    return [primary >= 0 ? 1 : 0, primary, hook]
  }
  if (sort === "highest_debate") {
    const debate = clampScore(candidate.scores?.debatePotential)
    return [debate !== null ? 1 : 0, debate ?? viral, viral]
  }
  if (sort === "highest_share_save") {
    const shareSave = clampScore(candidate.scores?.shareSavePotential)
    return [shareSave !== null ? 1 : 0, shareSave ?? viral, viral]
  }
  const goalScore = subScoreForGoal(candidate.scores, goal)
  if (goalScore !== null) {
    return [2, goalScore, viral]
  }
  // Graceful fallback when candidate has no sub-scores: prefer matching primaryGoalFit, then viralScore.
  return [candidate.primaryGoalFit === goal ? 1 : 0, viral, viral]
}

export function sortReviewCandidates<T extends SortableCandidate>(
  candidates: readonly T[],
  sort: CandidateSortOption,
  goal: ClipGoal,
): Array<{ candidate: T; originalIndex: number }> {
  return candidates
    .map((candidate, originalIndex) => ({
      candidate,
      originalIndex,
      rank: candidateSortRank(candidate, sort, goal),
    }))
    .sort((a, b) => {
      if (b.rank[0] !== a.rank[0]) return b.rank[0] - a.rank[0]
      if (b.rank[1] !== a.rank[1]) return b.rank[1] - a.rank[1]
      if (b.rank[2] !== a.rank[2]) return b.rank[2] - a.rank[2]
      return a.originalIndex - b.originalIndex
    })
    .map(({ candidate, originalIndex }) => ({ candidate, originalIndex }))
}

export const BATCH_SCHEDULE_ORDERS = ["viral", "mix_engagement"] as const
export type BatchScheduleOrder = (typeof BATCH_SCHEDULE_ORDERS)[number]

export type EngagementBucket = "debate" | "share_save" | "reach_series"

type BatchSortableClip = ClipCandidateEngagement & { viralScore?: number | null }

export function clipEngagementBucket(clip: BatchSortableClip): EngagementBucket {
  if (clip.primaryGoalFit === "debate_comment") return "debate"
  if (clip.primaryGoalFit === "share_save") return "share_save"
  if (clip.primaryGoalFit === "reach" || clip.primaryGoalFit === "follow_series") return "reach_series"
  const s = clip.scores
  if (s) {
    const debate = clampScore(s.debatePotential) ?? -1
    const shareSave = clampScore(s.shareSavePotential) ?? -1
    const reachSeries = Math.max(clampScore(s.hookStrength) ?? -1, clampScore(s.followWorthiness) ?? -1)
    if (debate >= shareSave && debate >= reachSeries && debate >= 0) return "debate"
    if (shareSave >= debate && shareSave >= reachSeries && shareSave >= 0) return "share_save"
  }
  return "reach_series"
}

function bucketScore(clip: BatchSortableClip, bucket: EngagementBucket): number {
  const viral = clampScore(clip.viralScore) ?? -Infinity
  const s = clip.scores
  if (!s) return viral
  if (bucket === "debate") return clampScore(s.debatePotential) ?? viral
  if (bucket === "share_save") return clampScore(s.shareSavePotential) ?? viral
  const reach = clampScore(s.hookStrength)
  const follow = clampScore(s.followWorthiness)
  if (reach !== null || follow !== null) return Math.max(reach ?? -Infinity, follow ?? -Infinity)
  return viral
}

export function orderClipsForBatch<T extends BatchSortableClip>(
  clips: readonly T[],
  order: BatchScheduleOrder,
): T[] {
  if (order === "viral") {
    return clips
      .map((clip, originalIndex) => ({ clip, originalIndex }))
      .sort((a, b) => {
        const scoreA = typeof a.clip.viralScore === "number" && Number.isFinite(a.clip.viralScore) ? a.clip.viralScore : -Infinity
        const scoreB = typeof b.clip.viralScore === "number" && Number.isFinite(b.clip.viralScore) ? b.clip.viralScore : -Infinity
        if (scoreB !== scoreA) return scoreB - scoreA
        return a.originalIndex - b.originalIndex
      })
      .map((entry) => entry.clip)
  }

  const buckets: Record<EngagementBucket, Array<{ clip: T; originalIndex: number; score: number }>> = {
    debate: [],
    share_save: [],
    reach_series: [],
  }
  clips.forEach((clip, originalIndex) => {
    const bucket = clipEngagementBucket(clip)
    buckets[bucket].push({ clip, originalIndex, score: bucketScore(clip, bucket) })
  })
  const sortEntries = (entries: Array<{ clip: T; originalIndex: number; score: number }>) =>
    entries.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score
      const vA = clampScore(a.clip.viralScore) ?? -Infinity
      const vB = clampScore(b.clip.viralScore) ?? -Infinity
      if (vB !== vA) return vB - vA
      return a.originalIndex - b.originalIndex
    })
  sortEntries(buckets.debate)
  sortEntries(buckets.share_save)
  sortEntries(buckets.reach_series)

  const cycle: EngagementBucket[] = ["debate", "share_save", "reach_series"]
  const cursors: Record<EngagementBucket, number> = { debate: 0, share_save: 0, reach_series: 0 }
  const result: T[] = []
  while (result.length < clips.length) {
    let progressed = false
    for (const key of cycle) {
      const idx = cursors[key]
      if (idx < buckets[key].length) {
        result.push(buckets[key][idx].clip)
        cursors[key] = idx + 1
        progressed = true
      }
    }
    if (!progressed) break
  }
  return result
}

export const LIVE_OVERLAY_FADE_OUT_MS = 400

export function hookPreviewDurationMs(
  mode: HookDisplayMode,
  overlayDuration: HookOverlayDuration,
): number {
  if (mode === "intro_card") return 900
  const normalized = normalizeHookOverlayDuration(overlayDuration)
  if (normalized === "full_clip") return 4000
  return Math.max(500, Math.round(normalized * 1000))
}

/**
 * Resolves live_overlay text motion and fade-out timing at `elapsedMs` from clip start.
 * - Under `reducedMotion`: no animated interpolation; stays opacity 1 during the active window, then 0 after duration.
 * - When `overlayDuration === "full_clip"`: never fades out.
 */
export function resolveLiveOverlayMotion(
  pair: HookMotionPair,
  elapsedMs: number,
  overlayDuration: HookOverlayDuration,
  reducedMotion = false,
): { visible: boolean; motion?: HookTextMotion } {
  const t = Math.max(0, elapsedMs)
  const normalized = normalizeHookOverlayDuration(overlayDuration)
  const durationMs =
    normalized === "full_clip"
      ? Number.POSITIVE_INFINITY
      : Math.max(500, Math.round(normalized * 1000))

  if (t >= durationMs) {
    return { visible: false, motion: { opacity: 0, scale: 1, offsetX: 0 } }
  }

  if (reducedMotion) {
    return { visible: true, motion: undefined }
  }

  // Entrance animation in the first ENTRANCE_MS when configured.
  let opacity = 1
  let scale = 1
  let offsetX = 0
  if (pair.entrance !== "none" && t < ENTRANCE_MS) {
    const enter = resolveHookMotion({ entrance: pair.entrance, exit: "none" }, t)
    if (enter) {
      opacity = enter.opacity
      scale = enter.scale
      offsetX = enter.offsetX
    }
  }

  // Fade-out timing at the tail of numeric live_overlay durations.
  if (Number.isFinite(durationMs)) {
    const fadeWindow = Math.min(LIVE_OVERLAY_FADE_OUT_MS, durationMs * 0.4)
    const fadeStart = durationMs - fadeWindow
    if (t >= fadeStart && fadeWindow > 0) {
      const progress = Math.max(0, Math.min(1, (t - fadeStart) / fadeWindow))
      // Cubic ease-in fade-out matches existing hook motion fade curve.
      const fadeOpacity = Math.max(0, 1 - Math.pow(progress, 3))
      opacity = Math.min(opacity, fadeOpacity)
    }
  }

  const unchanged = opacity === 1 && scale === 1 && offsetX === 0
  return {
    visible: opacity > 0.001,
    motion: unchanged ? undefined : { opacity, scale, offsetX },
  }
}

export {
  DEFAULT_HOOK_DISPLAY_MODE,
  DEFAULT_HOOK_OVERLAY_DURATION,
  HOOK_DISPLAY_MODES,
  HOOK_OVERLAY_DURATION_PRESETS,
  LEGACY_HOOK_DISPLAY_MODE,
  MICRO_PROMPT_PRESET_IDS,
  type HookDisplayMode,
  type HookOverlayDuration,
  type HookPresentationSettings,
  type MicroPromptConfig,
  type MicroPromptPresetId,
  type WorkspaceEngagementSettings,
}
