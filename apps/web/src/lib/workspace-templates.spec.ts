import assert from "node:assert/strict"
import test from "node:test"
import en from "../i18n/en.json" with { type: "json" }
import id from "../i18n/id.json" with { type: "json" }
import { DEFAULT_CAPTION_STYLE } from "./caption-style.ts"
import {
  classicHookTemplates,
  hookTemplates,
  isTactileHookTemplate,
  parseHookTemplate,
  tactileHookTemplates,
} from "./hook-template.ts"
import {
  areTemplateSettingsEqual,
  buildTemplateSummaryChips,
  canonicalizeTemplateSettings,
  resolveTemplateForWorkspace,
  type WorkspaceTemplateSettings,
} from "./workspace-templates.ts"

const baseSettings: WorkspaceTemplateSettings = {
  mode: "auto",
  reviewFirst: true,
  clipCount: 5,
  targetDurationSec: 45,
  maxSourceSec: 1800,
  aspectRatio: "9:16",
  reframe: "center_crop",
  twoSpeakers: false,
  facecam: true,
  splitScreen: null,
  captions: true,
  captionStyle: { ...DEFAULT_CAPTION_STYLE },
  captionLanguage: "id",
  transcriptSource: "live_chat_stt",
  hookBanner: true,
  hookTemplate: "editorial",
  hookMotion: { entrance: "none", exit: "none" },
  normalizeAudio: true,
  watermarks: [{ watermarkId: "wm-1", x: 0.5, y: 0.2, scale: 0.2, opacity: 0.85 }],
  outroId: "outro-1",
  customHashtags: ["gaming", "clips"],
  description: "Cari momen clutch",
}

test("areTemplateSettingsEqual ignores benign normalization differences and detects real changes", () => {
  const copy: WorkspaceTemplateSettings = {
    ...baseSettings,
    description: "  Cari momen clutch  ",
    splitScreen: {
      enabled: false,
      ratio: "50:50",
      swap: false,
      primaryFit: "cover",
      secondaryFit: "contain_blur",
      secondaryVolume: 0,
      matchMode: "auto",
      clips: [],
    },
  }
  assert.equal(areTemplateSettingsEqual(baseSettings, copy), true)

  const changed: WorkspaceTemplateSettings = { ...baseSettings, targetDurationSec: 60 }
  assert.equal(areTemplateSettingsEqual(baseSettings, changed), false)

  const threeA: WorkspaceTemplateSettings = {
    ...baseSettings,
    facecam: false,
    splitScreen: {
      enabled: true,
      layout: "three_panel",
      ratio: "50:50",
      swap: false,
      primaryFit: "cover",
      secondaryFit: "cover",
      topFit: "contain_blur",
      bottomFit: "cover",
      secondaryVolume: 0,
      matchMode: "auto",
      clips: [],
    },
  }
  const threeB: WorkspaceTemplateSettings = {
    ...threeA,
    splitScreen: { ...threeA.splitScreen!, bottomFit: "contain_blur" },
  }
  assert.equal(areTemplateSettingsEqual(threeA, threeB), false)

  const framed: WorkspaceTemplateSettings = {
    ...threeA,
    splitScreen: { ...threeA.splitScreen!, topZoom: 1.5, topPanX: -40, bottomPanY: 25 },
  }
  assert.equal(areTemplateSettingsEqual(threeA, framed), false)
  assert.equal(
    areTemplateSettingsEqual(threeA, { ...threeA, splitScreen: { ...threeA.splitScreen!, topZoom: 1, bottomPanX: 0 } }),
    true,
  )
  const applied = resolveTemplateForWorkspace(framed, { isDemo: false, maxTargetDurationSec: 180, maxCustomMinutes: 600 })
  assert.equal(applied.splitScreen.topZoom, 1.5)
  assert.equal(applied.splitScreen.topPanX, -40)
  assert.equal(applied.splitScreen.bottomPanY, 25)
  assert.equal(
    areTemplateSettingsEqual(threeA, { ...threeA, splitScreen: { ...threeA.splitScreen!, syncOffsetSec: 2 } }),
    true,
  )

  const twoPanel: WorkspaceTemplateSettings = {
    ...baseSettings,
    facecam: false,
    splitScreen: {
      enabled: true,
      ratio: "50:50",
      swap: false,
      primaryFit: "cover",
      secondaryFit: "contain_blur",
      secondaryVolume: 0,
      syncOffsetSec: 1.5,
      matchMode: "sequential",
      clips: [{ id: "b1", kind: "upload", mediaId: "m1", label: "Clip 2" }],
    },
  }
  assert.equal(
    areTemplateSettingsEqual(twoPanel, { ...twoPanel, splitScreen: { ...twoPanel.splitScreen!, syncOffsetSec: 0 } }),
    false,
  )
  const appliedTwo = resolveTemplateForWorkspace(twoPanel, { isDemo: false, maxTargetDurationSec: 180, maxCustomMinutes: 600 })
  assert.equal(appliedTwo.splitScreen.syncOffsetSec, 1.5)
  const looped = { ...twoPanel, splitScreen: { ...twoPanel.splitScreen!, loopSecondary: true as const } }
  assert.equal(areTemplateSettingsEqual(twoPanel, looped), false)
  assert.equal(
    resolveTemplateForWorkspace(looped, { isDemo: false, maxTargetDurationSec: 180, maxCustomMinutes: 600 }).splitScreen.loopSecondary,
    true,
  )
  assert.equal(
    areTemplateSettingsEqual(looped, { ...looped, splitScreen: { ...looped.splitScreen, loopSecondary: false } }),
    false,
  )
  assert.equal(
    resolveTemplateForWorkspace(
      { ...looped, splitScreen: { ...looped.splitScreen, layout: "three_panel", loopSecondary: true } },
      { isDemo: false, maxTargetDurationSec: 180, maxCustomMinutes: 600 },
    ).splitScreen.loopSecondary,
    undefined,
  )
})

