import assert from "node:assert/strict"
import { defaultSplit } from "./split-screen.ts"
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
  swap: true,
  ratio: "40:60",
  primaryFit: "contain_blur",
  secondaryFit: "cover",
  clipCount: 0,
})

const threePanel = resolveWorkspaceLayout({
  ...base,
  splitScreen: { ...defaultSplit, enabled: true, layout: "three_panel" },
})
assert.deepEqual(threePanel, {
  kind: "three_panel",
  aspectRatio: "9:16",
  topFraction: 0.25,
  clipCount: 0,
})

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
