export const SOURCE_WATERMARK_STYLES = ["pill_dark", "pill_light", "text_shadow"] as const
export type SourceWatermarkStyle = (typeof SOURCE_WATERMARK_STYLES)[number]
export const DEFAULT_SOURCE_WATERMARK_STYLE: SourceWatermarkStyle = "pill_dark"

export const SOURCE_WATERMARK_FORMATS = ["channel_name", "channel_url", "custom"] as const
export type SourceWatermarkFormat = (typeof SOURCE_WATERMARK_FORMATS)[number]
export const DEFAULT_SOURCE_WATERMARK_FORMAT: SourceWatermarkFormat = "channel_name"

export const SOURCE_WATERMARK_PLATFORMS = [
  "youtube",
  "tiktok",
  "instagram",
  "twitch",
  "kick",
  "x",
  "facebook",
] as const
export type SourceWatermarkPlatform = (typeof SOURCE_WATERMARK_PLATFORMS)[number]

export const SOURCE_WATERMARK_ICONS = ["auto", "none", ...SOURCE_WATERMARK_PLATFORMS] as const
export type SourceWatermarkIcon = (typeof SOURCE_WATERMARK_ICONS)[number]
export const DEFAULT_SOURCE_WATERMARK_ICON: SourceWatermarkIcon = "auto"

export const SOURCE_WATERMARK_PREFIX_MAX = 24
export const SOURCE_WATERMARK_TEXT_MAX = 120
export const SOURCE_WATERMARK_FONT_SIZE_MIN = 18
export const SOURCE_WATERMARK_FONT_SIZE_MAX = 56
export const DEFAULT_SOURCE_WATERMARK_FONT_SIZE = 28
export const SOURCE_WATERMARK_OPACITY_MIN = 0.2
export const SOURCE_WATERMARK_OPACITY_MAX = 1
export const DEFAULT_SOURCE_WATERMARK_OPACITY = 0.85
export const DEFAULT_SOURCE_WATERMARK_PREFIX = ""

export interface SourceWatermarkConfig {
  prefix: string
  format: SourceWatermarkFormat
  icon?: SourceWatermarkIcon
  text?: string | null
  resolvedText?: string | null
  resolvedPlatform?: SourceWatermarkPlatform | null
  x: number
  y: number
  fontSize: number
  opacity: number
  style: SourceWatermarkStyle
}

export const DEFAULT_SOURCE_WATERMARK: SourceWatermarkConfig = {
  prefix: DEFAULT_SOURCE_WATERMARK_PREFIX,
  format: DEFAULT_SOURCE_WATERMARK_FORMAT,
  icon: DEFAULT_SOURCE_WATERMARK_ICON,
  text: null,
  x: 0.5,
  y: 0.16,
  fontSize: DEFAULT_SOURCE_WATERMARK_FONT_SIZE,
  opacity: DEFAULT_SOURCE_WATERMARK_OPACITY,
  style: DEFAULT_SOURCE_WATERMARK_STYLE,
}

export interface SourceChannelInfo {
  liveStatus?: "not_live" | "is_live" | "is_upcoming" | "post_live" | "was_live" | null
  dvrWindow?: { id: string; startSec: number; endSec: number } | null
  liveError?: string | null
  channelName: string | null
  channelUrl: string | null
  displayUrl: string | null
  platform: string | null
  title: string | null
}

export function normalizeSourceWatermarkPlatform(raw: unknown): SourceWatermarkPlatform | null {
  if (typeof raw !== "string") return null
  const lowered = raw.trim().toLowerCase()
  return (SOURCE_WATERMARK_PLATFORMS as readonly string[]).includes(lowered)
    ? (lowered as SourceWatermarkPlatform)
    : null
}

function cleanText(raw: unknown, maxLen: number): string {
  if (typeof raw !== "string") return ""
  // eslint-disable-next-line no-control-regex
  return raw.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, maxLen).trim()
}

function clampNum(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback
}

function round4(value: number): number {
  return Math.round(value * 10000) / 10000
}

