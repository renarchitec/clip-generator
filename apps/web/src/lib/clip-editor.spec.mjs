import test from 'node:test'
import assert from 'node:assert/strict'
import {
  cropMax,
  clampCrop,
  moveCrop,
  resizeCrop,
  validTrim,
  defaultLayout,
  formatEditorTimecode,
  timelinePercent,
  timeFromPercent,
  sanitizeEditorWatermarks,
  sanitizeEditorOutro,
  prepareEditorSaveSettings,
  settingsDiffer,
  renderPollInterval,
  renderStatusPath,
  RENDER_POLL_MS,
  conflictRenderId,
  activeRendersInterval,
  finishedRenderIds,
  ACTIVE_RENDERS_BUSY_MS,
  ACTIVE_RENDERS_IDLE_MS,
  editorRangeKey,
  editorSourceQueryPath,
  needsOriginalSourceClip,
  originalPreviewReady,
  cropSourceReadyForSave,
  sourcePreviewBlocked,
  sourcePrepMatchesTrim,
  isRangeCoveredBySource,
  retainEditorSourcePreviews,
  uncoveredSecondarySourceRanges,
  computeSecondaryPreviewTime,
  firstSplitPreviewVideo,
  sanitizeEditorSplitScreen,
  WORKSPACE_PREVIEW_SOURCE_PATH,
} from './clip-editor.ts'
import {
  SPLIT_SYNC_OFFSET_MIN,
  SPLIT_SYNC_OFFSET_MAX,
  clampSplitSyncOffset,
  resolveSplitSyncOffset,
} from './split-screen.ts'

