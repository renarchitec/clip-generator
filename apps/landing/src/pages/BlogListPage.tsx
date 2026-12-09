import { useEffect, useMemo, useState } from "react"
import type { FormEvent, KeyboardEvent } from "react"
import { Link, useNavigate, useSearch } from "@tanstack/react-router"
import { useQuery } from "@tanstack/react-query"
import { SITE_CONFIG } from "../data/site-config.ts"
import type { LandingCopy, Locale } from "../data/translations.ts"
import {
  BLOG_PAGE_LIMIT,
  fetchDartClipPosts,
  fetchDartClipTaxonomies,
  getPostReadingMinutes,
  resolveMediaAsset,
  validateBlogSearch,
} from "../lib/cms.ts"
import type { BlogSearchParams, CmsPost } from "../lib/cms.ts"
import { DEFAULT_OG_IMAGE_URL, getBlogOgImageAlt, usePageSeo } from "../lib/seo.ts"
import { useHomeSectionNav, useLandingSite } from "../lib/site-context.tsx"
import {
  ChevronLeftIcon,
  ChevronRightIcon,
  CloseIcon,
  JournalFrameIcon,
  RefreshResetIcon,
  SearchIcon,
} from "../components/Icons.tsx"

export { validateBlogSearch }
export type { BlogSearchParams }

export function formatBlogDate(iso: string | null | undefined, locale: Locale): string | null {
  if (!iso) return null
  const parsed = new Date(iso)
  if (Number.isNaN(parsed.getTime())) return null
  return new Intl.DateTimeFormat(locale === "id" ? "id-ID" : "en-US", {
    day: "numeric",
    month: "short",
    year: "numeric",
  }).format(parsed)
}

interface BlogCardProps {
  post: CmsPost
  locale: Locale
  blogCopy: LandingCopy["blog"]
}

export function BlogPostCard({ post, locale, blogCopy }: BlogCardProps) {
  const cover = resolveMediaAsset(post.coverImage, post.title)
  const publishedDate = formatBlogDate(post.publishedAt ?? post.createdAt, locale)
  const readingMinutes = getPostReadingMinutes(post)
  const categories = post.categories?.filter((item) => item?.name) ?? []

  return (
    <article className="group flex flex-col rounded-[10px] border border-[var(--border)] bg-[var(--surface)] shadow-[var(--card-shadow)] transition-[transform,background-color,border-color] duration-200 hover:-translate-y-[2px] hover:border-[var(--border-strong)] hover:bg-[var(--surface-2)]">
      <Link
        to="/blog/$slug"
        params={{ slug: post.slug }}
        className="flex h-full flex-col rounded-[10px]"
      >
        <div className="relative aspect-[16/10] w-full overflow-hidden rounded-t-[9px] bg-[var(--stage)]">
          {cover ? (
            <img
              src={cover.url}
              alt={cover.alt || post.title}
              width={cover.width ?? 800}
              height={cover.height ?? 500}
              loading="lazy"
              decoding="async"
              className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.02]"
            />
          ) : (
            <div className="flex h-full w-full p-4">
              <div className="reticle-corners flex h-full w-full flex-col justify-between rounded-[6px] p-3.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono-spec text-[11px] uppercase tracking-[0.12em] text-[var(--ink-muted)]">
                    {categories[0]?.name ?? SITE_CONFIG.appName}
                  </span>
                  <JournalFrameIcon size={15} className="shrink-0 text-[var(--ink-muted)]" />
                </div>
                <div className="flex items-center justify-between gap-2 font-mono-spec text-[11px] text-[var(--ink-muted)]">
                  <span>{publishedDate ?? SITE_CONFIG.appName}</span>
                  {readingMinutes && (
                    <span>
                      {readingMinutes} {blogCopy.readingTimeSuffix}
                    </span>
                  )}
                </div>
              </div>
            </div>
          )}
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 rounded-t-[9px] ring-1 ring-inset ring-[var(--border)]"
          />
        </div>

        <div className="flex flex-1 flex-col justify-between p-5 sm:p-6">
          <div>
            <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--ink-muted)]">
              {categories.slice(0, 2).map((cat) => (
                <span
                  key={cat.slug}
                  className="rounded-[6px] border border-[var(--border)] bg-[var(--surface-2)] px-2 py-0.5 font-medium text-[var(--ink-subtle)] group-hover:bg-[var(--bg)]"
                >
                  {cat.name}
                </span>
              ))}
              {publishedDate && (
                <time
                  dateTime={post.publishedAt ?? post.createdAt ?? undefined}
                  className="font-mono-spec"
                >
                  {publishedDate}
                </time>
              )}
              {readingMinutes && (
                <span className="font-mono-spec">
                  {publishedDate ? `· ${readingMinutes}` : readingMinutes} {blogCopy.readingTimeSuffix}
                </span>
              )}
            </div>

            <h2 className="font-display text-balance mt-3 text-xl font-semibold leading-[1.2] text-[var(--ink)]">
              {post.title}
            </h2>

            {post.excerpt && (
              <p className="mt-2.5 line-clamp-3 text-pretty text-sm leading-relaxed text-[var(--ink-muted)]">
                {post.excerpt}
              </p>
            )}
          </div>

          <p className="mt-5 text-xs font-semibold text-[var(--ink)] underline decoration-[var(--border-ui)] decoration-[1.5px] underline-offset-4 transition-colors group-hover:decoration-[var(--accent)]">
            {blogCopy.readArticleCta}
          </p>
        </div>
      </Link>
    </article>
  )
}

