import assert from 'node:assert/strict'
import { test } from 'node:test'
import { posterPath, loadPoster } from './clip-poster.ts'

test('only signed-in non-demo clips request their thumbnail and append revision cache-buster when positive', () => {
  assert.equal(posterPath('a/b', 'owner', false), '/api/clips/a%2Fb/thumbnail')
  assert.equal(posterPath('a/b', 'owner', false, 0), '/api/clips/a%2Fb/thumbnail')
  assert.equal(posterPath('a/b', 'owner', false, 3), '/api/clips/a%2Fb/thumbnail?v=3')
  assert.equal(posterPath('a', 'demo', true), null)
  assert.equal(posterPath('a', undefined, false), null)
  assert.equal(posterPath(undefined, 'owner', false), null)
})

test('use a decodable poster; missing, corrupt and unavailable posters fall back', async t => {
  const signal = new AbortController().signal
  const path = '/api/clips/123/thumbnail'
  let status = 200
  let corrupt = false
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    assert.equal(url, path)
    assert.equal(options.credentials, 'same-origin')
    if (!status) throw new Error('offline')
    return new Response('image', { status })
  })
  Object.defineProperty(globalThis, 'Image', { configurable: true, value: class { async decode() { if (corrupt) throw new Error('invalid image') } } })
  t.after(() => Reflect.deleteProperty(globalThis, 'Image'))
  assert.ok(await loadPoster(path, signal) instanceof Blob)
  corrupt = true
  assert.equal(await loadPoster(path, signal), null)
  for (status of [404, 403, 0]) assert.equal(await loadPoster(path, signal), null)
})