test('trim accepts absolute source seconds and rejects empty, reversed and unbounded ranges', () => {
  assert.equal(validTrim(102.2, 140), true)
  for (const [start, end] of [[-1, 10], [2, 2], [6, 5], [NaN, 4], [1, Infinity]]) assert.equal(validTrim(start, end), false)
})
test('crop sliders keep both panels within the source frame', () => {
  const rect = {x:0.25,y:0.5,w:0.25,h:0.25}
  assert.deepEqual(['x','y','w','h'].map(k=>cropMax(rect,k)),[0.75,0.75,0.75,0.5])
  assert.equal(cropMax(defaultLayout.content, 'x'), 0)
})
test('render status polling stops on terminal or unknown renders', () => {
  assert.equal(renderPollInterval(undefined), RENDER_POLL_MS)
  assert.equal(renderPollInterval({ status: 'rendering' }), RENDER_POLL_MS)
  assert.equal(renderPollInterval({ status: 'done', clipId: 'a' }), false)
  assert.equal(renderPollInterval({ status: 'failed', error: 'x' }), false)
  assert.equal(renderPollInterval(undefined, 404), false)
  assert.equal(renderPollInterval(undefined, 500), RENDER_POLL_MS)
  assert.equal(renderStatusPath('a/b', 'c d'), '/clips/a%2Fb/editor/renders/c%20d')
})
test('a 409 save attaches to the render id it carries', () => {
  assert.equal(conflictRenderId({ status: 409, body: { statusCode: 409, renderId: 'clip-editor-1' } }), 'clip-editor-1')
  assert.equal(conflictRenderId({ status: 409, body: { statusCode: 409 } }), undefined)
  assert.equal(conflictRenderId({ status: 500, body: { renderId: 'x' } }), undefined)
  assert.equal(conflictRenderId(new Error('x')), undefined)
  assert.equal(conflictRenderId(null), undefined)
})
test('active render polling is fast only while something renders and reports finished clips', () => {
  assert.equal(activeRendersInterval(undefined), ACTIVE_RENDERS_IDLE_MS)
  assert.equal(activeRendersInterval({ clipIds: [] }), ACTIVE_RENDERS_IDLE_MS)
  assert.equal(activeRendersInterval({ clipIds: ['a'] }), ACTIVE_RENDERS_BUSY_MS)
  assert.deepEqual(finishedRenderIds({ clipIds: ['a', 'b'] }, { clipIds: ['b'] }), ['a'])
  assert.deepEqual(finishedRenderIds(undefined, { clipIds: ['a'] }), [])
})
test('timecode formatter and timeline conversion handle seconds and hours cleanly', () => {
  assert.equal(formatEditorTimecode(0), '00:00.0')
  assert.equal(formatEditorTimecode(65.34), '01:05.3')
  assert.equal(formatEditorTimecode(3661.8), '01:01:01.8')
  assert.equal(formatEditorTimecode(-4), '00:00.0')
  assert.equal(timelinePercent(25, 10, 60), 30)
  assert.equal(timeFromPercent(30, 10, 60), 25)
  assert.equal(timelinePercent(5, 10, 10), 0)
})
test('crop move and corner resize stay clamped inside normalized frame bounds', () => {
  const moved = moveCrop({ x: 0.7, y: 0.6, w: 0.3, h: 0.3 }, 0.5, -1)
  assert.deepEqual(moved, { x: 0.7, y: 0, w: 0.3, h: 0.3 })
  const resized = resizeCrop({ x: 0.2, y: 0.2, w: 0.4, h: 0.4 }, 'nw', -0.5, 0.38)
  assert.deepEqual(resized, { x: 0, y: 0.55, w: 0.6, h: 0.05 })
  assert.deepEqual(clampCrop({ x: 0.9, y: 0.9, w: 0.4, h: 0.4 }), { x: 0.6, y: 0.6, w: 0.4, h: 0.4 })
})
test('settingsDiffer detects edits accurately and ignores transient filePath/durationSec fields', () => {
  const base = { start: 1, end: 10, hookText: 'A', hookBanner: true, hookTemplate: 'editorial', captions: true, captionStyle: null, watermark: { watermarkId: 'wm-1', x: 0.85, y: 0.12, scale: 0.2, opacity: 1 }, sourceWatermark: null, outro: { outroId: 'out-1' }, facecam: false, facecamLayout: null }
  assert.equal(settingsDiffer(base, { ...base, watermark: { ...base.watermark, filePath: null, layerId: 'layer-1' }, outro: { outroId: 'out-1', durationSec: 2.5, filePath: null } }), false)
  assert.equal(settingsDiffer(base, { ...base, end: 11 }), true)
  assert.equal(settingsDiffer(base, { ...base, watermark: { ...base.watermark, x: 0.42, y: 0.65 } }), true)
})
test('prepareEditorSaveSettings strips filePath/layerId/durationSec and preserves multi-layer watermarks', () => {
  const prepared = prepareEditorSaveSettings({
    start: 2,
    end: 18,
    hookText: 'Hook',
    hookBanner: true,
    hookTemplate: 'editorial',
    captions: true,
    captionStyle: { positionY: 0.72 },
    watermark: [
      { watermarkId: 'wm-1', x: 0.25, y: 0.35, scale: 0.28, opacity: 0.85, filePath: 'secret.png', mimeType: 'image/png', layerId: 'l1' },
      { watermarkId: 'wm-2', x: 0.8, y: 0.15, scale: 0.18, opacity: 1, chromaKey: { enabled: true, color: '#00ff00', similarity: 0.2, blend: 0.1 }, filePath: 'secret.mp4', layerId: 'l2' },
    ],
    sourceWatermark: { prefix: 'Source:', format: 'channel_name', icon: 'auto', text: null, x: 0.5, y: 0.88, fontSize: 28, opacity: 0.9, style: 'pill_dark' },
    outro: { outroId: 'out-1', durationSec: 3.2, filePath: 'outro.mp4' },
    facecam: false,
    facecamLayout: null,
  })
  assert.deepEqual(prepared.watermark, [
    { watermarkId: 'wm-1', x: 0.25, y: 0.35, scale: 0.28, opacity: 0.85 },
    { watermarkId: 'wm-2', x: 0.8, y: 0.15, scale: 0.18, opacity: 1, chromaKey: { enabled: true, color: '#00FF00', similarity: 0.2, blend: 0.1 } },
  ])
  assert.deepEqual(prepared.outro, { outroId: 'out-1' })
  assert.equal(sanitizeEditorWatermarks([]), null)
  assert.equal(sanitizeEditorOutro(null), null)
})

