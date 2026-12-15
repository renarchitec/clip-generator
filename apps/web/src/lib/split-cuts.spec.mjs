import test from 'node:test'
import assert from 'node:assert/strict'
import {
  MANUAL_MAX_STITCHED_SEC,
  MAX_SEGMENTS,
  MIN_SEGMENT_SEC,
  buildReviewSplitParts,
  combineManualRangeRows,
  computeSecondaryTrackPreviewTime,
  computeSplitPartsPreviewTime,
  createManualRangeId,
  deletePrimarySegment,
  deleteSecondarySegment,
  hydrateManualRangeParts,
  preserveSplitTimelineOnPrimaryEdit,
  primaryOutputDuration,
  primaryOutputToSource,
  primarySourceToOutput,
  remapSplitPartsAfterPrimaryEdit,
  resolveActiveSplitPartAtOutputTime,
  resolvePrimarySegments,
  reviewPreviewSegments,
  resolveSecondarySegments,
  serializeManualRangeParts,
  sliceSecondaryTimelineForWindow,
  splitPrimaryAtOutputTime,
  splitSecondaryAtOutputTime,
  trimPrimarySegment,
  trimSecondarySegment,
  unmergeManualRangeRow,
  validateManualRangeParts,
  validateReviewMergeMembers,
  activeSplitPartBanners,
} from './split-cuts.ts'
import { formatTimeInput, parseTimeInput } from './time-input.ts'
import {
  buildPrimaryTimelineMap,
  outputFrameToSource,
  primarySegmentFrames,
  sourceToOutputFrame,
} from './editor-nle.ts'

test('Review preview uses applied raw cuts and rejects invalid ranges instead of making fallback cuts', () => {
  const range = { start: 1.125, end: 1500 }
  assert.deepEqual(reviewPreviewSegments(range), [{ startSec: 1.125, endSec: 1500 }])
  const primarySegments = [{ startSec: 1.2345, endSec: 2.5 }, { startSec: 2.5, endSec: 5 }]
  assert.equal(reviewPreviewSegments({ ...range, primarySegments }), primarySegments)
  assert.equal(reviewPreviewSegments({ ...range, primarySegments: primarySegments.slice().reverse() }), null)
  assert.equal(reviewPreviewSegments({ start: 1, end: 1 }), null)
  assert.equal(reviewPreviewSegments({ start: NaN, end: 10 }), null)
  assert.equal(reviewPreviewSegments({ start: -1, end: 2 }), null)
})

test('primary segment resolution and output/source time mapping handle deleted gaps cleanly', () => {
  const fallback = resolvePrimarySegments(10, 25, null)
  assert.deepEqual(fallback, [{ startSec: 10, endSec: 25 }])
  assert.equal(primaryOutputDuration(fallback), 15)

  // Two kept segments with a deleted 5s gap (15..20)
  const segs = resolvePrimarySegments(10, 25, [
    { startSec: 20, endSec: 25 },
    { startSec: 10, endSec: 15 },
  ])
  assert.deepEqual(segs, [
    { startSec: 10, endSec: 15 },
    { startSec: 20, endSec: 25 },
  ])
  assert.equal(primaryOutputDuration(segs), 10)

  // Output -> Source
  assert.deepEqual(primaryOutputToSource(segs, 2.5), {
    sourceTime: 12.5,
    segmentIndex: 0,
    segmentEndSource: 15,
    ended: false,
  })
  assert.deepEqual(primaryOutputToSource(segs, 5), {
    sourceTime: 20,
    segmentIndex: 1,
    segmentEndSource: 25,
    ended: false,
  })
  assert.deepEqual(primaryOutputToSource(segs, 7.5), {
    sourceTime: 22.5,
    segmentIndex: 1,
    segmentEndSource: 25,
    ended: false,
  })
  assert.deepEqual(primaryOutputToSource(segs, 10), {
    sourceTime: 25,
    segmentIndex: 1,
    segmentEndSource: 25,
    ended: true,
  })

  // Source -> Output including gap detection
  assert.deepEqual(primarySourceToOutput(segs, 8), {
    outTime: 0,
    segmentIndex: 0,
    inGap: true,
    nextSegmentStartSource: 10,
    ended: false,
  })
  assert.deepEqual(primarySourceToOutput(segs, 12), {
    outTime: 2,
    segmentIndex: 0,
    inGap: false,
    nextSegmentStartSource: 20,
    ended: false,
  })
  assert.deepEqual(primarySourceToOutput(segs, 15), {
    outTime: 5,
    segmentIndex: 1,
    inGap: true,
    nextSegmentStartSource: 20,
    ended: false,
  })
  assert.deepEqual(primarySourceToOutput(segs, 17.5), {
    outTime: 5,
    segmentIndex: 1,
    inGap: true,
    nextSegmentStartSource: 20,
    ended: false,
  })
  assert.deepEqual(primarySourceToOutput(segs, 20), {
    outTime: 5,
    segmentIndex: 1,
    inGap: false,
    nextSegmentStartSource: null,
    ended: false,
  })
  assert.deepEqual(primarySourceToOutput(segs, 25), {
    outTime: 10,
    segmentIndex: 1,
    inGap: false,
    nextSegmentStartSource: null,
    ended: true,
  })

  // Adjacent split seam (no gap) reports inGap = false
  const adjacent = [
    { startSec: 10, endSec: 15 },
    { startSec: 15, endSec: 20 },
  ]
  assert.deepEqual(primarySourceToOutput(adjacent, 15), {
    outTime: 5,
    segmentIndex: 1,
    inGap: false,
    nextSegmentStartSource: null,
    ended: false,
  })
})

test('primary split, delete, and trim enforce 0.2s minimum, non-overlap, and 30 segment cap', () => {
  const initial = [{ startSec: 10, endSec: 20 }]
  // Too close to edge -> null
  assert.equal(splitPrimaryAtOutputTime(initial, 0.1), null)
  assert.equal(splitPrimaryAtOutputTime(initial, 9.9), null)

  const split1 = splitPrimaryAtOutputTime(initial, 4)
  assert.deepEqual(split1, [
    { startSec: 10, endSec: 14 },
    { startSec: 14, endSec: 20 },
  ])
  const split2 = splitPrimaryAtOutputTime(split1, 7)
  assert.deepEqual(split2, [
    { startSec: 10, endSec: 14 },
    { startSec: 14, endSec: 17 },
    { startSec: 17, endSec: 20 },
  ])

  // Delete middle chunk
  const deleted = deletePrimarySegment(split2, 1)
  assert.deepEqual(deleted, {
    segments: [
      { startSec: 10, endSec: 14 },
      { startSec: 17, endSec: 20 },
    ],
    start: 10,
    end: 20,
  })
  // Refuses deleting last remaining segment
  assert.equal(deletePrimarySegment(initial, 0), null)

  // Trim clamping respects neighbor boundaries and MIN_SEGMENT_SEC
  const trimmedEnd = trimPrimarySegment(deleted.segments, 0, 'end', 19, 30)
  assert.deepEqual(trimmedEnd.segments[0], { startSec: 10, endSec: 17 })

  const trimmedMin = trimPrimarySegment(deleted.segments, 0, 'end', 5, 30)
  assert.deepEqual(trimmedMin.segments[0], { startSec: 10, endSec: 10 + MIN_SEGMENT_SEC })

  const trimmedMax = trimPrimarySegment(deleted.segments, 1, 'end', 99, 25)
  assert.deepEqual(trimmedMax.segments[1], { startSec: 17, endSec: 25 })

  // 30-segment cap
  const full = Array.from({ length: MAX_SEGMENTS }, (_, i) => ({
    startSec: i * 2,
    endSec: i * 2 + 1,
  }))
  assert.equal(splitPrimaryAtOutputTime(full, 0.5), null)
})

