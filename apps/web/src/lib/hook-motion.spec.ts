import assert from "node:assert/strict"
import { ENTRANCE_MS, hookCoverDefaultMs, resolveHookMotion } from "./hook-motion.ts"

assert.equal(resolveHookMotion({ entrance: "none", exit: "none" }, 0), undefined)

const slide = { entrance: "slide", exit: "slide" } as const
// Enters from the left, transparent, then fades and lands softly.
assert.deepEqual(resolveHookMotion(slide, 0), { opacity: 0, scale: 1, offsetX: -0.25 })
// Quintic ease-out: most of the travel is covered early.
const early = resolveHookMotion(slide, 90)!
assert.ok(Math.abs(early.offsetX) < 0.25 * 0.4, JSON.stringify(early))
assert.deepEqual(resolveHookMotion(slide, 450), { opacity: 1, scale: 1, offsetX: 0 })
// Exit leaves to the right.
assert.deepEqual(resolveHookMotion(slide, 900), { opacity: 0, scale: 1, offsetX: 0.25 })

// Never overshoots: entrance offset stays on the left, exit on the right.
for (let ms = 0; ms <= 900; ms += 10) {
  const m = resolveHookMotion(slide, ms)!
  assert.ok(ms <= 450 ? m.offsetX <= 0 && m.offsetX >= -0.25 : m.offsetX >= 0 && m.offsetX <= 0.25, `${ms}`)
}

assert.deepEqual(resolveHookMotion({ entrance: "zoom", exit: "fade" }, 0), { opacity: 1, scale: 0.88, offsetX: 0 })
assert.deepEqual(resolveHookMotion({ entrance: "zoom", exit: "fade" }, 900), { opacity: 0, scale: 1, offsetX: 0 })
assert.deepEqual(resolveHookMotion({ entrance: "fade", exit: "zoom" }, 0), { opacity: 0, scale: 1, offsetX: 0 })
assert.deepEqual(resolveHookMotion({ entrance: "fade", exit: "zoom" }, 900), { opacity: 1, scale: 0.88, offsetX: 0 })
// Publish cover defaults to the landed headline only when hook + entrance animation are on.
const on = { hookText: "Hi", hookBanner: true, hookMotion: { entrance: "slide", exit: "none" } } as const
assert.equal(hookCoverDefaultMs(on), ENTRANCE_MS)
assert.equal(hookCoverDefaultMs({ ...on, hookMotion: { entrance: "none", exit: "fade" } }), null)
assert.equal(hookCoverDefaultMs({ ...on, hookBanner: false }), null)
assert.equal(hookCoverDefaultMs({ ...on, hookText: "  " }), null)
assert.equal(hookCoverDefaultMs({ hookText: "Hi", hookBanner: true }), null)
// The default frame is inside the held phase: entrance done, exit not started.
const landed = resolveHookMotion({ entrance: "slide", exit: "slide" }, ENTRANCE_MS)!
assert.deepEqual(landed, { opacity: 1, scale: 1, offsetX: 0 })
console.log("hook-motion ok")