test('editor source helpers distinguish URL jobs and stable trim keys', () => {
  assert.equal(editorRangeKey(22951.61, 23107.89), '22951.61:23107.89')
  assert.equal(needsOriginalSourceClip({ primarySource: { kind: 'url' } }), true)
  assert.equal(needsOriginalSourceClip({ primarySource: { kind: 'upload', mediaId: 'm' } }), false)
  assert.equal(needsOriginalSourceClip({}), true)
})

test('trim-scoped editor source query path and preview readiness follow current trim', () => {
  assert.equal(
    editorSourceQueryPath('clip/id', 12.5, 40),
    '/clips/clip%2Fid/editor?sourceStart=12.5&sourceEnd=40',
  )
  assert.equal(sourcePrepMatchesTrim({ status: 'ready', rangeKey: '12:40' }, 12, 40), true)
  assert.equal(sourcePrepMatchesTrim({ status: 'ready', rangeKey: '10:20' }, 12, 40), false)
  const ready = { sourceUrl: '/clips/x/editor/source', sourcePrep: { status: 'ready', rangeKey: '1:2' }, trimStart: 1, trimEnd: 2 }
  assert.equal(originalPreviewReady(ready), true)
  assert.equal(cropSourceReadyForSave({ layout: null, ...ready }), true)
  assert.equal(cropSourceReadyForSave({ layout: defaultLayout, ...ready }), true)
  assert.equal(
    cropSourceReadyForSave({
      layout: defaultLayout,
      sourceUrl: null,
      sourcePrep: { status: 'preparing', rangeKey: '1:2' },
      trimStart: 1,
      trimEnd: 2,
    }),
    false,
  )
  assert.equal(sourcePreviewBlocked({ layout: defaultLayout, ...ready }), false)
  assert.equal(
    sourcePreviewBlocked({
      layout: defaultLayout,
      sourceUrl: null,
      sourcePrep: { status: 'unavailable', rangeKey: '1:2' },
      trimStart: 1,
      trimEnd: 2,
    }),
    true,
  )
})

test('split sync offset clamps bounds, rounds to 3 decimals, and zeroes three_panel', () => {
  assert.equal(SPLIT_SYNC_OFFSET_MIN, -300)
  assert.equal(SPLIT_SYNC_OFFSET_MAX, 300)
  assert.equal(clampSplitSyncOffset(1.23456), 1.235)
  assert.equal(clampSplitSyncOffset(-999), -300)
  assert.equal(clampSplitSyncOffset(420), 300)
  assert.equal(clampSplitSyncOffset(-0), 0)
  assert.equal(clampSplitSyncOffset(NaN), 0)
  assert.equal(resolveSplitSyncOffset({ syncOffsetSec: 2.5 }), 2.5)
  assert.equal(resolveSplitSyncOffset({ layout: 'three_panel', syncOffsetSec: 2.5 }), 0)
})

