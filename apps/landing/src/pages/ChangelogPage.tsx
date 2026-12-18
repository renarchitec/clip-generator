import { useEffect, useMemo, useRef, useState } from "react"
import { Link, useLocation } from "@tanstack/react-router"
import rawChangelog from "../../../../CHANGELOG.md?raw"
import { SITE_CONFIG } from "../data/site-config.ts"
import type { Locale } from "../data/translations.ts"
import { parseChangelog } from "../lib/changelog.ts"
import type { ChangelogRelease } from "../lib/changelog.ts"
import {
  DEFAULT_OG_IMAGE_URL,
  buildChangelogJsonLd,
  getChangelogOgImageAlt,
  usePageSeo,
} from "../lib/seo.ts"
import { useLandingSite } from "../lib/site-context.tsx"
import {
  CheckIcon,
  CopyIcon,
  ExternalLinkIcon,
  GithubIcon,
  JournalFrameIcon,
  StarIcon,
} from "../components/Icons.tsx"

interface ParsedChangelogState {
  releases: ChangelogRelease[]
  error: boolean
}

const PARSED_CHANGELOG: ParsedChangelogState = (() => {
  try {
    return { releases: parseChangelog(rawChangelog), error: false }
  } catch {
    return { releases: [], error: true }
  }
})()

function formatReleaseDate(isoDay: string, locale: Locale): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDay)
  if (!match) return isoDay
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])))
  return new Intl.DateTimeFormat(locale === "id" ? "id-ID" : "en-US", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  }).format(date)
}

function copyTextFallback(text: string): boolean {
  if (typeof document === "undefined") return false
  const textarea = document.createElement("textarea")
  textarea.value = text
  textarea.setAttribute("readonly", "")
  textarea.style.position = "fixed"
  textarea.style.opacity = "0"
  document.body.appendChild(textarea)
  textarea.select()
  let copied = false
  try {
    copied = document.execCommand("copy")
  } catch {
    copied = false
  }
  document.body.removeChild(textarea)
  return copied
}