test('secondary split, delete with ripple, and trim handle sourceEndSec and syncOffsetSec', () => {
  const clips = [{ id: 'b1', kind: 'upload', label: 'B1', durationSec: 30 }]
  const base = resolveSecondarySegments(null, clips, 10)
  assert.deepEqual(base, [{ atStart: 0, atEnd: 10, clipId: 'b1', sourceStartSec: 0 }])

  // Split at t=3 and t=7 (syncOffsetSec = 0)
  const s1 = splitSecondaryAtOutputTime(base, 3, 0)
  assert.deepEqual(s1, [
    { atStart: 0, atEnd: 3, clipId: 'b1', sourceStartSec: 0, sourceEndSec: 3 },
    { atStart: 3, atEnd: 10, clipId: 'b1', sourceStartSec: 3 },
  ])
  const s2 = splitSecondaryAtOutputTime(s1, 7, 0)
  assert.deepEqual(s2, [
    { atStart: 0, atEnd: 3, clipId: 'b1', sourceStartSec: 0, sourceEndSec: 3 },
    { atStart: 3, atEnd: 7, clipId: 'b1', sourceStartSec: 3, sourceEndSec: 7 },
    { atStart: 7, atEnd: 10, clipId: 'b1', sourceStartSec: 7 },
  ])

  // Delete middle chunk -> ripples right segment left and extends uncapped tail to clipDuration
  const delMid = deleteSecondarySegment(s2, 1, 10, true)
  assert.deepEqual(delMid, [
    { atStart: 0, atEnd: 3, clipId: 'b1', sourceStartSec: 0, sourceEndSec: 3 },
    { atStart: 3, atEnd: 10, clipId: 'b1', sourceStartSec: 7 },
  ])

  // Delete last chunk -> remaining left chunk keeps explicit sourceEndSec cap (no un-deleting)
  const delTail = deleteSecondarySegment(s1, 1, 10, true)
  assert.deepEqual(delTail, [
    { atStart: 0, atEnd: 3, clipId: 'b1', sourceStartSec: 0, sourceEndSec: 3 },
  ])

  // Delete intro chunk -> ripples to 0 and extends tail to 10
  const delIntro = deleteSecondarySegment(s1, 0, 10, true)
  assert.deepEqual(delIntro, [
    { atStart: 0, atEnd: 10, clipId: 'b1', sourceStartSec: 3 },
  ])

  // Refuses deleting last remaining segment
  assert.equal(deleteSecondarySegment(base, 0, 10, true), null)

  // Split respects positive syncOffsetSec (visual t=5 with +2s delay = trackTime 3)
  const shiftedSplit = splitSecondaryAtOutputTime(base, 5, 2)
  assert.deepEqual(shiftedSplit, [
    { atStart: 0, atEnd: 3, clipId: 'b1', sourceStartSec: 0, sourceEndSec: 3 },
    { atStart: 3, atEnd: 10, clipId: 'b1', sourceStartSec: 3 },
  ])

  // Trim right edge shorter caps sourceEndSec; left edge advances sourceStartSec
  const trimmedEnd = trimSecondarySegment(base, 0, 'end', -2, 10, 30)
  assert.deepEqual(trimmedEnd, [
    { atStart: 0, atEnd: 8, clipId: 'b1', sourceStartSec: 0, sourceEndSec: 8 },
  ])
  const trimmedStart = trimSecondarySegment(trimmedEnd, 0, 'start', 2, 10, 30)
  assert.deepEqual(trimmedStart, [
    { atStart: 0, atEnd: 6, clipId: 'b1', sourceStartSec: 2, sourceEndSec: 8 },
  ])
  // Reversible back to sourceStartSec 0
  const extendedStart = trimSecondarySegment(trimmedStart, 0, 'start', -2, 10, 30)
  assert.deepEqual(extendedStart, [
    { atStart: 0, atEnd: 8, clipId: 'b1', sourceStartSec: 0, sourceEndSec: 8 },
  ])
})

test('computeSecondaryTrackPreviewTime aligns multi-segment cuts, syncOffsetSec, sourceEndSec hold, and legacy loop', () => {
  const clips = [
    { id: 'b1', kind: 'url', label: 'B1', startSec: 10, durationSec: 40 },
    { id: 'b2', kind: 'upload', label: 'B2', startSec: 5, durationSec: 20 },
  ]
  const secondarySources = {
    b1: { url: '/clips/c1/editor/source?secondaryClipId=b1', timelineOffset: 10 },
  }
  const segments = [
    { atStart: 0, atEnd: 3, clipId: 'b1', sourceStartSec: 0, sourceEndSec: 2 },
    { atStart: 3, atEnd: 8, clipId: 'b2', sourceStartSec: 4 },
  ]

  // Positive syncOffsetSec = +1.5s: waiting during lead-in
  assert.deepEqual(
    computeSecondaryTrackPreviewTime({
      outTimeSec: 0.5,
      clipDurationSec: 10,
      segments,
      clips,
      syncOffsetSec: 1.5,
      secondarySources,
    }),
    { clipId: 'b1', segmentIndex: 0, elementTime: 0, state: 'waiting', waitRemainingSec: 1 },
  )

  // Inside seg 0 playing (t=2.5 -> local 1.0)
  assert.deepEqual(
    computeSecondaryTrackPreviewTime({
      outTimeSec: 2.5,
      clipDurationSec: 10,
      segments,
      clips,
      syncOffsetSec: 1.5,
      secondarySources,
    }),
    { clipId: 'b1', segmentIndex: 0, elementTime: 1, state: 'playing', waitRemainingSec: 0 },
  )

  // Inside seg 0 past sourceEndSec=2 (t=4.0 -> local 2.5 >= cap 2.0): freeze hold + ended
  assert.deepEqual(
    computeSecondaryTrackPreviewTime({
      outTimeSec: 4.0,
      clipDurationSec: 10,
      segments,
      clips,
      syncOffsetSec: 1.5,
      secondarySources,
    }),
    { clipId: 'b1', segmentIndex: 0, elementTime: 1.967, state: 'ended', waitRemainingSec: 0 },
  )

  // Inside seg 1 on clip b2 (upload ignores timelineOffset, uses baseStart=5 + sourceStart=4 + local)
  // The uncapped final span extends to the end of the output.
  assert.deepEqual(
    computeSecondaryTrackPreviewTime({
      outTimeSec: 6.5,
      clipDurationSec: 10,
      segments,
      clips,
      syncOffsetSec: 1.5,
      secondarySources,
    }),
    { clipId: 'b2', segmentIndex: 1, elementTime: 11, state: 'playing', waitRemainingSec: 0 },
  )

  assert.deepEqual(
    computeSecondaryTrackPreviewTime({
      outTimeSec: 9.8,
      clipDurationSec: 10,
      segments,
      clips,
      syncOffsetSec: 1.5,
      secondarySources,
    }),
    { clipId: 'b2', segmentIndex: 1, elementTime: 14.3, state: 'playing', waitRemainingSec: 0 },
  )

  // Legacy untouched single-segment modulo loop ONLY when untouched
  const shortClips = [{ id: 's1', kind: 'upload', label: 'Short', durationSec: 4 }]
  assert.deepEqual(
    computeSecondaryTrackPreviewTime({
      outTimeSec: 5.5,
      clipDurationSec: 10,
      segments: [{ atStart: 0, atEnd: 10, clipId: 's1', sourceStartSec: 0 }],
      clips: shortClips,
      syncOffsetSec: 0,
    }),
    { clipId: 's1', segmentIndex: 0, elementTime: 1.5, state: 'playing', waitRemainingSec: 0 },
  )

  // Explicit sourceEndSec disables modulo loop and holds last frame instead
  assert.deepEqual(
    computeSecondaryTrackPreviewTime({
      outTimeSec: 5.5,
      clipDurationSec: 10,
      segments: [{ atStart: 0, atEnd: 10, clipId: 's1', sourceStartSec: 0, sourceEndSec: 4 }],
      clips: shortClips,
      syncOffsetSec: 0,
    }),
    { clipId: 's1', segmentIndex: 0, elementTime: 3.967, state: 'ended', waitRemainingSec: 0 },
  )
})

test('multi-cut primary mapping rounds each kept span to 30 fps before advancing the output clock', () => {
  const cuts = [
    { startSec: 10, endSec: 10.218 },
    { startSec: 20, endSec: 20.218 },
  ]
  assert.ok(Math.abs(primaryOutputDuration(cuts) - 14 / 30) < 1e-9)
  assert.equal(primaryOutputToSource(cuts, 7 / 30).sourceTime, 20)
  assert.equal(primarySourceToOutput(cuts, 20).outTime, 0.233)
})

test('secondary gaps follow the normalized export spans and capped tails stay on an in-range frame', () => {
  const clips = [{ id: 'b', kind: 'url', startSec: 10, endSec: 30 }]
  const segments = [
    { atStart: 0.5, atEnd: 1, clipId: 'b', sourceStartSec: 0.5 },
    { atStart: 2, atEnd: 3, clipId: 'b', sourceStartSec: 5, sourceEndSec: 7 },
  ]
  const input = {
    clipDurationSec: 4, segments, clips,
    secondarySources: { b: { url: '/source', timelineOffset: 10 } },
  }
  assert.equal(computeSecondaryTrackPreviewTime({ ...input, outTimeSec: 1.5 }).elementTime, 2)
  assert.deepEqual(
    computeSecondaryTrackPreviewTime({ ...input, outTimeSec: 3.5 }),
    { clipId: 'b', segmentIndex: 1, elementTime: 5.967, state: 'ended', waitRemainingSec: 0 },
  )
})

