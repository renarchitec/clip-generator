import type { SplitScreenConfig } from './split-screen'
import { attachReviewImage } from './review-image.ts'

export type PanelSide = 'top' | 'bottom'
export function panelImage(split: SplitScreenConfig, side: PanelSide) {
  if (split.clips.length === 2) return split.clips[side === 'top' ? 0 : 1]
  return split.clips.find(c => c.id === `panel-${side}`)
}
export function setPanelImage(split: SplitScreenConfig, side: PanelSide, mediaId: string, label: string) {
  if (!split.enabled || split.layout !== 'three_panel') return split
  const otherSide = side === 'top' ? 'bottom' : 'top'
  const other = panelImage(split, otherSide)
  const image = attachReviewImage({...split, clips: []}, `panel-${side}`, mediaId, label).clips[0]
  return {...split, clips: !other ? [image] : side === 'top' ? [image, other] : [other, image]}
}