test('computeSecondaryPreviewTime maps zero, positive delay, negative advance, and timelineOffset', () => {
  assert.deepEqual(
    computeSecondaryPreviewTime({
      primaryTimeSec: 12.5,
      trimStartSec: 10,
      secondaryStartSec: 0,
      secondaryTimelineOffset: 0,
      syncOffsetSec: 0,
      secondaryDurationSec: 20,
    }),
    { elementTime: 2.5, state: 'playing', waitRemainingSec: 0 },
  )

  // Positive syncOffsetSec delays secondary: waiting during lead-in, then playing.
  assert.deepEqual(
    computeSecondaryPreviewTime({
      primaryTimeSec: 11,
      trimStartSec: 10,
      secondaryStartSec: 0,
      secondaryTimelineOffset: 0,
      syncOffsetSec: 2.5,
      secondaryDurationSec: 20,
    }),
    { elementTime: 0, state: 'waiting', waitRemainingSec: 1.5 },
  )
  assert.deepEqual(
    computeSecondaryPreviewTime({
      primaryTimeSec: 14,
      trimStartSec: 10,
      secondaryStartSec: 0,
      secondaryTimelineOffset: 0,
      syncOffsetSec: 2.5,
      secondaryDurationSec: 20,
    }),
    { elementTime: 1.5, state: 'playing', waitRemainingSec: 0 },
  )

  // Negative syncOffsetSec advances secondary: starts further in, holds ended past duration.
  assert.deepEqual(
    computeSecondaryPreviewTime({
      primaryTimeSec: 10,
      trimStartSec: 10,
      secondaryStartSec: 0,
      secondaryTimelineOffset: 0,
      syncOffsetSec: -3,
      secondaryDurationSec: 10,
    }),
    { elementTime: 3, state: 'playing', waitRemainingSec: 0 },
  )
  assert.deepEqual(
    computeSecondaryPreviewTime({
      primaryTimeSec: 18,
      trimStartSec: 10,
      secondaryStartSec: 0,
      secondaryTimelineOffset: 0,
      syncOffsetSec: -3,
      secondaryDurationSec: 10,
    }),
    { elementTime: 10, state: 'ended', waitRemainingSec: 0 },
  )

  // Subtracts secondaryTimelineOffset for trimmed remote preview files.
  assert.deepEqual(
    computeSecondaryPreviewTime({
      primaryTimeSec: 12,
      trimStartSec: 10,
      secondaryStartSec: 30,
      secondaryTimelineOffset: 28,
      syncOffsetSec: 0,
      secondaryDurationSec: 15,
    }),
    { elementTime: 4, state: 'playing', waitRemainingSec: 0 },
  )
  assert.deepEqual(
    computeSecondaryPreviewTime({
      primaryTimeSec: 10.5,
      trimStartSec: 10,
      secondaryStartSec: 30,
      secondaryTimelineOffset: 30,
      syncOffsetSec: 1.5,
      secondaryDurationSec: 15,
    }),
    { elementTime: 0, state: 'waiting', waitRemainingSec: 1 },
  )
})

test('secondary timing follows source trims in full files and prepared sections', () => {
  const section = {
    trimStartSec: 10,
    trimEndSec: 18,
    secondaryStartSec: 30,
    secondaryEndSec: 35,
    secondaryTimelineOffset: 30,
    secondaryDurationSec: 120,
    syncOffsetSec: 2,
  }
  for (const [secondaryKind, firstFrame] of [['url', 0], ['upload', 30], ['clip', 30]]) {
    const input = { ...section, secondaryKind }
    assert.deepEqual(computeSecondaryPreviewTime({ ...input, primaryTimeSec: 11 }),
      { elementTime: firstFrame, state: 'waiting', waitRemainingSec: 1 })
    assert.deepEqual(computeSecondaryPreviewTime({ ...input, primaryTimeSec: 13 }),
      { elementTime: firstFrame + 1, state: 'playing', waitRemainingSec: 0 })
    assert.deepEqual(computeSecondaryPreviewTime({ ...input, primaryTimeSec: 15, syncOffsetSec: -1 }),
      { elementTime: firstFrame + 5, state: 'ended', waitRemainingSec: 0 })
    assert.deepEqual(computeSecondaryPreviewTime({ ...input, primaryTimeSec: 16, syncOffsetSec: 0 }),
      { elementTime: firstFrame + 1, state: 'playing', waitRemainingSec: 0 })
    assert.deepEqual(computeSecondaryPreviewTime({ ...input, trimEndSec: 15, primaryTimeSec: 15, syncOffsetSec: 0 }),
      { elementTime: firstFrame + 5, state: 'ended', waitRemainingSec: 0 })
  }
})