test('resolveSecondarySegments mirrors Rust build_sequential_timeline (duration cycling and equal-slot fallback)', () => {
  // Duration-based cycling when total B-roll duration <= moment duration (20s with two 3s clips)
  const shortClips = [
    { id: 'a', kind: 'upload', mediaId: 'm1', label: 'A', durationSec: 3 },
    { id: 'b', kind: 'upload', mediaId: 'm2', label: 'B', durationSec: 3 },
  ]
  assert.deepEqual(resolveSecondarySegments(undefined, shortClips, 20), [
    { atStart: 0, atEnd: 3, clipId: 'a', sourceStartSec: 0 },
    { atStart: 3, atEnd: 6, clipId: 'b', sourceStartSec: 0 },
    { atStart: 6, atEnd: 9, clipId: 'a', sourceStartSec: 0 },
    { atStart: 9, atEnd: 12, clipId: 'b', sourceStartSec: 0 },
    { atStart: 12, atEnd: 15, clipId: 'a', sourceStartSec: 0 },
    { atStart: 15, atEnd: 18, clipId: 'b', sourceStartSec: 0 },
    { atStart: 18, atEnd: 20, clipId: 'a', sourceStartSec: 0 },
  ])

  // Respects clip trim (endSec - startSec) and image default 5s duration when cycling
  const trimmedAndImage = [
    { id: 'v1', kind: 'upload', mediaId: 'm1', label: 'Trimmed', startSec: 10, endSec: 14, durationSec: 30 },
    { id: 'img1', kind: 'upload', mediaId: 'm2', mediaType: 'image', label: 'Photo' },
  ]
  assert.deepEqual(resolveSecondarySegments(null, trimmedAndImage, 11), [
    { atStart: 0, atEnd: 4, clipId: 'v1', sourceStartSec: 0 },
    { atStart: 4, atEnd: 9, clipId: 'img1', sourceStartSec: 0 },
    { atStart: 9, atEnd: 11, clipId: 'v1', sourceStartSec: 0 },
  ])

  // Equal-slot fallback when total B-roll duration exceeds moment duration
  const longClips = [
    { id: 'b1', kind: 'upload', mediaId: 'm1', label: 'Clip 1', durationSec: 20 },
    { id: 'b2', kind: 'url', url: 'https://youtu.be/abc', label: 'Clip 2', durationSec: 25 },
  ]
  assert.deepEqual(resolveSecondarySegments(undefined, longClips, 10), [
    { atStart: 0, atEnd: 5, clipId: 'b1', sourceStartSec: 0 },
    { atStart: 5, atEnd: 10, clipId: 'b2', sourceStartSec: 0 },
  ])

  // Equal-slot fallback when any clip has unknown duration (e.g. unprobed URL)
  const unknownDurClips = [
    { id: 'b1', kind: 'upload', mediaId: 'm1', label: 'Clip 1', durationSec: 4 },
    { id: 'b2', kind: 'url', url: 'https://youtu.be/abc', label: 'Clip 2' },
    { id: 'b3', kind: 'clip', clipId: 'c3', label: 'Clip 3', durationSec: 4 },
  ]
  assert.deepEqual(resolveSecondarySegments([], unknownDurClips, 10), [
    { atStart: 0, atEnd: 3.333, clipId: 'b1', sourceStartSec: 0 },
    { atStart: 3.333, atEnd: 6.667, clipId: 'b2', sourceStartSec: 0 },
    { atStart: 6.667, atEnd: 10, clipId: 'b3', sourceStartSec: 0 },
  ])

  // Ignores incomplete draft clips when at least one valid clip exists
  const mixedValidity = [
    longClips[0],
    { id: 'draft', kind: 'upload', label: '' },
    longClips[1],
  ]
  assert.deepEqual(resolveSecondarySegments(null, mixedValidity, 12), [
    { atStart: 0, atEnd: 6, clipId: 'b1', sourceStartSec: 0 },
    { atStart: 6, atEnd: 12, clipId: 'b2', sourceStartSec: 0 },
  ])
})

test('unified 30fps primary cut math preserves 1x source playback, single-clip ripple, and gap clamping', () => {
  // Single-segment split [10, 15) -> [10, 12) + [12, 15) keeps 150 frames (5.0s)
  const single = [{ startSec: 10, endSec: 15 }]
  const mapSingle = buildPrimaryTimelineMap(single)
  assert.equal(mapSingle.totalFrames, 150)
  assert.equal(mapSingle.totalDurationSec, 5)

  const split = splitPrimaryAtOutputTime(single, 2)
  assert.deepEqual(split, [
    { startSec: 10, endSec: 12 },
    { startSec: 12, endSec: 15 },
  ])
  assert.equal(buildPrimaryTimelineMap(split).totalFrames, 150)

  // Deleting [10, 12) ripples source 13 from output 3s (frame 90) to output 1s (frame 30)
  assert.equal(sourceToOutputFrame(split, 13).frame, 90)
  const deleted = deletePrimarySegment(split, 0)
  assert.deepEqual(deleted?.segments, [{ startSec: 12, endSec: 15 }])
  const remapped = sourceToOutputFrame(deleted.segments, 13)
  assert.equal(remapped.frame, 30)
  assert.equal(remapped.outTime, 1)

  // Legacy fractional span split preserves exact total 30fps frame count
  const fractional = [{ startSec: 10, endSec: 11.218 }]
  const origFrames = primarySegmentFrames(fractional[0])
  const splitFrac = splitPrimaryAtOutputTime(fractional, 0.5)
  assert.ok(splitFrac)
  assert.equal(
    primarySegmentFrames(splitFrac[0]) + primarySegmentFrames(splitFrac[1]),
    origFrames,
  )

  // Rounded-up subframe tail clamps inside kept segment and never borrows a frame from removed gap
  const gapped = [
    { startSec: 10, endSec: 10.218 }, // 6.54 -> 7 frames (0..6)
    { startSec: 20, endSec: 21 },
  ]
  const tailFrame = outputFrameToSource(gapped, 6)
  assert.equal(tailFrame.segmentIndex, 0)
  assert.ok(tailFrame.sourceTime < 10.218)
  const nextFrame = outputFrameToSource(gapped, 7)
  assert.equal(nextFrame.segmentIndex, 1)
  assert.equal(nextFrame.sourceTime, 20)

  // Independent B-roll continuity across primary middle cut (10s -> 7s): at 4.0s join, primary jumps to 107s while B continues at 4.0s
  const primaryMiddleCut = [
    { startSec: 100, endSec: 104 },
    { startSec: 107, endSec: 110 },
  ]
  const explicitBroll = [{ atStart: 0, atEnd: 10, clipId: 'b1', sourceStartSec: 0 }]
  const bClips = [{ id: 'b1', kind: 'upload', durationSec: 30 }]
  const preserved = preserveSplitTimelineOnPrimaryEdit({
    rawSplitTimeline: explicitBroll,
    resolvedSecondary: explicitBroll,
    clips: bClips,
    prevDurationSec: 10,
    nextDurationSec: primaryOutputDuration(primaryMiddleCut),
  })
  assert.deepEqual(preserved, explicitBroll)
  assert.equal(outputFrameToSource(primaryMiddleCut, 120).sourceTime, 107)
  const bAtJoin = computeSecondaryTrackPreviewTime({
    outTimeSec: 4,
    clipDurationSec: 7,
    segments: preserved,
    clips: bClips,
  })
  assert.equal(bAtJoin.elementTime, 4)
  assert.equal(bAtJoin.state, 'playing')
})