test("resolveTemplateForWorkspace enforces demo limits and skips deleted assets gracefully", () => {
  const result = resolveTemplateForWorkspace(
    {
      ...baseSettings,
      reviewFirst: false,
      clipCount: 8,
      targetDurationSec: 120,
      maxSourceSec: null,
      watermarks: [
        { watermarkId: "wm-1", x: 0.5, y: 0.5, scale: 0.2, opacity: 0.8 },
        { watermarkId: "wm-missing", x: 0.2, y: 0.2, scale: 0.2, opacity: 0.8 },
      ],
      outroId: "outro-missing",
    },
    {
      isDemo: true,
      maxTargetDurationSec: 60,
      maxCustomMinutes: 120,
      watermarkIds: new Set(["wm-1"]),
      outroIds: new Set(["outro-other"]),
    },
  )

  assert.equal(result.settings.reviewFirst, true)
  assert.equal(result.settings.clipCount, 3)
  assert.equal(result.settings.targetDurationSec, 60)
  assert.equal(result.settings.transcriptSource, "youtube")
  assert.equal(result.maxSourceChoice, "7200")
  assert.equal(result.skippedWatermarks, 1)
  assert.equal(result.settings.watermarks.length, 1)
  assert.equal(result.skippedOutro, true)
  assert.equal(result.settings.outroId, null)
})

test("resolveTemplateForWorkspace handles custom scan minutes for non-preset durations", () => {
  const result = resolveTemplateForWorkspace(
    { ...baseSettings, maxSourceSec: 2700 },
    { isDemo: false, maxTargetDurationSec: 180, maxCustomMinutes: 600 },
  )
  assert.equal(result.maxSourceChoice, "custom")
  assert.equal(result.customMinutes, "45")
})

test("buildTemplateSummaryChips summarizes layout, mode, and active extras", () => {
  const chips = buildTemplateSummaryChips(baseSettings, {
    auto: "Auto",
    manual: "Manual",
    facecam: "Facecam",
    twoSpeakers: "2 Speakers",
    splitScreen: "Split",
    captions: "Captions",
    hook: "Hook",
    watermark: "WM",
    outro: "Outro",
    brief: "Brief",
    hashtags: "Hashtags",
    reframe: {
      center_crop: "Center",
      face_tracking: "Active speaker",
      blurred_fill: "Blurred",
      black_bars: "Bars",
    },
  })

  assert.deepEqual(chips, [
    "9:16",
    "Facecam",
    "Auto · 45s",
    "Captions",
    "Hook",
    "WM",
    "Outro",
    "#2",
    "Brief",
  ])
})