test('editor uses the first video segment in timeline order and includes its source start', () => {
  const clips = [{ id: 'a', kind: 'upload' }, { id: 'image', mediaType: 'image' }, { id: 'b', kind: 'url' }]
  const timeline = [
    { clipId: 'a', atStart: 5, sourceStartSec: 3 },
    { clipId: 'b', atStart: 2, sourceStartSec: 7 },
    { clipId: 'image', atStart: 0 },
  ]
  assert.deepEqual(firstSplitPreviewVideo(clips, timeline), { clip: clips[2], sourceStartSec: 7 })
  assert.deepEqual(firstSplitPreviewVideo(clips), { clip: clips[0], sourceStartSec: 0 })
  assert.deepEqual(computeSecondaryPreviewTime({
    primaryTimeSec: 30, trimStartSec: 30, secondaryKind: 'url', secondaryStartSec: 10,
    secondarySegmentStartSec: 7, secondaryTimelineOffset: 10, syncOffsetSec: 1,
  }), { elementTime: 7, state: 'waiting', waitRemainingSec: 1 })
})

test('prepareEditorSaveSettings preserves splitScreen, strips clip filePath, and omits zero or three-panel syncOffsetSec', () => {
  const split = {
    enabled: true,
    ratio: '50:50',
    swap: false,
    primaryFit: 'cover',
    secondaryFit: 'contain_blur',
    secondaryVolume: 0.4,
    syncOffsetSec: 1.25,
    matchMode: 'sequential',
    clips: [{ id: 'b1', kind: 'upload', mediaId: 'm1', filePath: 'secret/b1.mp4', label: 'Cam 2' }],
  }
  const base = {
    start: 1,
    end: 15,
    hookText: null,
    hookBanner: false,
    hookTemplate: 'editorial',
    captions: false,
    captionStyle: null,
    watermark: null,
    sourceWatermark: null,
    outro: null,
    facecam: false,
    facecamLayout: null,
    splitScreen: split,
  }
  const prepared = prepareEditorSaveSettings(base)
  assert.deepEqual(prepared.splitScreen, {
    ...split,
    clips: [{ id: 'b1', kind: 'upload', mediaId: 'm1', label: 'Cam 2' }],
  })
  assert.equal('syncOffsetSec' in sanitizeEditorSplitScreen({ ...split, syncOffsetSec: 0 }), false)
  assert.equal('syncOffsetSec' in sanitizeEditorSplitScreen({ ...split, layout: 'three_panel' }), false)
  assert.equal(settingsDiffer(base, { ...base, splitScreen: { ...split, syncOffsetSec: -0.5 } }), true)
})

test('sourcePrepMatchesTrim and isRangeCoveredBySource use covered bounds, reachedEof, and loaded video span', () => {
  const prep = {
    status: 'ready',
    rangeKey: '10:30',
    coveredStartSec: 0,
    coveredEndSec: 60,
  }
  assert.equal(sourcePrepMatchesTrim(prep, 12, 28), true)
  assert.equal(sourcePrepMatchesTrim(prep, 0, 60.04), true)
  assert.equal(sourcePrepMatchesTrim(prep, 5, 65), false)
  assert.equal(
    sourcePrepMatchesTrim({ ...prep, reachedEof: true }, 5, 80),
    true,
  )
  assert.equal(
    isRangeCoveredBySource({
      sourceUrl: '/clips/c1/editor/source',
      sourcePrep: prep,
      offset: 0,
      duration: 60,
      trimStart: 15,
      trimEnd: 45,
    }),
    true,
  )
  assert.equal(
    isRangeCoveredBySource({
      sourceUrl: '/clips/c1/editor/source',
      sourcePrep: prep,
      offset: 0,
      duration: 60,
      trimStart: 15,
      trimEnd: 75,
    }),
    false,
  )
  // Local upload/clip has offset 0 and no remote sourcePrep
  assert.equal(
    isRangeCoveredBySource({
      sourceUrl: '/media/m1/file',
      sourcePrep: null,
      offset: 0,
      duration: 120,
      trimStart: 10,
      trimEnd: 90,
    }),
    true,
  )
  // Failed prep is never considered covered
  assert.equal(
    isRangeCoveredBySource({
      sourceUrl: '/clips/c1/editor/source',
      sourcePrep: { status: 'failed', rangeKey: '10:30', error: 'err' },
      offset: 0,
      duration: 60,
      trimStart: 10,
      trimEnd: 30,
    }),
    false,
  )
  // Secondary expansion query params are appended together when valid
  assert.equal(
    editorSourceQueryPath('clip/1', 10, 30, { clipId: 'b2', start: 5, end: 40 }),
    '/clips/clip%2F1/editor?sourceStart=10&sourceEnd=30&secondaryClipId=b2&secondaryStart=5&secondaryEnd=40',
  )
})

