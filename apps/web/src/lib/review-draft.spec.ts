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
}

// 1. Save and load
saveReviewDraft(sample)
assert.deepEqual(loadReviewDraft(), sample)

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

console.log("review-draft self-check passed")
