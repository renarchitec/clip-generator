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
  resolveEditorSourcePrepError,
  retainEditorSourcePreviews,
  uncoveredSecondarySourceRanges,
  computeSecondaryPreviewTime,
  firstSplitPreviewVideo,
  sanitizeEditorSplitScreen,
  isCompositionStaleError,
  isCaptionSourceIncompleteError,
  WORKSPACE_PREVIEW_SOURCE_PATH,
  WORKSPACE_PREVIEW_MAX_SPAN_WEB_SEC,
  WORKSPACE_PREVIEW_MAX_SPAN_DESKTOP_SEC,
  addEditorBrollClip,
  isWorkspacePreviewSpanExceeded,
  canApplyWorkspaceSplitCut,
  replaceEditorBrollClip,
  resolveWorkspaceSplitResetState,
  secondaryClipSourceIdentity,
  areSegmentsCoveredByProxyMap,
  buildEditorProxySegmentMap,
  clusterEditorSourceSegments,
  editorSourcePlanQueryPath,
  editorSourceRetryBody,
  formatEditorSegmentsRangeKey,
  mapProxySecToSourceSec,
  mapSourceSecToProxySec,
  resolveActiveSourceSegmentMap,
  resolveEditorSourceRequestPlan,
} from './clip-editor.ts'
import {
  EMPTY_EDITOR_HISTORY,
  MAX_EDITOR_HISTORY,
  applyCaptionCueEdit,
  chooseFilmstripTier,
  computeAdaptiveRulerTicks,
  computeAnchoredScrollLeft,
  computeFilmstripCellPosition,
  computePlaybackFollowScrollLeft,
  computeTimelineGeometry,
  evaluateMotionAtFrame,
  motionCssTransform,
  needsCompositionPreviewForMotion,
  normalizeCaptionEditText,
  projectCaptionInstances,
  pushHistorySnapshot,
  redoHistory,
  reflowMotionSegments,
  resolveActiveCaptionAtFrame,
  roundCentisHalfEven,
  uncoveredPrimaryRanges,
  undoHistory,
  upsertMotionSegment,
} from './editor-nle.ts'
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
  assert.equal(
    needsOriginalSourceClip({
      url: 'Merged clips',
      primarySource: { kind: 'clip', label: 'Merged clips', durationSec: 14.37 },
    }),
    false,
  )
  assert.equal(needsOriginalSourceClip({}), true)
})