test("workspace templates strip sourceWatermark resolvedText/resolvedPlatform and include source chip", () => {
  const withResolved: WorkspaceTemplateSettings = {
    ...baseSettings,
    sourceWatermark: {
      prefix: "",
      format: "channel_name",
      icon: "auto",
      text: null,
      resolvedText: "OldChannel",
      resolvedPlatform: "youtube",
      x: 0.5,
      y: 0.16,
      fontSize: 28,
      opacity: 0.85,
      style: "pill_dark",
    },
  }
  const withoutResolved: WorkspaceTemplateSettings = {
    ...baseSettings,
    sourceWatermark: {
      prefix: "",
      format: "channel_name",
      icon: "auto",
      text: null,
      x: 0.5,
      y: 0.16,
      fontSize: 28,
      opacity: 0.85,
      style: "pill_dark",
    },
  }
  assert.equal(areTemplateSettingsEqual(withResolved, withoutResolved), true)

  const chips = buildTemplateSummaryChips(withResolved, {
    auto: "Auto",
    manual: "Manual",
    facecam: "Facecam",
    twoSpeakers: "2 Speakers",
    splitScreen: "Split",
    captions: "Captions",
    hook: "Hook",
    watermark: "WM",
    sourceWatermark: "Source",
    outro: "Outro",
    brief: "Brief",
    hashtags: "Hashtags",
    reframe: {
      center_crop: "Center",
      face_tracking: "Active speaker",
      blurred_fill: "Blurred",
      black_bars: "Bars",
    },
  })
  assert.ok(chips.includes("Source"))
})

test("hookTemplates exposes 29 localized styles (9 classic + 20 tactile) and preserves them in templates", () => {
  assert.equal(hookTemplates.length, 29)
  assert.equal(classicHookTemplates.length, 9)
  assert.equal(tactileHookTemplates.length, 20)
  for (const tpl of classicHookTemplates) {
    assert.equal(isTactileHookTemplate(tpl), false)
    assert.equal(parseHookTemplate(tpl), tpl)
  }
  for (const tpl of tactileHookTemplates) {
    assert.equal(isTactileHookTemplate(tpl), true)
    assert.equal(parseHookTemplate(tpl), tpl)
  }
  assert.equal(parseHookTemplate("unknown_style"), "editorial")
  for (const tpl of hookTemplates) {
    assert.ok(typeof en[tpl] === "string" && en[tpl].length > 0, `missing en.${tpl}`)
    assert.ok(typeof id[tpl] === "string" && id[tpl].length > 0, `missing id.${tpl}`)
  }
  const resolved = resolveTemplateForWorkspace(
    { ...baseSettings, hookTemplate: "drop_sticker" },
    { isDemo: false, maxTargetDurationSec: 180, maxCustomMinutes: 600 },
  )
  assert.equal(resolved.settings.hookTemplate, "drop_sticker")
})

