import assert from "node:assert/strict"
import { resolveHookMotion } from "./hook-motion.ts"

assert.equal(resolveHookMotion({ entrance: "none", exit: "none" }, 0), undefined)

const slide = { entrance: "slide", exit: "slide" } as const
assert.deepEqual(resolveHookMotion(slide, 0), { opacity: 1, scale: 1, offsetY: 0.06 })
// Ease-in-out: around 100ms the text is still clearly offset, at full opacity.
const mid = resolveHookMotion(slide, 100)!
assert.ok(mid.offsetY > 0.06 * 0.5 && mid.opacity === 1, JSON.stringify(mid))
// Settled hold: readable and in place.
assert.deepEqual(resolveHookMotion(slide, 450), { opacity: 1, scale: 1, offsetY: 0 })
// Exit stays opaque while it leaves.
assert.ok(Math.abs(resolveHookMotion(slide, 700)!.offsetY) < 0.06 * 0.2)
assert.deepEqual(resolveHookMotion(slide, 900), { opacity: 1, scale: 1, offsetY: -0.06 })

// Never overshoots past rest; slide and zoom never fade.
for (let ms = 0; ms <= 900; ms += 10) {
  const m = resolveHookMotion({ entrance: "slide", exit: "zoom" }, ms)!
  assert.ok(m.opacity === 1 && m.scale <= 1 && m.scale >= 0.88 && m.offsetY >= 0 && m.offsetY <= 0.06, `${ms}`)
}

assert.deepEqual(resolveHookMotion({ entrance: "zoom", exit: "fade" }, 0), { opacity: 1, scale: 0.88, offsetY: 0 })
assert.deepEqual(resolveHookMotion({ entrance: "zoom", exit: "fade" }, 900), { opacity: 0, scale: 1, offsetY: 0 })
assert.deepEqual(resolveHookMotion({ entrance: "fade", exit: "zoom" }, 0), { opacity: 0, scale: 1, offsetY: 0 })
assert.deepEqual(resolveHookMotion({ entrance: "fade", exit: "zoom" }, 900), { opacity: 1, scale: 0.88, offsetY: 0 })
console.log("hook-motion ok")
