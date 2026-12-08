import { Link } from "@tanstack/react-router"
import { SITE_CONFIG } from "../data/site-config.ts"
import { usePageSeo } from "../lib/seo.ts"
import { useLandingSite } from "../lib/site-context.tsx"
import { JournalFrameIcon } from "../components/Icons.tsx"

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
    <main id="main-content" className="py-14 sm:py-22 lg:py-28">
      <div className="mx-auto max-w-[820px] px-4 sm:px-6 lg:px-8">
        <div className="rounded-[16px] border border-[var(--border)] bg-[var(--surface)] p-6 shadow-[var(--card-shadow)] sm:p-10 lg:p-12">
          <div className="grid grid-cols-1 gap-6 sm:grid-cols-12 sm:items-start">
            <div className="flex items-center gap-3 sm:col-span-3 sm:flex-col sm:items-start">
              <span className="inline-flex h-11 w-11 items-center justify-center rounded-[10px] border border-[var(--border-strong)] bg-[var(--stage)] text-[var(--ink)]">
                <JournalFrameIcon size={20} />
              </span>
              <p className="font-mono-spec text-xs font-medium tracking-[0.14em] text-[var(--ink-muted)]">
                ERR · 404
              </p>
            </div>

            <div className="sm:col-span-9">
              <h1 className="font-display text-balance text-2xl font-semibold leading-[1.14] text-[var(--ink)] sm:text-3xl">
                {blogCopy.notFoundRouteTitle}
              </h1>
              <p className="mt-3 max-w-lg text-pretty text-sm leading-relaxed text-[var(--ink-muted)] sm:text-base">
                {blogCopy.notFoundRouteBody}
              </p>
              <div className="mt-7 flex flex-col gap-3 sm:flex-row sm:items-center">
                <Link
                  to="/"
                  className="inline-flex min-h-[44px] items-center justify-center rounded-[10px] bg-[var(--accent-solid)] px-5 py-2 text-sm font-semibold text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-hover)]"
                >
                  {blogCopy.notFoundHomeCta}
                </Link>
                <Link
                  to="/blog"
                  className="inline-flex min-h-[44px] items-center justify-center rounded-[10px] border border-[var(--border-ui)] bg-[var(--surface-2)] px-5 py-2 text-sm font-semibold text-[var(--ink)] transition-colors hover:bg-[var(--bg)]"
                >
                  {blogCopy.notFoundBlogCta}
                </Link>
              </div>
            </div>
          </div>
        </div>
      </div>
    </main>
  )
}
