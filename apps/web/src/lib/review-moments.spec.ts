import assert from "node:assert/strict"
import { advancePlayback, initialPlayback, type PlaybackAction } from "./review-playback.ts"
import {
  activeRunMomentKeys,
  effectiveDemoClipsRemaining,
  enqueueMoment,
  failedRunMomentKeys,
  findMatchingClip,
  mergedGroupKey,
  momentKey,
  removeQueuedMoment,
  resolveMomentState,
  reviewRangeKey,
} from "./review-moments.ts"

// 1. Stable moment keys with 0.1s rounding
assert.equal(momentKey(12.04, 58.06), "12-58.1")
assert.equal(momentKey(12, 58.1), "12-58.1")

// 2. Clip matching within tolerance, ignoring soft-deleted, preferring latest on tie
const clips = [
  { id: "c-deleted", startSec: 12, endSec: 58, deletedAt: "2026-11-30T00:00:00Z" },
  { id: "c-old", startSec: 12.2, endSec: 57.9, deletedAt: null },
  { id: "c-new", startSec: 12.2, endSec: 57.9, deletedAt: null },
  { id: "c-far", startSec: 15, endSec: 65, deletedAt: null },
]
assert.equal(findMatchingClip({ start: 12, end: 58 }, clips)?.id, "c-new")
assert.equal(findMatchingClip({ start: 100, end: 140 }, clips), undefined)

// 3. Queue enqueue (dedupe + update in place) and remove
const q1 = enqueueMoment([], { key: "10-40", range: { start: 10, end: 40, title: "A" } })
const q2 = enqueueMoment(q1, { key: "50-90", range: { start: 50, end: 90, title: "B" } })
const q3 = enqueueMoment(q2, { key: "10-40", range: { start: 10, end: 40, title: "A2" } })
assert.equal(q3.length, 2)
assert.equal(q3[0].range.title, "A2")
assert.equal(q3[1].key, "50-90")
const q4 = removeQueuedMoment(q3, "10-40")
assert.deepEqual(
  q4.map((item) => item.key),
  ["50-90"],
)

// 4. Active and failed run moment keys
const activeKeys = activeRunMomentKeys({
  status: "running",
  mode: "manual",
  ranges: [{ start: 10, end: 40 }],
})
assert.equal(activeKeys.has("10-40"), true)
assert.equal(activeRunMomentKeys({ status: "done", mode: "manual", ranges: [{ start: 10, end: 40 }] }).size, 0)

const failedKeys = failedRunMomentKeys({
  status: "failed",
  mode: "manual",
  ranges: [{ start: 50, end: 90 }],
})
assert.equal(failedKeys.has("50-90"), true)
assert.equal(failedRunMomentKeys({ status: "done", mode: "manual", ranges: [{ start: 50, end: 90 }] }).size, 0)

// 5. Status precedence: generating > queued > failed > generated > idle
assert.equal(
  resolveMomentState({
    moment: { start: 12, end: 58 },
    clips,
    activeJobKeys: new Set(["12-58"]),
    failedJobKeys: new Set(["12-58"]),
    submittingKeys: new Set(),
    queuedKeys: ["12-58"],
  }).status,
  "generating",
)

const queuedState = resolveMomentState({
  moment: { start: 12, end: 58 },
  clips,
  activeJobKeys: new Set(),
  failedJobKeys: new Set(),
  submittingKeys: new Set(),
  queuedKeys: ["5-20", "12-58"],
})
assert.equal(queuedState.status, "queued")
assert.equal(queuedState.queuePosition, 2)

const failedRegenerateState = resolveMomentState({
  moment: { start: 12, end: 58 },
  clips,
  activeJobKeys: new Set(),
  failedJobKeys: new Set(["12-58"]),
  submittingKeys: new Set(),
  queuedKeys: [],
})
assert.equal(failedRegenerateState.status, "failed")
assert.equal(failedRegenerateState.clip?.id, "c-new")

const generatedState = resolveMomentState({
  moment: { start: 12, end: 58 },
  clips,
  activeJobKeys: new Set(),
  failedJobKeys: new Set(),
  submittingKeys: new Set(),
  queuedKeys: [],
})
assert.equal(generatedState.status, "generated")
assert.equal(generatedState.clip?.id, "c-new")

assert.equal(
  resolveMomentState({
    moment: { start: 200, end: 240 },
    clips,
    activeJobKeys: new Set(),
    failedJobKeys: new Set(),
    submittingKeys: new Set(),
    queuedKeys: [],
  }).status,
  "idle",
)

// 6. Demo quota accounting with active run + client queue
assert.equal(effectiveDemoClipsRemaining(null, null, 2), null)
assert.equal(
  effectiveDemoClipsRemaining(
    2,
    { status: "running", mode: "manual", pendingClipsCount: 1, clips: [{ deletedAt: null }] },
    1,
  ),
  0,
)
assert.equal(
  effectiveDemoClipsRemaining(
    3,
    { status: "done", mode: "manual", pendingClipsCount: 0, clips: [] },
    1,
  ),
  2,
)

