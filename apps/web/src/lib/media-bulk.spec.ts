import assert from "node:assert/strict"
import { planImageUpload, runPool } from "./media-bulk.ts"

const types = ["image/png", "image/jpeg", "image/webp"]
const file = (name: string, type = "image/png", size = 10) => ({ name, type, size });

{
  const plan = planImageUpload([file("a"), file("b.gif", "image/gif"), file("c", "image/png", 99), file("d"), file("e")], { types, maxBytes: 50, used: 48, limit: 50 })
  assert.deepEqual(plan.accepted.map((f) => f.name), ["a", "d"])
  assert.deepEqual(plan.rejected.map((f) => [f.name, f.kind]), [["b.gif", "type"], ["c", "size"]])
  assert.equal(plan.skipped, 1)
  assert.equal(plan.room, 2)
}

{
  const plan = planImageUpload([file("a")], { types, maxBytes: 50, used: 60, limit: 50 })
  assert.equal(plan.accepted.length, 0)
  assert.equal(plan.skipped, 1)
  assert.equal(plan.room, 0)
}

{
  let inFlight = 0
  let peak = 0
  const settled: number[] = []
  const results = await runPool([1, 2, 3, 4, 5, 6, 7], 3, async (n) => {
    inFlight++
    peak = Math.max(peak, inFlight)
    await new Promise((resolve) => setTimeout(resolve, 5))
    inFlight--
    if (n % 3 === 0) throw new Error(`bad ${n}`)
    return n * 2
  }, (done) => settled.push(done))
  assert.equal(peak, 3)
  assert.deepEqual(settled, [1, 2, 3, 4, 5, 6, 7])
  assert.deepEqual(results.map((r) => r.ok), [true, true, false, true, true, false, true])
  assert.deepEqual(results.map((r) => r.item), [1, 2, 3, 4, 5, 6, 7])
}

assert.deepEqual(await runPool([], 3, async () => 1), [])
console.log("media-bulk.spec ok")
