import assert from "node:assert/strict"
import {
  extractClipboardImagesFromDataTransfer,
  isEditableTextTarget,
  MEDIA_IMAGE_MAX_BYTES,
} from "./clipboard-image.ts"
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

{
  assert.equal(MEDIA_IMAGE_MAX_BYTES, 15 * 1024 * 1024)

  const pngFile = new File([new Uint8Array([137, 80, 78, 71])], "cell.png", {
    type: "image/png",
  })
  const makeClipboard = (plainText: string): DataTransfer =>
    ({
      items: [
        {
          kind: "file",
          type: "image/png",
          getAsFile: () => pngFile,
        },
      ],
      files: [pngFile],
      types: plainText ? ["text/plain", "text/html", "Files"] : ["text/html", "Files"],
      getData: (type: string) => (type === "text/plain" ? plainText : ""),
    }) as unknown as DataTransfer

  const urlInput = { tagName: "INPUT", type: "url" } as unknown as EventTarget
  const defaultInput = { tagName: "INPUT", type: "" } as unknown as EventTarget
  const fileInput = { tagName: "INPUT", type: "file" } as unknown as EventTarget
  const textarea = { tagName: "TEXTAREA" } as unknown as EventTarget
  const editableDiv = { tagName: "DIV", isContentEditable: true } as unknown as EventTarget
  const textNodeInEditable = {
    parentElement: { tagName: "DIV", isContentEditable: true },
  } as unknown as EventTarget
  const plainDiv = { tagName: "DIV", isContentEditable: false } as unknown as EventTarget
  const button = { tagName: "BUTTON" } as unknown as EventTarget

  assert.equal(isEditableTextTarget(urlInput), true)
  assert.equal(isEditableTextTarget(defaultInput), true)
  assert.equal(isEditableTextTarget(textarea), true)
  assert.equal(isEditableTextTarget(editableDiv), true)
  assert.equal(isEditableTextTarget(textNodeInEditable), true)
  assert.equal(isEditableTextTarget(fileInput), false)
  assert.equal(isEditableTextTarget(plainDiv), false)
  assert.equal(isEditableTextTarget(button), false)
  assert.equal(isEditableTextTarget(null), false)

  const mixedSpreadsheet = makeClipboard("https://youtu.be/dQw4w9WgXcQ")
  assert.equal(
    extractClipboardImagesFromDataTransfer(mixedSpreadsheet, { target: urlInput }).length,
    0,
  )
  assert.equal(
    extractClipboardImagesFromDataTransfer(mixedSpreadsheet, { target: textarea }).length,
    0,
  )
  assert.equal(
    extractClipboardImagesFromDataTransfer(mixedSpreadsheet, { target: textNodeInEditable }).length,
    0,
  )
  assert.equal(
    extractClipboardImagesFromDataTransfer(mixedSpreadsheet, { target: plainDiv }).length,
    1,
  )
  assert.equal(
    extractClipboardImagesFromDataTransfer(mixedSpreadsheet, { target: fileInput }).length,
    1,
  )

  const pureCopiedImage = makeClipboard("")
  assert.equal(
    extractClipboardImagesFromDataTransfer(pureCopiedImage, { target: urlInput }).length,
    1,
  )
  assert.equal(
    extractClipboardImagesFromDataTransfer(pureCopiedImage, { target: textarea }).length,
    1,
  )
}

console.log("media-bulk.spec ok")
