import assert from "node:assert/strict"
import test from "node:test"
import { CAPTION_PRESET_STYLES, liveHookCenter, resolveMicroPromptText } from "@clipper/shared"
import {
  clipEngagementBucket,
  extractWorkspaceEngagement,
  hookPreviewDurationMs,
  normalizeHookOverlayDuration,
  normalizeMicroPrompt,
  normalizeYoutubeCategoryId,
  orderClipsForBatch,
  primarySubScoreForGoal,
  resolveEditorHookDisplayMode,
  resolveLiveOverlayMotion,
  sortReviewCandidates,
} from "./engagement.ts"

test("live hook placement keeps the legacy top and clears caption, badge and seam bands", () => {
  const caption = CAPTION_PRESET_STYLES.hook
  assert.equal(liveHookCenter(null).center, undefined)
  assert.equal(liveHookCenter("top").center, undefined)
  assert.equal(liveHookCenter("middle").center, 0.5)
  assert.equal(liveHookCenter("bottom").center, 0.75)
  assert.ok(Math.abs(liveHookCenter("bottom", caption).center! - 0.6216667) < 1e-6)
  assert.ok(Math.abs(liveHookCenter("bottom", caption, false, false, 0.62).center! - 0.535) < 1e-6)
  assert.equal(liveHookCenter("middle", caption, true).overlapsCaptions, true)
  assert.equal(liveHookCenter("middle", caption).overlapsCaptions, false)
  assert.equal(liveHookCenter("top", { ...caption, position: "top" }).overlapsCaptions, true)

  const timedBadge = liveHookCenter("bottom", caption, false, false)
  assert.ok(Math.abs(timedBadge.center! - 0.6216667) < 1e-6)
  assert.equal(timedBadge.overlapsCaptions, false)
  const fullClipBadge = liveHookCenter("bottom", caption, false, true)
  assert.ok(Math.abs(fullClipBadge.center! - 0.585) < 1e-6)
  assert.equal(fullClipBadge.overlapsCaptions, true)
  assert.ok(liveHookCenter("bottom", caption, true, true).center! < 0.5)
})

test("sortReviewCandidates orders by goal, debate, share/save, and viral with graceful legacy fallback", () => {
  const candidates = [
    {
      title: "Legacy unscored",
      viralScore: 70,
    },
    {
      title: "Hot debate",
      viralScore: 65,
      primaryGoalFit: "debate_comment" as const,
      scores: { hookStrength: 68, debatePotential: 94, shareSavePotential: 52, followWorthiness: 60 },
    },
    {
      title: "Saveable breakdown",
      viralScore: 82,
      primaryGoalFit: "share_save" as const,
      scores: { hookStrength: 74, debatePotential: 48, shareSavePotential: 96, followWorthiness: 72 },
    },
    {
      title: "Viral hook",
      viralScore: 91,
      primaryGoalFit: "reach" as const,
      scores: { hookStrength: 93, debatePotential: 50, shareSavePotential: 64, followWorthiness: 88 },
    },
  ]

  const bestDebate = sortReviewCandidates(candidates, "best_for_goal", "debate_comment")
  assert.deepEqual(
    bestDebate.map((item) => item.originalIndex),
    [1, 3, 2, 0],
  )

  const highestShare = sortReviewCandidates(candidates, "highest_share_save", "reach")
  assert.deepEqual(
    highestShare.map((item) => item.originalIndex),
    [2, 3, 1, 0],
  )

  const viralReach = sortReviewCandidates(candidates, "viral_reach", "debate_comment")
  assert.deepEqual(
    viralReach.map((item) => item.originalIndex),
    [3, 2, 0, 1],
  )

  // Missing scores fall back safely without throwing or returning NaN.
  assert.equal(primarySubScoreForGoal(candidates[0], "debate_comment"), null)
  assert.deepEqual(primarySubScoreForGoal(candidates[1], "debate_comment"), {
    goal: "debate_comment",
    score: 94,
  })
})