test('independent split-screen cuts preserve B playback across primary trims, offsets, loops, and short tails', () => {
  const clips1 = [{ id: 'b1', kind: 'upload', durationSec: 30 }]
  const clips2 = [
    { id: 'b1', kind: 'upload', durationSec: 20 },
    { id: 'b2', kind: 'upload', durationSec: 20 },
  ]

  // Head/middle/tail primary deletions keep explicit B opening at 0s and continuous across joins
  const fullExplicit = [{ atStart: 0, atEnd: 10, clipId: 'b1', sourceStartSec: 0 }]
  for (const [label, outDur, probeOut, expectedElem] of [
    ['middle-cut', 7, 4, 4],
    ['head-cut', 6, 0, 0],
    ['tail-cut', 6, 5.5, 5.5],
    ['6-frame-tail', 0.2, 0.1, 0.1],
  ]) {
    const kept = preserveSplitTimelineOnPrimaryEdit({
      rawSplitTimeline: fullExplicit,
      resolvedSecondary: fullExplicit,
      clips: clips1,
      prevDurationSec: 10,
      nextDurationSec: outDur,
    })
    assert.deepEqual(kept, fullExplicit, label)
    const sample = computeSecondaryTrackPreviewTime({
      outTimeSec: probeOut,
      clipDurationSec: outDur,
      segments: kept,
      clips: clips1,
    })
    assert.equal(sample.elementTime, expectedElem, label)
    assert.equal(sample.state, 'playing', label)
  }

  // Plain single-source implicit loop-off needs no materialization and plays [0, 7)
  const plainImplicit = preserveSplitTimelineOnPrimaryEdit({
    rawSplitTimeline: undefined,
    resolvedSecondary: resolveSecondarySegments(undefined, clips1, 10),
    clips: clips1,
    prevDurationSec: 10,
    nextDurationSec: 7,
    loopSecondary: false,
    syncOffsetSec: 0,
  })
  assert.equal(plainImplicit, undefined)
  assert.equal(
    computeSecondaryTrackPreviewTime({ outTimeSec: 4, clipDurationSec: 7, segments: plainImplicit, clips: clips1 }).elementTime,
    4,
  )

  // Explicit intentional B cuts & sourceEndSec caps stay intact across primary trim
  const cappedExplicit = [
    { atStart: 0, atEnd: 4, clipId: 'b1', sourceStartSec: 2, sourceEndSec: 5 },
    { atStart: 4, atEnd: 10, clipId: 'b2', sourceStartSec: 10, sourceEndSec: 14 },
  ]
  const resolvedCapped = resolveSecondarySegments(cappedExplicit, clips2, 3)
  assert.deepEqual(resolvedCapped, cappedExplicit)
  assert.equal(
    computeSecondaryTrackPreviewTime({ outTimeSec: 3.5, clipDurationSec: 7, segments: cappedExplicit, clips: clips2 }).state,
    'ended',
  )

  // Two-source implicit plan freezes pre-edit sequence on primary duration change
  const twoSourcePre = resolveSecondarySegments(undefined, clips2, 10)
  const twoSourceFrozen = preserveSplitTimelineOnPrimaryEdit({
    rawSplitTimeline: undefined,
    resolvedSecondary: twoSourcePre,
    clips: clips2,
    prevDurationSec: 10,
    nextDurationSec: 7,
  })
  assert.deepEqual(twoSourceFrozen, twoSourcePre)
  const twoSourceAt4 = computeSecondaryTrackPreviewTime({
    outTimeSec: 4,
    clipDurationSec: 7,
    segments: twoSourceFrozen,
    clips: clips2,
  })
  assert.equal(twoSourceAt4.clipId, 'b1')
  assert.equal(twoSourceAt4.elementTime, 4)

  // Non-loop -2s offset brings late segment [4,10) into [2,3) and preserves <0.2s visible tail
  const lateSegs = [
    { atStart: 0, atEnd: 4, clipId: 'b1', sourceStartSec: 0 },
    { atStart: 4, atEnd: 10, clipId: 'b2', sourceStartSec: 10 },
  ]
  const lateSample = computeSecondaryTrackPreviewTime({
    outTimeSec: 2.5,
    clipDurationSec: 3,
    segments: lateSegs,
    clips: clips2,
    syncOffsetSec: -2,
  })
  assert.equal(lateSample.clipId, 'b2')
  assert.equal(lateSample.elementTime, 10.5)
  assert.equal(lateSample.state, 'playing')

  const tinyTail = computeSecondaryTrackPreviewTime({
    outTimeSec: 2.05,
    clipDurationSec: 2.1,
    segments: lateSegs,
    clips: clips2,
    syncOffsetSec: -2,
  })
  assert.equal(tinyTail.clipId, 'b2')
  assert.equal(tinyTail.elementTime, 10.05)
  assert.equal(tinyTail.state, 'playing')

  // Open final span with negative offset does not introduce early hold after primary-only trim
  const openNeg = computeSecondaryTrackPreviewTime({
    outTimeSec: 5.5,
    clipDurationSec: 7,
    segments: fullExplicit,
    clips: clips1,
    syncOffsetSec: -2,
  })
  assert.equal(openNeg.elementTime, 7.5)
  assert.equal(openNeg.state, 'playing')

  // Positive delay waits then plays from source 0
  const posWait = computeSecondaryTrackPreviewTime({
    outTimeSec: 0.5,
    clipDurationSec: 7,
    segments: fullExplicit,
    clips: clips1,
    syncOffsetSec: 1.5,
  })
  assert.equal(posWait.state, 'waiting')
  const posPlay = computeSecondaryTrackPreviewTime({
    outTimeSec: 2.5,
    clipDurationSec: 7,
    segments: fullExplicit,
    clips: clips1,
    syncOffsetSec: 1.5,
  })
  assert.equal(posPlay.elementTime, 1)
  assert.equal(posPlay.state, 'playing')

  // Negative phase on implicit and explicit loop preserves 10s base cycle when shortened to 3s
  const loopPre = resolveSecondarySegments(undefined, clips1, 10, { loopSecondary: true })
  const loopFrozen = preserveSplitTimelineOnPrimaryEdit({
    rawSplitTimeline: undefined,
    resolvedSecondary: loopPre,
    clips: clips1,
    prevDurationSec: 10,
    nextDurationSec: 3,
    loopSecondary: true,
    syncOffsetSec: -3,
  })
  assert.deepEqual(loopFrozen, loopPre)
  const loopImplicitSample = computeSecondaryTrackPreviewTime({
    outTimeSec: 2,
    clipDurationSec: 3,
    segments: loopFrozen,
    clips: clips1,
    loopSecondary: true,
    syncOffsetSec: -3,
  })
  assert.equal(loopImplicitSample.elementTime, 5)
  const loopExplicitSample = computeSecondaryTrackPreviewTime({
    outTimeSec: 2,
    clipDurationSec: 3,
    segments: fullExplicit,
    clips: clips1,
    loopSecondary: true,
    syncOffsetSec: -3,
  })
  assert.equal(loopExplicitSample.elementTime, 5)

  // Explicit null clear stays null; inherited GET timeline is carried when trim changes
  assert.equal(
    preserveSplitTimelineOnPrimaryEdit({
      rawSplitTimeline: null,
      effectiveSplitTimeline: fullExplicit,
      resolvedSecondary: fullExplicit,
      clips: clips1,
      prevDurationSec: 10,
      nextDurationSec: 7,
      trimChanged: true,
    }),
    null,
  )
  assert.deepEqual(
    preserveSplitTimelineOnPrimaryEdit({
      rawSplitTimeline: undefined,
      effectiveSplitTimeline: fullExplicit,
      resolvedSecondary: fullExplicit,
      clips: clips1,
      prevDurationSec: 10,
      nextDurationSec: 7,
      trimChanged: true,
    }),
    fullExplicit,
  )
})

test('manual multi-part validator, serializer, and lossless hydration cover 3-30 parts, ms precision, and legacy drafts', () => {
  // Millisecond precision round-trip without destructive centisecond rounding
  assert.equal(formatTimeInput(10.125, { preserveDecimals: true }), '00:10.125')
  assert.equal(parseTimeInput('00:10.125'), 10.125)
  assert.equal(formatTimeInput(20.033, { preserveDecimals: true }), '00:20.033')
  assert.equal(formatTimeInput(59.999, { preserveDecimals: true }), '00:59.999')
  assert.equal(formatTimeInput(59.9996, { preserveDecimals: true }), '01:00')

  // 3 disjoint parts validate and serialize with outer start/end envelope + primarySegments
  const threeParts = [
    { id: 'p1', start: '00:10', end: '00:20.125' },
    { id: 'p2', start: '01:00', end: '01:15' },
    { id: 'p3', start: '02:05.5', end: '02:20.5' },
  ]
  const valid3 = validateManualRangeParts(threeParts)
  assert.equal(valid3.valid, true)
  assert.equal(valid3.startSec, 10)
  assert.equal(valid3.endSec, 140.5)
  assert.deepEqual(serializeManualRangeParts(threeParts), {
    start: 10,
    end: 140.5,
    primarySegments: [
      { startSec: 10, endSec: 20.125 },
      { startSec: 60, endSec: 75 },
      { startSec: 125.5, endSec: 140.5 },
    ],
  })

  // Single-part row omits primarySegments matching API contract
  assert.deepEqual(serializeManualRangeParts([{ id: 's1', start: '00:10', end: '00:25' }]), {
    start: 10,
    end: 25,
  })

  // Touching seam (part2.end === part3.start) is allowed; overlap between part 2 & part 3 is rejected
  const touching = validateManualRangeParts([
    { id: 'p1', start: '00:10', end: '00:20' },
    { id: 'p2', start: '00:30', end: '00:40' },
    { id: 'p3', start: '00:40', end: '00:50' },
  ])
  assert.equal(touching.valid, true)

  const overlap23 = validateManualRangeParts([
    { id: 'p1', start: '00:10', end: '00:20' },
    { id: 'p2', start: '00:30', end: '00:45' },
    { id: 'p3', start: '00:44.9', end: '00:55' },
  ])
  assert.equal(overlap23.valid, false)
  assert.equal(overlap23.issue, 'overlap')
  assert.equal(overlap23.firstOverlapPartIndex, 2)
  assert.equal(serializeManualRangeParts([
    { id: 'p1', start: '00:10', end: '00:20' },
    { id: 'p2', start: '00:30', end: '00:45' },
    { id: 'p3', start: '00:44.9', end: '00:55' },
  ]), null)

  // 30 parts accepted; 31 parts rejected (never silently truncated)
  const makeDisjoint = (count) =>
    Array.from({ length: count }, (_, i) => ({
      id: `pt-${i}`,
      start: String(i * 10),
      end: String(i * 10 + 5),
    }))
  const parts30 = validateManualRangeParts(makeDisjoint(MAX_SEGMENTS))
  assert.equal(parts30.valid, true)
  assert.equal(parts30.segments?.length, MAX_SEGMENTS)

  const parts31 = validateManualRangeParts(makeDisjoint(MAX_SEGMENTS + 1))
  assert.equal(parts31.valid, false)
  assert.equal(parts31.exceedsMaxParts, true)
  assert.equal(parts31.issue, 'max_parts')
  assert.equal(serializeManualRangeParts(makeDisjoint(MAX_SEGMENTS + 1)), null)

  // Minimum part duration (< 0.2s rejected, 0.2s accepted), source duration, demo & DVR limits
  assert.equal(validateManualRangeParts([{ start: '10', end: '10.19' }]).issue, 'min_duration')
  assert.equal(validateManualRangeParts([{ start: '10', end: '10.2' }]).valid, true)
  assert.equal(
    validateManualRangeParts(
      [{ start: '10', end: '40' }, { start: '50', end: '90' }],
      { sourceDurationSec: 80 },
    ).issue,
    'source_bounds',
  )
  assert.equal(
    validateManualRangeParts(
      [{ start: '0', end: '30' }, { start: '40', end: '65' }, { start: '70', end: '90' }],
      { isDemo: true, demoMaxDurationSec: 75, demoMaxSourceSec: 7200 },
    ).valid,
    true,
  )
  assert.equal(
    validateManualRangeParts(
      [{ start: '0', end: '30' }, { start: '40', end: '65' }, { start: '70', end: '91' }],
      { isDemo: true, demoMaxDurationSec: 75, demoMaxSourceSec: 7200 },
    ).issue,
    'demo_duration',
  )
  assert.equal(
    validateManualRangeParts(
      [{ start: '7180', end: '7201' }],
      { isDemo: true, demoMaxDurationSec: 75, demoMaxSourceSec: 7200 },
    ).issue,
    'demo_source',
  )
  assert.equal(
    validateManualRangeParts(
      [{ start: '0', end: '900' }, { start: '1000', end: '1900' }],
      { maxStitchedSec: MANUAL_MAX_STITCHED_SEC },
    ).valid,
    true,
  )
  assert.equal(
    validateManualRangeParts(
      [{ start: '0', end: '900' }, { start: '1000', end: '1901' }],
      { maxStitchedSec: MANUAL_MAX_STITCHED_SEC },
    ).issue,
    'max_duration',
  )
  assert.equal(
    validateManualRangeParts(
      [{ start: '100', end: '200' }, { start: '250', end: '350' }],
      { dvrWindow: { startSec: 100, endSec: 400 } },
    ).valid,
    true,
  )
  assert.equal(
    validateManualRangeParts(
      [{ start: '90', end: '200' }, { start: '250', end: '350' }],
      { dvrWindow: { startSec: 100, endSec: 400 } },
    ).issue,
    'dvr_bounds',
  )

  // Lossless hydration: 3+ numeric primarySegments, legacy 2-part draft with blanks, existing parts
  const hydrated3 = hydrateManualRangeParts({
    start: 10,
    end: 140.5,
    primarySegments: [
      { startSec: 10, endSec: 20.125 },
      { startSec: 60, endSec: 75 },
      { startSec: 125.5, endSec: 140.5 },
    ],
  })
  assert.deepEqual(
    hydrated3.map(({ start, end }) => ({ start, end })),
    [
      { start: '00:10', end: '00:20.125' },
      { start: '01:00', end: '01:15' },
      { start: '02:05.5', end: '02:20.5' },
    ],
  )
  const hydratedLegacyBlank = hydrateManualRangeParts({
    start: '00:10',
    end: '00:20',
    secondStart: '',
    secondEnd: '',
  })
  assert.deepEqual(
    hydratedLegacyBlank.map(({ start, end }) => ({ start, end })),
    [
      { start: '00:10', end: '00:20' },
      { start: '', end: '' },
    ],
  )
})

