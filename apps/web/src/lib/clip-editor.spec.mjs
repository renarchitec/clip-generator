import test from 'node:test'
import assert from 'node:assert/strict'
import { cropMax, validTrim, defaultLayout, renderPollInterval, renderStatusPath, RENDER_POLL_MS, conflictRenderId, activeRendersInterval, finishedRenderIds, ACTIVE_RENDERS_BUSY_MS, ACTIVE_RENDERS_IDLE_MS } from './clip-editor.ts'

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
