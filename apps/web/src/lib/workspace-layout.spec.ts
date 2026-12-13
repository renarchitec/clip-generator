import assert from "node:assert/strict"
import {
  applyThreePanelFrame,
  applyThreePanelPcts,
  applyTwoPanelTopPct,
  bannerImageRect,
  defaultSplit,
  resolveThreePanelFrames,
  threePanelBannerSize,
} from "./split-screen.ts"
import { FACECAM_TOP_FRACTION, resolveWorkspaceLayout } from "./workspace-layout.ts"

const base = {
  aspectRatio: "9:16" as const,
  reframe: "center_crop" as const,
  twoSpeakers: false,
  facecam: false,
  splitScreen: defaultSplit,
}

// 9:16 standard reframes
assert.deepEqual(resolveWorkspaceLayout(base), { kind: "center_crop", aspectRatio: "9:16" })
assert.deepEqual(resolveWorkspaceLayout({ ...base, reframe: "face_tracking" }), { kind: "face_tracking", aspectRatio: "9:16" })

const blurred916 = resolveWorkspaceLayout({ ...base, reframe: "blurred_fill" })
assert.equal(blurred916.kind, "blurred_fill")
assert.equal(Math.round((blurred916.videoBandHeightPct ?? 0) * 100) / 100, 31.64)

const bars916 = resolveWorkspaceLayout({ ...base, reframe: "black_bars" })
assert.equal(bars916.kind, "black_bars")
assert.equal(Math.round((bars916.videoBandHeightPct ?? 0) * 100) / 100, 31.64)

// 9:16 two speakers and facecam
assert.deepEqual(resolveWorkspaceLayout({ ...base, twoSpeakers: true }), {
  kind: "two_speakers",
  aspectRatio: "9:16",
  topFraction: 0.5,
})
assert.deepEqual(resolveWorkspaceLayout({ ...base, facecam: true }), {
  kind: "facecam",
  aspectRatio: "9:16",
  topFraction: FACECAM_TOP_FRACTION,
})

// 9:16 split screen two panels and three panels
const twoPanel = resolveWorkspaceLayout({
  ...base,
  splitScreen: { ...defaultSplit, enabled: true, ratio: "40:60", swap: true, primaryFit: "contain_blur", secondaryFit: "cover" },
})
assert.deepEqual(twoPanel, {
  kind: "two_panel",
  aspectRatio: "9:16",
  topFraction: 0.4,
  topPct: 40,
  bottomPct: 60,
  proportionLabel: "40:60",
  swap: true,
  ratio: "40:60",
  primaryFit: "contain_blur",
  secondaryFit: "cover",
  clipCount: 0,
})

const twoPanelCustom = resolveWorkspaceLayout({
  ...base,
  splitScreen: { ...defaultSplit, enabled: true, ratio: "50:50", topPct: 35 },
})
assert.equal(twoPanelCustom.topFraction, 0.35)
assert.equal(twoPanelCustom.topPct, 35)
assert.equal(twoPanelCustom.bottomPct, 65)
assert.equal(twoPanelCustom.proportionLabel, "35:65")

const threePanel = resolveWorkspaceLayout({
  ...base,
  splitScreen: { ...defaultSplit, enabled: true, layout: "three_panel" },
})
assert.deepEqual(threePanel, {
  kind: "three_panel",
  aspectRatio: "9:16",
  topFraction: 0.25,
  topPct: 25,
  middlePct: 50,
  bottomPct: 25,
  proportionLabel: "25/50/25",
  primaryFit: "cover",
  topFit: "cover",
  bottomFit: "cover",
  clipCount: 0,
})

const threePanelCustom = resolveWorkspaceLayout({
  ...base,
  splitScreen: {
    ...defaultSplit,
    enabled: true,
    layout: "three_panel",
    topPct: 15,
    bottomPct: 35,
    topFit: "contain_blur",
    primaryFit: "contain_blur",
    bottomFit: "cover",
  },
})
assert.equal(threePanelCustom.topFraction, 0.15)
assert.equal(threePanelCustom.topPct, 15)
assert.equal(threePanelCustom.middlePct, 50)
assert.equal(threePanelCustom.bottomPct, 35)
assert.equal(threePanelCustom.proportionLabel, "15/50/35")
assert.equal(threePanelCustom.topFit, "contain_blur")
assert.equal(threePanelCustom.primaryFit, "contain_blur")
assert.equal(threePanelCustom.bottomFit, "cover")

// Proportion update helpers (shared by sidebar sliders and interactive Output Preview drags)
const twoPreset = applyTwoPanelTopPct({ ...defaultSplit, enabled: true, topPct: 37 }, 40)
assert.equal(twoPreset.ratio, "40:60")
assert.equal(twoPreset.topPct, undefined)

const twoCustomApply = applyTwoPanelTopPct({ ...defaultSplit, enabled: true }, 73)
assert.equal(twoCustomApply.topPct, 73)

const threeClampedTop = applyThreePanelPcts({ ...defaultSplit, enabled: true, layout: "three_panel" }, 55, 40, "top")
assert.equal(threeClampedTop.topPct, 55)
assert.equal(threeClampedTop.bottomPct, 25)

