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

// Live overlay animated hook lands at 500ms (450ms entrance + 50ms settle buffer).
const liveAnimated = {
  hookText: "Wait for the clutch",
  hookBanner: true,
  hookMotion: { entrance: "slide", exit: "none" },
  hookDisplayMode: "live_overlay",
  hookOverlayDuration: 3.2,
  startSec: 10,
  endSec: 40,
} as const
assert.equal(hookCoverDefaultMs(liveAnimated), 500)
assert.equal(hookCoverDefaultMs({ ...liveAnimated, hookOverlayDuration: "full_clip" }), 500)

// Intro card animated hook also lands at 500ms.
assert.equal(hookCoverDefaultMs({ ...liveAnimated, hookDisplayMode: "intro_card" }), 500)

// Static entrance lands immediately at 0ms.
assert.equal(hookCoverDefaultMs({ ...liveAnimated, hookMotion: { entrance: "none", exit: "fade" } }), 0)
assert.equal(hookCoverDefaultMs({ hookText: "Hi", hookBanner: true, startSec: 0, endSec: 15 }), 0)

// Short overlay duration and short clip duration clamp before exit / end buffer.
assert.equal(hookCoverDefaultMs({ ...liveAnimated, hookOverlayDuration: 0.5 }), 250)
assert.equal(hookCoverDefaultMs({ ...liveAnimated, startSec: 10, endSec: 10.5 }), 400)
assert.equal(hookCoverDefaultMs({ ...liveAnimated, startSec: 10, endSec: 10.08 }), 0)

// Disabled or blank hook returns null.
assert.equal(hookCoverDefaultMs({ ...liveAnimated, hookBanner: false }), null)
assert.equal(hookCoverDefaultMs({ ...liveAnimated, hookText: "   " }), null)
assert.equal(hookCoverDefaultMs({ ...liveAnimated, hookText: null }), null)

// The landed frame is inside the held phase: entrance done, exit not started.
const landed = resolveHookMotion({ entrance: "slide", exit: "slide" }, ENTRANCE_MS)!
assert.deepEqual(landed, { opacity: 1, scale: 1, offsetX: 0 })
console.log("hook-motion ok")
