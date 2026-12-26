import assert from "node:assert/strict"
import { clearReviewDraft, loadReviewDraft, saveReviewDraft, type ReviewDraft } from "./review-draft.ts"

// Mock window.sessionStorage
const store = new Map<string, string>()
;(globalThis as unknown as { window: unknown }).window = {
  sessionStorage: {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => store.set(k, String(v)),
    removeItem: (k: string) => store.delete(k),
  },
}

const sample: ReviewDraft = {
  url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
  mode: "auto",
  reframe: "face_tracking",
  captions: true,
  twoSpeakers: false,
  facecam: false,
  aspectRatio: "9:16",
  maxSourceSec: null,
  clipCount: 3,
  duration: 45,
  description: "highlights",
  captionLanguage: "id",
  transcriptSource: "live_chat_stt",
  customHashtags: "",
  ranges: [{ start: "", end: "" }],
  reviewFirst: true,
  previewId: "prev-123",
  reviewJobId: "job-456",
  selectedCandidates: [0, 2],
  cueRanges: [{ start: 10, end: 20 }],
  selectedCueStart: 1,
  selectedCueEnd: 4,
  hookMotion: { entrance: "none", exit: "none" },
  hookOverlayPosition: "middle",
}

// 1. Save and load
saveReviewDraft(sample)
assert.deepEqual(loadReviewDraft(), sample)
store.set("clipper-review-draft", JSON.stringify({ ...sample, hookOverlayPosition: "left" }))
assert.equal(loadReviewDraft()?.hookOverlayPosition, undefined)

const centerCropSample: ReviewDraft = { ...sample, reframe: "center_crop" }
saveReviewDraft(centerCropSample)
assert.deepEqual(loadReviewDraft(), centerCropSample)

store.set("clipper-review-draft", JSON.stringify({ ...sample, twoSpeakers: undefined, facecam: undefined, aspectRatio: undefined, maxSourceSec: undefined }))
assert.equal(loadReviewDraft()?.twoSpeakers, false)
assert.equal(loadReviewDraft()?.facecam, false)
assert.equal(loadReviewDraft()?.aspectRatio, "9:16")
assert.equal(loadReviewDraft()?.maxSourceSec, null)
store.set("clipper-review-draft", JSON.stringify({ ...sample, captionLanguage: "fr", transcriptSource: "invalid" }))
assert.equal(loadReviewDraft()?.captionLanguage, "auto")
assert.equal(loadReviewDraft()?.transcriptSource, "youtube")
store.set("clipper-review-draft", JSON.stringify({ ...sample, hookMotion: { entrance: "fade", exit: "slide" } }))
assert.deepEqual(loadReviewDraft()?.hookMotion, { entrance: "fade", exit: "slide" })
const withoutMotion = { ...sample }
delete withoutMotion.hookMotion
store.set("clipper-review-draft", JSON.stringify(withoutMotion))
assert.deepEqual(loadReviewDraft()?.hookMotion, { entrance: "none", exit: "none" })

// 2. Clear
clearReviewDraft()
assert.equal(loadReviewDraft(), null)

// 3. Drop malformed
store.set("clipper-review-draft", JSON.stringify({ mode: "invalid" }))
assert.equal(loadReviewDraft(), null)
store.set("clipper-review-draft", JSON.stringify({ ...sample, ranges: [{ start: "00:00", end: "00:10", parts: [] }] }))
assert.equal(loadReviewDraft(), null)
store.set("clipper-review-draft", JSON.stringify({ ...sample, ranges: [{ start: "00:00", end: "00:10", parts: [{ start: 10, end: "00:20" }] }] }))
assert.equal(loadReviewDraft(), null)

// 4. Multi-part draft & legacy backward compatibility
const multiPartDraft: ReviewDraft = {
  ...sample,
  mode: "manual",
  ranges: [
    {
      id: "range-1",
      start: "00:10",
      end: "02:30.125",
      parts: [
        { id: "p-1", start: "00:10", end: "00:25" },
        { id: "p-2", start: "01:00", end: "01:15.5" },
        { id: "p-3", start: "02:00", end: "02:30.125" },
      ],
      primarySegments: [
        { startSec: 10, endSec: 25 },
        { startSec: 60, endSec: 75.5 },
        { startSec: 120, endSec: 150.125 },
      ],
      hookText: "Three highlights",
    },
  ],
}
saveReviewDraft(multiPartDraft)
assert.deepEqual(loadReviewDraft(), multiPartDraft)

