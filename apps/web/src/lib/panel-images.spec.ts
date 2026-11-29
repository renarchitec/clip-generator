import assert from 'node:assert/strict'
import {defaultSplit} from './split-screen.ts'
import {panelImage,setPanelImage} from './panel-images.ts'

const three = {...defaultSplit, enabled:true, layout:'three_panel' as const}
const bottomFirst = setPanelImage(three, 'bottom', 'b', 'Bottom')
assert.equal(panelImage(bottomFirst, 'top'), undefined)
assert.equal(panelImage(bottomFirst, 'bottom')?.mediaId, 'b')
const complete = setPanelImage(bottomFirst, 'top', 'a', 'Top')
assert.deepEqual(complete.clips.map(c=>c.mediaId), ['a','b'])
assert.deepEqual(setPanelImage(complete,'bottom','c','Replacement').clips.map(c=>c.mediaId), ['a','c'])
assert.equal(setPanelImage(defaultSplit,'top','a','Top'),defaultSplit)
