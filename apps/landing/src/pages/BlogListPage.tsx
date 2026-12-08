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
import { usePageSeo } from "../lib/seo.ts"
import { useLandingSite } from "../lib/site-context.tsx"
import {
  ChevronLeftIcon,
  ChevronRightIcon,
  CloseIcon,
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
    <article className="group flex flex-col overflow-hidden rounded-[10px] bg-[var(--surface)] shadow-[var(--card-shadow)] transition-colors hover:bg-[var(--surface-2)]">
      <Link
        to="/blog/$slug"
        params={{ slug: post.slug }}
        className="flex h-full flex-col"
      >
        <div className="relative aspect-[16/9] w-full overflow-hidden bg-[var(--stage)]">
          {cover ? (
            <img
              src={cover.url}
              alt={cover.alt || post.title}
              width={cover.width ?? 800}
              height={cover.height ?? 450}
              loading="lazy"
              decoding="async"
              className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.02]"
            />
          ) : (
            <div className="flex h-full w-full flex-col justify-between p-5">
              <div className="flex items-center justify-between gap-2">
                <span className="font-mono-spec text-[11px] uppercase tracking-wider text-[var(--ink-muted)]">
                  {categories[0]?.name ?? SITE_CONFIG.appName}
                </span>
                {readingMinutes && (
                  <span className="font-mono-spec text-[11px] text-[var(--ink-muted)]">
                    {readingMinutes} {blogCopy.readingTimeSuffix}
                  </span>
                )}
              </div>
              <p className="font-display line-clamp-2 text-base font-semibold leading-snug text-[var(--ink-subtle)]">
                {post.title}
              </p>
            </div>
          )}
        </div>

        <div className="flex flex-1 flex-col justify-between p-5 sm:p-6">
          <div>
            <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--ink-muted)]">
              {categories.slice(0, 2).map((cat) => (
                <span
                  key={cat.slug}
                  className="rounded-[6px] bg-[var(--surface-2)] px-2 py-0.5 font-medium text-[var(--ink-subtle)] group-hover:bg-[var(--bg)]"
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

            <h2 className="font-display mt-3 text-xl font-semibold leading-snug text-[var(--ink)]">
              {post.title}
            </h2>

            {post.excerpt && (
              <p className="mt-2.5 line-clamp-3 text-sm leading-relaxed text-[var(--ink-muted)]">
                {post.excerpt}
              </p>
            )}
          </div>

          <p className="mt-5 text-xs font-semibold text-[var(--accent)] underline-offset-4 group-hover:underline">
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
    <article className="mb-10 overflow-hidden rounded-[16px] bg-[var(--surface)] shadow-[var(--card-shadow)]">
      <Link
        to="/blog/$slug"
        params={{ slug: post.slug }}
        className="group grid grid-cols-1 lg:grid-cols-12"
      >
        <div className="relative aspect-[16/9] w-full overflow-hidden bg-[var(--stage)] lg:col-span-7 lg:aspect-auto lg:min-h-[320px]">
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
            <div className="flex h-full min-h-[220px] w-full flex-col justify-between p-6 sm:p-8">
              <span className="font-mono-spec text-xs uppercase tracking-widest text-[var(--ink-muted)]">
                {blogCopy.featuredBadge}
              </span>
              <p className="font-display max-w-md text-2xl font-semibold leading-tight text-[var(--ink-subtle)]">
                {post.title}
              </p>
            </div>
          )}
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
                  className="rounded-[6px] bg-[var(--surface-2)] px-2 py-0.5 font-medium text-[var(--ink-subtle)]"
                >
                  {cat.name}
                </span>
              ))}
            </div>

            <h2 className="font-display mt-4 text-2xl font-semibold leading-[1.15] text-[var(--ink)] sm:text-3xl">
              {post.title}
            </h2>

            {post.excerpt && (
              <p className="mt-3 line-clamp-4 text-sm leading-relaxed text-[var(--ink-muted)] sm:text-base">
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
            <span className="text-xs font-semibold text-[var(--accent)] underline-offset-4 group-hover:underline">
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

  return (
    <main id="main-content" className="py-12 sm:py-16 lg:py-20">
      <div className="mx-auto max-w-[1200px] px-4 sm:px-6 lg:px-8">
        {/* Editorial Header + Search Control */}
        <div className="flex flex-col justify-between gap-8 border-b border-[var(--border)] pb-10 lg:flex-row lg:items-end">
          <div className="max-w-2xl">
            <p className="font-mono-spec text-xs font-medium uppercase tracking-widest text-[var(--accent)]">
              {blogCopy.kicker}
            </p>
            <h1 className="font-display mt-3 text-[clamp(2rem,4vw,3.25rem)] font-semibold leading-[1.08] tracking-[-0.03em] text-[var(--ink)]">
              {blogCopy.headingBefore}{" "}
              <em className="font-editorial font-normal italic text-[var(--accent)]">
                {blogCopy.headingAccent}
              </em>
            </h1>
            <p className="mt-3.5 text-base leading-relaxed text-[var(--ink-muted)]">
              {blogCopy.subheading}
            </p>
          </div>

          <form onSubmit={onSearchSubmit} role="search" className="w-full lg:max-w-xs">
            <label
              htmlFor="blog-search-input"
              className="font-mono-spec mb-1.5 block text-xs font-medium text-[var(--ink-subtle)]"
            >
              {blogCopy.searchLabel}
            </label>
            <div className="relative flex items-center">
              <SearchIcon
                size={16}
                className="pointer-events-none absolute left-3.5 text-[var(--ink-muted)]"
              />
              <input
                id="blog-search-input"
                type="search"
                value={searchDraft}
                onChange={(event) => setSearchDraft(event.target.value)}
                onKeyDown={onSearchKeyDown}
                placeholder={blogCopy.searchPlaceholder}
                className="min-h-[46px] w-full rounded-[6px] border border-[var(--border-strong)] bg-[var(--surface)] pl-10 pr-12 text-sm text-[var(--ink)] placeholder:text-[var(--ink-muted)] transition-colors focus:border-[var(--accent)] sm:min-h-[42px]"
              />
              {searchDraft.length > 0 && (
                <button
                  type="button"
                  onClick={() => applySearchNow("")}
                  aria-label={blogCopy.clearSearchLabel}
                  title={blogCopy.clearSearchLabel}
                  className="absolute right-0.5 inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-[6px] text-[var(--ink-muted)] transition-colors hover:bg-[var(--surface-2)] hover:text-[var(--ink)] sm:right-1 sm:min-h-[36px] sm:min-w-[36px]"
                >
                  <CloseIcon size={15} />
                </button>
              )}
            </div>
          </form>
        </div>

        {/* Category Filter Tabs + Active Tag Filter */}
        <div className="mt-6 flex flex-wrap items-center justify-between gap-3">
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
                  ? "min-h-[44px] rounded-[6px] border border-[var(--accent-solid)] bg-[var(--accent-solid)] px-3.5 text-xs font-semibold text-[var(--accent-ink)] transition-colors sm:min-h-[36px]"
                  : "min-h-[44px] rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-3.5 text-xs font-medium text-[var(--ink-subtle)] transition-colors hover:bg-[var(--surface-2)] hover:text-[var(--ink)] sm:min-h-[36px]"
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
                      ? "min-h-[44px] rounded-[6px] border border-[var(--accent-solid)] bg-[var(--accent-solid)] px-3.5 text-xs font-semibold text-[var(--accent-ink)] transition-colors sm:min-h-[36px]"
                      : "min-h-[44px] rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-3.5 text-xs font-medium text-[var(--ink-subtle)] transition-colors hover:bg-[var(--surface-2)] hover:text-[var(--ink)] sm:min-h-[36px]"
                  }
                >
                  {cat.name}
                </button>
              )
            })}
          </div>

          {activeTag && (
            <div className="inline-flex items-center gap-1 rounded-[6px] border border-[var(--border-strong)] bg-[var(--surface)] pl-3 pr-0.5 text-xs text-[var(--ink)] sm:pr-1">
              <span className="font-mono-spec">
                {blogCopy.activeTagPrefix}: #{activeTag}
              </span>
              <button
                type="button"
                onClick={clearTag}
                aria-label={blogCopy.clearTagLabel}
                title={blogCopy.clearTagLabel}
                className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-[6px] text-[var(--ink-muted)] transition-colors hover:bg-[var(--surface-2)] hover:text-[var(--ink)] sm:min-h-[36px] sm:min-w-[36px]"
              >
                <CloseIcon size={14} />
              </button>
            </div>
          )}
        </div>

        {/* Content Region: Loading, Error, Empty, or Posts */}
        <div className="mt-10">
          {postsQuery.isPending ? (
            <div role="status" aria-live="polite">
              <p className="font-mono-spec mb-4 text-xs text-[var(--ink-muted)]">
                {blogCopy.loadingLabel}
              </p>
              <div className="grid grid-cols-1 gap-6 md:grid-cols-2 lg:grid-cols-3">
                {[0, 1, 2].map((idx) => (
                  <div
                    key={idx}
                    className="overflow-hidden rounded-[10px] bg-[var(--surface)] shadow-[var(--card-shadow)]"
                  >
                    <div className="aspect-[16/9] w-full bg-[var(--surface-2)]" />
                    <div className="space-y-3 p-6">
                      <div className="h-3 w-28 rounded-[4px] bg-[var(--surface-2)]" />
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
              className="rounded-[16px] bg-[var(--surface)] p-8 shadow-[var(--card-shadow)] sm:p-10"
            >
              <h2 className="font-display text-xl font-semibold text-[var(--ink)] sm:text-2xl">
                {blogCopy.errorTitle}
              </h2>
              <p className="mt-2 max-w-lg text-sm leading-relaxed text-[var(--ink-muted)] sm:text-base">
                {blogCopy.errorBody}
              </p>
              <div className="mt-6">
                <button
                  type="button"
                  onClick={() => void postsQuery.refetch()}
                  className="inline-flex min-h-[44px] items-center gap-2 rounded-[10px] bg-[var(--accent-solid)] px-5 text-sm font-semibold text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-hover)]"
                >
                  <RefreshResetIcon size={15} />
                  <span>{blogCopy.retryCta}</span>
                </button>
              </div>
            </div>
          ) : !hasAnyPosts ? (
            <div className="rounded-[16px] bg-[var(--surface)] p-8 shadow-[var(--card-shadow)] sm:p-12">
              <h2 className="font-display text-xl font-semibold text-[var(--ink)] sm:text-2xl">
                {hasFilters ? blogCopy.filteredEmptyTitle : blogCopy.emptyTitle}
              </h2>
              <p className="mt-2.5 max-w-xl text-sm leading-relaxed text-[var(--ink-muted)] sm:text-base">
                {hasFilters ? blogCopy.filteredEmptyBody : blogCopy.emptyBody}
              </p>
              <div className="mt-6">
                {hasFilters ? (
                  <button
                    type="button"
                    onClick={resetAllFilters}
                    className="inline-flex min-h-[44px] items-center gap-2 rounded-[10px] bg-[var(--accent-solid)] px-5 text-sm font-semibold text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-hover)]"
                  >
                    <RefreshResetIcon size={15} />
                    <span>{blogCopy.resetFiltersCta}</span>
                  </button>
                ) : (
                  <Link
                    to="/"
                    className="inline-flex min-h-[44px] items-center justify-center rounded-[10px] bg-[var(--accent-solid)] px-5 text-sm font-semibold text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-hover)]"
                  >
                    {blogCopy.emptyHomeCta}
                  </Link>
                )}
              </div>
            </div>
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
                    className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-[6px] border border-[var(--border-strong)] bg-[var(--surface)] text-[var(--ink)] transition-colors hover:bg-[var(--surface-2)] disabled:opacity-40"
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
                    className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-[6px] border border-[var(--border-strong)] bg-[var(--surface)] text-[var(--ink)] transition-colors hover:bg-[var(--surface-2)] disabled:opacity-40"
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