test('prepareEditorSaveSettings normalizes primarySegments and preserves splitTimeline semantics', () => {
  const base = {
    start: 10,
    end: 30,
    hookText: null,
    hookBanner: false,
    hookTemplate: 'editorial',
    captions: false,
    captionStyle: null,
    watermark: null,
    sourceWatermark: null,
    outro: null,
    facecam: false,
    facecamLayout: null,
  }

  // Omitted fields stay omitted
  const untouched = prepareEditorSaveSettings(base)
  assert.equal('primarySegments' in untouched, false)
  assert.equal('splitTimeline' in untouched, false)

  // Single primary segment matching [start, end] collapses to null
  const singlePrimary = prepareEditorSaveSettings({
    ...base,
    primarySegments: [{ startSec: 10, endSec: 30 }],
  })
  assert.equal(singlePrimary.primarySegments, null)
  assert.equal(settingsDiffer(base, { ...base, primarySegments: [{ startSec: 10, endSec: 30 }] }), false)

  // Multi-segment primary derives bounding start/end and sanitizes splitTimeline with sourceEndSec
  const multi = prepareEditorSaveSettings({
    ...base,
    primarySegments: [
      { startSec: 12, endSec: 18 },
      { startSec: 22, endSec: 28 },
    ],
    splitTimeline: [
      { atStart: 0, atEnd: 6, clipId: 'b1', sourceStartSec: 1, sourceEndSec: 7 },
      { atStart: 6, atEnd: 12, clipId: 'b1', sourceStartSec: 10, sourceEndSec: 10.02 },
    ],
  })
  assert.equal(multi.start, 12)
  assert.equal(multi.end, 28)
  assert.deepEqual(multi.primarySegments, [
    { startSec: 12, endSec: 18 },
    { startSec: 22, endSec: 28 },
  ])
  // Second segment's invalid sourceEndSec (<= sourceStartSec + 0.05) is stripped cleanly
  assert.deepEqual(multi.splitTimeline, [
    { atStart: 0, atEnd: 6, clipId: 'b1', sourceStartSec: 1, sourceEndSec: 7 },
    { atStart: 6, atEnd: 12, clipId: 'b1', sourceStartSec: 10 },
  ])

  // Explicit null splitTimeline is preserved
  const cleared = prepareEditorSaveSettings({ ...base, splitTimeline: null })
  assert.equal(cleared.splitTimeline, null)
  const nearBoundary = [{ atStart: 0, atEnd: 1, clipId: 'b1', sourceStartSec: 1, sourceEndSec: 1.0501 }]
  const split = { enabled: true, clips: [{ id: 'b1' }] }
  assert.deepEqual(prepareEditorSaveSettings({ ...base, splitScreen: split, splitTimeline: nearBoundary }).splitTimeline, nearBoundary)
  assert.equal(prepareEditorSaveSettings({ ...base, splitScreen: { ...split, enabled: false }, splitTimeline: nearBoundary }).splitTimeline, null)
  assert.equal(prepareEditorSaveSettings({ ...base, splitScreen: { ...split, clips: [{ id: 'b2' }] }, splitTimeline: nearBoundary }).splitTimeline, null)
})

