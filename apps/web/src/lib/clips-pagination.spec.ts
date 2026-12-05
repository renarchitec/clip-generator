import assert from "node:assert/strict"
import test from "node:test"
import { parseClipSort, rankClips, summarizeClipEngagement, type ClipPublicationSummary } from "@clipper/shared"
import { clipsPageRange, collectClipPages, parseClipsPageParam, resolvePageJump } from "./clips-pagination.ts"

test("parseClipsPageParam normalizes valid pages and omits page 1 / invalid values", () => {
  assert.equal(parseClipsPageParam(undefined), undefined)
  assert.equal(parseClipsPageParam(""), undefined)
  assert.equal(parseClipsPageParam("0"), undefined)
  assert.equal(parseClipsPageParam("1"), undefined)
  assert.equal(parseClipsPageParam("-3"), undefined)
  assert.equal(parseClipsPageParam("abc"), undefined)
  assert.equal(parseClipsPageParam("2"), 2)
  assert.equal(parseClipsPageParam(" 12 "), 12)
  assert.equal(parseClipsPageParam(5), 5)
})

test("resolvePageJump parses numeric input and clamps to 1..totalPages", () => {
  assert.equal(resolvePageJump("", 5), null)
  assert.equal(resolvePageJump("abc", 5), null)
  assert.equal(resolvePageJump("0", 5), 1)
  assert.equal(resolvePageJump("3", 5), 3)
  assert.equal(resolvePageJump("99", 5), 5)
  assert.equal(resolvePageJump(" 2 ", 1), 1)
})

test("clipsPageRange computes inclusive 1-based bounds", () => {
  assert.deepEqual(clipsPageRange(1, 24, 0), { from: 0, to: 0 })
  assert.deepEqual(clipsPageRange(1, 24, 10), { from: 1, to: 10 })
  assert.deepEqual(clipsPageRange(2, 24, 55), { from: 25, to: 48 })
  assert.deepEqual(clipsPageRange(3, 24, 55), { from: 49, to: 55 })
})

const published = (values: Partial<ClipPublicationSummary>): ClipPublicationSummary => ({
  platform: "instagram", status: "published", externalUrl: null, ...values,
})

test("rates use each publication's own positive views and every observed numerator", () => {
  const summary = summarizeClipEngagement([
    published({ viewCount: 1_000, commentCount: 20, likeCount: 50, saveCount: 0, shareCount: 0 }),
    published({ viewCount: 3_000, commentCount: 20, likeCount: 130, saveCount: 16, shareCount: 4 }),
    published({ viewCount: 10_000, commentCount: null, likeCount: 400, saveCount: null, shareCount: 400 }),
    published({ viewCount: null, commentCount: 80, likeCount: 20, saveCount: 350, shareCount: 20 }),
    published({ viewCount: 0, commentCount: 80, likeCount: 20, saveCount: 360, shareCount: 20 }),
    published({ viewCount: 2_000, commentCount: 0, likeCount: 20, saveCount: null, shareCount: 40 }),
    published({ viewCount: 500_000, commentCount: 9999, status: "uploading" }),
  ])
  assert.equal(summary.totalViews, 16_000)
  assert.equal(summary.commentRate, 1000 * 40 / 6000)
  assert.equal(summary.shareSaveRate, 5)
  assert.equal(summary.engagementRate, 60)

  const unmatched = summarizeClipEngagement([published({ viewCount: 1000 }), published({ commentCount: 5 })])
  assert.equal(unmatched.commentRate, null)
  assert.equal(unmatched.engagementRate, null)
  const zero = summarizeClipEngagement([published({ viewCount: 5, likeCount: 0, commentCount: 0, shareCount: 0, saveCount: 0 })])
  assert.equal(zero.commentRate, 0)
  assert.equal(zero.shareSaveRate, 0)
  assert.equal(zero.engagementRate, 0)
})

test("desktop collects the filtered pages before ranking, preserving newest ties and putting missing values last", async () => {
  const missing = { id: "no-sync" }
  const zero = { id: "observed-zero", publications: [published({ viewCount: 5000, commentCount: 0, shareCount: 0, saveCount: 0 })] }
  const equalNewer = { id: "newer-tie", publications: [published({ viewCount: 100, commentCount: 2, shareCount: 5, saveCount: 0 })] }
  const equalOlder = { id: "older-tie", publications: [published({ viewCount: 200, commentCount: 4, shareCount: 1, saveCount: null })] }
  const best = { id: "best-share", publications: [published({ viewCount: 100, commentCount: 1, shareCount: 3, saveCount: 3 })] }
  const flat = await collectClipPages<{ id: string; publications?: ClipPublicationSummary[] }>(async (page) => ({ page, totalPages: 2, items: page === 1
    ? [missing, zero, equalNewer] : [equalNewer, equalOlder, best] }))
  const rank = (sort: unknown) => rankClips(flat, parseClipSort(sort), (clip) => clip.publications).map(({ id }) => id)
  assert.deepEqual(rank("newest"), [missing.id, zero.id, equalNewer.id, equalOlder.id, best.id])
  assert.deepEqual(rank("views"), [zero.id, equalOlder.id, equalNewer.id, best.id, missing.id])
  assert.deepEqual(rank("comment-rate"), [equalNewer.id, equalOlder.id, best.id, zero.id, missing.id])
  assert.deepEqual(rank("share-save-rate"), [best.id, equalNewer.id, zero.id, missing.id, equalOlder.id])
  assert.deepEqual(rank("bogus"), rank("newest"))
})