test('merged clip direct local source payload covers full duration and blocks only when unavailable', () => {
  const mergedReady = {
    sourceUrl: '/api/clips/merged-1/editor/source',
    sourcePrep: null,
    offset: 0,
    duration: 14.37,
    trimStart: 0,
    trimEnd: 14.37,
  }
  assert.equal(isRangeCoveredBySource(mergedReady), true)
  assert.equal(originalPreviewReady(mergedReady), true)
  assert.equal(cropSourceReadyForSave({ layout: defaultLayout, ...mergedReady }), true)
  assert.equal(sourcePreviewBlocked({ layout: defaultLayout, ...mergedReady }), false)

  const mergedMissing = {
    sourceUrl: null,
    sourcePrep: { status: 'unavailable', rangeKey: '0:14.37' },
    trimStart: 0,
    trimEnd: 14.37,
  }
  assert.equal(originalPreviewReady(mergedMissing), false)
  assert.equal(sourcePreviewBlocked({ layout: defaultLayout, ...mergedMissing }), true)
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
  assert.equal(sanitizeEditorSplitScreen({ ...split, loopSecondary: true }).loopSecondary, true)
  assert.equal('loopSecondary' in sanitizeEditorSplitScreen({ ...split, loopSecondary: false }), false)
  assert.equal('loopSecondary' in sanitizeEditorSplitScreen({ ...split, layout: 'three_panel', loopSecondary: true }), false)
  assert.equal(settingsDiffer(base, { ...base, splitScreen: { ...split, syncOffsetSec: -0.5 } }), true)
  assert.equal(settingsDiffer(base, { ...base, splitScreen: { ...split, loopSecondary: true } }), true)
  assert.deepEqual(computeSecondaryPreviewTime({
    primaryTimeSec: 12, trimStartSec: 10, trimEndSec: 20, secondaryKind: 'upload',
    secondaryStartSec: 0, secondaryDurationSec: 2, syncOffsetSec: 0, loopSecondary: true,
  }), { elementTime: 0, state: 'playing', waitRemainingSec: 0, cycleIndex: 1 })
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

test('undo/redo 20-step history skips no-ops, clears redo on branch, and restores full NLE state', () => {
  const makeSnap = (i) => ({
    start: i,
    end: 20 + i,
    primarySegments: null,
    splitTimeline: null,
    captionCueEdits: i > 0 ? [{ cueId: 'c1', text: `Edit ${i}` }] : null,
    motionSegments: null,
    selectedTrack: 'primary',
    selectedSegmentIndex: 0,
    selectedCueId: null,
    selectedMotionId: null,
    cursor: i,
  })

  // No-op snapshot is skipped
  let h = EMPTY_EDITOR_HISTORY
  const s0 = makeSnap(0)
  h = pushHistorySnapshot(h, s0, { ...s0 })
  assert.equal(h.past.length, 0)

  // Cap at 20 steps
  for (let i = 0; i < MAX_EDITOR_HISTORY + 5; i++) {
    h = pushHistorySnapshot(h, makeSnap(i), makeSnap(i + 1))
  }
  assert.equal(h.past.length, MAX_EDITOR_HISTORY)
  assert.equal(h.past[0].start, 5)

  // Undo & Redo roundtrip
  const cur = makeSnap(25)
  const u1 = undoHistory(h, cur)
  assert.ok(u1)
  assert.equal(u1.restored.start, 24)
  assert.equal(u1.nextState.future.length, 1)

  const r1 = redoHistory(u1.nextState, u1.restored)
  assert.ok(r1)
  assert.equal(r1.restored.start, 25)
  assert.equal(r1.nextState.future.length, 0)

  // New branch clears future stack
  const branched = pushHistorySnapshot(u1.nextState, u1.restored, makeSnap(99))
  assert.equal(branched.future.length, 0)
})

test('caption cue projection, edits, word highlights, and coverage match Blueprint Section 4', () => {
  // Ties-to-even centisecond rounding
  assert.equal(roundCentisHalfEven(0.005), 0)
  assert.equal(roundCentisHalfEven(0.015), 2)
  assert.equal(roundCentisHalfEven(0.025), 2)

  // Normalization rejects empty, control chars, and > 240 chars
  assert.equal(normalizeCaptionEditText('   '), null)
  assert.equal(normalizeCaptionEditText('hi\u0000there'), null)
  assert.equal(normalizeCaptionEditText('a'.repeat(241)), null)
  assert.equal(normalizeCaptionEditText('  hello\n\tworld  '), 'hello world')

  // Blueprint Section 4 example: cuts [10,12) and [14,17), word at 11.30 -> out 1.30, 12.40 dropped, 14.30 -> out 2.30
  const captionSource = {
    version: 1,
    coveredRanges: [{ startSec: 10, endSec: 17 }],
    cues: [
      {
        id: 'cue_1',
        startSec: 11.0,
        endSec: 15.0,
        text: 'keep drop resume',
        words: [
          { startSec: 11.3, endSec: 11.8, text: 'keep' },
          { startSec: 12.4, endSec: 12.9, text: 'drop' },
          { startSec: 14.3, endSec: 14.8, text: 'resume' },
        ],
      },
    ],
  }
  const cuts = [
    { startSec: 10, endSec: 12 },
    { startSec: 14, endSec: 17 },
  ]
  const instances = projectCaptionInstances(captionSource, null, cuts)
  assert.equal(instances.length, 2)
  assert.equal(instances[0].instanceId, 'cue_1:0')
  assert.equal(instances[0].words.length, 1)
  assert.ok(Math.abs(instances[0].words[0].outStartSec - 1.3) < 1e-4)
  assert.equal(instances[1].instanceId, 'cue_1:1')
  assert.equal(instances[1].words.length, 1)
  assert.ok(Math.abs(instances[1].words[0].outStartSec - 2.3) < 1e-4)

  // Active word highlight at output frame 42 (1.40s -> 'keep') and frame 72 (2.40s -> 'resume')
  const active0 = resolveActiveCaptionAtFrame(instances, 42)
  assert.equal(active0?.words[active0.activeWordIndex], 'keep')
  const active1 = resolveActiveCaptionAtFrame(instances, 72)
  assert.equal(active1?.words[active1.activeWordIndex], 'resume')
  assert.equal(resolveActiveCaptionAtFrame(instances, 0), null)

  // Text edit produces uniform word timing; hidden tombstone suppresses monitor dialogue
  const edited = applyCaptionCueEdit(null, captionSource.cues[0], { text: 'alpha beta' })
  const projEdited = projectCaptionInstances(captionSource, edited, [{ startSec: 10, endSec: 17 }])
  assert.deepEqual(projEdited[0].words.map((w) => w.text), ['alpha', 'beta'])
  const hidden = applyCaptionCueEdit(edited, captionSource.cues[0], { hidden: true })
  const projHidden = projectCaptionInstances(captionSource, hidden, [{ startSec: 10, endSec: 17 }], true)
  assert.equal(resolveActiveCaptionAtFrame(projHidden, 45), null)

  // Partial coverage detects uncovered segment
  assert.deepEqual(
    uncoveredPrimaryRanges([{ startSec: 10, endSec: 20 }], [{ startSec: 10, endSec: 15 }]),
    [{ startSec: 15, endSec: 20 }],
  )
})

test('motion math across all 5 presets, CSS transform, reflow on cut, and composition preview predicate', () => {
  // Blueprint Section 6 exact fixture: a=2, b=6, linear, I=0.25 -> z=1 on 0..2, 1.08333 on 3, 1.16667 on 4, 1.25 on 5, 1 on 6
  const fixtureSeg = [{
    id: 'm1',
    startSec: 2 / 30,
    endSec: 6 / 30,
    preset: 'zoom_in',
    intensity: 0.25,
    easing: 'linear',
  }]
  assert.equal(evaluateMotionAtFrame(fixtureSeg, 0).z, 1)
  assert.equal(evaluateMotionAtFrame(fixtureSeg, 1).z, 1)
  assert.equal(evaluateMotionAtFrame(fixtureSeg, 2).z, 1)
  assert.ok(Math.abs(evaluateMotionAtFrame(fixtureSeg, 3).z - 1.0833333) < 1e-5)
  assert.ok(Math.abs(evaluateMotionAtFrame(fixtureSeg, 4).z - 1.1666667) < 1e-5)
  assert.ok(Math.abs(evaluateMotionAtFrame(fixtureSeg, 5).z - 1.25) < 1e-5)
  assert.equal(evaluateMotionAtFrame(fixtureSeg, 6).z, 1)

  // All 5 presets & CSS affine transform
  const presets = ['zoom_in', 'zoom_out', 'punch_in', 'pan_left', 'pan_right']
  for (const preset of presets) {
    const segs = [{ id: preset, startSec: 0, endSec: 1, preset, intensity: 0.2, easing: 'ease_in_out' }]
    const startSample = evaluateMotionAtFrame(segs, 0)
    const endSample = evaluateMotionAtFrame(segs, 29)
    assert.equal(startSample.active, true)
    assert.equal(startSample.hy, 0.5)
    assert.ok(startSample.z >= 1 && endSample.z >= 1)
    if (preset === 'pan_left') {
      assert.equal(startSample.hx, 1)
      assert.equal(endSample.hx, 0)
    }
    if (preset === 'pan_right') {
      assert.equal(startSample.hx, 0)
      assert.equal(endSample.hx, 1)
    }
    if (preset === 'punch_in') {
      // Holds terminal zoom at u >= 0.2 (frame 6..29)
      assert.ok(Math.abs(evaluateMotionAtFrame(segs, 10).z - 1.2) < 1e-6)
      assert.ok(Math.abs(endSample.z - 1.2) < 1e-6)
    }
    const css = motionCssTransform(endSample, 360, 640)
    assert.equal(css?.transformOrigin, '0 0')
    assert.ok(css?.transform.includes('translate(') && css?.transform.includes('scale('))
  }

  // Overlap rejection on upsert
  const baseMotion = [{ id: 'a', startSec: 0, endSec: 2, preset: 'zoom_in', intensity: 0.15, easing: 'ease_in_out' }]
  assert.equal(
    upsertMotionSegment(baseMotion, { id: 'b', startSec: 1, endSec: 3, preset: 'pan_left', intensity: 0.15, easing: 'linear' }, 150),
    null,
  )
  assert.ok(
    upsertMotionSegment(baseMotion, { id: 'b', startSec: 2, endSec: 4, preset: 'pan_left', intensity: 0.15, easing: 'linear' }, 150),
  )

  // Reflow across harmless split preserves motion window intact; deletion shortens/shifts cleanly
  const oldPrim = [{ startSec: 10, endSec: 16 }]
  const splitPrim = [{ startSec: 10, endSec: 13 }, { startSec: 13, endSec: 16 }]
  const motion = [{ id: 'm1', startSec: 1, endSec: 5, preset: 'zoom_in', intensity: 0.2, easing: 'ease_in_out' }]
  const afterSplit = reflowMotionSegments(motion, oldPrim, splitPrim)
  assert.deepEqual(afterSplit, [{ id: 'm1', startSec: 1, endSec: 5, preset: 'zoom_in', intensity: 0.2, easing: 'ease_in_out' }])

  // Removing [10, 13) removes output 0..3 -> motion [1,5) becomes [0,2)
  const afterDelete = reflowMotionSegments(motion, splitPrim, [{ startSec: 13, endSec: 16 }])
  assert.deepEqual(afterDelete, [{ id: 'm1', startSec: 0, endSec: 2, preset: 'zoom_in', intensity: 0.2, easing: 'ease_in_out' }])

  // Composition preview predicate & 409/422 error classifiers
  assert.equal(needsCompositionPreviewForMotion({ motionSegments: motion, reframe: 'face_tracking' }), true)
  assert.equal(needsCompositionPreviewForMotion({ motionSegments: motion, reframe: 'center_crop' }), false)
  assert.equal(needsCompositionPreviewForMotion({ motionSegments: null, reframe: 'face_tracking' }), false)
  const loopSplit = { enabled: true, loopSecondary: true, clips: [{ id: 'b', mediaType: 'video' }] }
  assert.equal(needsCompositionPreviewForMotion({ motionSegments: motion, splitScreen: loopSplit, sourcesReady: true }), true)
  assert.equal(needsCompositionPreviewForMotion({ motionSegments: motion, splitScreen: loopSplit, sourcesReady: false }), false)
  assert.equal(needsCompositionPreviewForMotion({
    motionSegments: motion,
    splitScreen: { ...loopSplit, layout: 'three_panel' },
    sourcesReady: true,
  }), true)
  assert.equal(isCompositionStaleError({ status: 409, body: { code: 'composition_stale' } }), true)
  assert.equal(isCaptionSourceIncompleteError({ status: 422, body: { code: 'caption_source_incomplete' } }), true)
})

test('timeline zoom/scroll anchor, ruler ticks, filmstrip sampling, and save serialization', () => {
  const geom1 = computeTimelineGeometry(600, 1, 900)
  const geom4 = computeTimelineGeometry(600, 4, 900)
  assert.equal(geom1.contentWidth, 600)
  assert.equal(geom4.contentWidth, 2400)

  // Anchored zoom preserves playhead viewport X
  const newScroll = computeAnchoredScrollLeft({
    oldScrollLeft: 0,
    oldContentWidth: 600,
    newContentWidth: 2400,
    viewportWidth: 600,
    anchorFraction: 0.5,
  })
  assert.equal(newScroll, 900)

  // Playback follow scrolls only outside 15-85% safe band and lands playhead near 35%
  assert.equal(computePlaybackFollowScrollLeft({ playheadX: 300, scrollLeft: 0, viewportWidth: 600, contentWidth: 2400 }), null)
  assert.equal(computePlaybackFollowScrollLeft({ playheadX: 550, scrollLeft: 0, viewportWidth: 600, contentWidth: 2400 }), 340)

  // Ruler ticks include 0, end, and subsecond ticks at high zoom without terminal collisions
  const ticks = computeAdaptiveRulerTicks(5, 2400, 72)
  assert.equal(ticks[0].timeSec, 0)
  assert.ok(ticks.some((tk) => tk.label.includes('.')))
  assert.equal(ticks[ticks.length - 1].isTerminal, true)

  // Filmstrip tier & 8x3 page/col/row cell sampling
  assert.equal(chooseFilmstripTier(40), 1)
  assert.equal(chooseFilmstripTier(150), 2)
  assert.equal(chooseFilmstripTier(400), 4)
  assert.deepEqual(computeFilmstripCellPosition(0, 1, 30), { page: 0, cellIndex: 0, col: 0, row: 0 })
  assert.deepEqual(computeFilmstripCellPosition(25, 1, 30), { page: 1, cellIndex: 1, col: 1, row: 0 })

  // Save payload & settingsDiffer preserve absent vs null vs array for captionCueEdits & motionSegments
  const base = {
    start: 0,
    end: 10,
    hookText: null,
    hookBanner: false,
    hookTemplate: 'editorial',
    captions: true,
    captionStyle: null,
    watermark: null,
    sourceWatermark: null,
    outro: null,
    facecam: false,
    facecamLayout: null,
  }
  const omitted = prepareEditorSaveSettings(base)
  assert.equal('captionCueEdits' in omitted, false)
  assert.equal('motionSegments' in omitted, false)
  const cleared = prepareEditorSaveSettings({ ...base, captionCueEdits: [], motionSegments: [] })
  assert.equal(cleared.captionCueEdits, null)
  assert.equal(cleared.motionSegments, null)
  assert.equal(settingsDiffer(base, { ...base, motionSegments: null }), false)
  assert.equal(
    settingsDiffer(base, {
      ...base,
      motionSegments: [{ id: 'm1', startSec: 0, endSec: 2, preset: 'zoom_in', intensity: 0.15, easing: 'ease_in_out' }],
    }),
    true,
  )

  // Shared @clipper/shared parity: C1 control rejection and totalFrames clamping on save payload
  assert.equal(normalizeCaptionEditText('bad\u0085control'), null)
  const clampedPayload = prepareEditorSaveSettings({
    ...base,
    start: 0,
    end: 3,
    motionSegments: [
      { id: 'm_clamp', startSec: 1, endSec: 5, preset: 'zoom_in', intensity: 0.2, easing: 'ease_in_out' },
      { id: 'm_drop', startSec: 2.9, endSec: 6, preset: 'pan_left', intensity: 0.2, easing: 'linear' },
    ],
  })
  assert.deepEqual(clampedPayload.motionSegments, [
    { id: 'm_clamp', startSec: 1, endSec: 3, preset: 'zoom_in', intensity: 0.2, easing: 'ease_in_out' },
  ])
})

test('resolveEditorSourcePrepError maps safe errorCode to active locale and coverage helpers reject false EOF against known source duration', () => {
  const enMessages = {
    timeout: 'Source preview timed out for this range. Try a shorter range or retry.',
    truncated: 'Downloaded preview stopped before covering this range. Retry to download again.',
    live_unsupported: 'Live or unfinished streams cannot be previewed here yet.',
    invalid_range: 'Selected range is outside the available source duration.',
    download_failed: 'Could not prepare the original source video. Retry or adjust the range.',
  }
  assert.equal(
    resolveEditorSourcePrepError({ errorCode: 'timeout', error: 'Waktu habis' }, enMessages, 'fallback'),
    enMessages.timeout,
  )
  assert.equal(
    resolveEditorSourcePrepError({ errorCode: 'truncated', error: 'Terpotong' }, enMessages, 'fallback'),
    enMessages.truncated,
  )
  assert.equal(
    resolveEditorSourcePrepError(
      { error: 'Video sumber asli tidak dapat disiapkan. Coba lagi.' },
      enMessages,
      'fallback',
    ),
    enMessages.download_failed,
  )
  assert.equal(resolveEditorSourcePrepError(null, enMessages, 'fallback'), 'fallback')

  const legacyPartialPrep = {
    status: 'ready',
    rangeKey: '65.15:965.15',
    coveredStartSec: 65.15,
    coveredEndSec: 317.017,
    reachedEof: true,
  }
  assert.equal(sourcePrepMatchesTrim(legacyPartialPrep, 65.15, 965.15, 8818.233), false)
  assert.equal(
    isRangeCoveredBySource({
      sourceUrl: '/api/editor/preview-source/fp',
      sourcePrep: legacyPartialPrep,
      offset: 65.15,
      duration: 251.867,
      trimStart: 65.15,
      trimEnd: 500,
      sourceDurationSec: 8818.233,
    }),
    false,
  )
  assert.equal(
    originalPreviewReady({
      sourceUrl: '/api/editor/preview-source/fp',
      sourcePrep: legacyPartialPrep,
      trimStart: 65.15,
      trimEnd: 965.15,
      offset: 65.15,
      duration: 251.867,
      sourceDurationSec: 8818.233,
    }),
    false,
  )
  assert.equal(sourcePrepMatchesTrim(legacyPartialPrep, 65.15, 400, 317.5), true)
})

test('URL Sync & Cut span guard, incomplete preview apply gate, and multi-part reset integrity', () => {
  assert.equal(WORKSPACE_PREVIEW_MAX_SPAN_WEB_SEC, 900)
  assert.equal(WORKSPACE_PREVIEW_MAX_SPAN_DESKTOP_SEC, 900)

  // Web & Desktop URL span: under-cap (899s) & exact-cap (900s) allowed; over-cap (900.1s) blocked
  assert.equal(isWorkspacePreviewSpanExceeded({ sourceKind: 'url', startSec: 10, endSec: 909, isDesktop: false }), false)
  assert.equal(isWorkspacePreviewSpanExceeded({ sourceKind: 'url', startSec: 10, endSec: 910, isDesktop: false }), false)
  assert.equal(isWorkspacePreviewSpanExceeded({ sourceKind: 'url', startSec: 10, endSec: 910.1, isDesktop: false }), true)
  assert.equal(isWorkspacePreviewSpanExceeded({ sourceKind: 'url', startSec: 10, endSec: 910, isDesktop: true }), false)
  assert.equal(isWorkspacePreviewSpanExceeded({ sourceKind: 'url', startSec: 10, endSec: 910.1, isDesktop: true }), true)

  // Direct uploads and owned clips are exempt from URL span cap
  assert.equal(isWorkspacePreviewSpanExceeded({ sourceKind: 'upload', startSec: 0, endSec: 2000, isDesktop: false }), false)
  assert.equal(isWorkspacePreviewSpanExceeded({ sourceKind: 'clip', startSec: 0, endSec: 2000, isDesktop: false }), false)

  // Incomplete / partial URL preview source blocks Apply; full coverage or direct source passes
  const threeCuts = [
    { startSec: 10, endSec: 25 },
    { startSec: 80, endSec: 95 },
    { startSec: 160, endSec: 180 },
  ]
  assert.deepEqual(
    canApplyWorkspaceSplitCut({
      sourceKind: 'url',
      start: 10,
      end: 180,
      primarySegments: threeCuts,
      sourceUrl: '/preview.mp4',
      sourcePrep: { status: 'ready', rangeKey: '10:120', coveredStartSec: 10, coveredEndSec: 120 },
      offset: 10,
      duration: 110,
      isDesktop: false,
    }),
    { ok: false, reason: 'source_incomplete' },
  )
  // Legacy unverified short reachedEof is also rejected when known source duration is longer
  assert.deepEqual(
    canApplyWorkspaceSplitCut({
      sourceKind: 'url',
      start: 10,
      end: 180,
      primarySegments: threeCuts,
      sourceUrl: '/preview.mp4',
      sourcePrep: { status: 'ready', rangeKey: '10:180', coveredStartSec: 10, coveredEndSec: 120, reachedEof: true },
      offset: 10,
      duration: 110,
      sourceDurationSec: 600,
      isDesktop: false,
    }),
    { ok: false, reason: 'source_incomplete' },
  )
  assert.deepEqual(
    canApplyWorkspaceSplitCut({
      sourceKind: 'url',
      start: 10,
      end: 180,
      primarySegments: threeCuts,
      sourceUrl: '/preview.mp4',
      sourcePrep: { status: 'ready', rangeKey: '10:180', coveredStartSec: 10, coveredEndSec: 180 },
      offset: 10,
      duration: 170,
      isDesktop: false,
    }),
    { ok: true },
  )
  assert.deepEqual(
    canApplyWorkspaceSplitCut({
      sourceKind: 'url',
      start: 10,
      end: 950,
      primarySegments: [{ startSec: 10, endSec: 30 }, { startSec: 930, endSec: 950 }],
      sourceUrl: '/preview.mp4',
      sourcePrep: { status: 'ready', rangeKey: '10:950', coveredStartSec: 10, coveredEndSec: 950 },
      offset: 10,
      duration: 940,
      isDesktop: false,
    }),
    { ok: false, reason: 'span_exceeded' },
  )
  assert.deepEqual(
    canApplyWorkspaceSplitCut({
      sourceKind: 'upload',
      start: 10,
      end: 2000,
      primarySegments: [{ startSec: 10, endSec: 30 }, { startSec: 1980, endSec: 2000 }],
      sourceUrl: null,
      sourcePrep: null,
      offset: 0,
      duration: 0,
      isDesktop: false,
    }),
    { ok: true },
  )

  // Reset restores opening 3-part cuts & timeline cleanly without wiping initial gaps
  const resetState = resolveWorkspaceSplitResetState({
    initialStart: 10,
    initialEnd: 180,
    initialPrimarySegments: threeCuts,
    initialSplitTimeline: [{ atStart: 0, atEnd: 20, clipId: 'b1', sourceStartSec: 2 }],
  })
  assert.equal(resetState.start, 10)
  assert.equal(resetState.end, 180)
  assert.deepEqual(resetState.primarySegments, threeCuts)
  assert.deepEqual(resetState.splitTimeline, [{ atStart: 0, atEnd: 20, clipId: 'b1', sourceStartSec: 2 }])
})

test('6-part >30m clip (311..3110s, 204s total) maps Parts 1-6 including 41:20 and 51:08 without 1800s clamping while preserving canonical EDL', () => {
  const sixParts = [
    { startSec: 311, endSec: 343 },
    { startSec: 720, endSec: 752 },
    { startSec: 1210, endSec: 1242 },
    { startSec: 1750, endSec: 1782 },
    { startSec: 2480, endSec: 2514 }, // 41:20..41:54
    { startSec: 3068, endSec: 3110 }, // 51:08..51:50
  ]
  assert.deepEqual(clusterEditorSourceSegments(sixParts), sixParts)

  const plan = resolveEditorSourceRequestPlan(311, 3110, sixParts)
  assert.equal(plan.kind, 'segments')
  assert.equal(plan.start, 311)
  assert.equal(plan.end, 3110)
  assert.equal(
    plan.rangeKey,
    '311:343,720:752,1210:1242,1750:1782,2480:2514,3068:3110',
  )
  assert.equal(
    editorSourcePlanQueryPath('clip-6p', plan, { clipId: 'b1', start: 0, end: 30 }),
    '/clips/clip-6p/editor?sourceSegments=311%3A343%2C720%3A752%2C1210%3A1242%2C1750%3A1782%2C2480%3A2514%2C3068%3A3110&secondaryClipId=b1&secondaryStart=0&secondaryEnd=30',
  )
  assert.deepEqual(editorSourceRetryBody(plan), { segments: sixParts })

  const segmentMap = buildEditorProxySegmentMap(sixParts)
  assert.deepEqual(segmentMap, [
    { sourceStartSec: 311, sourceEndSec: 343, proxyStartSec: 0, proxyEndSec: 32 },
    { sourceStartSec: 720, sourceEndSec: 752, proxyStartSec: 32, proxyEndSec: 64 },
    { sourceStartSec: 1210, sourceEndSec: 1242, proxyStartSec: 64, proxyEndSec: 96 },
    { sourceStartSec: 1750, sourceEndSec: 1782, proxyStartSec: 96, proxyEndSec: 128 },
    { sourceStartSec: 2480, sourceEndSec: 2514, proxyStartSec: 128, proxyEndSec: 162 },
    { sourceStartSec: 3068, sourceEndSec: 3110, proxyStartSec: 162, proxyEndSec: 204 },
  ])

  // Bidirectional coordinate mapping across all 6 parts, stitch seams, and Part 5 (41:20) & Part 6 (51:08)
  assert.equal(mapSourceSecToProxySec(segmentMap, 0, 311), 0)
  assert.equal(mapSourceSecToProxySec(segmentMap, 0, 2480), 128)
  assert.equal(mapSourceSecToProxySec(segmentMap, 0, 2495), 143)
  assert.equal(mapSourceSecToProxySec(segmentMap, 0, 3068), 162)
  assert.equal(mapSourceSecToProxySec(segmentMap, 0, 3100), 194)
  assert.equal(mapSourceSecToProxySec(segmentMap, 0, 3110), 204)

  assert.equal(mapProxySecToSourceSec(segmentMap, 0, 0), 311)
  assert.equal(mapProxySecToSourceSec(segmentMap, 0, 31.9), 342.9)
  assert.equal(mapProxySecToSourceSec(segmentMap, 0, 32), 720) // Seamless seam transition
  assert.equal(mapProxySecToSourceSec(segmentMap, 0, 128), 2480) // Part 5 at 41:20
  assert.equal(mapProxySecToSourceSec(segmentMap, 0, 143), 2495)
  assert.equal(mapProxySecToSourceSec(segmentMap, 0, 162), 3068) // Part 6 at 51:08
  assert.equal(mapProxySecToSourceSec(segmentMap, 0, 204), 3110)

  // Filmstrip cell sampling maps Part 5 (2497s) & Part 6 (3089s) into the 204s proxy sprite sheet
  const filmstripLocalPart5 = mapSourceSecToProxySec(segmentMap, 0, 2497)
  const filmstripLocalPart6 = mapSourceSecToProxySec(segmentMap, 0, 3089)
  assert.equal(filmstripLocalPart5, 145)
  assert.equal(filmstripLocalPart6, 183)
  const cell5 = computeFilmstripCellPosition(filmstripLocalPart5, 2, 204)
  const cell6 = computeFilmstripCellPosition(filmstripLocalPart6, 2, 204)
  assert.ok(cell5.page >= 0 && cell6.page > cell5.page)

  // Coverage, facecam crop readiness, and inward vs outward edit detection
  const sourcePrep = {
    status: 'ready',
    rangeKey: formatEditorSegmentsRangeKey(sixParts),
    coveredSegments: segmentMap,
  }
  assert.deepEqual(resolveActiveSourceSegmentMap({ sourcePrep }), segmentMap)
  assert.equal(
    originalPreviewReady({
      sourceUrl: '/clips/clip-6p/editor/source/fp',
      sourcePrep,
      sourceSegmentMap: segmentMap,
      trimStart: 311,
      trimEnd: 3110,
      segments: sixParts,
      offset: 0,
      duration: 204,
    }),
    true,
  )
  assert.equal(
    cropSourceReadyForSave({
      layout: defaultLayout,
      sourceUrl: '/clips/clip-6p/editor/source/fp',
      sourcePrep,
      sourceSegmentMap: segmentMap,
      trimStart: 311,
      trimEnd: 3110,
      segments: sixParts,
    }),
    true,
  )
  assert.equal(
    sourcePreviewBlocked({
      layout: defaultLayout,
      sourceUrl: '/clips/clip-6p/editor/source/fp',
      sourcePrep,
      sourceSegmentMap: segmentMap,
      trimStart: 311,
      trimEnd: 3110,
      segments: sixParts,
    }),
    false,
  )

  // Inward split/trim/delete stays covered without re-downloading
  const inwardEdited = [
    { startSec: 315, endSec: 340 },
    { startSec: 2480, endSec: 2495 },
    { startSec: 2500, endSec: 2514 },
    { startSec: 3070, endSec: 3105 },
  ]
  assert.equal(areSegmentsCoveredByProxyMap(inwardEdited, segmentMap), true)
  assert.equal(
    isRangeCoveredBySource({
      sourceUrl: '/clips/clip-6p/editor/source/fp',
      sourcePrep,
      sourceSegmentMap: segmentMap,
      offset: 0,
      duration: 204,
      trimStart: 315,
      trimEnd: 3105,
      segments: inwardEdited,
    }),
    true,
  )

  // Outward expansion past 3110s is uncovered and triggers a fresh request
  const outwardEdited = [...sixParts.slice(0, 5), { startSec: 3068, endSec: 3125 }]
  assert.equal(
    isRangeCoveredBySource({
      sourceUrl: '/clips/clip-6p/editor/source/fp',
      sourcePrep,
      sourceSegmentMap: segmentMap,
      offset: 0,
      duration: 204,
      trimStart: 311,
      trimEnd: 3125,
      segments: outwardEdited,
    }),
    false,
  )

  // Retain helper preserves sourceSegmentMap while expanding
  const retained = retainEditorSourcePreviews(
    { sourceUrl: '/clips/clip-6p/editor/source/fp', sourceSegmentMap: segmentMap, sourcePrep },
    { sourceUrl: null, sourcePrep: { status: 'preparing', rangeKey: formatEditorSegmentsRangeKey(outwardEdited) } },
  )
  assert.equal(retained.sourceUrl, '/clips/clip-6p/editor/source/fp')
  assert.deepEqual(retained.sourceSegmentMap, segmentMap)

  // Save/Overwrite payload preserves canonical absolute primarySegments (never proxy coordinates)
  const savedPayload = prepareEditorSaveSettings({
    start: 311,
    end: 3110,
    primarySegments: sixParts,
    hookText: '6-part clip',
    hookBanner: true,
    hookTemplate: 'bold',
    hookMotion: { intro: 'fade', live: 'none' },
    captions: true,
    captionStyle: null,
    facecam: false,
    facecamLayout: null,
    outro: null,
  })
  assert.equal(savedPayload.start, 311)
  assert.equal(savedPayload.end, 3110)
  assert.deepEqual(savedPayload.primarySegments, sixParts)
})

test('splitParts save serialization, explicit null clearing, dirty check, and sparse Workspace sourceSegmentMap', () => {
  const splitScreen = {
    enabled: true,
    layout: 'two_panel',
    ratio: '50:50',
    swap: false,
    primaryFit: 'cover',
    secondaryFit: 'cover',
    secondaryVolume: 0,
    matchMode: 'auto',
    clips: [{ id: 'b1', kind: 'upload', mediaType: 'video', mediaId: 'm1', label: 'B1', durationSec: 20 }],
  }
  const baseSettings = {
    start: 10,
    end: 120,
    primarySegments: [
      { startSec: 10, endSec: 25 },
      { startSec: 100, endSec: 120 },
    ],
    splitScreen,
    splitTimeline: [{ atStart: 0, atEnd: 35, clipId: 'b1', sourceStartSec: 0 }],
    splitParts: [
      { primaryCutIndices: [0], kind: 'broll', splitTimeline: [{ atStart: 0, atEnd: 15, clipId: 'b1', sourceStartSec: 0 }], syncOffsetSec: 1, loopSecondary: true },
      { primaryCutIndices: [1], kind: 'empty' },
    ],
    hookText: null,
    hookBanner: false,
    hookTemplate: 'editorial',
    hookMotion: { entrance: 'none', exit: 'none' },
    captions: true,
    captionStyle: null,
    facecam: false,
    facecamLayout: null,
    outro: null,
  }

  // Non-null splitParts is authoritative and omits splitTimeline on save
  const savedWithParts = prepareEditorSaveSettings(baseSettings)
  assert.equal(savedWithParts.splitTimeline, undefined)
  assert.equal(savedWithParts.splitParts.length, 2)
  assert.equal(savedWithParts.splitParts[0].kind, 'broll')
  assert.equal(savedWithParts.splitParts[1].kind, 'empty')

  // Explicit splitParts: null is preserved on save to clear splitParts
  const cleared = { ...baseSettings, splitParts: null }
  const savedCleared = prepareEditorSaveSettings(cleared)
  assert.equal(savedCleared.splitParts, null)
  assert.equal(settingsDiffer(baseSettings, cleared), true)

  // Sparse merged clip (>900s outer span) passes canApplyWorkspaceSplitCut when sourceSegmentMap covers both cuts
  const sparseCuts = [
    { startSec: 10, endSec: 30 },
    { startSec: 1200, endSec: 1220 },
  ]
  const sparseMap = buildEditorProxySegmentMap(sparseCuts)
  assert.deepEqual(
    canApplyWorkspaceSplitCut({
      sourceKind: 'url',
      start: 10,
      end: 1220,
      primarySegments: sparseCuts,
      sourceUrl: '/api/editor/preview-source/fp',
      sourcePrep: { status: 'ready', rangeKey: formatEditorSegmentsRangeKey(sparseCuts), coveredSegments: sparseMap },
      sourceSegmentMap: sparseMap,
      offset: 0,
      duration: 40,
      isDesktop: false,
    }),
    { ok: true },
  )
})

test('primary-only save retains unchanged B windows, preserves null clear, and queues late-visible offset B URLs', () => {
  const splitScreen = {
    enabled: true,
    ratio: '50:50',
    swap: false,
    primaryFit: 'cover',
    secondaryFit: 'cover',
    secondaryVolume: 0.5,
    syncOffsetSec: -2,
    matchMode: 'sequential',
    clips: [
      { id: 'b1', kind: 'url', url: 'https://www.youtube.com/watch?v=secondary1' },
      { id: 'b2', kind: 'url', url: 'https://www.youtube.com/watch?v=secondary2' },
    ],
  }
  const bTimeline = [
    { atStart: 0, atEnd: 4, clipId: 'b1', sourceStartSec: 0 },
    { atStart: 4, atEnd: 10, clipId: 'b2', sourceStartSec: 10 },
  ]
  const base = {
    start: 100,
    end: 110,
    primarySegments: [
      { startSec: 100, endSec: 104 },
      { startSec: 107, endSec: 110 },
    ],
    splitScreen,
    splitTimeline: bTimeline,
    hookText: 'Split edit',
    hookBanner: false,
    hookTemplate: 'bold',
    hookMotion: { intro: 'none', live: 'none' },
    captions: false,
    captionStyle: null,
    facecam: false,
    facecamLayout: null,
    outro: null,
  }
  const saved = prepareEditorSaveSettings(base)
  assert.deepEqual(saved.splitTimeline, bTimeline)

  const cleared = prepareEditorSaveSettings({ ...base, splitTimeline: null })
  assert.equal(cleared.splitTimeline, null)

  // Signed -2s offset shifts b2 [4,10) into [2,3) on a 3s output and queues its URL range [10,11]
  assert.deepEqual(
    uncoveredSecondarySourceRanges(bTimeline, splitScreen.clips, 3, {}, { syncOffsetSec: -2 }),
    [
      { clipId: 'b1', start: 2, end: 4 },
      { clipId: 'b2', start: 10, end: 11 },
    ],
  )
  // Without negative offset, b2 [4,10) is outside 3s output and is not queued
  assert.deepEqual(
    uncoveredSecondarySourceRanges(bTimeline, splitScreen.clips, 3, {}, { syncOffsetSec: 0 }),
    [{ clipId: 'b1', start: 0, end: 3 }],
  )

  // Atomic undo/redo retains planned splitTimeline across primary edits and cancel restores pre-drag snapshot
  const beforeSnap = {
    start: 100,
    end: 110,
    primarySegments: undefined,
    splitTimeline: undefined,
    captionCueEdits: undefined,
    motionSegments: undefined,
    selectedTrack: 'primary',
    selectedSegmentIndex: 0,
    selectedCueId: null,
    selectedMotionId: null,
    cursor: 0,
  }
  const afterSnap = {
    ...beforeSnap,
    end: 107,
    primarySegments: [{ startSec: 100, endSec: 104 }, { startSec: 107, endSec: 110 }],
    splitTimeline: bTimeline,
  }
  const h1 = pushHistorySnapshot(EMPTY_EDITOR_HISTORY, beforeSnap, afterSnap)
  const undone = undoHistory(h1, afterSnap)
  assert.ok(undone)
  assert.equal(undone.restored.splitTimeline, undefined)
  const redone = redoHistory(undone.nextState, undone.restored)
  assert.ok(redone)
  assert.deepEqual(redone.restored.splitTimeline, bTimeline)
})

test('layered freeCrop is canonicalized before save and dirty comparison', () => {
  const base = { start: 1, end: 10, hookText: null, captions: true, watermark: null, sourceWatermark: null, outro: null, facecam: false, facecamLayout: null, reframe: 'free_crop' }
  const layer = { x: 0.1, y: 0.2, width: 0.5, height: 0.4, outX: 0, outY: 0, outWidth: 1, outHeight: 1 }
  const a = { ...base, freeCrop: { layers: [layer] } }
  const b = { ...base, freeCrop: { layers: [{ ...layer, extra: 'ignored' }] } }
  assert.equal(settingsDiffer(a, b), false)
  assert.deepEqual(prepareEditorSaveSettings(b).freeCrop, { layers: [layer] })
  assert.equal(settingsDiffer(a, { ...base, freeCrop: { layers: [layer, { ...layer, outX: 0.5, outWidth: 0.5 }] } }), true)
  // Legacy crop is preserved untouched; garbage collapses to null.
  assert.deepEqual(prepareEditorSaveSettings({ ...base, freeCrop: { centerX: 0.4, centerY: 0.5, scale: 1.5 } }).freeCrop, { centerX: 0.4, centerY: 0.5, scale: 1.5 })
  assert.equal(prepareEditorSaveSettings({ ...base, freeCrop: { layers: [] } }).freeCrop, null)
  assert.equal('freeCrop' in prepareEditorSaveSettings(base), false)

  // Canonical sourceDisplayWidth/Height survive retainEditorSourcePreviews for Editor & Sync & Cut.
  const retained = retainEditorSourcePreviews(
    { sourceUrl: '/api/editor/preview-source/a', sourceTimelineOffset: 0, sourceDisplayWidth: 1920, sourceDisplayHeight: 1080, sourcePrep: null, secondarySources: {} },
    { sourceUrl: null, sourceTimelineOffset: 0, sourcePrep: { status: 'preparing', rangeKey: '0:10' }, secondarySources: {} },
  )
  assert.equal(retained.sourceDisplayWidth, 1920)
  assert.equal(retained.sourceDisplayHeight, 1080)
})

test('resolvedSplitTimeline parity, replaceEditorBrollClip, addEditorBrollClip, and undo/redo integration', () => {
  const splitScreen = {
    enabled: true,
    layout: 'two_panel',
    clips: [
      { id: 'c1', kind: 'url', url: 'https://example.com/old.mp4', label: 'Old B1' },
      { id: 'c2', kind: 'upload', mediaId: 'm2', label: 'B2' },
    ],
  }
  const resolved = [
    { atStart: 0, atEnd: 5, clipId: 'c1', sourceStartSec: 12, sourceEndSec: 17 },
    { atStart: 5, atEnd: 10, clipId: 'c2', sourceStartSec: 3 },
  ]
  const base = {
    start: 10,
    end: 20,
    hookText: null,
    hookBanner: false,
    captions: false,
    facecam: false,
    facecamLayout: null,
    outro: null,
    splitScreen,
    resolvedSplitTimeline: resolved,
  }

  // Untouched resolvedSplitTimeline is preserved on save and not dirty
  const savedUntouched = prepareEditorSaveSettings(base)
  assert.deepEqual(savedUntouched.resolvedSplitTimeline, resolved)
  assert.equal(savedUntouched.splitTimeline, undefined)
  assert.equal(settingsDiffer(base, { ...base }), false)

  // Replace keeps stable clip.id, resets incompatible old trims only on replaced clip, preserves unrelated slices, and updates sourceIdentity
  const oldIdentity = secondaryClipSourceIdentity(splitScreen.clips[0])
  const replaced = replaceEditorBrollClip({
    splitScreen,
    splitTimeline: undefined,
    splitParts: undefined,
    resolvedSplitTimeline: resolved,
    targetClipId: 'c1',
    replacementClip: { id: 'ignored-temp', kind: 'url', url: 'https://example.com/new.mp4', label: 'New B1' },
  })
  assert.equal(replaced.splitScreen.clips[0].id, 'c1')
  assert.equal(replaced.splitScreen.clips[0].url, 'https://example.com/new.mp4')
  assert.notEqual(secondaryClipSourceIdentity(replaced.splitScreen.clips[0]), oldIdentity)
  assert.equal(replaced.resolvedSplitTimeline, null)
  assert.equal(replaced.splitTimeline[0].clipId, 'c1')
  assert.equal(replaced.splitTimeline[0].sourceStartSec, 0)
  assert.equal(replaced.splitTimeline[0].sourceEndSec, undefined)
  assert.equal(replaced.splitTimeline[1].clipId, 'c2')
  assert.equal(replaced.splitTimeline[1].sourceStartSec, 3)

  // Dirty check detects replacement
  const afterReplaceSettings = {
    ...base,
    splitScreen: replaced.splitScreen,
    splitTimeline: replaced.splitTimeline,
    resolvedSplitTimeline: replaced.resolvedSplitTimeline,
  }
  assert.equal(settingsDiffer(base, afterReplaceSettings), true)

  // Add appends a fresh clip ID and binds it to the active secondary segment (or empty part)
  const added = addEditorBrollClip({
    splitScreen: replaced.splitScreen,
    splitTimeline: replaced.splitTimeline,
    splitParts: undefined,
    resolvedSecondary: replaced.splitTimeline,
    newClip: { id: 'c3', kind: 'upload', mediaId: 'm3', label: 'New Upload' },
    activePartIndex: null,
    activeSegmentIndex: 1,
    totalOutDurationSec: 10,
  })
  assert.equal(added.splitScreen.clips.length, 3)
  assert.equal(added.splitScreen.clips[2].id, 'c3')
  assert.equal(added.splitTimeline[1].clipId, 'c3')
  assert.equal(added.splitTimeline[1].sourceStartSec, 0)
  assert.equal(added.selectedSegmentIndex, 1)

  // Adding into an empty SplitPart converts it to a broll part immediately
  const addedIntoEmpty = addEditorBrollClip({
    splitScreen,
    splitTimeline: undefined,
    splitParts: [
      { primaryCutIndices: [0], kind: 'empty' },
      { primaryCutIndices: [1], kind: 'broll', splitTimeline: [{ atStart: 0, atEnd: 5, clipId: 'c2', sourceStartSec: 1 }] },
    ],
    resolvedSecondary: [],
    newClip: { id: 'c4', kind: 'upload', mediaId: 'm4', label: 'Fill Empty' },
    activePartIndex: 0,
    activePartDurationSec: 4,
    activeSegmentIndex: -1,
    totalOutDurationSec: 9,
  })
  assert.equal(addedIntoEmpty.splitParts[0].kind, 'broll')
  assert.equal(addedIntoEmpty.splitParts[0].splitTimeline[0].clipId, 'c4')
  assert.equal(addedIntoEmpty.splitParts[0].splitTimeline[0].atEnd, 4)

  // Undo/redo tracks splitScreen + resolvedSplitTimeline changes cleanly
  const snapBefore = {
    start: 10,
    end: 20,
    primarySegments: undefined,
    splitTimeline: undefined,
    splitParts: undefined,
    splitScreen,
    resolvedSplitTimeline: resolved,
    captionCueEdits: undefined,
    motionSegments: undefined,
    selectedTrack: 'secondary',
    selectedSegmentIndex: 0,
    selectedCueId: null,
    selectedMotionId: null,
    cursor: 0,
  }
  const snapAfter = {
    ...snapBefore,
    splitScreen: replaced.splitScreen,
    splitTimeline: replaced.splitTimeline,
    resolvedSplitTimeline: null,
  }
  const h = pushHistorySnapshot(EMPTY_EDITOR_HISTORY, snapBefore, snapAfter)
  const undone = undoHistory(h, snapAfter)
  assert.ok(undone)
  assert.equal(undone.restored.splitScreen.clips[0].url, 'https://example.com/old.mp4')
  assert.deepEqual(undone.restored.resolvedSplitTimeline, resolved)
  const redone = redoHistory(undone.nextState, undone.restored)
  assert.ok(redone)
  assert.equal(redone.restored.splitScreen.clips[0].url, 'https://example.com/new.mp4')
})