export function normalizeSourceWatermark(
  raw: unknown,
  options?: { stripResolved?: boolean },
): SourceWatermarkConfig | null {
  if (raw === null || raw === undefined || typeof raw !== "object" || Array.isArray(raw)) {
    return null
  }
  const value = raw as Record<string, unknown>
  const format: SourceWatermarkFormat =
    typeof value.format === "string" && (SOURCE_WATERMARK_FORMATS as readonly string[]).includes(value.format)
      ? (value.format as SourceWatermarkFormat)
      : DEFAULT_SOURCE_WATERMARK_FORMAT
  const icon: SourceWatermarkIcon =
    typeof value.icon === "string" && (SOURCE_WATERMARK_ICONS as readonly string[]).includes(value.icon)
      ? (value.icon as SourceWatermarkIcon)
      : DEFAULT_SOURCE_WATERMARK_ICON
  const style: SourceWatermarkStyle =
    typeof value.style === "string" && (SOURCE_WATERMARK_STYLES as readonly string[]).includes(value.style)
      ? (value.style as SourceWatermarkStyle)
      : DEFAULT_SOURCE_WATERMARK_STYLE
  const prefix =
    typeof value.prefix === "string"
      ? cleanText(value.prefix, SOURCE_WATERMARK_PREFIX_MAX)
      : DEFAULT_SOURCE_WATERMARK_PREFIX
  const text = cleanText(value.text, SOURCE_WATERMARK_TEXT_MAX) || null
  const resolvedText = options?.stripResolved
    ? null
    : cleanText(value.resolvedText, SOURCE_WATERMARK_TEXT_MAX) || null
  const resolvedPlatform = options?.stripResolved
    ? null
    : normalizeSourceWatermarkPlatform(value.resolvedPlatform)

  return {
    prefix,
    format,
    icon,
    text: format === "custom" ? text : null,
    ...(resolvedText ? { resolvedText } : {}),
    ...(resolvedPlatform ? { resolvedPlatform } : {}),
    x: round4(clampNum(value.x, 0, 1, DEFAULT_SOURCE_WATERMARK.x)),
    y: round4(clampNum(value.y, 0, 1, DEFAULT_SOURCE_WATERMARK.y)),
    fontSize: Math.round(
      clampNum(
        value.fontSize,
        SOURCE_WATERMARK_FONT_SIZE_MIN,
        SOURCE_WATERMARK_FONT_SIZE_MAX,
        DEFAULT_SOURCE_WATERMARK_FONT_SIZE,
      ),
    ),
    opacity:
      Math.round(
        clampNum(
          value.opacity,
          SOURCE_WATERMARK_OPACITY_MIN,
          SOURCE_WATERMARK_OPACITY_MAX,
          DEFAULT_SOURCE_WATERMARK_OPACITY,
        ) * 100,
      ) / 100,
    style,
  }
}

export function formatCleanChannelUrl(rawUrl: string | null | undefined): string | null {
  if (!rawUrl || typeof rawUrl !== "string") return null
  try {
    const parsed = new URL(rawUrl.trim())
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null
    const host = parsed.hostname.toLowerCase().replace(/^(www\.|m\.|mobile\.)/, "")
    let path = parsed.pathname.replace(/\/+$/, "")
    try {
      path = decodeURIComponent(path)
    } catch {
      // keep raw path if malformed escape sequence
    }
    const combined = cleanText(`${host}${path}`, SOURCE_WATERMARK_TEXT_MAX)
    return combined || null
  } catch {
    return null
  }
}