// Legacy 2-part draft with blank secondStart/secondEnd stays readable
const legacyTwoPart = {
  ...sample,
  mode: "manual" as const,
  ranges: [{ start: "00:05", end: "00:20", secondStart: "", secondEnd: "" }],
}
store.set("clipper-review-draft", JSON.stringify(legacyTwoPart))
assert.deepEqual(loadReviewDraft()?.ranges, legacyTwoPart.ranges)

// Legacy numeric primarySegments (3+ parts) without parts field stays readable
const legacyNumericMulti = {
  ...sample,
  mode: "manual" as const,
  ranges: [
    {
      start: "00:05",
      end: "01:20",
      primarySegments: [
        { startSec: 5, endSec: 15 },
        { startSec: 30, endSec: 40 },
        { startSec: 60, endSec: 80 },
      ],
    },
  ],
}
store.set("clipper-review-draft", JSON.stringify(legacyNumericMulti))
assert.deepEqual(loadReviewDraft()?.ranges, legacyNumericMulti.ranges)

// 5. Watermarks, outroId, clip brief (description), and reviewFirst: false persistence
// Legacy draft without watermarks/outroId keeps them undefined so default prefill can run
store.set("clipper-review-draft", JSON.stringify(sample))
const legacyLoaded = loadReviewDraft()
assert.ok(legacyLoaded)
assert.equal(legacyLoaded.watermarks, undefined)
assert.equal("watermarks" in legacyLoaded, false)
assert.equal(legacyLoaded.outroId, undefined)
assert.equal("outroId" in legacyLoaded, false)

// Explicit watermark OFF ([]) and outro OFF (null) stay explicit across direct-render (reviewFirst: false)
const directPresetOffDraft: ReviewDraft = {
  ...sample,
  reviewFirst: false,
  description: "Prioritize key Q&A moments and punchlines",
  watermarks: [],
  outroId: null,
  activeTemplateId: "tpl-clean",
  previewId: "stale-prev",
  reviewJobId: "stale-job",
  selectedCandidates: [0, 1],
  cueRanges: [{ start: 5, end: 15, hookText: "stale" }],
  selectedCueStart: 2,
  selectedCueEnd: 6,
}
saveReviewDraft(directPresetOffDraft)
const loadedDirectOff = loadReviewDraft()
assert.ok(loadedDirectOff)
assert.equal(loadedDirectOff.reviewFirst, false)
assert.equal(loadedDirectOff.description, "Prioritize key Q&A moments and punchlines")
assert.deepEqual(loadedDirectOff.watermarks, [])
assert.equal(loadedDirectOff.outroId, null)
assert.equal(loadedDirectOff.activeTemplateId, "tpl-clean")
assert.equal(loadedDirectOff.previewId, null)
assert.equal(loadedDirectOff.reviewJobId, null)
assert.deepEqual(loadedDirectOff.selectedCandidates, [])
assert.deepEqual(loadedDirectOff.cueRanges, [])
assert.equal(loadedDirectOff.selectedCueStart, null)
assert.equal(loadedDirectOff.selectedCueEnd, null)

// Raw stored session with reviewFirst: false also strips stale review session IDs on load
store.set(
  "clipper-review-draft",
  JSON.stringify({
    ...sample,
    reviewFirst: false,
    description: "",
    watermarks: [],
    outroId: "  ",
    previewId: "raw-stale-prev",
    reviewJobId: "raw-stale-job",
    selectedCandidates: [1],
    cueRanges: [{ start: 10, end: 20 }],
    selectedCueStart: 0,
    selectedCueEnd: 3,
  }),
)
const loadedRawDirectEmptyBrief = loadReviewDraft()
assert.ok(loadedRawDirectEmptyBrief)
assert.equal(loadedRawDirectEmptyBrief.reviewFirst, false)
assert.equal(loadedRawDirectEmptyBrief.description, "")
assert.deepEqual(loadedRawDirectEmptyBrief.watermarks, [])
assert.equal(loadedRawDirectEmptyBrief.outroId, null)
assert.equal(loadedRawDirectEmptyBrief.previewId, null)
assert.equal(loadedRawDirectEmptyBrief.reviewJobId, null)
assert.deepEqual(loadedRawDirectEmptyBrief.selectedCandidates, [])
assert.deepEqual(loadedRawDirectEmptyBrief.cueRanges, [])
assert.equal(loadedRawDirectEmptyBrief.selectedCueStart, null)
assert.equal(loadedRawDirectEmptyBrief.selectedCueEnd, null)

