import { Link, useLocation } from "@tanstack/react-router"
import { SITE_CONFIG } from "../data/site-config.ts"
import { usePageSeo } from "../lib/seo.ts"
import { useLandingSite } from "../lib/site-context.tsx"
import { BroadcastErrorView } from "../components/BroadcastErrorView.tsx"
import { ExternalLinkIcon } from "../components/Icons.tsx"

export function NotFoundPage() {
  const { locale, copy } = useLandingSite()
  const location = useLocation()
  const errCopy = copy.errors.notFound
  const requestedPath = location.pathname || "/"

  usePageSeo({
    locale,
    title: errCopy.metaTitle,
    description: errCopy.metaDescription,
    canonicalUrl: null,
    noIndex: true,
    jsonLd: null,
  })

  return (
    <main id="main-content">
      <BroadcastErrorView
        variant="404"
        timecode="00:04:04"
        signalLabel={errCopy.signalLabel}
        statusText={errCopy.statusText}
        monitorFooter={errCopy.monitorFooter}
        headingBefore={errCopy.headingBefore}
        headingAccent={errCopy.headingAccent}
        body={errCopy.body}
        requestedPath={requestedPath}
        pathLabel={errCopy.pathLabel}
        actions={
          <div className="space-y-4">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
              <Link
                to="/"
                className="inline-flex min-h-[46px] items-center justify-center rounded-[10px] bg-[var(--accent-solid)] px-5 py-2.5 text-sm font-semibold text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-hover)] active:scale-[0.99]"
              >
                {errCopy.homeCta}
              </Link>
              <Link
                to="/blog"
                className="inline-flex min-h-[46px] items-center justify-center rounded-[10px] border border-[var(--border-ui)] bg-[var(--surface)] px-5 py-2.5 text-sm font-semibold text-[var(--ink)] transition-colors hover:bg-[var(--surface-2)] active:scale-[0.99]"
              >
                {errCopy.blogCta}
              </Link>
            </div>

            <div>
              <a
                href={SITE_CONFIG.releasesUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex min-h-[44px] items-center gap-1.5 text-sm font-medium text-[var(--ink-subtle)] underline decoration-[var(--border-ui)] underline-offset-4 transition-colors hover:text-[var(--ink)] hover:decoration-[var(--accent)] sm:min-h-[36px]"
              >
                <span>{errCopy.releasesCta}</span>
                <ExternalLinkIcon size={13} className="shrink-0 text-[var(--ink-muted)]" />
              </a>
            </div>
          </div>
        }
      />
    </main>
  )
}
