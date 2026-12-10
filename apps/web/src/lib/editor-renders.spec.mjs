import test from 'node:test'
import assert from 'node:assert/strict'
import { QueryClient, QueryObserver } from '@tanstack/react-query'
import { FormApi } from '@tanstack/react-form'
import {
  ACTIVE_RENDERS_IDLE_MS,
  activeRendersInterval,
  editorRendersQueryKey,
  finishedRenderIds,
  invalidateEditorRenderResults,
  resolveFailedEditorRender,
  resolveHydratedEditorSettings,
  settleEditorRenderCache,
  shouldAutoNavigateFinishedRender,
} from './clip-editor.ts'

const queryKey = editorRendersQueryKey('user-1')
const recentClipsKey = ['clips', 'recent']
const busy = { clipIds: ['clip-1'], active: [{ clipId: 'clip-1' }], finished: [] }
const idle = { clipIds: [], active: [], finished: [] }

test('a completed render clears the busy cache and invalidates clip lists in one fetch', async (t) => {
  const client = new QueryClient()
  client.setQueryData(queryKey, busy)
  client.setQueryData(recentClipsKey, [])
  let fetchCount = 0
  const poller = new QueryObserver(client, {
    queryKey,
    staleTime: 2000,
    retry: false,
    queryFn: async () => {
      assert.equal(++fetchCount, 1)
      const previous = client.getQueryData(queryKey)
      const next = await Promise.resolve(idle)
      const finished = finishedRenderIds(previous, next)
      if (finished.length) invalidateEditorRenderResults(client, finished)
      return next
    },
  })
  t.after(poller.subscribe(() => {}))
  t.after(() => client.clear())

  await poller.refetch()

  assert.equal(fetchCount, 1)
  assert.deepEqual(client.getQueryData(queryKey), idle)
  assert.equal(activeRendersInterval(poller.getCurrentResult().data), ACTIVE_RENDERS_IDLE_MS)
  assert.equal(poller.getCurrentResult().fetchStatus, 'idle')
  assert.equal(client.getQueryState(recentClipsKey).isInvalidated, true)
})

test('invalidating clips leaves an in-flight editor render poll alone', async (t) => {
  const client = new QueryClient()
  client.setQueryData(queryKey, busy)
  const response = Promise.withResolvers()
  const signals = []
  const poller = new QueryObserver(client, {
    queryKey,
    staleTime: 2000,
    retry: false,
    queryFn: ({ signal }) => {
      signals.push(signal)
      return response.promise
    },
  })
  t.after(poller.subscribe(() => {}))
  t.after(() => client.clear())

  const inFlight = poller.refetch()
  const invalidation = client.invalidateQueries({ queryKey: ['clips'] })
  response.resolve(busy)
  await Promise.all([inFlight, invalidation])

  assert.equal(signals.length, 1)
  assert.equal(signals[0].aborted, false)
  assert.deepEqual(client.getQueryData(queryKey), busy)
})

const makeSettings = (bClipId, hookText) => ({
  start: 10,
  end: 20,
  hookText,
  hookBanner: true,
  captions: true,
  facecam: false,
  facecamLayout: null,
  outro: null,
  splitScreen: {
    enabled: true,
    ratio: '50:50',
    swap: false,
    primaryFit: 'cover',
    secondaryFit: 'cover',
    secondaryVolume: 0,
    matchMode: 'sequential',
    clips: [{ id: bClipId, kind: 'upload', mediaId: `media-${bClipId}`, label: bClipId }],
  },
  splitTimeline: [{ atStart: 0, atEnd: 10, clipId: bClipId, sourceStartSec: 0, sourceEndSec: 10 }],
})