// 7. Merged group keys stay separate from member keys and match stitched outputs
const mergedSegments = [
  { startSec: 10, endSec: 20 },
  { startSec: 100, endSec: 115 },
]
const grpKey = mergedGroupKey(["cand:0", "cue:100-115"], mergedSegments)
const rangeKey = reviewRangeKey({ start: 10, end: 115, primarySegments: mergedSegments })
assert.notEqual(grpKey, momentKey(10, 20))
assert.notEqual(rangeKey, momentKey(10, 20))
assert.notEqual(rangeKey, momentKey(100, 115))

// Active run with stitched range marks group as generating without affecting individual members
const stitchedRunKeys = activeRunMomentKeys({
  status: "running",
  mode: "manual",
  ranges: [{ start: 10, end: 115, primarySegments: mergedSegments }],
})
assert.equal(
  resolveMomentState({
    moment: { start: 10, end: 115, primarySegments: mergedSegments, memberIds: ["cand:0", "cue:100-115"] },
    clips: [],
    activeJobKeys: stitchedRunKeys,
    failedJobKeys: new Set(),
    submittingKeys: new Set(),
    queuedKeys: [],
  }).status,
  "generating",
)
assert.equal(
  resolveMomentState({
    moment: { start: 10, end: 20 },
    clips: [],
    activeJobKeys: stitchedRunKeys,
    failedJobKeys: new Set(),
    submittingKeys: new Set(),
    queuedKeys: [],
  }).status,
  "idle",
)

// Stitched clip matches by firstStart + stitchedDuration (10..35) or manualRangeIndex slot
const stitchedClips = [
  { id: "c-member", startSec: 10, endSec: 20, deletedAt: null },
  { id: "c-stitched", startSec: 10, endSec: 35, deletedAt: null, manualRangeIndex: 0 },
]
assert.equal(
  findMatchingClip({ start: 10, end: 115, primarySegments: mergedSegments }, stitchedClips)?.id,
  "c-stitched",
)
assert.equal(
  findMatchingClip(
    { start: 10, end: 115, primarySegments: mergedSegments, manualRangeIndex: 0 },
    [{ id: "c-slot", startSec: 0, endSec: 25, deletedAt: null, manualRangeIndex: 0 }],
  )?.id,
  "c-slot",
)

const cuts = [
  { startSec: 10.125, endSec: 12.125 },
  { startSec: 70, endSec: 70.2 },
  { startSec: 70.2, endSec: 76.2 },
]
let playback = initialPlayback(cuts, 0)
let now = 0
function dispatch(action: PlaybackAction, elapsed = 100) {
  const result = advancePlayback(playback, action, now += elapsed)
  playback = result.state
  return result.command
}
const sample = (currentTime: number, state = 1, elapsed = 100, op = playback.op) =>
  dispatch({ type: "state", op, currentTime, state }, elapsed)

assert.deepEqual(dispatch({ type: "ready" }), { type: "load", startSeconds: 10.125, endSeconds: 12.125, op: 1 })
sample(10.125)
sample(12.125, 3)
sample(12.125, 0)
assert.equal(playback.index, 0)
sample(10.25)
assert.deepEqual(sample(12.125, 1, 1900), { type: "load", startSeconds: 70, endSeconds: 70.2, op: 2 })
sample(12.125, 0)
sample(76.2)
sample(70.2, 0)
assert.equal(playback.index, 1)
assert.equal(playback.settled, false)
sample(70)
assert.equal(sample(70.2, 0, 200)?.type, "load")
assert.equal(playback.index, 2)
sample(70.2, 0)
sample(70.2)
assert.deepEqual(sample(76.2, 1, 6000), { type: "pause", op: 4 })
sample(76.2, 0)
sample(75)
assert.equal(playback.position, 8.2)
assert.equal(playback.ended, true)
assert.equal(playback.playing, false)
assert.equal(dispatch({ type: "replay" })?.type, "load")
sample(76.2, 1)
sample(76.2, 0)
sample(10.125, 1, 100, 1)
assert.equal(playback.settled, false)
assert.equal(playback.position, 0)
sample(10.125)
assert.equal(dispatch({ type: "toggle" })?.type, "pause")
assert.deepEqual(dispatch({ type: "scrub", position: 2 }), { type: "cue", startSeconds: 70, endSeconds: 70.2, op: 7 })
sample(70.2, 0)
sample(70, 5)
assert.equal(playback.playing, false)
assert.equal(playback.position, 2)
assert.equal(dispatch({ type: "toggle" })?.type, "load")
assert.equal(dispatch({ type: "autoplayBlocked", op: playback.op })?.type, "cue")
assert.equal(playback.playing, false)
assert.equal(playback.error, null)
assert.equal(dispatch({ type: "scrub", position: 8.2 })?.type, "pause")
assert.equal(playback.ended, true)
assert.equal(dispatch({ type: "edit", segments: cuts.slice() }), undefined)
assert.equal(dispatch({ type: "edit", segments: [cuts[0]] })?.type, "cue")
assert.equal(playback.total, 2)
assert.equal(playback.position, 0)
dispatch({ type: "replay" })
sample(76.2)
dispatch({ type: "timeout", op: playback.op }, 10_000)
assert.equal(playback.error, "timeout")
for (const code of [2, 5, 100, 101, 150, 153]) {
  playback = initialPlayback(cuts, now)
  dispatch({ type: "ready" })
  dispatch({ type: "error", code, op: playback.op })
  assert.equal(playback.error, code)
  assert.equal(playback.playing, false)
}

console.log("review-moments self-check passed")
