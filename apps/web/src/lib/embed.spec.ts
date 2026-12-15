import assert from "node:assert/strict"
import { getDesktopYouTubeReviewUrl, getVideoEmbed, getYouTubeThumbnail, getYouTubeTimestampUrl, getYouTubeVideoId } from "./embed.ts"

assert.equal(getVideoEmbed("https://youtu.be/dQw4w9WgXcQ")?.src, "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ")
assert.equal(getVideoEmbed("https://m.youtube.com/shorts/dQw4w9WgXcQ")?.src, "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ")
assert.equal(getVideoEmbed("https://www.tiktok.com/@maker/video/123456789")?.src, "https://www.tiktok.com/player/v1/123456789")
assert.equal(getVideoEmbed("https://www.instagram.com/reel/AbCdEf/")?.src, "https://www.instagram.com/p/AbCdEf/embed")
assert.equal(getVideoEmbed("https://example.com/video"), null)
assert.equal(getVideoEmbed(""), null)
const thumbnail = "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg"
assert.equal(getYouTubeThumbnail(" https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=30 "), thumbnail)
assert.equal(getYouTubeThumbnail("http://youtu.be/dQw4w9WgXcQ"), thumbnail)
assert.equal(getYouTubeThumbnail("https://m.youtube.com/shorts/dQw4w9WgXcQ"), thumbnail)
assert.equal(getYouTubeThumbnail("https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ"), thumbnail)
assert.equal(getYouTubeThumbnail("https://youtube.com.example.org/watch?v=dQw4w9WgXcQ"), null)
assert.equal(getYouTubeThumbnail("https://youtube.com/watch?v=dQw4w9WgXc%2F"), null)
assert.equal(getYouTubeThumbnail("ftp://youtu.be/dQw4w9WgXcQ"), null)
assert.equal(getYouTubeThumbnail("Merged clips"), null)
const id = "dQw4w9WgXcQ"
for (const url of [
  `http://youtu.be/${id}?t=22`, `https://www.youtube.com/watch?v=${id}&t=5`,
  `https://m.youtube.com/shorts/${id}/`, `https://youtube.com/embed/${id}`,
  `https://m.youtube.com/live/${id}?si=test`, `https://www.youtube-nocookie.com/embed/${id}`,
]) assert.equal(getYouTubeVideoId(url), id)
for (const url of [
  `https://youtube.com.example.com/watch?v=${id}`, `https://notyoutube.com/watch?v=${id}`,
  `https://youtube.com@evil.test/watch?v=${id}`, `https://evil.test@youtu.be/${id}`,
  `ftp://youtu.be/${id}`, `javascript://youtube.com/watch?v=${id}`, `//youtu.be/${id}`,
  `https://youtu.be/${id}/extra`, `https://youtube.com/watch?v=${id}0`,
]) {
  assert.equal(getYouTubeVideoId(url), null)
  assert.equal(getVideoEmbed(url), null)
}
assert.equal(getYouTubeTimestampUrl(id, 12.999), `https://youtu.be/${id}?t=12`)
assert.equal(getYouTubeTimestampUrl(id, -1), `https://youtu.be/${id}?t=0`)
for (const host of ["127.0.0.1", "[::1]", "localhost"]) {
  Object.assign(globalThis, { window: { __DARTCLIP_DESKTOP__: { apiBaseUrl: `http://${host}:8123/api/` } } })
  const src = `http://localhost:8123/api/system/embed/youtube/${id}`
  assert.equal(getVideoEmbed(`https://youtu.be/${id}`)?.src, src)
  assert.equal(getDesktopYouTubeReviewUrl(id, "Abcdef-_"), `${src}?mode=review&nonce=Abcdef-_`)
  assert.equal(getDesktopYouTubeReviewUrl(id, "invalid&nonce"), null)
}
Reflect.deleteProperty(globalThis, "window")
console.log("embed URL self-check passed")
