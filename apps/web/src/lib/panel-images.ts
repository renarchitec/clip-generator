import type {
  SplitScreenConfig,
  ThreePanelImageSource,
  ThreePanelImages,
} from './split-screen.ts'
import { attachReviewImage } from './review-image.ts'

export type PanelSide = 'top' | 'bottom'

export function panelImage(split: SplitScreenConfig, side: PanelSide) {
  const byId = split.clips.find((c) => c.id === `panel-${side}`)
  if (byId) return byId
  if (split.clips.length === 2) return split.clips[side === 'top' ? 0 : 1]
  return undefined
}

export function setPanelImage(
  split: SplitScreenConfig,
  side: PanelSide,
  mediaId: string,
  label: string,
) {
  if (!split.enabled || split.layout !== 'three_panel') return split
  const otherSide = side === 'top' ? 'bottom' : 'top'
  const other = panelImage(split, otherSide)
  const image = attachReviewImage(
    { ...split, clips: [] },
    `panel-${side}`,
    mediaId,
    label,
  ).clips[0]
  return {
    ...split,
    clips: !other ? [image] : side === 'top' ? [image, other] : [other, image],
  }
}

export function createPanelImageSource(
  mediaId: string,
  label?: string,
): ThreePanelImageSource {
  const trimmed = label?.trim()
  return {
    kind: 'upload',
    mediaType: 'image',
    mediaId,
    ...(trimmed ? { label: trimmed.slice(0, 120) } : {}),
  }
}

export function effectivePanelImage(
  split: SplitScreenConfig,
  side: PanelSide,
  override?: ThreePanelImages,
): { mediaId: string; label?: string; isOverride: boolean } | null {
  const momentOverride = override?.[side]
  if (momentOverride?.mediaId) {
    return {
      mediaId: momentOverride.mediaId,
      label: momentOverride.label,
      isOverride: true,
    }
  }
  const fallback = panelImage(split, side)
  if (fallback?.mediaId) {
    return {
      mediaId: fallback.mediaId,
      label: fallback.label,
      isOverride: false,
    }
  }
  return null
}

export function hasCompleteThreePanelImages(
  split: SplitScreenConfig,
  ranges: ReadonlyArray<{ panelImages?: ThreePanelImages }> = [],
): boolean {
  if (!split.enabled || split.layout !== 'three_panel') return true
  if (!ranges.length) {
    return Boolean(
      effectivePanelImage(split, 'top') && effectivePanelImage(split, 'bottom'),
    )
  }
  return ranges.every((range) =>
    Boolean(
      effectivePanelImage(split, 'top', range.panelImages) &&
        effectivePanelImage(split, 'bottom', range.panelImages),
    ),
  )
}

export function threePanelDiscussionPrompt(
  moment: { start: number; end: number; title?: string; reason?: string },
  cues: ReadonlyArray<{ start: number; end: number; text: string }>,
  side: PanelSide,
): string | null {
  const clean = (s: string) => s.replace(/\s+/g, ' ').trim()
  const lines = cues
    .filter((c) => c.start < moment.end && c.end > moment.start)
    .map((c) => clean(c.text))
    .filter(Boolean)
  if (!lines.length || moment.end <= moment.start) return null
  const text = lines.join(' ')
  const excerpt =
    text.length <= 900
      ? text
      : [
          text.slice(0, 300),
          text.slice(
            Math.floor(text.length / 2) - 150,
            Math.floor(text.length / 2) + 150,
          ),
          text.slice(-300),
        ].join(' … ')
  const angle =
    side === 'top'
      ? 'Wide establishing illustrative still for the top panel depicting the main subject or scene of this moment, without text or collage.'
      : 'Dynamic close-up or complementary visual detail for the bottom panel illustrating a secondary angle or reaction from this moment, without text or collage.'
  const contextParts = [
    moment.title ? clean(moment.title).slice(0, 80) : '',
    moment.reason ? clean(moment.reason).slice(0, 120) : '',
  ].filter(Boolean)
  return contextParts.length
    ? `${angle} Discussion: ${excerpt}\nContext: ${contextParts.join('. ')}`
    : `${angle} Discussion: ${excerpt}`
}

export function momentSearchQuery(
  moment: { start: number; end: number; title?: string },
  cues: ReadonlyArray<{ start: number; end: number; text: string }> = [],
): string {
  const clean = (s: string) =>
    s
      .replace(/[^\p{L}\p{N}\s'-]+/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim()
  const title = moment.title ? clean(moment.title) : ''
  if (title) return title.slice(0, 80)
  const text = cues
    .filter((c) => c.start < moment.end && c.end > moment.start)
    .map((c) => clean(c.text))
    .filter(Boolean)
    .join(' ')
  if (!text) return ''
  return text.split(/\s+/).slice(0, 10).join(' ').slice(0, 80)
}