test('source expansion keeps the last playable file and its own offset through polling and other secondary lookups', () => {
  const ready = {
    sourceUrl: '/primary', sourceTimelineOffset: 3,
    sourcePrep: { status: 'ready', rangeKey: '5:10', coveredStartSec: 3, coveredEndSec: 15 },
    secondarySources: { a: { url: '/expanded-a', timelineOffset: 40 } },
  }
  const preparing = { url: null, timelineOffset: 70, prep: { status: 'preparing', rangeKey: '70:80' } }
  const next = retainEditorSourcePreviews(ready, {
    sourceUrl: null, sourceTimelineOffset: 20,
    secondarySources: { a: { url: '/default-a', timelineOffset: 0 }, b: preparing },
  }, 'b')
  assert.equal(next.sourceUrl, '/primary')
  assert.equal(next.sourceTimelineOffset, 3)
  assert.equal(next.secondarySources.a.timelineOffset, 40)
  assert.equal(next.secondarySources.b, preparing)
  assert.equal(isRangeCoveredBySource({
    ...next, offset: 3, duration: 60, trimStart: 5, trimEnd: 20,
  }), false)
})

test('a commit collects every uncovered secondary URL and groups cuts of the same source', () => {
  const segments = [
    { atStart: 0, atEnd: 1, clipId: 'a', sourceStartSec: 80, sourceEndSec: 81 },
    { atStart: 1, atEnd: 2, clipId: 'b', sourceStartSec: 40, sourceEndSec: 41 },
    { atStart: 2, atEnd: 3, clipId: 'covered', sourceStartSec: 5, sourceEndSec: 6 },
    { atStart: 3, atEnd: 4, clipId: 'a', sourceStartSec: 90, sourceEndSec: 95 },
    { atStart: 4, atEnd: 5, clipId: 'local' },
  ]
  const clips = [
    { id: 'a', kind: 'url', startSec: 10, endSec: 103 },
    { id: 'b', kind: 'url' },
    { id: 'covered', kind: 'url' },
    { id: 'local', kind: 'upload' },
  ]
  const sources = {
    covered: { url: '/covered', prep: { status: 'ready', rangeKey: '0:20', coveredStartSec: 0, coveredEndSec: 20 } },
  }
  assert.deepEqual(uncoveredSecondarySourceRanges(segments, clips, 5, sources), [
    { clipId: 'a', start: 90, end: 103 },
    { clipId: 'b', start: 40, end: 41 },
  ])
})

test('workspace preview source path and active editor render contract shapes stay stable', () => {
  assert.equal(WORKSPACE_PREVIEW_SOURCE_PATH, '/editor/preview-source')
  const prev = {
    clipIds: ['c1', 'c2'],
    active: [
      {
        renderId: 'r1',
        clipId: 'c1',
        jobId: 'j1',
        title: 'Clip One',
        mode: 'overwrite',
        status: 'rendering',
        progress: { stage: 'render', percent: 42, elapsedSec: 12 },
      },
      {
        renderId: 'r2',
        clipId: 'c2',
        jobId: 'j1',
        title: 'Clip Two',
        mode: 'new',
        status: 'rendering',
        progress: { stage: 'render', percent: 75, elapsedSec: 20 },
      },
    ],
    finished: [],
  }
  const next = {
    clipIds: ['c2'],
    active: [prev.active[1]],
    finished: [
      {
        renderId: 'r1',
        clipId: 'c1',
        sourceClipId: 'c1',
        jobId: 'j1',
        mode: 'overwrite',
        status: 'done',
      },
    ],
  }
  assert.equal(activeRendersInterval(next), ACTIVE_RENDERS_BUSY_MS)
  assert.deepEqual(finishedRenderIds(prev, next), ['c1'])
})
