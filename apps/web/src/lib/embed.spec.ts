import assert from "node:assert/strict"
import { getVideoEmbed, getYouTubeThumbnail } from "./embed.ts"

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
console.log("embed URL self-check passed")
