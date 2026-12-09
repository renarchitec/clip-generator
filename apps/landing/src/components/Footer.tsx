import { Link } from "@tanstack/react-router"
import { SITE_CONFIG } from "../data/site-config.ts"
import type { LandingCopy } from "../data/translations.ts"
import type { LandingFeatureFlags } from "../lib/feature-flags.ts"
import { useHomeSectionNav } from "../lib/site-context.tsx"
import { CoffeeCupIcon, ExternalLinkIcon, GithubIcon, GlobeIcon } from "./Icons.tsx"
import type { ThemeMode } from "./Navbar.tsx"
import { Reveal } from "./Reveal.tsx"

export interface FooterProps {
  copy: LandingCopy
  theme: ThemeMode
  flags: LandingFeatureFlags
  onOpenDonate: () => void
}

const PRODUCT_SECTION_LINKS: readonly {
  key: Exclude<keyof LandingCopy["nav"]["links"], "blog" | "changelog">
  sectionId: string
}[] = [
  { key: "studio", sectionId: "studio" },
  { key: "demo", sectionId: "demo" },
  { key: "comparison", sectionId: "comparison" },
  { key: "download", sectionId: "download" },
  { key: "faq", sectionId: "faq" },
]

export function Footer({ copy, theme, flags, onOpenDonate }: FooterProps) {
  const { closing, footer, nav } = copy
  const { isBlogActive, isChangelogActive, navigateToSection } = useHomeSectionNav()

  return (
    <>
      {/* Closing Action Band: Download + GitHub (no Donate push) */}
      <section
        aria-labelledby="closing-heading"
        className="bg-[var(--surface)] py-16 sm:py-20"
      >
        <div className="mx-auto max-w-[1200px] px-4 sm:px-6 lg:px-8">
          <Reveal>
            <div className="flex flex-col justify-between gap-8 lg:flex-row lg:items-end">
              <div className="max-w-2xl">
                <h2
                  id="closing-heading"
                  className="font-display text-3xl font-semibold leading-[1.08] text-[var(--ink)] sm:text-4xl lg:text-[42px]"
                >
                  {closing.headingBefore}{" "}
                  <em className="font-editorial font-normal italic text-[var(--accent)]">
                    {closing.headingAccent}
                  </em>
                </h2>
                <p className="mt-3.5 text-base leading-relaxed text-[var(--ink-muted)]">
                  {flags.appDownloads
                    ? closing.subheading
                    : flags.selfHosted
                      ? closing.repoSubheading
                      : closing.demoSubheading}
                </p>
              </div>

              <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
                {flags.appDownloads ? (
                  <a
                    href="/#download"
                    onClick={(event) => navigateToSection(event, "download")}
                    className="inline-flex min-h-[46px] items-center justify-center rounded-[10px] bg-[var(--accent-solid)] px-6 text-sm font-semibold text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-hover)]"
                  >
                    {closing.downloadCta}
                  </a>
                ) : (
                  <a
                    href={SITE_CONFIG.webDemoClosingUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    data-umami-event="cta_web_demo_closing"
                    className="inline-flex min-h-[46px] items-center justify-center gap-2 rounded-[10px] bg-[var(--accent-solid)] px-6 text-sm font-semibold text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-hover)]"
                  >
                    <GlobeIcon size={15} />
                    <span>{closing.webDemoCta}</span>
                    <ExternalLinkIcon size={14} />
                  </a>
                )}

                {flags.selfHosted && (
                  <a
                    href={SITE_CONFIG.repoUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    data-umami-event="cta_github_closing"
                    className="inline-flex min-h-[46px] items-center justify-center gap-2 rounded-[10px] bg-[var(--surface-2)] px-5 text-sm font-semibold text-[var(--ink)] transition-colors hover:bg-[var(--accent-soft)] hover:text-[var(--accent)]"
                  >
                    <GithubIcon size={16} />
                    <span>{closing.repoCta}</span>
                    <ExternalLinkIcon size={14} />
                  </a>
                )}
              </div>
            </div>
          </Reveal>
        </div>
      </section>

      {/* Compact 2-Group Footer */}
      <footer className="bg-[var(--bg)] py-12">
        <div className="mx-auto max-w-[1200px] px-4 sm:px-6 lg:px-8">
          <div className="grid grid-cols-1 gap-10 md:grid-cols-12">
            {/* Left: Brand Identity */}
            <div className="md:col-span-5">
              <a
                href="/"
                onClick={(event) => navigateToSection(event, "top")}
                className="inline-flex min-h-[44px] items-center rounded-[6px]"
                aria-label={nav.brandLabel}
              >
                <img
                  src={theme === "dark" ? "/logo-horizontal-dark.svg" : "/logo-horizontal.svg"}
                  alt="DartClip"
                  width={124}
                  height={34}
                  className="h-[32px] w-auto"
                />
              </a>
              <p className="mt-2.5 max-w-xs text-sm leading-relaxed text-[var(--ink-muted)]">
                {footer.tagline}
              </p>
            </div>

            {/* Right: Strictly 2 Link Groups */}
            <div className="grid grid-cols-2 gap-8 md:col-span-7 md:justify-items-end">
              <div>
                <h3 className="font-mono-spec text-xs font-medium uppercase tracking-wider text-[var(--ink-muted)]">
                  {footer.productLinksHeading}
                </h3>
                <ul className="mt-3 space-y-1 text-sm">
                  {PRODUCT_SECTION_LINKS.map((item) => (
                    <li key={item.key}>
                      <a
                        href={`/#${item.sectionId}`}
                        onClick={(event) => navigateToSection(event, item.sectionId)}
                        className="inline-flex min-h-[44px] items-center text-[var(--ink-subtle)] transition-colors hover:text-[var(--ink)] md:min-h-[36px]"
                      >
                        {nav.links[item.key]}
                      </a>
                    </li>
                  ))}
                  <li>
                    <Link
                      to="/blog"
                      aria-current={isBlogActive ? "page" : undefined}
                      className={
                        isBlogActive
                          ? "inline-flex min-h-[44px] items-center font-semibold text-[var(--ink)] underline decoration-[var(--border-ui)] underline-offset-4 transition-colors md:min-h-[36px]"
                          : "inline-flex min-h-[44px] items-center text-[var(--ink-subtle)] transition-colors hover:text-[var(--ink)] md:min-h-[36px]"
                      }
                    >
                      {nav.links.blog}
                    </Link>
                  </li>
                  <li>
                    <Link
                      to="/changelog"
                      aria-current={isChangelogActive ? "page" : undefined}
                      className={
                        isChangelogActive
                          ? "inline-flex min-h-[44px] items-center font-semibold text-[var(--ink)] underline decoration-[var(--border-ui)] underline-offset-4 transition-colors md:min-h-[36px]"
                          : "inline-flex min-h-[44px] items-center text-[var(--ink-subtle)] transition-colors hover:text-[var(--ink)] md:min-h-[36px]"
                      }
                    >
                      {nav.links.changelog}
                    </Link>
                  </li>
                </ul>
              </div>

              <div>
                <h3 className="font-mono-spec text-xs font-medium uppercase tracking-wider text-[var(--ink-muted)]">
                  {footer.projectLinksHeading}
                </h3>
                <ul className="mt-3 space-y-1 text-sm">
                  {flags.selfHosted && (
                    <li>
                      <a
                        href={SITE_CONFIG.repoUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex min-h-[44px] items-center gap-1.5 text-[var(--ink-subtle)] transition-colors hover:text-[var(--ink)] md:min-h-[36px]"
                      >
                        <span>GitHub</span>
                        <ExternalLinkIcon size={12} />
                      </a>
                    </li>
                  )}
                  <li>
                    <a
                      href={SITE_CONFIG.webDemoFooterUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      data-umami-event="cta_web_demo_footer"
                      className="inline-flex min-h-[44px] items-center gap-1.5 text-[var(--ink-subtle)] transition-colors hover:text-[var(--ink)] md:min-h-[36px]"
                    >
                      <span>{footer.webDemoLabel}</span>
                      <ExternalLinkIcon size={12} />
                    </a>
                  </li>
                  <li>
                    <a
                      href={SITE_CONFIG.privacyUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex min-h-[44px] items-center text-[var(--ink-subtle)] transition-colors hover:text-[var(--ink)] md:min-h-[36px]"
                    >
                      {footer.privacyLabel}
                    </a>
                  </li>
                  <li>
                    <a
                      href={SITE_CONFIG.termsUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex min-h-[44px] items-center text-[var(--ink-subtle)] transition-colors hover:text-[var(--ink)] md:min-h-[36px]"
                    >
                      {footer.termsLabel}
                    </a>
                  </li>
                  <li>
                    <button
                      type="button"
                      onClick={onOpenDonate}
                      className="coffee-trigger inline-flex min-h-[44px] items-center gap-1.5 text-[var(--ink-muted)] transition-colors hover:text-[var(--ink)] md:min-h-[36px]"
                    >
                      <CoffeeCupIcon size={14} />
                      <span>{footer.donateLabel}</span>
                    </button>
                  </li>
                </ul>
              </div>
            </div>
          </div>

          <div className="mt-10 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border)] pt-6 font-mono-spec text-xs text-[var(--ink-muted)]">
            <p>© 2026 DartClip · dartclip.app</p>
          </div>
        </div>
      </footer>
    </>
  )
}