test("workspace templates preserve explicit watermarks OFF, empty/non-empty brief, and normalize legacy missing fields", () => {
  const explicitOffWithBrief: WorkspaceTemplateSettings = {
    ...baseSettings,
    reviewFirst: false,
    watermarks: [],
    outroId: null,
    description: "  Highlight contrarian takes  ",
  }
  const resolvedOff = resolveTemplateForWorkspace(explicitOffWithBrief, {
    isDemo: false,
    maxTargetDurationSec: 180,
    maxCustomMinutes: 600,
    watermarkIds: new Set(["wm-1", "wm-default"]),
    outroIds: new Set(["outro-1"]),
  })
  assert.equal(resolvedOff.settings.reviewFirst, false)
  assert.deepEqual(resolvedOff.settings.watermarks, [])
  assert.equal(resolvedOff.settings.outroId, null)
  assert.equal(resolvedOff.skippedWatermarks, 0)
  assert.equal(resolvedOff.skippedOutro, false)
  assert.equal(resolvedOff.settings.description, "Highlight contrarian takes")
  assert.equal(areTemplateSettingsEqual(baseSettings, explicitOffWithBrief), false)

  const emptyBrief: WorkspaceTemplateSettings = {
    ...explicitOffWithBrief,
    description: "   ",
  }
  assert.equal(canonicalizeTemplateSettings(emptyBrief).description, "")
  assert.equal(areTemplateSettingsEqual(explicitOffWithBrief, emptyBrief), false)

  const summaryLabels = {
    auto: "Auto",
    manual: "Manual",
    facecam: "Facecam",
    twoSpeakers: "2 Speakers",
    splitScreen: "Split",
    captions: "Captions",
    hook: "Hook",
    watermark: "WM",
    outro: "Outro",
    brief: "Brief",
    hashtags: "Hashtags",
    reframe: {
      center_crop: "Center",
      face_tracking: "Active speaker",
      blurred_fill: "Blurred",
      black_bars: "Bars",
    },
  }
  const offChips = buildTemplateSummaryChips(resolvedOff.settings, summaryLabels)
  assert.equal(offChips.includes("WM"), false)
  assert.equal(offChips.includes("Outro"), false)
  assert.equal(offChips.includes("Brief"), true)
  const emptyBriefChips = buildTemplateSummaryChips(canonicalizeTemplateSettings(emptyBrief), summaryLabels)
  assert.equal(emptyBriefChips.includes("Brief"), false)

  const legacyPartial = {
    mode: "auto",
    reviewFirst: false,
    clipCount: 3,
    targetDurationSec: 45,
    maxSourceSec: null,
    aspectRatio: "9:16",
    reframe: "center_crop",
    twoSpeakers: false,
    facecam: false,
    splitScreen: null,
    captions: true,
    captionStyle: null,
    captionLanguage: "auto",
    transcriptSource: "youtube",
    hookBanner: true,
    hookTemplate: "editorial",
    hookMotion: { entrance: "none", exit: "none" },
    normalizeAudio: true,
  } as unknown as WorkspaceTemplateSettings
  const resolvedLegacy = resolveTemplateForWorkspace(legacyPartial, {
    isDemo: false,
    maxTargetDurationSec: 180,
    maxCustomMinutes: 600,
    watermarkIds: new Set(["wm-1"]),
    outroIds: new Set(["outro-1"]),
  })
  assert.deepEqual(resolvedLegacy.settings.watermarks, [])
  assert.equal(resolvedLegacy.settings.outroId, null)
  assert.equal(resolvedLegacy.settings.description, "")
  assert.deepEqual(resolvedLegacy.settings.customHashtags, [])
  assert.equal(resolvedLegacy.settings.sourceWatermark, null)
})

test("layered free crop survives template canonicalization and adds a split canvas chip", () => {
  const layered: WorkspaceTemplateSettings = {
    ...baseSettings,
    facecam: false,
    reframe: "free_crop",
    freeCrop: {
      layers: [
        { x: 0, y: 0, width: 1, height: 1, outX: 0, outY: 0, outWidth: 1, outHeight: 1 },
        { x: 0.6, y: 0.1, width: 0.3, height: 0.3, outX: 0.62, outY: 0.05, outWidth: 0.33, outHeight: 0.26 },
      ],
    },
    splitScreen: { ...(baseSettings.splitScreen ?? {}), enabled: true } as WorkspaceTemplateSettings["splitScreen"],
  }
  const canonical = canonicalizeTemplateSettings(layered)
  assert.equal((canonical.freeCrop as { layers: unknown[] }).layers.length, 2)
  const chips = buildTemplateSummaryChips(layered, {
    auto: "Auto", manual: "Manual", facecam: "Facecam", twoSpeakers: "2 Speakers", splitScreen: "Split",
    captions: "Captions", hook: "Hook", watermark: "WM", outro: "Outro", brief: "Brief", hashtags: "Hashtags",
    reframe: { center_crop: "Center", face_tracking: "Active speaker", blurred_fill: "Blurred", black_bars: "Bars", free_crop: "Canvas" },
  })
  assert.ok(chips.includes("Canvas"))
})