const threeClampedBottom = applyThreePanelPcts({ ...defaultSplit, enabled: true, layout: "three_panel" }, 50, 45, "bottom")
assert.equal(threeClampedBottom.topPct, 35)
assert.equal(threeClampedBottom.bottomPct, 45)

// 1:1 ignores portrait-only layouts (splitScreen/twoSpeakers/facecam) and reflects reframe
const squareBlur = resolveWorkspaceLayout({
  ...base,
  aspectRatio: "1:1",
  reframe: "blurred_fill",
  twoSpeakers: true,
  facecam: true,
  splitScreen: { ...defaultSplit, enabled: true, layout: "three_panel" },
})
assert.equal(squareBlur.kind, "blurred_fill")
assert.equal(squareBlur.aspectRatio, "1:1")
assert.equal(squareBlur.videoBandHeightPct, 56.25)

// 16:9 always resolves to landscape
assert.deepEqual(
  resolveWorkspaceLayout({
    ...base,
    aspectRatio: "16:9",
    reframe: "black_bars",
    splitScreen: { ...defaultSplit, enabled: true },
  }),
  { kind: "landscape", aspectRatio: "16:9" },
)

// Banner zoom/pan: defaults leave the config untouched; values clamp and round.
const threeBase = { ...defaultSplit, enabled: true, layout: "three_panel" as const }
assert.deepEqual(resolveThreePanelFrames(threeBase), {
  top: { zoom: 1, panX: 0, panY: 0 },
  bottom: { zoom: 1, panX: 0, panY: 0 },
})
const framed = applyThreePanelFrame(threeBase, "top", { zoom: 5, panX: -140.4, panY: 12.6 })
assert.equal(framed.topZoom, 3)
assert.equal(framed.topPanX, -100)
assert.equal(framed.topPanY, 13)
assert.equal(framed.bottomZoom, undefined)
const reset = applyThreePanelFrame(framed, "top", { zoom: 1, panX: 0, panY: 0 })
assert.equal(JSON.stringify(reset), JSON.stringify(threeBase))

// Banner image rect mirrors the worker graph (1080x480 banner at 25%).
const banner = threePanelBannerSize(25)
assert.deepEqual(banner, { width: 1080, height: 480 })
assert.deepStrictEqual(bannerImageRect(2000, 1000, banner, "cover", { zoom: 2, panX: 100, panY: 0 }), {
  left: 0,
  top: -62.5,
  width: 200,
  height: 225,
})
assert.equal(bannerImageRect(2000, 1000, banner, "cover", { zoom: 2, panX: -100, panY: 0 }).left, -100)
const contain = bannerImageRect(1000, 1000, banner, "contain_blur", { zoom: 1, panX: -100, panY: 0 })
assert.equal(contain.left, 0)
assert.equal(contain.top, 0)
assert.equal(contain.height, 100)
// Whole render pixels: even-rounded scale box, ffmpeg aspect rounding, truncated offsets.
const toPx = (r: { left: number; top: number; width: number; height: number }) =>
  [r.left * 10.8, r.top * 4.8, r.width * 10.8, r.height * 4.8].map(Math.round)
assert.deepEqual(toPx(bannerImageRect(1600, 900, banner, "cover", { zoom: 1.37, panX: 33, panY: -41 })), [-134, -248, 1480, 833])
assert.deepEqual(toPx(bannerImageRect(900, 900, banner, "contain_blur", { zoom: 1.43, panX: -70, panY: 15 })), [59, -87, 686, 686])

// Layered Free Canvas: Split Screen primary panel size uses even-rounded seam pixels (1080x1920).
{
  const { splitScreenPanelMetrics, resolveFreeCropTargetSize } = await import("./free-crop.ts")
  const two = splitScreenPanelMetrics({ ...defaultSplit, layout: undefined, topPct: 37, swap: false })
  assert.equal(two.topPx, 710)
  assert.equal(two.bottomPx, 1210)
  assert.equal(two.primaryHeight, 710)
  assert.equal(two.topStylePct, (710 / 1920) * 100)
  const swapped = splitScreenPanelMetrics({ ...defaultSplit, layout: undefined, topPct: 37, swap: true })
  assert.equal(swapped.primaryHeight, 1210)
  assert.equal(swapped.primaryY, 710)
  const three = splitScreenPanelMetrics({ ...defaultSplit, layout: "three_panel", topPct: 25, bottomPct: 25 })
  assert.deepEqual([three.topPx, three.middlePx, three.bottomPx, three.primaryY], [480, 960, 480, 480])
  assert.deepEqual(resolveFreeCropTargetSize("9:16", { ...defaultSplit, enabled: true, layout: "three_panel", topPct: 25, bottomPct: 25 }), { width: 1080, height: 960 })
  assert.deepEqual(resolveFreeCropTargetSize("9:16", null), { width: 1080, height: 1920 })
  assert.deepEqual(resolveFreeCropTargetSize("16:9", { ...defaultSplit, enabled: true }), { width: 1920, height: 1080 })
}