test('combineManualRangeRows flattens and sorts 3+ cards chronologically and rejects overlap atomically', () => {
  const rowA = {
    id: 'r1',
    start: '02:00',
    end: '02:20',
    parts: [{ id: 'a1', start: '02:00', end: '02:20' }],
    hookText: '',
    title: '',
    splitTimeline: [{ atStart: 0, atEnd: 10, clipId: 'b1' }],
  }
  const rowB = {
    id: 'r2',
    start: '00:10',
    end: '01:00',
    parts: [
      { id: 'b1', start: '00:10', end: '00:25' },
      { id: 'b2', start: '00:45', end: '01:00' },
    ],
    title: 'Second title',
    reason: 'Best section',
    hookText: 'Watch this',
  }
  const rowC = {
    id: 'r3',
    start: '01:10',
    end: '01:30',
    parts: [{ id: 'c1', start: '01:10', end: '01:30' }],
    title: 'Third title',
  }

  const combined = combineManualRangeRows([rowA, rowB, rowC])
  assert.equal(combined.ok, true)
  assert.deepEqual(combined.segments, [
    { startSec: 10, endSec: 25 },
    { startSec: 45, endSec: 60 },
    { startSec: 70, endSec: 90 },
    { startSec: 120, endSec: 140 },
  ])
  assert.equal(combined.row.title, 'Second title')
  assert.equal(combined.row.reason, 'Best section')
  assert.equal(combined.row.hookText, 'Watch this')
  assert.equal(combined.row.splitTimeline, undefined)

  // Atomic rejection on overlap across rows without mutating inputs
  const overlapRow = {
    id: 'r4',
    start: '00:55',
    end: '01:15',
    parts: [{ id: 'd1', start: '00:55', end: '01:15' }],
  }
  const snapshotBefore = JSON.stringify([rowA, rowB, overlapRow])
  const rejected = combineManualRangeRows([rowA, rowB, overlapRow])
  assert.equal(rejected.ok, false)
  assert.equal(rejected.reason, 'overlap')
  assert.equal(JSON.stringify([rowA, rowB, overlapRow]), snapshotBefore)

  // Atomic rejection when combined parts exceed 30
  const sixteen = Array.from({ length: 16 }, (_, i) => ({
    id: `x-${i}`,
    start: String(i * 10),
    end: String(i * 10 + 5),
  }))
  const fifteen = Array.from({ length: 15 }, (_, i) => ({
    id: `y-${i}`,
    start: String((i + 16) * 10),
    end: String((i + 16) * 10 + 5),
  }))
  const tooMany = combineManualRangeRows([
    { id: 'm1', start: '0', end: '155', parts: sixteen },
    { id: 'm2', start: '160', end: '305', parts: fifteen },
  ])
  assert.equal(tooMany.ok, false)
  assert.equal(tooMany.reason, 'max_parts')

  // Combining rows whose parts carry duplicate IDs deduplicates part IDs cleanly
  const dupCombine = combineManualRangeRows([
    { id: 'r1', start: '00:05', end: '00:15', parts: [{ id: 'part-1', start: '00:05', end: '00:15' }] },
    { id: 'r2', start: '00:30', end: '00:40', parts: [{ id: 'part-1', start: '00:30', end: '00:40' }] },
  ])
  assert.equal(dupCombine.ok, true)
  assert.equal(new Set(dupCombine.parts.map((p) => p.id)).size, 2)
})

test('createManualRangeId and hydrateManualRangeParts never collide across reload or duplicate saved IDs', () => {
  // Hydrate saved sequential IDs as if loaded from sessionStorage after a page reload
  const hydrated = hydrateManualRangeParts({
    parts: [
      { id: 'part-1', start: '00:05', end: '00:15' },
      { id: 'part-2', start: '00:25', end: '00:35' },
      { id: 'part-3', start: '00:45', end: '00:55' },
    ],
  })
  const existingIds = new Set(hydrated.map((p) => p.id))
  assert.deepEqual([...existingIds], ['part-1', 'part-2', 'part-3'])

  // Minting fresh IDs repeatedly never collides with hydrated IDs or with each other
  const minted = new Set()
  for (let i = 0; i < 64; i += 1) {
    const id = createManualRangeId('part')
    assert.equal(existingIds.has(id), false)
    assert.equal(minted.has(id), false)
    minted.add(id)
  }

  // Duplicate saved IDs in a draft are deduplicated on hydration while keeping values intact
  const deduped = hydrateManualRangeParts({
    parts: [
      { id: 'part-1', start: '00:05', end: '00:15' },
      { id: 'part-1', start: '00:25', end: '00:35' },
      { id: 'part-2', start: '00:45', end: '00:55' },
      { id: 'part-2', start: '01:05', end: '01:15' },
    ],
  })
  assert.equal(deduped.length, 4)
  assert.equal(deduped[0].id, 'part-1')
  assert.equal(deduped[2].id, 'part-2')
  assert.equal(new Set(deduped.map((p) => p.id)).size, 4)
  assert.deepEqual(
    deduped.map(({ start, end }) => ({ start, end })),
    [
      { start: '00:05', end: '00:15' },
      { start: '00:25', end: '00:35' },
      { start: '00:45', end: '00:55' },
      { start: '01:05', end: '01:15' },
    ],
  )
})

