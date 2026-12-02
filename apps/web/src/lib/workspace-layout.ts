import {
  formatSplitProportions,
  resolveThreePanelFits,
  resolveThreePanelPcts,
  resolveTwoPanelPcts,
  type SplitPanelFit,
  type SplitScreenConfig,
  type SplitScreenRatio,
} from "./split-screen.ts"

export type WorkspaceAspectRatio = "9:16" | "1:1" | "16:9"
export type WorkspaceReframe = import("./api.ts").Reframe

export type WorkspaceLayoutKind =
  | "three_panel"
  | "two_panel"
  | "two_speakers"
  | "facecam"
  | "center_crop"
  | "free_crop"
  | "face_tracking"
  | "blurred_fill"
  | "black_bars"
  | "landscape"

export type WorkspaceLayoutInput = {
  aspectRatio: WorkspaceAspectRatio
  reframe: WorkspaceReframe
  twoSpeakers: boolean
  facecam: boolean
  splitScreen: SplitScreenConfig
}

export type WorkspaceLayoutSpec = {
  kind: WorkspaceLayoutKind
  aspectRatio: WorkspaceAspectRatio
  /** Fraction of output frame height occupied by the top panel (for stacked multi-panel layouts). */
  topFraction?: number
  topPct?: number
  middlePct?: number
  bottomPct?: number
  proportionLabel?: string
  swap?: boolean
  ratio?: SplitScreenRatio
  primaryFit?: SplitPanelFit
  secondaryFit?: SplitPanelFit
  topFit?: SplitPanelFit
  bottomFit?: SplitPanelFit
  clipCount?: number
  /** Geometric height (%) of a 16:9 source centered at full output width inside portrait or square frames. */
  videoBandHeightPct?: number
}

/** Matches worker facecam panel proportion: 1080x840 facecam over 1080x1080 gameplay in 1080x1920. */
export const FACECAM_TOP_FRACTION = 840 / 1920

export function centeredVideoBandHeightPct(aspectRatio: WorkspaceAspectRatio): number {
  if (aspectRatio === "9:16") return ((9 / 16) / (16 / 9)) * 100
  if (aspectRatio === "1:1") return (9 / 16) * 100
  return 100
}

export function resolveWorkspaceLayout(input: WorkspaceLayoutInput): WorkspaceLayoutSpec {
  const { aspectRatio, reframe, twoSpeakers, facecam, splitScreen } = input

  if (aspectRatio === "16:9" && reframe !== "free_crop") {
    return { kind: "landscape", aspectRatio }
  }

  if (aspectRatio === "9:16" && splitScreen.enabled) {
    if (splitScreen.layout === "three_panel") {
      const { topPct, middlePct, bottomPct } = resolveThreePanelPcts(splitScreen)
      const { topFit, centerFit, bottomFit } = resolveThreePanelFits(splitScreen)
      return {
        kind: "three_panel",
        aspectRatio,
        topFraction: topPct / 100,
        topPct,
        middlePct,
        bottomPct,
        proportionLabel: formatSplitProportions(splitScreen),
        primaryFit: centerFit,
        topFit,
        bottomFit,
        clipCount: splitScreen.clips.length,
      }
    }
    const { topPct, bottomPct } = resolveTwoPanelPcts(splitScreen)
    return {
      kind: "two_panel",
      aspectRatio,
      topFraction: topPct / 100,
      topPct,
      bottomPct,
      proportionLabel: formatSplitProportions(splitScreen),
      swap: splitScreen.swap,
      ratio: splitScreen.ratio,
      primaryFit: splitScreen.primaryFit,
      secondaryFit: splitScreen.secondaryFit,
      clipCount: splitScreen.clips.length,
    }
  }

  if (aspectRatio === "9:16" && twoSpeakers) {
    return {
      kind: "two_speakers",
      aspectRatio,
      topFraction: 0.5,
    }
  }

  if (aspectRatio === "9:16" && facecam) {
    return {
      kind: "facecam",
      aspectRatio,
      topFraction: FACECAM_TOP_FRACTION,
    }
  }

  if (reframe === "blurred_fill" || reframe === "black_bars") {
    return {
      kind: reframe,
      aspectRatio,
      videoBandHeightPct: centeredVideoBandHeightPct(aspectRatio),
    }
  }

  return {
    kind: reframe,
    aspectRatio,
  }
}