// Enabled watermarks strip ephemeral layerId, clamp bounds, and preserve selected outroId
store.set(
  "clipper-review-draft",
  JSON.stringify({
    ...sample,
    description: "Keep brand intro",
    watermarks: [
      { layerId: "ephemeral-ui-1", watermarkId: "wm-1", x: 1.5, y: -0.2, scale: 0.25, opacity: 0.9 },
      {
        layerId: "ephemeral-ui-2",
        watermarkId: "wm-video",
        x: 0.5,
        y: 0.8,
        scale: 0.01,
        opacity: 0.05,
        chromaKey: { enabled: true, color: "#00ff00", similarity: 0.2, blend: 0.1 },
      },
    ],
    outroId: "outro-99",
  }),
)
const loadedWithAssets = loadReviewDraft()
assert.ok(loadedWithAssets)
assert.equal(loadedWithAssets.description, "Keep brand intro")
assert.equal(loadedWithAssets.outroId, "outro-99")
assert.deepEqual(loadedWithAssets.watermarks, [
  { watermarkId: "wm-1", x: 1, y: 0, scale: 0.25, opacity: 0.9 },
  {
    watermarkId: "wm-video",
    x: 0.5,
    y: 0.8,
    scale: 0.03,
    opacity: 0.1,
    chromaKey: { enabled: true, color: "#00FF00", similarity: 0.2, blend: 0.1 },
  },
])

// 5. Review merge groups & per-moment edits persist by previewId and reset on preview change
const mergedDraft: ReviewDraft = {
  ...sample,
  previewId: "prev-merge-1",
  reviewState: {
    previewId: "prev-merge-1",
    groups: [
      {
        id: "grp-1",
        memberIds: ["cand:0", "cue:40-55"],
        title: "Combined Highlight",
        hookText: "",
        hookCleared: true,
        splitScope: "keep",
        sharedTimeline: [{ atStart: 0, atEnd: 25, clipId: "b1", sourceStartSec: 0 }],
        sharedSyncOffsetSec: -1.5,
        sharedLoopSecondary: true,
      },
    ],
    candidateEdits: {
      0: {
        start: 10,
        end: 20,
        syncOffsetSec: 2,
        loopSecondary: true,
        splitTimeline: [{ atStart: 0, atEnd: 10, clipId: "b2", sourceStartSec: 1 }],
      },
    },
    cueEdits: {
      "40-55": {
        syncOffsetSec: 0,
        loopSecondary: false,
      },
    },
  },
}
saveReviewDraft(mergedDraft)
const reloadedMerged = loadReviewDraft()
assert.deepEqual(reloadedMerged?.reviewState, mergedDraft.reviewState)

// Preview ID change drops stale reviewState cleanly
saveReviewDraft({ ...mergedDraft, previewId: "prev-merge-2" })
assert.equal(loadReviewDraft()?.reviewState, undefined)

// Turning off reviewFirst clears reviewState
saveReviewDraft({ ...mergedDraft, reviewFirst: false })
assert.equal(loadReviewDraft()?.reviewState, undefined)

// Layered Free Canvas crop round-trips; legacy crop stays legacy; invalid layers drop to null.
const layeredCrop = {
  layers: [
    { x: 0, y: 0, width: 1, height: 1, outX: 0, outY: 0, outWidth: 1, outHeight: 1 },
    { x: 0.6, y: 0.1, width: 0.3, height: 0.3, outX: 0.62, outY: 0.05, outWidth: 0.33, outHeight: 0.26 },
  ],
}
saveReviewDraft({ ...sample, reframe: "free_crop", freeCrop: layeredCrop })
assert.deepEqual(loadReviewDraft()?.freeCrop, layeredCrop)
saveReviewDraft({ ...sample, reframe: "free_crop", freeCrop: { centerX: 0.3, centerY: 0.5, scale: 2 } })
assert.deepEqual(loadReviewDraft()?.freeCrop, { centerX: 0.3, centerY: 0.5, scale: 2 })
saveReviewDraft({ ...sample, reframe: "free_crop", freeCrop: { layers: [] } as never })
assert.equal(loadReviewDraft()?.freeCrop, null)

console.log("review-draft self-check passed")