function FeaturedPostCard({ post, locale, blogCopy }: BlogCardProps) {
  const cover = resolveMediaAsset(post.coverImage, post.title)
  const publishedDate = formatBlogDate(post.publishedAt ?? post.createdAt, locale)
  const readingMinutes = getPostReadingMinutes(post)
  const categories = post.categories?.filter((item) => item?.name) ?? []

  return (
    <article className="group mb-10 rounded-[16px] border border-[var(--border)] bg-[var(--surface)] shadow-[var(--card-shadow)] transition-[transform,background-color,border-color] duration-200 hover:-translate-y-[2px] hover:border-[var(--border-strong)] hover:bg-[var(--surface-2)]">
      <Link
        to="/blog/$slug"
        params={{ slug: post.slug }}
        className="grid grid-cols-1 rounded-[16px] lg:grid-cols-12"
      >
        <div className="relative aspect-[16/9] w-full overflow-hidden rounded-t-[15px] bg-[var(--stage)] lg:col-span-7 lg:aspect-auto lg:min-h-[340px] lg:rounded-l-[15px] lg:rounded-tr-none">
          {cover ? (
            <img
              src={cover.url}
              alt={cover.alt || post.title}
              width={cover.width ?? 1200}
              height={cover.height ?? 675}
              fetchPriority="high"
              decoding="async"
              className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.015]"
            />
          ) : (
            <div className="flex h-full min-h-[220px] w-full p-5 sm:p-7">
              <div className="reticle-corners flex h-full w-full flex-col justify-between rounded-[10px] p-5">
                <div className="flex items-center justify-between gap-3">
                  <span className="font-mono-spec text-xs uppercase tracking-[0.14em] text-[var(--ink-muted)]">
                    {blogCopy.featuredBadge}
                  </span>
                  <JournalFrameIcon size={18} className="shrink-0 text-[var(--ink-muted)]" />
                </div>
                <div className="flex items-center justify-between gap-3 font-mono-spec text-xs text-[var(--ink-muted)]">
                  <span>{categories[0]?.name ?? SITE_CONFIG.appName}</span>
                  {publishedDate && <span>{publishedDate}</span>}
                </div>
              </div>
            </div>
          )}
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 rounded-t-[15px] ring-1 ring-inset ring-[var(--border)] lg:rounded-l-[15px] lg:rounded-tr-none"
          />
        </div>

        <div className="flex flex-col justify-between p-6 sm:p-8 lg:col-span-5">
          <div>
            <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--ink-muted)]">
              <span className="font-mono-spec rounded-[6px] bg-[var(--accent-solid)] px-2 py-0.5 font-semibold text-[var(--accent-ink)]">
                {blogCopy.featuredBadge}
              </span>
              {categories.slice(0, 2).map((cat) => (
                <span
                  key={cat.slug}
                  className="rounded-[6px] border border-[var(--border)] bg-[var(--surface-2)] px-2 py-0.5 font-medium text-[var(--ink-subtle)] group-hover:bg-[var(--bg)]"
                >
                  {cat.name}
                </span>
              ))}
            </div>

            <h2 className="font-display text-balance mt-4 text-2xl font-semibold leading-[1.15] text-[var(--ink)] sm:text-3xl">
              {post.title}
            </h2>

            {post.excerpt && (
              <p className="mt-3 line-clamp-4 text-pretty text-sm leading-relaxed text-[var(--ink-muted)] sm:text-base">
                {post.excerpt}
              </p>
            )}
          </div>

          <div className="mt-6 flex flex-wrap items-center justify-between gap-3 border-t border-[var(--border)] pt-4">
            <div className="font-mono-spec flex items-center gap-2 text-xs text-[var(--ink-muted)]">
              {publishedDate && (
                <time dateTime={post.publishedAt ?? post.createdAt ?? undefined}>
                  {publishedDate}
                </time>
              )}
              {readingMinutes && (
                <span>
                  {publishedDate ? `· ${readingMinutes}` : readingMinutes} {blogCopy.readingTimeSuffix}
                </span>
              )}
            </div>
            <span className="text-xs font-semibold text-[var(--ink)] underline decoration-[var(--border-ui)] decoration-[1.5px] underline-offset-4 transition-colors group-hover:decoration-[var(--accent)]">
              {blogCopy.readArticleCta}
            </span>
          </div>
        </div>
      </Link>
    </article>
  )
}

