import assert from 'node:assert/strict'
import {
  discussionPrompt,
  reviewImageId,
  attachReviewImage,
  imageSegment,
  isValidClipSource,
  nextReviewClipId,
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
console.log('review-image self-check passed')
