import assert from "node:assert/strict"
import test from "node:test"
import {
  DEFAULT_SOURCE_WATERMARK,
  formatCleanChannelUrl,
  formatSourceWatermarkText,
  normalizeSourceWatermark,
  parseSourceUrlFallback,
  prepareSourceWatermarkPayload,
  resolveSourceWatermarkPreviewText,
} from "./source-watermark.ts"

test("normalizeSourceWatermark clamps bounds and strips resolvedText when requested", () => {
  const normalized = normalizeSourceWatermark(
    {
      prefix: "  Credit:  ",
      format: "channel_url",
      text: "ignored for non-custom",
      resolvedText: "youtube.com/@MrBeast",
      x: 1.5,
      y: -0.2,
      fontSize: 99,
      opacity: 0.05,
      style: "pill_light",
    },
    { stripResolved: true },
  )

  assert.deepEqual(normalized, {
    prefix: "Credit:",
    format: "channel_url",
    text: null,
    x: 1,
    y: 0,
    fontSize: 56,
    opacity: 0.2,
    style: "pill_light",
  })
})

test("formatCleanChannelUrl strips scheme, www, and trailing slash", () => {
  assert.equal(formatCleanChannelUrl("https://www.youtube.com/@MrBeast/"), "youtube.com/@MrBeast")
  assert.equal(formatCleanChannelUrl("https://m.tiktok.com/@creator"), "tiktok.com/@creator")
  assert.equal(formatCleanChannelUrl("javascript:alert(1)"), null)
})

test("parseSourceUrlFallback detects handles across major platforms", () => {
  const yt = parseSourceUrlFallback("https://www.youtube.com/@Fireship/videos")
  assert.equal(yt.platform, "youtube")
  assert.equal(yt.displayUrl, "youtube.com/@Fireship")
  assert.equal(yt.channelName, "@Fireship")

  const tt = parseSourceUrlFallback("https://www.tiktok.com/@khaby.lame/video/123456")
  assert.equal(tt.platform, "tiktok")
  assert.equal(tt.displayUrl, "tiktok.com/@khaby.lame")
  assert.equal(tt.channelName, "@khaby.lame")

  const tw = parseSourceUrlFallback("https://www.twitch.tv/shroud")
  assert.equal(tw.platform, "twitch")
  assert.equal(tw.displayUrl, "twitch.tv/shroud")
  assert.equal(tw.channelName, "shroud")

  const ytWatch = parseSourceUrlFallback("https://www.youtube.com/watch?v=dQw4w9WgXcQ")
  assert.equal(ytWatch.platform, "youtube")
  assert.equal(ytWatch.displayUrl, null)
})

test("resolveSourceWatermarkPreviewText prioritizes API info, then URL fallback, then placeholder", () => {
  const placeholder = {
    channelUrl: "youtube.com/@channel",
    channelName: "Channel Name",
    custom: "youtube.com/@yourchannel",
  }

  const fromApi = resolveSourceWatermarkPreviewText(
    DEFAULT_SOURCE_WATERMARK,
    {
      channelName: "Fireship",
      channelUrl: "https://www.youtube.com/@Fireship",
      displayUrl: "youtube.com/@Fireship",
      platform: "youtube",
      title: "JS in 100s",
    },
    "https://www.youtube.com/watch?v=abc",
    placeholder,
  )
  assert.deepEqual(fromApi, { text: "Source: youtube.com/@Fireship", isPlaceholder: false })

  const fromFallback = resolveSourceWatermarkPreviewText(
    DEFAULT_SOURCE_WATERMARK,
    undefined,
    "https://www.tiktok.com/@creator/video/99",
    placeholder,
  )
  assert.deepEqual(fromFallback, { text: "Source: tiktok.com/@creator", isPlaceholder: false })

  const fromPlaceholder = resolveSourceWatermarkPreviewText(
    DEFAULT_SOURCE_WATERMARK,
    undefined,
    "https://www.youtube.com/watch?v=abc",
    placeholder,
  )
  assert.deepEqual(fromPlaceholder, { text: "Source: youtube.com/@channel", isPlaceholder: true })

  const custom = resolveSourceWatermarkPreviewText(
    { ...DEFAULT_SOURCE_WATERMARK, format: "custom", prefix: "SC:", text: "yt.be/custom" },
    undefined,
    "",
    placeholder,
  )
  assert.deepEqual(custom, { text: "SC: yt.be/custom", isPlaceholder: false })
})

test("prepareSourceWatermarkPayload attaches resolvedText when available and omits it otherwise", () => {
  const withInfo = prepareSourceWatermarkPayload(
    DEFAULT_SOURCE_WATERMARK,
    {
      channelName: "MrBeast",
      channelUrl: "https://www.youtube.com/@MrBeast",
      displayUrl: "youtube.com/@MrBeast",
      platform: "youtube",
      title: null,
    },
    "https://www.youtube.com/watch?v=123",
  )
  assert.equal(withInfo?.resolvedText, "youtube.com/@MrBeast")

  const withoutInfo = prepareSourceWatermarkPayload(
    DEFAULT_SOURCE_WATERMARK,
    undefined,
    "https://www.youtube.com/watch?v=123",
  )
  assert.equal(withoutInfo?.resolvedText, undefined)

  assert.equal(
    formatSourceWatermarkText({ prefix: "Source:", format: "channel_url", resolvedText: "youtube.com/@MrBeast" }),
    "Source: youtube.com/@MrBeast",
  )
})
