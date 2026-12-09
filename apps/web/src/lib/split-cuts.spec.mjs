import test from 'node:test'
import assert from 'node:assert/strict'
import {
  MAX_SEGMENTS,
  MIN_SEGMENT_SEC,
  computeSecondaryTrackPreviewTime,
  deletePrimarySegment,
  deleteSecondarySegment,
  primaryOutputDuration,
  primaryOutputToSource,
  primarySourceToOutput,
  resolvePrimarySegments,
  resolveSecondarySegments,
  splitPrimaryAtOutputTime,
  splitSecondaryAtOutputTime,
  trimPrimarySegment,
  trimSecondarySegment,
} from './split-cuts.ts'
import {
  buildPrimaryTimelineMap,
  outputFrameToSource,
  primarySegmentFrames,
  reflowSecondarySegmentsOnPrimaryChange,
  sourceToOutputFrame,
} from './editor-nle.ts'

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

  // Reflow explicit secondary B-roll across primary removal preserves source offsets
  const explicitBroll = [
    { atStart: 0, atEnd: 5, clipId: 'b1', sourceStartSec: 0, sourceEndSec: 5 },
  ]
  const reflowedBroll = reflowSecondarySegmentsOnPrimaryChange(
    explicitBroll,
    split,
    deleted.segments,
    0,
  )
  assert.deepEqual(reflowedBroll, [
    { atStart: 0, atEnd: 3, clipId: 'b1', sourceStartSec: 2, sourceEndSec: 5 },
  ])
})