export function BlogListPage() {
  const search = useSearch({ from: "/blog" })
  const { locale, copy } = useLandingSite()
  const { navigateToSection } = useHomeSectionNav()
  const blogCopy = copy.blog
  const navigate = useNavigate()

  const currentPage = search.page ?? 1
  const activeCategory = search.category
  const activeTag = search.tag
  const activeQuery = search.q ?? ""
  const hasFilters = Boolean(activeCategory || activeTag || activeQuery)
  const isUnfilteredFirstPage = !hasFilters && currentPage === 1

  const [searchDraft, setSearchDraft] = useState(activeQuery)

  useEffect(() => {
    setSearchDraft(activeQuery)
  }, [activeQuery])

  useEffect(() => {
    const trimmed = searchDraft.trim()
    if (trimmed === activeQuery) return

    const timer = window.setTimeout(() => {
      void navigate({
        to: "/blog",
        search: {
          ...(activeCategory ? { category: activeCategory } : {}),
          ...(activeTag ? { tag: activeTag } : {}),
          ...(trimmed ? { q: trimmed } : {}),
        },
        replace: true,
      })
    }, 300)

    return () => window.clearTimeout(timer)
  }, [searchDraft, activeQuery, activeCategory, activeTag, navigate])

  usePageSeo({
    locale,
    title: blogCopy.metaTitle,
    description: blogCopy.metaDescription,
    canonicalUrl: `${SITE_CONFIG.siteUrl}/blog`,
    ogType: "website",
    ogImage: DEFAULT_OG_IMAGE_URL,
    ogImageAlt: getBlogOgImageAlt(locale),
    jsonLd: null,
  })

  const taxonomiesQuery = useQuery({
    queryKey: ["dartclip-blog", "taxonomies", locale],
    queryFn: ({ signal }) => fetchDartClipTaxonomies(locale, signal),
  })

  const postsQuery = useQuery({
    queryKey: [
      "dartclip-blog",
      "posts",
      {
        locale,
        category: activeCategory ?? "",
        tag: activeTag ?? "",
        q: activeQuery,
        page: currentPage,
      },
    ],
    queryFn: ({ signal }) =>
      fetchDartClipPosts(
        {
          locale,
          category: activeCategory,
          tag: activeTag,
          q: activeQuery || undefined,
          page: currentPage,
          limit: BLOG_PAGE_LIMIT,
        },
        signal,
      ),
  })

  const featuredQuery = useQuery({
    queryKey: ["dartclip-blog", "featured", locale],
    queryFn: ({ signal }) =>
      fetchDartClipPosts({ locale, featured: true, limit: 1 }, signal),
    enabled: isUnfilteredFirstPage,
  })

  const categories = taxonomiesQuery.data?.categories ?? []
  const showCategoryControls = categories.length > 0 || Boolean(activeCategory)

  const featuredPost = useMemo<CmsPost | null>(() => {
    if (!isUnfilteredFirstPage) return null
    const fromDedicated = featuredQuery.data?.docs[0]
    if (fromDedicated) return fromDedicated
    const fromPage = postsQuery.data?.docs.find((post) => post.featured)
    return fromPage ?? null
  }, [isUnfilteredFirstPage, featuredQuery.data, postsQuery.data])

  const visiblePosts = useMemo<CmsPost[]>(() => {
    const docs = postsQuery.data?.docs ?? []
    if (!featuredPost) return docs
    return docs.filter((post) => post.slug !== featuredPost.slug)
  }, [postsQuery.data, featuredPost])

  const totalDocs = postsQuery.data?.totalDocs ?? 0
  const totalPages = postsQuery.data?.totalPages ?? 1
  const hasPrevPage = Boolean(postsQuery.data?.hasPrevPage && currentPage > 1)
  const hasNextPage = Boolean(postsQuery.data?.hasNextPage && currentPage < totalPages)

  const applySearchNow = (nextRaw: string) => {
    const trimmed = nextRaw.trim()
    setSearchDraft(nextRaw)
    void navigate({
      to: "/blog",
      search: {
        ...(activeCategory ? { category: activeCategory } : {}),
        ...(activeTag ? { tag: activeTag } : {}),
        ...(trimmed ? { q: trimmed } : {}),
      },
      replace: true,
    })
  }

  const onSearchSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    applySearchNow(searchDraft)
  }

  const onSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter" && event.nativeEvent.isComposing) {
      event.preventDefault()
    }
  }

  const selectCategory = (slug?: string) => {
    void navigate({
      to: "/blog",
      search: {
        ...(slug ? { category: slug } : {}),
        ...(activeTag ? { tag: activeTag } : {}),
        ...(activeQuery ? { q: activeQuery } : {}),
      },
    })
  }

  const clearTag = () => {
    void navigate({
      to: "/blog",
      search: {
        ...(activeCategory ? { category: activeCategory } : {}),
        ...(activeQuery ? { q: activeQuery } : {}),
      },
    })
  }

  const resetAllFilters = () => {
    setSearchDraft("")
    void navigate({ to: "/blog", search: {} })
  }

  const goToPage = (targetPage: number) => {
    const clamped = Math.max(1, Math.min(totalPages, targetPage))
    void navigate({
      to: "/blog",
      search: {
        ...(activeCategory ? { category: activeCategory } : {}),
        ...(activeTag ? { tag: activeTag } : {}),
        ...(activeQuery ? { q: activeQuery } : {}),
        ...(clamped > 1 ? { page: clamped } : {}),
      },
    })
    window.scrollTo({ top: 0, left: 0, behavior: "instant" })
  }

  const hasAnyPosts = Boolean(featuredPost || visiblePosts.length > 0)
  const activeFilterSummary = [
    activeCategory ? `${activeCategory}` : null,
    activeTag ? `#${activeTag}` : null,
    activeQuery ? `"${activeQuery}"` : null,
  ]
    .filter(Boolean)
    .join(" · ")

  const hasToolbarFilters = showCategoryControls || Boolean(activeTag)

  const searchForm = (
    <form
      onSubmit={onSearchSubmit}
      role="search"
      className="w-full shrink-0 lg:w-[300px]"
    >
      <label
        htmlFor="blog-search-input"
        className="font-mono-spec mb-1.5 block text-xs font-medium text-[var(--ink-subtle)]"
      >
        {blogCopy.searchLabel}
      </label>
      <div className="relative flex items-center">
        <SearchIcon
          size={15}
          className="pointer-events-none absolute left-3.5 text-[var(--ink-muted)]"
        />
        <input
          id="blog-search-input"
          type="search"
          value={searchDraft}
          onChange={(event) => setSearchDraft(event.target.value)}
          onKeyDown={onSearchKeyDown}
          placeholder={blogCopy.searchPlaceholder}
          className="blog-search-input min-h-[46px] w-full rounded-[6px] border border-[var(--border-ui)] bg-[var(--surface)] pl-10 pr-12 text-sm text-[var(--ink)] placeholder:text-[var(--ink-muted)] transition-colors hover:border-[var(--accent)] focus:border-[var(--accent)] sm:min-h-[42px]"
        />
        {searchDraft.length > 0 && (
          <button
            type="button"
            onClick={() => applySearchNow("")}
            aria-label={blogCopy.clearSearchLabel}
            title={blogCopy.clearSearchLabel}
            data-tooltip={blogCopy.clearSearchLabel}
            className="icon-tooltip icon-tooltip-end absolute right-0.5 inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-[5px] text-[var(--ink-muted)] transition-colors hover:bg-[var(--surface-2)] hover:text-[var(--ink)] active:scale-[0.96] sm:right-1 sm:min-h-[34px] sm:min-w-[34px]"
          >
            <CloseIcon size={15} />
          </button>
        )}
      </div>
    </form>
  )

  return (
    <main id="main-content" className="py-10 sm:py-14 lg:py-20">
      <div className="mx-auto max-w-[1200px] px-4 sm:px-6 lg:px-8">
        <header className="border-b border-[var(--border)] pb-8 sm:pb-10">
          <div
            className={
              hasToolbarFilters
                ? "max-w-3xl"
                : "flex flex-col justify-between gap-7 lg:flex-row lg:items-end"
            }
          >
            <div className="max-w-3xl">
              <p className="font-mono-spec text-xs font-medium uppercase tracking-[0.14em] text-[var(--accent)]">
                {blogCopy.kicker}
              </p>
              <h1 className="font-display text-balance mt-3 text-[clamp(2rem,1.35rem+2.6vw,3.35rem)] font-semibold leading-[1.06] tracking-[-0.03em] text-[var(--ink)]">
                {blogCopy.headingBefore}{" "}
                <em className="font-editorial font-normal italic text-[var(--accent)]">
                  {blogCopy.headingAccent}
                </em>
              </h1>
              <p className="mt-4 max-w-2xl text-pretty text-base leading-relaxed text-[var(--ink-muted)] sm:text-[17px]">
                {blogCopy.subheading}
              </p>

              <div className="font-mono-spec mt-5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[var(--ink-muted)]">
                <span>dartclip.app/blog</span>
                <span aria-hidden="true">·</span>
                <span>{locale.toUpperCase()}</span>
                {postsQuery.isSuccess && totalDocs > 0 && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span>
                      {String(totalDocs).padStart(2, "0")}{" "}
                      {locale === "id" ? "artikel" : totalDocs === 1 ? "article" : "articles"}
                    </span>
                  </>
                )}
              </div>
            </div>

            {!hasToolbarFilters && searchForm}
          </div>

          {hasToolbarFilters && (
            <div className="mt-7 flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
              <div className="flex flex-wrap items-center gap-2">
                {showCategoryControls && (
                  <div
                    role="group"
                    aria-label={blogCopy.categoriesLabel}
                    className="flex flex-wrap items-center gap-2"
                  >
                    <button
                      type="button"
                      onClick={() => selectCategory(undefined)}
                      aria-pressed={!activeCategory}
                      className={
                        !activeCategory
                          ? "min-h-[44px] rounded-[6px] border border-[var(--accent-solid)] bg-[var(--accent-solid)] px-3.5 py-1.5 text-xs font-semibold text-[var(--accent-ink)] transition-colors sm:min-h-[38px]"
                          : "min-h-[44px] rounded-[6px] border border-[var(--border-ui)] bg-[var(--surface)] px-3.5 py-1.5 text-xs font-medium text-[var(--ink-subtle)] transition-colors hover:border-[var(--accent)] hover:bg-[var(--surface-2)] hover:text-[var(--ink)] sm:min-h-[38px]"
                      }
                    >
                      {blogCopy.allCategories}
                    </button>

                    {categories.map((cat) => {
                      const isSelected = activeCategory === cat.slug
                      return (
                        <button
                          key={cat.slug}
                          type="button"
                          onClick={() => selectCategory(cat.slug)}
                          aria-pressed={isSelected}
                          className={
                            isSelected
                              ? "min-h-[44px] rounded-[6px] border border-[var(--accent-solid)] bg-[var(--accent-solid)] px-3.5 py-1.5 text-xs font-semibold text-[var(--accent-ink)] transition-colors sm:min-h-[38px]"
                              : "min-h-[44px] rounded-[6px] border border-[var(--border-ui)] bg-[var(--surface)] px-3.5 py-1.5 text-xs font-medium text-[var(--ink-subtle)] transition-colors hover:border-[var(--accent)] hover:bg-[var(--surface-2)] hover:text-[var(--ink)] sm:min-h-[38px]"
                          }
                        >
                          {cat.name}
                        </button>
                      )
                    })}
                  </div>
                )}

                {activeTag && (
                  <div className="inline-flex items-center gap-1 rounded-[6px] border border-[var(--border-ui)] bg-[var(--surface)] pl-3 pr-0.5 text-xs text-[var(--ink)] sm:pr-1">
                    <span className="font-mono-spec">
                      {blogCopy.activeTagPrefix}: #{activeTag}
                    </span>
                    <button
                      type="button"
                      onClick={clearTag}
                      aria-label={blogCopy.clearTagLabel}
                      title={blogCopy.clearTagLabel}
                      data-tooltip={blogCopy.clearTagLabel}
                      className="icon-tooltip icon-tooltip-end inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-[5px] text-[var(--ink-muted)] transition-colors hover:bg-[var(--surface-2)] hover:text-[var(--ink)] sm:min-h-[34px] sm:min-w-[34px]"
                    >
                      <CloseIcon size={14} />
                    </button>
                  </div>
                )}
              </div>

              {searchForm}
            </div>
          )}
        </header>

        <div className="mt-8 sm:mt-10">
          {postsQuery.isPending ? (
            <div role="status" aria-live="polite">
              <p className="font-mono-spec mb-5 text-xs text-[var(--ink-muted)]">
                {blogCopy.loadingLabel}
              </p>

              {isUnfilteredFirstPage && (
                <div className="mb-10 grid grid-cols-1 overflow-hidden rounded-[16px] border border-[var(--border)] bg-[var(--surface)] shadow-[var(--card-shadow)] lg:grid-cols-12">
                  <div className="aspect-[16/9] w-full bg-[var(--surface-2)] lg:col-span-7 lg:aspect-auto lg:min-h-[340px]" />
                  <div className="flex flex-col justify-between space-y-5 p-6 sm:p-8 lg:col-span-5">
                    <div className="space-y-3">
                      <div className="h-5 w-24 rounded-[6px] bg-[var(--surface-2)]" />
                      <div className="h-7 w-11/12 rounded-[6px] bg-[var(--surface-2)]" />
                      <div className="h-7 w-3/4 rounded-[6px] bg-[var(--surface-2)]" />
                      <div className="h-4 w-full rounded-[4px] bg-[var(--surface-2)]" />
                      <div className="h-4 w-5/6 rounded-[4px] bg-[var(--surface-2)]" />
                    </div>
                    <div className="h-4 w-40 rounded-[4px] bg-[var(--surface-2)]" />
                  </div>
                </div>
              )}

              <div className="grid grid-cols-1 gap-6 md:grid-cols-2 lg:grid-cols-3">
                {[0, 1, 2].map((idx) => (
                  <div
                    key={idx}
                    className="overflow-hidden rounded-[10px] border border-[var(--border)] bg-[var(--surface)] shadow-[var(--card-shadow)]"
                  >
                    <div className="aspect-[16/10] w-full bg-[var(--surface-2)]" />
                    <div className="space-y-3 p-5 sm:p-6">
                      <div className="h-3.5 w-28 rounded-[4px] bg-[var(--surface-2)]" />
                      <div className="h-5 w-4/5 rounded-[4px] bg-[var(--surface-2)]" />
                      <div className="h-4 w-full rounded-[4px] bg-[var(--surface-2)]" />
                      <div className="h-4 w-2/3 rounded-[4px] bg-[var(--surface-2)]" />
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ) : postsQuery.isError ? (
            <div
              role="alert"
              className="rounded-[16px] border border-[var(--border)] bg-[var(--surface)] p-6 shadow-[var(--card-shadow)] sm:p-10 lg:p-12"
            >
              <div className="grid grid-cols-1 gap-6 sm:grid-cols-12 sm:items-start">
                <div className="flex items-center gap-3 sm:col-span-3 sm:flex-col sm:items-start">
                  <span className="inline-flex h-11 w-11 items-center justify-center rounded-[10px] border border-[var(--border-strong)] bg-[var(--stage)] text-[var(--ink)]">
                    <JournalFrameIcon size={20} />
                  </span>
                  <p className="font-mono-spec text-xs font-medium tracking-[0.14em] text-[var(--ink-muted)]">
                    SYNC · ERR
                  </p>
                </div>

                <div className="sm:col-span-9">
                  <h2 className="font-display text-balance text-xl font-semibold text-[var(--ink)] sm:text-2xl">
                    {blogCopy.errorTitle}
                  </h2>
                  <p className="mt-2.5 max-w-lg text-pretty text-sm leading-relaxed text-[var(--ink-muted)] sm:text-base">
                    {blogCopy.errorBody}
                  </p>
                  <div className="mt-6">
                    <button
                      type="button"
                      onClick={() => void postsQuery.refetch()}
                      className="inline-flex min-h-[44px] items-center gap-2 rounded-[10px] bg-[var(--accent-solid)] px-5 py-2 text-sm font-semibold text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-hover)]"
                    >
                      <RefreshResetIcon size={15} />
                      <span>{blogCopy.retryCta}</span>
                    </button>
                  </div>
                </div>
              </div>
            </div>
          ) : !hasAnyPosts ? (
            <section
              aria-labelledby="blog-empty-heading"
              className="rounded-[16px] border border-[var(--border)] bg-[var(--surface)] p-6 shadow-[var(--card-shadow)] sm:p-10 lg:p-12"
            >
              <div className="grid grid-cols-1 gap-6 sm:grid-cols-12 sm:items-start">
                <div className="flex items-center gap-3 sm:col-span-3 sm:flex-col sm:items-start">
                  <span className="inline-flex h-11 w-11 items-center justify-center rounded-[10px] border border-[var(--border-strong)] bg-[var(--stage)] text-[var(--ink)]">
                    <JournalFrameIcon size={20} />
                  </span>
                  <p className="font-mono-spec text-xs font-medium tracking-[0.14em] text-[var(--ink-muted)]">
                    {hasFilters ? "FILTER · 00" : "INDEX · 00"}
                  </p>
                </div>

                <div className="sm:col-span-9">
                  <h2
                    id="blog-empty-heading"
                    className="font-display text-balance text-xl font-semibold leading-[1.16] text-[var(--ink)] sm:text-2xl"
                  >
                    {hasFilters ? blogCopy.filteredEmptyTitle : blogCopy.emptyTitle}
                  </h2>
                  <p className="mt-2.5 max-w-xl text-pretty text-sm leading-relaxed text-[var(--ink-muted)] sm:text-base">
                    {hasFilters ? blogCopy.filteredEmptyBody : blogCopy.emptyBody}
                  </p>

                  {hasFilters && activeFilterSummary && (
                    <p className="font-mono-spec mt-4 inline-block rounded-[6px] border border-[var(--border)] bg-[var(--stage)] px-3 py-1.5 text-xs text-[var(--ink-subtle)]">
                      {activeFilterSummary}
                    </p>
                  )}

                  <div className="mt-7 flex flex-col gap-3 sm:flex-row sm:items-center">
                    {hasFilters ? (
                      <button
                        type="button"
                        onClick={resetAllFilters}
                        className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-[10px] bg-[var(--accent-solid)] px-5 py-2 text-sm font-semibold text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-hover)]"
                      >
                        <RefreshResetIcon size={15} />
                        <span>{blogCopy.resetFiltersCta}</span>
                      </button>
                    ) : (
                      <>
                        <Link
                          to="/"
                          className="inline-flex min-h-[44px] items-center justify-center rounded-[10px] bg-[var(--accent-solid)] px-5 py-2 text-sm font-semibold text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-hover)]"
                        >
                          {blogCopy.emptyHomeCta}
                        </Link>
                        <a
                          href="/#studio"
                          onClick={(event) => navigateToSection(event, "studio")}
                          className="inline-flex min-h-[44px] items-center justify-center rounded-[10px] border border-[var(--border-ui)] bg-[var(--surface-2)] px-5 py-2 text-sm font-semibold text-[var(--ink)] transition-colors hover:bg-[var(--bg)]"
                        >
                          {copy.studio.heading}
                        </a>
                      </>
                    )}
                  </div>
                </div>
              </div>
            </section>
          ) : (
            <>
              {featuredPost && (
                <FeaturedPostCard
                  post={featuredPost}
                  locale={locale}
                  blogCopy={blogCopy}
                />
              )}

              {visiblePosts.length > 0 && (
                <div className="grid grid-cols-1 gap-6 md:grid-cols-2 lg:grid-cols-3">
                  {visiblePosts.map((post) => (
                    <BlogPostCard
                      key={post.slug}
                      post={post}
                      locale={locale}
                      blogCopy={blogCopy}
                    />
                  ))}
                </div>
              )}

              {totalPages > 1 && (
                <nav
                  aria-label={blogCopy.paginationLabel}
                  className="mt-12 flex items-center justify-between gap-4 border-t border-[var(--border)] pt-6"
                >
                  <button
                    type="button"
                    onClick={() => goToPage(currentPage - 1)}
                    disabled={!hasPrevPage}
                    aria-label={blogCopy.prevPageLabel}
                    title={blogCopy.prevPageLabel}
                    data-tooltip={blogCopy.prevPageLabel}
                    className="icon-tooltip icon-tooltip-start inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-[6px] border border-[var(--border-ui)] bg-[var(--surface)] text-[var(--ink)] transition-colors hover:border-[var(--accent)] hover:bg-[var(--surface-2)] active:scale-[0.97] disabled:opacity-35 disabled:hover:border-[var(--border-ui)] disabled:hover:bg-[var(--surface)]"
                  >
                    <ChevronLeftIcon size={18} />
                  </button>

                  <p className="font-mono-spec text-xs text-[var(--ink-muted)]">
                    {blogCopy.pageCounterPrefix}{" "}
                    <span className="font-semibold text-[var(--ink)]">
                      {String(currentPage).padStart(2, "0")}
                    </span>{" "}
                    / {String(totalPages).padStart(2, "0")}
                  </p>

                  <button
                    type="button"
                    onClick={() => goToPage(currentPage + 1)}
                    disabled={!hasNextPage}
                    aria-label={blogCopy.nextPageLabel}
                    title={blogCopy.nextPageLabel}
                    data-tooltip={blogCopy.nextPageLabel}
                    className="icon-tooltip icon-tooltip-end inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-[6px] border border-[var(--border-ui)] bg-[var(--surface)] text-[var(--ink)] transition-colors hover:border-[var(--accent)] hover:bg-[var(--surface-2)] active:scale-[0.97] disabled:opacity-35 disabled:hover:border-[var(--border-ui)] disabled:hover:bg-[var(--surface)]"
                  >
                    <ChevronRightIcon size={18} />
                  </button>
                </nav>
              )}
            </>
          )}
        </div>
      </div>
    </main>
  )
}
