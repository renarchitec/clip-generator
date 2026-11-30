import assert from 'node:assert/strict'
import { defaultSplit } from './split-screen.ts'
import {
  createPanelImageSource,
  effectivePanelImage,
  hasCompleteThreePanelImages,
  momentSearchQuery,
  panelImage,
  setPanelImage,
  threePanelDiscussionPrompt,
} from './panel-images.ts'

const three = { ...defaultSplit, enabled: true, layout: 'three_panel' as const }
const bottomFirst = setPanelImage(three, 'bottom', 'b', 'Bottom')
assert.equal(panelImage(bottomFirst, 'top'), undefined)
assert.equal(panelImage(bottomFirst, 'bottom')?.mediaId, 'b')
const complete = setPanelImage(bottomFirst, 'top', 'a', 'Top')
assert.deepEqual(complete.clips.map((c) => c.mediaId), ['a', 'b'])
assert.deepEqual(setPanelImage(complete, 'bottom', 'c', 'Replacement').clips.map((c) => c.mediaId), ['a', 'c'])
assert.equal(setPanelImage(defaultSplit, 'top', 'a', 'Top'), defaultSplit)

// Effective panel resolution prefers moment override over global defaults
assert.equal(effectivePanelImage(three, 'top'), null)
assert.deepEqual(effectivePanelImage(bottomFirst, 'bottom'), {
  mediaId: 'b',
  label: 'Bottom',
  isOverride: false,
})
assert.deepEqual(
  effectivePanelImage(bottomFirst, 'bottom', {
    bottom: createPanelImageSource('m-bot', 'Moment Bottom'),
  }),
  {
    mediaId: 'm-bot',
    label: 'Moment Bottom',
    isOverride: true,
  },
)

// Completeness checks across 0, 1, and 2 global defaults
assert.equal(hasCompleteThreePanelImages(three), false)
assert.equal(hasCompleteThreePanelImages(bottomFirst), false)
assert.equal(hasCompleteThreePanelImages(complete), true)
assert.equal(
  hasCompleteThreePanelImages(three, [
    {
      panelImages: {
        top: createPanelImageSource('m1-top', 'M1 Top'),
        bottom: createPanelImageSource('m1-bot', 'M1 Bot'),
      },
    },
  ]),
  true,
)
assert.equal(
  hasCompleteThreePanelImages(bottomFirst, [
    { panelImages: { top: createPanelImageSource('m1-top', 'M1 Top') } },
  ]),
  true,
)
assert.equal(
  hasCompleteThreePanelImages(bottomFirst, [
    { panelImages: { top: createPanelImageSource('m1-top', 'M1 Top') } },
    {},
  ]),
  false,
)

// Distinct prompts for top vs bottom panels and null when no cues overlap
const cues = [
  { start: 10, end: 15, text: 'Arsenal counter-attack down the right wing' },
  { start: 15, end: 22, text: 'Saka curls the shot into the far corner' },
]
const topPrompt = threePanelDiscussionPrompt(
  { start: 10, end: 22, title: 'Saka goal', reason: 'Crucial equalizer' },
  cues,
  'top',
)
const bottomPrompt = threePanelDiscussionPrompt(
  { start: 10, end: 22, title: 'Saka goal', reason: 'Crucial equalizer' },
  cues,
  'bottom',
)
assert.ok(topPrompt && bottomPrompt)
assert.notEqual(topPrompt, bottomPrompt)
assert.match(topPrompt, /top panel/i)
assert.match(bottomPrompt, /bottom panel/i)
assert.match(topPrompt, /Saka curls the shot/)
assert.equal(
  threePanelDiscussionPrompt({ start: 50, end: 60 }, cues, 'top'),
  null,
)

// momentSearchQuery derives a concise search query from title or overlapping cues
assert.equal(
  momentSearchQuery({ start: 10, end: 22, title: '🔥 Arsenal vs Chelsea 3-2!!' }, cues),
  'Arsenal vs Chelsea 3-2',
)
assert.equal(
  momentSearchQuery({ start: 10, end: 22 }, cues),
  'Arsenal counter-attack down the right wing Saka curls the shot',
)
assert.equal(momentSearchQuery({ start: 50, end: 60 }, cues), '')