test('loopSecondary builds one finite cycle and wraps with signed offsets', () => {
  const video = { id: 'b1', kind: 'upload', label: 'B', durationSec: 2, mediaType: 'video' }
  const packed = resolveSecondarySegments(null, [video], 10, { loopSecondary: true })
  assert.deepEqual(packed, [{ atStart: 0, atEnd: 2, clipId: 'b1', sourceStartSec: 0 }])
  const legacy = resolveSecondarySegments(null, [video], 10)
  assert.equal(legacy[0].atEnd, 10)

  const base = {
    clipDurationSec: 5,
    segments: [{ atStart: 0, atEnd: 2, clipId: 'b1', sourceStartSec: 0 }],
    clips: [video],
    loopSecondary: true,
  }
  assert.deepEqual(computeSecondaryTrackPreviewTime({ ...base, outTimeSec: 0, syncOffsetSec: 0 }), {
    clipId: 'b1', segmentIndex: 0, elementTime: 0, state: 'playing', waitRemainingSec: 0, cycleIndex: 0,
  })
  assert.deepEqual(computeSecondaryTrackPreviewTime({ ...base, outTimeSec: 2, syncOffsetSec: 0 }), {
    clipId: 'b1', segmentIndex: 0, elementTime: 0, state: 'playing', waitRemainingSec: 0, cycleIndex: 1,
  })
  assert.deepEqual(computeSecondaryTrackPreviewTime({ ...base, outTimeSec: 2.5, syncOffsetSec: 0 }), {
    clipId: 'b1', segmentIndex: 0, elementTime: 0.5, state: 'playing', waitRemainingSec: 0, cycleIndex: 1,
  })
  assert.deepEqual(computeSecondaryTrackPreviewTime({ ...base, outTimeSec: 0.5, syncOffsetSec: 1 }), {
    clipId: 'b1', segmentIndex: 0, elementTime: 0, state: 'waiting', waitRemainingSec: 0.5, cycleIndex: -1,
  })
  assert.deepEqual(computeSecondaryTrackPreviewTime({ ...base, outTimeSec: 0, syncOffsetSec: -0.5 }), {
    clipId: 'b1', segmentIndex: 0, elementTime: 0.5, state: 'playing', waitRemainingSec: 0, cycleIndex: 0,
  })
  assert.equal(
    computeSecondaryTrackPreviewTime({ ...base, outTimeSec: 1, syncOffsetSec: 400 }).state,
    'waiting',
  )
  assert.deepEqual(
    computeSecondaryTrackPreviewTime({ ...base, outTimeSec: 2.05, clipDurationSec: 2.1, syncOffsetSec: 0 }),
    { clipId: 'b1', segmentIndex: 0, elementTime: 0.05, state: 'playing', waitRemainingSec: 0, cycleIndex: 1 },
  )

  const multi = [
    { atStart: 0, atEnd: 1, clipId: 'a', sourceStartSec: 0 },
    { atStart: 1, atEnd: 2, clipId: 'b', sourceStartSec: 0 },
  ]
  const clips = [
    { id: 'a', kind: 'upload', durationSec: 8, mediaType: 'video' },
    { id: 'b', kind: 'upload', durationSec: 8, mediaType: 'video' },
  ]
  const multiBase = { clipDurationSec: 6, segments: multi, clips, loopSecondary: true, syncOffsetSec: 0 }
  assert.deepEqual(computeSecondaryTrackPreviewTime({ ...multiBase, outTimeSec: 1 }), {
    clipId: 'b', segmentIndex: 1, elementTime: 0, state: 'playing', waitRemainingSec: 0, cycleIndex: 0,
  })
  assert.deepEqual(computeSecondaryTrackPreviewTime({ ...multiBase, outTimeSec: 2 }), {
    clipId: 'a', segmentIndex: 0, elementTime: 0, state: 'playing', waitRemainingSec: 0, cycleIndex: 1,
  })

  const same = [
    { atStart: 0, atEnd: 1, clipId: 'b1', sourceStartSec: 0, sourceEndSec: 1 },
    { atStart: 1, atEnd: 2, clipId: 'b1', sourceStartSec: 4, sourceEndSec: 5 },
  ]
  const sameBase = {
    clipDurationSec: 6,
    segments: same,
    clips: [{ id: 'b1', kind: 'upload', durationSec: 20, mediaType: 'video' }],
    loopSecondary: true,
    syncOffsetSec: 0,
  }
  assert.deepEqual(computeSecondaryTrackPreviewTime({ ...sameBase, outTimeSec: 1 }), {
    clipId: 'b1', segmentIndex: 1, elementTime: 4, state: 'playing', waitRemainingSec: 0, cycleIndex: 0,
  })
  assert.deepEqual(computeSecondaryTrackPreviewTime({ ...sameBase, outTimeSec: 2 }), {
    clipId: 'b1', segmentIndex: 0, elementTime: 0, state: 'playing', waitRemainingSec: 0, cycleIndex: 1,
  })

  const trimmed = computeSecondaryTrackPreviewTime({
    outTimeSec: 1,
    clipDurationSec: 4,
    segments: [{ atStart: 0, atEnd: 5, clipId: 'b1', sourceStartSec: 0, sourceEndSec: 1 }],
    clips: [{ id: 'b1', kind: 'upload', durationSec: 10, mediaType: 'video' }],
    loopSecondary: true,
    syncOffsetSec: 0,
  })
  assert.deepEqual(trimmed, {
    clipId: 'b1', segmentIndex: 0, elementTime: 0, state: 'playing', waitRemainingSec: 0, cycleIndex: 1,
  })

  const off = { outTimeSec: 0.4, clipDurationSec: 5, segments: base.segments, clips: [video], syncOffsetSec: 0 }
  assert.deepEqual(
    computeSecondaryTrackPreviewTime(off),
    computeSecondaryTrackPreviewTime({ ...off, loopSecondary: false }),
  )
  const image = computeSecondaryTrackPreviewTime({
    ...base,
    clips: [{ ...video, mediaType: 'image' }],
  })
  assert.equal(image.cycleIndex, undefined)
})

test('validateReviewMergeMembers sorts chronologically, permits touching, rejects overlap naming both members, >30 cuts, and demo caps', () => {
  const touching = validateReviewMergeMembers([
    { id: 'cand:1', label: 'Second', start: 20, end: 30, title: 'B', hookText: 'Hook B' },
    { id: 'cand:0', label: 'First', start: 10, end: 20, title: 'A', hookText: 'Hook A' },
  ])
  assert.equal(touching.ok, true)
  assert.deepEqual(touching.primarySegments, [
    { startSec: 10, endSec: 20 },
    { startSec: 20, endSec: 30 },
  ])
  assert.equal(touching.defaultTitle, 'A')
  assert.equal(touching.defaultHookText, 'Hook A')

  const overlap = validateReviewMergeMembers([
    { id: 'cand:0', label: 'Intro', start: 10, end: 25 },
    { id: 'cand:1', label: 'Climax', start: 24.5, end: 40 },
  ])
  assert.equal(overlap.ok, false)
  assert.equal(overlap.issue, 'overlap')
  assert.deepEqual(overlap.conflictMembers, ['Intro', 'Climax'])

  const thirtyOneCuts = Array.from({ length: 31 }, (_, i) => ({
    id: `cand:${i}`,
    label: `M${i}`,
    start: i * 2,
    end: i * 2 + 1,
  }))
  assert.equal(validateReviewMergeMembers(thirtyOneCuts).issue, 'max_parts')

  const demoOver75 = validateReviewMergeMembers(
    [
      { id: 'cand:0', label: 'A', start: 0, end: 40 },
      { id: 'cand:1', label: 'B', start: 100, end: 140 },
    ],
    { isDemo: true },
  )
  assert.equal(demoOver75.ok, false)
  assert.equal(demoOver75.issue, 'demo_duration')
})

