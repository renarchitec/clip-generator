import test from 'node:test'
import assert from 'node:assert/strict'
import { cropMax, validTrim, defaultLayout } from './clip-editor.ts'

test('trim accepts absolute source seconds and rejects empty, reversed and unbounded ranges', () => {
  assert.equal(validTrim(102.2, 140), true)
  for (const [start, end] of [[-1, 10], [2, 2], [6, 5], [NaN, 4], [1, Infinity]]) assert.equal(validTrim(start, end), false)
})
test('crop sliders keep both panels within the source frame', () => {
  const rect = {x:0.25,y:0.5,w:0.25,h:0.25}
  assert.deepEqual(['x','y','w','h'].map(k=>cropMax(rect,k)),[0.75,0.75,0.75,0.5])
  assert.equal(cropMax(defaultLayout.content, 'x'), 0)
})
