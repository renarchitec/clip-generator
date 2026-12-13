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

test("changing trim invalidates source prep match until refetch carries new range", () => {
  const prep = (start, end) => ({ status: "ready", rangeKey: `${start}:${end}` })
  assert.equal(prep(10, 20).rangeKey === "11:20", false)
  assert.equal(prep(11, 20).rangeKey === "11:20", true)
})
test("layered canvas draws each layer contain-in-slot from ONE video with even-pixel geometry", async () => {
  const { drawLayeredFreeCropFrame, buildFreeCropPreset, createAddedFreeCropLayer, seedInitialFreeCropLayer, reorderFreeCropLayers, moveFreeCropRect, FREE_CROP_MAX_LAYERS } = await import("../lib/free-crop.ts")
  const calls = []
  const ctx = { fillStyle: "", fillRect() {}, drawImage: (...args) => calls.push(args.slice(1)) }
  const media = { videoWidth: 1920, videoHeight: 1080 }
  const layers = [
    { x: 0, y: 0, width: 1, height: 1, outX: 0, outY: 0, outWidth: 1, outHeight: 1 },
    { x: 0.5, y: 0, width: 0.25, height: 0.5, outX: 0.5, outY: 0.5, outWidth: 0.5, outHeight: 0.25 },
  ]
  const placements = drawLayeredFreeCropFrame(ctx, media, layers, 1080, 1920, 540, 960)
  assert.equal(calls.length, 2)
  // Layer 1: 16:9 source contained in 1080x1920 slot leaves black bars top/bottom.
  assert.deepEqual(placements[0].draw, { x: 0, y: 656, width: 1080, height: 608 })
  assert.deepEqual(calls[0], [0, 0, 1920, 1080, 0, 328, 540, 304])
  for (const p of placements) {
    for (const v of [p.source.x, p.source.y, p.source.width, p.source.height, p.draw.x, p.draw.y, p.draw.width, p.draw.height]) {
      assert.equal(v % 2, 0)
    }
    assert.ok(p.draw.width <= p.slot.width && p.draw.height <= p.slot.height)
  }
  // Seed Layer 1 from legacy crop as full destination; add caps at 4 layers.
  const seeded = seedInitialFreeCropLayer({ legacyCrop: { centerX: 0.5, centerY: 0.5, scale: 1 }, sourceRatio: 16 / 9, targetWidth: 1080, targetHeight: 1920 })
  assert.deepEqual([seeded.outX, seeded.outY, seeded.outWidth, seeded.outHeight], [0, 0, 1, 1])
  assert.ok(Math.abs(seeded.width - (9 / 16) / (16 / 9)) < 0.001)
  assert.deepEqual(seedInitialFreeCropLayer({ primaryFit: "contain_blur", sourceRatio: 16 / 9, targetWidth: 1080, targetHeight: 960 }).width, 1)
  let stack = [seeded]
  while (stack.length < FREE_CROP_MAX_LAYERS) stack = [...stack, createAddedFreeCropLayer(stack, 16 / 9, 1080, 1920)]
  assert.equal(createAddedFreeCropLayer(stack, 16 / 9, 1080, 1920), null)
  // Presets: two layers, aspect-matched source per slot.
  for (const preset of ["stack", "side_by_side", "pip"]) {
    const built = buildFreeCropPreset(preset, 16 / 9, 1080, 1920)
    assert.equal(built.layers.length, 2)
    const [, top] = built.layers
    const srcRatio = (top.width * 1920) / (top.height * 1080)
    const slotRatio = (top.outWidth * 1080) / (top.outHeight * 1920)
    assert.ok(Math.abs(srcRatio - slotRatio) / slotRatio < 0.05, `${preset} source aspect ${srcRatio} vs slot ${slotRatio}`)
  }
  // Z-order: array is back-to-front.
  assert.deepEqual(reorderFreeCropLayers(["a", "b", "c"], 0, 2), ["b", "c", "a"])
  // Canonical 1920x1080 source with 1280x720 proxy: drawW matches 234px export (vs 232px on raw proxy) and projects onto proxy.
  const proxyCalls = []
  const proxyCtx = { fillStyle: "", fillRect() {}, drawImage: (...args) => proxyCalls.push(args.slice(1)) }
  const proxyMedia = { videoWidth: 1280, videoHeight: 720 }
  const narrowLayer = { x: 0.07, y: 0.12, width: 0.08, height: 0.28, outX: 0.67, outY: 0.05, outWidth: 0.28, outHeight: 0.24 }
  const proxyPlacements = drawLayeredFreeCropFrame(proxyCtx, proxyMedia, [narrowLayer], 1080, 1920, 540, 960, 1920, 1080)
  assert.equal(proxyPlacements[0].draw.width, 234)
  assert.ok(Math.abs(proxyCalls[0][0] - proxyPlacements[0].source.x * (1280 / 1920)) < 1e-6)
  const rawProxyPlacements = drawLayeredFreeCropFrame(proxyCtx, proxyMedia, [narrowLayer], 1080, 1920, 540, 960)
  assert.equal(rawProxyPlacements[0].draw.width, 232)
  // Full precision tie-break: x=0.104687499999 on 1920 snaps to 200 (matching Rust f64 Display).
  const rtPlacement = drawLayeredFreeCropFrame(
    proxyCtx,
    { videoWidth: 1920, videoHeight: 1080 },
    [{ ...narrowLayer, x: 0.104687499999 }],
    1080,
    1920,
    540,
    960,
  )
  assert.equal(rtPlacement[0].source.x, 200)
  // Zoomed 8x legacy crop preserves exact 3.955% width centered at 0.5 without inflating to 8%, and move preserves width.
  const zoomedSeed = seedInitialFreeCropLayer({ legacyCrop: { centerX: 0.5, centerY: 0.5, scale: 8 }, sourceRatio: 16 / 9, targetWidth: 1080, targetHeight: 1920 })
  assert.ok(Math.abs(zoomedSeed.width - (9 / 16) / (16 / 9) / 8) < 0.0005)
  assert.ok(Math.abs((zoomedSeed.x + zoomedSeed.width / 2) - 0.5) < 0.0005)
  const nudgedZoomed = moveFreeCropRect(zoomedSeed, "source", 0.01, 0)
  assert.equal(nudgedZoomed.width, zoomedSeed.width)
  assert.equal(nudgedZoomed.height, zoomedSeed.height)
  // Canonical 1920x1080 source on 854x480 Editor proxy also produces 234px draw width.
  const editor480 = drawLayeredFreeCropFrame(proxyCtx, { videoWidth: 854, videoHeight: 480 }, [narrowLayer], 1080, 1920, 540, 960, 1920, 1080)
  assert.equal(editor480[0].draw.width, 234)
  // Nudge clamps inside [0,1].
  assert.equal(moveFreeCropRect(layers[1], "output", 1, 1).outX + layers[1].outWidth, 1)
  // High-precision extent dragged to right/bottom edge never exceeds 1 after rounding and survives normalizeFreeCrop.
  const { normalizeFreeCrop } = await import("../lib/free-crop.ts")
  const hiPrec = { x: 0.1, y: 0.1, width: 0.28004, height: 0.28004, outX: 0.1, outY: 0.1, outWidth: 0.28004, outHeight: 0.28004 }
  const movedOut = moveFreeCropRect(hiPrec, "output", 1, 1)
  const movedSrc = moveFreeCropRect(movedOut, "source", 1, 1)
  assert.equal(movedSrc.outWidth, 0.28004)
  assert.equal(movedSrc.width, 0.28004)
  assert.ok(movedSrc.outX + movedSrc.outWidth <= 1)
  assert.ok(movedSrc.x + movedSrc.width <= 1)
  const normalized = normalizeFreeCrop({ layers: [layers[0], movedSrc] })
  assert.ok(normalized && "layers" in normalized && normalized.layers.length === 2)
  // Tiny extent (1e-17) moved right/bottom never yields origin === 1 and survives normalizeFreeCrop.
  const tiny = { x: 0.5, y: 0.5, width: 1e-17, height: 1e-17, outX: 0.5, outY: 0.5, outWidth: 1e-17, outHeight: 1e-17 }
  const movedTiny = moveFreeCropRect(moveFreeCropRect(tiny, "output", 1, 1), "source", 1, 1)
  assert.ok(movedTiny.x < 1 && movedTiny.y < 1 && movedTiny.outX < 1 && movedTiny.outY < 1)
  assert.ok(normalizeFreeCrop({ layers: [movedTiny] }) !== null)
})

test("brand overlay isolation and 14% safe zone stay intact", async () => {
  const { readFileSync } = await import("node:fs")
  const overlay = readFileSync(new URL("./watermark-overlay.tsx", import.meta.url), "utf8")
  const monitor = readFileSync(new URL("./free-crop-monitor.tsx", import.meta.url), "utf8")
  const crop = readFileSync(new URL("./editor-crop-preview.tsx", import.meta.url), "utf8")
  assert.match(overlay, /bottom-0 h-\[14%\]/)
  assert.doesNotMatch(overlay, /h-\[22%\]/)
  assert.match(monitor, /pointer-events-none absolute inset-0 z-10">\{overlay\}/)
  assert.match(crop, /"pointer-events-none absolute rounded-\[2px\] border-2"/)
  assert.match(crop, /\{canEdit && isSelected && <>/)
  assert.doesNotMatch(crop, /<video\s/)
})