test('buildReviewSplitParts and computeSplitPartsPreviewTime handle interleaved keep-mode mixed video/still/empty and shared mode', () => {
  const splitScreen = {
    enabled: true,
    layout: 'two_panel',
    ratio: '50:50',
    swap: false,
    primaryFit: 'cover',
    secondaryFit: 'cover',
    secondaryVolume: 0,
    matchMode: 'auto',
    clips: [
      { id: 'v1', kind: 'upload', mediaType: 'video', mediaId: 'm1', label: 'Vid', durationSec: 10 },
      { id: 'img1', kind: 'upload', mediaType: 'image', mediaId: 'm2', label: 'Still' },
    ],
  }
  const members = [
    {
      id: 'cand:0',
      label: 'A',
      start: 10,
      end: 52,
      primarySegments: [
        { startSec: 10, endSec: 12 },
        { startSec: 50, endSec: 52 },
      ],
      splitTimeline: [{ atStart: 0, atEnd: 4, clipId: 'v1', sourceStartSec: 1 }],
      syncOffsetSec: 0.5,
      loopSecondary: true,
    },
    {
      id: 'cand:1',
      label: 'B',
      start: 30,
      end: 33,
      splitTimeline: [],
    },
  ]
  const merged = validateReviewMergeMembers(members)
  assert.equal(merged.ok, true)

  const keepParts = buildReviewSplitParts({
    splitScreen,
    scope: 'keep',
    primarySegments: merged.primarySegments,
    cutOwners: merged.cutOwners,
    members,
  })
  assert.equal(keepParts.length, 2)
  assert.deepEqual(keepParts[0].primaryCutIndices, [0, 2])
  assert.equal(keepParts[0].kind, 'broll')
  assert.equal(keepParts[0].syncOffsetSec, 0.5)
  assert.equal(keepParts[0].loopSecondary, true)
  assert.deepEqual(keepParts[1], { primaryCutIndices: [1], kind: 'empty' })

  // Part 0 cut 0: outTime 1.0 -> partLocal 1.0 -> with syncOffset 0.5, playing at sourceStart 1 + 0.5 = 1.5
  const atCut0 = computeSplitPartsPreviewTime({
    outTimeSec: 1.0,
    primarySegments: merged.primarySegments,
    splitParts: keepParts,
    clips: splitScreen.clips,
  })
  assert.equal(atCut0.kind, 'broll')
  assert.equal(atCut0.partIndex, 0)
  assert.equal(atCut0.elementTime, 1.5)

  // Part 1 cut 1 (outTime 2.5): empty part consumes full primary duration with blank/silent secondary
  const atCut1 = computeSplitPartsPreviewTime({
    outTimeSec: 2.5,
    primarySegments: merged.primarySegments,
    splitParts: keepParts,
    clips: splitScreen.clips,
  })
  assert.equal(atCut1.kind, 'empty')
  assert.equal(atCut1.partIndex, 1)

  // Part 0 cut 2 (outTime 5.5 -> 2s + 3s + 0.5s): partLocal = 2.0 + 0.5 = 2.5 -> no phase reset across gap
  const atCut2 = computeSplitPartsPreviewTime({
    outTimeSec: 5.5,
    primarySegments: merged.primarySegments,
    splitParts: keepParts,
    clips: splitScreen.clips,
  })
  assert.equal(atCut2.kind, 'broll')
  assert.equal(atCut2.partIndex, 0)
  assert.equal(atCut2.partLocalTimeSec, 2.5)

  // Shared mode builds single full-duration entry
  const sharedParts = buildReviewSplitParts({
    splitScreen,
    scope: 'shared',
    primarySegments: merged.primarySegments,
    cutOwners: merged.cutOwners,
    members,
    sharedTimeline: [{ atStart: 0, atEnd: 7, clipId: 'img1', sourceStartSec: 0 }],
  })
  assert.equal(sharedParts.length, 1)
  assert.deepEqual(sharedParts[0].primaryCutIndices, [0, 1, 2])
  assert.equal(sharedParts[0].kind, 'broll')
})

test('remapSplitPartsAfterPrimaryEdit maps descendants, removes deleted parts, and flags cross-part ambiguity', () => {
  const prevPrimary = [
    { startSec: 10, endSec: 20 },
    { startSec: 40, endSec: 50 },
  ]
  const prevParts = [
    { primaryCutIndices: [0], kind: 'broll', splitTimeline: [{ atStart: 0, atEnd: 10, clipId: 'v1', sourceStartSec: 0 }] },
    { primaryCutIndices: [1], kind: 'empty' },
  ]
  // Split first cut into two descendants -> both map to part 0
  const splitRes = remapSplitPartsAfterPrimaryEdit({
    previousPrimarySegments: prevPrimary,
    nextPrimarySegments: [
      { startSec: 10, endSec: 14 },
      { startSec: 15, endSec: 20 },
      { startSec: 40, endSec: 50 },
    ],
    previousSplitParts: prevParts,
  })
  assert.deepEqual(splitRes.ambiguousCutIndices, [])
  assert.deepEqual(splitRes.splitParts[0].primaryCutIndices, [0, 1])
  assert.deepEqual(splitRes.splitParts[1].primaryCutIndices, [2])

  // Delete all cuts of part 1 -> removes part 1 cleanly
  const delRes = remapSplitPartsAfterPrimaryEdit({
    previousPrimarySegments: prevPrimary,
    nextPrimarySegments: [{ startSec: 10, endSec: 20 }],
    previousSplitParts: prevParts,
  })
  assert.deepEqual(delRes.ambiguousCutIndices, [])
  assert.equal(delRes.splitParts.length, 1)
  assert.deepEqual(delRes.splitParts[0].primaryCutIndices, [0])

  // Cut spanning outside bounds / across parts -> flagged as ambiguous
  const ambigRes = remapSplitPartsAfterPrimaryEdit({
    previousPrimarySegments: prevPrimary,
    nextPrimarySegments: [
      { startSec: 10, endSec: 45 },
    ],
    previousSplitParts: prevParts,
  })
  assert.deepEqual(ambigRes.ambiguousCutIndices, [0])

  // Single B-roll part with multiple primary cuts preserves raw splitTimeline, syncOffsetSec, and loopSecondary across primary middle cut
  const bClips = [
    { id: 'v1', kind: 'upload', durationSec: 30 },
    { id: 'v2', kind: 'upload', durationSec: 30 },
  ]
  const rawTimeline = [
    { atStart: 0, atEnd: 4, clipId: 'v1', sourceStartSec: 0 },
    { atStart: 4, atEnd: 10, clipId: 'v2', sourceStartSec: 10 },
  ]
  const singlePart = [
    {
      primaryCutIndices: [0, 1],
      kind: 'broll',
      splitTimeline: rawTimeline,
      syncOffsetSec: -2,
      loopSecondary: true,
    },
  ]
  const singleRes = remapSplitPartsAfterPrimaryEdit({
    previousPrimarySegments: [
      { startSec: 100, endSec: 105 },
      { startSec: 105, endSec: 110 },
    ],
    nextPrimarySegments: [
      { startSec: 100, endSec: 102 },
      { startSec: 108, endSec: 109 },
    ],
    previousSplitParts: singlePart,
    clips: bClips,
  })
  assert.deepEqual(singleRes.ambiguousCutIndices, [])
  assert.deepEqual(singleRes.splitParts, [
    {
      primaryCutIndices: [0, 1],
      kind: 'broll',
      splitTimeline: rawTimeline,
      syncOffsetSec: -2,
      loopSecondary: true,
    },
  ])

  // Multi-part (broll + empty + banners): shrinking part 0 keeps its raw B-roll plan intact; deleting part 1 removes only part 1
  const multiPrev = [
    { startSec: 0, endSec: 10 },
    { startSec: 20, endSec: 25 },
    { startSec: 40, endSec: 45 },
  ]
  const multiParts = [
    {
      primaryCutIndices: [0],
      kind: 'broll',
      splitTimeline: rawTimeline,
      syncOffsetSec: -2,
      loopSecondary: false,
    },
    { primaryCutIndices: [1], kind: 'empty' },
    { primaryCutIndices: [2], kind: 'banners', panelImages: { top: { kind: 'upload', mediaType: 'image', mediaId: 't1' } } },
  ]
  const multiRes = remapSplitPartsAfterPrimaryEdit({
    previousPrimarySegments: multiPrev,
    nextPrimarySegments: [
      { startSec: 0, endSec: 3 },
      { startSec: 40, endSec: 45 },
    ],
    previousSplitParts: multiParts,
    clips: bClips,
  })
  assert.deepEqual(multiRes.ambiguousCutIndices, [])
  assert.equal(multiRes.splitParts.length, 2)
  assert.deepEqual(multiRes.splitParts[0], {
    primaryCutIndices: [0],
    kind: 'broll',
    splitTimeline: rawTimeline,
    syncOffsetSec: -2,
    loopSecondary: false,
  })
  assert.deepEqual(multiRes.splitParts[1], {
    primaryCutIndices: [1],
    kind: 'banners',
    panelImages: { top: { kind: 'upload', mediaType: 'image', mediaId: 't1' } },
  })
})

test('activeSplitPartBanners maps output time to the banners part owning that primary cut', () => {
  const segs = [{ startSec: 10, endSec: 14 }, { startSec: 30, endSec: 33 }]
  const parts = [
    { kind: 'banners', primaryCutIndices: [0], panelImages: { top: { mediaId: 'a' } } },
    { kind: 'broll', primaryCutIndices: [1], splitTimeline: [] },
  ]
  assert.deepEqual(activeSplitPartBanners(parts, segs, 1), { top: { mediaId: 'a' } })
  assert.equal(activeSplitPartBanners(parts, segs, 5), null)
  assert.equal(activeSplitPartBanners(null, segs, 1), null)
  assert.equal(activeSplitPartBanners([{ kind: 'banners', primaryCutIndices: [0] }], segs, 0), null)
})

