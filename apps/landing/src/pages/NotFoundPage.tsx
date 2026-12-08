import { Link } from "@tanstack/react-router"
import { SITE_CONFIG } from "../data/site-config.ts"
import { usePageSeo } from "../lib/seo.ts"
import { useLandingSite } from "../lib/site-context.tsx"

export function NotFoundPage() {
  const { locale, copy } = useLandingSite()
  const blogCopy = copy.blog

  usePageSeo({
    locale,
    title: `${blogCopy.notFoundRouteTitle} | ${SITE_CONFIG.appName}`,
    description: blogCopy.notFoundRouteBody,
    canonicalUrl: `${SITE_CONFIG.siteUrl}/`,
    noIndex: true,
  })

  return (
    <main id="main-content" className="py-16 sm:py-24">
      <div className="mx-auto max-w-[780px] px-4 sm:px-6 lg:px-8">
        <div className="rounded-[16px] bg-[var(--surface)] p-8 shadow-[var(--card-shadow)] sm:p-12">
          <p className="font-mono-spec text-xs font-medium uppercase tracking-widest text-[var(--ink-muted)]">
            404
          </p>
          <h1 className="font-display mt-3 text-2xl font-semibold text-[var(--ink)] sm:text-3xl">
            {blogCopy.notFoundRouteTitle}
          </h1>
          <p className="mt-2.5 max-w-lg text-sm leading-relaxed text-[var(--ink-muted)] sm:text-base">
            {blogCopy.notFoundRouteBody}
          </p>
          <div className="mt-7 flex flex-col gap-3 sm:flex-row sm:items-center">
            <Link
              to="/"
              className="inline-flex min-h-[44px] items-center justify-center rounded-[10px] bg-[var(--accent-solid)] px-5 text-sm font-semibold text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-hover)]"
            >
              {blogCopy.notFoundHomeCta}
            </Link>
            <Link
              to="/blog"
              className="inline-flex min-h-[44px] items-center justify-center rounded-[10px] border border-[var(--border-strong)] bg-[var(--surface-2)] px-5 text-sm font-semibold text-[var(--ink)] transition-colors hover:bg-[var(--bg)]"
            >
              {blogCopy.notFoundBlogCta}
            </Link>
          </div>
        </div>
      </div>
    </main>
  )
}