test("orderClipsForBatch interleaves debate, share/save, and reach/series in mix_engagement mode", () => {
  const clips = [
    { id: "reach-1", viralScore: 95, primaryGoalFit: "reach" as const },
    { id: "reach-2", viralScore: 89, primaryGoalFit: "follow_series" as const },
    { id: "debate-1", viralScore: 84, primaryGoalFit: "debate_comment" as const },
    { id: "debate-2", viralScore: 76, primaryGoalFit: "debate_comment" as const },
    { id: "share-1", viralScore: 88, primaryGoalFit: "share_save" as const },
    { id: "legacy", viralScore: 92 },
  ]

  const viralOrder = orderClipsForBatch(clips, "viral")
  assert.deepEqual(
    viralOrder.map((c) => c.id),
    ["reach-1", "legacy", "reach-2", "share-1", "debate-1", "debate-2"],
  )

  const mixedOrder = orderClipsForBatch(clips, "mix_engagement")
  assert.deepEqual(
    mixedOrder.map((c) => c.id),
    ["debate-1", "share-1", "reach-1", "debate-2", "legacy", "reach-2"],
  )
  assert.equal(clipEngagementBucket({ viralScore: 80 }), "reach_series")
})

test("resolveLiveOverlayMotion previews fade-out timing, full_clip, and prefers-reduced-motion", () => {
  const noMotion = { entrance: "none", exit: "none" } as const
  const fadeEnter = { entrance: "fade", exit: "none" } as const

  // Active hold in 3.2s overlay
  assert.deepEqual(resolveLiveOverlayMotion(noMotion, 1000, 3.2, false), {
    visible: true,
    motion: undefined,
  })
  // Inside tail fade-out window (2800..3200ms)
  const fading = resolveLiveOverlayMotion(noMotion, 3000, 3.2, false)
  assert.equal(fading.visible, true)
  assert.ok(fading.motion && fading.motion.opacity > 0 && fading.motion.opacity < 1)
  // Past 3.2s -> hidden
  const ended = resolveLiveOverlayMotion(noMotion, 3200, 3.2, false)
  assert.equal(ended.visible, false)
  assert.equal(ended.motion?.opacity, 0)

  // full_clip stays visible indefinitely
  assert.deepEqual(resolveLiveOverlayMotion(noMotion, 60_000, "full_clip", false), {
    visible: true,
    motion: undefined,
  })

  // Reduced motion disables entrance/fade interpolation but still hides after duration
  assert.deepEqual(resolveLiveOverlayMotion(fadeEnter, 50, 3.2, true), {
    visible: true,
    motion: undefined,
  })
  assert.deepEqual(resolveLiveOverlayMotion(fadeEnter, 3000, 3.2, true), {
    visible: true,
    motion: undefined,
  })
  assert.equal(resolveLiveOverlayMotion(fadeEnter, 3200, 3.2, true).visible, false)

  assert.equal(hookPreviewDurationMs("intro_card", 3.2), 900)
  assert.equal(hookPreviewDurationMs("live_overlay", 2.5), 2500)
  assert.equal(hookPreviewDurationMs("live_overlay", "full_clip"), 4000)
})

test("workspace engagement normalization handles legacy intro_card, YouTube category, and micro-prompt placeholders", () => {
  assert.equal(resolveEditorHookDisplayMode(undefined), "intro_card")
  assert.equal(resolveEditorHookDisplayMode("live_overlay"), "live_overlay")
  assert.equal(normalizeYoutubeCategoryId("20"), "20")
  assert.equal(normalizeYoutubeCategoryId("99"), undefined)
  assert.equal(normalizeHookOverlayDuration("full_clip"), "full_clip")
  assert.equal(normalizeHookOverlayDuration(4.0), 4.0)
  assert.equal(normalizeHookOverlayDuration("bad"), 3.2)

  const extracted = extractWorkspaceEngagement({
    youtubeCategoryId: "20",
    preset: {
      youtubeCategoryId: "24",
      hookDisplayMode: "live_overlay",
      hookOverlayDuration: 2.5,
      microPrompt: { presetId: "follow", enabled: true },
    },
  })
  assert.equal(extracted.youtubeCategoryId, "20")
  assert.equal(extracted.hookDisplayMode, "live_overlay")
  assert.equal(extracted.hookOverlayDuration, 2.5)
  assert.deepEqual(extracted.microPrompt, { presetId: "follow", enabled: true })

  const prompt = normalizeMicroPrompt({ presetId: "follow", enabled: true })!
  assert.equal(
    resolveMicroPromptText(prompt, "en", { niche: "Valorant", channelHandle: "@dartclip" }),
    "Daily Valorant clips → Follow @dartclip",
  )
})
