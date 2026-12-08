import { useEffect, useMemo, useState } from "react"
import { Link, useParams } from "@tanstack/react-router"
import { useQuery } from "@tanstack/react-query"
import { SITE_CONFIG } from "../data/site-config.ts"
import {
  extractLexicalBlocks,
  fetchDartClipPost,
  fetchDartClipPosts,
  getPostReadingMinutes,
  resolveAuthorInfo,
  resolveMediaAsset,
  sanitizeBlogHtml,
} from "../lib/cms.ts"
import { buildArticleSeo, usePageSeo } from "../lib/seo.ts"
import { useLandingSite } from "../lib/site-context.tsx"
import {
  ArrowLeftIcon,
  CheckIcon,
  CopyIcon,
  RefreshResetIcon,
} from "../components/Icons.tsx"
import { BlogPostCard, formatBlogDate } from "./BlogListPage.tsx"

function getAuthorInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean)
  if (parts.length === 0) return "DC"
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase()
  return `${parts[0][0] ?? ""}${parts[1][0] ?? ""}`.toUpperCase()
}

export function BlogPostPage() {
  const { slug } = useParams({ from: "/blog/$slug" })
  const { locale, copy } = useLandingSite()
  const blogCopy = copy.blog
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    setCopied(false)
  }, [slug])

  const postQuery = useQuery({
    queryKey: ["dartclip-blog", "post", slug, locale],
    queryFn: ({ signal }) => fetchDartClipPost(slug, locale, signal),
  })

  const post = postQuery.data ?? null
  const primaryCategorySlug = post?.categories?.[0]?.slug

  const relatedCategoryQuery = useQuery({
    queryKey: ["dartclip-blog", "related-category", primaryCategorySlug ?? "", locale],
    queryFn: ({ signal }) =>
      fetchDartClipPosts(
        { locale, category: primaryCategorySlug, limit: 4 },
        signal,
      ),
    enabled: Boolean(post && primaryCategorySlug),
  })

  const latestFallbackQuery = useQuery({
    queryKey: ["dartclip-blog", "related-latest", locale],
    queryFn: ({ signal }) => fetchDartClipPosts({ locale, limit: 4 }, signal),
    enabled: Boolean(
      post &&
        (!primaryCategorySlug ||
          (relatedCategoryQuery.isSuccess &&
            (relatedCategoryQuery.data?.docs.filter((item) => item.slug !== post.slug).length ?? 0) === 0)),
    ),
  })

  const relatedPosts = useMemo(() => {
    if (!post) return []
    const byCategory = (relatedCategoryQuery.data?.docs ?? []).filter(
      (item) => item.slug !== post.slug,
    )
    if (byCategory.length > 0) return byCategory.slice(0, 3)
    return (latestFallbackQuery.data?.docs ?? [])
      .filter((item) => item.slug !== post.slug)
      .slice(0, 3)
  }, [post, relatedCategoryQuery.data, latestFallbackQuery.data])

  const seoConfig = useMemo(() => {
    if (post) {
      return buildArticleSeo(post, locale, blogCopy.metaDescription)
    }
    if (postQuery.isSuccess && postQuery.data === null) {
      return {
        locale,
        title: `${blogCopy.notFoundPostTitle} | ${SITE_CONFIG.appName}`,
        description: blogCopy.notFoundPostBody,
        canonicalUrl: `${SITE_CONFIG.siteUrl}/blog/${encodeURIComponent(slug)}`,
        noIndex: true,
      }
    }
    return {
      locale,
      title: blogCopy.metaTitle,
      description: blogCopy.metaDescription,
      canonicalUrl: `${SITE_CONFIG.siteUrl}/blog/${encodeURIComponent(slug)}`,
    }
  }, [post, postQuery.isSuccess, postQuery.data, locale, blogCopy, slug])

  usePageSeo(seoConfig)

  const sanitizedHtml = useMemo(
    () => (post ? sanitizeBlogHtml(post.contentHtml) : ""),
    [post],
  )

  const lexicalBlocks = useMemo(
    () => (!sanitizedHtml && post ? extractLexicalBlocks(post.content) : []),
    [sanitizedHtml, post],
  )

  const handleCopyLink = async () => {
    if (typeof window === "undefined") return
    try {
      await navigator.clipboard.writeText(window.location.href)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 2000)
    } catch {
      // Clipboard API unavailable
    }
  }

  if (postQuery.isPending) {
    return (
      <main id="main-content" className="py-12 sm:py-16 lg:py-20">
        <div
          role="status"
          aria-live="polite"
          className="mx-auto max-w-[780px] px-4 sm:px-6 lg:px-8"
        >
          <p className="font-mono-spec mb-6 text-xs text-[var(--ink-muted)]">
            {blogCopy.loadingPostLabel}
          </p>
          <div className="space-y-4">
            <div className="h-4 w-28 rounded-[4px] bg-[var(--surface-2)]" />
            <div className="h-10 w-5/6 rounded-[6px] bg-[var(--surface-2)]" />
            <div className="h-5 w-2/3 rounded-[4px] bg-[var(--surface-2)]" />
          </div>
          <div className="mt-8 aspect-[16/9] w-full rounded-[16px] bg-[var(--surface-2)]" />
          <div className="mt-8 space-y-3">
            <div className="h-4 w-full rounded-[4px] bg-[var(--surface-2)]" />
            <div className="h-4 w-11/12 rounded-[4px] bg-[var(--surface-2)]" />
            <div className="h-4 w-4/5 rounded-[4px] bg-[var(--surface-2)]" />
          </div>
        </div>
      </main>
    )
  }

  if (postQuery.isError) {
    return (
      <main id="main-content" className="py-12 sm:py-16 lg:py-20">
        <div className="mx-auto max-w-[780px] px-4 sm:px-6 lg:px-8">
          <Link
            to="/blog"
            className="inline-flex min-h-[44px] items-center gap-2 text-sm font-medium text-[var(--ink-muted)] transition-colors hover:text-[var(--ink)]"
          >
            <ArrowLeftIcon size={16} />
            <span>{blogCopy.backToBlog}</span>
          </Link>

          <div
            role="alert"
            className="mt-6 rounded-[16px] bg-[var(--surface)] p-8 shadow-[var(--card-shadow)] sm:p-10"
          >
            <h1 className="font-display text-2xl font-semibold text-[var(--ink)]">
              {blogCopy.errorTitle}
            </h1>
            <p className="mt-2.5 text-sm leading-relaxed text-[var(--ink-muted)] sm:text-base">
              {blogCopy.errorBody}
            </p>
            <div className="mt-6">
              <button
                type="button"
                onClick={() => void postQuery.refetch()}
                className="inline-flex min-h-[44px] items-center gap-2 rounded-[10px] bg-[var(--accent-solid)] px-5 text-sm font-semibold text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-hover)]"
              >
                <RefreshResetIcon size={15} />
                <span>{blogCopy.retryCta}</span>
              </button>
            </div>
          </div>
        </div>
      </main>
    )
  }

  if (!post) {
    return (
      <main id="main-content" className="py-12 sm:py-16 lg:py-20">
        <div className="mx-auto max-w-[780px] px-4 sm:px-6 lg:px-8">
          <Link
            to="/blog"
            className="inline-flex min-h-[44px] items-center gap-2 text-sm font-medium text-[var(--ink-muted)] transition-colors hover:text-[var(--ink)]"
          >
            <ArrowLeftIcon size={16} />
            <span>{blogCopy.backToBlog}</span>
          </Link>

          <div className="mt-6 rounded-[16px] bg-[var(--surface)] p-8 shadow-[var(--card-shadow)] sm:p-12">
            <p className="font-mono-spec text-xs font-medium uppercase tracking-widest text-[var(--ink-muted)]">
              404
            </p>
            <h1 className="font-display mt-3 text-2xl font-semibold text-[var(--ink)] sm:text-3xl">
              {blogCopy.notFoundPostTitle}
            </h1>
            <p className="mt-2.5 max-w-lg text-sm leading-relaxed text-[var(--ink-muted)] sm:text-base">
              {blogCopy.notFoundPostBody}
            </p>
            <div className="mt-6">
              <Link
                to="/blog"
                className="inline-flex min-h-[44px] items-center justify-center rounded-[10px] bg-[var(--accent-solid)] px-5 text-sm font-semibold text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-hover)]"
              >
                {blogCopy.notFoundPostCta}
              </Link>
            </div>
          </div>
        </div>
      </main>
    )
  }

  const cover = resolveMediaAsset(post.coverImage, post.title)
  const author = resolveAuthorInfo(post.author)
  const publishedDate = formatBlogDate(post.publishedAt ?? post.createdAt, locale)
  const readingMinutes = getPostReadingMinutes(post)
  const categories = post.categories?.filter((item) => item?.name) ?? []
  const tags = post.tags?.filter((item) => item?.name || item?.slug) ?? []
  const copyAria = copied ? blogCopy.copiedLinkLabel : blogCopy.copyLinkLabel

  return (
    <main id="main-content" className="py-10 sm:py-14 lg:py-18">
      <article className="mx-auto max-w-[780px] px-4 sm:px-6 lg:px-8">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <Link
            to="/blog"
            className="inline-flex min-h-[44px] items-center gap-2 text-sm font-medium text-[var(--ink-muted)] transition-colors hover:text-[var(--ink)]"
          >
            <ArrowLeftIcon size={16} />
            <span>{blogCopy.backToBlog}</span>
          </Link>

          {categories.length > 0 && (
            <div className="flex flex-wrap items-center gap-2">
              {categories.map((cat) => (
                <Link
                  key={cat.slug}
                  to="/blog"
                  search={{ category: cat.slug }}
                  className="inline-flex min-h-[44px] items-center rounded-[6px] bg-[var(--surface-2)] px-2.5 text-xs font-medium text-[var(--ink-subtle)] transition-colors hover:bg-[var(--surface)] hover:text-[var(--ink)] sm:min-h-[32px]"
                >
                  {cat.name}
                </Link>
              ))}
            </div>
          )}
        </div>

        <header className="mt-5">
          <h1 className="font-display text-[clamp(1.875rem,3.8vw,3rem)] font-semibold leading-[1.1] tracking-[-0.03em] text-[var(--ink)]">
            {post.title}
          </h1>

          {post.excerpt && (
            <p className="mt-4 text-base leading-relaxed text-[var(--ink-muted)] sm:text-lg">
              {post.excerpt}
            </p>
          )}

          <div className="mt-6 flex flex-wrap items-center justify-between gap-4 border-y border-[var(--border)] py-4">
            <div className="flex flex-wrap items-center gap-3">
              {author && (
                <div className="flex items-center gap-2.5 pr-2">
                  {author.avatar ? (
                    <img
                      src={author.avatar.url}
                      alt={author.avatar.alt || author.name}
                      width={36}
                      height={36}
                      className="h-9 w-9 rounded-[6px] bg-[var(--surface-2)] object-cover"
                    />
                  ) : (
                    <span
                      aria-hidden="true"
                      className="font-mono-spec inline-flex h-9 w-9 items-center justify-center rounded-[6px] bg-[var(--surface-2)] text-xs font-semibold text-[var(--ink)]"
                    >
                      {getAuthorInitials(author.name)}
                    </span>
                  )}
                  <div>
                    <p className="text-sm font-semibold leading-tight text-[var(--ink)]">
                      {author.name}
                    </p>
                    {author.role && (
                      <p className="text-xs leading-tight text-[var(--ink-muted)]">
                        {author.role}
                      </p>
                    )}
                  </div>
                </div>
              )}

              <div className="font-mono-spec flex flex-wrap items-center gap-2 text-xs text-[var(--ink-muted)]">
                {publishedDate && (
                  <time dateTime={post.publishedAt ?? post.createdAt ?? undefined}>
                    {publishedDate}
                  </time>
                )}
                {readingMinutes && (
                  <span>
                    {publishedDate ? `· ${readingMinutes}` : readingMinutes}{" "}
                    {blogCopy.readingTimeSuffix}
                  </span>
                )}
              </div>
            </div>

            <div className="flex items-center">
              <button
                type="button"
                onClick={() => void handleCopyLink()}
                aria-label={copyAria}
                title={copyAria}
                className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-[6px] border border-[var(--border)] bg-[var(--surface)] text-[var(--ink-subtle)] transition-colors hover:bg-[var(--surface-2)] hover:text-[var(--ink)] sm:min-h-[36px] sm:min-w-[36px]"
              >
                {copied ? <CheckIcon size={16} /> : <CopyIcon size={16} />}
              </button>
              <span className="sr-only" aria-live="polite">
                {copied ? blogCopy.copiedLinkLabel : ""}
              </span>
            </div>
          </div>
        </header>

        {cover && (
          <figure className="mt-8 overflow-hidden rounded-[16px] bg-[var(--stage)] shadow-[var(--card-shadow)]">
            <div className="aspect-[16/9] w-full">
              <img
                src={cover.url}
                alt={cover.alt || post.title}
                width={cover.width ?? 1200}
                height={cover.height ?? 675}
                fetchPriority="high"
                decoding="async"
                className="h-full w-full object-cover"
              />
            </div>
          </figure>
        )}

        <div className="mt-8">
          {sanitizedHtml ? (
            <div
              className="blog-prose"
              dangerouslySetInnerHTML={{ __html: sanitizedHtml }}
            />
          ) : lexicalBlocks.length > 0 ? (
            <div className="blog-prose">
              {lexicalBlocks.map((block, index) => {
                if (block.type === "heading") {
                  if (block.tag === "h3") return <h3 key={index}>{block.text}</h3>
                  if (block.tag === "h4") return <h4 key={index}>{block.text}</h4>
                  return <h2 key={index}>{block.text}</h2>
                }
                if (block.type === "quote") {
                  return <blockquote key={index}>{block.text}</blockquote>
                }
                if (block.type === "code") {
                  return (
                    <pre key={index}>
                      <code>{block.text}</code>
                    </pre>
                  )
                }
                if (block.type === "list") {
                  const ListTag = block.ordered ? "ol" : "ul"
                  return (
                    <ListTag key={index}>
                      {block.items.map((item, itemIdx) => (
                        <li key={itemIdx}>{item}</li>
                      ))}
                    </ListTag>
                  )
                }
                return <p key={index}>{block.text}</p>
              })}
            </div>
          ) : (
            <p className="rounded-[10px] bg-[var(--surface)] p-6 text-sm text-[var(--ink-muted)]">
              {blogCopy.emptyContentFallback}
            </p>
          )}
        </div>

        {tags.length > 0 && (
          <div className="mt-10 border-t border-[var(--border)] pt-6">
            <p className="font-mono-spec text-xs font-medium uppercase tracking-wider text-[var(--ink-muted)]">
              {blogCopy.tagsHeading}
            </p>
            <div className="mt-3 flex flex-wrap gap-2">
              {tags.map((tag) => (
                <Link
                  key={tag.slug}
                  to="/blog"
                  search={{ tag: tag.slug }}
                  className="font-mono-spec inline-flex min-h-[44px] items-center rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-3 text-xs text-[var(--ink-subtle)] transition-colors hover:bg-[var(--surface-2)] hover:text-[var(--ink)] sm:min-h-[36px]"
                >
                  #{tag.slug}
                </Link>
              ))}
            </div>
          </div>
        )}
      </article>

      {relatedPosts.length > 0 && (
        <section
          aria-labelledby="related-posts-heading"
          className="mx-auto mt-16 max-w-[1200px] border-t border-[var(--border)] px-4 pt-12 sm:px-6 lg:px-8"
        >
          <h2
            id="related-posts-heading"
            className="font-display text-2xl font-semibold text-[var(--ink)] sm:text-3xl"
          >
            {blogCopy.relatedHeading}
          </h2>
          <div className="mt-6 grid grid-cols-1 gap-6 md:grid-cols-2 lg:grid-cols-3">
            {relatedPosts.map((related) => (
              <BlogPostCard
                key={related.slug}
                post={related}
                locale={locale}
                blogCopy={blogCopy}
              />
            ))}
          </div>
        </section>
      )}
    </main>
  )
}