test('Save as new never leaks B-clip pendingSettings into source Clip A hydration (active or failed)', () => {
  const clipASettings = makeSettings('b-clip-a', 'Original Clip A')
  const clipBSettings = makeSettings('b-clip-b', 'New Copy Clip B')
  const overwriteDraft = makeSettings('b-clip-overwrite', 'Overwrite Clip A')

  // Active mode="new" render keeps Clip A hydrated from persisted Clip A settings
  const activeNewHydrated = resolveHydratedEditorSettings({
    settings: clipASettings,
    activeRender: {
      renderId: 'r-new-active',
      mode: 'new',
      status: 'rendering',
      pendingSettings: clipBSettings,
    },
    lastRender: null,
  })
  assert.deepEqual(activeNewHydrated.settings, clipASettings)
  assert.equal(activeNewHydrated.hydratedRenderId, null)

  // Failed mode="new" render keeps Clip A hydrated from persisted Clip A settings
  const failedNewHydrated = resolveHydratedEditorSettings({
    settings: clipASettings,
    activeRender: null,
    lastRender: {
      renderId: 'r-new-failed',
      mode: 'new',
      status: 'failed',
      error: 'Worker error',
      pendingSettings: clipBSettings,
    },
  })
  assert.deepEqual(failedNewHydrated.settings, clipASettings)
  assert.equal(failedNewHydrated.hydratedRenderId, null)

  // Active and failed mode="overwrite" renders still restore Clip A's overwrite draft
  const activeOverwriteHydrated = resolveHydratedEditorSettings({
    settings: clipASettings,
    activeRender: {
      renderId: 'r-ow-active',
      mode: 'overwrite',
      status: 'rendering',
      pendingSettings: overwriteDraft,
    },
    lastRender: null,
  })
  assert.deepEqual(activeOverwriteHydrated.settings, overwriteDraft)
  assert.equal(activeOverwriteHydrated.hydratedRenderId, 'r-ow-active')

  const failedOverwriteHydrated = resolveHydratedEditorSettings({
    settings: clipASettings,
    activeRender: null,
    lastRender: {
      renderId: 'r-ow-failed',
      mode: 'overwrite',
      status: 'failed',
      error: 'Worker error',
      pendingSettings: overwriteDraft,
    },
  })
  assert.deepEqual(failedOverwriteHydrated.settings, overwriteDraft)
  assert.equal(failedOverwriteHydrated.hydratedRenderId, 'r-ow-failed')
})

test('failed Save as new keeps retry payload tied to copy render without overwriting Clip A draft', () => {
  const clipBSettings = makeSettings('b-clip-b', 'Copy B Retry')

  const reopenedFailure = resolveFailedEditorRender({
    activeRenderId: null,
    statusData: null,
    lastRender: {
      renderId: 'r-copy-fail',
      mode: 'new',
      status: 'failed',
      error: 'Network timeout',
      pendingSettings: clipBSettings,
    },
    lastAttemptMode: 'overwrite',
    lastSubmittedCopySettings: null,
  })
  assert.equal(reopenedFailure?.mode, 'new')
  assert.equal(reopenedFailure?.fromLastRender, true)
  assert.deepEqual(reopenedFailure?.copySettings, clipBSettings)

  const inVisitFailure = resolveFailedEditorRender({
    activeRenderId: 'r-copy-live',
    statusData: {
      status: 'failed',
      mode: 'new',
      error: 'FFmpeg failed',
    },
    lastRender: null,
    lastAttemptMode: 'new',
    lastSubmittedCopySettings: clipBSettings,
  })
  assert.equal(inVisitFailure?.mode, 'new')
  assert.equal(inVisitFailure?.fromLastRender, false)
  assert.deepEqual(inVisitFailure?.copySettings, clipBSettings)
})

