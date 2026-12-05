import { isObservedCount, type ClipPublicationSummary } from "@clipper/shared"
import { formatExactCount } from "@/lib/format-views"
import { useLanguage, useT } from "@/lib/i18n"

export function PublicationCounts({ publication }: { publication: ClipPublicationSummary }) {
  const t = useT()
  const { language } = useLanguage()
  const counts: ReadonlyArray<readonly [number | null | undefined, string]> = [
    [publication.viewCount, t.views],
    [publication.likeCount, t.likes],
    [publication.commentCount, t.comments],
    [publication.shareCount, t.shares],
    [publication.saveCount, t.saves],
  ]
  const observed = counts.filter((entry): entry is readonly [number, string] => isObservedCount(entry[0]))

  if (!observed.length) return <span>{t.statsPending}</span>

  return (
    <span className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
      {observed.map(([value, label], index) => (
        <span key={label} className="inline-flex items-baseline gap-1 whitespace-nowrap">
          {index > 0 && <span aria-hidden="true" className="mr-1">·</span>}
          <span className="font-mono tabular-nums">{formatExactCount(value, language)}</span>{label}
        </span>
      ))}
    </span>
  )
}
