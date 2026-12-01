import assert from "node:assert/strict"
import test from "node:test"
import { clipsPageRange, parseClipsPageParam, resolvePageJump } from "./clips-pagination.ts"

test("parseClipsPageParam normalizes valid pages and omits page 1 / invalid values", () => {
  assert.equal(parseClipsPageParam(undefined), undefined)
  assert.equal(parseClipsPageParam(""), undefined)
  assert.equal(parseClipsPageParam("0"), undefined)
  assert.equal(parseClipsPageParam("1"), undefined)
  assert.equal(parseClipsPageParam("-3"), undefined)
  assert.equal(parseClipsPageParam("abc"), undefined)
  assert.equal(parseClipsPageParam("2"), 2)
  assert.equal(parseClipsPageParam(" 12 "), 12)
  assert.equal(parseClipsPageParam(5), 5)
})

test("resolvePageJump parses numeric input and clamps to 1..totalPages", () => {
  assert.equal(resolvePageJump("", 5), null)
  assert.equal(resolvePageJump("abc", 5), null)
  assert.equal(resolvePageJump("0", 5), 1)
  assert.equal(resolvePageJump("3", 5), 3)
  assert.equal(resolvePageJump("99", 5), 5)
  assert.equal(resolvePageJump(" 2 ", 1), 1)
})

test("clipsPageRange computes inclusive 1-based bounds", () => {
  assert.deepEqual(clipsPageRange(1, 24, 0), { from: 0, to: 0 })
  assert.deepEqual(clipsPageRange(1, 24, 10), { from: 1, to: 10 })
  assert.deepEqual(clipsPageRange(2, 24, 55), { from: 25, to: 48 })
  assert.deepEqual(clipsPageRange(3, 24, 55), { from: 49, to: 55 })
})
