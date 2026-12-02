import assert from "node:assert/strict"
import { resolveHookMotion } from "./hook-motion.ts"

assert.equal(resolveHookMotion({ entrance: "none", exit: "none" }, 0), undefined)

const slide = { entrance: "slide", exit: "slide" } as const
const start = resolveHookMotion(slide, 0)!
assert.deepEqual(start, { opacity: 0, scale: 1, offsetY: 0.06 })
// Ease-out: most of the travel is done by half the entrance window.
assert.ok(resolveHookMotion(slide, 130)!.offsetY < 0.06 * 0.2)
// Settled hold: readable and in place.
assert.deepEqual(resolveHookMotion(slide, 450), { opacity: 1, scale: 1, offsetY: 0 })
// Ease-in exit: still near rest just after the exit starts, gone at the end.
assert.ok(Math.abs(resolveHookMotion(slide, 700)!.offsetY) < 0.06 * 0.1)
assert.deepEqual(resolveHookMotion(slide, 900), { opacity: 0, scale: 1, offsetY: -0.06 })
// Never overshoots past rest.
for (let ms = 0; ms <= 900; ms += 10) {
  const m = resolveHookMotion({ entrance: "slide", exit: "zoom" }, ms)!
  assert.ok(m.opacity >= 0 && m.opacity <= 1 && m.scale <= 1 && m.offsetY >= 0, `${ms}`)
}

assert.deepEqual(resolveHookMotion({ entrance: "zoom", exit: "fade" }, 0), { opacity: 0, scale: 0.88, offsetY: 0 })
assert.deepEqual(resolveHookMotion({ entrance: "zoom", exit: "fade" }, 900), { opacity: 0, scale: 1, offsetY: 0 })
console.log("hook-motion ok")
