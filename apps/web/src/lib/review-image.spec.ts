import assert from 'node:assert/strict'
import {
  discussionPrompt,
  reviewImageId,
  attachReviewImage,
  imageSegment,
  createSplitClipId,
  isValidClipSource,
  mergeClipSource,
  nextReviewClipId,
  pruneSplitTimeline,
  upsertReviewClip,
  removeReviewClip,
  appendClipToTimeline,
  removeClipFromTimeline,
} from './review-image.ts'
import { defaultSplit } from './split-screen.ts'

const clip={start:10,end:20,title:'Comets',reason:'Explains the tail'}
const cues=[{start:8,end:10,text:'unrelated before'},{start:9,end:11,text:'dust'},{start:18,end:22,text:'sunlight'},{start:20,end:23,text:'unrelated after'}]
const prompt=discussionPrompt(clip,cues)!
assert.match(prompt,/dust sunlight/); assert.match(prompt,/Comets/); assert.doesNotMatch(prompt,/unrelated/)
assert.equal(discussionPrompt(clip,[cues[0],cues[3]]),null)
assert.equal(discussionPrompt(clip,[{start:11,end:12,text:'  '}]),null)
assert.ok(discussionPrompt(clip,[{start:10,end:20,text:'topic '.repeat(3000)}])!.length<1300)
const key=reviewImageId('p',clip)
const one=attachReviewImage(defaultSplit,key,'asset','Comets')
assert.deepEqual(imageSegment(key,clip),[{clipId:key,atStart:0,atEnd:10}])
assert.equal(attachReviewImage(one,key,'duplicate','Comets'),one)
const restored=JSON.parse(JSON.stringify(one))
assert.equal(attachReviewImage(restored,key,'duplicate','Comets'),restored)
assert.deepEqual(attachReviewImage(one,'another','asset2','Moon').clips.map(x=>x.mediaId),['asset','asset2'])

// Per-review clip helpers
assert.equal(isValidClipSource({ kind: 'url', url: 'https://youtu.be/abc' }), true)
assert.equal(isValidClipSource({ kind: 'url', url: '' }), false)
assert.equal(isValidClipSource({ kind: 'upload', mediaId: 'm1' }), true)
assert.equal(isValidClipSource({ kind: 'upload' }), false)
assert.equal(isValidClipSource({ kind: 'clip', clipId: 'c1' }), true)
assert.equal(isValidClipSource({ kind: 'clip' }), false)

assert.equal(nextReviewClipId([]), 'r1')
assert.equal(nextReviewClipId([{ id: 'r1', kind: 'upload', mediaId: 'm1', label: 'A' }]), 'r2')
const idA = createSplitClipId()
const idB = createSplitClipId()
assert.ok(idA.length > 0 && idB.length > 0 && idA !== idB)

const withReviewClip = upsertReviewClip(defaultSplit, { id: 'r1', kind: 'upload', mediaId: 'm1', label: '  Clip A  ' })
assert.equal(withReviewClip.clips.length, 1)
assert.equal(withReviewClip.clips[0].label, 'Clip A')
const updatedClip = upsertReviewClip(withReviewClip, { id: 'r1', kind: 'upload', mediaId: 'm2', label: 'Clip B' })
assert.equal(updatedClip.clips.length, 1)
assert.equal(updatedClip.clips[0].mediaId, 'm2')
const afterRemove = removeReviewClip(updatedClip, 'r1')
assert.equal(afterRemove.clips.length, 0)

// Timeline append/remove
const tl1 = appendClipToTimeline([], 'r1', 20)
assert.deepEqual(tl1, [{ clipId: 'r1', atStart: 0, atEnd: 20 }])
const tl2 = appendClipToTimeline(tl1, 'r2', 20)
assert.deepEqual(tl2, [
  { clipId: 'r1', atStart: 0, atEnd: 10 },
  { clipId: 'r2', atStart: 10, atEnd: 20 },
])
const tlGap = appendClipToTimeline([{ clipId: 'r1', atStart: 0, atEnd: 8 }], 'r2', 20)
assert.deepEqual(tlGap, [
  { clipId: 'r1', atStart: 0, atEnd: 8 },
  { clipId: 'r2', atStart: 8, atEnd: 20 },
])
assert.deepEqual(removeClipFromTimeline(tl2, 'r1'), [{ clipId: 'r2', atStart: 10, atEnd: 20 }])

// mergeClipSource clears stale fields across kind switches and respects keepLabel
const uploadedImage = {
  id: 'b1',
  kind: 'upload' as const,
  mediaId: 'img-1',
  mediaType: 'image' as const,
  filePath: 'media/img-1.png',
  label: 'Stadium photo',
  durationSec: 0,
  description: 'Wide shot',
}
const switchedToUrl = mergeClipSource(uploadedImage, { kind: 'url' })
assert.deepEqual(switchedToUrl, { id: 'b1', kind: 'url', label: '' })
assert.equal('mediaId' in switchedToUrl, false)
assert.equal('mediaType' in switchedToUrl, false)
assert.equal('filePath' in switchedToUrl, false)
assert.equal('description' in switchedToUrl, false)

const typedUrl = mergeClipSource(
  { id: 'b1', kind: 'url', label: 'Match highlight' },
  { kind: 'url', url: 'https://youtu.be/abc' },
)
assert.deepEqual(typedUrl, {
  id: 'b1',
  kind: 'url',
  url: 'https://youtu.be/abc',
  label: 'Match highlight',
})

const withMomentTrim = mergeClipSource(typedUrl, {
  ...typedUrl,
  startSec: 12,
  endSec: 28,
})
assert.deepEqual(withMomentTrim, {
  id: 'b1',
  kind: 'url',
  url: 'https://youtu.be/abc',
  label: 'Match highlight',
  startSec: 12,
  endSec: 28,
})

const replacedWithUploadKeepLabel = mergeClipSource(
  withMomentTrim,
  { kind: 'upload', mediaId: 'vid-2', mediaType: 'video', label: 'raw.mp4', durationSec: 40 },
  { keepLabel: true },
)
assert.deepEqual(replacedWithUploadKeepLabel, {
  id: 'b1',
  kind: 'upload',
  mediaId: 'vid-2',
  mediaType: 'video',
  label: 'Match highlight',
  durationSec: 40,
})
assert.equal('url' in replacedWithUploadKeepLabel, false)
assert.equal('startSec' in replacedWithUploadKeepLabel, false)

const replacedWithClipFreshLabel = mergeClipSource(replacedWithUploadKeepLabel, {
  kind: 'clip',
  clipId: 'c-99',
  label: 'Goal replay',
  durationSec: 18,
})
assert.deepEqual(replacedWithClipFreshLabel, {
  id: 'b1',
  kind: 'clip',
  clipId: 'c-99',
  label: 'Goal replay',
  durationSec: 18,
})
assert.equal('mediaId' in replacedWithClipFreshLabel, false)
assert.equal('mediaType' in replacedWithClipFreshLabel, false)

// pruneSplitTimeline strips segments referencing deleted clip IDs
assert.deepEqual(
  pruneSplitTimeline(
    [
      { clipId: 'b1', atStart: 0, atEnd: 10 },
      { clipId: 'b2', atStart: 10, atEnd: 20 },
    ],
    [{ id: 'b2' }],
  ),
  [{ clipId: 'b2', atStart: 10, atEnd: 20 }],
)
assert.deepEqual(pruneSplitTimeline(undefined, [{ id: 'b1' }]), [])
console.log('review-image self-check passed')