test('Save as new completion auto-navigates to Clip B only during initiating visit, never on fresh reopen of Clip A', () => {
  // Fresh reopen of Clip A (`initiatedRenderId === null`) with stale terminal render pointing to Clip B: no redirect
  assert.equal(
    shouldAutoNavigateFinishedRender({
      renderId: 'r-new-done',
      initiatedRenderId: null,
      outputClipId: 'clip-b',
      sourceClipId: 'clip-a',
    }),
    null,
  )

  // Different render ID than current visit's initiated render: no redirect
  assert.equal(
    shouldAutoNavigateFinishedRender({
      renderId: 'r-stale',
      initiatedRenderId: 'r-current',
      outputClipId: 'clip-b',
      sourceClipId: 'clip-a',
    }),
    null,
  )

  // Current visit Save as new: navigates to Clip B editor
  assert.deepEqual(
    shouldAutoNavigateFinishedRender({
      renderId: 'r-current',
      initiatedRenderId: 'r-current',
      outputClipId: 'clip-b',
      sourceClipId: 'clip-a',
    }),
    { kind: 'edit-copy', clipId: 'clip-b' },
  )

  // Current visit Overwrite: navigates back to clips list
  assert.deepEqual(
    shouldAutoNavigateFinishedRender({
      renderId: 'r-ow',
      initiatedRenderId: 'r-ow',
      outputClipId: 'clip-a',
      sourceClipId: 'clip-a',
    }),
    { kind: 'clips-list' },
  )
})

test('settleEditorRenderCache scrubs stale Clip A active/last render cache even before background refetch finishes', (t) => {
  const client = new QueryClient()
  t.after(() => client.clear())
  const clipASettings = makeSettings('b-clip-a', 'Clip A')
  const clipBSettings = makeSettings('b-clip-b', 'Clip B')

  client.setQueryData(['clip-editor', 'clip-a'], {
    clip: { id: 'clip-a', title: 'Clip A', startSec: 10, endSec: 20, editorRevision: 0 },
    settings: clipASettings,
    activeRender: {
      renderId: 'r-new-1',
      mode: 'new',
      status: 'rendering',
      pendingSettings: clipBSettings,
    },
    lastRender: null,
  })
  client.setQueryData(['clip-editor', 'clip-a', 'render', 'r-new-1'], {
    status: 'done',
    mode: 'new',
    clipId: 'clip-b',
    pendingSettings: clipBSettings,
  })
  client.setQueryData(queryKey, {
    clipIds: ['clip-a'],
    active: [{ renderId: 'r-new-1', clipId: 'clip-a', jobId: 'j1', title: 'Clip A', mode: 'new', status: 'rendering' }],
    finished: [],
  })

  settleEditorRenderCache(client, {
    clipId: 'clip-a',
    renderId: 'r-new-1',
    outcome: 'done',
    mode: 'new',
    userId: 'user-1',
    removeStatusQuery: true,
  })

  const cachedA = client.getQueryData(['clip-editor', 'clip-a'])
  assert.equal(cachedA.activeRender, null)
  assert.equal(cachedA.lastRender, null)
  assert.deepEqual(cachedA.settings, clipASettings)
  assert.equal(client.getQueryData(['clip-editor', 'clip-a', 'render', 'r-new-1']), undefined)
  assert.deepEqual(client.getQueryData(queryKey).clipIds, [])
  assert.deepEqual(client.getQueryData(queryKey).active, [])
})

test('programmatic rehydration via FormApi.reset keeps form untouched so fresh Clip A defaults apply cleanly', (t) => {
  const staleOverwrite = makeSettings('b-clip-ow', 'Stale Overwrite')
  const freshClipA = makeSettings('b-clip-a', 'Fresh Clip A')
  const form = new FormApi({ defaultValues: { settings: staleOverwrite } })
  const unmount = form.mount()
  t.after(unmount)
  assert.equal(form.state.isTouched, false)

  // Rehydrating/reverting via reset preserves isTouched === false
  form.reset({ settings: freshClipA })
  assert.equal(form.state.isTouched, false)
  assert.deepEqual(form.state.values.settings, freshClipA)

  // User edit marks form touched, and reset clears touched state again
  form.setFieldValue('settings', (prev) => ({ ...prev, hookText: 'User Draft' }))
  assert.equal(form.state.isTouched, true)
  form.reset({ settings: freshClipA })
  assert.equal(form.state.isTouched, false)
  assert.deepEqual(form.state.values.settings, freshClipA)
})
