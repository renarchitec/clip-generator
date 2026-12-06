import test from 'node:test'
import assert from 'node:assert/strict'
import { QueryClient, QueryObserver } from '@tanstack/react-query'
import {
  ACTIVE_RENDERS_IDLE_MS,
  activeRendersInterval,
  editorRendersQueryKey,
  finishedRenderIds,
  invalidateEditorRenderResults,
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