export function ChangelogPage() {
  const { locale, copy, flags } = useLandingSite()
  const location = useLocation()
  const changelogCopy = copy.changelog
  const [copiedVersion, setCopiedVersion] = useState<string | null>(null)
  const copyTimerRef = useRef<number | null>(null)

  const jsonLd = useMemo(() => buildChangelogJsonLd(locale), [locale])

  usePageSeo({
    locale,
    title: changelogCopy.metaTitle,
    description: changelogCopy.metaDescription,
    canonicalUrl: `${SITE_CONFIG.siteUrl}/changelog`,
    ogType: "website",
    ogImage: DEFAULT_OG_IMAGE_URL,
    ogImageAlt: getChangelogOgImageAlt(locale),
    jsonLd,
  })

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current)
      }
    }
  }, [])

  useEffect(() => {
    const hash = (location.hash || window.location.hash).replace(/^#/, "").trim()
    if (!hash) return
    const target = document.getElementById(hash)
    if (!target) return
    const reduced =
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
    target.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "start" })
  }, [location.hash])

  const handleCopyVersionLink = async (version: string) => {
    const origin =
      typeof window !== "undefined" && window.location.origin
        ? window.location.origin
        : SITE_CONFIG.siteUrl
    const url = `${origin}/changelog#v${version}`

    let copied = false
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(url)
        copied = true
      } catch {
        copied = copyTextFallback(url)
      }
    } else {
      copied = copyTextFallback(url)
    }

    if (!copied) return

    setCopiedVersion(version)
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current)
    }
    copyTimerRef.current = window.setTimeout(() => {
      setCopiedVersion(null)
    }, 2200)
  }

  const { releases, error } = PARSED_CHANGELOG
  const releaseCountLabel =
    releases.length === 1
      ? changelogCopy.releasesCountSingular
      : changelogCopy.releasesCountPlural

  return (
    <main id="main-content" className="py-10 sm:py-14 lg:py-20">
      <div className="mx-auto max-w-[1080px] px-4 sm:px-6 lg:px-8">
        <header className="border-b border-[var(--border)] pb-8 sm:pb-10">
          <div className="flex flex-col justify-between gap-6 lg:flex-row lg:items-end">
            <div className="max-w-2xl">
              <p className="font-mono-spec text-xs font-medium uppercase tracking-[0.14em] text-[var(--accent)]">
                {changelogCopy.kicker}
              </p>
              <h1 className="font-display text-balance mt-3 text-[clamp(2rem,1.35rem+2.6vw,3.35rem)] font-semibold leading-[1.06] tracking-[-0.03em] text-[var(--ink)]">
                {changelogCopy.headingBefore}{" "}
                <em className="font-editorial font-normal italic text-[var(--accent)]">
                  {changelogCopy.headingAccent}
                </em>
              </h1>
              <p className="mt-4 max-w-2xl text-pretty text-base leading-relaxed text-[var(--ink-muted)] sm:text-[17px]">
                {changelogCopy.subheading}
              </p>

              {flags.selfHosted && (
                <a
                  href={SITE_CONFIG.repoUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  data-umami-event="cta_github_star_changelog"
                  className="inline-flex min-h-11 items-center gap-2 rounded-[6px] text-sm font-semibold text-[var(--ink-subtle)] underline underline-offset-4 hover:text-[var(--ink)] active:text-[var(--ink-muted)]"
                >
                  <StarIcon size={16} />
                  {copy.nav.githubStarLabel}
                </a>
              )}

              <div className="font-mono-spec mt-5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[var(--ink-muted)]">
                <span>dartclip.app/changelog</span>
                <span aria-hidden="true">·</span>
                <span>{locale.toUpperCase()}</span>
                {releases.length > 0 && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span>
                      {String(releases.length).padStart(2, "0")} {releaseCountLabel}
                    </span>
                  </>
                )}
              </div>
            </div>

            <div className="shrink-0">
              <a
                href={SITE_CONFIG.releasesUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-[10px] border border-[var(--border-ui)] bg-[var(--surface)] px-4 py-2 text-sm font-semibold text-[var(--ink)] shadow-[var(--card-shadow)] transition-colors hover:border-[var(--accent)] hover:bg-[var(--surface-2)] active:scale-[0.98]"
              >
                <GithubIcon size={16} />
                <span>{changelogCopy.allReleasesCta}</span>
                <ExternalLinkIcon size={13} className="text-[var(--ink-muted)]" />
              </a>
            </div>
          </div>
        </header>

        <span role="status" aria-live="polite" className="sr-only">
          {copiedVersion ? `${changelogCopy.copiedLinkLabel}: v${copiedVersion}` : ""}
        </span>

        <div className="mt-6 sm:mt-8">
          {error ? (
            <section
              role="alert"
              className="rounded-[16px] border border-[var(--border)] bg-[var(--surface)] p-6 shadow-[var(--card-shadow)] sm:p-10"
            >
              <div className="grid grid-cols-1 gap-6 sm:grid-cols-12 sm:items-start">
                <div className="flex items-center gap-3 sm:col-span-3 sm:flex-col sm:items-start">
                  <span className="inline-flex h-11 w-11 items-center justify-center rounded-[10px] border border-[var(--border-strong)] bg-[var(--stage)] text-[var(--ink)]">
                    <JournalFrameIcon size={20} />
                  </span>
                  <p className="font-mono-spec text-xs font-medium tracking-[0.14em] text-[var(--ink-muted)]">
                    LOG · ERR
                  </p>
                </div>

                <div className="sm:col-span-9">
                  <h2 className="font-display text-balance text-xl font-semibold text-[var(--ink)] sm:text-2xl">
                    {changelogCopy.errorTitle}
                  </h2>
                  <p className="mt-2.5 max-w-lg text-pretty text-sm leading-relaxed text-[var(--ink-muted)] sm:text-base">
                    {changelogCopy.errorBody}
                  </p>
                  <div className="mt-6 flex flex-col gap-3 sm:flex-row sm:items-center">
                    <a
                      href={SITE_CONFIG.releasesUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-[10px] bg-[var(--accent-solid)] px-5 py-2 text-sm font-semibold text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-hover)]"
                    >
                      <GithubIcon size={15} />
                      <span>{changelogCopy.errorCta}</span>
                    </a>
                    <Link
                      to="/"
                      className="inline-flex min-h-[44px] items-center justify-center rounded-[10px] border border-[var(--border-ui)] bg-[var(--surface-2)] px-5 py-2 text-sm font-semibold text-[var(--ink)] transition-colors hover:bg-[var(--bg)]"
                    >
                      {changelogCopy.homeCta}
                    </Link>
                  </div>
                </div>
              </div>
            </section>
          ) : releases.length === 0 ? (
            <section
              aria-labelledby="changelog-empty-heading"
              className="rounded-[16px] border border-[var(--border)] bg-[var(--surface)] p-6 shadow-[var(--card-shadow)] sm:p-10"
            >
              <div className="grid grid-cols-1 gap-6 sm:grid-cols-12 sm:items-start">
                <div className="flex items-center gap-3 sm:col-span-3 sm:flex-col sm:items-start">
                  <span className="inline-flex h-11 w-11 items-center justify-center rounded-[10px] border border-[var(--border-strong)] bg-[var(--stage)] text-[var(--ink)]">
                    <JournalFrameIcon size={20} />
                  </span>
                  <p className="font-mono-spec text-xs font-medium tracking-[0.14em] text-[var(--ink-muted)]">
                    LOG · 00
                  </p>
                </div>

                <div className="sm:col-span-9">
                  <h2
                    id="changelog-empty-heading"
                    className="font-display text-balance text-xl font-semibold text-[var(--ink)] sm:text-2xl"
                  >
                    {changelogCopy.emptyTitle}
                  </h2>
                  <p className="mt-2.5 max-w-lg text-pretty text-sm leading-relaxed text-[var(--ink-muted)] sm:text-base">
                    {changelogCopy.emptyBody}
                  </p>
                  <div className="mt-6 flex flex-col gap-3 sm:flex-row sm:items-center">
                    <a
                      href={SITE_CONFIG.releasesUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-[10px] bg-[var(--accent-solid)] px-5 py-2 text-sm font-semibold text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-hover)]"
                    >
                      <GithubIcon size={15} />
                      <span>{changelogCopy.emptyCta}</span>
                    </a>
                    <Link
                      to="/"
                      className="inline-flex min-h-[44px] items-center justify-center rounded-[10px] border border-[var(--border-ui)] bg-[var(--surface-2)] px-5 py-2 text-sm font-semibold text-[var(--ink)] transition-colors hover:bg-[var(--bg)]"
                    >
                      {changelogCopy.homeCta}
                    </Link>
                  </div>
                </div>
              </div>
            </section>
          ) : (
            <ol className="divide-y divide-[var(--border)]">
              {releases.map((release, index) => {
                const isLatest = index === 0
                const isCopied = copiedVersion === release.version
                const releaseUrl = `${SITE_CONFIG.repoUrl}/releases/tag/${encodeURIComponent(release.tag)}`
                const copyTooltip = isCopied
                  ? changelogCopy.copiedLinkLabel
                  : `${changelogCopy.copyLinkLabel} (v${release.version})`
                const githubTooltip = `${changelogCopy.githubReleaseTooltip} · ${release.tag}`

                return (
                  <li
                    key={release.version}
                    id={`v${release.version}`}
                    className="scroll-mt-20 py-8 first:pt-4 sm:py-10 sm:first:pt-6"
                  >
                    <article
                      aria-labelledby={`release-v${release.version}`}
                      className="grid grid-cols-1 gap-5 lg:grid-cols-12 lg:gap-10"
                    >
                      <div className="min-w-0 lg:sticky lg:top-20 lg:col-span-4 lg:self-start">
                        <div className="flex flex-wrap items-center gap-2.5">
                          <h2
                            id={`release-v${release.version}`}
                            className="font-display text-2xl font-semibold leading-tight tracking-[-0.03em] text-[var(--ink)] sm:text-[28px]"
                          >
                            v{release.version}
                          </h2>
                          {isLatest && (
                            <span className="font-mono-spec rounded-[6px] bg-[var(--accent-solid)] px-2 py-0.5 text-[11px] font-semibold text-[var(--accent-ink)]">
                              {changelogCopy.latestBadge}
                            </span>
                          )}
                        </div>

                        <div className="font-mono-spec mt-2 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-[var(--ink-muted)]">
                          <time dateTime={release.date}>
                            {formatReleaseDate(release.date, locale)}
                          </time>
                          <span aria-hidden="true">·</span>
                          <span>{release.tag}</span>
                        </div>

                        <div className="mt-4 flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => void handleCopyVersionLink(release.version)}
                            aria-label={copyTooltip}
                            title={copyTooltip}
                            data-tooltip={copyTooltip}
                            className="icon-tooltip icon-tooltip-start inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-[8px] border border-[var(--border-ui)] bg-[var(--surface)] text-[var(--ink-subtle)] transition-colors hover:border-[var(--accent)] hover:bg-[var(--surface-2)] hover:text-[var(--ink)] active:scale-[0.96] sm:min-h-[36px] sm:min-w-[36px]"
                          >
                            {isCopied ? <CheckIcon size={15} /> : <CopyIcon size={15} />}
                          </button>

                          <a
                            href={releaseUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            aria-label={`${changelogCopy.githubReleaseLabel} (${release.tag})`}
                            title={githubTooltip}
                            data-tooltip={githubTooltip}
                            className="icon-tooltip icon-tooltip-start inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-[8px] border border-[var(--border-ui)] bg-[var(--surface)] text-[var(--ink-subtle)] transition-colors hover:border-[var(--accent)] hover:bg-[var(--surface-2)] hover:text-[var(--ink)] active:scale-[0.96] sm:min-h-[36px] sm:min-w-[36px]"
                          >
                            <GithubIcon size={16} />
                          </a>
                        </div>
                      </div>

                      <div className="min-w-0 lg:col-span-8">
                        <div className="rounded-[12px] border border-[var(--border)] bg-[var(--surface)] p-5 shadow-[var(--card-shadow)] sm:p-7">
                          <div className="space-y-7">
                            {release.groups.map((group) => {
                              const groupId = `v${release.version}-${group.category.toLowerCase().replace(/\s+/g, "-")}`
                              return (
                                <section key={group.category} aria-labelledby={groupId}>
                                  <div className="flex items-center justify-between gap-3 border-b border-[var(--border)] pb-2.5">
                                    <h3
                                      id={groupId}
                                      className="font-mono-spec text-xs font-semibold uppercase tracking-[0.1em] text-[var(--ink)]"
                                    >
                                      {changelogCopy.categories[group.category]}
                                    </h3>
                                    <span className="font-mono-spec text-xs text-[var(--ink-muted)]">
                                      {String(group.items.length).padStart(2, "0")}
                                    </span>
                                  </div>

                                  <ul className="mt-3.5 space-y-3">
                                    {group.items.map((item, itemIdx) => {
                                      const useEnglishFallback = locale === "id" && !item.id
                                      const bulletText =
                                        locale === "id" ? (item.id ?? item.en) : item.en
                                      return (
                                        <li
                                          key={`${group.category}-${itemIdx}`}
                                          className="flex items-start gap-3 text-pretty text-sm leading-relaxed text-[var(--ink-subtle)] sm:text-[15px]"
                                        >
                                          <span
                                            aria-hidden="true"
                                            className="mt-[0.58em] h-1.5 w-1.5 shrink-0 rounded-[2px] bg-[var(--accent)]"
                                          />
                                          <span
                                            lang={useEnglishFallback ? "en" : undefined}
                                            className="min-w-0 flex-1 break-words"
                                          >
                                            {bulletText}
                                          </span>
                                        </li>
                                      )
                                    })}
                                  </ul>
                                </section>
                              )
                            })}
                          </div>
                        </div>
                      </div>
                    </article>
                  </li>
                )
              })}
            </ol>
          )}
        </div>
      </div>
    </main>
  )
}