test('combineManualRangeRows preserves per-row splitParts across interleaved & nested merges and clears flat fields atomically', () => {
  const splitScreen = {
    enabled: true,
    layout: 'two_panel',
    clips: [
      { id: 'b1', kind: 'upload', mediaId: 'm1', label: 'B1', durationSec: 20 },
      { id: 'b2', kind: 'upload', mediaId: 'm2', label: 'B2', durationSec: 20 },
    ],
    syncOffsetSec: -1,
    loopSecondary: true,
  }
  const rowA = {
    id: 'row-a',
    start: '00:10',
    end: '00:40',
    parts: [
      { id: 'pa1', start: '00:10', end: '00:15' },
      { id: 'pa2', start: '00:35', end: '00:40' },
    ],
    title: 'Row A',
    splitTimeline: [{ atStart: 0, atEnd: 10, clipId: 'b1', sourceStartSec: 2 }],
  }
  const rowB = {
    id: 'row-b',
    start: '00:20',
    end: '00:25',
    parts: [{ id: 'pb1', start: '00:20', end: '00:25' }],
    title: 'Row B',
    splitTimeline: [{ atStart: 0, atEnd: 5, clipId: 'b2', sourceStartSec: 4 }],
  }

  const merged = combineManualRangeRows([rowA, rowB], { splitScreen })
  assert.equal(merged.ok, true)
  assert.equal(merged.row.splitTimeline, undefined)
  assert.equal(merged.row.panelImages, undefined)
  assert.equal(merged.row.splitParts.length, 2)
  // Chronological order: 10..15 (A, idx 0), 20..25 (B, idx 1), 35..40 (A, idx 2)
  assert.deepEqual(merged.row.splitParts[0].primaryCutIndices, [0, 2])
  assert.equal(merged.row.splitParts[0].kind, 'broll')
  assert.equal(merged.row.splitParts[0].splitTimeline[0].clipId, 'b1')
  assert.equal(merged.row.splitParts[0].syncOffsetSec, -1)
  assert.equal(merged.row.splitParts[0].loopSecondary, true)
  assert.deepEqual(merged.row.splitParts[1].primaryCutIndices, [1])
  assert.equal(merged.row.splitParts[1].splitTimeline[0].clipId, 'b2')

  // Nested merge with a third row carrying implicit fallback B-roll
  const rowC = {
    id: 'row-c',
    start: '00:50',
    end: '00:55',
    parts: [{ id: 'pc1', start: '00:50', end: '00:55' }],
    title: 'Row C',
  }
  const nested = combineManualRangeRows([merged.row, rowC], { splitScreen })
  assert.equal(nested.ok, true)
  assert.equal(nested.row.splitParts.length, 3)
  assert.deepEqual(nested.row.splitParts[0].primaryCutIndices, [0, 2])
  assert.deepEqual(nested.row.splitParts[1].primaryCutIndices, [1])
  assert.deepEqual(nested.row.splitParts[2].primaryCutIndices, [3])
  assert.equal(nested.row.splitParts[2].kind, 'broll')
  assert.ok(nested.row.splitParts[2].splitTimeline.length > 0)

  // Three-panel banner overrides are preserved into banners splitParts
  const threePanel = { enabled: true, layout: 'three_panel', clips: [] }
  const bRow1 = {
    id: 'tp1',
    start: '00:05',
    end: '00:10',
    parts: [{ id: 'tp-p1', start: '00:05', end: '00:10' }],
    panelImages: { top: { kind: 'upload', mediaType: 'image', mediaId: 'img-top-1' } },
  }
  const bRow2 = {
    id: 'tp2',
    start: '00:15',
    end: '00:20',
    parts: [{ id: 'tp-p2', start: '00:15', end: '00:20' }],
    panelImages: { bottom: { kind: 'upload', mediaType: 'image', mediaId: 'img-bot-2' } },
  }
  const tpMerged = combineManualRangeRows([bRow1, bRow2], { splitScreen: threePanel })
  assert.equal(tpMerged.ok, true)
  assert.equal(tpMerged.row.panelImages, undefined)
  assert.equal(tpMerged.row.splitParts.length, 2)
  assert.equal(tpMerged.row.splitParts[0].kind, 'banners')
  assert.equal(tpMerged.row.splitParts[0].panelImages.top.mediaId, 'img-top-1')
  assert.equal(tpMerged.row.splitParts[1].panelImages.bottom.mediaId, 'img-bot-2')
})

test('unmergeManualRangeRow supports immediate restore, hydrated splitParts & sliced loop/offset, and enforces 10-range cap', () => {
  const splitScreen = {
    enabled: true,
    layout: 'two_panel',
    clips: [
      { id: 'v1', kind: 'upload', mediaId: 'm1', label: 'V1', durationSec: 20 },
      { id: 'v2', kind: 'upload', mediaId: 'm2', label: 'V2', durationSec: 20 },
    ],
  }
  const origA = {
    id: 'orig-a',
    start: '00:10',
    end: '00:15',
    parts: [{ id: 'p-a', start: '00:10', end: '00:15' }],
    title: 'First Moment',
    hookText: 'Hook A',
    splitTimeline: [{ atStart: 0, atEnd: 5, clipId: 'v1', sourceStartSec: 1 }],
  }
  const origB = {
    id: 'orig-b',
    start: '00:30',
    end: '00:35',
    parts: [{ id: 'p-b', start: '00:30', end: '00:35' }],
    title: 'Second Moment',
    hookText: 'Hook B',
    splitTimeline: [{ atStart: 0, atEnd: 5, clipId: 'v2', sourceStartSec: 3 }],
  }
  const merged = combineManualRangeRows([origA, origB], { splitScreen })
  assert.equal(merged.ok, true)

  // Immediate unmerge restores original rows verbatim in original order
  const immediate = unmergeManualRangeRow(merged.row, {
    currentRangeCount: 1,
    maxRanges: 10,
    history: merged.historyEntry,
    splitScreen,
  })
  assert.equal(immediate.ok, true)
  assert.equal(immediate.mode, 'immediate')
  assert.equal(immediate.rows.length, 2)
  assert.equal(immediate.rows[0].id, 'orig-a')
  assert.equal(immediate.rows[0].hookText, 'Hook A')
  assert.equal(immediate.rows[1].id, 'orig-b')
  assert.equal(immediate.rows[1].hookText, 'Hook B')

  // Hydrated unmerge (no history) groups by splitParts and remaps indices to 0-based
  const hydratedParts = unmergeManualRangeRow(merged.row, {
    currentRangeCount: 1,
    maxRanges: 10,
    history: null,
    splitScreen,
  })
  assert.equal(hydratedParts.ok, true)
  assert.equal(hydratedParts.mode, 'hydrated')
  assert.equal(hydratedParts.rows.length, 2)
  assert.equal(hydratedParts.rows[0].splitTimeline[0].clipId, 'v1')
  assert.equal(hydratedParts.rows[1].splitTimeline[0].clipId, 'v2')

  // Cap rejection preserves all cuts and reports needed/available
  const capFail = unmergeManualRangeRow(merged.row, {
    currentRangeCount: 10,
    maxRanges: 10,
    history: merged.historyEntry,
    splitScreen,
  })
  assert.equal(capFail.ok, false)
  assert.equal(capFail.reason, 'max_ranges')
  assert.equal(capFail.needed, 2)
  assert.equal(capFail.available, 1)

  // Shared/flat timeline slicing advances source trims across loop wrap, negative offset, and positive pre-roll
  const loopedSlice = sliceSecondaryTimelineForWindow({
    timeline: [
      { atStart: 0, atEnd: 3, clipId: 'v1', sourceStartSec: 0 },
      { atStart: 3, atEnd: 5, clipId: 'v2', sourceStartSec: 1 },
    ],
    clips: splitScreen.clips,
    windowStartSec: 4,
    windowEndSec: 8,
    syncOffsetSec: 0,
    loopSecondary: true,
  })
  // Window [4, 8] in 5s cycle: [4,5] -> v2 from sourceStart 2; [5,8] -> v1 from sourceStart 0
  assert.equal(loopedSlice.length, 2)
  assert.equal(loopedSlice[0].clipId, 'v2')
  assert.equal(loopedSlice[0].atStart, 0)
  assert.equal(loopedSlice[0].atEnd, 1)
  assert.equal(loopedSlice[0].sourceStartSec, 2)
  assert.equal(loopedSlice[1].clipId, 'v1')
  assert.equal(loopedSlice[1].atStart, 1)
  assert.equal(loopedSlice[1].atEnd, 4)
  assert.equal(loopedSlice[1].sourceStartSec, 0)

  // Negative sync offset (-2s) advances sourceStart by +2s
  const negSyncSlice = sliceSecondaryTimelineForWindow({
    timeline: [{ atStart: 0, atEnd: 10, clipId: 'v1', sourceStartSec: 1 }],
    clips: splitScreen.clips,
    windowStartSec: 3,
    windowEndSec: 6,
    syncOffsetSec: -2,
    loopSecondary: false,
  })
  assert.equal(negSyncSlice.length, 1)
  assert.equal(negSyncSlice[0].sourceStartSec, 6)

  // Positive pre-roll (+2s) starts at 1s inside window [1, 5]
  const posSyncSlice = sliceSecondaryTimelineForWindow({
    timeline: [{ atStart: 0, atEnd: 10, clipId: 'v1', sourceStartSec: 0 }],
    clips: splitScreen.clips,
    windowStartSec: 1,
    windowEndSec: 5,
    syncOffsetSec: 2,
    loopSecondary: false,
  })
  assert.equal(posSyncSlice.length, 1)
  assert.equal(posSyncSlice[0].atStart, 1)
  assert.equal(posSyncSlice[0].atEnd, 4)
  assert.equal(posSyncSlice[0].sourceStartSec, 0)

  // Active split part lookup resolves second part accurately (used by Clip Editor active-part parity)
  const activePart = resolveActiveSplitPartAtOutputTime(
    merged.segments,
    merged.row.splitParts,
    6.5,
  )
  assert.ok(activePart)
  assert.equal(activePart.partIndex, 1)
  assert.equal(activePart.partLocalTimeSec, 1.5)
})
