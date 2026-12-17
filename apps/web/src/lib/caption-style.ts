import {
  CAPTION_POSITION_Y_MAX,
  CAPTION_POSITION_Y_MIN,
  CAPTION_PRESETS,
  CAPTION_PRESET_STYLES,
  DEFAULT_CAPTION_STYLE,
  normalizeCaptionStyle as normalizeSharedStyle,
  type CaptionPreset,
  type CaptionStyle,
} from "@clipper/shared"
import type { CSSProperties } from "react"

export {
  CAPTION_EFFECTS,
  CAPTION_FONT_SIZE_MAX,
  CAPTION_FONT_SIZE_MIN,
  CAPTION_FONTS,
  CAPTION_POSITIONS,
  CAPTION_POSITION_Y_MAX,
  CAPTION_POSITION_Y_MIN,
  CAPTION_PRESETS,
  CAPTION_PRESET_STYLES,
  DEFAULT_CAPTION_FONT_SIZE,
  DEFAULT_CAPTION_STYLE,
  type CaptionEffect,
  type CaptionFont,
  type CaptionPosition,
  type CaptionPreset,
  type CaptionStyle,
} from "@clipper/shared"

export type NamedCaptionPreset = Exclude<CaptionPreset, "custom">
export const NAMED_CAPTION_PRESETS = CAPTION_PRESETS.filter((preset) => preset !== "custom")

export function resolveCaptionY(style: CaptionStyle, twoSpeakers = false): number {
  if (style.positionY != null && Number.isFinite(style.positionY)) {
    return Math.max(CAPTION_POSITION_Y_MIN, Math.min(CAPTION_POSITION_Y_MAX, style.positionY))
  }
  if (style.position === "center" || (twoSpeakers && style.preset !== "custom" && style.position === "bottom")) {
    return 0.50
  }
  if (style.position === "top") {
    return 0.14
  }
  return 0.80
}

export function detectCaptionPreset(fields: Omit<CaptionStyle, "preset">): CaptionPreset {
  return normalizeSharedStyle(fields)!.preset
}

export function normalizeCaptionStyle(raw: unknown): CaptionStyle {
  // Web drafts may contain pasted hex values with surrounding whitespace.
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const input = { ...raw } as Record<string, unknown>
    for (const key of ["primaryColor", "highlightColor", "outlineColor"]) {
      if (typeof input[key] === "string") input[key] = input[key].trim()
    }
    return normalizeSharedStyle(input)!
  }
  return { ...DEFAULT_CAPTION_STYLE }
}

export function updateCaptionStyle(current: CaptionStyle, patch: Partial<CaptionStyle>): CaptionStyle {
  const base = patch.preset && patch.preset !== "custom" ? CAPTION_PRESET_STYLES[patch.preset] : current
  const merged: Record<string, unknown> = { ...base }
  for (const [key, value] of Object.entries(patch)) {
    if (key === "preset") continue
    if (key === "positionY" && (value === undefined || value === null)) {
      delete merged.positionY
      continue
    }
    if (value !== undefined) merged[key] = value
  }
  return normalizeCaptionStyle(merged)
}

export function isDefaultCaptionStyle(style: CaptionStyle): boolean {
  return detectCaptionPreset(style) === DEFAULT_CAPTION_STYLE.preset
}

export function captionFontCss(style: CaptionStyle, fontSize: number): CSSProperties {
  return {
    fontFamily: `"${style.fontFamily}", sans-serif`,
    fontSize,
    fontWeight: 700,
    fontStyle: style.italic ? "italic" : "normal",
    textTransform: style.uppercase ? "uppercase" : "none",
  }
}

export function captionEffectCss(style: CaptionStyle, scale: number): CSSProperties {
  if (style.effect === "outline") {
    const px = Math.max(1, Math.round(6 * scale * 10) / 10)
    const blur = Math.max(2, Math.round(14 * scale * 10) / 10)
    const dropY = Math.max(1, Math.round(5 * scale * 10) / 10)
    const stroke = Math.max(0.4, Math.round(2.5 * scale * 10) / 10)
    return {
      WebkitTextStroke: `${stroke}px ${style.outlineColor}`,
      paintOrder: "stroke fill",
      textShadow: [
        `-${px}px -${px}px 0 ${style.outlineColor}`,
        `0 -${px}px 0 ${style.outlineColor}`,
        `${px}px -${px}px 0 ${style.outlineColor}`,
        `-${px}px 0 0 ${style.outlineColor}`,
        `${px}px 0 0 ${style.outlineColor}`,
        `-${px}px ${px}px 0 ${style.outlineColor}`,
        `0 ${px}px 0 ${style.outlineColor}`,
        `${px}px ${px}px 0 ${style.outlineColor}`,
        `0 ${dropY}px ${blur}px rgb(0 0 0 / 55%)`,
      ].join(", "),
    }
  }
  if (style.effect === "shadow") {
    const offY = Math.max(1, Math.round(5 * scale * 10) / 10)
    const tightBlur = Math.max(1, Math.round(4 * scale * 10) / 10)
    const softY = Math.max(2, Math.round(12 * scale * 10) / 10)
    const softBlur = Math.max(4, Math.round(26 * scale * 10) / 10)
    const stroke = Math.max(0.25, Math.round(1.2 * scale * 10) / 10)
    return {
      WebkitTextStroke: `${stroke}px ${style.outlineColor}`,
      textShadow: `0 ${offY}px ${tightBlur}px ${style.outlineColor}, 0 ${softY}px ${softBlur}px rgb(0 0 0 / 70%)`,
    }
  }
  if (style.effect === "box") {
    // ASS BorderStyle 3 uses inverse alpha 0x45 and no shadow.
    return {
      textShadow: "none",
      backgroundColor: `${style.outlineColor}ba`,
      borderRadius: Math.max(2, Math.round(14 * scale)),
      padding: `${Math.max(2, Math.round(8 * scale))}px ${Math.max(3, Math.round(14 * scale))}px`,
    }
  }
  return { textShadow: `0 ${scale}px 0 rgb(0 0 0 / 60%)` }
}