export function parseSourceUrlFallback(rawUrl: string): SourceChannelInfo {
  const empty: SourceChannelInfo = {
    channelName: null,
    channelUrl: null,
    displayUrl: null,
    platform: null,
    title: null,
  }
  let parsed: URL
  try {
    parsed = new URL(rawUrl.trim())
  } catch {
    return empty
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return empty
  const host = parsed.hostname.toLowerCase().replace(/^(www\.|m\.|mobile\.)/, "")
  const segments = parsed.pathname.split("/").filter(Boolean)

  if (host === "youtube.com" || host === "youtu.be") {
    if (host === "youtube.com" && segments.length > 0) {
      const first = segments[0]
      if (first.startsWith("@")) {
        const channelUrl = `https://www.youtube.com/${first}`
        return {
          channelName: cleanText(first, SOURCE_WATERMARK_TEXT_MAX) || null,
          channelUrl,
          displayUrl: formatCleanChannelUrl(channelUrl),
          platform: "youtube",
          title: null,
        }
      }
      if ((first === "c" || first === "user" || first === "channel") && segments[1]) {
        const channelUrl = `https://www.youtube.com/${first}/${segments[1]}`
        return {
          channelName: first === "channel" ? null : cleanText(segments[1], SOURCE_WATERMARK_TEXT_MAX) || null,
          channelUrl,
          displayUrl: formatCleanChannelUrl(channelUrl),
          platform: "youtube",
          title: null,
        }
      }
    }
    return { ...empty, platform: "youtube" }
  }

  if (host === "tiktok.com" || host.endsWith(".tiktok.com")) {
    const handle = segments.find((segment) => segment.startsWith("@"))
    if (handle) {
      const channelUrl = `https://www.tiktok.com/${handle}`
      return {
        channelName: cleanText(handle, SOURCE_WATERMARK_TEXT_MAX) || null,
        channelUrl,
        displayUrl: formatCleanChannelUrl(channelUrl),
        platform: "tiktok",
        title: null,
      }
    }
    return { ...empty, platform: "tiktok" }
  }

  if (host === "instagram.com") {
    const reserved = new Set(["p", "reel", "reels", "stories", "tv", "explore", "accounts", "share"])
    const first = segments[0]
    if (first && !reserved.has(first.toLowerCase())) {
      const channelUrl = `https://www.instagram.com/${first}`
      return {
        channelName: cleanText(`@${first}`, SOURCE_WATERMARK_TEXT_MAX) || null,
        channelUrl,
        displayUrl: formatCleanChannelUrl(channelUrl),
        platform: "instagram",
        title: null,
      }
    }
    return { ...empty, platform: "instagram" }
  }

  if (host === "twitch.tv") {
    const reserved = new Set(["videos", "directory", "downloads", "jobs", "p", "settings"])
    const first = segments[0]
    if (first && !reserved.has(first.toLowerCase())) {
      const channelUrl = `https://www.twitch.tv/${first}`
      return {
        channelName: cleanText(first, SOURCE_WATERMARK_TEXT_MAX) || null,
        channelUrl,
        displayUrl: formatCleanChannelUrl(channelUrl),
        platform: "twitch",
        title: null,
      }
    }
    return { ...empty, platform: "twitch" }
  }

  if (host === "kick.com") {
    const reserved = new Set(["categories", "browse", "video", "clips"])
    const first = segments[0]
    if (first && !reserved.has(first.toLowerCase())) {
      const channelUrl = `https://kick.com/${first}`
      return {
        channelName: cleanText(first, SOURCE_WATERMARK_TEXT_MAX) || null,
        channelUrl,
        displayUrl: formatCleanChannelUrl(channelUrl),
        platform: "kick",
        title: null,
      }
    }
    return { ...empty, platform: "kick" }
  }

  if (host === "x.com" || host === "twitter.com") {
    const reserved = new Set(["i", "home", "explore", "search", "share", "intent", "hashtag"])
    const first = segments[0]
    if (first && !reserved.has(first.toLowerCase())) {
      const channelUrl = `https://x.com/${first}`
      return {
        channelName: cleanText(`@${first}`, SOURCE_WATERMARK_TEXT_MAX) || null,
        channelUrl,
        displayUrl: formatCleanChannelUrl(channelUrl),
        platform: "x",
        title: null,
      }
    }
    return { ...empty, platform: "x" }
  }

  if (host === "facebook.com") {
    const reserved = new Set(["watch", "reel", "reels", "share", "videos", "video.php", "story.php"])
    const first = segments[0]
    if (first && !reserved.has(first.toLowerCase())) {
      const channelUrl = `https://www.facebook.com/${first}`
      return {
        channelName: cleanText(first, SOURCE_WATERMARK_TEXT_MAX) || null,
        channelUrl,
        displayUrl: formatCleanChannelUrl(channelUrl),
        platform: "facebook",
        title: null,
      }
    }
    return { ...empty, platform: "facebook" }
  }

  return empty
}

export function formatSourceWatermarkText(
  config: Pick<SourceWatermarkConfig, "prefix" | "format" | "text" | "resolvedText">,
  fallbackValue?: string | null,
): string {
  const prefix = cleanText(config.prefix, SOURCE_WATERMARK_PREFIX_MAX)
  const body =
    config.format === "custom"
      ? cleanText(config.text, SOURCE_WATERMARK_TEXT_MAX)
      : cleanText(config.resolvedText || fallbackValue, SOURCE_WATERMARK_TEXT_MAX)
  if (!body) return ""
  if (!prefix) return body
  if (body.toLowerCase().startsWith(prefix.toLowerCase())) return body
  return `${prefix} ${body}`
}

export function resolveSourceWatermarkBody(
  format: SourceWatermarkFormat,
  info: SourceChannelInfo | null | undefined,
  sourceUrl?: string,
): string | null {
  if (format === "custom") return null
  const fallback = sourceUrl ? parseSourceUrlFallback(sourceUrl) : null
  const displayUrl = info?.displayUrl ?? fallback?.displayUrl ?? null
  const channelName = info?.channelName ?? fallback?.channelName ?? null
  return format === "channel_name" ? channelName ?? displayUrl : displayUrl ?? channelName
}

export function resolveSourceWatermarkPlatform(
  config: Pick<SourceWatermarkConfig, "icon" | "resolvedPlatform">,
  info?: SourceChannelInfo | null,
  sourceUrl?: string,
): SourceWatermarkPlatform | null {
  const icon = config.icon ?? DEFAULT_SOURCE_WATERMARK_ICON
  if (icon === "none") return null
  if (icon !== "auto") return icon
  const fromConfig = normalizeSourceWatermarkPlatform(config.resolvedPlatform)
  if (fromConfig) return fromConfig
  const fromInfo = normalizeSourceWatermarkPlatform(info?.platform)
  if (fromInfo) return fromInfo
  if (sourceUrl) {
    return normalizeSourceWatermarkPlatform(parseSourceUrlFallback(sourceUrl).platform)
  }
  return null
}

export function resolveSourceWatermarkPreviewText(
  config: SourceWatermarkConfig,
  info: SourceChannelInfo | null | undefined,
  sourceUrl: string,
  placeholder: { channelUrl: string; channelName: string; custom: string },
): { text: string; isPlaceholder: boolean; platform: SourceWatermarkPlatform | null } {
  const prefix = cleanText(config.prefix, SOURCE_WATERMARK_PREFIX_MAX)
  const combine = (body: string) => {
    const cleaned = cleanText(body, SOURCE_WATERMARK_TEXT_MAX)
    if (!cleaned) return ""
    if (!prefix) return cleaned
    if (cleaned.toLowerCase().startsWith(prefix.toLowerCase())) return cleaned
    return `${prefix} ${cleaned}`
  }

  const detectedPlatform = resolveSourceWatermarkPlatform(config, info, sourceUrl)
  const previewPlatform = (isPlaceholder: boolean): SourceWatermarkPlatform | null => {
    if (detectedPlatform) return detectedPlatform
    if (isPlaceholder && (config.icon ?? DEFAULT_SOURCE_WATERMARK_ICON) === "auto") {
      return "youtube"
    }
    return null
  }

  if (config.format === "custom") {
    const customBody = cleanText(config.text, SOURCE_WATERMARK_TEXT_MAX)
    if (customBody) return { text: combine(customBody), isPlaceholder: false, platform: detectedPlatform }
    return { text: combine(placeholder.custom), isPlaceholder: true, platform: previewPlatform(true) }
  }

  const detected = resolveSourceWatermarkBody(config.format, info, sourceUrl)
  if (detected) {
    return { text: combine(detected), isPlaceholder: false, platform: detectedPlatform }
  }
  const fallbackLabel = config.format === "channel_name" ? placeholder.channelName : placeholder.channelUrl
  return { text: combine(fallbackLabel), isPlaceholder: true, platform: previewPlatform(true) }
}

export function prepareSourceWatermarkPayload(
  config: SourceWatermarkConfig | null,
  info: SourceChannelInfo | null | undefined,
  sourceUrl?: string,
): SourceWatermarkConfig | null {
  if (!config) return null
  const normalized = normalizeSourceWatermark(config, { stripResolved: true })
  if (!normalized) return null
  const detectedPlatform =
    normalized.icon === "auto"
      ? resolveSourceWatermarkPlatform({ icon: "auto" }, info, sourceUrl)
      : null
  if (normalized.format === "custom") {
    return detectedPlatform ? { ...normalized, resolvedPlatform: detectedPlatform } : normalized
  }
  const resolved = resolveSourceWatermarkBody(normalized.format, info, sourceUrl)
  return {
    ...normalized,
    ...(resolved ? { resolvedText: resolved } : {}),
    ...(detectedPlatform ? { resolvedPlatform: detectedPlatform } : {}),
  }
}
