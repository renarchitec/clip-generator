import assert from "node:assert/strict"
import test from "node:test"

/** Mirrors EditorCropPreview facecam draw sample for a 1920×1080 landscape source. */
function facecamSourceWindow(mediaW, mediaH, layout) {
  const key = "facecam"
  const h = 480 * layout.ratio
  const r = layout[key]
  const w = Math.max(1, r.w * mediaW)
  const sh = Math.max(1, r.h * mediaH)
  const scale = Math.max(270 / w, h / sh)
  const sx = r.x * mediaW + (w - 270 / scale) / 2
  const sy = r.y * mediaH + (sh - h / scale) / 2
  const sw = 270 / scale
  const shDraw = h / scale
  return { sx, sy, sw, shDraw, scale }
}

test("facecam crop on landscape source samples the normalized facecam rectangle", () => {
  const layout = {
    facecam: { x: 0.12, y: 0.08, w: 0.22, h: 0.35 },
    content: { x: 0, y: 0, w: 1, h: 1 },
    ratio: 0.35,
    swap: false,
  }
  const mediaW = 1920
  const mediaH = 1080
  const { sx, sy, sw, shDraw } = facecamSourceWindow(mediaW, mediaH, layout)
  const cx = (sx + sw / 2) / mediaW
  const cy = (sy + shDraw / 2) / mediaH
  const expectCx = layout.facecam.x + layout.facecam.w / 2
  const expectCy = layout.facecam.y + layout.facecam.h / 2
  assert.ok(Math.abs(cx - expectCx) < 0.03)
  assert.ok(Math.abs(cy - expectCy) < 0.03)
})

test("crop preview declares mediaSrc for async video mount", async () => {
  const { readFile } = await import("node:fs/promises")
  const { fileURLToPath } = await import("node:url")
  const { dirname, join } = await import("node:path")
  const here = dirname(fileURLToPath(import.meta.url))
  const source = await readFile(join(here, "editor-crop-preview.tsx"), "utf8")
  assert.match(source, /mediaSrc\?: string/)
  assert.match(source, /\[video, layout, mediaSrc\]/)
})